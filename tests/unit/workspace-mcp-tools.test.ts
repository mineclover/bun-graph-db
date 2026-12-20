import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ILogger } from "@/application/ports/ILogger.js";
import {
	AccessControl,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
import {
	AgentWorkspaceCrdtService,
	type CrdtSnapshot,
	type WorkspaceClaimRecord,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import {
	McpToolRegistry,
	type McpToolAudience,
} from "@/application/services/McpToolRegistry.js";
import type {
	WorkspaceEvent,
	WorkspaceEventBus,
} from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import {
	createPortableGraphNode,
	type PortableGraphNode,
} from "@/infrastructure/container/PortableBootstrap.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { Database as SqliteDatabase } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import { McpHttpServer } from "@/mcp/http-server/McpHttpServer.js";

const TABLE = "workspace-tasks";
const OTHER_TABLE = "workspace-other";
const NODE_ID = "row-1";

const silentLogger: ILogger = {
	info: () => {},
	warn: () => {},
	error: () => {},
	debug: () => {},
};

type TestAudience = McpToolAudience;

interface McpEnvelope {
	result?: {
		isError?: boolean;
		content?: Array<{ type?: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
	};
	error?: { code?: number; message?: string; data?: unknown };
}

interface McpHttpResult {
	status: number;
	body: McpEnvelope;
}

interface ToolListEntry {
	name: string;
	inputSchema?: { type?: string; additionalProperties?: boolean };
	outputSchema?: Record<string, unknown>;
	annotations?: Record<string, unknown>;
}

const containers: DIContainer[] = [];
const servers: McpHttpServer[] = [];
const portableNodes: PortableGraphNode[] = [];
const openDatabases: SqliteDatabase[] = [];

function globalAudience(id: string): TestAudience {
	return { id, role: "writer", tableIds: ["*"] };
}

async function resolveWorkspace(
	container: DIContainer,
): Promise<AgentWorkspaceCrdtService> {
	return await container.resolve<AgentWorkspaceCrdtService>(
		CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
	);
}

async function createMcpServer(
	workspace: AgentWorkspaceCrdtService,
): Promise<McpHttpServer> {
	const server = new McpHttpServer(
		"http://127.0.0.1:1/graphql",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		{ workspace },
	);
	servers.push(server);
	await server.initialize();
	return server;
}

async function mcpRequest(
	server: McpHttpServer,
	method: string,
	params: Record<string, unknown> | undefined,
	audience?: TestAudience,
	id = 1,
): Promise<McpHttpResult> {
	const response = await server.handleRequest(
		new Request("http://localhost/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id,
				method,
				...(params ? { params } : {}),
			}),
		}),
		audience,
	);
	return {
		status: response.status,
		body: (await response.json()) as McpEnvelope,
	};
}

async function callTool(
	server: McpHttpServer,
	name: string,
	args: Record<string, unknown>,
	audience?: TestAudience,
	id = 1,
): Promise<Record<string, unknown>> {
	const { status, body } = await mcpRequest(
		server,
		"tools/call",
		{ name, arguments: args },
		audience,
		id,
	);
	expect(status).toBe(200);
	expect(body.error).toBeUndefined();
	expect(body.result?.isError).toBe(false);
	const structured = body.result?.structuredContent;
	expect(structured).toBeDefined();
	const text = body.result?.content?.[0]?.text;
	expect(typeof text).toBe("string");
	expect(JSON.parse(text ?? "null")).toEqual(structured);
	return structured ?? {};
}

async function callToolError(
	server: McpHttpServer,
	name: string,
	args: Record<string, unknown>,
	audience?: TestAudience,
	id = 1,
): Promise<Record<string, unknown>> {
	const { status, body } = await mcpRequest(
		server,
		"tools/call",
		{ name, arguments: args },
		audience,
		id,
	);
	expect(status).toBe(200);
	expect(body.error).toBeUndefined();
	expect(body.result?.isError).toBe(true);
	const structured = body.result?.structuredContent;
	expect(structured).toBeDefined();
	const text = body.result?.content?.[0]?.text;
	expect(typeof text).toBe("string");
	expect(JSON.parse(text ?? "null")).toEqual(structured);
	return structured ?? {};
}

