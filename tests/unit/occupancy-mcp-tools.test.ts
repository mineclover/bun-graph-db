import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	HubSpaceRecord,
	PathIndexService,
} from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import type { LeaseStore } from "@/application/occupancy/store/index.js";
import {
	AccessControl,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
import type {
	AgentWorkspaceCrdtService,
	WorkspaceClaimRecord,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import {
	McpToolRegistry,
	type McpToolAudience,
} from "@/application/services/McpToolRegistry.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import { McpHttpServer } from "@/mcp/http-server/McpHttpServer.js";

const TABLE = "wp7-mcp-tasks";
const HUB_SPACE = "wp7-mcp-space";

const containers: DIContainer[] = [];
const servers: McpHttpServer[] = [];
const mirrors: SpaceMirror[] = [];
const tempDirectories: string[] = [];

interface McpEnvelope {
	result?: {
		isError?: boolean;
		content?: Array<{ type?: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
	};
	error?: { code?: number; message?: string; data?: unknown };
}

interface TestEnv {
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	occupancy: PathOccupancyService;
	workspace: AgentWorkspaceCrdtService;
	leaseStore: LeaseStore;
	space: HubSpaceRecord;
	root: string;
	server: McpHttpServer;
}

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "occupancy-mcp-tools-"));
	tempDirectories.push(dir);
	return dir;
}

function writeFile(root: string, rel: string, content: string): void {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content, "utf8");
}

async function createEnv(): Promise<TestEnv> {
	const container = await createTestContainer();
	containers.push(container);
	const db = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
	const pathIndex = await container.resolve<PathIndexService>(
		CommonTokens.PATH_INDEX_SERVICE,
	);
	const occupancy = await container.resolve<PathOccupancyService>(
		CommonTokens.PATH_OCCUPANCY_SERVICE,
	);
	const workspace = await container.resolve<AgentWorkspaceCrdtService>(
		CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
	);
	const leaseStore = await container.resolve<LeaseStore>(
		CommonTokens.LEASE_STORE,
	);
	workspace.ensureSchema();
	leaseStore.ensureSchema();

	const root = makeTempDir();
	for (const [rel, content] of [
		["a.ts", "a"],
		["b.ts", "b"],
		["c.ts", "c"],
		["d.ts", "d"],
	] as const) {
		writeFile(root, rel, content);
	}
	const mirror = new SpaceMirror(pathIndex, { debounceMs: 5 });
	mirrors.push(mirror);
	const { space } = mirror.registerAndScanSpace({
		identifier: HUB_SPACE,
		rootPath: root,
		autoWatch: false,
	});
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
		{ pathIndex, occupancy, mirror },
		{ workspace },
	);
	servers.push(server);
	await server.initialize();
	return {
		container,
		db,
		pathIndex,
		occupancy,
		workspace,
		leaseStore,
		space,
		root,
		server,
	};
}

function plainAudience(id: string): McpToolAudience {
	return { id, role: "writer", tableIds: ["*"] };
}

async function mcpRequest(
	server: McpHttpServer,
	method: string,
	params: Record<string, unknown> | undefined,
	audience?: McpToolAudience,
): Promise<McpEnvelope> {
	const response = await server.handleRequest(
		new Request("http://localhost/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				...(params ? { params } : {}),
			}),
		}),
		audience,
	);
	expect(response.status).toBe(200);
	return (await response.json()) as McpEnvelope;
}

async function callToolSuccess(
	server: McpHttpServer,
	name: string,
	args: Record<string, unknown>,
	audience?: McpToolAudience,
): Promise<Record<string, unknown>> {
	const body = await mcpRequest(
		server,
		"tools/call",
		{ name, arguments: args },
		audience,
	);
	expect(body.error, name).toBeUndefined();
	expect(body.result?.isError, name).toBe(false);
	const structured = body.result?.structuredContent;
	expect(structured, name).toBeDefined();
	const text = body.result?.content?.[0]?.text;
	expect(typeof text).toBe("string");
	expect(JSON.parse(text ?? "null")).toEqual(structured);
	return structured ?? {};
}

