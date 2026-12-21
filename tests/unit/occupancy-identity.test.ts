import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	HubSpaceRecord,
	PathIndexService,
} from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import { WriteReportService } from "@/application/hub/WriteReportService.js";
import {
	AccessControl,
	type AccessPrincipal,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
import type { AgentWorkspaceCrdtService } from "@/application/services/AgentWorkspaceCrdtService.js";
import type { LeaseStore } from "@/application/occupancy/store/index.js";
import {
	LeaseTokenInvalidError,
} from "@/application/services/OccupancyPolicy.js";
import type {
	NodeWriteContext,
	NodeWriteOccupancyGuard,
} from "@/application/services/NodeWriteOccupancyGuard.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import type { WorkspaceEventBus } from "@/application/services/WorkspaceEvents.js";
import type { AsyncLocalNodeWriteContext } from "@/infrastructure/concurrency/AsyncLocalNodeWriteContext.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import { handleConcurrencyRoute } from "@/presentation/http/routes/ConcurrencyRoutes.js";
import { handleHubRoute } from "@/presentation/http/routes/HubRoutes.js";
import {
	LEASE_TOKEN_HEADER,
	readNodeWriteContext,
} from "@/presentation/http/routes/OccupancyHttp.js";
import { handleWorkspaceRoute } from "@/presentation/http/routes/WorkspaceRoutes.js";

const HOOK_PATH = join(process.cwd(), "bin/agent-hub-hook");

const ALICE_TOKEN = "alice-secret-token-value";
const BOB_TOKEN = "bob-secret-token-value";

const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];
const writeReports: WriteReportService[] = [];
const tempDirectories: string[] = [];

interface TestEnv {
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
	occupancy: PathOccupancyService;
	writeReports: WriteReportService;
	concurrency: RowConcurrencyService;
	workspace: AgentWorkspaceCrdtService;
	leaseStore: LeaseStore;
	root: string;
	space: HubSpaceRecord;
}

type RouteHandler = (request: Request, url: URL) => Promise<Response | null>;

interface CallResult {
	status: number;
	body: Record<string, unknown>;
	text: string;
}

interface ProcessResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

function makeTempDir(prefix = "occupancy-identity-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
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
	const bus = await container.resolve<WorkspaceEventBus>(
		CommonTokens.WORKSPACE_EVENT_BUS,
	);
	const occupancy = await container.resolve<PathOccupancyService>(
		CommonTokens.PATH_OCCUPANCY_SERVICE,
	);
	const concurrency = await container.resolve<RowConcurrencyService>(
		CommonTokens.ROW_CONCURRENCY_SERVICE,
	);
	const workspace = await container.resolve<AgentWorkspaceCrdtService>(
		CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
	);
	const leaseStore = await container.resolve<LeaseStore>(
		CommonTokens.LEASE_STORE,
	);
	workspace.ensureSchema();
	concurrency.ensureSchema();

	const root = makeTempDir();
	for (const [rel, content] of [
		["a.ts", "a"],
		["b.ts", "b"],
		["c.ts", "c"],
	] as const) {
		writeFile(root, rel, content);
	}
	const mirror = new SpaceMirror(pathIndex, { debounceMs: 20 });
	mirrors.push(mirror);
	const { space } = mirror.registerAndScanSpace({
		identifier: "identity-space",
		rootPath: root,
		autoWatch: false,
	});
	const reports = new WriteReportService(pathIndex, occupancy, bus, {
		untrackedDelayMs: 5_000,
	});
	writeReports.push(reports);
	return {
		container,
		db,
		pathIndex,
		mirror,
		bus,
		occupancy,
		writeReports: reports,
		concurrency,
		workspace,
		leaseStore,
		root,
		space,
	};
}

function nodeIdFor(env: TestEnv, rel: string): string {
	const node = env.pathIndex.getNodeByPath(env.space.tableId, rel);
	if (!node) throw new Error(`Missing indexed node for ${rel}`);
	return node.id;
}

function makeControl(
	tokens: Record<string, Record<string, unknown>>,
): AccessControl {
	return AccessControl.fromEnvironment({
		NODE_ENV: "production",
		BUN_GRAPH_DB_AUTH_REQUIRED: "true",
		BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify(tokens),
	});
}

function principal(control: AccessControl, id: string): AccessPrincipal {
	const found = control.listPrincipals().find((entry) => entry.id === id);
	if (!found) throw new Error(`Missing principal ${id}`);
	return found;
}

