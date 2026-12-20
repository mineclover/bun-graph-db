import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	extractAnchorsFromContent,
} from "@/application/hub/AnchorExtractor.js";
import type {
	HubSpaceRecord,
	PathIndexNode,
	PathIndexService,
} from "@/application/hub/PathIndexService.js";
import { PathIndexService as PathIndexServiceImpl } from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import {
	SpaceMirror,
	type SpaceMirrorReconcileTelemetry,
	type SpaceMirrorScanTelemetry,
	type SpaceMirrorSkippedReason,
} from "@/application/hub/SpaceMirror.js";
import { WriteReportService } from "@/application/hub/WriteReportService.js";
import type { AgentWorkspaceCrdtService } from "@/application/services/AgentWorkspaceCrdtService.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import type {
	WorkspaceEvent,
	WorkspaceEventBus,
} from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import { RepositoryTokens } from "@/infrastructure/container/tokens/RepositoryTokens.js";
import { SqliteAttributeRepository } from "@/infrastructure/database/sqlite/SqliteAttributeRepository.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import { McpHttpServer } from "@/mcp/http-server/McpHttpServer.js";
import {
	type FetchHttpServer,
	startFetchHttpServer,
} from "@/presentation/http/NodeHttpServer.js";
import {
	type MetricsExtraGauges,
	MetricsRegistry,
	normalizeHubHookFailureReason,
} from "@/presentation/http/observability/MetricsRegistry.js";
import { handleOpsOrStudioRoute } from "@/presentation/http/observability/OpsRoutes.js";
import {
	type HubRouteDependencies,
	handleHubRoute,
} from "@/presentation/http/routes/HubRoutes.js";
import {
	handleWorkspaceEventStream,
	streamWorkspaceEvents,
} from "@/presentation/http/routes/WorkspaceEventStream.js";
import {
	HubTreeState,
	type HubBoardSnapshot,
} from "@/presentation/ui/hub/HubTreeState.js";
import { OccupancyBoardState } from "@/presentation/ui/occupancy/OccupancyBoardState.js";

const BASE_SERVER_TIME = "2026-12-20T00:00:00.000Z";
const BASE_LOCAL_MS = Date.parse(BASE_SERVER_TIME);

const tempDirectories: string[] = [];
const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];
const writeReportServices: WriteReportService[] = [];
const servers: FetchHttpServer[] = [];
const mcpServers: McpHttpServer[] = [];

const HOOK_PATH = join(process.cwd(), "bin/agent-hub-hook");
const PRE_COMMIT_PATH = join(process.cwd(), "scripts/hub-pre-commit");

interface TestEnv {
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
	concurrency: RowConcurrencyService;
	workspace: AgentWorkspaceCrdtService;
	occupancy: PathOccupancyService;
	writeReports: WriteReportService;
	metrics: MetricsRegistry;
}

interface CapturedRequest {
	method: string;
	pathname: string;
	headers: Record<string, string>;
	bodyText?: string;
}

interface MakeEnvOptions {
	untrackedDelayMs?: number;
	mirrorDebounceMs?: number;
	wireOccupancyTelemetry?: boolean;
	wireWriteTelemetry?: boolean;
	wireMirrorTelemetry?: boolean;
}

function makeTempDir(prefix = "agent-hub-telemetry-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
}

function write(root: string, rel: string, content: string): string {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content, "utf8");
	return abs;
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
	read: () => T | null | undefined | false,
	timeoutMs = 3_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value) return value;
		if (Date.now() > deadline) {
			throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
		}
		await sleep(15);
	}
}

function cleanEnv(
	extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith("AGENT_HUB_")) delete env[key];
	}
	for (const [key, value] of Object.entries(extra)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return env;
}

interface ProcessResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