async function callToolError(
	server: McpHttpServer,
	name: string,
	args: Record<string, unknown>,
	audience?: McpToolAudience,
): Promise<Record<string, unknown>> {
	const body = await mcpRequest(
		server,
		"tools/call",
		{ name, arguments: args },
		audience,
	);
	expect(body.error, name).toBeUndefined();
	expect(body.result?.isError, name).toBe(true);
	const structured = body.result?.structuredContent;
	expect(structured, name).toBeDefined();
	const text = body.result?.content?.[0]?.text;
	expect(typeof text).toBe("string");
	expect(JSON.parse(text ?? "null")).toEqual(structured);
	return structured ?? {};
}

function claimIdOf(payload: Record<string, unknown>): string {
	const claimId = payload.claimId;
	if (typeof claimId !== "string" || claimId.length === 0) {
		throw new Error("Expected claimId in payload");
	}
	return claimId;
}

function claimTokenOf(payload: Record<string, unknown>): {
	claimId: string;
	epoch: number;
	leaseToken: string;
} {
	const claimId = claimIdOf(payload);
	const epoch = payload.epoch;
	if (typeof epoch !== "number" || !Number.isInteger(epoch) || epoch <= 0) {
		throw new Error("Expected positive integer epoch in payload");
	}
	const leaseToken = payload.leaseToken;
	if (typeof leaseToken !== "string") {
		throw new Error("Expected leaseToken in payload");
	}
	return { claimId, epoch, leaseToken };
}

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.close();
	}
	for (const mirror of mirrors.splice(0)) {
		mirror.dispose();
	}
	for (const container of containers.splice(0)) {
		await container.dispose();
	}
	for (const dir of tempDirectories.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("occupancy protocol v1 MCP tool surface (A4)", () => {
	it("keeps hub_* (8) and workspace_* (10) and registers zero occupancy_* tools", async () => {
		const registry = new McpToolRegistry();
		await registry.initialize();
		const names = registry
			.getAllTools()
			.map((tool) => tool.name)
			.sort();
		const hubNames = [
			"hub_abort",
			"hub_check",
			"hub_claim",
			"hub_complete",
			"hub_context",
			"hub_heartbeat",
			"hub_plan",
			"hub_tree",
		];
		const workspaceNames = [
			"workspace_abort",
			"workspace_claim",
			"workspace_claims",
			"workspace_complete",
			"workspace_context",
			"workspace_crdt_merge",
			"workspace_crdt_snapshot",
			"workspace_heartbeat",
			"workspace_plan",
			"workspace_update",
		];
		expect(names.filter((name) => name.startsWith("hub_"))).toEqual(hubNames);
		expect(names.filter((name) => name.startsWith("workspace_"))).toEqual(
			workspaceNames,
		);
		expect(names.filter((name) => name.startsWith("occupancy_"))).toEqual([]);

		const fencedTools = [
			"hub_claim",
			"hub_heartbeat",
			"hub_complete",
			"hub_abort",
			"hub_check",
			"workspace_claim",
			"workspace_heartbeat",
			"workspace_update",
			"workspace_complete",
			"workspace_abort",
		];
		const expectedRequired: Record<string, string[]> = {
			hub_claim: ["space", "paths"],
			hub_heartbeat: ["claimIds"],
			hub_complete: ["claimIds", "handoffSummary"],
			hub_check: ["op"],
			workspace_claim: ["tableId", "nodeId", "planId"],
			workspace_heartbeat: ["claimId"],
			workspace_update: ["claimId"],
			workspace_complete: ["claimId", "handoffSummary"],
			workspace_abort: ["claimId"],
		};
		for (const name of fencedTools) {
			const tool = registry.getTool(name).tool;
			expect(tool, name).toBeDefined();
			const properties = tool?.inputSchema.properties as
				| Record<string, Record<string, unknown>>
				| undefined;
			expect(properties?.leaseTokens, name).toMatchObject({
				type: "array",
			});
			expect(properties?.leaseTokens?.description, name).toContain(
				"LEASE_TOKEN_INVALID",
			);
			expect(properties?.epoch, name).toMatchObject({
				type: "integer",
				minimum: 1,
			});
			expect(properties?.leaseToken, name).toBeDefined();
			if (expectedRequired[name]) {
				expect(tool?.inputSchema.required, name).toEqual(
					expectedRequired[name],
				);
			}
		}
		const hubCheck = registry.getTool("hub_check").tool;
		expect(hubCheck?.description).toContain("LEASE_TOKEN_INVALID");
		expect(hubCheck?.description).toContain("VALIDATION_ERROR");
		const workspaceClaim = registry.getTool("workspace_claim").tool;
		expect(workspaceClaim?.description).toContain("AGENT_ID_FORBIDDEN");
		expect(workspaceClaim?.description).toContain("LEASE_TOKEN_INVALID");
	});
});

describe("workspace_* MCP fencing tokens", () => {
	it("returns epoch and leaseToken and accepts structured and wire leaseTokens across lifecycle tools", async () => {
		const env = await createEnv();
		const server = env.server;
		const audience = plainAudience("alice");

		const claimA = await callToolSuccess(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-a",
				planId: "plan-a",
				properties: ["owner"],
				agentId: "alice",
			},
			audience,
		);
		const tokenA = claimTokenOf(claimA);
		expect(tokenA.leaseToken).toBe(
			`${tokenA.claimId}:${tokenA.epoch}`,
		);
		const claimARecord = claimA.claim as WorkspaceClaimRecord;
		expect(claimARecord.epoch).toBe(tokenA.epoch);
		expect(claimARecord.leaseToken).toBe(tokenA.leaseToken);

		const heartbeatA = await callToolSuccess(
			server,
			"workspace_heartbeat",
			{
				claimId: tokenA.claimId,
				agentId: "alice",
				leaseTokens: [
					{ claimId: tokenA.claimId, epoch: tokenA.epoch },
				],
			},
			audience,
		);
		expect(heartbeatA).toMatchObject({
			claimId: tokenA.claimId,
			epoch: tokenA.epoch,
			leaseToken: tokenA.leaseToken,
		});

		const updateA = await callToolSuccess(
			server,
			"workspace_update",
			{
				claimId: tokenA.claimId,
				agentId: "alice",
				notice: "in progress",
				leaseTokens: [tokenA.leaseToken],
			},
			audience,
		);
		expect(updateA).toMatchObject({
			claimId: tokenA.claimId,
			epoch: tokenA.epoch,
			leaseToken: tokenA.leaseToken,
		});
		expect(updateA.claim).toMatchObject({
			claimId: tokenA.claimId,
			epoch: tokenA.epoch,
			leaseToken: tokenA.leaseToken,
			status: "updating",
		});

		const completeA = await callToolSuccess(
			server,
			"workspace_complete",
			{
				claimId: tokenA.claimId,
				agentId: "alice",
				handoffSummary: "owner finished",
				leaseTokens: [
					{ claimId: tokenA.claimId, epoch: tokenA.epoch },
				],
			},
			audience,
		);
		expect(completeA).toMatchObject({
			claimId: tokenA.claimId,
			epoch: tokenA.epoch,
			leaseToken: tokenA.leaseToken,
			claim: {
				status: "completed",
				epoch: tokenA.epoch,
				leaseToken: tokenA.leaseToken,
			},
		});

		const claimB = await callToolSuccess(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-b",
				planId: "plan-b",
				properties: ["summary"],
				agentId: "alice",
			},
			audience,
		);
		const tokenB = claimTokenOf(claimB);
		const heartbeatB = await callToolSuccess(
			server,
			"workspace_heartbeat",
			{
				claimId: tokenB.claimId,
				agentId: "alice",
				leaseTokens: [tokenB.leaseToken],
			},
			audience,
		);
		expect(heartbeatB.epoch).toBe(tokenB.epoch);
		const abortB = await callToolSuccess(
			server,
			"workspace_abort",
			{
				claimId: tokenB.claimId,
				agentId: "alice",
				leaseTokens: [
					{ claimId: tokenB.claimId, epoch: tokenB.epoch },
				],
			},
			audience,
		);
		expect(abortB).toMatchObject({
			claimId: tokenB.claimId,
			epoch: tokenB.epoch,
			leaseToken: tokenB.leaseToken,
			claim: { status: "aborted" },
		});
	});

	it("keeps Q11 lifecycle calls with claimId alone working and returns epoch", async () => {
		const env = await createEnv();
		const server = env.server;
		const audience = plainAudience("alice");

		const claim = await callToolSuccess(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-q11",
				planId: "plan-q11",
				properties: ["owner"],
				agentId: "alice",
			},
			audience,
		);
		const token = claimTokenOf(claim);

		const heartbeat = await callToolSuccess(
			server,
			"workspace_heartbeat",
			{ claimId: token.claimId, agentId: "alice" },
			audience,
		);
		expect(heartbeat.epoch).toBe(token.epoch);
		expect(heartbeat.leaseToken).toBe(token.leaseToken);

		const update = await callToolSuccess(
			server,
			"workspace_update",
			{ claimId: token.claimId, agentId: "alice" },
			audience,
		);
		expect(update.epoch).toBe(token.epoch);
		expect(update.leaseToken).toBe(token.leaseToken);

		const complete = await callToolSuccess(
			server,
			"workspace_complete",
			{
				claimId: token.claimId,
				agentId: "alice",
				handoffSummary: "done",
			},
			audience,
		);
		expect(complete.epoch).toBe(token.epoch);
		expect(complete.leaseToken).toBe(token.leaseToken);

		const claim2 = await callToolSuccess(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-q11-abort",
				planId: "plan-q11-abort",
				properties: ["summary"],
				agentId: "alice",
			},
			audience,
		);
		const token2 = claimTokenOf(claim2);
		const abort = await callToolSuccess(
			server,
			"workspace_abort",
			{ claimId: token2.claimId, agentId: "alice" },
			audience,
		);
		expect(abort.epoch).toBe(token2.epoch);
		expect(abort.leaseToken).toBe(token2.leaseToken);
	});

	it("rejects expired, inactive, superseded, stale, unknown, and owner-mismatch tokens", async () => {
		const env = await createEnv();
		const server = env.server;
		const alice = plainAudience("alice");
		const bob = plainAudience("bob");

		const claimFor = async (
			nodeId: string,
			planId: string,
			extra: Record<string, unknown> = {},
		): Promise<{ claimId: string; epoch: number; leaseToken: string }> => {
			const payload = await callToolSuccess(
				server,
				"workspace_claim",
				{
					tableId: TABLE,
					nodeId,
					planId,
					properties: ["owner"],
					agentId: "alice",
					...extra,
				},
				alice,
			);
			return claimTokenOf(payload);
		};

		// Expired token fails every lifecycle verb with LEASE_TOKEN_INVALID.
		const expired = await claimFor("row-expired", "plan-expired", {
			ttlMs: 10,
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		const expiredCases: Array<{
			tool: string;
			args: Record<string, unknown>;
		}> = [
			{
				tool: "workspace_heartbeat",
				args: { claimId: expired.claimId, agentId: "alice" },
			},
			{
				tool: "workspace_update",
				args: { claimId: expired.claimId, agentId: "alice" },
			},
			{
				tool: "workspace_complete",
				args: {
					claimId: expired.claimId,
					agentId: "alice",
					handoffSummary: "late",
				},
			},
			{
				tool: "workspace_abort",
				args: { claimId: expired.claimId, agentId: "alice" },
			},
		];
		for (const testCase of expiredCases) {
			const payload = await callToolError(
				server,
				testCase.tool,
				{
					...testCase.args,
					leaseTokens: [
						{ claimId: expired.claimId, epoch: expired.epoch },
					],
				},
				alice,
			);
			expect(payload, testCase.tool).toMatchObject({
				success: false,
				toolName: testCase.tool,
				code: "LEASE_TOKEN_INVALID",
				details: {
					reason: "expired",
					claimId: expired.claimId,
					epoch: expired.epoch,
				},
			});
		}

		// Inactive token after completion.
		const inactive = await claimFor("row-inactive", "plan-inactive");
		await callToolSuccess(
			server,
			"workspace_complete",
			{
				claimId: inactive.claimId,
				agentId: "alice",
				handoffSummary: "done",
			},
			alice,
		);
		const inactiveError = await callToolError(
			server,
			"workspace_heartbeat",
			{
				claimId: inactive.claimId,
				agentId: "alice",
				leaseTokens: [inactive.leaseToken],
			},
			alice,
		);
		expect(inactiveError).toMatchObject({
			code: "LEASE_TOKEN_INVALID",
			details: { reason: "inactive" },
		});

		// Superseded token after a same-agent overlapping re-claim.
		const superseded = await claimFor("row-superseded", "plan-superseded");
		await callToolSuccess(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-superseded",
				planId: "plan-superseded-next",
				properties: ["owner"],
				agentId: "alice",
			},
			alice,
		);
		const supersededError = await callToolError(
			server,
			"workspace_heartbeat",
			{
				claimId: superseded.claimId,
				agentId: "alice",
				leaseTokens: [superseded.leaseToken],
			},
			alice,
		);
		expect(supersededError).toMatchObject({
			code: "LEASE_TOKEN_INVALID",
			details: { reason: "superseded" },
		});

		// Stale lower-epoch token on the same grant id.
		const stale = await claimFor("row-stale", "plan-stale");
		const staleNext = await callToolSuccess(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-stale",
				planId: "plan-stale",
				properties: ["owner"],
				agentId: "alice",
			},
			alice,
		);
		const staleNextToken = claimTokenOf(staleNext);
		expect(staleNextToken.claimId).toBe(stale.claimId);
		expect(staleNextToken.epoch).toBeGreaterThan(stale.epoch);
		const staleError = await callToolError(
			server,
			"workspace_heartbeat",
			{
				claimId: stale.claimId,
				agentId: "alice",
				leaseTokens: [
					{ claimId: stale.claimId, epoch: stale.epoch },
				],
			},
			alice,
		);
		expect(staleError).toMatchObject({
			code: "LEASE_TOKEN_INVALID",
			details: { reason: "superseded" },
		});

		// Unknown/forged epoch.
		const forged = await claimFor("row-forged", "plan-forged");
		const forgedError = await callToolError(
			server,
			"workspace_update",
			{
				claimId: forged.claimId,
				agentId: "alice",
				leaseTokens: [
					`${forged.claimId}:${forged.epoch + 100}`,
				],
			},
			alice,
		);
		expect(forgedError).toMatchObject({
			code: "LEASE_TOKEN_INVALID",
			details: { reason: "unknown" },
		});

		// Owner mismatch: another agent presents a valid token.
		const owned = await claimFor("row-owned", "plan-owned");
		const ownerMismatch = await callToolError(
			server,
			"workspace_heartbeat",
			{
				claimId: owned.claimId,
				agentId: "bob",
				leaseTokens: [owned.leaseToken],
			},
			bob,
		);
		expect(ownerMismatch).toMatchObject({
			code: "LEASE_TOKEN_INVALID",
			details: { reason: "owner_mismatch" },
		});
	});

	it("returns structured VALIDATION_ERROR for malformed leaseTokens", async () => {
		const env = await createEnv();
		const server = env.server;
		const alice = plainAudience("alice");
		const claim = await callToolSuccess(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-malformed",
				planId: "plan-malformed",
				properties: ["owner"],
				agentId: "alice",
			},
			alice,
		);
		const token = claimTokenOf(claim);

		const wireSyntax = await callToolError(
			server,
			"workspace_heartbeat",
			{
				claimId: token.claimId,
				agentId: "alice",
				leaseTokens: ["not-a-wire-token"],
			},
			alice,
		);
		expect(wireSyntax).toMatchObject({
			success: false,
			toolName: "workspace_heartbeat",
			code: "VALIDATION_ERROR",
		});

		const objectSyntax = await callToolError(
			server,
			"workspace_update",
			{
				claimId: token.claimId,
				agentId: "alice",
				leaseTokens: [{ claimId: "bad claim id", epoch: 1 }],
			},
			alice,
		);
		expect(objectSyntax).toMatchObject({
			code: "VALIDATION_ERROR",
		});

		const missingEpoch = await callToolError(
			server,
			"workspace_complete",
			{
				claimId: token.claimId,
				agentId: "alice",
				handoffSummary: "done",
				leaseTokens: [{ claimId: token.claimId }],
			},
			alice,
		);
		expect(missingEpoch).toMatchObject({
			code: "VALIDATION_ERROR",
		});
	});
});