function createAccessControl(): AccessControl {
	return AccessControl.fromEnvironment({
		NODE_ENV: "production",
		BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
			"reader-a": { id: "reader-a", role: "reader", tableIds: [TABLE] },
			"writer-a": { id: "writer-a", role: "writer", tableIds: [TABLE] },
			"global-writer": {
				id: "global-writer",
				role: "writer",
				tableIds: ["*"],
			},
		}),
	});
}

function mcpAccessRequest(
	token: string,
	toolName: string,
	args: Record<string, unknown>,
): Request {
	return new Request("http://localhost/mcp", {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: toolName, arguments: args },
		}),
	});
}

function toolResolver(
	server: McpHttpServer,
): (name: string, args: unknown) => ReturnType<McpHttpServer["resolveToolAccess"]> {
	return (name, args) => server.resolveToolAccess(name, args);
}

async function portableHttpMcp(
	node: PortableGraphNode,
	token: string,
	method: string,
	params: Record<string, unknown> | undefined,
	id = 1,
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await node.fetch(
		new Request("http://localhost/mcp", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id,
				method,
				...(params ? { params } : {}),
			}),
		}),
	);
	return {
		status: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

function claimRecordFrom(value: unknown): WorkspaceClaimRecord {
	return value as WorkspaceClaimRecord;
}

beforeEach(async () => {
	const container = await createTestContainer();
	containers.push(container);
	const workspace = await resolveWorkspace(container);
	workspace.ensureSchema();
	await createMcpServer(workspace);
});

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.close();
	}
	for (const node of portableNodes.splice(0)) {
		await node.dispose();
	}
	for (const database of openDatabases.splice(0)) {
		database.close();
	}
	for (const container of containers.splice(0)) {
		await container.dispose();
	}
});

describe("workspace_* MCP tool registration", () => {
	it("registers all ten tools with schemas, annotations, access contracts, and reader filtering", async () => {
		const registry = new McpToolRegistry();
		await registry.initialize();
		const expected: Array<{
			name: string;
			action: "read" | "write";
			scope: "global" | "table";
			hints: [boolean, boolean, boolean];
			required?: string[];
		}> = [
			{
				name: "workspace_context",
				action: "read",
				scope: "table",
				hints: [true, false, true],
				required: ["tableId"],
			},
			{
				name: "workspace_claims",
				action: "read",
				scope: "table",
				hints: [true, false, true],
			},
			{
				name: "workspace_crdt_snapshot",
				action: "read",
				scope: "table",
				hints: [true, false, true],
			},
			{
				name: "workspace_plan",
				action: "write",
				scope: "table",
				hints: [false, false, true],
				required: ["tableId", "nodeId", "planId"],
			},
			{
				name: "workspace_claim",
				action: "write",
				scope: "table",
				hints: [false, false, false],
				required: ["tableId", "nodeId", "planId"],
			},
			{
				name: "workspace_heartbeat",
				action: "write",
				scope: "global",
				hints: [false, false, true],
				required: ["claimId"],
			},
			{
				name: "workspace_update",
				action: "write",
				scope: "global",
				hints: [false, false, false],
				required: ["claimId"],
			},
			{
				name: "workspace_complete",
				action: "write",
				scope: "global",
				hints: [false, false, false],
				required: ["claimId", "handoffSummary"],
			},
			{
				name: "workspace_abort",
				action: "write",
				scope: "global",
				hints: [false, true, false],
				required: ["claimId"],
			},
			{
				name: "workspace_crdt_merge",
				action: "write",
				scope: "table",
				hints: [false, false, true],
				required: ["schemaVersion", "lamportClock", "exportedAt", "registers"],
			},
		];

		for (const entry of expected) {
			const tool = registry.getTool(entry.name).tool;
			expect(tool, entry.name).toBeDefined();
			expect(tool?.access).toMatchObject({
				action: entry.action,
				scope: entry.scope,
			});
			expect(tool?.inputSchema).toMatchObject({
				type: "object",
				additionalProperties: false,
			});
			expect(tool?.outputSchema).toMatchObject({
				$schema: "https://json-schema.org/draft/2020-12/schema",
				type: "object",
			});
			expect(tool?.annotations).toMatchObject({
				readOnlyHint: entry.hints[0],
				destructiveHint: entry.hints[1],
				idempotentHint: entry.hints[2],
				openWorldHint: false,
			});
			if (entry.required) {
				expect(tool?.inputSchema.required).toEqual(entry.required);
			}
		}

		const server = servers[0];
		if (!server) throw new Error("Expected MCP server");
		const listed = await mcpRequest(server, "tools/list", undefined);
		expect(listed.status).toBe(200);
		const tools = (listed.body.result as { tools: ToolListEntry[] }).tools;
		for (const entry of expected) {
			const tool = tools.find((candidate) => candidate.name === entry.name);
			expect(tool, entry.name).toBeDefined();
			expect(tool?.inputSchema).toMatchObject({
				type: "object",
				additionalProperties: false,
			});
			expect(tool?.outputSchema).toMatchObject({
				$schema: "https://json-schema.org/draft/2020-12/schema",
				type: "object",
			});
			expect(tool?.annotations).toBeDefined();
		}

		const readerList = await mcpRequest(
			server,
			"tools/list",
			undefined,
			{ id: "reader", role: "reader", tableIds: ["*"] },
		);
		const readerNames = (
			(readerList.body.result as { tools: ToolListEntry[] }).tools ?? []
		).map((tool) => tool.name);
		expect(readerNames).toContain("workspace_context");
		expect(readerNames).toContain("workspace_claims");
		expect(readerNames).toContain("workspace_crdt_snapshot");
		expect(readerNames).not.toContain("workspace_plan");
		expect(readerNames).not.toContain("workspace_crdt_merge");

		expect(
			server.resolveToolAccess("workspace_context", {
				tableId: TABLE,
			}),
		).toEqual({
			action: "read",
			scope: "table",
			tableIdArgument: "tableId",
			tableId: TABLE,
		});
		expect(
			server.resolveToolAccess("workspace_plan", {
				tableId: TABLE,
			}),
		).toEqual({
			action: "write",
			scope: "table",
			tableIdArgument: "tableId",
			tableId: TABLE,
		});
		expect(
			server.resolveToolAccess("workspace_heartbeat", {
				claimId: "claim-1",
			}),
		).toEqual({ action: "write", scope: "global" });
		expect(
			server.resolveToolAccess("workspace_crdt_merge", {
				registers: [],
			}),
		).toEqual({ action: "write", scope: "table" });
	});
});