function runProcess(
	command: string,
	args: readonly string[],
	options: {
		input?: string;
		cwd?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
): Promise<ProcessResult> {
	return new Promise((resolveResult, rejectResult) => {
		const child = spawn(command, [...args], {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.stdin.on("error", () => {});
		child.once("error", rejectResult);
		child.once("close", (code) => {
			resolveResult({ status: code, stdout, stderr });
		});
		if (options.input !== undefined) child.stdin.end(options.input);
		else child.stdin.end();
	});
}

async function runHook(
	payload: Record<string, unknown>,
	env: Record<string, string | undefined> = {},
): Promise<ProcessResult> {
	return await runProcess(process.execPath, [HOOK_PATH], {
		input: JSON.stringify(payload),
		env: cleanEnv({ AGENT_HUB_TIMEOUT_MS: "2500", ...env }),
	});
}

function scopeMirrorTelemetry(
	env: TestEnv,
	collected?: {
		scanEvents?: SpaceMirrorScanTelemetry[];
		reconcileEvents?: SpaceMirrorReconcileTelemetry[];
		pendingCounts?: number[];
		skippedEvents?: Array<[SpaceMirrorSkippedReason, number]>;
	},
): void {
	env.mirror.setTelemetry({
		onScan: (event) => {
			collected?.scanEvents?.push(event);
			env.metrics.recordHubScan({
				durationMs: event.durationMs,
				files: event.files,
				dirs: event.dirs,
				skipped: event.skipped,
			});
		},
		onReconcile: (event) => {
			collected?.reconcileEvents?.push(event);
			env.metrics.recordHubWatchReconcile(event.mode, event.durationMs);
		},
		onPendingPaths: (count) => {
			collected?.pendingCounts?.push(count);
			env.metrics.recordHubWatchPendingPaths(count);
		},
		onSkipped: (reason, count) => {
			collected?.skippedEvents?.push([reason, count]);
			env.metrics.recordHubWatchSkipped(reason, count);
		},
	});
}

async function makeEnv(options: MakeEnvOptions = {}): Promise<TestEnv> {
	const container = await createTestContainer();
	containers.push(container);
	const db = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
	const pathIndex = await container.resolve<PathIndexService>(
		CommonTokens.PATH_INDEX_SERVICE,
	);
	const bus = await container.resolve<WorkspaceEventBus>(
		CommonTokens.WORKSPACE_EVENT_BUS,
	);
	const concurrency = await container.resolve<RowConcurrencyService>(
		CommonTokens.ROW_CONCURRENCY_SERVICE,
	);
	const workspace = await container.resolve<AgentWorkspaceCrdtService>(
		CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
	);
	const occupancy = await container.resolve<PathOccupancyService>(
		CommonTokens.PATH_OCCUPANCY_SERVICE,
	);
	const metrics = new MetricsRegistry();
	const writeReports = new WriteReportService(pathIndex, occupancy, bus, {
		untrackedDelayMs: options.untrackedDelayMs ?? 5_000,
		metrics: {
			onUntracked: () => metrics.recordHubUntracked(),
			...(options.wireWriteTelemetry ?? true
				? {
						onHookLatency: (ms: number) =>
							metrics.recordHubHookLatency(ms),
						onHookSplitLatency: (split: {
							hashMs?: number;
							httpRttMs?: number;
							clientTotalMs?: number;
						}) => metrics.recordHubHookSplitLatency(split),
					}
				: {}),
		},
	});
	writeReportServices.push(writeReports);
	const mirror = new SpaceMirror(pathIndex, {
		debounceMs: options.mirrorDebounceMs ?? 25,
		writeReports,
		occupancy,
	});
	mirrors.push(mirror);
	const env: TestEnv = {
		container,
		db,
		pathIndex,
		mirror,
		bus,
		concurrency,
		workspace,
		occupancy,
		writeReports,
		metrics,
	};
	if (options.wireOccupancyTelemetry ?? true) {
		occupancy.setTelemetry({
			onCheck: (event) =>
				metrics.recordHubCheckDecision(event.decision, event),
			onAnchorReconcile: (stats) =>
				metrics.recordHubAnchorReconcile(stats),
		});
	}
	if (options.wireMirrorTelemetry ?? true) {
		scopeMirrorTelemetry(env);
	}
	return env;
}

function registerSpace(
	env: TestEnv,
	files: Record<string, string>,
	options: {
		identifier?: string;
		mode?: "advisory" | "enforce";
		requireLease?: boolean;
		ignoreGlobs?: readonly string[];
		autoWatch?: boolean;
	} = {},
): { root: string; space: HubSpaceRecord } {
	const root = makeTempDir();
	for (const [rel, content] of Object.entries(files)) {
		write(root, rel, content);
	}
	const { space } = env.mirror.registerAndScanSpace({
		identifier: options.identifier ?? "telemetry-space",
		rootPath: root,
		mode: options.mode,
		requireLease: options.requireLease,
		ignoreGlobs: options.ignoreGlobs,
		autoWatch: options.autoWatch ?? false,
	});
	return { root, space };
}

async function startTestServer(
	env: TestEnv,
	options: {
		mcpServer?: McpHttpServer;
		extraGaugesProvider?: () => Partial<MetricsExtraGauges>;
		maxQueuedChunks?: number;
		captured?: CapturedRequest[];
		streamTelemetry?: boolean;
	} = {},
): Promise<{ url: string; server: FetchHttpServer; captured: CapturedRequest[] }> {
	const captured = options.captured ?? [];
	const server = await startFetchHttpServer({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (request: Request) => {
			const url = new URL(request.url);
			const headers: Record<string, string> = {};
			request.headers.forEach((value, key) => {
				headers[key.toLowerCase()] = value;
			});
			let bodyText: string | undefined;
			if (request.method !== "GET" && request.method !== "HEAD") {
				try {
					bodyText = await request.clone().text();
				} catch {
					bodyText = undefined;
				}
			}
			captured.push({
				method: request.method,
				pathname: url.pathname,
				headers,
				...(bodyText !== undefined ? { bodyText } : {}),
			});
			if (url.pathname === "/mcp" && options.mcpServer) {
				return await options.mcpServer.handleRequest(request);
			}
			if (url.pathname === "/metrics") {
				const opsResponse = handleOpsOrStudioRoute(
					request,
					url,
					env.metrics,
					undefined,
					undefined,
					options.extraGaugesProvider,
				);
				if (opsResponse) return opsResponse;
			}
			if (url.pathname === "/api/workspace/events") {
				const stream = handleWorkspaceEventStream(
					request,
					url,
					env.bus,
					env.db,
					{
						...(options.streamTelemetry ?? true
							? { telemetry: env.metrics }
							: {}),
						...(options.maxQueuedChunks !== undefined
							? { maxQueuedChunks: options.maxQueuedChunks }
							: {}),
					},
				);
				if (stream) return stream;
			}
			const deps: HubRouteDependencies = {
				pathIndex: env.pathIndex,
				mirror: env.mirror,
				events: env.bus,
				occupancy: env.occupancy,
				writeReports: env.writeReports,
				metrics: env.metrics,
				eventStreamTelemetry: env.metrics,
			};
			const hubResponse = await handleHubRoute(request, url, deps);
			if (hubResponse) return hubResponse;
			return new Response(
				JSON.stringify({ success: false, error: "Not found" }),
				{
					status: 404,
					headers: { "Content-Type": "application/json" },
				},
			);
		},
	});
	servers.push(server);
	return {
		url: `http://127.0.0.1:${server.port}`,
		server,
		captured,
	};
}

async function postJson(
	url: string,
	body: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
	return {
		status: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

function makeMcpServer(env: TestEnv): McpHttpServer {
	const mcpServer = new McpHttpServer(
		"http://127.0.0.1:1/graphql",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		{
			pathIndex: env.pathIndex,
			occupancy: env.occupancy,
			mirror: env.mirror,
			metrics: env.metrics,
		},
	);
	mcpServers.push(mcpServer);
	return mcpServer;
}

async function mcpToolCall(
	url: string,
	name: string,
	args: Record<string, unknown>,
	id = 1,
): Promise<{
	status: number;
	body: {
		result?: { isError?: boolean; content?: Array<{ text?: string }> };
		error?: { code?: number; message?: string };
	};
}> {
	const response = await fetch(`${url}/mcp`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name, arguments: args },
		}),
	});
	return {
		status: response.status,
		body: (await response.json()) as {
			result?: { isError?: boolean; content?: Array<{ text?: string }> };
			error?: { code?: number; message?: string };
		},
	};
}

function makePathNode(
	path: string,
	id: string,
	overrides: Partial<PathIndexNode> = {},
): PathIndexNode {
	const slash = path.lastIndexOf("/");
	return {
		id,
		path,
		name: slash < 0 ? path : path.slice(slash + 1),
		parentPath: path === "" ? null : slash < 0 ? "" : path.slice(0, slash),
		kind: path === "" ? "dir" : "file",
		size: 0,
		mtime: 0,
		contentHash: "",
		lastWriter: null,
		lastWriteAt: null,
		depth: path === "" ? 0 : path.split("/").length,
		childCount: 0,
		...overrides,
	};
}

function makeTreeSnapshot(
	nodes: PathIndexNode[],
	overrides: Partial<HubBoardSnapshot> = {},
): HubBoardSnapshot {
	return {
		space: {
			tableId: "t1",
			identifier: "telemetry-space",
			rootPath: "/tmp/telemetry-space",
			mode: "advisory",
			ignoreGlobs: [],
			requireLease: false,
			createdAt: BASE_SERVER_TIME,
		},
		serverTime: BASE_SERVER_TIME,
		eventCursor: 0,
		nodes,
		claims: [],
		plans: [],
		locks: [],
		...overrides,
	};
}

async function initGitRepo(): Promise<string> {
	const root = makeTempDir("agent-hub-telemetry-git-");
	const init = await runProcess("git", ["init", "-q"], {
		cwd: root,
		env: cleanEnv({}),
	});
	expect(init.status).toBe(0);
	await runProcess("git", ["config", "user.email", "hub@example.test"], {
		cwd: root,
		env: cleanEnv({}),
	});
	await runProcess("git", ["config", "user.name", "Hub Test"], {
		cwd: root,
		env: cleanEnv({}),
	});
	return root;
}

afterEach(async () => {
	for (const mcpServer of mcpServers.splice(0)) {
		try {
			await mcpServer.close();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const server of servers.splice(0)) {
		try {
			await server.stop();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const mirror of mirrors.splice(0)) {
		try {
			mirror.close();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const writeReports of writeReportServices.splice(0)) {
		try {
			writeReports.close();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const container of containers.splice(0)) {
		try {
			await container.dispose();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const dir of tempDirectories.splice(0)) {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Ignore cleanup failures.
		}
	}
});

describe("DEF-01 hub attribute identifiers", () => {
	it("stores snake_case attributes and passes Attribute validation for every hub space", async () => {
		const env = await makeEnv();
		const { space } = registerSpace(env, {
			"src/app.ts": "export const app = 1;\n",
			"README.md": "# Readme\n",
		});
		const rawAttributes = env.db
			.query<{ identifier: string }, [string]>(
				`SELECT identifier FROM attributes WHERE table_id = ? ORDER BY identifier`,
			)
			.all(space.tableId);
		expect(rawAttributes.map((row) => row.identifier)).toEqual([
			"content_hash",
			"kind",
			"last_write_at",
			"last_writer",
			"mtime",
			"size",
		]);

		const repository = new SqliteAttributeRepository(env.db);
		const listed = await repository.findByTableId(space.tableId);
		expect(listed.totalCount).toBe(6);
		expect(
			listed.nodes.map((attribute) => attribute.getIdentifier()).sort(),
		).toEqual([
			"content_hash",
			"kind",
			"last_write_at",
			"last_writer",
			"mtime",
			"size",
		]);

		const node = env.pathIndex.getNodeByPath(space.tableId, "src/app.ts");
		expect(node?.contentHash).toBe(sha256("export const app = 1;\n"));
		env.writeReports.reportWrite({
			space,
			path: "src/app.ts",
			agentId: "agent-a",
			contentHash: sha256("updated\n"),
			source: "hook",
		});
		const updated = env.pathIndex.getNodeByPath(space.tableId, "src/app.ts");
		expect(updated?.contentHash).toBe(sha256("updated\n"));
		expect(updated?.lastWriter).toBe("agent-a");
		expect(typeof updated?.lastWriteAt).toBe("string");

		const resolved = await env.container.resolve<SqliteAttributeRepository>(
			RepositoryTokens.ATTRIBUTE_REPOSITORY,
		);
		const fromContainer = await resolved.findByTableId(space.tableId);
		expect(fromContainer.totalCount).toBe(6);
	});

	it("idempotently migrates legacy camelCase attribute identifiers across hub spaces", async () => {
		const env = await makeEnv();
		const { space } = registerSpace(env, { "a.ts": "hello" });
		env.db.run(
			`UPDATE attributes SET identifier = 'contentHash' WHERE table_id = ? AND identifier = 'content_hash'`,
			[space.tableId],
		);
		env.db.run(
			`UPDATE attributes SET identifier = 'lastWriter' WHERE table_id = ? AND identifier = 'last_writer'`,
			[space.tableId],
		);
		env.db.run(
			`UPDATE attributes SET identifier = 'lastWriteAt' WHERE table_id = ? AND identifier = 'last_write_at'`,
			[space.tableId],
		);

		const migrated = new PathIndexServiceImpl(env.db);
		migrated.ensureSchema();
		migrated.ensureSchema();
		const identifiers = env.db
			.query<{ identifier: string }, [string]>(
				`SELECT identifier FROM attributes WHERE table_id = ? ORDER BY identifier`,
			)
			.all(space.tableId)
			.map((row) => row.identifier);
		expect(identifiers).toEqual([
			"content_hash",
			"kind",
			"last_write_at",
			"last_writer",
			"mtime",
			"size",
		]);
		expect(identifiers).toHaveLength(6);
		expect(
			migrated.getNodeByPath(space.tableId, "a.ts")?.contentHash,
		).toBe(sha256("hello"));
		const listed = await new SqliteAttributeRepository(env.db).findByTableId(
			space.tableId,
		);
		expect(listed.totalCount).toBe(6);
	});
});

describe("DEF-02 and PM-09 client state telemetry", () => {
	it("deduplicates holder IDs in write and untracked logs", () => {
		const state = new HubTreeState();
		state.loadSnapshot(
			makeTreeSnapshot([
				makePathNode("", "1"),
				makePathNode("a.ts", "2", { size: 4, mtime: 1 }),
			]),
			BASE_LOCAL_MS,
		);
		const writeEvent = {
			type: "write",
			id: 1,
			at: new Date(BASE_LOCAL_MS + 50).toISOString(),
			tableId: "t1",
			tableIdentifier: "telemetry-space",
			nodeId: "2",
			actorId: "writer",
			properties: ["*"],
			outcome: "warned",
			mode: "advisory",
			holders: [
				{ holderId: "carol", kind: "workspace-claim", properties: ["*"] },
				{ holderId: "carol", kind: "workspace-claim", properties: ["*"] },
				{ holderId: "dave", kind: "workspace-claim", properties: ["*"] },
			],
			source: "hook",
			path: "a.ts",
		} as WorkspaceEvent;
		state.apply(writeEvent, BASE_LOCAL_MS + 100);
		state.expandAll();
		const row = state.rowForPath("a.ts");
		expect(row?.flash?.holders).toEqual(["carol", "dave"]);
		const writeLog = state.recentLog("all")[0];
		expect(writeLog?.text).toContain("(점유: carol, dave)");
		expect(writeLog?.text).not.toContain("carol, carol");

		const untrackedEvent = {
			type: "untracked",
			id: 2,
			at: new Date(BASE_LOCAL_MS + 60).toISOString(),
			tableId: "t1",
			tableIdentifier: "telemetry-space",
			path: "a.ts",
			holders: [
				{ holderId: "carol", kind: "workspace-claim", claimId: null, planId: null },
				{ holderId: "carol", kind: "workspace-claim", claimId: null, planId: null },
				{ holderId: "erin", kind: "row-lock", claimId: null, planId: null },
			],
		} as WorkspaceEvent;
		state.apply(untrackedEvent, BASE_LOCAL_MS + 120);
		expect(
			state.untrackedMarks().find((mark) => mark.path === "a.ts")?.holders,
		).toEqual(["carol", "erin"]);
		const untrackedLog = state.recentLog("all")[0];
		expect(untrackedLog?.text).toContain("점유: carol, erin");
		expect(untrackedLog?.text).not.toContain("carol, carol");

		const board = new OccupancyBoardState();
		board.apply(
			{
				type: "write",
				id: 1,
				at: new Date(BASE_LOCAL_MS + 70).toISOString(),
				nodeId: "5",
				actorId: "writer",
				properties: ["*"],
				outcome: "warned",
				mode: "advisory",
				holders: [
					{ holderId: "carol", kind: "workspace-claim", properties: ["*"] },
					{ holderId: "carol", kind: "workspace-claim", properties: ["*"] },
					{ holderId: "dave", kind: "workspace-claim", properties: ["*"] },
				],
			} as WorkspaceEvent,
			BASE_LOCAL_MS + 100,
		);
		expect(board.activeFlashes()[0]?.flash.holders).toEqual(["carol", "dave"]);
		const boardLog = board.recentLog("all")[0];
		expect(boardLog?.text).toContain("(점유: carol, dave)");
		expect(boardLog?.text).not.toContain("carol, carol");
	});

	it("records bounded event-to-apply latency statistics in HubTreeState", () => {
		const state = new HubTreeState();
		state.loadSnapshot(
			makeTreeSnapshot([makePathNode("", "1")]),
			BASE_LOCAL_MS,
		);
		const latencies = [10, 20, 30, 40, 50];
		for (const [index, latency] of latencies.entries()) {
			state.apply(
				{
					type: "resync",
					reason: `event-${index}`,
					id: index + 1,
					at: new Date(BASE_LOCAL_MS + 1_000 - latency).toISOString(),
				} as WorkspaceEvent,
				BASE_LOCAL_MS + 1_000,
			);
		}
		// Stale events and unparseable timestamps are ignored.
		state.apply(
			{
				type: "resync",
				reason: "stale",
				id: 2,
				at: new Date(BASE_LOCAL_MS).toISOString(),
			} as WorkspaceEvent,
			BASE_LOCAL_MS + 1_000,
		);
		state.apply(
			{
				type: "resync",
				reason: "bad-at",
				id: 6,
				at: "not-a-timestamp",
			} as WorkspaceEvent,
			BASE_LOCAL_MS + 1_000,
		);
		// Future timestamps clamp to zero latency.
		state.apply(
			{
				type: "resync",
				reason: "future",
				id: 7,
				at: new Date(BASE_LOCAL_MS + 2_000).toISOString(),
			} as WorkspaceEvent,
			BASE_LOCAL_MS + 1_000,
		);
		expect(state.eventToApplyStats()).toEqual({
			count: 6,
			p50Ms: 20,
			p95Ms: 50,
			maxMs: 50,
		});

		const ring = new HubTreeState();
		for (let index = 1; index <= 520; index += 1) {
			ring.apply(
				{
					type: "resync",
					reason: `ring-${index}`,
					id: index,
					at: new Date(BASE_LOCAL_MS + 10_000 - index).toISOString(),
				} as WorkspaceEvent,
				BASE_LOCAL_MS + 10_000,
			);
		}
		expect(ring.eventToApplyStats()).toEqual({
			count: 500,
			p50Ms: 270,
			p95Ms: 495,
			maxMs: 520,
		});
	});
});

describe("PM-02/PM-03/PM-07 hub occupancy, hooks, and MCP telemetry", () => {
	it("records check breakdowns once across REST, service, and MCP surfaces", async () => {
		const env = await makeEnv();
		const { space: enforceSpace } = registerSpace(
			env,
			{ "a.ts": "a", "free.ts": "f" },
			{ identifier: "enforce-space", mode: "enforce" },
		);
		const { space: advisorySpace } = registerSpace(
			env,
			{ "c.ts": "c" },
			{ identifier: "advisory-space", mode: "advisory" },
		);
		const { space: leaseSpace } = registerSpace(
			env,
			{ "b.ts": "b" },
			{
				identifier: "lease-space",
				mode: "enforce",
				requireLease: true,
			},
		);
		env.occupancy.claim({
			space: enforceSpace,
			paths: ["a.ts"],
			agentId: "holder",
		});
		env.occupancy.claim({
			space: advisorySpace,
			paths: ["c.ts"],
			agentId: "holder",
		});

		const mcpServer = makeMcpServer(env);
		const { url } = await startTestServer(env, { mcpServer });

		const allow = await postJson(
			`${url}/api/hub/check`,
			{
				space: enforceSpace.identifier,
				path: "free.ts",
				agentId: "session-b",
				op: "write",
			},
			{
				"X-Hub-Hook-Hash-Ms": "3",
				"X-Hub-Hook-Rtt-Ms": "7",
				"X-Hub-Hook-Total-Ms": "12",
			},
		);
		expect(allow.status).toBe(200);
		const deny = await postJson(`${url}/api/hub/check`, {
			space: enforceSpace.identifier,
			path: "a.ts",
			agentId: "session-b",
			op: "write",
		});
		expect(deny.status).toBe(200);
		const warn = await postJson(`${url}/api/hub/check`, {
			space: advisorySpace.identifier,
			path: "c.ts",
			agentId: "session-b",
			op: "write",
		});
		expect(warn.status).toBe(200);
		const lease = await postJson(`${url}/api/hub/check`, {
			space: leaseSpace.identifier,
			path: "b.ts",
			agentId: "session-b",
			op: "write",
		});
		expect(lease.status).toBe(200);
		expect(
			(lease.body.data as { decision: string; reason?: string }).reason,
		).toBe("LEASE_REQUIRED");

		const serviceResult = env.occupancy.check({
			space: enforceSpace,
			path: "free.ts",
			agentId: "service-agent",
			op: "write",
		});
		expect(serviceResult.decision).toBe("allow");

		const mcpResponse = await mcpToolCall(url, "hub_check", {
			space: enforceSpace.identifier,
			path: "free.ts",
			agentId: "mcp-agent",
			op: "write",
		});
		expect(mcpResponse.status).toBe(200);
		expect(mcpResponse.body.result?.isError).toBe(false);
		const mcpTree = await mcpToolCall(url, "hub_tree", {
			space: enforceSpace.identifier,
		});
		expect(mcpTree.status).toBe(200);
		expect(mcpTree.body.result?.isError).toBe(false);

		const snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.hub.checkDecisions).toEqual({
			allow: 3,
			warn: 1,
			deny: 2,
		});
		expect(snapshot.hub.checkBreakdowns).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					decision: "allow",
					op: "write",
					mode: "enforce",
					reason: "NONE",
					surface: "rest",
					count: 1,
				}),
				expect.objectContaining({
					decision: "deny",
					op: "write",
					mode: "enforce",
					reason: "OCCUPANCY_CONFLICT",
					surface: "rest",
					count: 1,
				}),
				expect.objectContaining({
					decision: "warn",
					op: "write",
					mode: "advisory",
					reason: "OCCUPANCY_CONFLICT",
					surface: "rest",
					count: 1,
				}),
				expect.objectContaining({
					decision: "deny",
					op: "write",
					mode: "enforce",
					reason: "LEASE_REQUIRED",
					surface: "rest",
					count: 1,
				}),
				expect.objectContaining({
					decision: "allow",
					op: "write",
					mode: "enforce",
					reason: "NONE",
					surface: "service",
					count: 1,
				}),
				expect.objectContaining({
					decision: "allow",
					op: "write",
					mode: "enforce",
					reason: "NONE",
					surface: "mcp",
					count: 1,
				}),
			]),
		);
		// REST hook headers fed the split and legacy latency histograms.
		expect(snapshot.hub.hookSplitLatencyMs.hashMs.count).toBe(1);
		expect(snapshot.hub.hookSplitLatencyMs.httpRttMs.sum).toBe(7);
		expect(snapshot.hub.hookSplitLatencyMs.clientTotalMs.sum).toBe(12);
		expect(snapshot.hub.hookLatencyMs.count).toBe(1);
		expect(snapshot.hub.hookLatencyMs.sum).toBe(12);
		expect(snapshot.hub.mcpToolCallsTotal["hub_check:ok"]).toBe(1);
		expect(snapshot.hub.mcpToolCallsTotal["hub_tree:ok"]).toBe(1);
		expect(snapshot.hub.mcpToolDurationMs.hub_check?.count).toBe(1);
		expect(snapshot.hub.mcpToolDurationMs.hub_tree?.count).toBe(1);

		const prom = await (await fetch(`${url}/metrics`)).text();
		expect(prom).toContain(
			'bun_graph_db_hub_check_decisions_total{decision="allow"} 3',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_check_breakdown_total{decision="allow",op="write",mode="enforce",reason="NONE",surface="rest"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_check_breakdown_total{decision="deny",op="write",mode="enforce",reason="LEASE_REQUIRED",surface="rest"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_check_breakdown_total{decision="allow",op="write",mode="enforce",reason="NONE",surface="mcp"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_check_breakdown_total{decision="allow",op="write",mode="enforce",reason="NONE",surface="service"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_hook_stage_latency_ms_count{stage="hash"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_hook_stage_latency_ms_sum{stage="http_rtt"} 7',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_hook_stage_latency_ms_count{stage="client_total"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_mcp_tool_calls_total{tool="hub_check",outcome="ok"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_mcp_tool_duration_ms_count{tool="hub_tree"} 1',
		);
	});

	it("falls back to route-level check recording when occupancy telemetry is absent", async () => {
		const env = await makeEnv({ wireOccupancyTelemetry: false });
		const { space } = registerSpace(env, { "free.ts": "f" });
		expect(env.occupancy.hasDecisionTelemetry()).toBe(false);
		const { url } = await startTestServer(env);
		const response = await postJson(`${url}/api/hub/check`, {
			space: space.identifier,
			path: "free.ts",
			agentId: "session-b",
			op: "write",
		});
		expect(response.status).toBe(200);
		const snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.hub.checkDecisions).toEqual({
			allow: 1,
			warn: 0,
			deny: 0,
		});
		expect(snapshot.hub.checkBreakdowns).toEqual([
			{
				decision: "allow",
				op: "write",
				mode: "advisory",
				reason: "NONE",
				surface: "rest",
				count: 1,
			},
		]);
	});

	it("excludes internal untracked correlation checks from check decision telemetry (F-18)", async () => {
		const env = await makeEnv({ untrackedDelayMs: 25 });
		const { space } = registerSpace(
			env,
			{ "src/a.ts": "a" },
			{ identifier: "untracked-telemetry-space", mode: "enforce" },
		);
		env.occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "holder",
			notice: "holding",
		});
		env.writeReports.onWatcherWrite(space, "src/a.ts", "untracked-hash");
		await waitFor(
			() => env.metrics.toJsonSnapshot().hub.untrackedTotal === 1,
			1_500,
		);
		let snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.hub.untrackedTotal).toBe(1);
		expect(snapshot.hub.checkDecisions).toEqual({
			allow: 0,
			warn: 0,
			deny: 0,
		});
		expect(snapshot.hub.checkBreakdowns).toEqual([]);

		const quiet = env.occupancy.check({
			space,
			path: "src/a.ts",
			agentId: "other-agent",
			op: "write",
			recordTelemetry: false,
		});
		expect(quiet.decision).toBe("deny");
		expect(quiet.report.violations[0]?.holderId).toBe("holder");
		snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.hub.checkDecisions).toEqual({
			allow: 0,
			warn: 0,
			deny: 0,
		});
		expect(snapshot.hub.checkBreakdowns).toEqual([]);

		env.occupancy.check({
			space,
			path: "src/a.ts",
			agentId: "other-agent",
			op: "write",
		});
		expect(env.metrics.toJsonSnapshot().hub.checkDecisions).toEqual({
			allow: 0,
			warn: 0,
			deny: 1,
		});
	});

	it("normalizes hookFailure.reason to a bounded allowlist for telemetry ingestion (F-18)", async () => {
		const env = await makeEnv();
		const { url } = await startTestServer(env);
		const knownReasons = [
			"timeout",
			"network",
			"invalid_json",
			"invalid_response",
			"aborted",
			"parse_error",
			"http_error",
			"unknown",
		];
		const samples: Array<Record<string, unknown>> = [
			...knownReasons.map((reason) => ({
				event: "PreToolUse",
				hookFailure: { mode: "fail_open", reason },
			})),
			...[400, 404, 418].map((status) => ({
				event: "PreToolUse",
				hookFailure: { mode: "fail_closed", reason: `http_${status}` },
			})),
			...[500, 503].map((status) => ({
				event: "PreToolUse",
				hookFailure: { mode: "fail_closed", reason: `http_${status}` },
			})),
			...[200, 302].map((status) => ({
				event: "PreToolUse",
				hookFailure: { mode: "fail_open", reason: `http_${status}` },
			})),
			...Array.from({ length: 20 }, (_, index) => ({
				event: "PreToolUse",
				hookFailure: {
					mode: "fail_open",
					reason: `arbitrary-client-reason-${index}`,
				},
			})),
		];
		const response = await postJson(`${url}/api/hub/hook-telemetry`, {
			samples,
		});
		expect(response.status).toBe(200);
		expect((response.body.data as { recorded: number }).recorded).toBe(
			samples.length,
		);
		const snapshot = env.metrics.toJsonSnapshot();
		const allowedReasons = new Set([
			"timeout",
			"network",
			"invalid_json",
			"invalid_response",
			"aborted",
			"parse_error",
			"http_4xx",
			"http_5xx",
			"http_other",
			"http_error",
			"unknown",
			"other",
		]);
		const observedReasons = Object.keys(snapshot.hub.hookFailures).map(
			(key) => key.slice(key.indexOf(":") + 1),
		);
		expect(
			observedReasons.every((reason) => allowedReasons.has(reason)),
		).toBe(true);
		expect(
			Object.keys(snapshot.hub.hookFailures).some((key) =>
				key.includes("arbitrary-client-reason"),
			),
		).toBe(false);
		expect(snapshot.hub.hookFailures["fail_open:timeout"]).toBe(1);
		expect(snapshot.hub.hookFailures["fail_open:invalid_response"]).toBe(1);
		expect(snapshot.hub.hookFailures["fail_closed:http_4xx"]).toBe(3);
		expect(snapshot.hub.hookFailures["fail_closed:http_5xx"]).toBe(2);
		expect(snapshot.hub.hookFailures["fail_open:http_other"]).toBe(2);
		expect(snapshot.hub.hookFailures["fail_open:other"]).toBe(20);

		expect(normalizeHubHookFailureReason("HTTP_599")).toBe("http_5xx");
		expect(normalizeHubHookFailureReason("  Timeout ")).toBe("timeout");
		expect(normalizeHubHookFailureReason("something-new")).toBe("other");
		expect(normalizeHubHookFailureReason("")).toBe("unknown");

		const prom = await (await fetch(`${url}/metrics`)).text();
		expect(prom).toContain(
			'bun_graph_db_hub_hook_failures_total{mode="fail_closed",reason="http_4xx"} 3',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_hook_failures_total{mode="fail_closed",reason="http_5xx"} 2',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_hook_failures_total{mode="fail_open",reason="other"} 20',
		);
		expect(prom).not.toContain("arbitrary-client-reason");
	});

	it("records hook stage latency, failure modes, and real hook subprocess telemetry", async () => {
		const env = await makeEnv();
		const { root, space } = registerSpace(env, {
			"src/edit.ts": "before",
		});
		const captured: CapturedRequest[] = [];
		const { url } = await startTestServer(env, { captured });

		const report = await postJson(
			`${url}/api/hub/report-write`,
			{
				space: space.identifier,
				path: "src/edit.ts",
				agentId: "session-b",
				contentHash: sha256("after-edit"),
				source: "hook",
				hookLatencyMs: 42,
			},
			{
				"X-Hub-Hook-Hash-Ms": "3",
				"X-Hub-Hook-Rtt-Ms": "7",
				"X-Hub-Hook-Total-Ms": "12",
				"X-Hub-Hook-Fail": "fail_open:timeout",
			},
		);
		expect(report.status).toBe(200);
		let snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.hub.hookLatencyMs.count).toBe(1);
		expect(snapshot.hub.hookLatencyMs.sum).toBe(42);
		expect(snapshot.hub.hookSplitLatencyMs.hashMs.sum).toBe(3);
		expect(snapshot.hub.hookSplitLatencyMs.httpRttMs.sum).toBe(7);
		expect(snapshot.hub.hookSplitLatencyMs.clientTotalMs.sum).toBe(12);
		expect(snapshot.hub.hookFailures["fail_open:timeout"]).toBe(1);

		const failClosed = await postJson(
			`${url}/api/hub/report-write`,
			{
				space: space.identifier,
				path: "src/edit.ts",
				agentId: "session-b",
				contentHash: sha256("after-edit"),
				source: "hook",
				hookFailureMode: "fail_closed",
				hookFailureReason: "http_500",
			},
		);
		expect(failClosed.status).toBe(200);
		snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.hub.hookFailures["fail_closed:http_5xx"]).toBe(1);

		// Real PreToolUse hook subprocess sends hashMs=0 on /api/hub/check and
		// reports measured post-response HTTP RTT + total time via /api/hub/hook-telemetry.
		const hookPath = join(root, "src/edit.ts");
		const pre = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "hook-agent",
				tool_name: "Edit",
				tool_input: { file_path: hookPath },
			},
			{ AGENT_HUB_URL: url },
		);
		expect(pre.status).toBe(0);
		const checkRequest = [...captured]
			.reverse()
			.find((request) => request.pathname === "/api/hub/check");
		expect(checkRequest).toBeDefined();
		expect(
			Number(checkRequest?.headers["x-hub-hook-hash-ms"]),
		).toBe(0);
		expect(checkRequest?.headers["x-hub-hook-rtt-ms"]).toBeUndefined();
		expect(checkRequest?.headers["x-hub-hook-total-ms"]).toBeUndefined();
		const preTelemetryRequest = [...captured]
			.reverse()
			.find((request) => request.pathname === "/api/hub/hook-telemetry");
		expect(preTelemetryRequest).toBeDefined();
		const preTelemetry = JSON.parse(
			preTelemetryRequest?.bodyText ?? "{}",
		) as Record<string, unknown>;
		expect(preTelemetry.event).toBe("PreToolUse");
		expect(Number(preTelemetry.httpRttMs)).toBeGreaterThan(0);
		expect(Number(preTelemetry.clientTotalMs)).toBeGreaterThanOrEqual(
			Number(preTelemetry.httpRttMs),
		);

		writeFileSync(hookPath, "after-hook-edit", "utf8");
		const telemetryBeforePost = captured.filter(
			(request) => request.pathname === "/api/hub/hook-telemetry",
		).length;
		const post = await runHook(
			{
				hook_event_name: "PostToolUse",
				session_id: "hook-agent",
				tool_name: "Edit",
				tool_input: { file_path: hookPath },
			},
			{ AGENT_HUB_URL: url },
		);
		expect(post.status).toBe(0);
		const reportRequest = [...captured]
			.reverse()
			.find((request) => request.pathname === "/api/hub/report-write");
		expect(reportRequest).toBeDefined();
		expect(
			Number(reportRequest?.headers["x-hub-hook-hash-ms"]),
		).toBeGreaterThanOrEqual(0);
		expect(reportRequest?.headers["x-hub-hook-rtt-ms"]).toBeUndefined();
		expect(reportRequest?.headers["x-hub-hook-total-ms"]).toBeUndefined();
		const hookBody = JSON.parse(reportRequest?.bodyText ?? "{}") as Record<
			string,
			unknown
		>;
		expect(typeof hookBody.hookLatencyMs).toBe("number");
		expect(typeof hookBody.hashMs).toBe("number");
		expect(hookBody.httpRttMs).toBeUndefined();
		expect(hookBody.clientTotalMs).toBeUndefined();
		const postTelemetryRequests = captured.filter(
			(request) => request.pathname === "/api/hub/hook-telemetry",
		);
		expect(postTelemetryRequests.length).toBe(telemetryBeforePost + 1);
		const postTelemetry = JSON.parse(
			postTelemetryRequests.at(-1)?.bodyText ?? "{}",
		) as Record<string, unknown>;
		expect(postTelemetry.event).toBe("PostToolUse");
		expect(Number(postTelemetry.httpRttMs)).toBeGreaterThan(0);
		expect(Number(postTelemetry.clientTotalMs)).toBeGreaterThanOrEqual(
			Number(hookBody.hashMs) + Number(postTelemetry.httpRttMs) - 0.5,
		);
		const node = env.pathIndex.getNodeByPath(space.tableId, "src/edit.ts");
		expect(node?.lastWriter).toBe("hook-agent");
		expect(node?.contentHash).toBe(sha256("after-hook-edit"));

		snapshot = env.metrics.toJsonSnapshot();
		// Manual request (1) + PreToolUse telemetry (1) + PostToolUse report (hashMs) +
		// PostToolUse telemetry (httpRttMs, clientTotalMs) without double-counting.
		expect(snapshot.hub.hookLatencyMs.count).toBe(3);
		expect(snapshot.hub.hookSplitLatencyMs.hashMs.count).toBe(3);
		expect(snapshot.hub.hookSplitLatencyMs.httpRttMs.count).toBe(3);
		expect(snapshot.hub.hookSplitLatencyMs.clientTotalMs.count).toBe(3);
		expect(snapshot.hub.hookFailures["fail_open:timeout"]).toBe(1);
		expect(snapshot.hub.hookFailures["fail_closed:http_5xx"]).toBe(1);
		expect(node?.contentHash).toBe(sha256("after-hook-edit"));

		const prom = await (await fetch(`${url}/metrics`)).text();
		expect(prom).toContain(
			'bun_graph_db_hub_hook_failures_total{mode="fail_open",reason="timeout"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_hook_failures_total{mode="fail_closed",reason="http_5xx"} 1',
		);

		// Real git pre-commit hook sends one batched post-response telemetry POST.
		const gitRoot = await initGitRepo();
		write(gitRoot, "src/committed.ts", "staged");
		const add = await runProcess("git", ["add", "src/committed.ts"], {
			cwd: gitRoot,
			env: cleanEnv({}),
		});
		expect(add.status).toBe(0);
		env.mirror.registerAndScanSpace({
			identifier: "telemetry-git-repo",
			rootPath: gitRoot,
			mode: "advisory",
			autoWatch: false,
		});
		const beforePreCommitSplit = env.metrics.toJsonSnapshot().hub
			.hookSplitLatencyMs.httpRttMs.count;
		const beforePreCommitTelemetry = captured.filter(
			(request) => request.pathname === "/api/hub/hook-telemetry",
		).length;
		const preCommit = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: gitRoot,
			env: cleanEnv({
				AGENT_HUB_URL: url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(preCommit.status).toBe(0);
		const preCommitTelemetryRequests = captured.filter(
			(request) => request.pathname === "/api/hub/hook-telemetry",
		);
		expect(preCommitTelemetryRequests.length).toBe(beforePreCommitTelemetry + 1);
		const preCommitPayload = JSON.parse(
			preCommitTelemetryRequests.at(-1)?.bodyText ?? "{}",
		) as { samples?: Array<{ httpRttMs?: number; clientTotalMs?: number }> };
		expect(preCommitPayload.samples).toHaveLength(1);
		expect(Number(preCommitPayload.samples?.[0]?.httpRttMs)).toBeGreaterThan(0);
		expect(
			Number(preCommitPayload.samples?.[0]?.clientTotalMs),
		).toBeGreaterThanOrEqual(
			Number(preCommitPayload.samples?.[0]?.httpRttMs),
		);
		expect(
			env.metrics.toJsonSnapshot().hub.hookSplitLatencyMs.httpRttMs.count,
		).toBe(beforePreCommitSplit + 1);
	});

	it("records anchor reconcile outcomes and exposes live hub gauges on /metrics", async () => {
		const env = await makeEnv();
		const oldContent = "# Intro\n\nstable body";
		const { space } = registerSpace(env, { "doc.md": oldContent });
		const oldAnchors = extractAnchorsFromContent("doc.md", oldContent);
		const anchorSnapshots = Object.fromEntries(
			oldAnchors.map((anchor) => [anchor.name, anchor.contentHash]),
		);
		env.occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "agent-a",
			anchors: ["md:intro"],
			anchorSnapshots,
		});
		const observedAnchorStats: Array<{
			kept: number;
			renamed: number;
			missing: number;
		}> = [];
		env.occupancy.setTelemetry({
			onCheck: (event) =>
				env.metrics.recordHubCheckDecision(event.decision, event),
			onAnchorReconcile: (stats) => {
				observedAnchorStats.push(stats);
				env.metrics.recordHubAnchorReconcile(stats);
			},
		});

		env.occupancy.reconcileAnchors(
			space,
			"doc.md",
			extractAnchorsFromContent("doc.md", "# Overview\n\nstable body"),
		);
		env.occupancy.reconcileAnchors(
			space,
			"doc.md",
			extractAnchorsFromContent("doc.md", "# Changed\n\nbrand new body"),
		);
		env.occupancy.reconcileAnchors(
			space,
			"doc.md",
			extractAnchorsFromContent("doc.md", "# Overview\n\nupdated body"),
		);
		expect(observedAnchorStats).toEqual([
			{ kept: 0, renamed: 1, missing: 0 },
			{ kept: 0, renamed: 0, missing: 1 },
			{ kept: 1, renamed: 0, missing: 0 },
		]);
		let snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.hub.anchorReconcileTotal).toEqual({
			kept: 1,
			renamed: 1,
			missing: 1,
		});

		env.occupancy.plan({
			space,
			paths: ["planned.ts"],
			agentId: "planner",
		});
		env.occupancy.claim({
			space,
			paths: ["other.md"],
			agentId: "holder",
			properties: ["*"],
		});
		const lockedNode = env.pathIndex.ensurePendingNode(
			space.tableId,
			"locked.ts",
		);
		env.concurrency.claimLock({
			tableId: space.tableId,
			nodeId: lockedNode.id,
			ownerId: "locker",
		});
		env.mirror.startWatching(space.identifier);
		try {
			const activeCounts = env.occupancy.getActiveCounts();
			expect(activeCounts.claims).toBeGreaterThanOrEqual(2);
			expect(activeCounts.plans).toBeGreaterThanOrEqual(1);
			expect(activeCounts.locks).toBeGreaterThanOrEqual(1);
			const { url } = await startTestServer(env, {
				extraGaugesProvider: () => {
					const active = env.occupancy.getActiveCounts();
					const watcherStats = env.mirror.getWatcherStats();
					return {
						hubActiveSpaces: env.pathIndex.listSpaces().length,
						hubActiveClaims: active.claims,
						hubActivePlans: active.plans,
						hubActiveLocks: active.locks,
						hubWatchedSpaces: watcherStats.watchedSpaces,
						hubOsWatchers: watcherStats.activeOsWatchers,
						hubReusedWatchers: watcherStats.reusedWatchers,
					};
				},
			});
			const jsonResponse = await fetch(`${url}/metrics?format=json`);
			expect(jsonResponse.status).toBe(200);
			snapshot = (await jsonResponse.json()) as typeof snapshot;
			expect(snapshot.hub.activeSpaces).toBe(1);
			expect(snapshot.hub.activeClaims).toBe(activeCounts.claims);
			expect(snapshot.hub.activePlans).toBe(activeCounts.plans);
			expect(snapshot.hub.activeLocks).toBe(activeCounts.locks);
			expect(snapshot.hub.watchedSpaces).toBe(1);
			expect(snapshot.hub.osWatchers).toBe(1);
			expect(snapshot.hub.reusedWatchers).toBe(0);

			const prom = await (await fetch(`${url}/metrics`)).text();
			expect(prom).toContain("bun_graph_db_hub_active_spaces 1");
			expect(prom).toContain(
				`bun_graph_db_hub_active_claims ${activeCounts.claims}`,
			);
			expect(prom).toContain(
				`bun_graph_db_hub_active_plans ${activeCounts.plans}`,
			);
			expect(prom).toContain(
				`bun_graph_db_hub_active_locks ${activeCounts.locks}`,
			);
			expect(prom).toContain("bun_graph_db_hub_watched_spaces 1");
			expect(prom).toContain("bun_graph_db_hub_os_watchers 1");
			expect(prom).toContain("bun_graph_db_hub_reused_watchers 0");
			expect(prom).toContain(
				'bun_graph_db_hub_anchor_reconcile_total{outcome="kept"} 1',
			);
			expect(prom).toContain(
				'bun_graph_db_hub_anchor_reconcile_total{outcome="renamed"} 1',
			);
			expect(prom).toContain(
				'bun_graph_db_hub_anchor_reconcile_total{outcome="missing"} 1',
			);
		} finally {
			env.mirror.stopWatching(space.identifier);
		}
	});
});