describe("hub_* MCP fencing tokens and check decisions", () => {
	it("returns epoch and leaseToken for hub claims, validates lifecycle tokens, and denies invalid check tokens in advisory mode", async () => {
		const env = await createEnv();
		const server = env.server;
		const alice = plainAudience("alice");

		const claimed = await callToolSuccess(
			server,
			"hub_claim",
			{
				space: env.space.identifier,
				paths: ["a.ts"],
				agentId: "alice",
			},
			alice,
		);
		const claimRecord = (
			claimed.claims as WorkspaceClaimRecord[]
		)[0] as WorkspaceClaimRecord;
		expect(claimRecord.epoch).toBeGreaterThan(0);
		expect(claimRecord.leaseToken).toBe(
			`${claimRecord.claimId}:${claimRecord.epoch}`,
		);
		expect(claimed.epoch).toBe(claimRecord.epoch);
		expect(claimed.leaseToken).toBe(claimRecord.leaseToken);
		expect(claimed.claimId).toBe(claimRecord.claimId);

		const aborted = await callToolSuccess(
			server,
			"hub_abort",
			{
				agentId: "alice",
				claimIds: [claimRecord.claimId],
			},
			alice,
		);
		expect(aborted).toMatchObject({
			claimId: claimRecord.claimId,
			epoch: claimRecord.epoch,
			leaseToken: claimRecord.leaseToken,
		});

		const checkDenied = await callToolSuccess(
			server,
			"hub_check",
			{
				space: env.space.identifier,
				path: "a.ts",
				agentId: "alice",
				op: "write",
				mode: "advisory",
				leaseTokens: [
					{
						claimId: claimRecord.claimId,
						epoch: claimRecord.epoch,
					},
				],
			},
			alice,
		);
		expect(checkDenied).toMatchObject({
			decision: "deny",
			reason: "LEASE_TOKEN_INVALID",
			report: {
				allowed: false,
				decision: "deny",
				reason: "LEASE_TOKEN_INVALID",
				leaseTokenError: {
					reason: "inactive",
					claimId: claimRecord.claimId,
					epoch: claimRecord.epoch,
				},
			},
		});

		const checkForged = await callToolSuccess(
			server,
			"hub_check",
			{
				space: env.space.identifier,
				path: "b.ts",
				agentId: "alice",
				op: "write",
				mode: "advisory",
				leaseTokens: [
					`${claimRecord.claimId}:${claimRecord.epoch + 50}`,
				],
			},
			alice,
		);
		expect(checkForged).toMatchObject({
			decision: "deny",
			reason: "LEASE_TOKEN_INVALID",
			report: {
				leaseTokenError: { reason: "unknown" },
			},
		});

		const checkMalformed = await callToolError(
			server,
			"hub_check",
			{
				space: env.space.identifier,
				path: "a.ts",
				agentId: "alice",
				op: "write",
				leaseTokens: ["malformed"],
			},
			alice,
		);
		expect(checkMalformed).toMatchObject({
			success: false,
			toolName: "hub_check",
			serviceName: "AgentHub",
			code: "VALIDATION_ERROR",
		});

		const heartbeatInvalid = await callToolError(
			server,
			"hub_heartbeat",
			{
				agentId: "alice",
				claimIds: [claimRecord.claimId],
				leaseTokens: [
					{
						claimId: claimRecord.claimId,
						epoch: claimRecord.epoch,
					},
				],
			},
			alice,
		);
		expect(heartbeatInvalid).toMatchObject({
			success: false,
			toolName: "hub_heartbeat",
			serviceName: "AgentHub",
			code: "LEASE_TOKEN_INVALID",
			details: {
				reason: "inactive",
				claimId: claimRecord.claimId,
				epoch: claimRecord.epoch,
			},
		});

		const heartbeatMalformed = await callToolError(
			server,
			"hub_heartbeat",
			{
				agentId: "alice",
				claimIds: [claimRecord.claimId],
				leaseTokens: [{ claimId: claimRecord.claimId }],
			},
			alice,
		);
		expect(heartbeatMalformed).toMatchObject({
			code: "VALIDATION_ERROR",
		});

		// Valid hub lifecycle tokens preserve the grant token.
		const claimedC = await callToolSuccess(
			server,
			"hub_claim",
			{
				space: env.space.identifier,
				paths: ["c.ts"],
				agentId: "alice",
			},
			alice,
		);
		const tokenC = claimTokenOf(claimedC);
		const heartbeatC = await callToolSuccess(
			server,
			"hub_heartbeat",
			{
				agentId: "alice",
				claimIds: [tokenC.claimId],
				leaseTokens: [
					{ claimId: tokenC.claimId, epoch: tokenC.epoch },
				],
			},
			alice,
		);
		expect(heartbeatC).toMatchObject({
			claimId: tokenC.claimId,
			epoch: tokenC.epoch,
			leaseToken: tokenC.leaseToken,
			claims: [
				{
					claimId: tokenC.claimId,
					epoch: tokenC.epoch,
					leaseToken: tokenC.leaseToken,
				},
			],
		});
		const completeC = await callToolSuccess(
			server,
			"hub_complete",
			{
				agentId: "alice",
				claimIds: [tokenC.claimId],
				handoffSummary: "done",
				leaseTokens: [tokenC.leaseToken],
			},
			alice,
		);
		expect(completeC).toMatchObject({
			epoch: tokenC.epoch,
			leaseToken: tokenC.leaseToken,
		});
	});
});

