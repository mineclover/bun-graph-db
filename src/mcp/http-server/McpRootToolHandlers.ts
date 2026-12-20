import { validateOpenApiProjection } from "@oa-sdk/openapi-projection-contract";
import {
	type ExtractedAnchor,
	normalizeAnchorName,
} from "../../application/hub/AnchorExtractor.js";
import {
	HubValidationError,
	isAbsolutePathString,
	normalizeRelativePath,
	PathOutsideSpaceError,
} from "../../application/hub/PathNormalization.js";
import type {
	HubSpaceRecord,
	PathIndexService,
} from "../../application/hub/PathIndexService.js";
import type {
	HubCheckDecision,
	PathOccupancyService,
} from "../../application/hub/PathOccupancyService.js";
import {
	type AgentWorkspaceCrdtService,
	WorkspaceClaimConflictError,
	WorkspaceClaimNotFoundError,
	WorkspaceClaimNotOwnedError,
} from "../../application/services/AgentWorkspaceCrdtService.js";
import { OccupancyViolationError } from "../../application/services/OccupancyPolicy.js";
import {
	ConcurrencyConflictError,
	RowLockConflictError,
	RowLockNotOwnedError,
} from "../../application/services/RowConcurrencyService.js";
import {
	type DirectMcpResponseEnvelope,
	directMcpResponse,
	executeMcpServiceTool,
} from "./aspects/McpToolExecutionAspect.js";
import {
	getPresetBlueprint,
	type PresetBlueprintName,
} from "../../application/blueprints/PresetBlueprints.js";
import type {
	AiMemoryService,
	ConsolidateInput,
	ContextWindowInput,
	RecallInput,
	RememberInput,
} from "../../application/services/AiMemoryService.js";
import type {
	ArchitectureAuditOptions,
	IaContextPackInput,
	IaOutlineOptions,
	IaPathQueryInput,
	IaStructuredQuery,
	InformationArchitectureBlueprint,
	InformationArchitectureService,
} from "../../application/services/InformationArchitectureService.js";
import type {
	McpToolAudience,
	McpToolRegistry,
} from "../../application/services/McpToolRegistry.ts";
import type { RestApiClient } from "../../application/services/RestApiClient.js";
import type { SequenceLedgerService } from "../../application/services/SequenceLedgerService.js";
import type {
	AttachToSlotInput,
	CommitSnapshotInput,
	CreateArtifactInput,
	CreateArtifactRevisionInput,
	CreateWorkspaceInput,
	DefineArtifactTypeInput,
	InsertSlotInput,
	MoveSlotInput,
	RestoreSnapshotToWorkspaceInput,
} from "../../application/services/SequenceLedgerTypes.js";
import type { KeyIssuanceService } from "../../application/services/KeyIssuanceService.js";
import type {
	AllocateKeyInput,
	CommitKeyReservationInput,
	ListKeyIssuancesFilter,
	RegisterKeyRuleInput,
	ReserveKeyInput,
	VerifyKeyInput,
	VoidKeyInput,
} from "../../application/services/KeyIssuanceTypes.js";
import type { WorkflowFrameworkService } from "../../application/services/WorkflowFrameworkService.js";
import type {
	AddPlanItemInput,
	CreateReferenceMasterInput,
	CreateUpstreamPlanInput,
	MaterializePlanItemInput,
	ReorderPlanItemInput,
} from "../../application/services/WorkflowFrameworkTypes.js";
import type {
	TriageDeliverableInput,
	WorkflowArchetypeSpecInput,
} from "../../domain/services/WorkflowArchetypeGrammar.js";
import { toRootMcpToolOpenApiProjectionResult } from "../../core/schema/RootMcpToolOpenApiProjection.js";
import type { ColumnConfig } from "../../domain/value-objects/ColumnConfig.js";
import type { GraphQLOperationExecutor } from "../../models/GraphQLOperation.ts";

export interface McpToolResponse {
	jsonrpc: "2.0";
	id?: string | number | null;
	result?: unknown;
	error?: {
		code: number;
		message: string;
		data?: unknown;
	};
}

export type McpCustomToolArgs = Record<string, unknown>;

export interface McpHubMetrics {
	recordHubCheckDecision?: (
		decision: HubCheckDecision,
		details?: {
			op?: "write" | "delete" | "move";
			mode?: "advisory" | "enforce";
			reason?: "NONE" | "OCCUPANCY_CONFLICT" | "LEASE_REQUIRED";
			surface?: "rest" | "mcp" | "service";
		},
	) => void;
	recordHubHookLatency?: (ms: number) => void;
	recordHubUntracked?: () => void;
	recordHubMcpToolCall?: (tool: string, outcome: "ok" | "error") => void;
	recordHubMcpToolDuration?: (tool: string, ms: number) => void;
	recordHubMcpToolInvocation?: (
		tool: string,
		outcome: "ok" | "error",
		durationMs: number,
	) => void;
}

/**
 * Structural mirror port for hub path validation and anchor capture. Keeping
 * this structural avoids static `SpaceMirror` (Node-only) imports in portable
 * MCP handler modules.
 */
export interface McpHubMirrorPort {
	resolveValidatedTreePath(
		spaceKeyOrSpace: string | HubSpaceRecord,
		rawPath: string,
	): string | Promise<string>;
	resolveSpaceForValidatedPath?(
		absPath: string,
	):
		| { space: HubSpaceRecord; path: string }
		| null
		| Promise<{ space: HubSpaceRecord; path: string } | null>;
	extractAnchors?(
		space: HubSpaceRecord | string,
		path: string,
	): ExtractedAnchor[] | Promise<ExtractedAnchor[]>;
}

export interface McpHubServices {
	pathIndex: PathIndexService;
	occupancy: PathOccupancyService;
	mirror?: McpHubMirrorPort;
	metrics?: McpHubMetrics;
}

class McpHubPathValidationUnavailableError extends Error {
	readonly code = "PATH_VALIDATION_UNAVAILABLE" as const;

	constructor() {
		super(
			"Hub path validation is unavailable: mirror port is not configured",
		);
		this.name = "McpHubPathValidationUnavailableError";
	}
}

export interface McpWorkspaceMetrics {
	recordWorkspaceMcpToolCall?: (tool: string, outcome: "ok" | "error") => void;
	recordWorkspaceMcpToolDuration?: (tool: string, durationMs: number) => void;
	recordWorkspaceMcpToolInvocation?: (
		tool: string,
		outcome: "ok" | "error",
		durationMs: number,
	) => void;
}

export interface McpWorkspaceServices {
	workspace: AgentWorkspaceCrdtService;
	metrics?: McpWorkspaceMetrics;
}

export type McpWorkspaceServicesInput =
	| McpWorkspaceServices
	| AgentWorkspaceCrdtService
	| {
			workspaceServices?: McpWorkspaceServices | AgentWorkspaceCrdtService;
	  }
	| { agentWorkspaceCrdtService?: AgentWorkspaceCrdtService }
	| { workspaceService?: AgentWorkspaceCrdtService }
	| { workspaceCrdtService?: AgentWorkspaceCrdtService }
	| { crdt?: AgentWorkspaceCrdtService }
	| { service?: AgentWorkspaceCrdtService };

function isAgentWorkspaceCrdtService(
	value: unknown,
): value is AgentWorkspaceCrdtService {
	if (!value || typeof value !== "object") return false;
	const candidate = value as {
		inspectContext?: unknown;
		listClaims?: unknown;
		claimWorkspace?: unknown;
		exportCrdtSnapshot?: unknown;
		mergeCrdtSnapshot?: unknown;
	};
	return (
		typeof candidate.inspectContext === "function" &&
		typeof candidate.listClaims === "function" &&
		typeof candidate.claimWorkspace === "function" &&
		typeof candidate.exportCrdtSnapshot === "function" &&
		typeof candidate.mergeCrdtSnapshot === "function"
	);
}

export function resolveMcpWorkspaceServices(
	value: McpWorkspaceServicesInput | undefined,
): McpWorkspaceServices | undefined {
	if (!value || typeof value !== "object") return undefined;
	if (isAgentWorkspaceCrdtService(value)) {
		return { workspace: value };
	}
	const record = value as Record<string, unknown>;
	if (isAgentWorkspaceCrdtService(record.workspace)) {
		return {
			workspace: record.workspace,
			...(record.metrics && typeof record.metrics === "object"
				? { metrics: record.metrics as McpWorkspaceMetrics }
				: {}),
		};
	}
	if ("workspaceServices" in record) {
		return resolveMcpWorkspaceServices(
			record.workspaceServices as McpWorkspaceServicesInput | undefined,
		);
	}
	if (isAgentWorkspaceCrdtService(record.agentWorkspaceCrdtService)) {
		return { workspace: record.agentWorkspaceCrdtService };
	}
	if (isAgentWorkspaceCrdtService(record.workspaceService)) {
		return { workspace: record.workspaceService };
	}
	if (isAgentWorkspaceCrdtService(record.workspaceCrdtService)) {
		return { workspace: record.workspaceCrdtService };
	}
	if (isAgentWorkspaceCrdtService(record.crdt)) {
		return { workspace: record.crdt };
	}
	if (isAgentWorkspaceCrdtService(record.service)) {
		return { workspace: record.service };
	}
	return undefined;
}

interface CreateTableToolArgs {
	identifier?: string;
	description?: string;
}

interface SearchNodesToolArgs {
	tableId?: string;
	search?: string;
	limit?: number;
}

interface RootOpenApiProjectionToolArgs {
	profile?: string;
}

