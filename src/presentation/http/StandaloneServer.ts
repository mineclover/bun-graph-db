import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { resolve } from "node:path";
import { promisify } from "node:util";
import type {
	DefinitionNode,
	DocumentNode,
	ExecutionResult,
	OperationDefinitionNode,
} from "graphql";
import { createYoga } from "graphql-yoga";
import type { PathIndexService } from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import type { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import type { WriteReportService } from "@/application/hub/WriteReportService.js";
import type { ILogger } from "@/application/ports/ILogger.js";
import {
	AccessControl,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
import type { AgentWorkspaceCrdtService } from "@/application/services/AgentWorkspaceCrdtService.js";
import type { NodeWriteContext } from "@/application/services/NodeWriteOccupancyGuard.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import type { WorkspaceEventBus } from "@/application/services/WorkspaceEvents.js";
import { WorkspaceBoardService } from "@/application/services/WorkspaceBoard.js";
import { setDatabasePath } from "@/config/database.js";
import { createGraphQLConfig } from "@/config/graphql.js";
import { BUN_GRAPH_DB_API_VERSION } from "@/core/contracts/RestRouteContract.js";
import { PerformanceMonitor } from "@/core/utils/PerformanceMonitor.js";
import type { AutoPersistenceService } from "@/domain/services/AutoPersistenceService.js";
import {
	createContainer,
	disposeContainer,
} from "@/infrastructure/container/ContainerBootstrap.js";
import { createGraphDbRuntimeSurface } from "@/infrastructure/container/RuntimeSurfaceFactory.js";
import type { AsyncLocalNodeWriteContext } from "@/infrastructure/concurrency/AsyncLocalNodeWriteContext.js";
import { NodeDocumentAuthoringSyncAdapter } from "@/infrastructure/spreadsheets/NodeDocumentAuthoringSyncAdapter.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import type { FetchLike } from "@/models/GraphQLOperation.js";
import { GraphQLSchemaBuilder } from "@/presentation/graphql/GraphQLSchemaBuilder.js";
import {
	checkPortAvailable,
	startFetchHttpServer,
} from "@/presentation/http/NodeHttpServer.js";
import {
	MetricsRegistry,
	normalizeHttpRouteTemplate,
} from "@/presentation/http/observability/MetricsRegistry.js";
import { handleConcurrencyRoute } from "@/presentation/http/routes/ConcurrencyRoutes.js";
import {
	AGENT_ID_HEADER,
	LEASE_TOKEN_HEADER,
	OCCUPANCY_MODE_HEADER,
	OCCUPANCY_REPORT_HEADER,
	readNodeWriteContext,
	withOccupancyReport,
} from "@/presentation/http/routes/OccupancyHttp.js";
import { handleWorkspaceRoute } from "@/presentation/http/routes/WorkspaceRoutes.js";
import { handleWorkspaceEventStream } from "@/presentation/http/routes/WorkspaceEventStream.js";
import { handleWorkspaceBoardRoute } from "@/presentation/http/routes/WorkspaceBoardRoutes.js";
import { handleDiagramRoute } from "@/presentation/http/routes/DiagramRoutes.js";
import { handleHubRoute } from "@/presentation/http/routes/HubRoutes.js";
import { handleDocumentAuthoringRoute } from "@/presentation/http/routes/DocumentAuthoringRoutes.js";
import { handleKeyIssuanceRoute } from "@/presentation/http/routes/KeyIssuanceRoutes.js";
import {
	handleOpsOrStudioRoute,
	recordHttpResponseMetric,
} from "@/presentation/http/observability/OpsRoutes.js";
import { toErrorMeta } from "@/presentation/http/utils/errorHelpers.js";
import { renderStudioHtml } from "@/presentation/studio/StudioHtml.js";
import {
	mergeWithEnvironment,
	parseCliArgs,
	printHelp,
	printVersion,
	validateOptions,
} from "@/utils/cli-parser.js";

type OptionalRouteHandler = (request: Request) => Promise<Response | null>;

const MCP_BACKUP_TOOLS = new Set([
	"backupDatabase",
	"restoreDatabase",
	"exportJsonl",
	"importJsonl",
]);

const EVENT_LOOP_DELAY_RESOLUTION_MS = 20;

function parseSlowOperationThresholdMs(
	raw: string | undefined,
): number | undefined {
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	if (trimmed.length === 0) return undefined;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
	return parsed;
}

function readSqliteWalSizeBytes(databasePath: string): number {
	const trimmed = databasePath.trim();
	if (
		trimmed.length === 0 ||
		trimmed === ":memory:" ||
		trimmed.startsWith("file::memory:")
	) {
		return 0;
	}
	try {
		return statSync(`${trimmed}-wal`).size;
	} catch {
		return 0;
	}
}

function readEventLoopLagMs(histogram: { mean: number }): number {
	const rawMs = histogram.mean / 1e6;
	if (!Number.isFinite(rawMs)) return 0;
	return Math.round(Math.max(0, rawMs) * 1000) / 1000;
}

const HUB_MUTATING_POST_PATHS = new Set([
	"/api/hub/spaces",
	"/api/hub/plan",
	"/api/hub/claim",
	"/api/hub/heartbeat",
	"/api/hub/complete",
	"/api/hub/abort",
	"/api/hub/report-write",
]);

async function inspectMutatingMcpToolCall(
	request: Request,
	resolveToolAccess: (
		toolName: string,
		argumentsValue: unknown,
	) => { action: string } | undefined,
): Promise<boolean> {
	if (request.method !== "POST") return false;
	try {
		const payload = (await request.clone().json()) as {
			method?: unknown;
			params?: { name?: unknown; arguments?: unknown };
		};
		if (
			payload?.method !== "tools/call" ||
			typeof payload.params?.name !== "string"
		) {
			return false;
		}
		if (MCP_BACKUP_TOOLS.has(payload.params.name)) {
			return false;
		}
		return (
			resolveToolAccess(payload.params.name, payload.params?.arguments)
				?.action === "write"
		);
	} catch {
		return false;
	}
}

async function markDirtyIfMcpSucceeded(
	isMutatingMcpCall: boolean,
	response: Response,
	autoPersistence: AutoPersistenceService,
): Promise<Response> {
	if (!isMutatingMcpCall || response.status < 200 || response.status >= 300) {
		return response;
	}
	try {
		const body = (await response.clone().json()) as {
			error?: unknown;
			result?: { isError?: boolean };
		};
		if (!body?.error && body?.result?.isError !== true) {
			autoPersistence.markDirty();
		}
	} catch {
		// Non-JSON responses are ignored
	}
	return response;
}

export interface StandaloneServerHandle {
	readonly port: number;
	readonly hostname: string;
	readonly url: string;
	stop(): Promise<void>;
}

/**
 * @doc [[McpAndApiSpec#REQ-HTTP-001]]
 * @responsibility Node 26 기반 통합 GraphQL, REST, MCP 및 Web Studio HTTP 서버 기동
 */
export async function startStandaloneServer(
	argv: string[] = process.argv.slice(2),
): Promise<StandaloneServerHandle> {
	const { options, unknown } = parseCliArgs(argv);
	const finalOptions = mergeWithEnvironment(options);

	if (finalOptions.help) {
		printHelp();
		process.exit(0);
	}

	if (finalOptions.version) {
		printVersion();
		process.exit(0);
	}

	try {
		validateOptions(finalOptions);
	} catch (error) {
		console.error(
			"❌ Invalid options:",
			error instanceof Error ? error.message : error,
		);
		console.error("Use --help for usage information");
		process.exit(1);
	}

	if (unknown.length > 0) {
		console.warn("⚠️  Unknown arguments:", unknown.join(" "));
	}

	if (finalOptions.env) {
		process.env.NODE_ENV = finalOptions.env;
	}

	if (finalOptions.databasePath) {
		setDatabasePath(finalOptions.databasePath);
	}

	const execFileAsync = promisify(execFile);
	const container = await createContainer();
	const schemaBuilder = new GraphQLSchemaBuilder(container);
	const schema = await schemaBuilder.build();

	const logger = await container.resolve<ILogger>(CommonTokens.LOGGER);
	const accessControl = AccessControl.fromEnvironment(process.env, logger);
	const metrics = new MetricsRegistry();
	const slowOperationThresholdMs = parseSlowOperationThresholdMs(
		process.env.BUN_GRAPH_DB_SLOW_OP_THRESHOLD_MS,
	);
	const performanceMonitor =
		slowOperationThresholdMs !== undefined
			? new PerformanceMonitor({
					slowThresholdMs: slowOperationThresholdMs,
				})
			: null;
	if (performanceMonitor && slowOperationThresholdMs !== undefined) {
		metrics.attachPerformanceMonitor(performanceMonitor, {
			slowThresholdMs: slowOperationThresholdMs,
		});
	}
	const recordSlowOperation = performanceMonitor
		? (
				operation: string,
				durationMs: number,
				success = true,
				metadata?: Record<string, unknown>,
			): void => {
				metrics.recordOperationTiming(
					operation,
					durationMs,
					success,
					metadata,
				);
			}
		: undefined;
	const effectiveDatabasePath =
		finalOptions.databasePath ??
		process.env.DATABASE_PATH ??
		"./data/bun-graph-db.sqlite";
	const eventLoopDelay = monitorEventLoopDelay({
		resolution: EVENT_LOOP_DELAY_RESOLUTION_MS,
	});
	const internalBridgeToken =
		process.env.BUN_GRAPH_DB_INTERNAL_BRIDGE_TOKEN?.trim();
	if (
		accessControl.isAuthenticationRequired() &&
		(!internalBridgeToken || internalBridgeToken.length < 32)
	) {
		throw new Error(
			"BUN_GRAPH_DB_INTERNAL_BRIDGE_TOKEN must be a non-empty high-entropy (32+ character) token when authentication is enabled.",
		);
	}

	const autoPersistence = await container.resolve<AutoPersistenceService>(
		CommonTokens.AUTO_PERSISTENCE_SERVICE,
	);
	const persistenceResult = await autoPersistence.initialize();
	if (persistenceResult.restored) {
		logger.info(`📂 Auto-restored from: ${persistenceResult.backupPath}`);
	} else if (persistenceResult.error) {
		logger.warn(`⚠️ Auto-restore skipped: ${persistenceResult.error}`);
	}

	const graphqlConfig = createGraphQLConfig(finalOptions);

	const yoga = createYoga({
		schema,
		context: async ({ request }) => ({
			requestId: request.headers.get("x-request-id") || randomUUID(),
			startTime: new Date(),
			requestCache: new Map(),
			principal: accessControl.principalFor(request),
		}),
		logging: process.env.DEBUG === "1" ? "debug" : "warn",
		plugins: [
			{
				onExecute() {
					return {
						onExecuteDone({
							result,
							args,
						}: {
							result: ExecutionResult;
							args: { document: DocumentNode };
						}) {
							const operationType = args.document.definitions.find(
								(def: DefinitionNode): def is OperationDefinitionNode =>
									def.kind === "OperationDefinition",
							);
							if (operationType?.operation === "mutation") {
								const queryText = args.document.loc?.source?.body || "";
								const isBackupMutation =
									queryText.includes("backupDatabase") ||
									queryText.includes("restoreDatabase") ||
									queryText.includes("exportJsonl") ||
									queryText.includes("importJsonl");
								if (isBackupMutation) {
									return;
								}
								const hasErrors =
									Array.isArray(result.errors) && result.errors.length > 0;
								if (!hasErrors) {
									autoPersistence.markDirty();
								}
							}
						},
					};
				},
			},
		],
		cors: graphqlConfig.cors,
		graphiql: {
			title: "Bun Graph DB - GraphQL API",
			defaultQuery: `
      # Welcome to Bun Graph DB GraphQL API
      # This API provides access to the SQLite-based graph database
      
      query HealthCheck {
        healthCheck {
          status
          timestamp
          database
          version
          memory {
            status
            percentage
            message
          }
        }
      }
      
      query GetTables {
        tables {
          nodes {
            id
            identifier
            description
            createdAt
            updatedAt
            tableNodeCount
            attributeCount
          }
          totalCount
          hasNextPage
        }
      }
    `,
		},
		landingPage: false,
	});

	let requestHandler!: (request: Request) => Promise<Response>;
	const inProcessFetch: FetchLike = async (input, init) => {
		const internalRequest =
			input instanceof Request ? input : new Request(String(input), init);
		return await requestHandler(internalRequest);
	};

	const pathIndexService = await container.resolve<PathIndexService>(
		CommonTokens.PATH_INDEX_SERVICE,
	);
	const pathOccupancyService = await container.resolve<PathOccupancyService>(
		CommonTokens.PATH_OCCUPANCY_SERVICE,
	);
	const writeReportService = await container.resolve<WriteReportService>(
		CommonTokens.WRITE_REPORT_SERVICE,
	);
	writeReportService.setMetrics({
		onUntracked: () => metrics.recordHubUntracked(),
		onHookLatency: (ms) => metrics.recordHubHookLatency(ms),
		onHookSplitLatency: (split) => metrics.recordHubHookSplitLatency(split),
	});
	pathOccupancyService.setTelemetry({
		onCheck: (event) =>
			metrics.recordHubCheckDecision(event.decision, event),
		onAnchorReconcile: (stats) =>
			metrics.recordHubAnchorReconcile(stats),
	});
	pathIndexService.ensureSchema();
	const agentWorkspaceCrdtService =
		await container.resolve<AgentWorkspaceCrdtService>(
			CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
		);
	agentWorkspaceCrdtService.ensureSchema();
	const spaceMirror = await container.resolve<SpaceMirror>(
		CommonTokens.SPACE_MIRROR_SERVICE,
	);

	const httpHooks = {
		onMutationSuccess: () => {
			autoPersistence.markDirty();
		},
	};

	const surface = await createGraphDbRuntimeSurface(container, {
		graphqlEndpointUrl: `http://localhost:${graphqlConfig.port}/graphql`,
		restApiBaseUrl: `http://localhost:${graphqlConfig.port}/api`,
		port: graphqlConfig.port,
		inProcessFetch,
		internalBridgeToken,
		hubServices: {
			pathIndex: pathIndexService,
			occupancy: pathOccupancyService,
			mirror: spaceMirror,
		},
		workspaceServices: {
			workspace: agentWorkspaceCrdtService,
		},
		metrics,
		httpHooks,
	});
	const { mcpServer, tableMcpMiddleware, apiRouter } = surface;
	const dbConnection = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
	const rowConcurrencyService = await container.resolve<RowConcurrencyService>(
		CommonTokens.ROW_CONCURRENCY_SERVICE,
	);
	const nodeWriteContext = await container.resolve<AsyncLocalNodeWriteContext>(
		CommonTokens.NODE_WRITE_CONTEXT,
	);
	const workspaceEvents = await container.resolve<WorkspaceEventBus>(
		CommonTokens.WORKSPACE_EVENT_BUS,
	);
	rowConcurrencyService.ensureSchema();
	const workspaceBoard = new WorkspaceBoardService(
		dbConnection,
		agentWorkspaceCrdtService,
		rowConcurrencyService,
		() => workspaceEvents.lastEventId(),
	);
	spaceMirror.setTelemetry({
		onScan: (event) => {
			metrics.recordHubScan({
				durationMs: event.durationMs,
				files: event.files,
				dirs: event.dirs,
				skipped: event.skipped,
			});
			recordSlowOperation?.("hub.scan", event.durationMs, true, {
				files: event.files,
				dirs: event.dirs,
				skipped: event.skipped,
			});
		},
		onReconcile: (event) => {
			metrics.recordHubWatchReconcile(event.mode, event.durationMs);
			recordSlowOperation?.(
				"hub.watch.reconcile",
				event.durationMs,
				true,
				{ mode: event.mode },
			);
		},
		onPendingPaths: (count) => {
			metrics.recordHubWatchPendingPaths(count);
		},
		onSkipped: (reason, count) => {
			metrics.recordHubWatchSkipped(reason, count);
		},
		onWatcherError: (error, info) => {
			logger.warn(
				`⚠️ Hub watcher error for '${info.rootRealPath}': ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		},
		onWatcherRecovery: (event) => {
			if (!event.success) {
				logger.warn(
					`⚠️ Hub watcher recovery attempt ${event.attempt} failed for '${event.rootRealPath}': ${
						event.error instanceof Error
							? event.error.message
							: String(event.error)
					}`,
				);
			}
		},
	});
	for (const space of pathIndexService.listSpaces()) {
		try {
			spaceMirror.startWatching(space.identifier, { reconcile: true });
		} catch (error) {
			logger.warn(
				`⚠️ Hub space '${space.identifier}' watcher skipped: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
	}

	const authorDocsDir = resolve(
		process.env.BUN_GRAPH_DB_AUTHOR_DOCS_DIR ??
			"examples/company-docs-and-notes/docs",
	);
	const authorNotesDir = resolve(
		process.env.BUN_GRAPH_DB_AUTHOR_NOTES_DIR ??
			"examples/company-docs-and-notes/notes",
	);
	if (existsSync(authorDocsDir) || existsSync(authorNotesDir)) {
		surface.documentAuthoringService.setSyncPort(
			new NodeDocumentAuthoringSyncAdapter({
				repoRoot: process.cwd(),
				databasePath: finalOptions.databasePath,
				docsDir: authorDocsDir,
				notesDir: authorNotesDir,
				docLinksPath: resolve(
					process.env.BUN_GRAPH_DB_AUTHOR_DOC_LINKS ??
						"examples/company-docs-and-notes/doc-links.json",
				),
				defaultSpreadsheetId:
					process.env.BUN_GRAPH_DB_SPREADSHEET_ID?.trim() || undefined,
				account:
					process.env.BUN_GRAPH_DB_GOOGLE_ACCOUNT?.trim() ||
					"astralclover@gmail.com",
			}),
		);
	}

	let schemaHandlerPromise: Promise<OptionalRouteHandler> | undefined;
	const getSchemaHandler = (): Promise<OptionalRouteHandler> => {
		if (!schemaHandlerPromise) {
			schemaHandlerPromise = import(
				"@/presentation/http/routes/SchemaRoutes.js"
			).then(({ createSchemaHandler }) => createSchemaHandler(container));
		}
		return schemaHandlerPromise;
	};

	let templateFileHandlerPromise: Promise<OptionalRouteHandler> | undefined;
	const getTemplateFileHandler = (): Promise<OptionalRouteHandler> => {
		if (!templateFileHandlerPromise) {
			templateFileHandlerPromise = import(
				"@/presentation/http/routes/TemplateFileRoutes.js"
			).then(({ createTemplateFileHandler }) =>
				createTemplateFileHandler(container),
			);
		}
		return templateFileHandlerPromise;
	};

	let tabularSyncHandlerPromise: Promise<OptionalRouteHandler> | undefined;
	const getTabularSyncHandler = (): Promise<OptionalRouteHandler> => {
		if (!tabularSyncHandlerPromise) {
			tabularSyncHandlerPromise = Promise.all([
				import("@/presentation/http/routes/TabularSyncRoutes.js"),
				container.resolve(CommonTokens.TABULAR_SYNC_CONFIG_STORE),
				container.resolve(CommonTokens.TABULAR_SYNC_CONFIG_ACTIVATION_SERVICE),
				container.resolve(CommonTokens.TABULAR_SYNC_HOOK),
			]).then(
				([
					{ createTabularSyncHandler },
					configStore,
					activationService,
					syncHook,
				]) =>
					createTabularSyncHandler(
						configStore as never,
						logger,
						syncHook as never,
						activationService as never,
					),
			);
		}
		return tabularSyncHandlerPromise;
	};

	// Every request runs in its own node write context, so raw node writes are
	// checked against occupancy held by agents other than the writer.
	requestHandler = async (request: Request): Promise<Response> => {
		const write = readNodeWriteContext(request);
		const context: NodeWriteContext = write.ok
			? write.value
			: { actorId: null, occupancy: undefined, reports: [] };
		const response = await nodeWriteContext.run(context, () =>
			routeRequest(
				request,
				context,
				write.ok ? null : write.error,
				write.ok ? null : (write.code ?? "VALIDATION_ERROR"),
			),
		);
		return withOccupancyReport(response, context.reports);
	};

	const routeRequest = async (
		request: Request,
		writeContext: NodeWriteContext,
		writeContextError: string | null,
		writeContextErrorCode: "INVALID_OCCUPANCY_MODE" | "VALIDATION_ERROR" | null,
	): Promise<Response> => {
		const startedAt = Date.now();
		const perfStartedAt = performance.now();
		const url = new URL(request.url);
		const pathname = url.pathname;
		const origin = request.headers.get("Origin");
		const corsConfig = graphqlConfig.cors;
		const corsObject = corsConfig && corsConfig !== true ? corsConfig : undefined;
		const configuredOrigins = corsConfig === true
			? null
			: corsObject?.origin !== undefined
				? (Array.isArray(corsObject.origin) ? corsObject.origin : [corsObject.origin])
				: null;
		const originAllowed = Boolean(origin) && (accessControl.hasOriginRestrictions()
			? accessControl.isOriginAllowed(origin)
			: (accessControl.isOriginAllowed(origin) || configuredOrigins === null || configuredOrigins.includes(origin ?? "")));
		const withCors = (response: Response): Response => {
			if (!origin || !originAllowed) return response;
			const headers = new Headers(response.headers);
			headers.set("Access-Control-Allow-Origin", origin);
			headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
			headers.set("Access-Control-Allow-Headers", `Content-Type, Authorization, X-API-Key, MCP-Protocol-Version, Mcp-Session-Id, Mcp-Name, ${AGENT_ID_HEADER}, ${OCCUPANCY_MODE_HEADER}, ${LEASE_TOKEN_HEADER}, Last-Event-ID, Mcp-Method`);
			headers.set("Vary", "Origin");
			headers.set("Access-Control-Expose-Headers", OCCUPANCY_REPORT_HEADER);
			if (corsObject?.credentials) headers.set("Access-Control-Allow-Credentials", "true");
			return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
		};
		const record = (...args: unknown[]) => {
			const response = withCors(
				(args.length === 1 ? args[0] : args[3]) as Response,
			);
			if (recordSlowOperation) {
				const durationMs = Math.max(0, performance.now() - perfStartedAt);
				recordSlowOperation(
					"http.request",
					durationMs,
					response.status < 500,
					{
						method: request.method,
						route: normalizeHttpRouteTemplate(pathname),
						status: response.status,
					},
				);
				if (pathname === "/api/hub/check") {
					recordSlowOperation("hub.check", durationMs, response.status < 500, {
						status: response.status,
					});
				}
			}
			return recordHttpResponseMetric(
				metrics,
				request,
				pathname,
				response,
				startedAt,
			);
		};
		if (request.method === "OPTIONS") {
			if (origin && !originAllowed) return record(new Response(JSON.stringify({ error: "forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } }));
			return record(new Response(null, { status: 204 }));
		}

		const accessDecision = await authorizeExternalRequest(
			accessControl,
			request,
			(toolName, argumentsValue) =>
				mcpServer.resolveToolAccess(toolName, argumentsValue),
			surface.resourceAccessResolver,
		);
		metrics.recordAuthDecision(
			accessDecision.allowed ? "allowed" : "denied",
			accessDecision.allowed ? undefined : accessDecision.code,
		);
		if (!accessDecision.allowed) {
			return record(
				metrics,
				request,
				pathname,
				accessControl.responseFor(accessDecision),
				startedAt,
			);
		}
		if (writeContextError) {
			return record(
				new Response(
					JSON.stringify({
						success: false,
						error: writeContextError,
						code: writeContextErrorCode ?? "VALIDATION_ERROR",
					}),
					{ status: 400, headers: { "Content-Type": "application/json" } },
				),
			);
		}
		// Without an explicit agent id, the authenticated principal is the writer.
		if (writeContext.actorId === null && accessDecision.principal) {
			writeContext.actorId = accessDecision.principal.id;
		}
		if (accessDecision.principal) {
			writeContext.subjectId = accessDecision.principal.id;
		}

		if (request.method === "GET" && pathname === "/health") {
			return record(
				metrics,
				request,
				pathname,
				new Response(
					JSON.stringify({
						status: "OK",
						timestamp: new Date().toISOString(),
						driver: "node-sqlite",
						version: BUN_GRAPH_DB_API_VERSION,
					}),
					{ headers: { "Content-Type": "application/json" } },
				),
				startedAt,
			);
		}

		const opsResponse = handleOpsOrStudioRoute(
			request,
			url,
			metrics,
			accessControl,
			undefined,
			() => {
				const active = pathOccupancyService.getActiveCounts();
				const watcherStats = spaceMirror.getWatcherStats();
				return {
					hubActiveSpaces: pathIndexService.listSpaces().length,
					hubActiveClaims: active.claims,
					hubActivePlans: active.plans,
					hubActiveLocks: active.locks,
					hubWatchedSpaces: watcherStats.watchedSpaces,
					hubOsWatchers: watcherStats.activeOsWatchers,
					hubReusedWatchers: watcherStats.reusedWatchers,
					hubPendingUntrackedTimers:
						writeReportService.getPendingUntrackedCount(),
					processResidentMemoryBytes: process.memoryUsage().rss,
					eventLoopLagMs: readEventLoopLagMs(eventLoopDelay),
					sqliteWalSizeBytes: readSqliteWalSizeBytes(
						effectiveDatabasePath,
					),
				};
			},
		);
		if (opsResponse) {
			return record(
				metrics,
				request,
				pathname,
				opsResponse,
				startedAt,
			);
		}

		if (pathname === "/") {
			try {
				const htmlContent = await readFile("./public/index.html", "utf8");
				return record(
					metrics,
					request,
					pathname,
					new Response(htmlContent, {
						headers: {
							"Content-Type": "text/html; charset=utf-8",
							"Cache-Control": "no-cache",
						},
					}),
					startedAt,
				);
			} catch {
				return record(
					metrics,
					request,
					pathname,
					new Response(
						renderStudioHtml({ version: BUN_GRAPH_DB_API_VERSION }),
						{
							headers: {
								"Content-Type": "text/html; charset=utf-8",
								"Cache-Control": "no-cache",
							},
						},
					),
					startedAt,
				);
			}
		}

		if (pathname.startsWith("/api/template-files")) {
			const templateFileResponse = await (await getTemplateFileHandler())(
				request,
			);
			if (templateFileResponse) {
				return record(
					metrics,
					request,
					pathname,
					templateFileResponse,
					startedAt,
				);
			}
		}

		if (
			pathname === "/tabular-sync" ||
			pathname.startsWith("/api/tabular-sync")
		) {
			const tabularSyncResponse = await (await getTabularSyncHandler())(
				request,
			);
			if (tabularSyncResponse) {
				return record(
					metrics,
					request,
					pathname,
					tabularSyncResponse,
					startedAt,
				);
			}
		}

		if (
			pathname === "/schema" ||
			pathname.startsWith("/schema/") ||
			pathname === "/schema.json" ||
			pathname === "/introspection.json" ||
			pathname === "/introspection"
		) {
			const schemaResponse = await (await getSchemaHandler())(request);
			if (schemaResponse) {
				return record(
					metrics,
					request,
					pathname,
					schemaResponse,
					startedAt,
				);
			}
		}

		const isMcpEndpoint =
			pathname === "/mcp" || /^\/sub\/[^/]+\/mcp\/?$/.test(pathname);
		const isMutatingMcpCall = isMcpEndpoint
			? await inspectMutatingMcpToolCall(request, (toolName, argumentsValue) =>
					mcpServer.resolveToolAccess(toolName, argumentsValue),
				)
			: false;

		const tableMcpResponse = await tableMcpMiddleware(
			request,
			accessDecision.principal,
		);
		if (tableMcpResponse) {
			return record(
				metrics,
				request,
				pathname,
				await markDirtyIfMcpSucceeded(
					isMutatingMcpCall,
					tableMcpResponse,
					autoPersistence,
				),
				startedAt,
			);
		}

		if (pathname.startsWith("/api/diagrams")) {
			const diagramResponse = await handleDiagramRoute(
				request,
				url,
				surface.iaService,
			);
			if (diagramResponse) {
				return record(metrics, request, pathname, diagramResponse, startedAt);
			}
		}
		if (pathname.startsWith("/api/keys")) {
			const keyResponse = await handleKeyIssuanceRoute(
				request,
				url,
				surface.keyIssuanceService,
			);
			if (keyResponse) {
				if (
					keyResponse.ok &&
					request.method.toUpperCase() === "POST" &&
					pathname !== "/api/keys/verify"
				) {
					autoPersistence.markDirty();
				}
				return record(metrics, request, pathname, keyResponse, startedAt);
			}
		}
		if (pathname.startsWith("/api/concurrency")) {
			const concurrencyResponse = await handleConcurrencyRoute(
				request,
				url,
				rowConcurrencyService,
			);
			if (concurrencyResponse) {
				if (
					concurrencyResponse.ok &&
					request.method.toUpperCase() === "POST"
				) {
					autoPersistence.markDirty();
				}
				return record(
					metrics,
					request,
					pathname,
					concurrencyResponse,
					startedAt,
				);
			}
		}
		if (pathname.startsWith("/api/hub")) {
			const hubResponse = await handleHubRoute(request, url, {
				pathIndex: pathIndexService,
				mirror: spaceMirror,
				events: workspaceEvents,
				occupancy: pathOccupancyService,
				writeReports: writeReportService,
				metrics,
				eventStreamTelemetry: metrics,
			});
			if (hubResponse) {
				if (
					hubResponse.ok &&
					request.method.toUpperCase() === "POST" &&
					HUB_MUTATING_POST_PATHS.has(pathname)
				) {
					autoPersistence.markDirty();
				}
				return record(metrics, request, pathname, hubResponse, startedAt);
			}
		}
		if (pathname.startsWith("/api/workspace")) {
			const eventStream = handleWorkspaceEventStream(
				request,
				url,
				workspaceEvents,
				dbConnection,
				{ telemetry: metrics },
			);
			if (eventStream) {
				return record(metrics, request, pathname, eventStream, startedAt);
			}
			const boardResponse = handleWorkspaceBoardRoute(
				request,
				url,
				workspaceBoard,
			);
			if (boardResponse) {
				return record(metrics, request, pathname, boardResponse, startedAt);
			}
			const workspaceResponse = await handleWorkspaceRoute(
				request,
				url,
				agentWorkspaceCrdtService,
			);
			if (workspaceResponse) {
				if (
					workspaceResponse.ok &&
					request.method.toUpperCase() === "POST"
				) {
					autoPersistence.markDirty();
				}
				return record(
					metrics,
					request,
					pathname,
					workspaceResponse,
					startedAt,
				);
			}
		}

		if (pathname.startsWith("/api/author")) {
			const authorResponse = await handleDocumentAuthoringRoute(
				request,
				url,
				surface.documentAuthoringService,
				{ logger, hooks: httpHooks },
			);
			if (authorResponse) {
				return record(metrics, request, pathname, authorResponse, startedAt);
			}
		}

		if (pathname.startsWith("/api/")) {
			return record(
				metrics,
				request,
				pathname,
				await apiRouter(request),
				startedAt,
			);
		}

		if (pathname === "/mcp") {
			const mcpResponse = await mcpServer.handleRequest(
				request,
				accessDecision.principal,
			);
			return record(
				metrics,
				request,
				pathname,
				await markDirtyIfMcpSucceeded(
					isMutatingMcpCall,
					mcpResponse,
					autoPersistence,
				),
				startedAt,
			);
		}

		return record(
			metrics,
			request,
			pathname,
			await yoga.fetch(request),
			startedAt,
		);
	};

	if (!(await checkPortAvailable(graphqlConfig.port))) {
		console.error(`❌ Port ${graphqlConfig.port} is already in use`);
		console.error(
			"💡 Try a different port with --port option or stop the conflicting process",
		);

		try {
			const { stdout } = await execFileAsync("lsof", [
				"-ti",
				`:${graphqlConfig.port}`,
			]);
			if (stdout.trim()) {
				console.error(
					`🔍 Process(es) using port ${graphqlConfig.port}: ${stdout.trim().split("\n").join(", ")}`,
				);
			}
		} catch {
			// lsof might not be available on all systems
		}

		process.exit(1);
	}

	const server = await startFetchHttpServer({
		fetch: requestHandler,
		port: graphqlConfig.port,
		hostname: finalOptions.host || "0.0.0.0",
	});
	eventLoopDelay.enable();
	const actualPort = server.port;
	const hostname = finalOptions.host || "0.0.0.0";
	const displayHost = hostname === "0.0.0.0" ? "localhost" : hostname;
	const serverUrl = `http://${displayHost}:${actualPort}`;

	logger.info(
		`🚀 Bun Graph DB Server ready at http://localhost:${actualPort}${yoga.graphqlEndpoint}`,
	);
	logger.info(
		`📊 GraphiQL available at http://localhost:${actualPort}${yoga.graphqlEndpoint}`,
	);
	logger.info(
		`🧭 Web Studio available at http://localhost:${actualPort}/studio`,
	);
	logger.info(
		`✍️ Authoring Workbench available at http://localhost:${actualPort}/studio/author`,
	);
	logger.info(
		`🔌 MCP Protocol available at http://localhost:${actualPort}/mcp`,
	);
	logger.info(`📋 Schema endpoints available:`);
	logger.info(`   • SDL: http://localhost:${actualPort}/schema`);
	logger.info(`   • JSON: http://localhost:${actualPort}/schema.json`);
	logger.info(
		`   • Introspection: http://localhost:${actualPort}/introspection.json`,
	);
	logger.info(
		`   • TypeScript: http://localhost:${actualPort}/schema/typescript`,
	);

	const cleanup = async (): Promise<void> => {
		eventLoopDelay.disable();
		const backupResult = await autoPersistence.shutdown();
		if (backupResult.backed) {
			logger.info(`✅ Auto-backup completed: ${backupResult.backupPath}`);
		} else if (backupResult.error) {
			logger.warn(`⚠️ Auto-backup failed: ${backupResult.error}`);
		}

		await server.stop();
		const mcpShutdown = await Promise.allSettled([
			mcpServer.close(),
			tableMcpMiddleware.close(),
		]);
		const mcpShutdownFailures = mcpShutdown.filter(
			(result) => result.status === "rejected",
		);
		if (mcpShutdownFailures.length > 0) {
			throw new Error(
				`Failed to stop ${mcpShutdownFailures.length} MCP server lifecycle(s).`,
			);
		}

		await disposeContainer();
	};

	const onSigint = () => {
		void shutdown();
	};
	const onSigterm = () => {
		void shutdown();
	};
	const onUncaughtException = (error: unknown) => {
		logger.error("💥 Uncaught Exception", { error });
		process.exit(1);
	};
	const onUnhandledRejection = (reason: unknown) => {
		logger.error("💥 Unhandled Rejection", { reason });
		process.exit(1);
	};
	const removeProcessListeners = (): void => {
		process.off("SIGINT", onSigint);
		process.off("SIGTERM", onSigterm);
		process.off("uncaughtException", onUncaughtException);
		process.off("unhandledRejection", onUnhandledRejection);
	};

	let stopPromise: Promise<void> | undefined;
	const stop = (): Promise<void> => {
		if (!stopPromise) {
			stopPromise = (async () => {
				removeProcessListeners();
				try {
					await cleanup();
				} catch (error) {
					logger.error("❌ Error during shutdown", toErrorMeta(error));
					throw error;
				}
			})();
		}
		return stopPromise;
	};

	const shutdown = async () => {
		logger.info("🛑 Server shutting down...");
		try {
			await stop();
			logger.info("✅ Graceful shutdown completed");
		} catch {
			process.exit(1);
		}

		process.exit(0);
	};

	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);
	process.on("uncaughtException", onUncaughtException);
	process.on("unhandledRejection", onUnhandledRejection);

	return {
		port: actualPort,
		hostname,
		url: serverUrl,
		stop,
	};
}