describe("MCP authentication identity binding", () => {
	function createAccessControl(): AccessControl {
		return AccessControl.fromEnvironment({
			NODE_ENV: "production",
			BUN_GRAPH_DB_AUTH_REQUIRED: "true",
			BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
				"alice-token": {
					id: "alice",
					role: "writer",
					tableIds: ["*"],
					allowSessionAgents: true,
				},
				"bob-token": {
					id: "bob",
					role: "writer",
					tableIds: ["*"],
				},
			}),
		});
	}

	it("binds authenticated agentId and rejects spoofing with AGENT_ID_FORBIDDEN and an audit entry", async () => {
		const env = await createEnv();
		const server = env.server;
		const control = createAccessControl();
		const authRequest = new Request("http://localhost/mcp", {
			method: "POST",
			headers: {
				Authorization: "Bearer alice-token",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: {
					name: "workspace_claim",
					arguments: {
						tableId: TABLE,
						nodeId: "row-auth",
						planId: "plan-auth",
						properties: ["owner"],
					},
				},
			}),
		});
		const decision = await authorizeExternalRequest(
			control,
			authRequest,
			(name, args) => server.resolveToolAccess(name, args),
		);
		expect(decision.allowed).toBe(true);
		if (!decision.allowed || !decision.principal) {
			throw new Error("Expected an authenticated principal");
		}
		const alice = decision.principal;

		const sessionClaim = await callToolSuccess(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-auth-session",
				planId: "plan-auth-session",
				properties: ["owner"],
				agentId: "alice:session-7",
			},
			alice,
		);
		const sessionRecord = sessionClaim.claim as WorkspaceClaimRecord;
		expect(sessionRecord.agentId).toBe("alice:session-7");
		expect(env.leaseStore.getLease(sessionRecord.claimId)?.holderSubjectId).toBe(
			"alice",
		);

		const defaultClaim = await callToolSuccess(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-auth-default",
				planId: "plan-auth-default",
				properties: ["owner"],
			},
			alice,
		);
		const defaultRecord = defaultClaim.claim as WorkspaceClaimRecord;
		expect(defaultRecord.agentId).toBe("alice");
		expect(defaultRecord.agentId).not.toBe("mcp-agent");

		const spoofWorkspace = await callToolError(
			server,
			"workspace_claim",
			{
				tableId: TABLE,
				nodeId: "row-auth-spoof",
				planId: "plan-auth-spoof",
				properties: ["owner"],
				agentId: "bob",
			},
			alice,
		);
		expect(spoofWorkspace).toMatchObject({
			success: false,
			toolName: "workspace_claim",
			serviceName: "AgentWorkspace",
			code: "AGENT_ID_FORBIDDEN",
			details: { agentId: "bob", subjectId: "alice" },
		});
		expect(
			env.workspace.listClaims({
				tableId: TABLE,
				nodeId: "row-auth-spoof",
			}),
		).toEqual([]);

		const spoofHub = await callToolError(
			server,
			"hub_plan",
			{
				space: env.space.identifier,
				paths: ["a.ts"],
				agentId: "bob",
			},
			alice,
		);
		expect(spoofHub).toMatchObject({
			success: false,
			toolName: "hub_plan",
			serviceName: "AgentHub",
			code: "AGENT_ID_FORBIDDEN",
			details: { agentId: "bob", subjectId: "alice" },
		});

		const hubPlan = await callToolSuccess(
			server,
			"hub_plan",
			{
				space: env.space.identifier,
				paths: ["b.ts"],
				notice: "bound to subject",
			},
			alice,
		);
		const plans = hubPlan.plans as Array<{ agentId: string }>;
		expect(plans[0]?.agentId).toBe("alice");
		expect(plans[0]?.agentId).not.toBe("mcp-agent");

		const denied = control.getAuditEvents({ outcome: "denied" });
		expect(denied).toContainEqual(
			expect.objectContaining({
				code: "AGENT_ID_FORBIDDEN",
				principalId: "alice",
				subjectId: "alice",
				agentId: "bob",
				endpoint: "mcp:workspace_claim",
				action: "write",
				reason: "impersonation_denied",
				agentIdDecision: "agent_id_forbidden",
			}),
		);
		expect(denied).toContainEqual(
			expect.objectContaining({
				code: "AGENT_ID_FORBIDDEN",
				principalId: "alice",
				subjectId: "alice",
				agentId: "bob",
				endpoint: "mcp:hub_plan",
				action: "write",
				reason: "impersonation_denied",
				agentIdDecision: "agent_id_forbidden",
			}),
		);
	});

	it("preserves legacy mcp-agent fallback when authentication is disabled", async () => {
		const env = await createEnv();
		const server = env.server;
		const plan = await callToolSuccess(server, "workspace_plan", {
			tableId: TABLE,
			nodeId: "row-dev",
			planId: "plan-dev",
			properties: ["owner"],
		});
		expect(plan.agentId).toBe("mcp-agent");
		const arbitrary = await callToolSuccess(
			server,
			"workspace_plan",
			{
				tableId: TABLE,
				nodeId: "row-dev-free",
				planId: "plan-dev-free",
				properties: ["owner"],
				agentId: "free-agent",
			},
			{ id: "local-dev", role: "writer", tableIds: ["*"] },
		);
		expect(arbitrary.agentId).toBe("free-agent");
	});
});