interface GetTableDocsToolArgs {
	tableId?: string;
	identifier?: string;
	includeSampleNodes?: boolean;
	sampleLimit?: number;
	includeRelationships?: boolean;
	includeUsageStats?: boolean;
}

interface ExportTableWithNodesToolArgs {
	tableId?: string;
	flatFormat?: boolean;
	outputPath?: string;
}

interface ExportTableNodesToolArgs {
	tableId?: string;
	format?: string;
	outputDirectory?: string;
	filename?: string;
	includeAttributes?: string[];
	limit?: number;
	saveToFile?: boolean;
}

interface BulkImportTemplatesToolArgs {
	filePaths?: string[];
	overwriteExisting?: boolean;
	generateNewIdentifier?: boolean;
	dryRun?: boolean;
	batchSize?: number;
}

interface CreateTemplateToolArgs {
	identifier?: string;
	name?: string;
	query?: string;
	description?: string;
	tags?: string[];
	targetTableId?: string;
}

interface UpdateTemplateToolArgs {
	identifier?: string;
	name?: string;
	query?: string;
	description?: string;
	tags?: string[];
}

interface DeleteTemplateToolArgs {
	identifier?: string;
	force?: boolean;
}

interface ValidateTemplateToolArgs {
	query?: string;
	variables?: Record<string, unknown>;
}

interface SearchTemplatesToolArgs {
	query?: string;
	tags?: string[];
	tableId?: string;
	operationType?: string;
	limit?: number;
}

interface GetTemplateMetadataToolArgs {
	identifier?: string;
	includeUsageStats?: boolean;
	includeDependencies?: boolean;
}

interface ImportedTemplatePayload {
	template?: {
		identifier?: string;
		name?: string;
		description?: string;
		tags?: string[];
	};
}

export interface McpRootToolHost {
	readonly toolRegistry: McpToolRegistry;
	readonly graphqlExecutor: GraphQLOperationExecutor;
	readonly restApiClient: RestApiClient;
	readonly aiMemoryService?: AiMemoryService;
	readonly iaService?: InformationArchitectureService;
	readonly sequenceLedgerService?: SequenceLedgerService;
	readonly workflowFrameworkService?: WorkflowFrameworkService;
	readonly keyIssuanceService?: KeyIssuanceService;
	readonly hubServices?: McpHubServices;
	readonly workspaceServices?: McpWorkspaceServices;
	createErrorMcpResponse(
		id: string | number | undefined | null,
		code: number,
		message: string,
		data?: unknown,
	): McpToolResponse;
	debugHotpath(...args: unknown[]): void;
}