function hubHandler(env: TestEnv): RouteHandler {
	return (request, url) =>
		handleHubRoute(request, url, {
			pathIndex: env.pathIndex,
			mirror: env.mirror,
			events: env.bus,
			occupancy: env.occupancy,
			writeReports: env.writeReports,
		});
}

function workspaceHandler(env: TestEnv): RouteHandler {
	return (request, url) =>
		handleWorkspaceRoute(request, url, env.workspace);
}

function concurrencyHandler(env: TestEnv): RouteHandler {
	return (request, url) =>
		handleConcurrencyRoute(request, url, env.concurrency);
}

async function parseJsonObject(
	response: Response,
): Promise<{ body: Record<string, unknown>; text: string }> {
	const text = await response.text();
	let body: Record<string, unknown> = {};
	try {
		const parsed = JSON.parse(text) as unknown;
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			body = parsed as Record<string, unknown>;
		}
	} catch {
		body = {};
	}
	return { body, text };
}

async function callRoute(
	_env: TestEnv,
	control: AccessControl,
	token: string | undefined,
	path: string,
	body: Record<string, unknown>,
	handler: RouteHandler,
	extraHeaders: Record<string, string> = {},
): Promise<CallResult> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		...extraHeaders,
	};
	if (token) headers.Authorization = `Bearer ${token}`;
	const request = new Request(`http://localhost${path}`, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
	});
	const decision = await authorizeExternalRequest(control, request);
	let response: Response;
	if (!decision.allowed) {
		response = control.responseFor(decision);
	} else {
		const routed = await handler(request, new URL(request.url));
		if (!routed) throw new Error(`No route handled ${path}`);
		response = routed;
	}
	const { body: parsed, text } = await parseJsonObject(response);
	return { status: response.status, body: parsed, text };
}

function snapshotDb(db: ISqliteDatabase): Record<string, number> {
	const tables = db
		.query<{ name: string }, []>(
			`SELECT name FROM sqlite_master
			 WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
			 ORDER BY name`,
		)
		.all();
	const counts: Record<string, number> = {};
	for (const { name } of tables) {
		const row = db
			.query<{ count: number | bigint }, []>(
				`SELECT COUNT(*) AS count FROM "${name.replaceAll('"', '""')}"`,
			)
			.get();
		counts[name] = Number(row?.count ?? 0);
	}
	return counts;
}

function expectAgentIdForbidden(
	result: CallResult,
	expected: { agentId: string | null; subjectId: string },
): void {
	expect(result.status).toBe(403);
	expect(result.body.success).toBe(false);
	expect(result.body.code).toBe("AGENT_ID_FORBIDDEN");
	expect(result.body.details).toEqual(expected);
	expect(typeof result.body.error).toBe("string");
	expect(result.text).not.toContain("agentIds");
	expect(result.text).not.toContain("allowSessionAgents");
	expect(result.text).not.toContain(ALICE_TOKEN);
	expect(result.text).not.toContain(BOB_TOKEN);
}

async function expectForbiddenWithoutMutation(params: {
	env: TestEnv;
	control: AccessControl;
	token: string;
	path: string;
	body: Record<string, unknown>;
	handler: RouteHandler;
	agentId: string;
	subjectId: string;
	extraHeaders?: Record<string, string>;
}): Promise<CallResult> {
	const before = snapshotDb(params.env.db);
	const deniedAuditBefore = params.control.getAuditEvents({ outcome: "denied" })
		.length;
	const result = await callRoute(
		params.env,
		params.control,
		params.token,
		params.path,
		params.body,
		params.handler,
		params.extraHeaders,
	);
	expectAgentIdForbidden(result, {
		agentId: params.agentId,
		subjectId: params.subjectId,
	});
	expect(snapshotDb(params.env.db), params.path).toEqual(before);
	expect(
		params.control.getAuditEvents({ outcome: "denied" }).length,
		params.path,
	).toBe(deniedAuditBefore + 1);
	return result;
}