describe("workspace_* lifecycle over MCP", () => {
	it("runs plan, disjoint claims, conflict, heartbeat, update, complete handoff, context, and abort tombstone", async () => {
		const server = servers[0];
		const container = containers[0];
		if (!server || !container) throw new Error("Expected MCP fixture");
		const bus = await container.resolve<WorkspaceEventBus>(
			CommonTokens.WORKSPACE_EVENT_BUS,
		);
		const events: WorkspaceEvent[] = [];
		const unsubscribe = bus.subscribe((event) => events.push(event));
		const audienceA = globalAudience("agent-a");
		const audienceB = globalAudience("agent-b");

		try {
			const planned = await callTool(
				server,
				"workspace_plan",
				{
					tableId: TABLE,
					nodeId: NODE_ID,
					planId: "plan-a",
					properties: ["owner", "summary"],
					notice: "planning owner",
					metadata: { ticket: "T-1" },
					ttlMs: 60_000,
				},
				audienceA,
			);
			expect(planned).toMatchObject({
				tableId: TABLE,
				nodeId: NODE_ID,
				planId: "plan-a",
				agentId: "agent-a",
				phase: "planned",
				notice: "planning owner",
			});
			expect(planned.targetProperties).toEqual(["owner", "summary"]);
			expect(planned.value).toEqual({ ticket: "T-1" });

			const claimA = await callTool(
				server,
				"workspace_claim",
				{
					tableId: TABLE,
					nodeId: NODE_ID,
					planId: "plan-a",
					properties: ["owner"],
					notice: "holding owner",
					metadata: { step: 1 },
					ttlMs: 60_000,
				},
				audienceA,
			);
			const claimARecord = claimRecordFrom(claimA.claim);
			expect(claimARecord).toMatchObject({
				tableId: TABLE,
				nodeId: NODE_ID,
				planId: "plan-a",
				agentId: "agent-a",
				properties: ["owner"],
				status: "claimed",
				notice: "holding owner",
			});
			expect(claimARecord.claimId).toBeTruthy();
			expect(typeof claimA.lamportClock).toBe("number");

			const claimB = await callTool(
				server,
				"workspace_claim",
				{
					tableId: TABLE,
					nodeId: NODE_ID,
					planId: "plan-b",
					properties: ["summary"],
					notice: "holding summary",
				},
				audienceB,
			);
			const claimBRecord = claimRecordFrom(claimB.claim);
			expect(claimBRecord).toMatchObject({
				planId: "plan-b",
				agentId: "agent-b",
				properties: ["summary"],
				status: "claimed",
			});

			const activeClaims = await callTool(
				server,
				"workspace_claims",
				{ tableId: TABLE, nodeId: NODE_ID },
				audienceA,
			);
			expect(
				(activeClaims.claims as WorkspaceClaimRecord[])
					.map((claim) => claim.claimId)
					.sort(),
			).toEqual(
				[claimARecord.claimId, claimBRecord.claimId].sort(),
			);

			const conflictPayload = await callToolError(
				server,
				"workspace_claim",
				{
					tableId: TABLE,
					nodeId: NODE_ID,
					planId: "plan-c",
					agentId: "agent-c",
					properties: ["owner"],
					notice: "contending owner",
				},
				audienceA,
			);
			expect(conflictPayload.code).toBe("WORKSPACE_CLAIM_CONFLICT");
			expect(conflictPayload).toMatchObject({
				holderAgentId: "agent-a",
				holderPlanId: "plan-a",
				overlappingProperties: ["owner"],
				holderNotice: "holding owner",
			});
			expect(typeof conflictPayload.expiresAt).toBe("string");
			expect(conflictPayload.details).toMatchObject({
				holderClaimId: claimARecord.claimId,
				holderAgentId: "agent-a",
				holderPlanId: "plan-a",
				overlappingProperties: ["owner"],
				holderNotice: "holding owner",
				expiresAt: conflictPayload.expiresAt,
			});

			const heartbeat = await callTool(
				server,
				"workspace_heartbeat",
				{ claimId: claimARecord.claimId, ttlMs: 120_000 },
				audienceA,
			);
			expect(heartbeat).toMatchObject({
				claimId: claimARecord.claimId,
				agentId: "agent-a",
				status: "claimed",
			});

			const staleUpdate = await callToolError(
				server,
				"workspace_update",
				{
					claimId: claimARecord.claimId,
					expectedVersion: 5,
					commitRevision: true,
					op: "owner-edit",
				},
				audienceA,
			);
			expect(staleUpdate.code).toBe("CONCURRENCY_CONFLICT");
			expect(staleUpdate).toMatchObject({
				nodeId: NODE_ID,
				expectedVersion: 5,
				currentVersion: 0,
			});

			const updated = await callTool(
				server,
				"workspace_update",
				{
					claimId: claimARecord.claimId,
					notice: "updated owner",
					metadata: { progress: 50 },
					expectedVersion: 0,
					commitRevision: true,
					op: "owner-edit",
				},
				audienceA,
			);
			expect(updated).toMatchObject({
				version: 1,
				claim: {
					claimId: claimARecord.claimId,
					status: "updating",
					notice: "updated owner",
				},
			});
			expect((updated.claim as WorkspaceClaimRecord).metadata).toMatchObject({
				progress: 50,
			});

			const completed = await callTool(
				server,
				"workspace_complete",
				{
					claimId: claimARecord.claimId,
					handoffSummary: "owner updated; summary still pending",
					notice: "completed owner",
					updatedProperties: ["owner"],
					metadata: { reviewed: true },
					expectedVersion: 1,
					commitRevision: true,
				},
				audienceA,
			);
			expect(completed).toMatchObject({
				version: 2,
				rowLockReleased: false,
				claim: {
					claimId: claimARecord.claimId,
					status: "completed",
					handoffSummary: "owner updated; summary still pending",
				},
			});

			const context = await callTool(
				server,
				"workspace_context",
				{ tableId: TABLE, nodeId: NODE_ID, property: "owner", handoffLimit: 10 },
				audienceA,
			);
			expect(
				(context.recentHandoffs as WorkspaceClaimRecord[]).some(
					(claim) =>
						claim.claimId === claimARecord.claimId &&
						claim.handoffSummary === "owner updated; summary still pending",
				),
			).toBe(true);
			expect(
				(context.mergedRegisters as Array<{
					planId: string;
					phase: string;
					notice: string | null;
				}>).some(
					(register) =>
						register.planId === "plan-a" &&
						register.phase === "completed" &&
						register.notice === "completed owner",
				),
			).toBe(true);

			const aborted = await callTool(
				server,
				"workspace_abort",
				{ claimId: claimBRecord.claimId, reason: "cleanup" },
				audienceB,
			);
			expect(aborted).toMatchObject({
				claim: {
					claimId: claimBRecord.claimId,
					status: "aborted",
					handoffSummary: "cleanup",
				},
				rowLockReleased: false,
			});

			const afterAbort = await callTool(
				server,
				"workspace_context",
				{ tableId: TABLE, nodeId: NODE_ID },
				audienceA,
			);
			expect(
				(afterAbort.activeClaims as WorkspaceClaimRecord[]).some(
					(claim) => claim.claimId === claimBRecord.claimId,
				),
			).toBe(false);
			expect(
				(afterAbort.mergedRegisters as Array<{
					planId: string;
					phase: string;
					deleted: boolean;
				}>).some(
					(register) =>
						register.planId === "plan-b" &&
						register.phase === "aborted" &&
						register.deleted === true,
				),
			).toBe(true);

			expect(events.some((event) => event.type === "plan")).toBe(true);
			expect(
				events.filter((event) => event.type === "claim").length,
			).toBeGreaterThanOrEqual(5);
		} finally {
			unsubscribe();
		}
	});
});