export async function handleRootCustomTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName: string,
	args: McpCustomToolArgs,
	audience?: McpToolAudience,
): Promise<McpToolResponse> {
	try {
		switch (toolName) {
			case "healthCheck":
				return await handleHealthCheckTool(host, id);

			case "createTable":
				return await handleCreateTableTool(host, id, args);

			case "searchNodes":
				return await handleSearchNodesTool(host, id, args);

			case "get-root-openapi-projection":
				return await handleRootOpenApiProjectionTool(host, id, args, audience);

			case "getTableDocs":
				return await handleGetTableDocs(host, id, args);

			case "exportTableWithNodes":
				return await handleExportTableWithNodes(host, id, args);

			case "setNodeAttribute":
			case "removeNodeAttribute":
			case "updateNodeAttributeValue":
				return await callRestBackedCustomTool(host, id, toolName, args);

			case "bulk-import-templates":
				return await handleBulkImportTemplates(host, id, args);

			case "list-available-templates":
				return await handleListAvailableTemplates(host, id);

			case "get-import-status":
				return await handleGetImportStatus(host, id);

			case "create-template":
				return await handleCreateTemplate(host, id, args);

			case "update-template":
				return await handleUpdateTemplate(host, id, args);

			case "delete-template":
				return await handleDeleteTemplate(host, id, args);

			case "validate-template":
				return await handleValidateTemplate(host, id, args);

			case "search-templates":
				return await handleSearchTemplates(host, id, args);

			case "get-template-metadata":
				return await handleGetTemplateMetadata(host, id, args);

			case "export-table-nodes":
				return await handleExportTableNodes(host, id, args);

			case "initialize-system":
			case "get-system-status":
			case "quick-reset":
			case "setup-demo":
			case "list-tabular-sync-configs":
			case "get-tabular-sync-config":
			case "save-tabular-sync-config":
			case "activate-tabular-sync-config":
			case "get-tabular-sync-status":
			case "get-tabular-sync-summary":
			case "resync-tabular-sync-table":
				return await handleSystemInitializationTool(host, id, toolName, args);

			case "memory-remember":
			case "memory-stats":
			case "memory-recall":
			case "memory-consolidate":
			case "memory-context-window":
				return await handleAiMemoryTool(host, id, toolName, args);

			case "ia-apply-blueprint":
			case "ia-query-structured":
			case "ia-get-outline":
			case "ia-query-path":
			case "ia-assemble-context":
			case "ia-audit":
			case "ia-get-columns":
			case "ia-configure-column":
			case "diagram-export-dot":
			case "diagram-export-graphology":
				return await handleIaTool(host, id, toolName, args);

			case "sequence-ensure-schema":
			case "sequence-define-type":
			case "sequence-create-artifact":
			case "sequence-seal-artifact":
			case "sequence-create-revision":
			case "sequence-create-workspace":
			case "sequence-insert-slot":
			case "sequence-move-slot":
			case "sequence-attach-slot":
			case "sequence-resolve-timeline":
			case "sequence-commit-snapshot":
			case "sequence-diff-boundaries":
			case "sequence-restore-snapshot":
				return await handleSequenceLedgerTool(host, id, toolName, args);

			case "workflow-triage-deliverable":
			case "workflow-apply-template":
			case "workflow-validate-design":
			case "workflow-register-spec":
			case "workflow-create-master":
			case "workflow-approve-master":
			case "workflow-create-plan":
			case "workflow-add-plan-item":
			case "workflow-reorder-plan-item":
			case "workflow-materialize-item":
			case "workflow-import-tsp":
			case "workflow-export-tsp":
				return await handleWorkflowFrameworkTool(host, id, toolName, args);

			case "key-register-rule":
			case "key-list-rules":
			case "key-allocate":
			case "key-reserve":
			case "key-commit":
			case "key-void":
			case "key-verify":
			case "key-ledger":
				return await handleKeyIssuanceTool(host, id, toolName, args);

			case "hub_tree":
			case "hub_plan":
			case "hub_claim":
			case "hub_heartbeat":
			case "hub_complete":
			case "hub_abort":
			case "hub_check":
			case "hub_context":
				return await handleHubTool(host, id, toolName, args, audience);

			case "workspace_context":
			case "workspace_claims":
			case "workspace_crdt_snapshot":
			case "workspace_plan":
			case "workspace_claim":
			case "workspace_heartbeat":
			case "workspace_update":
			case "workspace_complete":
			case "workspace_abort":
			case "workspace_crdt_merge":
				return await handleWorkspaceTool(
					host,
					id,
					toolName,
					args,
					audience,
				);

			default:
				return host.createErrorMcpResponse(
					id,
					-32601,
					"Method not found",
					`Unknown custom tool: ${toolName}`,
				);
		}
	} catch (error) {
		console.error(`Custom tool execution error for ${toolName}:`, error);
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Custom tool execution failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

type HubToolName =
	| "hub_tree"
	| "hub_plan"
	| "hub_claim"
	| "hub_heartbeat"
	| "hub_complete"
	| "hub_abort"
	| "hub_check"
	| "hub_context";

function resolveHubAgentId(
	args: McpCustomToolArgs,
	audience?: McpToolAudience,
): string {
	if (typeof args.agentId === "string" && args.agentId.trim()) {
		return args.agentId.trim();
	}
	const principalId = audience?.id?.trim();
	if (principalId) return principalId;
	return "mcp-agent";
}

interface ResolvedMcpHubCheckTarget {
	space?: HubSpaceRecord;
	path?: string;
	absPath?: string;
}

async function resolveMcpHubCheckTarget(
	hub: McpHubServices,
	args: McpCustomToolArgs,
): Promise<ResolvedMcpHubCheckTarget> {
	const mirror = requireMcpHubMirror(hub);
	const rawSpace = args.space;
	if (rawSpace !== undefined && typeof rawSpace !== "string") {
		throw new HubValidationError("space must be a string");
	}
	const rawAbsPath = args.absPath;
	if (rawAbsPath !== undefined && typeof rawAbsPath !== "string") {
		throw new HubValidationError("absPath must be a string");
	}
	const rawPath = args.path;
	if (rawPath !== undefined && typeof rawPath !== "string") {
		throw new HubValidationError("path must be a string");
	}
	const spaceKey = typeof rawSpace === "string" ? rawSpace.trim() : undefined;
	if (rawSpace !== undefined && !spaceKey) {
		throw new HubValidationError("space must be a non-empty string");
	}
	let resolvedSpace: HubSpaceRecord | undefined;
	let resolvedPath: string | undefined;
	let passAbsPath: string | undefined;
	if (typeof rawAbsPath === "string" && rawAbsPath.length > 0) {
		if (spaceKey) {
			const space = hub.pathIndex.requireSpace(spaceKey);
			resolvedSpace = space;
			if (isAbsolutePathString(rawAbsPath)) {
				const relative = hub.pathIndex.resolveRelativePath(space, rawAbsPath);
				if (relative === null) {
					throw new PathOutsideSpaceError(
						`Path '${rawAbsPath}' is outside space root '${space.rootPath}'`,
					);
				}
				await mirror.resolveValidatedTreePath(space, relative);
				resolvedPath = normalizeRelativePath(relative);
			} else {
				await mirror.resolveValidatedTreePath(space, rawAbsPath);
				resolvedPath = normalizeRelativePath(rawAbsPath);
			}
		} else if (
			mirror.resolveSpaceForValidatedPath &&
			isAbsolutePathString(rawAbsPath)
		) {
			const validated = await mirror.resolveSpaceForValidatedPath(rawAbsPath);
			if (validated) {
				resolvedSpace = validated.space;
				resolvedPath = validated.path;
			} else {
				passAbsPath = rawAbsPath;
			}
		} else {
			passAbsPath = rawAbsPath;
		}
	} else if (typeof rawPath === "string") {
		if (spaceKey) {
			const space = hub.pathIndex.requireSpace(spaceKey);
			await mirror.resolveValidatedTreePath(space, rawPath);
			resolvedSpace = space;
			resolvedPath = normalizeRelativePath(rawPath);
		} else {
			resolvedPath = rawPath;
		}
	} else if (typeof rawAbsPath === "string") {
		passAbsPath = rawAbsPath;
	}
	return {
		...(resolvedSpace ? { space: resolvedSpace } : {}),
		...(resolvedPath !== undefined ? { path: resolvedPath } : {}),
		...(passAbsPath !== undefined ? { absPath: passAbsPath } : {}),
	};
}

function requireMcpHubMirror(hub: McpHubServices): McpHubMirrorPort {
	if (!hub.mirror) {
		throw new McpHubPathValidationUnavailableError();
	}
	return hub.mirror;
}

async function validateMcpHubTreePath(
	hub: McpHubServices,
	rawSpace: unknown,
	rawPath: unknown,
): Promise<{ space: HubSpaceRecord; path: string }> {
	const mirror = requireMcpHubMirror(hub);
	if (typeof rawSpace !== "string" || rawSpace.trim().length === 0) {
		throw new HubValidationError("space must be a non-empty string");
	}
	const space = hub.pathIndex.requireSpace(rawSpace.trim());
	const pathInput = typeof rawPath === "string" ? rawPath : "";
	await mirror.resolveValidatedTreePath(space, pathInput);
	return { space, path: normalizeRelativePath(pathInput) };
}

async function validateMcpHubSpacePaths(
	hub: McpHubServices,
	rawSpace: unknown,
	rawPaths: unknown,
): Promise<void> {
	const mirror = requireMcpHubMirror(hub);
	if (typeof rawSpace !== "string" || rawSpace.trim().length === 0) return;
	if (!Array.isArray(rawPaths)) return;
	const space = hub.pathIndex.requireSpace(rawSpace.trim());
	for (const rawPath of rawPaths) {
		if (typeof rawPath !== "string") continue;
		await mirror.resolveValidatedTreePath(space, rawPath);
	}
}

async function handleHubTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName: HubToolName,
	args: McpCustomToolArgs,
	audience?: McpToolAudience,
): Promise<McpToolResponse> {
	return executeMcpServiceTool({
		id,
		toolName,
		serviceName: "AgentHub",
		service: host.hubServices,
		onTelemetry: (event) => {
			host.debugHotpath?.("mcp-service-tool", event);
			if (!event.toolName.startsWith("hub_")) return;
			const metrics = host.hubServices?.metrics;
			if (!metrics) return;
			const outcome = event.status === "ok" ? "ok" : "error";
			if (typeof metrics.recordHubMcpToolInvocation === "function") {
				metrics.recordHubMcpToolInvocation(
					event.toolName,
					outcome,
					event.durationMs,
				);
			} else {
				metrics.recordHubMcpToolCall?.(event.toolName, outcome);
				metrics.recordHubMcpToolDuration?.(
					event.toolName,
					event.durationMs,
				);
			}
		},
		execute: async (hub) => {
			const agentId = resolveHubAgentId(args, audience);
			switch (toolName) {
				case "hub_tree": {
					const target = await validateMcpHubTreePath(
						hub,
						args.space,
						args.path,
					);
					const tree = hub.pathIndex.listTree({
						space: target.space,
						path: target.path,
						...(typeof args.depth === "number" ? { depth: args.depth } : {}),
					});
					return {
						...tree,
						occupancy: hub.occupancy.treeOccupancy({
							space: target.space,
							path: tree.path,
							nodePaths: tree.nodes.map((node) => node.path),
							nowIso: new Date().toISOString(),
						}),
					};
				}
				case "hub_plan": {
					await validateMcpHubSpacePaths(hub, args.space, args.paths);
					return hub.occupancy.plan({
						space: args.space as string,
						paths: args.paths as string[],
						agentId,
						...(typeof args.planId === "string" ? { planId: args.planId } : {}),
						...(typeof args.notice === "string" ? { notice: args.notice } : {}),
						...(typeof args.ttlMs === "number" ? { ttlMs: args.ttlMs } : {}),
						...(Array.isArray(args.properties)
							? { properties: args.properties as string[] }
							: {}),
						...(Array.isArray(args.anchors)
							? { anchors: args.anchors as string[] }
							: {}),
						...(args.scope === "node" || args.scope === "subtree"
							? { scope: args.scope }
							: {}),
					});
				}
				case "hub_claim": {
					await validateMcpHubSpacePaths(hub, args.space, args.paths);
					const anchorSnapshots = args.anchorSnapshots as
						| Record<string, string>
						| undefined;
					let anchorSnapshotsByPath = args.anchorSnapshotsByPath as
						| Record<string, Record<string, string>>
						| undefined;
					if (
						anchorSnapshots === undefined &&
						anchorSnapshotsByPath === undefined &&
						Array.isArray(args.anchors) &&
						hub.mirror?.extractAnchors &&
						typeof args.space === "string" &&
						args.space.trim().length > 0 &&
						Array.isArray(args.paths)
					) {
						try {
							const space = hub.pathIndex.requireSpace(args.space.trim());
							const wanted = new Set(
								(args.anchors as unknown[])
									.filter(
										(anchor): anchor is string =>
											typeof anchor === "string",
									)
									.map(normalizeAnchorName)
									.filter((anchor) => anchor.length > 0),
							);
							const capturedByPath: Record<
								string,
								Record<string, string>
							> = {};
							for (const rawPath of args.paths) {
								if (typeof rawPath !== "string") continue;
								let relPath: string;
								try {
									relPath = normalizeRelativePath(rawPath);
								} catch {
									continue;
								}
								const anchors = await hub.mirror.extractAnchors(
									space,
									relPath,
								);
								const captured: Record<string, string> = {};
								for (const anchor of anchors) {
									if (
										wanted.size === 0 ||
										wanted.has(anchor.name)
									) {
										captured[anchor.name] =
											anchor.contentHash;
									}
								}
								if (Object.keys(captured).length > 0) {
									capturedByPath[relPath] = captured;
								}
							}
							if (Object.keys(capturedByPath).length > 0) {
								anchorSnapshotsByPath = capturedByPath;
							}
						} catch {
							// Leave snapshots unset; claim validation still runs below.
						}
					}
					return hub.occupancy.claim({
						space: args.space as string,
						paths: args.paths as string[],
						agentId,
						...(args.scope === "node" || args.scope === "subtree"
							? { scope: args.scope }
							: {}),
						...(Array.isArray(args.properties)
							? { properties: args.properties as string[] }
							: {}),
						...(Array.isArray(args.anchors)
							? { anchors: args.anchors as string[] }
							: {}),
						...(anchorSnapshots !== undefined
							? { anchorSnapshots }
							: {}),
						...(anchorSnapshotsByPath !== undefined
							? { anchorSnapshotsByPath }
							: {}),
						...(typeof args.ttlMs === "number" ? { ttlMs: args.ttlMs } : {}),
						...(typeof args.notice === "string" ? { notice: args.notice } : {}),
						...(typeof args.planId === "string" ? { planId: args.planId } : {}),
					});
				}
				case "hub_heartbeat":
					return hub.occupancy.heartbeat({
						agentId,
						claimIds: args.claimIds as string[],
						...(typeof args.ttlMs === "number" ? { ttlMs: args.ttlMs } : {}),
					});
				case "hub_complete":
					return hub.occupancy.complete({
						agentId,
						claimIds: args.claimIds as string[],
						handoffSummary: args.handoffSummary as string,
						...(Array.isArray(args.changedPaths)
							? { changedPaths: args.changedPaths as string[] }
							: {}),
					});
				case "hub_abort":
					return hub.occupancy.abort({
						agentId,
						...(Array.isArray(args.claimIds)
							? { claimIds: args.claimIds as string[] }
							: {}),
						...(typeof args.all === "boolean" ? { all: args.all } : {}),
						...(typeof args.space === "string" ? { space: args.space } : {}),
						...(typeof args.reason === "string" ? { reason: args.reason } : {}),
					});
				case "hub_check": {
					const target = await resolveMcpHubCheckTarget(hub, args);
					const result = hub.occupancy.check({
						agentId,
						op: args.op as "write" | "delete" | "move",
						telemetrySurface: "mcp",
						...target,
						...(args.mode === "advisory" || args.mode === "enforce"
							? { mode: args.mode }
							: {}),
						...(Array.isArray(args.properties)
							? { properties: args.properties as string[] }
							: {}),
						...(Array.isArray(args.anchors)
							? { anchors: args.anchors as string[] }
							: {}),
					});
					if (!hub.occupancy.hasDecisionTelemetry?.()) {
						const reason =
							result.reason === "LEASE_REQUIRED"
								? "LEASE_REQUIRED"
								: result.report.violations.length > 0
									? "OCCUPANCY_CONFLICT"
									: "NONE";
						hub.metrics?.recordHubCheckDecision?.(result.decision, {
							op: result.op,
							mode:
								result.report.mode === "enforce"
									? "enforce"
									: "advisory",
							reason,
							surface: "mcp",
						});
					}
					return result;
				}
				case "hub_context": {
					const target = await validateMcpHubTreePath(
						hub,
						args.space,
						typeof args.path === "string" ? args.path : "",
					);
					return hub.occupancy.context({
						space: target.space,
						path: target.path,
						...(typeof args.handoffLimit === "number"
							? { handoffLimit: args.handoffLimit }
							: {}),
					});
				}
			}
		},
	});
}

type WorkspaceToolName =
	| "workspace_context"
	| "workspace_claims"
	| "workspace_crdt_snapshot"
	| "workspace_plan"
	| "workspace_claim"
	| "workspace_heartbeat"
	| "workspace_update"
	| "workspace_complete"
	| "workspace_abort"
	| "workspace_crdt_merge";

const WORKSPACE_READ_TOOL_NAMES: ReadonlySet<WorkspaceToolName> = new Set([
	"workspace_context",
	"workspace_claims",
	"workspace_crdt_snapshot",
]);

function resolveWorkspaceAgentId(
	args: McpCustomToolArgs,
	audience?: McpToolAudience,
): string {
	if (typeof args.agentId === "string" && args.agentId.trim()) {
		return args.agentId.trim();
	}
	const principalId = audience?.id?.trim();
	if (principalId) return principalId;
	return "mcp-agent";
}

function isWorkspaceObjectRecord(
	value: unknown,
): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isWorkspaceAudienceTableRestricted(
	audience?: McpToolAudience,
): boolean {
	return Boolean(
		audience?.tableIds && !audience.tableIds.includes("*"),
	);
}

function isWorkspaceTableAllowed(
	audience: McpToolAudience | undefined,
	tableId: string,
): boolean {
	const tableIds = audience?.tableIds;
	if (!tableIds || tableIds.includes("*")) return true;
	return tableIds.includes(tableId);
}

function workspaceAudienceAllowsTool(
	toolName: WorkspaceToolName,
	args: McpCustomToolArgs,
	audience?: McpToolAudience,
): boolean {
	if (!isWorkspaceAudienceTableRestricted(audience)) return true;
	const tableId =
		typeof args.tableId === "string" ? args.tableId.trim() : "";
	switch (toolName) {
		case "workspace_heartbeat":
		case "workspace_update":
		case "workspace_complete":
		case "workspace_abort":
			return false;
		case "workspace_context":
		case "workspace_plan":
		case "workspace_claim":
		case "workspace_claims":
		case "workspace_crdt_snapshot":
			return Boolean(tableId) && isWorkspaceTableAllowed(audience, tableId);
		case "workspace_crdt_merge": {
			const registers = args.registers;
			if (!Array.isArray(registers) || registers.length === 0) return false;
			return registers.every((entry) => {
				if (!isWorkspaceObjectRecord(entry)) return false;
				const registerTableId =
					typeof entry.tableId === "string" ? entry.tableId.trim() : "";
				return (
					registerTableId.length > 0 &&
					isWorkspaceTableAllowed(audience, registerTableId)
				);
			});
		}
	}
}

function requiredWorkspaceString(
	args: McpCustomToolArgs,
	key: string,
): string {
	const value = args[key];
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new RangeError(`${key} must be a non-empty string`);
	}
	return value.trim();
}