function cleanHookEnv(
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

function runHook(
	payload: Record<string, unknown>,
	env: Record<string, string | undefined>,
): Promise<ProcessResult> {
	return new Promise((resolveResult, rejectResult) => {
		const child = spawn(process.execPath, [HOOK_PATH], {
			env: cleanHookEnv({ AGENT_HUB_TIMEOUT_MS: "2500", ...env }),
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
		child.stdin.end(JSON.stringify(payload));
	});
}

afterEach(async () => {
	for (const reports of writeReports.splice(0)) {
		try {
			reports.close();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const mirror of mirrors.splice(0)) {
		try {
			mirror.dispose();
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
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("occupancy agent identity binding", () => {
	it("binds the default agentId to the subject id and audits denials without leaking secrets", async () => {
		const env = await createEnv();
		const control = makeControl({
			[ALICE_TOKEN]: { id: "alice", role: "writer", tableIds: ["*"] },
			[BOB_TOKEN]: { id: "bob", role: "writer", tableIds: ["*"] },
		});
		const alice = principal(control, "alice");

		expect(control.resolveDefaultAgentId(alice)).toBe("alice");
		expect(control.isAgentIdAllowed(alice, "alice")).toBe(true);
		expect(control.isAgentIdAllowed(alice, "bob")).toBe(false);
		expect(control.isAgentIdAllowed(alice, "alice:session-1")).toBe(false);
		expect(
			control.authorizeAgentId(alice, undefined, {
				endpoint: "/api/hub/plan",
				action: "write",
			}),
		).toEqual({ allowed: true, agentId: "alice", subjectId: "alice" });

		const explicit = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/hub/plan",
			{ space: env.space.identifier, paths: ["a.ts"], agentId: "alice" },
			hubHandler(env),
		);
		expect(explicit.status).toBe(200);
		const explicitPlans =
			(explicit.body.data as { plans?: Array<{ agentId: string }> })
				.plans ?? [];
		expect(explicitPlans[0]?.agentId).toBe("alice");

		const defaulted = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/hub/plan",
			{ space: env.space.identifier, paths: ["b.ts"] },
			hubHandler(env),
		);
		expect(defaulted.status).toBe(200);
		const defaultedPlans =
			(defaulted.body.data as { plans?: Array<{ agentId: string }> })
				.plans ?? [];
		expect(defaultedPlans[0]?.agentId).toBe("alice");

		const forbidden = await expectForbiddenWithoutMutation({
			env,
			control,
			token: ALICE_TOKEN,
			path: "/api/hub/plan",
			body: { space: env.space.identifier, paths: ["c.ts"], agentId: "bob" },
			handler: hubHandler(env),
			agentId: "bob",
			subjectId: "alice",
		});
		expect(forbidden.text).not.toContain("alice-secret");
		const audit = control.getAuditEvents({ outcome: "denied" })[0];
		expect(audit).toMatchObject({
			code: "AGENT_ID_FORBIDDEN",
			principalId: "alice",
			subjectId: "alice",
			agentId: "bob",
			action: "write",
			endpoint: "/api/hub/plan",
			reason: "impersonation_denied",
			agentIdDecision: "agent_id_forbidden",
		});
	});

	it("matches explicit agentIds, session patterns, and allowSessionAgents strictly within the subject namespace", async () => {
		const env = await createEnv();
		const control = makeControl({
			[ALICE_TOKEN]: {
				id: "alice",
				role: "writer",
				tableIds: ["*"],
				allowSessionAgents: true,
			},
			[BOB_TOKEN]: {
				id: "bob",
				role: "writer",
				tableIds: ["*"],
				agentIds: ["bob:*", "bob:ci-*"],
			},
			"carol-token": {
				id: "carol",
				role: "writer",
				tableIds: ["*"],
				agentIds: ["carol:ci-runner"],
			},
			"dave-token": {
				id: "dave",
				role: "writer",
				tableIds: ["*"],
				agentIds: ["bob:*"],
			},
		});
		const alice = principal(control, "alice");
		expect(control.isAgentIdAllowed(alice, "alice")).toBe(true);
		expect(control.isAgentIdAllowed(alice, "alice:session-42")).toBe(true);
		for (const rejected of [
			"bob",
			"bob:session-42",
			"alice-other",
			"alice:",
		]) {
			expect(control.isAgentIdAllowed(alice, rejected), rejected).toBe(false);
		}

		const bob = principal(control, "bob");
		expect(control.isAgentIdAllowed(bob, "bob")).toBe(true);
		expect(control.isAgentIdAllowed(bob, "bob:session-1")).toBe(true);
		expect(control.isAgentIdAllowed(bob, "bob:ci-runner")).toBe(true);
		expect(control.isAgentIdAllowed(bob, "bob:")).toBe(false);
		expect(control.isAgentIdAllowed(bob, "alice:session-42")).toBe(false);

		const carol = principal(control, "carol");
		expect(control.resolveDefaultAgentId(carol)).toBe("carol:ci-runner");
		expect(control.isAgentIdAllowed(carol, "carol:ci-runner")).toBe(true);
		expect(control.isAgentIdAllowed(carol, "carol:other")).toBe(false);

		// Wildcard entries are namespaced: another subject cannot grant
		// `bob:*` to `dave`.
		const dave = principal(control, "dave");
		expect(control.isAgentIdAllowed(dave, "bob:session-1")).toBe(false);
		expect(control.isAgentIdAllowed(dave, "dave:session-1")).toBe(false);

		const allowed = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/hub/plan",
			{
				space: env.space.identifier,
				paths: ["a.ts"],
				agentId: "alice:session-42",
			},
			hubHandler(env),
		);
		expect(allowed.status).toBe(200);
		const allowedPlans =
			(allowed.body.data as { plans?: Array<{ agentId: string }> }).plans ??
			[];
		expect(allowedPlans[0]?.agentId).toBe("alice:session-42");

		for (const bad of ["bob", "bob:session-42", "alice-other", "alice:"]) {
			await expectForbiddenWithoutMutation({
				env,
				control,
				token: ALICE_TOKEN,
				path: "/api/hub/plan",
				body: {
					space: env.space.identifier,
					paths: ["b.ts"],
					agentId: bad,
				},
				handler: hubHandler(env),
				agentId: bad,
				subjectId: "alice",
			});
		}
	});

	it("rejects impersonated agentIds across every occupancy verb without mutating state", async () => {
		const env = await createEnv();
		const control = makeControl({
			[ALICE_TOKEN]: { id: "alice", role: "writer", tableIds: ["*"] },
			[BOB_TOKEN]: { id: "bob", role: "writer", tableIds: ["*"] },
		});
		const hub = hubHandler(env);
		const workspace = workspaceHandler(env);
		const concurrency = concurrencyHandler(env);
		const nodeB = nodeIdFor(env, "b.ts");
		const nodeC = nodeIdFor(env, "c.ts");

		const hubClaim = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/hub/claim",
			{ space: env.space.identifier, paths: ["a.ts"], agentId: "alice" },
			hub,
		);
		expect(hubClaim.status).toBe(200);
		const hubClaimId =
			(hubClaim.body.data as { claims: Array<{ claimId: string }> }).claims[0]
				?.claimId ?? "";
		expect(hubClaimId).toBeTruthy();

		const workspaceClaim = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/workspace/claim",
			{
				tableId: env.space.tableId,
				nodeId: nodeB,
				agentId: "alice",
				planId: "ws-plan",
				properties: ["summary"],
			},
			workspace,
		);
		expect(workspaceClaim.status).toBe(200);
		const workspaceClaimId =
			(workspaceClaim.body.data as { claimId?: string }).claimId ?? "";
		expect(workspaceClaimId).toBeTruthy();

		const lockClaim = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/concurrency/claim",
			{
				tableId: env.space.tableId,
				nodeId: nodeC,
				ownerId: "alice",
			},
			concurrency,
		);
		expect(lockClaim.status).toBe(200);
		const lockClaimId =
			(lockClaim.body.data as { claimId?: string }).claimId ?? "";
		expect(lockClaimId).toBeTruthy();

		const cases: Array<{
			path: string;
			body: Record<string, unknown>;
			handler: RouteHandler;
		}> = [
			{
				path: "/api/hub/plan",
				body: {
					space: env.space.identifier,
					paths: ["b.ts"],
					agentId: "bob",
				},
				handler: hub,
			},
			{
				path: "/api/hub/claim",
				body: {
					space: env.space.identifier,
					paths: ["c.ts"],
					agentId: "bob",
				},
				handler: hub,
			},
			{
				path: "/api/hub/heartbeat",
				body: { agentId: "bob", claimIds: [hubClaimId] },
				handler: hub,
			},
			{
				path: "/api/hub/complete",
				body: {
					agentId: "bob",
					claimIds: [hubClaimId],
					handoffSummary: "hijack",
				},
				handler: hub,
			},
			{
				path: "/api/hub/abort",
				body: { agentId: "bob", claimIds: [hubClaimId] },
				handler: hub,
			},
			{
				path: "/api/hub/abort",
				body: {
					agentId: "bob",
					all: true,
					space: env.space.identifier,
				},
				handler: hub,
			},
			{
				path: "/api/hub/check",
				body: {
					space: env.space.identifier,
					path: "a.ts",
					agentId: "bob",
					op: "write",
				},
				handler: hub,
			},
			{
				path: "/api/hub/report-write",
				body: {
					space: env.space.identifier,
					path: "a.ts",
					agentId: "bob",
					contentHash: "deadbeef",
				},
				handler: hub,
			},
			{
				path: "/api/workspace/plan",
				body: {
					tableId: env.space.tableId,
					nodeId: nodeB,
					agentId: "bob",
					planId: "ws-plan-bob",
				},
				handler: workspace,
			},
			{
				path: "/api/workspace/claim",
				body: {
					tableId: env.space.tableId,
					nodeId: nodeB,
					agentId: "bob",
					planId: "ws-plan",
				},
				handler: workspace,
			},
			{
				path: "/api/workspace/heartbeat",
				body: { claimId: workspaceClaimId, agentId: "bob" },
				handler: workspace,
			},
			{
				path: "/api/workspace/update",
				body: { claimId: workspaceClaimId, agentId: "bob" },
				handler: workspace,
			},
			{
				path: "/api/workspace/complete",
				body: {
					claimId: workspaceClaimId,
					agentId: "bob",
					handoffSummary: "hijack",
				},
				handler: workspace,
			},
			{
				path: "/api/workspace/abort",
				body: { claimId: workspaceClaimId, agentId: "bob" },
				handler: workspace,
			},
			{
				path: "/api/concurrency/claim",
				body: {
					tableId: env.space.tableId,
					nodeId: nodeC,
					ownerId: "bob",
				},
				handler: concurrency,
			},
			{
				path: "/api/concurrency/heartbeat",
				body: { nodeId: nodeC, ownerId: "bob", claimId: lockClaimId },
				handler: concurrency,
			},
			{
				path: "/api/concurrency/release",
				body: { nodeId: nodeC, ownerId: "bob" },
				handler: concurrency,
			},
			{
				path: "/api/concurrency/commit",
				body: {
					tableId: env.space.tableId,
					nodeId: nodeB,
					actorId: "bob",
					properties: ["summary"],
				},
				handler: concurrency,
			},
			{
				path: "/api/concurrency/occupancy",
				body: {
					tableId: env.space.tableId,
					nodeId: nodeC,
					actorId: "bob",
				},
				handler: concurrency,
			},
		];

		for (const testCase of cases) {
			await expectForbiddenWithoutMutation({
				env,
				control,
				token: ALICE_TOKEN,
				path: testCase.path,
				body: testCase.body,
				handler: testCase.handler,
				agentId: "bob",
				subjectId: "alice",
			});
		}

		// Raw node write header spoofing is rejected before any mutation runs.
		const beforeRaw = snapshotDb(env.db);
		const rawRequest = new Request("http://localhost/graphql", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${ALICE_TOKEN}`,
				"Content-Type": "application/json",
				"X-Agent-Id": "bob",
			},
			body: JSON.stringify({
				query:
					'mutation { updateNode(input: { id: "n1", content: "spoofed" }) { id } }',
			}),
		});
		const rawDecision = await authorizeExternalRequest(control, rawRequest);
		expect(rawDecision).toMatchObject({
			allowed: false,
			status: 403,
			code: "AGENT_ID_FORBIDDEN",
			details: { agentId: "bob", subjectId: "alice" },
		});
		expect(snapshotDb(env.db)).toEqual(beforeRaw);

		// The allowed header value still passes and the original claims survive.
		const allowedRawRequest = new Request("http://localhost/graphql", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${ALICE_TOKEN}`,
				"Content-Type": "application/json",
				"X-Agent-Id": "alice",
			},
			body: JSON.stringify({ query: "query { healthCheck }" }),
		});
		const allowedRawDecision = await authorizeExternalRequest(
			control,
			allowedRawRequest,
		);
		expect(allowedRawDecision.allowed).toBe(true);

		const activeClaims = env.workspace
			.listClaims({ tableId: env.space.tableId })
			.map((claim) => claim.claimId);
		expect(activeClaims).toContain(hubClaimId);
		expect(activeClaims).toContain(workspaceClaimId);
		const activeLocks = env.concurrency
			.listActiveLocks({ tableId: env.space.tableId })
			.map((lock) => lock.claimId);
		expect(activeLocks).toContain(lockClaimId);
	});

	it("rejects completing or aborting another principal's claim and scopes abort all to the bound agentId", async () => {
		const env = await createEnv();
		const control = makeControl({
			[ALICE_TOKEN]: {
				id: "alice",
				role: "writer",
				tableIds: ["*"],
				allowSessionAgents: true,
			},
			[BOB_TOKEN]: { id: "bob", role: "writer", tableIds: ["*"] },
		});
		const hub = hubHandler(env);

		const claimAs = async (
			token: string,
			path: string,
			agentId: string,
		): Promise<string> => {
			const result = await callRoute(
				env,
				control,
				token,
				"/api/hub/claim",
				{ space: env.space.identifier, paths: [path], agentId },
				hub,
			);
			expect(result.status, `${agentId} claim`).toBe(200);
			return (
				(result.body.data as { claims: Array<{ claimId: string }> }).claims[0]
					?.claimId ?? ""
			);
		};

		const bobClaimId = await claimAs(BOB_TOKEN, "a.ts", "bob");
		const aliceClaimId = await claimAs(ALICE_TOKEN, "b.ts", "alice");
		const aliceSessionClaimId = await claimAs(
			ALICE_TOKEN,
			"c.ts",
			"alice:session-42",
		);

		const impersonatedComplete = await expectForbiddenWithoutMutation({
			env,
			control,
			token: ALICE_TOKEN,
			path: "/api/hub/complete",
			body: {
				agentId: "bob",
				claimIds: [bobClaimId],
				handoffSummary: "stolen completion",
			},
			handler: hub,
			agentId: "bob",
			subjectId: "alice",
		});
		expect(impersonatedComplete.status).toBe(403);

		const notOwnedComplete = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/hub/complete",
			{
				agentId: "alice",
				claimIds: [bobClaimId],
				handoffSummary: "not mine",
			},
			hub,
		);
		expect(notOwnedComplete.status).toBe(409);
		expect(notOwnedComplete.body.code).toBe("WORKSPACE_CLAIM_NOT_OWNED");

		await expectForbiddenWithoutMutation({
			env,
			control,
			token: ALICE_TOKEN,
			path: "/api/hub/abort",
			body: { agentId: "bob", claimIds: [bobClaimId] },
			handler: hub,
			agentId: "bob",
			subjectId: "alice",
		});

		const notOwnedAbort = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/hub/abort",
			{ agentId: "alice", claimIds: [bobClaimId] },
			hub,
		);
		expect(notOwnedAbort.status).toBe(409);
		expect(notOwnedAbort.body.code).toBe("WORKSPACE_CLAIM_NOT_OWNED");

		const abortAll = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/hub/abort",
			{ agentId: "alice", all: true, space: env.space.identifier },
			hub,
		);
		expect(abortAll.status).toBe(200);
		const remaining = env.workspace
			.listClaims({ tableId: env.space.tableId })
			.map((claim) => claim.claimId);
		expect(remaining).toContain(bobClaimId);
		expect(remaining).not.toContain(aliceClaimId);
		expect(remaining).toContain(aliceSessionClaimId);

		const bobClaim = env.workspace
			.listClaims({ tableId: env.space.tableId })
			.find((claim) => claim.claimId === bobClaimId);
		expect(bobClaim?.agentId).toBe("bob");
	});

	it("stores holderSubjectId for workspace claims and activates WP4 subject owner_mismatch checks", async () => {
		const env = await createEnv();
		const control = makeControl({
			[ALICE_TOKEN]: { id: "alice", role: "writer", tableIds: ["*"] },
			[BOB_TOKEN]: {
				id: "bob",
				role: "writer",
				tableIds: ["*"],
				agentIds: ["alice"],
			},
		});
		const nodeA = nodeIdFor(env, "a.ts");
		const claimed = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/workspace/claim",
			{
				tableId: env.space.tableId,
				nodeId: nodeA,
				agentId: "alice",
				planId: "subject-plan",
				properties: ["summary"],
			},
			workspaceHandler(env),
		);
		expect(claimed.status).toBe(200);
		const claimData = claimed.body.data as {
			claimId: string;
			epoch: number;
		};
		expect(env.leaseStore.getLease(claimData.claimId)?.holderSubjectId).toBe(
			"alice",
		);

		const directCheck = env.concurrency.checkOccupancy({
			tableId: env.space.tableId,
			nodeId: nodeA,
			actorId: "alice",
			subjectId: "bob",
			properties: ["summary"],
			leaseTokens: [{ claimId: claimData.claimId, epoch: claimData.epoch }],
		});
		expect(directCheck).toMatchObject({
			allowed: false,
			decision: "deny",
			reason: "LEASE_TOKEN_INVALID",
			leaseTokenError: { reason: "owner_mismatch" },
		});

		// Even when a principal is explicitly allowed the same agentId string,
		// the lease's holderSubjectId rejects cross-subject token reuse.
		const crossSubjectCommit = await callRoute(
			env,
			control,
			BOB_TOKEN,
			"/api/concurrency/commit",
			{
				tableId: env.space.tableId,
				nodeId: nodeA,
				actorId: "alice",
				properties: ["summary"],
				leaseTokens: [{ claimId: claimData.claimId, epoch: claimData.epoch }],
			},
			concurrencyHandler(env),
		);
		expect(crossSubjectCommit.status).toBe(409);
		expect(crossSubjectCommit.body.code).toBe("LEASE_TOKEN_INVALID");
		expect(crossSubjectCommit.body.details).toMatchObject({
			reason: "owner_mismatch",
		});
	});

	it("propagates authenticated subjectId into raw node write X-Lease-Token verification", async () => {
		const env = await createEnv();
		const control = makeControl({
			[ALICE_TOKEN]: { id: "alice", role: "writer", tableIds: ["*"] },
			[BOB_TOKEN]: {
				id: "bob",
				role: "writer",
				tableIds: ["*"],
				agentIds: ["alice"],
			},
		});
		const nodeA = nodeIdFor(env, "a.ts");
		const claimed = await callRoute(
			env,
			control,
			ALICE_TOKEN,
			"/api/workspace/claim",
			{
				tableId: env.space.tableId,
				nodeId: nodeA,
				agentId: "alice",
				planId: "raw-subject-plan",
				properties: ["summary"],
			},
			workspaceHandler(env),
		);
		expect(claimed.status).toBe(200);
		const claimData = claimed.body.data as {
			claimId: string;
			epoch: number;
		};

		const rawRequest = new Request("http://localhost/graphql", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${BOB_TOKEN}`,
				"Content-Type": "application/json",
				"X-Agent-Id": "alice",
				[LEASE_TOKEN_HEADER]: `${claimData.claimId}:${claimData.epoch}`,
			},
			body: JSON.stringify({
				query: `mutation { updateNode(input: { id: "${nodeA}", content: "hijacked" }) { id } }`,
			}),
		});
		const decision = await authorizeExternalRequest(control, rawRequest);
		expect(decision).toMatchObject({
			allowed: true,
			principal: { id: "bob" },
		});
		const parsed = readNodeWriteContext(rawRequest);
		if (!parsed.ok) throw new Error(parsed.error);
		const writeContext: NodeWriteContext = {
			...parsed.value,
			...(decision.principal
				? { subjectId: decision.principal.id }
				: {}),
		};
		const guard = await env.container.resolve<NodeWriteOccupancyGuard>(
			CommonTokens.NODE_WRITE_OCCUPANCY_GUARD,
		);
		const contexts = await env.container.resolve<AsyncLocalNodeWriteContext>(
			CommonTokens.NODE_WRITE_CONTEXT,
		);

		let thrown: unknown;
		try {
			contexts.run(writeContext, () =>
				guard.checkNodeFields(nodeA, ["summary"]),
			);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(LeaseTokenInvalidError);
		const error = thrown as LeaseTokenInvalidError;
		expect(error.statusCode).toBe(409);
		expect(error.code).toBe("LEASE_TOKEN_INVALID");
		expect(error.details).toMatchObject({ reason: "owner_mismatch" });

		const ownContext: NodeWriteContext = {
			...parsed.value,
			subjectId: "alice",
		};
		expect(() =>
			contexts.run(ownContext, () =>
				guard.checkNodeFields(nodeA, ["summary"]),
			),
		).not.toThrow();
	});

	it("keeps auth-disabled local development mode accepting arbitrary agentIds with a one-time warning", async () => {
		const env = await createEnv();
		const warnings: string[] = [];
		const control = AccessControl.fromEnvironment(
			{
				NODE_ENV: "development",
				BUN_GRAPH_DB_AUTH_REQUIRED: "false",
			},
			{
				debug() {},
				info() {},
				warn(message: string) {
					warnings.push(message);
				},
				error() {},
			},
		);
		expect(control.isAuthenticationRequired()).toBe(false);
		expect(
			control.authorizeAgentId(undefined, "free-agent", {
				endpoint: "/api/hub/plan",
				action: "write",
			}),
		).toEqual({ allowed: true, agentId: "free-agent" });
		expect(
			control.authorizeAgentId(undefined, undefined, {
				endpoint: "/api/hub/plan",
				action: "write",
			}),
		).toEqual({ allowed: true, agentId: "local" });

		const plan = await callRoute(
			env,
			control,
			undefined,
			"/api/hub/plan",
			{
				space: env.space.identifier,
				paths: ["a.ts"],
				agentId: "free-agent",
			},
			hubHandler(env),
		);
		expect(plan.status).toBe(200);
		const plans =
			(plan.body.data as { plans?: Array<{ agentId: string }> }).plans ?? [];
		expect(plans[0]?.agentId).toBe("free-agent");

		const defaulted = await callRoute(
			env,
			control,
			undefined,
			"/api/hub/plan",
			{ space: env.space.identifier, paths: ["b.ts"] },
			hubHandler(env),
		);
		expect(defaulted.status).toBe(200);
		const defaultedPlans =
			(defaulted.body.data as { plans?: Array<{ agentId: string }> })
				.plans ?? [];
		expect(defaultedPlans[0]?.agentId).toBe("local");

		const rawRequest = new Request("http://localhost/graphql", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Agent-Id": "free-agent",
			},
			body: JSON.stringify({ query: "query { healthCheck }" }),
		});
		const rawDecision = await authorizeExternalRequest(control, rawRequest);
		expect(rawDecision.allowed).toBe(true);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("Authentication is disabled");
	});

	it("maps AGENT_HUB_SUBJECT to a session-scoped agentId in bin/agent-hub-hook", async () => {
		const root = makeTempDir();
		writeFile(root, "a.ts", "a");
		const received: Array<{
			path: string;
			authorization: string | undefined;
			body: Record<string, unknown>;
		}> = [];
		const server = createServer((request, response) => {
			let raw = "";
			request.setEncoding("utf8");
			request.on("data", (chunk: string) => {
				raw += chunk;
			});
			request.on("end", () => {
				const path = request.url ?? "";
				if (path !== "/api/hub/check") {
					response.writeHead(404, { "Content-Type": "application/json" });
					response.end("{}");
					return;
				}
				let parsed: Record<string, unknown> = {};
				try {
					const value = JSON.parse(raw) as unknown;
					if (
						value !== null &&
						typeof value === "object" &&
						!Array.isArray(value)
					) {
						parsed = value as Record<string, unknown>;
					}
				} catch {
					parsed = {};
				}
				received.push({
					path,
					authorization: request.headers.authorization,
					body: parsed,
				});
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(
					JSON.stringify({
						success: true,
						data: {
							decision: "allow",
							path: "a.ts",
							op: "write",
							report: {
								mode: "advisory",
								allowed: true,
								violations: [],
							},
						},
					}),
				);
			});
		});
		await new Promise<void>((resolveListen) => {
			server.listen(0, "127.0.0.1", () => resolveListen());
		});
		try {
			const address = server.address();
			if (!address || typeof address === "string") {
				throw new Error("Expected an IPv4 test server address");
			}
			const url = `http://127.0.0.1:${address.port}`;
			const payload = {
				hook_event_name: "PreToolUse",
				tool_name: "Edit",
				session_id: "s1",
				cwd: root,
				tool_input: { file_path: join(root, "a.ts") },
			};
			const withSubject = await runHook(payload, {
				AGENT_HUB_URL: url,
				AGENT_HUB_TOKEN: "hook-token",
				AGENT_HUB_SUBJECT: "alice",
				AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
			});
			expect(withSubject.status).toBe(0);
			const withoutSubject = await runHook(
				{ ...payload, session_id: "s2" },
				{
					AGENT_HUB_URL: url,
					AGENT_HUB_TOKEN: "hook-token",
					AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
				},
			);
			expect(withoutSubject.status).toBe(0);
			expect(received).toHaveLength(2);
			expect(received[0]?.body.agentId).toBe("alice:s1");
			expect(received[0]?.authorization).toBe("Bearer hook-token");
			expect(received[1]?.body.agentId).toBe("s2");
		} finally {
			await new Promise<void>((resolveClose) => {
				server.close(() => resolveClose());
			});
		}
	});
});