describe("workspace_crdt_snapshot and workspace_crdt_merge", () => {
	it("exports snapshots, merges idempotently across replicas, and rejects mixed table scopes atomically", async () => {
		const server = servers[0];
		if (!server) throw new Error("Expected MCP server");
		const writer = globalAudience("sync-writer");
		await callTool(
			server,
			"workspace_plan",
			{
				tableId: TABLE,
				nodeId: NODE_ID,
				planId: "plan-a",
				properties: ["owner"],
				notice: "table a plan",
			},
			writer,
		);
		await callTool(
			server,
			"workspace_plan",
			{
				tableId: OTHER_TABLE,
				nodeId: "row-2",
				planId: "plan-b",
				properties: ["owner"],
				notice: "table b plan",
			},
			writer,
		);

		const tableSnapshot = await callTool(
			server,
			"workspace_crdt_snapshot",
			{ tableId: TABLE },
			writer,
		);
		expect(tableSnapshot.schemaVersion).toBe("bgdb-workspace-crdt/v2");
		const tableRegisters = tableSnapshot.registers as Array<{
			tableId: string;
		}>;
		expect(tableRegisters).toHaveLength(1);
		expect(tableRegisters.every((register) => register.tableId === TABLE)).toBe(
			true,
		);

		const fullSnapshot = await callTool(
			server,
			"workspace_crdt_snapshot",
			{},
			writer,
		);
		const fullRegisters = fullSnapshot.registers as Array<{
			tableId: string;
		}>;
		expect(fullRegisters).toHaveLength(2);
		expect(
			fullRegisters.map((register) => register.tableId).sort(),
		).toEqual([OTHER_TABLE, TABLE].sort());

		const firstMerge = await callTool(
			server,
			"workspace_crdt_merge",
			fullSnapshot,
			writer,
		);
		expect(firstMerge).toMatchObject({
			received: 2,
			applied: 0,
			skippedOlderOrEqual: 2,
		});
		expect(firstMerge.lamportClock as number).toBeGreaterThanOrEqual(
			fullSnapshot.lamportClock as number,
		);

		const secondMerge = await callTool(
			server,
			"workspace_crdt_merge",
			fullSnapshot,
			writer,
		);
		expect(secondMerge).toMatchObject({
			received: 2,
			applied: 0,
			skippedOlderOrEqual: 2,
		});

		const replicaDatabase = new SqliteDatabase(":memory:");
		openDatabases.push(replicaDatabase);
		const replica = new AgentWorkspaceCrdtService(replicaDatabase);
		replica.ensureSchema();
		const replicaServer = await createMcpServer(replica);
		const replicaMerge = await callTool(
			replicaServer,
			"workspace_crdt_merge",
			fullSnapshot,
			writer,
		);
		expect(replicaMerge).toMatchObject({
			received: 2,
			applied: 2,
			skippedOlderOrEqual: 0,
		});
		const replicaIdempotent = await callTool(
			replicaServer,
			"workspace_crdt_merge",
			fullSnapshot,
			writer,
		);
		expect(replicaIdempotent).toMatchObject({
			received: 2,
			applied: 0,
			skippedOlderOrEqual: 2,
		});
		const replicaSnapshot = await callTool(
			replicaServer,
			"workspace_crdt_snapshot",
			{},
			writer,
		);
		expect(replicaSnapshot.registers).toEqual(fullSnapshot.registers);

		const control = createAccessControl();
		const mixedSnapshot: CrdtSnapshot = {
			schemaVersion: "bgdb-workspace-crdt/v2",
			lamportClock: (fullSnapshot.lamportClock as number) + 5,
			exportedAt: new Date().toISOString(),
			registers: [
				{
					tableId: TABLE,
					nodeId: "remote-row-a",
					agentId: "remote-agent",
					planId: "remote-plan-a",
					phase: "planned",
					targetProperties: ["owner"],
					notice: "remote a",
					value: null,
					lamport: (fullSnapshot.lamportClock as number) + 1,
					hlcTs: new Date().toISOString(),
					expiresAt: null,
					deleted: false,
				},
				{
					tableId: OTHER_TABLE,
					nodeId: "remote-row-b",
					agentId: "remote-agent",
					planId: "remote-plan-b",
					phase: "planned",
					targetProperties: ["owner"],
					notice: "remote b",
					value: null,
					lamport: (fullSnapshot.lamportClock as number) + 2,
					hlcTs: new Date().toISOString(),
					expiresAt: null,
					deleted: false,
				},
			],
		};
		const resolveAccess = toolResolver(server);
		const mixedDecision = await authorizeExternalRequest(
			control,
			mcpAccessRequest("writer-a", "workspace_crdt_merge", {
				...mixedSnapshot,
			}),
			resolveAccess,
		);
		expect(mixedDecision).toEqual({
			allowed: false,
			status: 404,
			code: "not_found",
		});

		const beforeDeniedMerge = await callTool(
			server,
			"workspace_crdt_snapshot",
			{},
			writer,
		);
		const deniedPayload = await callToolError(
			server,
			"workspace_crdt_merge",
			{ ...mixedSnapshot },
			{ id: "writer-a", role: "writer", tableIds: [TABLE] },
		);
		expect(deniedPayload.code).toBe("NOT_FOUND");
		const afterDeniedMerge = await callTool(
			server,
			"workspace_crdt_snapshot",
			{},
			writer,
		);
		expect(afterDeniedMerge.registers).toEqual(
			beforeDeniedMerge.registers,
		);
		expect(afterDeniedMerge.lamportClock).toBe(
			beforeDeniedMerge.lamportClock,
		);

		const allowedScopeSnapshot: CrdtSnapshot = {
			...mixedSnapshot,
			registers: mixedSnapshot.registers.slice(0, 1),
		};
		const allowedDecision = await authorizeExternalRequest(
			control,
			mcpAccessRequest("writer-a", "workspace_crdt_merge", {
				...allowedScopeSnapshot,
			}),
			resolveAccess,
		);
		expect(allowedDecision).toMatchObject({ allowed: true });
	});
});