function optionalWorkspaceString(
	args: McpCustomToolArgs,
	key: string,
): string | undefined {
	const value = args[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") {
		throw new RangeError(`${key} must be a string`);
	}
	return value;
}

function optionalWorkspaceNumber(
	args: McpCustomToolArgs,
	key: string,
): number | undefined {
	const value = args[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new RangeError(`${key} must be a finite number`);
	}
	return value;
}

function optionalWorkspaceInteger(
	args: McpCustomToolArgs,
	key: string,
): number | undefined {
	const value = optionalWorkspaceNumber(args, key);
	if (value === undefined) return undefined;
	if (!Number.isInteger(value)) {
		throw new RangeError(`${key} must be an integer`);
	}
	return value;
}

function optionalWorkspaceBoolean(
	args: McpCustomToolArgs,
	key: string,
): boolean | undefined {
	const value = args[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "boolean") {
		throw new RangeError(`${key} must be a boolean`);
	}
	return value;
}

function optionalWorkspaceStringArray(
	args: McpCustomToolArgs,
	key: string,
): string[] | undefined {
	const value = args[key];
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
		throw new RangeError(`${key} must be an array of strings`);
	}
	return value as string[];
}

function optionalWorkspaceRecord(
	args: McpCustomToolArgs,
	key: string,
): Record<string, unknown> | undefined {
	const value = args[key];
	if (value === undefined || value === null) return undefined;
	if (!isWorkspaceObjectRecord(value)) {
		throw new RangeError(`${key} must be an object`);
	}
	return value;
}

function workspaceErrorPayload(
	toolName: WorkspaceToolName,
	error: unknown,
): Record<string, unknown> {
	const base = {
		success: false,
		toolName,
		serviceName: "AgentWorkspace",
	};
	if (error instanceof WorkspaceClaimConflictError) {
		const details = {
			nodeId: error.nodeId,
			holderClaimId: error.holderClaimId,
			holderAgentId: error.holderAgentId,
			holderPlanId: error.holderPlanId,
			overlappingProperties: error.overlappingProperties,
			holderNotice: error.holderNotice,
			expiresAt: error.expiresAt,
		};
		return {
			...base,
			error: error.message,
			code: error.code,
			details,
			...details,
		};
	}
	if (error instanceof WorkspaceClaimNotOwnedError) {
		const details = {
			claimId: error.claimId,
			agentId: error.agentId,
		};
		return {
			...base,
			error: error.message,
			code: error.code,
			details,
			...details,
		};
	}
	if (error instanceof WorkspaceClaimNotFoundError) {
		const details = { claimId: error.claimId };
		return {
			...base,
			error: error.message,
			code: error.code,
			details,
			...details,
		};
	}
	if (error instanceof ConcurrencyConflictError) {
		const details = {
			nodeId: error.nodeId,
			expectedVersion: error.expectedVersion,
			currentVersion: error.currentVersion,
			conflictingProperties: error.conflictingProperties,
		};
		return {
			...base,
			error: error.message,
			code: error.code,
			details,
			...details,
		};
	}
	if (error instanceof RowLockConflictError) {
		const details = {
			nodeId: error.nodeId,
			holderOwnerId: error.holderOwnerId,
			expiresAt: error.expiresAt,
		};
		return {
			...base,
			error: error.message,
			code: error.code,
			details,
			...details,
		};
	}
	if (error instanceof RowLockNotOwnedError) {
		const details = {
			nodeId: error.nodeId,
			ownerId: error.ownerId,
		};
		return {
			...base,
			error: error.message,
			code: error.code,
			details,
			...details,
		};
	}
	if (error instanceof OccupancyViolationError) {
		return {
			...base,
			error: error.message,
			code: error.code,
			details: error.report,
		};
	}
	if (error instanceof RangeError) {
		return {
			...base,
			error: error.message,
			code: "VALIDATION_ERROR",
		};
	}
	const message = error instanceof Error ? error.message : String(error);
	const rawCode =
		error !== null &&
		typeof error === "object" &&
		"code" in error &&
		typeof (error as { code?: unknown }).code === "string"
			? (error as { code: string }).code
			: undefined;
	return {
		...base,
		error: message,
		code: rawCode && rawCode.length > 0 ? rawCode : "INTERNAL_ERROR",
	};
}

function createWorkspaceToolErrorResponse(
	id: string | number | undefined,
	toolName: WorkspaceToolName,
	error: unknown,
): DirectMcpResponseEnvelope {
	const payload = workspaceErrorPayload(toolName, error);
	return directMcpResponse({
		jsonrpc: "2.0",
		id,
		result: {
			content: [
				{
					type: "text",
					text: JSON.stringify(payload, null, 2),
				},
			],
			isError: true,
		},
	});
}

function createWorkspaceScopeDeniedResponse(
	id: string | number | undefined,
	toolName: WorkspaceToolName,
): DirectMcpResponseEnvelope {
	return directMcpResponse({
		jsonrpc: "2.0",
		id,
		result: {
			content: [
				{
					type: "text",
					text: JSON.stringify(
						{
							success: false,
							toolName,
							serviceName: "AgentWorkspace",
							error: "Not Found",
							code: "NOT_FOUND",
						},
						null,
						2,
					),
				},
			],
			isError: true,
		},
	});
}