describe("PM-04 SpaceMirror scan/watch telemetry and PM-06 SSE telemetry", () => {
	it("reports scan, incremental/full reconcile, pending paths, and skipped counts", async () => {
		const env = await makeEnv({
			mirrorDebounceMs: 20,
			wireMirrorTelemetry: false,
		});
		const scanEvents: SpaceMirrorScanTelemetry[] = [];
		const reconcileEvents: SpaceMirrorReconcileTelemetry[] = [];
		const pendingCounts: number[] = [];
		const skippedEvents: Array<[SpaceMirrorSkippedReason, number]> = [];
		scopeMirrorTelemetry(env, {
			scanEvents,
			reconcileEvents,
			pendingCounts,
			skippedEvents,
		});
		const root = makeTempDir();
		write(root, "a.md", "# A\n\nbody");
		write(root, "ignored.log", "log");
		write(root, "sub/b.ts", "export const b = 1;\n");
		symlinkSync(join(root, "a.md"), join(root, "link.md"));
		const { space } = env.mirror.registerAndScanSpace({
			identifier: "mirror-space",
			rootPath: root,
			ignoreGlobs: ["*.log"],
			autoWatch: false,
		});
		expect(scanEvents).toHaveLength(1);
		expect(scanEvents[0]).toMatchObject({
			files: 2,
			dirs: 1,
			skipped: 2,
			skippedByReason: { ignored: 1, symlink: 1, error: 0 },
		});
		expect(scanEvents[0]?.durationMs).toBeGreaterThanOrEqual(0);
		expect(skippedEvents).toEqual([]);
		let snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.hub.scanDurationMs.count).toBe(1);
		expect(snapshot.hub.scanPathsTotal).toMatchObject({
			file: 2,
			dir: 1,
			skipped: 2,
		});
		expect(snapshot.hub.watchSkippedTotal).toMatchObject({
			ignored: 0,
			symlink: 0,
			error: 0,
		});

		env.mirror.startWatching(space.identifier);
		await sleep(50);
		// No pending paths: flush performs a full reconcile.
		env.mirror.flush(space.identifier);
		expect(
			reconcileEvents.some(
				(event) =>
					event.mode === "full" && event.durationMs >= 0,
			),
		).toBe(true);
		expect(skippedEvents).toEqual(
			expect.arrayContaining([
				["ignored", 1],
				["symlink", 1],
			]),
		);
		// Warm up the OS watcher with a scratch file before asserting on the
		// target edit (macOS FSEvents can delay the first event after startup).
		writeFileSync(join(root, "watcher-probe.md"), "# probe\n", "utf8");
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(space.tableId, "watcher-probe.md")
					?.contentHash === sha256("# probe\n"),
			8_000,
		);

		// Change a tracked file: debounce flushes an incremental reconcile.
		writeFileSync(join(root, "sub/b.ts"), "export const b = 2;\n", "utf8");
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(space.tableId, "sub/b.ts")
					?.contentHash === sha256("export const b = 2;\n"),
			8_000,
		);
		expect(
			reconcileEvents.some((event) => event.mode === "incremental"),
		).toBe(true);

		// Touching an ignored path is counted as an ignored watch skip.
		writeFileSync(join(root, "ignored.log"), "log 2\n", "utf8");
		await waitFor(
			() =>
				(env.metrics.toJsonSnapshot().hub.watchSkippedTotal.ignored ?? 0) >=
				2,
			8_000,
		);
		env.mirror.flush(space.identifier);
		snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.hub.scanPathsTotal.file).toBe(2);
		expect(snapshot.hub.watchReconcileDurationMs.full.count).toBeGreaterThanOrEqual(
			1,
		);
		expect(
			snapshot.hub.watchReconcileDurationMs.incremental.count,
		).toBeGreaterThanOrEqual(1);
		expect(snapshot.hub.watchPendingPaths).toBe(0);
		expect(pendingCounts.length).toBeGreaterThan(0);
		expect(pendingCounts[pendingCounts.length - 1]).toBe(0);

		const prom = env.metrics.renderPrometheus();
		expect(prom).toContain(
			'bun_graph_db_hub_scan_paths_total{kind="file"} 2',
		);
		expect(prom).toContain(
			`bun_graph_db_hub_watch_skipped_total{reason="ignored"} ${snapshot.hub.watchSkippedTotal.ignored ?? 0}`,
		);
		expect(prom).toContain(
			`bun_graph_db_hub_watch_skipped_total{reason="symlink"} ${snapshot.hub.watchSkippedTotal.symlink ?? 0}`,
		);
		expect(prom).toContain("bun_graph_db_hub_watch_pending_paths 0");
		expect(prom).toContain(
			`bun_graph_db_hub_watch_reconcile_duration_ms_count{mode="full"} ${snapshot.hub.watchReconcileDurationMs.full.count}`,
		);
		env.mirror.stopWatching(space.identifier);
	});

	it("tracks SSE active clients, events sent, abort drops, and slow-consumer drops", async () => {
		const env = await makeEnv();
		const { url } = await startTestServer(env);
		const controller = new AbortController();
		const response = await fetch(`${url}/api/workspace/events`, {
			headers: { Accept: "text/event-stream" },
			signal: controller.signal,
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toContain("text/event-stream");
		await waitFor(
			() => env.metrics.toJsonSnapshot().sse.activeClients === 1,
			2_000,
		);
		const reader = response.body?.getReader();
		expect(reader).toBeDefined();
		const decoder = new TextDecoder();
		let received = "";
		const readUntil = async (needle: string): Promise<void> => {
			const deadline = Date.now() + 2_500;
			while (!received.includes(needle)) {
				if (Date.now() > deadline) {
					throw new Error(`Timed out waiting for SSE frame: ${needle}`);
				}
				const chunk = await reader?.read();
				if (!chunk || chunk.done) break;
				received += decoder.decode(chunk.value, { stream: true });
			}
		};
		await readUntil("event: ready");
		env.bus.publish({ type: "resync", reason: "sse-test" });
		await readUntil("event: resync");
		let snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.sse.activeClients).toBe(1);
		expect(snapshot.sse.eventsSentTotal.resync).toBeGreaterThanOrEqual(1);
		expect(snapshot.sse.droppedClientsTotal.abort).toBe(0);

		controller.abort();
		try {
			await reader?.cancel();
		} catch {
			// Stream already aborted.
		}
		await waitFor(
			() =>
				env.metrics.toJsonSnapshot().sse.activeClients === 0 &&
				(env.metrics.toJsonSnapshot().sse.droppedClientsTotal.abort ?? 0) >=
					1,
			2_000,
		);
		snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.sse.activeClients).toBe(0);
		expect(snapshot.sse.droppedClientsTotal.abort).toBe(1);
		const prom = env.metrics.renderPrometheus();
		expect(prom).toContain("bun_graph_db_sse_active_clients 0");
		expect(prom).toContain(
			'bun_graph_db_sse_dropped_clients_total{reason="abort"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_sse_dropped_clients_total{reason="slow_consumer"} 0',
		);
		expect(prom).toContain(
			'bun_graph_db_sse_events_sent_total{type="resync"}',
		);

		// A queued chunk over maxQueuedChunks closes the stream as slow_consumer.
		const slowResponse = streamWorkspaceEvents(
			new Request("http://localhost/api/workspace/events"),
			env.bus,
			null,
			{ maxQueuedChunks: 0, telemetry: env.metrics },
		);
		env.bus.publish({ type: "resync", reason: "slow-1" });
		env.bus.publish({ type: "resync", reason: "slow-2" });
		await waitFor(
			() =>
				(env.metrics.toJsonSnapshot().sse.droppedClientsTotal
					.slow_consumer ?? 0) >= 1,
			2_000,
		);
		try {
			await slowResponse.body?.cancel();
		} catch {
			// Stream already closed.
		}
		snapshot = env.metrics.toJsonSnapshot();
		expect(snapshot.sse.activeClients).toBe(0);
		expect(snapshot.sse.droppedClientsTotal.slow_consumer).toBe(1);
		const slowProm = env.metrics.renderPrometheus();
		expect(slowProm).toContain(
			'bun_graph_db_sse_dropped_clients_total{reason="slow_consumer"} 1',
		);
	});
});