describe("workspace_* access control and table isolation", () => {
	it("denies readers on write tools and isolates tableIds scopes for workspace tools", async () => {
		const server = servers[0];
		if (!server) throw new Error("Expected MCP server");
		const control = createAccessControl();
		const resolveAccess = toolResolver(server);

		const readerPlan = await authorizeExternalRequest(
			control,
			mcpAccessRequest("reader-a", "workspace_plan", {
				tableId: TABLE,
				nodeId: NODE_ID,
				planId: "plan-reader",
			}),
			resolveAccess,
		);
		expect(readerPlan).toEqual({
			allowed: false,
			status: 403,
			code: "forbidden",
		});

		const readerContextAllowed = await authorizeExternalRequest(
			control,
			mcpAccessRequest("reader-a", "workspace_context", {
				tableId: TABLE,
			}),
			resolveAccess,
		);
		expect(readerContextAllowed).toMatchObject({ allowed: true });

		const readerContextDenied = await authorizeExternalRequest(
			control,
			mcpAccessRequest("reader-a", "workspace_context", {
				tableId: OTHER_TABLE,
			}),
			resolveAccess,
		);
		expect(readerContextDenied).toEqual({
			allowed: false,
			status: 404,
			code: "not_found",
		});

		const readerClaimsNoTable = await authorizeExternalRequest(
			control,
			mcpAccessRequest("reader-a", "workspace_claims", {}),
			resolveAccess,
		);
		expect(readerClaimsNoTable).toEqual({
			allowed: false,
			status: 404,
			code: "not_found",
		});

		const readerClaimsScoped = await authorizeExternalRequest(
			control,
			mcpAccessRequest("reader-a", "workspace_claims", {
				tableId: TABLE,
			}),
			resolveAccess,
		);
		expect(readerClaimsScoped).toMatchObject({ allowed: true });

		const readerSnapshotNoTable = await authorizeExternalRequest(
			control,
			mcpAccessRequest("reader-a", "workspace_crdt_snapshot", {}),
			resolveAccess,
		);
		expect(readerSnapshotNoTable).toEqual({
			allowed: false,
			status: 404,
			code: "not_found",
		});

		const readerSnapshotScoped = await authorizeExternalRequest(
			control,
			mcpAccessRequest("reader-a", "workspace_crdt_snapshot", {
				tableId: TABLE,
			}),
			resolveAccess,
		);
		expect(readerSnapshotScoped).toMatchObject({ allowed: true });

		const writerPlanAllowed = await authorizeExternalRequest(
			control,
			mcpAccessRequest("writer-a", "workspace_plan", {
				tableId: TABLE,
				nodeId: NODE_ID,
				planId: "plan-writer",
			}),
			resolveAccess,
		);
		expect(writerPlanAllowed).toMatchObject({ allowed: true });

		const writerPlanDenied = await authorizeExternalRequest(
			control,
			mcpAccessRequest("writer-a", "workspace_plan", {
				tableId: OTHER_TABLE,
				nodeId: NODE_ID,
				planId: "plan-writer-other",
			}),
			resolveAccess,
		);
		expect(writerPlanDenied).toEqual({
			allowed: false,
			status: 404,
			code: "not_found",
		});

		const writerClaimDenied = await authorizeExternalRequest(
			control,
			mcpAccessRequest("writer-a", "workspace_claim", {
				tableId: OTHER_TABLE,
				nodeId: NODE_ID,
				planId: "plan-claim-other",
			}),
			resolveAccess,
		);
		expect(writerClaimDenied).toEqual({
			allowed: false,
			status: 404,
			code: "not_found",
		});

		const writerHeartbeatDenied = await authorizeExternalRequest(
			control,
			mcpAccessRequest("writer-a", "workspace_heartbeat", {
				claimId: "claim-1",
			}),
			resolveAccess,
		);
		expect(writerHeartbeatDenied).toEqual({
			allowed: false,
			status: 403,
			code: "forbidden",
		});

		const directReaderDenied = await mcpRequest(
			server,
			"tools/call",
			{
				name: "workspace_plan",
				arguments: {
					tableId: TABLE,
					nodeId: NODE_ID,
					planId: "plan-direct-reader",
				},
			},
			{ id: "reader-a", role: "reader", tableIds: ["*"] },
		);
		expect(directReaderDenied.status).toBe(200);
		expect(directReaderDenied.body.error?.code).toBe(-32602);
		expect(directReaderDenied.body.error?.message).toContain(
			"Tool not found",
		);
	});
});