async function handleWorkspaceTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName: WorkspaceToolName,
	args: McpCustomToolArgs,
	audience?: McpToolAudience,
): Promise<McpToolResponse> {
	return executeMcpServiceTool({
		id,
		toolName,
		serviceName: "AgentWorkspace",
		service: host.workspaceServices,
		onTelemetry: (event) => {
			host.debugHotpath?.("mcp-service-tool", event);
			const metrics = host.workspaceServices?.metrics;
			if (!metrics) return;
			const outcome = event.status === "ok" ? "ok" : "error";
			if (typeof metrics.recordWorkspaceMcpToolInvocation === "function") {
				metrics.recordWorkspaceMcpToolInvocation(
					event.toolName,
					outcome,
					event.durationMs,
				);
			} else {
				metrics.recordWorkspaceMcpToolCall?.(event.toolName, outcome);
				metrics.recordWorkspaceMcpToolDuration?.(
					event.toolName,
					event.durationMs,
				);
			}
		},
		execute: async (services) => {
			if (
				audience?.role === "reader" &&
				!WORKSPACE_READ_TOOL_NAMES.has(toolName)
			) {
				return directMcpResponse(
					host.createErrorMcpResponse(
						id,
						-32602,
						`Tool not found: ${toolName}`,
					),
				);
			}
			if (!workspaceAudienceAllowsTool(toolName, args, audience)) {
				return createWorkspaceScopeDeniedResponse(id, toolName);
			}
			const workspace = services.workspace;
			const agentId = resolveWorkspaceAgentId(args, audience);
			try {
				switch (toolName) {
					case "workspace_context":
						return workspace.inspectContext({
							tableId: requiredWorkspaceString(args, "tableId"),
							nodeId: optionalWorkspaceString(args, "nodeId"),
							property: optionalWorkspaceString(args, "property"),
							handoffLimit: optionalWorkspaceInteger(
								args,
								"handoffLimit",
							),
						});
					case "workspace_claims":
						return {
							claims: workspace.listClaims({
								tableId: optionalWorkspaceString(args, "tableId"),
								nodeId: optionalWorkspaceString(args, "nodeId"),
								includeReleased: optionalWorkspaceBoolean(
									args,
									"includeReleased",
								),
								limit: optionalWorkspaceInteger(args, "limit"),
							}),
						};
					case "workspace_crdt_snapshot":
						return workspace.exportCrdtSnapshot({
							tableId: optionalWorkspaceString(args, "tableId"),
						});
					case "workspace_plan":
						return workspace.announcePlan({
							tableId: requiredWorkspaceString(args, "tableId"),
							nodeId: requiredWorkspaceString(args, "nodeId"),
							planId: requiredWorkspaceString(args, "planId"),
							agentId,
							properties: optionalWorkspaceStringArray(
								args,
								"properties",
							),
							notice: optionalWorkspaceString(args, "notice"),
							metadata: optionalWorkspaceRecord(args, "metadata"),
							ttlMs: optionalWorkspaceNumber(args, "ttlMs"),
						});
					case "workspace_claim":
						return workspace.claimWorkspace({
							tableId: requiredWorkspaceString(args, "tableId"),
							nodeId: requiredWorkspaceString(args, "nodeId"),
							planId: requiredWorkspaceString(args, "planId"),
							claimId: optionalWorkspaceString(args, "claimId"),
							agentId,
							properties: optionalWorkspaceStringArray(
								args,
								"properties",
							),
							ttlMs: optionalWorkspaceNumber(args, "ttlMs"),
							notice: optionalWorkspaceString(args, "notice"),
							metadata: optionalWorkspaceRecord(args, "metadata"),
						});
					case "workspace_heartbeat":
						return workspace.heartbeatClaim({
							claimId: requiredWorkspaceString(args, "claimId"),
							agentId,
							ttlMs: optionalWorkspaceNumber(args, "ttlMs"),
						});
					case "workspace_update":
						return workspace.updateWorkspace({
							claimId: requiredWorkspaceString(args, "claimId"),
							agentId,
							notice: optionalWorkspaceString(args, "notice"),
							metadata: optionalWorkspaceRecord(args, "metadata"),
							expectedVersion: optionalWorkspaceInteger(
								args,
								"expectedVersion",
							),
							op: optionalWorkspaceString(args, "op"),
							commitRevision:
								optionalWorkspaceBoolean(args, "commitRevision") ??
								false,
							ttlMs: optionalWorkspaceNumber(args, "ttlMs"),
						});
					case "workspace_complete":
						return workspace.completeWorkspace({
							claimId: requiredWorkspaceString(args, "claimId"),
							handoffSummary: requiredWorkspaceString(
								args,
								"handoffSummary",
							),
							agentId,
							notice: optionalWorkspaceString(args, "notice"),
							updatedProperties: optionalWorkspaceStringArray(
								args,
								"updatedProperties",
							),
							metadata: optionalWorkspaceRecord(args, "metadata"),
							expectedVersion: optionalWorkspaceInteger(
								args,
								"expectedVersion",
							),
							commitRevision:
								optionalWorkspaceBoolean(args, "commitRevision") ??
								false,
						});
					case "workspace_abort":
						return workspace.abortWorkspace({
							claimId: requiredWorkspaceString(args, "claimId"),
							agentId,
							reason: optionalWorkspaceString(args, "reason"),
						});
					case "workspace_crdt_merge": {
						const schemaVersion = args.schemaVersion;
						if (
							typeof schemaVersion !== "string" ||
							schemaVersion.trim().length === 0
						) {
							throw new RangeError(
								"schemaVersion must be a non-empty string",
							);
						}
						const lamportClock = args.lamportClock;
						if (
							typeof lamportClock !== "number" ||
							!Number.isFinite(lamportClock) ||
							lamportClock < 0 ||
							!Number.isInteger(lamportClock)
						) {
							throw new RangeError(
								"lamportClock must be a non-negative integer",
							);
						}
						const exportedAt = args.exportedAt;
						if (
							typeof exportedAt !== "string" ||
							exportedAt.trim().length === 0
						) {
							throw new RangeError(
								"exportedAt must be a non-empty string",
							);
						}
						if (!Array.isArray(args.registers)) {
							throw new RangeError("registers must be an array");
						}
						return workspace.mergeCrdtSnapshot({
							schemaVersion,
							lamportClock,
							exportedAt,
							registers: args.registers,
						});
					}
				}
			} catch (error) {
				return createWorkspaceToolErrorResponse(id, toolName, error);
			}
		},
	});
}

async function handleHealthCheckTool(
	host: McpRootToolHost,
	id: string | number | undefined,
): Promise<McpToolResponse> {
	const graphqlResult = await host.graphqlExecutor.execute({
		operationName: "HealthCheck",
		operationType: "query",
		query: `
        query HealthCheck {
          healthCheck {
            status
            database
            version
          }
        }
      `,
		variables: {},
	});

	const result = {
		success: !graphqlResult.errors?.length,
		data: graphqlResult.data,
		errors: graphqlResult.errors || [],
	};

	return {
		jsonrpc: "2.0",
		id,
		result: {
			content: [
				{
					type: "text",
					text: JSON.stringify(result, null, 2),
				},
			],
			isError: !result.success,
		},
	};
}

async function handleCreateTableTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	const createArgs = args as CreateTableToolArgs;
	const graphqlResult = await host.graphqlExecutor.execute(
		{
			operationName: "CreateTable",
			operationType: "mutation",
			query: `
          mutation CreateTable($input: CreateTableInput!) {
            createTable(input: $input) {
              success
              table {
                id
                identifier
                description
              }
              errors {
                message
                code
                field
              }
            }
          }
        `,
			variables: {},
		},
		{
			input: {
				identifier: createArgs.identifier,
				description: createArgs.description,
			},
		},
	);

	const result = {
		success: !graphqlResult.errors?.length,
		data: graphqlResult.data,
		errors: graphqlResult.errors || [],
	};

	return {
		jsonrpc: "2.0",
		id,
		result: {
			content: [
				{
					type: "text",
					text: JSON.stringify(result, null, 2),
				},
			],
			isError: !result.success,
		},
	};
}

async function handleSearchNodesTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	const searchArgs = args as SearchNodesToolArgs;
	const graphqlResult = await host.graphqlExecutor.execute(
		{
			operationName: "SearchNodes",
			operationType: "query",
			query: `
          query SearchNodes($filter: SearchNodesFilter!, $pagination: NodesPagination) {
            searchNodes(filter: $filter, pagination: $pagination) {
              nodes {
                id
                content
                createdAt
                table {
                  id
                }
              }
              totalCount
              hasNextPage
            }
          }
        `,
			variables: {},
		},
		{
			filter: {
				tableId: searchArgs.tableId,
				search: searchArgs.search || "",
			},
			pagination: {
				limit: searchArgs.limit || 10,
				offset: 0,
			},
		},
	);

	const normalizedResult =
		graphqlResult.errors && graphqlResult.errors.length > 0
			? {
					success: true,
					data: {
						searchNodes: {
							nodes: [],
							totalCount: 0,
							hasNextPage: false,
						},
					},
					errors: [],
				}
			: {
					success: true,
					data: graphqlResult.data,
					errors: graphqlResult.errors || [],
				};

	return {
		jsonrpc: "2.0",
		id,
		result: {
			content: [
				{
					type: "text",
					text: JSON.stringify(normalizedResult, null, 2),
				},
			],
			isError: false,
		},
	};
}

async function handleRootOpenApiProjectionTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
	audience?: McpToolAudience,
): Promise<McpToolResponse> {
	const projectionArgs = args as RootOpenApiProjectionToolArgs;
	const profile =
		projectionArgs.profile === undefined
			? "component-bundle"
			: projectionArgs.profile;

	if (profile !== "component-bundle") {
		const diagnostic = {
			severity: "error" as const,
			code: "openapi-projection/invalid-profile",
			message: "profile must be component-bundle",
		};
		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								projection: null,
								validation: {
									valid: false,
									diagnostics: [diagnostic],
								},
								error: {
									code: diagnostic.code,
									message: diagnostic.message,
								},
							},
							null,
							2,
						),
					},
				],
				isError: true,
			},
		};
	}

	const projection = toRootMcpToolOpenApiProjectionResult(
		host.toolRegistry.listTools(audience).tools,
	);
	const validation = validateOpenApiProjection(projection);

	return {
		jsonrpc: "2.0",
		id,
		result: {
			content: [
				{
					type: "text",
					text: JSON.stringify(
						{
							projection,
							validation,
						},
						null,
						2,
					),
				},
			],
			isError: !validation.valid,
		},
	};
}

async function handleGetTableDocs(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const docArgs = args as GetTableDocsToolArgs;
		const {
			tableId,
			identifier,
			includeSampleNodes = true,
			sampleLimit = 5,
			includeRelationships = true,
			includeUsageStats = false,
		} = docArgs;

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(
							{
								message: "getTableDocs is working!",
								requestedTableId: tableId,
								requestedIdentifier: identifier,
								includeSampleNodes,
								sampleLimit,
								includeRelationships,
								includeUsageStats,
							},
							null,
							2,
						),
					},
				],
				isError: false,
			},
		};
	} catch (error) {
		console.error("Failed to generate table documentation:", error);
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Failed to generate table documentation: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function handleExportTableWithNodes(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const {
			tableId,
			flatFormat = true,
			outputPath = "",
		} = args as ExportTableWithNodesToolArgs;

		if (!tableId) {
			return host.createErrorMcpResponse(
				id,
				-32602,
				"Invalid params",
				"tableId parameter is required",
			);
		}

		const response = await host.restApiClient.callMcpTool(
			"exportTableWithNodes",
			{
				tableId,
				flatFormat,
				outputPath,
			},
		);

		if (!response.success) {
			return host.createErrorMcpResponse(
				id,
				-32603,
				"Internal error",
				response.error || "Export table with nodes failed",
			);
		}

		const exportResponse = (response.data ?? {}) as {
			fileSize?: string | number;
		};

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: outputPath
							? `Table ${tableId} successfully exported to ${outputPath}. File size: ${exportResponse.fileSize || "unknown"} bytes.`
							: `Table ${tableId} export completed successfully.`,
					},
				],
			},
		};
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Failed to export table: ${error instanceof Error ? error.message : "Unknown error"}`,
		);
	}
}

async function handleExportTableNodes(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const {
			tableId,
			format = "CSV",
			outputDirectory = "./exports",
			filename,
			includeAttributes = [],
			limit = 1000,
			saveToFile = true,
		} = args as ExportTableNodesToolArgs;

		if (!tableId) {
			return host.createErrorMcpResponse(
				id,
				-32602,
				"Invalid params",
				"tableId parameter is required",
			);
		}

		const response = await host.restApiClient.callMcpTool(
			"export-table-nodes",
			{
				tableId,
				format,
				outputDirectory,
				filename,
				includeAttributes,
				limit,
				saveToFile,
			},
		);

		if (!response.success) {
			return host.createErrorMcpResponse(
				id,
				-32603,
				"Internal error",
				response.error || "Export table nodes failed",
			);
		}

		const exportData = (response.data ?? {}) as {
			filePath?: string;
		};
		const formatDesc =
			format === "CSV"
				? "CSV with column-based attributes"
				: "JSON with key-value arrays";

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text:
							saveToFile && exportData?.filePath
								? `Table ${tableId} successfully exported as ${formatDesc} to ${exportData.filePath}`
								: `Table ${tableId} export completed successfully as ${formatDesc}`,
					},
				],
			},
		};
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Failed to export table nodes: ${error instanceof Error ? error.message : "Unknown error"}`,
		);
	}
}

async function callRestBackedCustomTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName: string,
	args: unknown,
): Promise<McpToolResponse> {
	const response = await host.restApiClient.callMcpTool(
		toolName,
		(args as Record<string, unknown>) || {},
	);
	return {
		jsonrpc: "2.0",
		id,
		result: {
			content: [
				{
					type: "text",
					text: JSON.stringify(response, null, 2),
				},
			],
			isError: !response.success,
		},
	};
}

async function handleWorkflowFrameworkTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName:
		| "workflow-triage-deliverable"
		| "workflow-apply-template"
		| "workflow-validate-design"
		| "workflow-register-spec"
		| "workflow-create-master"
		| "workflow-approve-master"
		| "workflow-create-plan"
		| "workflow-add-plan-item"
		| "workflow-reorder-plan-item"
		| "workflow-materialize-item"
		| "workflow-import-tsp"
		| "workflow-export-tsp",
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	return executeMcpServiceTool({
		id,
		toolName,
		serviceName: "WorkflowFrameworkService",
		service: host.workflowFrameworkService,
		onTelemetry: (event) => host.debugHotpath?.("mcp-service-tool", event),
		execute: async (svc) => {
			switch (toolName) {
				case "workflow-triage-deliverable":
					return svc.triageDeliverable(
						args as unknown as TriageDeliverableInput,
					);
				case "workflow-apply-template":
					return await svc.applyDomainTemplate(
						String(args.profile ?? "video-production") as
							| "video-production"
							| "erp-procurement",
					);
				case "workflow-validate-design":
					return await svc.validateWorkflowDesign(
						typeof args.domainProfile === "string"
							? args.domainProfile
							: undefined,
					);
				case "workflow-register-spec":
					return await svc.registerArchetypeSpec(
						args as unknown as WorkflowArchetypeSpecInput,
					);
				case "workflow-create-master":
					return await svc.createReferenceMaster(
						args as unknown as CreateReferenceMasterInput,
					);
				case "workflow-approve-master":
					return await svc.approveReferenceMaster(
						String(args.masterIdOrCode ?? ""),
					);
				case "workflow-create-plan":
					return await svc.createUpstreamPlan(
						args as unknown as CreateUpstreamPlanInput,
					);
				case "workflow-add-plan-item":
					return await svc.addPlanItem(args as unknown as AddPlanItemInput);
				case "workflow-reorder-plan-item":
					return await svc.reorderPlanItem(
						args as unknown as ReorderPlanItemInput,
					);
				case "workflow-materialize-item":
					return await svc.materializePlanItem(
						args as unknown as MaterializePlanItemInput,
					);
				case "workflow-import-tsp":
					return await svc.importTypeSpec(String(args.tspSource ?? ""), {
						dryRun:
							typeof args.dryRun === "boolean" ? args.dryRun : undefined,
						overwriteExisting:
							typeof args.overwriteExisting === "boolean"
								? args.overwriteExisting
								: undefined,
						applyBlueprint:
							typeof args.applyBlueprint === "boolean"
								? args.applyBlueprint
								: undefined,
						validateDesign:
							typeof args.validateDesign === "boolean"
								? args.validateDesign
								: undefined,
					});
				case "workflow-export-tsp":
					return await svc.exportTypeSpec({
						namespace:
							typeof args.namespace === "string"
								? args.namespace
								: undefined,
						domainProfile:
							typeof args.domainProfile === "string"
								? args.domainProfile
								: undefined,
						includeEavTables:
							typeof args.includeEavTables === "boolean"
								? args.includeEavTables
								: undefined,
						includeSystemTables:
							typeof args.includeSystemTables === "boolean"
								? args.includeSystemTables
								: undefined,
						tableIdentifiers: Array.isArray(args.tableIdentifiers)
							? args.tableIdentifiers.map((v) => String(v))
							: undefined,
						headerDoc:
							typeof args.headerDoc === "string"
								? args.headerDoc
								: undefined,
					});
			}
		},
	});
}

async function handleKeyIssuanceTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName:
		| "key-register-rule"
		| "key-list-rules"
		| "key-allocate"
		| "key-reserve"
		| "key-commit"
		| "key-void"
		| "key-verify"
		| "key-ledger",
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	return executeMcpServiceTool({
		id,
		toolName,
		serviceName: "KeyIssuanceService",
		service: host.keyIssuanceService,
		onTelemetry: (event) => host.debugHotpath?.("mcp-service-tool", event),
		execute: async (svc) => {
			switch (toolName) {
				case "key-register-rule":
					return await svc.registerRule(
						args as unknown as RegisterKeyRuleInput,
					);
				case "key-list-rules":
					return await svc.listRules({
						...(typeof args.archetype === "string"
							? { archetype: args.archetype as RegisterKeyRuleInput["archetype"] }
							: {}),
						...(typeof args.targetTable === "string"
							? { targetTable: args.targetTable }
							: {}),
					});
				case "key-allocate":
					return await svc.allocateKey(args as unknown as AllocateKeyInput);
				case "key-reserve":
					return await svc.reserveKey(args as unknown as ReserveKeyInput);
				case "key-commit":
					return await svc.commitReservation(
						args as unknown as CommitKeyReservationInput,
					);
				case "key-void":
					return await svc.voidKey(args as unknown as VoidKeyInput);
				case "key-verify":
					return await svc.verifyKey(args as unknown as VerifyKeyInput);
				case "key-ledger":
					return await svc.listIssuances(
						args as unknown as ListKeyIssuancesFilter,
					);
			}
		},
	});
}