describe("workspace_* HTTP /mcp integration", () => {
	it("serves workspace tools through the portable /mcp HTTP surface with access control", async () => {
		const database = new SqliteDatabase(":memory:");
		openDatabases.push(database);
		const node = await createPortableGraphNode(database, {
			databaseLabel: ":workspace-mcp-http:",
			logger: silentLogger,
			accessControl: createAccessControl(),
		});
		portableNodes.push(node);

		const listed = await portableHttpMcp(
			node,
			"reader-a",
			"tools/list",
			undefined,
		);
		expect(listed.status).toBe(200);
		const tools = (
			(listed.body.result as { tools?: ToolListEntry[] } | undefined)?.tools ??
			[]
		).map((tool) => tool.name);
		expect(tools).toContain("workspace_context");
		expect(tools).not.toContain("workspace_plan");

		const planned = await portableHttpMcp(node, "writer-a", "tools/call", {
			name: "workspace_plan",
			arguments: {
				tableId: TABLE,
				nodeId: NODE_ID,
				planId: "plan-http",
				properties: ["owner"],
				notice: "via http",
			},
		});
		expect(planned.status).toBe(200);
		const plannedResult = planned.body.result as McpEnvelope["result"];
		expect(plannedResult?.isError).toBe(false);
		expect(plannedResult?.structuredContent).toMatchObject({
			tableId: TABLE,
			nodeId: NODE_ID,
			planId: "plan-http",
			agentId: "writer-a",
			phase: "planned",
		});

		const context = await portableHttpMcp(node, "writer-a", "tools/call", {
			name: "workspace_context",
			arguments: { tableId: TABLE, nodeId: NODE_ID },
		});
		expect(context.status).toBe(200);
		const contextResult = context.body.result as McpEnvelope["result"];
		expect(contextResult?.isError).toBe(false);
		const plannedIntents =
			(contextResult?.structuredContent?.plannedIntents as
				| Array<{ planId: string }>
				| undefined) ?? [];
		expect(
			plannedIntents.some((intent) => intent.planId === "plan-http"),
		).toBe(true);

		const deniedScope = await portableHttpMcp(
			node,
			"writer-a",
			"tools/call",
			{
				name: "workspace_plan",
				arguments: {
					tableId: OTHER_TABLE,
					nodeId: NODE_ID,
					planId: "plan-http-other",
				},
			},
		);
		expect(deniedScope.status).toBe(404);
		expect(deniedScope.body).toEqual({ error: "Not Found" });

		const readerWrite = await portableHttpMcp(
			node,
			"reader-a",
			"tools/call",
			{
				name: "workspace_plan",
				arguments: {
					tableId: TABLE,
					nodeId: NODE_ID,
					planId: "plan-http-reader",
				},
			},
		);
		expect(readerWrite.status).toBe(403);
		expect(readerWrite.body).toEqual({ error: "forbidden" });

		const snapshotBefore = await portableHttpMcp(
			node,
			"writer-a",
			"tools/call",
			{
				name: "workspace_crdt_snapshot",
				arguments: { tableId: TABLE },
			},
		);
		const snapshotBeforeResult = snapshotBefore.body.result as McpEnvelope["result"];
		const beforeRegisters =
			(snapshotBeforeResult?.structuredContent?.registers as Array<{
				tableId: string;
			}>) ?? [];
		const mixedSnapshot = {
			schemaVersion: "bgdb-workspace-crdt/v2",
			lamportClock:
				((snapshotBeforeResult?.structuredContent?.lamportClock as number) ??
					0) + 5,
			exportedAt: new Date().toISOString(),
			registers: [
				{
					tableId: TABLE,
					nodeId: "remote-http-row",
					agentId: "remote",
					planId: "remote-http-plan",
					phase: "planned",
					targetProperties: ["owner"],
					notice: "remote http",
					value: null,
					lamport: 1,
					hlcTs: new Date().toISOString(),
					expiresAt: null,
					deleted: false,
				},
				{
					tableId: OTHER_TABLE,
					nodeId: "remote-http-other",
					agentId: "remote",
					planId: "remote-http-plan-b",
					phase: "planned",
					targetProperties: ["owner"],
					notice: "remote other",
					value: null,
					lamport: 2,
					hlcTs: new Date().toISOString(),
					expiresAt: null,
					deleted: false,
				},
			],
		};
		const deniedMerge = await portableHttpMcp(
			node,
			"writer-a",
			"tools/call",
			{
				name: "workspace_crdt_merge",
				arguments: mixedSnapshot,
			},
		);
		expect(deniedMerge.status).toBe(404);
		expect(deniedMerge.body).toEqual({ error: "Not Found" });

		const snapshotAfter = await portableHttpMcp(
			node,
			"writer-a",
			"tools/call",
			{
				name: "workspace_crdt_snapshot",
				arguments: { tableId: TABLE },
			},
		);
		const snapshotAfterResult = snapshotAfter.body.result as McpEnvelope["result"];
		expect(snapshotAfterResult?.structuredContent?.registers).toEqual(
			beforeRegisters,
		);
	});
});