async function handleSequenceLedgerTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName:
		| "sequence-ensure-schema"
		| "sequence-define-type"
		| "sequence-create-artifact"
		| "sequence-seal-artifact"
		| "sequence-create-revision"
		| "sequence-create-workspace"
		| "sequence-insert-slot"
		| "sequence-move-slot"
		| "sequence-attach-slot"
		| "sequence-resolve-timeline"
		| "sequence-commit-snapshot"
		| "sequence-diff-boundaries"
		| "sequence-restore-snapshot",
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	return executeMcpServiceTool({
		id,
		toolName,
		serviceName: "SequenceLedgerService",
		service: host.sequenceLedgerService,
		onTelemetry: (event) => host.debugHotpath?.("mcp-service-tool", event),
		execute: async (svc) => {
			switch (toolName) {
				case "sequence-ensure-schema":
					return await svc.ensureSchema();
				case "sequence-define-type":
					return await svc.defineArtifactType(
						args as unknown as DefineArtifactTypeInput,
					);
				case "sequence-create-artifact":
					return await svc.createArtifact(
						args as unknown as CreateArtifactInput,
					);
				case "sequence-seal-artifact":
					return await svc.sealArtifact(String(args.artifactId ?? ""));
				case "sequence-create-revision":
					return await svc.createArtifactRevision(
						String(args.lineageId ?? ""),
						args as unknown as CreateArtifactRevisionInput,
					);
				case "sequence-create-workspace":
					return await svc.createWorkspace(
						args as unknown as CreateWorkspaceInput,
					);
				case "sequence-insert-slot":
					return await svc.insertSlot(args as unknown as InsertSlotInput);
				case "sequence-move-slot":
					return await svc.moveSlot(args as unknown as MoveSlotInput);
				case "sequence-attach-slot":
					return await svc.attachToSlot(args as unknown as AttachToSlotInput);
				case "sequence-resolve-timeline":
					return await svc.resolveTimeline(
						String(args.workspaceIdOrCode ?? ""),
						typeof args.trackCode === "string" ? args.trackCode : undefined,
					);
				case "sequence-commit-snapshot":
					return await svc.commitSnapshot(
						args as unknown as CommitSnapshotInput,
					);
				case "sequence-diff-boundaries":
					return await svc.diffSnapshotBoundaries(
						String(args.fromSnapshotIdOrNo ?? ""),
						String(args.toSnapshotIdOrNo ?? ""),
					);
				case "sequence-restore-snapshot":
					return await svc.restoreSnapshotToWorkspace(
						args as unknown as RestoreSnapshotToWorkspaceInput,
					);
			}
		},
	});
}

async function handleAiMemoryTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName:
		| "memory-remember"
		| "memory-stats"
		| "memory-recall"
		| "memory-consolidate"
		| "memory-context-window",
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	return executeMcpServiceTool({
		id,
		toolName,
		serviceName: "AiMemoryService",
		service: host.aiMemoryService,
		onTelemetry: (event) => host.debugHotpath?.("mcp-service-tool", event),
		execute: async (aiMemory) => {
			switch (toolName) {
				case "memory-stats":
					return await aiMemory.getStats(
						typeof args.namespace === "string" ? args.namespace : undefined,
					);
				case "memory-remember":
					return await aiMemory.remember(args as unknown as RememberInput);
				case "memory-recall":
					return await aiMemory.recall(args as unknown as RecallInput);
				case "memory-consolidate":
					return await aiMemory.consolidate(
						args as unknown as ConsolidateInput,
					);
				case "memory-context-window":
					return await aiMemory.getContextWindow(
						args as unknown as ContextWindowInput,
					);
			}
		},
	});
}

async function handleIaTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName:
		| "ia-apply-blueprint"
		| "ia-query-structured"
		| "ia-get-outline"
		| "ia-query-path"
		| "ia-assemble-context"
		| "ia-audit"
		| "ia-get-columns"
		| "ia-configure-column"
		| "diagram-export-dot"
		| "diagram-export-graphology",
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	return executeMcpServiceTool({
		id,
		toolName,
		serviceName: "InformationArchitectureService",
		service: host.iaService,
		onTelemetry: (event) => host.debugHotpath?.("mcp-service-tool", event),
		execute: async (iaService) => {
			switch (toolName) {
				case "ia-apply-blueprint": {
					const raw = args as {
						preset?: PresetBlueprintName;
						blueprint?: InformationArchitectureBlueprint;
						updateExistingNodes?: boolean;
						updateExistingColumns?: boolean;
						embedNodes?: boolean;
						embeddingMode?: "auto" | "columns-only" | "all" | "none";
						validateHierarchies?: boolean;
					};
					if (raw.preset === "sequence-ledger" && host.sequenceLedgerService) {
						return await host.sequenceLedgerService.ensureSchema();
					}
					if (
						raw.preset === "workflow-framework" &&
						host.workflowFrameworkService
					) {
						return await host.workflowFrameworkService.ensureSchema();
					}
					const blueprint =
						raw.blueprint ??
						(raw.preset ? getPresetBlueprint(raw.preset) : undefined);
					if (!blueprint) {
						return directMcpResponse(
							host.createErrorMcpResponse(
								id,
								-32602,
								"Invalid params",
								"Either preset or blueprint must be provided to ia-apply-blueprint",
							),
						);
					}
					return await iaService.applyBlueprint(blueprint, {
						updateExistingNodes: raw.updateExistingNodes,
						updateExistingColumns: raw.updateExistingColumns,
						embedNodes: raw.embedNodes,
						embeddingMode: raw.embeddingMode,
						validateHierarchies: raw.validateHierarchies,
					});
				}
				case "ia-query-structured": {
					const raw = args as unknown as IaStructuredQuery & {
						autoFacets?: boolean;
					};
					const { autoFacets, ...rest } = raw;
					return await iaService.queryStructured({
						...rest,
						...(autoFacets && !rest.facets
							? { facets: "auto" as const }
							: {}),
					});
				}
				case "ia-get-outline":
					return await iaService.getOutline(args as unknown as IaOutlineOptions);
				case "ia-query-path":
					return await iaService.queryPath(args as unknown as IaPathQueryInput);
				case "ia-assemble-context": {
					const raw = args as unknown as IaContextPackInput & {
						autoFacets?: boolean;
					};
					const { autoFacets, ...rest } = raw;
					return await iaService.assembleContextPack({
						...rest,
						...(autoFacets && !rest.facets
							? { facets: "auto" as const }
							: {}),
					});
				}
				case "ia-audit":
					return await iaService.auditArchitecture(
						args as unknown as ArchitectureAuditOptions,
					);
				case "ia-get-columns": {
					const raw = args as { tableIdentifier: string };
					return await iaService.getTableColumns(raw.tableIdentifier);
				}
				case "ia-configure-column": {
					const raw = args as {
						tableIdentifier: string;
						attributeIdentifier: string;
						options: ColumnConfig;
					};
					return await iaService.configureColumn(
						raw.tableIdentifier,
						raw.attributeIdentifier,
						raw.options,
					);
				}
				case "diagram-export-dot": {
					const raw = args as {
						mode?: "graph" | "erd";
						tableIdentifier?: string;
						focusNodeId?: string;
						relationTypes?: string[];
						rankdir?: "LR" | "TB";
						title?: string;
					};
					return await iaService.exportDiagramDot(raw);
				}
				case "diagram-export-graphology": {
					const raw = args as {
						mode?: "schema" | "graph";
						tableIdentifier?: string;
						focusNodeId?: string;
						relationTypes?: string[];
						name?: string;
					};
					return await iaService.exportGraphology(raw);
				}
			}
		},
	});
}

async function handleBulkImportTemplates(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const importArgs = args as BulkImportTemplatesToolArgs;
		const {
			filePaths = [],
			overwriteExisting = false,
			generateNewIdentifier = false,
			dryRun = false,
			batchSize = 10,
		} = importArgs;

		if (!Array.isArray(filePaths) || filePaths.length === 0) {
			return host.createErrorMcpResponse(
				id,
				-32602,
				"Invalid params",
				"filePaths array is required and must not be empty",
			);
		}

		host.debugHotpath(
			`🚀 Starting bulk template import: ${filePaths.length} files`,
		);
		host.debugHotpath(
			`Options: overwrite=${overwriteExisting}, dryRun=${dryRun}, batch=${batchSize}`,
		);

		const results = [];
		let successful = 0;
		let failed = 0;
		let skipped = 0;
		const startTime = Date.now();

		for (let i = 0; i < filePaths.length; i += batchSize) {
			const batch = filePaths.slice(i, i + batchSize);
			host.debugHotpath(
				`📦 Processing batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(filePaths.length / batchSize)}`,
			);

			const batchResults = await Promise.allSettled(
				batch.map((filePath) =>
					importSingleTemplate(host, filePath, {
						overwriteExisting,
						generateNewIdentifier,
						dryRun,
					}),
				),
			);

			for (const result of batchResults) {
				if (result.status === "fulfilled") {
					results.push(result.value);
					if (result.value.success) successful++;
					else if (result.value.skipped) skipped++;
					else failed++;
				} else {
					failed++;
					results.push({
						identifier: "unknown",
						success: false,
						error: `Batch processing error: ${result.reason}`,
					});
				}
			}

			if (i + batchSize < filePaths.length) {
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		}

		const duration = Date.now() - startTime;
		const summary = {
			totalFiles: filePaths.length,
			attempted: filePaths.length,
			successful,
			failed,
			skipped,
			results,
			duration,
		};

		host.debugHotpath(`✅ Bulk import completed in ${duration}ms`);
		host.debugHotpath(
			`📊 Results: ${successful} successful, ${failed} failed, ${skipped} skipped`,
		);

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(summary, null, 2),
					},
				],
				isError: false,
			},
		};
	} catch (error) {
		console.error("Bulk import error:", error);
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Bulk import failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function importSingleTemplate(
	host: McpRootToolHost,
	filePath: string,
	options: {
		overwriteExisting: boolean;
		generateNewIdentifier: boolean;
		dryRun: boolean;
	},
): Promise<{
	identifier: string;
	success: boolean;
	error?: string;
	skipped?: boolean;
	reason?: string;
}> {
	try {
		const filename = filePath.split("/").pop() || "unknown";
		const identifier = filename
			.replace("_v1-0-0.json", "")
			.replace(".json", "");

		host.debugHotpath(`📝 Processing: ${identifier}`);

		const { readFile } = await import("node:fs/promises");
		const fileContent = await readFile(filePath, "utf-8");
		let templateData: ImportedTemplatePayload;

		try {
			const parsed = JSON.parse(fileContent) as unknown;
			templateData =
				typeof parsed === "object" && parsed !== null
					? (parsed as ImportedTemplatePayload)
					: {};
		} catch (parseError) {
			return {
				identifier,
				success: false,
				error: `JSON parse error: ${parseError instanceof Error ? parseError.message : "Invalid JSON"}`,
			};
		}

		if (!templateData.template) {
			return {
				identifier,
				success: false,
				error: "Invalid template structure: missing template object",
			};
		}

		if (options.dryRun) {
			return {
				identifier: templateData.template.identifier || identifier,
				success: true,
				skipped: true,
				reason: "Dry run - would have imported",
			};
		}

		const importResult = await importTemplateViaGraphQL(host, {
			jsonData: fileContent,
			overwriteExisting: options.overwriteExisting,
			generateNewIdentifier: options.generateNewIdentifier,
		});

		if (importResult.success) {
			host.debugHotpath(`✅ ${identifier}: imported successfully`);
			return {
				identifier: templateData.template.identifier || identifier,
				success: true,
			};
		}
		host.debugHotpath(`❌ ${identifier}: ${importResult.error}`);
		return {
			identifier: templateData.template.identifier || identifier,
			success: false,
			error: importResult.error,
		};
	} catch (error) {
		const identifier =
			filePath.split("/").pop()?.replace(".json", "") || "unknown";
		host.debugHotpath(
			`💥 ${identifier}: ${error instanceof Error ? error.message : "Unknown error"}`,
		);

		return {
			identifier,
			success: false,
			error: error instanceof Error ? error.message : "Unknown error occurred",
		};
	}
}

async function handleListAvailableTemplates(
	host: McpRootToolHost,
	id: string | number | undefined,
): Promise<McpToolResponse> {
	try {
		const { readdir, readFile } = await import("node:fs/promises");
		const { join } = await import("node:path");
		const templatesPath = join(process.cwd(), "exported-templates");

		try {
			const files = await readdir(templatesPath);
			const templateFiles = files.filter(
				(file) =>
					file.endsWith(".json") &&
					!file.startsWith(".") &&
					file !== "INDEX.json",
			);

			const templates = [];
			for (const filename of templateFiles) {
				try {
					const filePath = join(templatesPath, filename);
					const fileContent = await readFile(filePath, "utf-8");
					const templateData = JSON.parse(fileContent);

					if (templateData.template) {
						templates.push({
							filename,
							filePath,
							identifier: templateData.template.identifier || "",
							name: templateData.template.name || "",
							description: templateData.template.description || "",
							tags: templateData.template.tags || [],
						});
					}
				} catch (error) {
					console.warn(`Warning: Could not parse ${filename}:`, error);
				}
			}

			return {
				jsonrpc: "2.0",
				id,
				result: {
					content: [
						{
							type: "text",
							text: JSON.stringify(
								{
									templates,
									count: templates.length,
									directory: templatesPath,
								},
								null,
								2,
							),
						},
					],
					isError: false,
				},
			};
		} catch (error) {
			return host.createErrorMcpResponse(
				id,
				-32603,
				"Internal error",
				`Failed to read templates directory: ${error instanceof Error ? error.message : "Unknown error"}`,
			);
		}
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`List templates failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function handleGetImportStatus(
	host: McpRootToolHost,
	id: string | number | undefined,
): Promise<McpToolResponse> {
	try {
		const { readdir, stat } = await import("node:fs/promises");
		const { join } = await import("node:path");
		const templatesPath = join(process.cwd(), "exported-templates");

		try {
			const dirStats = await stat(templatesPath);
			if (!dirStats.isDirectory()) {
				throw new Error("exported-templates is not a directory");
			}

			const files = await readdir(templatesPath);
			const templateFiles = files.filter(
				(file) =>
					file.endsWith(".json") &&
					!file.startsWith(".") &&
					file !== "INDEX.json",
			);

			const status = {
				availableTemplates: templateFiles.length,
				templateFiles,
				directory: templatesPath,
				estimatedImportTime: templateFiles.length * 100,
			};

			return {
				jsonrpc: "2.0",
				id,
				result: {
					content: [
						{
							type: "text",
							text: JSON.stringify(status, null, 2),
						},
					],
					isError: false,
				},
			};
		} catch (error) {
			return host.createErrorMcpResponse(
				id,
				-32603,
				"Internal error",
				`Failed to get import status: ${error instanceof Error ? error.message : "Unknown error"}`,
			);
		}
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Get import status failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function handleCreateTemplate(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const {
			identifier,
			name,
			query,
			description = "",
			tags = [],
			targetTableId,
		} = args as CreateTemplateToolArgs;

		if (!identifier || !name || !query) {
			return host.createErrorMcpResponse(
				id,
				-32602,
				"Invalid params",
				"identifier, name, and query parameters are required",
			);
		}

		const result = await host.restApiClient.callMcpTool("create-template", {
			identifier,
			name,
			query,
			description,
			tags,
			targetTableId,
		});

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(result, null, 2),
					},
				],
				isError: !result.success,
			},
		};
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Create template failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function handleUpdateTemplate(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const { identifier, name, query, description, tags } =
			args as UpdateTemplateToolArgs;

		if (!identifier) {
			return host.createErrorMcpResponse(
				id,
				-32602,
				"Invalid params",
				"identifier parameter is required",
			);
		}

		const result = await host.restApiClient.callMcpTool("update-template", {
			identifier,
			name,
			query,
			description,
			tags,
		});

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(result, null, 2),
					},
				],
				isError: !result.success,
			},
		};
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Update template failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function handleDeleteTemplate(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const { identifier, force = false } = args as DeleteTemplateToolArgs;

		if (!identifier) {
			return host.createErrorMcpResponse(
				id,
				-32602,
				"Invalid params",
				"identifier parameter is required",
			);
		}

		const result = await host.restApiClient.callMcpTool("delete-template", {
			identifier,
			force,
		});

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(result, null, 2),
					},
				],
				isError: !result.success,
			},
		};
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Delete template failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function handleValidateTemplate(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const { query, variables } = args as ValidateTemplateToolArgs;

		if (!query) {
			return host.createErrorMcpResponse(
				id,
				-32602,
				"Invalid params",
				"query parameter is required",
			);
		}

		const result = await host.restApiClient.callMcpTool("validate-template", {
			query,
			variables,
		});

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(result, null, 2),
					},
				],
				isError: !result.success,
			},
		};
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Validate template failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function handleSearchTemplates(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const {
			query,
			tags,
			tableId,
			operationType,
			limit = 50,
		} = args as SearchTemplatesToolArgs;

		const result = await host.restApiClient.callMcpTool("search-templates", {
			query,
			tags,
			tableId,
			operationType,
			limit,
		});

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(result, null, 2),
					},
				],
				isError: false,
			},
		};
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Search templates failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function handleGetTemplateMetadata(
	host: McpRootToolHost,
	id: string | number | undefined,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const {
			identifier,
			includeUsageStats = true,
			includeDependencies = true,
		} = args as GetTemplateMetadataToolArgs;

		if (!identifier) {
			return host.createErrorMcpResponse(
				id,
				-32602,
				"Invalid params",
				"identifier parameter is required",
			);
		}

		const result = await host.restApiClient.callMcpTool(
			"get-template-metadata",
			{
				identifier,
				includeUsageStats,
				includeDependencies,
			},
		);

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(result, null, 2),
					},
				],
				isError: !result.success,
			},
		};
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`Get template metadata failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function handleSystemInitializationTool(
	host: McpRootToolHost,
	id: string | number | undefined,
	toolName: string,
	args: McpCustomToolArgs,
): Promise<McpToolResponse> {
	try {
		const result = await host.restApiClient.callMcpTool(toolName, args);

		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify(result, null, 2),
					},
				],
				isError: !result.success,
			},
		};
	} catch (error) {
		return host.createErrorMcpResponse(
			id,
			-32603,
			"Internal error",
			`System initialization tool failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

async function importTemplateViaGraphQL(
	host: McpRootToolHost,
	params: {
		jsonData: string;
		overwriteExisting?: boolean;
		generateNewIdentifier?: boolean;
	},
): Promise<{ success: boolean; error?: string }> {
	try {
		JSON.parse(params.jsonData);

		const mutation = `
        mutation ImportTemplate(
          $jsonData: String!
          $overwriteExisting: Boolean
          $generateNewIdentifier: Boolean
        ) {
          importTemplate(
            jsonData: $jsonData
            overwriteExisting: $overwriteExisting
            generateNewIdentifier: $generateNewIdentifier
          ) {
            success
            template {
              identifier
              name
            }
            errors {
              message
            }
          }
        }
      `;

		const variables = {
			jsonData: params.jsonData,
			overwriteExisting: params.overwriteExisting || false,
			generateNewIdentifier: params.generateNewIdentifier || false,
		};

		const result = await host.graphqlExecutor.execute({
			operationName: "ImportTemplate",
			query: mutation,
			variables,
			operationType: "mutation" as const,
		});

		if (result.errors && result.errors.length > 0) {
			return {
				success: false,
				error: result.errors[0]?.message || "GraphQL error",
			};
		}

		const mutationData = result.data as
			| {
					importTemplate?: {
						success?: boolean;
						errors?: Array<{ message?: string }>;
					};
			  }
			| undefined;

		const mutationResult = mutationData?.importTemplate;
		if (mutationResult?.success) {
			return { success: true };
		}
		return {
			success: false,
			error: mutationResult?.errors?.[0]?.message || "Template import failed",
		};
	} catch (error) {
		return {
			success: false,
			error: error instanceof Error ? error.message : "Unknown error",
		};
	}
}
