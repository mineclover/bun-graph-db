import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { extractAnchorsFromContent } from "@/application/hub/AnchorExtractor.js";
import {
	HubValidationError,
	normalizeRelativePath,
} from "@/application/hub/PathNormalization.js";
import type {
	HubSpaceRecord,
	PathIndexService,
} from "@/application/hub/PathIndexService.js";
import {
	buildMoveWriteScopes,
	type PathOccupancyService,
} from "@/application/hub/PathOccupancyService.js";
import { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import {
	covers,
	isPrefix,
	normalizeScope,
	overlaps,
	overlappingFacets,
	type Scope,
} from "@/application/occupancy/core/index.js";
import type { LeaseStore, LeaseToken } from "@/application/occupancy/store/index.js";
import {
	AccessControl,
	type AccessPrincipal,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
import type {
	AgentWorkspaceCrdtService,
	WorkspaceClaimRecord,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type { McpToolAudience } from "@/application/services/McpToolRegistry.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import type { WorkspaceEventBus } from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import { McpHttpServer } from "@/mcp/http-server/McpHttpServer.js";
import {
	type FetchHttpServer,
	startFetchHttpServer,
} from "@/presentation/http/NodeHttpServer.js";
import { handleHubRoute } from "@/presentation/http/routes/HubRoutes.js";

const T0 = "2026-12-21T10:00:00.000Z";
const MINUTE = 60_000;

function at(offsetMs: number): string {
	return new Date(Date.parse(T0) + offsetMs).toISOString();
}

const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];
const mcpServers: McpHttpServer[] = [];
const httpServers: FetchHttpServer[] = [];
const tempDirectories: string[] = [];

function makeTempDir(prefix = "occupancy-folder-adapter-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
}

function writeFile(root: string, rel: string, content: string): string {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content, "utf8");
	return abs;
}

interface TestEnv {
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
	concurrency: RowConcurrencyService;
	workspace: AgentWorkspaceCrdtService;
	occupancy: PathOccupancyService;
	leaseStore: LeaseStore;
	root: string;
	space: HubSpaceRecord;
	server: McpHttpServer;
}

async function createEnv(
	files: Record<string, string>,
	options: {
		identifier?: string;
		mode?: "advisory" | "enforce";
		requireLease?: boolean;
	} = {},
): Promise<TestEnv> {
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
	const leaseStore = await container.resolve<LeaseStore>(
		CommonTokens.LEASE_STORE,
	);
	workspace.ensureSchema();
	leaseStore.ensureSchema();
	const mirror = new SpaceMirror(pathIndex, { debounceMs: 5 });
	mirrors.push(mirror);
	const root = makeTempDir();
	for (const [rel, content] of Object.entries(files)) {
		writeFile(root, rel, content);
	}
	const { space } = mirror.registerAndScanSpace({
		identifier: options.identifier ?? "folder-adapter-space",
		rootPath: root,
		mode: options.mode,
		requireLease: options.requireLease,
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
	mcpServers.push(server);
	await server.initialize();
	return {
		container,
		db,
		pathIndex,
		mirror,
		bus,
		concurrency,
		workspace,
		occupancy,
		leaseStore,
		root,
		space,
		server,
	};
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

function principalFor(control: AccessControl, id: string): AccessPrincipal {
	const found = control.listPrincipals().find((entry) => entry.id === id);
	if (!found) throw new Error(`Missing principal ${id}`);
	return found;
}

interface RouteResult {
	status: number;
	body: Record<string, unknown>;
}

async function callHubRoute(
	env: TestEnv,
	control: AccessControl,
	token: string,
	pathname: string,
	body: Record<string, unknown>,
): Promise<RouteResult> {
	const request = new Request(`http://localhost${pathname}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify(body),
	});
	const decision = await authorizeExternalRequest(control, request);
	if (!decision.allowed) {
		const response = control.responseFor(decision);
		return {
			status: response.status,
			body: (await response.json()) as Record<string, unknown>,
		};
	}
	const response = await handleHubRoute(request, new URL(request.url), {
		pathIndex: env.pathIndex,
		mirror: env.mirror,
		events: env.bus,
		occupancy: env.occupancy,
	});
	if (!response) throw new Error(`No hub route handled ${pathname}`);
	return {
		status: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

function mcpAudience(
	control: AccessControl,
	principalId: string,
): McpToolAudience {
	const principal = principalFor(control, principalId);
	return {
		id: principal.id,
		role: principal.role,
		tableIds: principal.tableIds,
		accessControl: control,
	} as unknown as McpToolAudience;
}

async function callMcpTool(
	server: McpHttpServer,
	toolName: string,
	args: Record<string, unknown>,
	audience?: McpToolAudience,
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
	const response = await server.handleRequest(
		new Request("http://localhost/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: toolName, arguments: args },
			}),
		}),
		audience,
	);
	expect(response.status).toBe(200);
	const body = (await response.json()) as {
		result?: {
			isError?: boolean;
			structuredContent?: Record<string, unknown>;
			content?: Array<{ text?: string }>;
		};
	};
	const payload =
		body.result?.structuredContent ??
		(JSON.parse(body.result?.content?.[0]?.text ?? "null") as Record<
			string,
			unknown
		>);
	return {
		isError: body.result?.isError === true,
		payload,
	};
}

async function callMcpToolSuccess(
	server: McpHttpServer,
	toolName: string,
	args: Record<string, unknown>,
	audience?: McpToolAudience,
): Promise<Record<string, unknown>> {
	const result = await callMcpTool(server, toolName, args, audience);
	expect(result.isError, `${toolName} error payload`).toBe(false);
	return result.payload;
}

function claimOf(result: RouteResult): WorkspaceClaimRecord {
	const data = result.body.data as { claims: WorkspaceClaimRecord[] };
	const claim = data?.claims?.[0];
	if (!claim) throw new Error("Expected a claimed lease");
	return claim;
}

function tokenOf(claim: {
	claimId: string;
	epoch: number;
}): LeaseToken {
	return { claimId: claim.claimId, epoch: claim.epoch };
}

function scopeJson(scope: Scope): Record<string, unknown> {
	return {
		space: scope.space,
		path: [...scope.path],
		depth: scope.depth,
		facets: scope.facets,
	};
}

function runProcess(
	command: string,
	args: readonly string[],
	options: {
		input?: string;
		cwd?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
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

interface CapturedRequest {
	method: string;
	pathname: string;
	headers: Record<string, string>;
	bodyText?: string;
}

async function startCaptureServer(
	handler: (request: Request, url: URL) => Promise<Response> | Response,
): Promise<{ url: string; requests: CapturedRequest[] }> {
	const requests: CapturedRequest[] = [];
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
			requests.push({
				method: request.method,
				pathname: url.pathname,
				headers,
				...(bodyText !== undefined ? { bodyText } : {}),
			});
			return await handler(request, url);
		},
	});
	httpServers.push(server);
	return { url: `http://127.0.0.1:${server.port}`, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

afterEach(async () => {
	for (const server of httpServers.splice(0)) {
		try {
			await server.stop();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const server of mcpServers.splice(0)) {
		try {
			await server.close();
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

describe("folder adapter overlap matrix on the WP2 scope core", () => {
	it("uses segment prefixes, facet intersections, and subtree plus wildcard invariants", () => {
		const file = normalizeScope({
			space: "space-a",
			path: ["src", "a.ts"],
			depth: "self",
			facets: "*",
		});
		const sameFileContent = normalizeScope({
			space: "space-a",
			path: ["src", "a.ts"],
			depth: "self",
			facets: ["content"],
		});
		const sameFileMeta = normalizeScope({
			space: "space-a",
			path: ["src", "a.ts"],
			depth: "self",
			facets: ["meta"],
		});
		const sameFileAnchor = normalizeScope({
			space: "space-a",
			path: ["src", "a.ts"],
			depth: "self",
			facets: ["md:intro"],
		});
		const otherAnchor = normalizeScope({
			space: "space-a",
			path: ["src", "a.ts"],
			depth: "self",
			facets: ["md:api"],
		});
		const srcSubtree = normalizeScope({
			space: "space-a",
			path: ["src"],
			depth: "subtree",
			facets: "*",
		});
		const pendingChild = normalizeScope({
			space: "space-a",
			path: ["src", "new", "child.ts"],
			depth: "self",
			facets: ["content"],
		});
		const siblingPrefix = normalizeScope({
			space: "space-a",
			path: ["src2", "a.ts"],
			depth: "self",
			facets: "*",
		});
		const parentChildren = normalizeScope({
			space: "space-a",
			path: ["src"],
			depth: "self",
			facets: ["children"],
		});

		expect(isPrefix(["src"], ["src", "a.ts"])).toBe(true);
		expect(isPrefix(["src"], ["src2", "a.ts"])).toBe(false);
		expect(overlaps(file, sameFileContent)).toBe(true);
		expect(overlaps(sameFileContent, sameFileMeta)).toBe(false);
		expect(overlaps(sameFileAnchor, otherAnchor)).toBe(false);
		expect(overlaps(sameFileAnchor, sameFileContent)).toBe(false);
		expect(overlaps(file, sameFileAnchor)).toBe(true);
		expect(overlappingFacets("*", ["md:intro"])).toEqual(["md:intro"]);
		expect(overlappingFacets(["content", "meta"], ["meta"])).toEqual([
			"meta",
		]);
		expect(overlaps(srcSubtree, pendingChild)).toBe(true);
		expect(overlaps(srcSubtree, siblingPrefix)).toBe(false);
		expect(overlaps(parentChildren, sameFileContent)).toBe(false);
		expect(overlaps(parentChildren, srcSubtree)).toBe(true);
		expect(covers(srcSubtree, pendingChild)).toBe(true);
		expect(covers(srcSubtree, siblingPrefix)).toBe(false);
		expect(covers(sameFileContent, file)).toBe(false);
		expect(covers(file, sameFileContent)).toBe(true);
	});

	it("applies content, meta, children, anchor, subtree, pending, and Q1 rules in PathOccupancyService", async () => {
		const env = await createEnv({
			"src/a.ts": "a",
			"src2/a.ts": "sibling",
			"docs/guide.md": "# Intro\n\nintro\n\n# API\n\napi",
		});
		const { occupancy, space, pathIndex } = env;

		const content = occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-a",
			properties: ["content"],
			nowIso: T0,
		});
		expect(content.claims[0]?.properties).toEqual(["content"]);
		const meta = occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-b",
			properties: ["meta"],
			nowIso: T0,
		});
		expect(meta.claims[0]?.properties).toEqual(["meta"]);
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src/a.ts"],
				agentId: "agent-b",
				properties: ["content"],
				nowIso: T0,
			}),
		).toThrowError(/conflicts/i);

		// Parent children facet is a self scope and does not overlap child content.
		const children = occupancy.claim({
			space,
			paths: ["src"],
			agentId: "agent-a",
			scope: "node",
			properties: ["children"],
			nowIso: T0,
		});
		expect(children.claims[0]?.metadata).toMatchObject({
			scope: "node",
			path: "src",
		});
		occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-b",
			properties: ["meta"],
			nowIso: T0,
		});
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src"],
				agentId: "agent-b",
				scope: "node",
				properties: ["children"],
				nowIso: T0,
			}),
		).toThrowError(/conflicts/i);

		// Anchor facets are disjoint on one file and overlap wildcard.
		occupancy.claim({
			space,
			paths: ["docs/guide.md"],
			agentId: "agent-a",
			anchors: ["md:intro"],
			nowIso: T0,
		});
		expect(() =>
			occupancy.claim({
				space,
				paths: ["docs/guide.md"],
				agentId: "agent-b",
				anchors: ["md:intro"],
				nowIso: T0,
			}),
		).toThrowError(/conflicts/i);
		expect(() =>
			occupancy.claim({
				space,
				paths: ["docs/guide.md"],
				agentId: "agent-b",
				properties: ["*"],
				nowIso: T0,
			}),
		).toThrowError(/conflicts/i);

		// An ancestor subtree covers existing and new/pending descendants, but not src2.
		const subtree = occupancy.claim({
			space,
			paths: ["lib"],
			agentId: "agent-a",
			scope: "subtree",
			nowIso: T0,
		});
		expect(subtree.claims[0]?.metadata).toMatchObject({
			scope: "subtree",
			path: "lib",
		});
		expect(() =>
			occupancy.claim({
				space,
				paths: ["lib/new/pending.ts"],
				agentId: "agent-b",
				nowIso: T0,
			}),
		).toThrowError(/conflicts/i);
		expect(pathIndex.getNodeByPath(space.tableId, "lib/new/pending.ts")).toBeNull();
		occupancy.claim({
			space,
			paths: ["lib2/new.ts"],
			agentId: "agent-b",
			nowIso: T0,
		});

		// Q1 rejects explicit facet lists on subtree once not narrowed to self.
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src"],
				agentId: "agent-c",
				properties: ["children"],
				nowIso: T0,
			}),
		).toThrowError(HubValidationError);
		try {
			occupancy.claim({
				space,
				paths: ["src"],
				agentId: "agent-c",
				scope: "subtree",
				properties: ["children"],
				nowIso: T0,
			});
		} catch (error) {
			expect(error).toBeInstanceOf(HubValidationError);
			expect((error as HubValidationError).code).toBe("VALIDATION_ERROR");
		}
		// Files narrow subtree to self first, so explicit facets are accepted.
		const narrowed = occupancy.claim({
			space,
			paths: ["src2/a.ts"],
			agentId: "agent-c",
			scope: "subtree",
			properties: ["content"],
			nowIso: T0,
		});
		expect(narrowed.claims[0]?.metadata).toMatchObject({
			scope: "node",
			path: "src2/a.ts",
		});

		// Pending lease behavior: no filesystem path is created and a parent
		// subtree lease covers the pending child.
		const pending = occupancy.claim({
			space,
			paths: ["future/file.ts"],
			agentId: "agent-d",
			nowIso: T0,
		});
		expect(pathIndex.getNodeByPath(space.tableId, "future/file.ts")?.kind).toBe(
			"pending",
		);
		expect(pending.claims[0]?.metadata).toMatchObject({
			scope: "node",
			path: "future/file.ts",
		});
		expect(() =>
			occupancy.claim({
				space,
				paths: ["future"],
				agentId: "agent-e",
				scope: "subtree",
				nowIso: T0,
			}),
		).toThrowError(/conflicts/i);
		expect(
			occupancy.check({
				space,
				path: "future/file.ts",
				agentId: "agent-e",
				op: "write",
				nowIso: T0,
			}).decision,
		).toBe("warn");
	});
});

describe("canonical table keys on the folder adapter", () => {
	it("stores leases and resolves space aliases through TableKeyResolver only", async () => {
		const env = await createEnv({
			"src/a.ts": "a",
			"src/b.ts": "b",
		});
		const { occupancy, pathIndex, space, db } = env;
		expect(pathIndex.resolveCanonicalTableKey(space)).toBe(space.tableId);
		expect(pathIndex.resolveCanonicalTableKey(space.identifier)).toBe(
			space.tableId,
		);
		expect(space.identifier).not.toBe(space.tableId);

		const claimed = occupancy.claim({
			space: space.identifier,
			paths: ["src/a.ts"],
			agentId: "agent-a",
			nowIso: T0,
		});
		expect(claimed.space.tableId).toBe(space.tableId);
		const leaseSpaces = db
			.query<{ space: string }, [string]>(
				`SELECT DISTINCT space FROM leases WHERE kind = ? ORDER BY space`,
			)
			.all("claim")
			.map((row) => row.space);
		expect(leaseSpaces).toEqual([space.tableId]);

		// Mirror move path rewriting targets the canonical table key only.
		pathIndex.applyMirrorChanges(
			space.identifier,
			[{ op: "moved", fromPath: "src/a.ts", path: "src/c.ts" }],
			{ emitEvents: false },
		);
		const moved = occupancy
			.listActiveAnchorClaims(space, "src/c.ts", { nowIso: T0 })
			.concat(
				occupancy.context({ space, path: "src/c.ts", nowIso: T0 }).activeClaims,
			);
		expect(moved.length).toBeGreaterThan(0);
		const spacesAfterMove = db
			.query<{ space: string }, [string]>(
				`SELECT DISTINCT space FROM leases WHERE kind = ? ORDER BY space`,
			)
			.all("claim")
			.map((row) => row.space);
		expect(spacesAfterMove).toEqual([space.tableId]);
		expect(normalizeRelativePath("src/c.ts")).toBe("src/c.ts");
	});
});

describe("WP5 + WP7 hub passthrough", () => {
	it("persists holderSubjectId through REST and MCP hub_claim and rejects cross-subject tokens", async () => {
		const env = await createEnv({
			"a.ts": "a",
			"b.ts": "b",
			"c.ts": "c",
		});
		const control = makeControl({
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
				agentIds: ["alice"],
			},
		});

		const restClaim = await callHubRoute(
			env,
			control,
			"alice-token",
			"/api/hub/claim",
			{
				space: env.space.identifier,
				paths: ["a.ts"],
				agentId: "alice",
			},
		);
		expect(restClaim.status).toBe(200);
		const restLease = claimOf(restClaim);
		expect(restLease.epoch).toBeGreaterThan(0);
		expect(restLease.leaseToken).toBe(
			`${restLease.claimId}:${restLease.epoch}`,
		);
		const restRow = env.db
			.query<
				{
					space: string;
					holder_subject_id: string | null;
					holder_agent_id: string;
					epoch: number | bigint;
				},
				[string]
			>(
				`SELECT space, holder_subject_id, holder_agent_id, epoch
				 FROM leases WHERE lease_id = ? AND kind = 'claim'`,
			)
			.get(restLease.claimId);
		expect(restRow).toEqual({
			space: env.space.tableId,
			holder_subject_id: "alice",
			holder_agent_id: "alice",
			epoch: restLease.epoch,
		});

		// Cross-subject reuse of alice's token fails owner_mismatch even when
		// bob is allowed to use the same agentId string.
		const crossSubjectCheck = await callHubRoute(
			env,
			control,
			"bob-token",
			"/api/hub/check",
			{
				space: env.space.identifier,
				path: "a.ts",
				agentId: "alice",
				op: "write",
				mode: "advisory",
				leaseTokens: [tokenOf(restLease)],
			},
		);
		expect(crossSubjectCheck.status).toBe(200);
		const crossCheckData = crossSubjectCheck.body.data as {
			decision: string;
			reason?: string;
			report: { leaseTokenError?: { reason: string } };
		};
		expect(crossCheckData).toMatchObject({
			decision: "deny",
			reason: "LEASE_TOKEN_INVALID",
			report: { leaseTokenError: { reason: "owner_mismatch" } },
		});

		const crossSubjectClaim = await callHubRoute(
			env,
			control,
			"bob-token",
			"/api/hub/claim",
			{
				space: env.space.identifier,
				paths: ["b.ts"],
				agentId: "alice",
				leaseTokens: [tokenOf(restLease)],
			},
		);
		expect(crossSubjectClaim.status).toBe(409);
		expect(crossSubjectClaim.body).toMatchObject({
			success: false,
			code: "LEASE_TOKEN_INVALID",
			details: { reason: "owner_mismatch" },
		});

		// MCP hub_claim persists the authenticated subject id as well.
		const aliceAudience = mcpAudience(control, "alice");
		const mcpClaimed = await callMcpToolSuccess(
			env.server,
			"hub_claim",
			{
				space: env.space.identifier,
				paths: ["c.ts"],
				agentId: "alice",
			},
			aliceAudience,
		);
		const mcpClaim = (mcpClaimed.claims as WorkspaceClaimRecord[])[0];
		expect(mcpClaimed.epoch).toBe(mcpClaim?.epoch);
		expect(mcpClaimed.leaseToken).toBe(mcpClaim?.leaseToken);
		expect(
			env.leaseStore.getLease(mcpClaim?.claimId ?? "")?.holderSubjectId,
		).toBe("alice");
	});

	it("validates leaseTokens path-scope coverage on hub_check and REST check", async () => {
		const env = await createEnv({
			"a.ts": "a",
			"b.ts": "b",
		});
		const control = makeControl({
			"alice-token": {
				id: "alice",
				role: "writer",
				tableIds: ["*"],
			},
		});
		const claimed = await callHubRoute(
			env,
			control,
			"alice-token",
			"/api/hub/claim",
			{
				space: env.space.identifier,
				paths: ["a.ts"],
				agentId: "alice",
			},
		);
		expect(claimed.status).toBe(200);
		const lease = claimOf(claimed);
		const token = tokenOf(lease);
		const aliceAudience = mcpAudience(control, "alice");

		const covering = await callMcpToolSuccess(
			env.server,
			"hub_check",
			{
				space: env.space.identifier,
				path: "a.ts",
				agentId: "alice",
				op: "write",
				leaseTokens: [token],
			},
			aliceAudience,
		);
		expect(covering).toMatchObject({ decision: "allow" });

		const siblingMcp = await callMcpToolSuccess(
			env.server,
			"hub_check",
			{
				space: env.space.identifier,
				path: "b.ts",
				agentId: "alice",
				op: "write",
				mode: "advisory",
				leaseTokens: [token],
			},
			aliceAudience,
		);
		expect(siblingMcp).toMatchObject({
			decision: "deny",
			reason: "LEASE_REQUIRED",
			report: { allowed: false, reason: "LEASE_REQUIRED" },
		});

		const siblingRest = await callHubRoute(
			env,
			control,
			"alice-token",
			"/api/hub/check",
			{
				space: env.space.identifier,
				path: "b.ts",
				agentId: "alice",
				op: "write",
				mode: "advisory",
				leaseTokens: [token],
			},
		);
		expect(siblingRest.status).toBe(200);
		expect(siblingRest.body.data).toMatchObject({
			decision: "deny",
			reason: "LEASE_REQUIRED",
			report: {
				allowed: false,
				reason: "LEASE_REQUIRED",
			},
		});

		const forgedRest = await callHubRoute(
			env,
			control,
			"alice-token",
			"/api/hub/check",
			{
				space: env.space.identifier,
				path: "a.ts",
				agentId: "alice",
				op: "write",
				mode: "advisory",
				leaseTokens: [
					{ claimId: lease.claimId, epoch: lease.epoch + 50 },
				],
			},
		);
		expect(forgedRest.status).toBe(200);
		const forgedData = forgedRest.body.data as {
			decision: string;
			reason?: string;
			report: { leaseTokenError?: { reason: string } };
		};
		expect(forgedData).toMatchObject({
			decision: "deny",
			reason: "LEASE_TOKEN_INVALID",
			report: { leaseTokenError: { reason: "unknown" } },
		});

		const aborted = await callHubRoute(
			env,
			control,
			"alice-token",
			"/api/hub/abort",
			{
				agentId: "alice",
				claimIds: [lease.claimId],
				leaseTokens: [token],
			},
		);
		expect(aborted.status).toBe(200);
		const inactiveRest = await callHubRoute(
			env,
			control,
			"alice-token",
			"/api/hub/check",
			{
				space: env.space.identifier,
				path: "a.ts",
				agentId: "alice",
				op: "write",
				mode: "advisory",
				leaseTokens: [token],
			},
		);
		expect(inactiveRest.status).toBe(200);
		expect(inactiveRest.body.data).toMatchObject({
			decision: "deny",
			reason: "LEASE_TOKEN_INVALID",
			report: { leaseTokenError: { reason: "inactive" } },
		});
	});
});

describe("Q15 move scope and overwrite checks with N-03 mirror cleanup", () => {
	it("rejects overwrite without allowOverwrite and checks from, both parent children, and target scopes when allowed", async () => {
		const env = await createEnv({
			"old/moved.ts": "moved",
			"new/existing.ts": "existing",
		});
		const { occupancy, space } = env;
		const nowIso = T0;
		for (const claimInput of [
			{ paths: ["old/moved.ts"], properties: ["content"] },
			{
				paths: ["old"],
				scope: "node" as const,
				properties: ["children"],
			},
			{
				paths: ["new"],
				scope: "node" as const,
				properties: ["children"],
			},
			{ paths: ["new/existing.ts"], properties: ["content"] },
		]) {
			occupancy.claim({
				space,
				agentId: "agent-b",
				...claimInput,
				nowIso,
			});
		}

		const rejected = occupancy.check({
			space,
			path: "new/existing.ts",
			fromPath: "old/moved.ts",
			agentId: "agent-a",
			op: "move",
			nowIso,
		});
		expect(rejected).toMatchObject({
			decision: "deny",
			reason: "OVERWRITE_NOT_ALLOWED",
			report: { allowed: false, reason: "OVERWRITE_NOT_ALLOWED" },
		});
		expect(() =>
			buildMoveWriteScopes({
				space: space.tableId,
				fromPath: "old/moved.ts",
				toPath: "new/existing.ts",
				destinationExists: true,
			}),
		).toThrowError(HubValidationError);

		const allowed = occupancy.check({
			space,
			path: "new/existing.ts",
			fromPath: "old/moved.ts",
			agentId: "agent-a",
			op: "move",
			allowOverwrite: true,
			nowIso,
		});
		expect(allowed.decision).toBe("warn");
		expect(allowed.report.allowed).toBe(true);
		const requestedPaths = allowed.report.violations.map(
			(violation) => violation.requestedPath,
		);
		expect(new Set(requestedPaths)).toEqual(
			new Set(["old/moved.ts", "old", "new", "new/existing.ts"]),
		);
		const required = (allowed.requiredScopes ?? []).map(scopeJson);
		expect(required).toEqual(
			expect.arrayContaining([
				{
					space: space.tableId,
					path: ["old", "moved.ts"],
					depth: "subtree",
					facets: "*",
				},
				{
					space: space.tableId,
					path: ["old"],
					depth: "self",
					facets: ["children"],
				},
				{
					space: space.tableId,
					path: ["new"],
					depth: "self",
					facets: ["children"],
				},
				{
					space: space.tableId,
					path: ["new", "existing.ts"],
					depth: "subtree",
					facets: "*",
				},
			]),
		);

		// Same-parent moves emit a single children scope; non-overwrite moves
		// do not require the target subtree scope.
		const sameParent = buildMoveWriteScopes({
			space: space.tableId,
			fromPath: "dir/a.ts",
			toPath: "dir/b.ts",
		});
		expect(sameParent.requiredScopes.map(scopeJson)).toEqual([
			{
				space: space.tableId,
				path: ["dir", "a.ts"],
				depth: "subtree",
				facets: "*",
			},
			{
				space: space.tableId,
				path: ["dir"],
				depth: "self",
				facets: ["children"],
			},
		]);
		const pendingOverwrite = buildMoveWriteScopes({
			space: space.tableId,
			fromPath: "old/moved.ts",
			toPath: "future/name.ts",
			destinationHasPendingLease: true,
			allowOverwrite: true,
		});
		expect(pendingOverwrite.overwrite).toBe(true);
		expect(pendingOverwrite.target).toBeDefined();
	});

	it("keeps mirror-observed applyMirrorChanges overwrite cleanup working (N-03)", async () => {
		const env = await createEnv({});
		const root = makeTempDir();
		const space = env.pathIndex.createSpace({
			identifier: "n03-adapter-space",
			rootPath: root,
			mode: "enforce",
		});
		env.pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{ op: "created", path: "src", kind: "dir" },
				{ op: "created", path: "src/a.ts", kind: "file", contentHash: "s" },
				{ op: "created", path: "dst", kind: "dir" },
				{ op: "created", path: "dst/a.ts", kind: "file", contentHash: "d" },
			],
			{ emitEvents: false },
		);
		const nowIso = T0;
		env.occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-src",
			nowIso,
		});
		const overwritten = env.occupancy.claim({
			space,
			paths: ["dst/a.ts"],
			agentId: "agent-dst",
			nowIso,
		}).claims[0];
		const overwrittenPlan = env.occupancy.plan({
			space,
			paths: ["dst/a.ts"],
			agentId: "agent-dst",
			planId: "plan-dst",
			nowIso,
		}).plans[0];
		if (!overwritten || !overwrittenPlan) {
			throw new Error("Expected seeded destination occupancy");
		}
		env.concurrency.claimLock({
			nodeId: overwritten.nodeId,
			tableId: space.tableId,
			ownerId: "agent-dst",
			nowIso,
		});
		env.pathIndex.applyMirrorChanges(
			space.tableId,
			[{ op: "moved", fromPath: "src", path: "dst", kind: "dir" }],
			{ emitEvents: false },
		);
		const claimRow = env.db
			.query<{ status: string }, [string]>(
				`SELECT status FROM leases WHERE lease_id = ?`,
			)
			.get(overwritten.claimId);
		expect(claimRow?.status).toBe("aborted");
		const intentRow = env.db
			.query<{ deleted: number | bigint; phase: string }, [string, string, string, string]>(
				`SELECT deleted, phase FROM agent_crdt_intents
				 WHERE table_id = ? AND node_id = ? AND agent_id = ? AND plan_id = ?`,
			)
			.get(
				overwrittenPlan.tableId,
				overwrittenPlan.nodeId,
				overwrittenPlan.agentId,
				overwrittenPlan.planId,
			);
		expect(Number(intentRow?.deleted)).toBe(1);
		expect(intentRow?.phase).toBe("aborted");
		expect(
			env.db
				.query<{ lease_id: string }, [string]>(
					`SELECT lease_id FROM leases WHERE kind = 'lock' AND path_json = ?`,
				)
				.get(JSON.stringify([overwritten.nodeId])),
		).toBeNull();
		const checked = env.occupancy.check({
			space,
			path: "dst/a.ts",
			agentId: "agent-check",
			op: "write",
			nowIso,
		});
		expect(checked.decision).toBe("deny");
		expect(
			checked.report.violations.map((violation) => violation.holderId),
		).toContain("agent-src");
		expect(
			checked.report.violations.map((violation) => violation.holderId),
		).not.toContain("agent-dst");
	});
});

describe("Q16 anchor edit scope and token preservation", () => {
	it("requires content or wildcard scope for structural edits while allowing anchor-scoped in-place edits", async () => {
		const docContent = "# Intro\n\nintro body\n\n# API\n\napi body";
		const env = await createEnv({
			"doc.md": docContent,
			"struct.md": "# Top\n\nbody",
		});
		const { occupancy, space, leaseStore } = env;
		const anchors = extractAnchorsFromContent("doc.md", docContent);
		const intro = anchors.find((anchor) => anchor.name === "md:intro");
		expect(intro).toBeDefined();
		const claimed = occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "alice",
			anchors: ["md:intro"],
			anchorSnapshots: { "md:intro": intro?.contentHash ?? "" },
			nowIso: T0,
		});
		const anchorClaim = claimed.claims[0];
		if (!anchorClaim) throw new Error("Expected anchor claim");
		const anchorToken = tokenOf(anchorClaim);

		const inPlace = occupancy.check({
			space,
			path: "doc.md",
			agentId: "alice",
			op: "write",
			anchors: ["md:intro"],
			anchorEdit: { anchors: ["md:intro"], structural: false },
			leaseTokens: [anchorToken],
			nowIso: at(MINUTE),
		});
		expect(inPlace.decision).toBe("allow");

		const structuralWithAnchorToken = occupancy.check({
			space,
			path: "doc.md",
			agentId: "alice",
			op: "write",
			structural: true,
			anchorEdit: { structural: true },
			leaseTokens: [anchorToken],
			nowIso: at(MINUTE),
		});
		expect(structuralWithAnchorToken).toMatchObject({
			decision: "deny",
			reason: "LEASE_REQUIRED",
			report: { allowed: false, reason: "LEASE_REQUIRED" },
		});
		const structuralWithoutToken = occupancy.check({
			space,
			path: "doc.md",
			agentId: "alice",
			op: "write",
			structural: true,
			nowIso: at(MINUTE),
		});
		expect(structuralWithoutToken).toMatchObject({
			decision: "deny",
			reason: "LEASE_REQUIRED",
		});

		// A content-facet lease (or wildcard) covers the structural check.
		const contentClaim = occupancy.claim({
			space,
			paths: ["struct.md"],
			agentId: "alice",
			properties: ["content"],
			nowIso: T0,
		});
		const contentLease = contentClaim.claims[0];
		if (!contentLease) throw new Error("Expected content claim");
		const structuralWithContent = occupancy.check({
			space,
			path: "struct.md",
			agentId: "alice",
			op: "write",
			structural: true,
			leaseTokens: [tokenOf(contentLease)],
			nowIso: at(MINUTE),
		});
		expect(structuralWithContent.decision).toBe("allow");
		expect(leaseStore.getLease(contentLease.claimId)?.facets).toEqual([
			"content",
		]);
	});

	it("denies structural edits in advisory mode when conflicts and a required lease are both present", async () => {
		const env = await createEnv(
			{ "doc.md": "# Intro\n\nbody" },
			{ mode: "advisory" },
		);
		const { occupancy, space } = env;
		occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "holder",
			anchors: ["md:intro"],
			nowIso: T0,
		});

		const structural = occupancy.check({
			space,
			path: "doc.md",
			agentId: "editor",
			op: "write",
			structural: true,
			mode: "advisory",
			nowIso: at(MINUTE),
		});
		expect(structural).toMatchObject({
			decision: "deny",
			reason: "LEASE_REQUIRED",
			report: {
				allowed: false,
				reason: "LEASE_REQUIRED",
			},
		});
		expect(
			structural.report.violations.map((violation) => violation.holderId),
		).toEqual(expect.arrayContaining(["holder", "lease-required"]));
	});

	it("preserves the (claimId, epoch) token across a 1:1 content-hash anchor rename", async () => {
		const oldContent = "# Intro\n\nstable body\n\n# Other\n\nother";
		const newContent = "# Renamed\n\nstable body\n\n# Other\n\nother";
		const env = await createEnv({ "doc.md": oldContent });
		const { occupancy, space, leaseStore } = env;
		const oldAnchors = extractAnchorsFromContent("doc.md", oldContent);
		const nextAnchors = extractAnchorsFromContent("doc.md", newContent);
		const intro = oldAnchors.find((anchor) => anchor.name === "md:intro");
		expect(intro?.contentHash.length).toBeGreaterThan(0);
		const claimed = occupancy.claim({
			space,
			paths: ["doc.md"],
			agentId: "alice",
			anchors: ["md:intro"],
			anchorSnapshots: { "md:intro": intro?.contentHash ?? "" },
			nowIso: T0,
		});
		const original = claimed.claims[0];
		if (!original) throw new Error("Expected anchor claim");

		const reconciled = occupancy.reconcileAnchors(
			space,
			"doc.md",
			nextAnchors,
			{ nowIso: at(MINUTE) },
		);
		expect(reconciled.renamedAnchors).toEqual([
			{
				claimId: original.claimId,
				from: "md:intro",
				to: "md:renamed",
				reason: "content-hash-match",
			},
		]);
		const migrated = reconciled.claims[0];
		expect(migrated?.claimId).toBe(original.claimId);
		expect(migrated?.epoch).toBe(original.epoch);
		expect(migrated?.leaseToken).toBe(original.leaseToken);
		expect(migrated?.properties).toEqual(["md:renamed"]);
		const lease = leaseStore.getLease(original.claimId);
		expect(lease?.epoch).toBe(original.epoch);
		expect(lease?.facets).toEqual(["md:renamed"]);
		expect(
			leaseStore.verifyLeaseToken(original.leaseToken, {
				nowIso: at(2 * MINUTE),
				holderAgentId: "alice",
			}).valid,
		).toBe(true);
		const renamedCheck = occupancy.check({
			space,
			path: "doc.md",
			agentId: "alice",
			op: "write",
			anchors: ["md:renamed"],
			leaseTokens: [tokenOf(original)],
			nowIso: at(2 * MINUTE),
		});
		expect(renamedCheck.decision).toBe("allow");
	});
});

describe("hook lease token forwarding", () => {
	it("forwards X-Lease-Token from AGENT_HUB_LEASE_TOKEN(S) on hook check and report-write", async () => {
		const { url, requests } = await startCaptureServer((_request, url) => {
			if (
				url.pathname === "/api/hub/check" ||
				url.pathname === "/api/hub/report-write"
			) {
				return jsonResponse({
					success: true,
					data: {
						decision: "allow",
						report: { allowed: true, violations: [] },
					},
				});
			}
			return jsonResponse({ success: true, data: { recorded: 1 } });
		});
		const filePath = join(makeTempDir(), "hook-file.ts");
		const hookPath = join(process.cwd(), "bin/agent-hub-hook");
		const pre = await runProcess(process.execPath, [hookPath], {
			input: JSON.stringify({
				hook_event_name: "PreToolUse",
				session_id: "session-7",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			}),
			env: cleanEnv({
				AGENT_HUB_URL: url,
				AGENT_HUB_SUBJECT: "alice",
				AGENT_HUB_LEASE_TOKEN: "tok1:1",
				AGENT_HUB_LEASE_TOKENS: "tok2:2, tok3:3",
			}),
		});
		expect(pre.status).toBe(0);
		const checkRequest = requests.find(
			(request) => request.pathname === "/api/hub/check",
		);
		expect(checkRequest?.headers["x-lease-token"]).toBe(
			"tok1:1,tok2:2,tok3:3",
		);
		expect(JSON.parse(checkRequest?.bodyText ?? "{}")).toMatchObject({
			agentId: "alice:session-7",
			op: "write",
		});

		const post = await runProcess(process.execPath, [hookPath], {
			input: JSON.stringify({
				hook_event_name: "PostToolUse",
				session_id: "session-7",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			}),
			env: cleanEnv({
				AGENT_HUB_URL: url,
				AGENT_HUB_SUBJECT: "alice",
				AGENT_HUB_LEASE_TOKEN: "tok1:1",
			}),
		});
		expect(post.status).toBe(0);
		const reportRequest = requests.find(
			(request) => request.pathname === "/api/hub/report-write",
		);
		expect(reportRequest?.headers["x-lease-token"]).toBe("tok1:1");
		expect(JSON.parse(reportRequest?.bodyText ?? "{}")).toMatchObject({
			agentId: "alice:session-7",
		});
	});

	it("forwards X-Lease-Token on git pre-commit checks", async () => {
		const { url, requests } = await startCaptureServer((_request, url) => {
			if (url.pathname === "/api/hub/check") {
				return jsonResponse({
					success: true,
					data: {
						decision: "allow",
						report: { allowed: true, violations: [] },
					},
				});
			}
			return jsonResponse({ success: true, data: { recorded: 1 } });
		});
		const repo = makeTempDir("occupancy-folder-adapter-git-");
		for (const args of [
			["init", "-q"],
			["config", "user.email", "adapter@example.test"],
			["config", "user.name", "Adapter Test"],
		]) {
			const result = await runProcess("git", args, {
				cwd: repo,
				env: cleanEnv({}),
			});
			expect(result.status).toBe(0);
		}
		writeFile(repo, "tracked.ts", "export const x = 1;\n");
		const add = await runProcess("git", ["add", "tracked.ts"], {
			cwd: repo,
			env: cleanEnv({}),
		});
		expect(add.status).toBe(0);
		const preCommitPath = join(process.cwd(), "scripts/hub-pre-commit");
		const result = await runProcess(process.execPath, [preCommitPath], {
			cwd: repo,
			env: cleanEnv({
				AGENT_HUB_URL: url,
				AGENT_HUB_ID: "git-agent",
				AGENT_HUB_LEASE_TOKEN: "git1:1",
				AGENT_HUB_LEASE_TOKENS: "git2:2",
				AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
			}),
		});
		expect(result.status).toBe(0);
		const checkRequest = requests.find(
			(request) => request.pathname === "/api/hub/check",
		);
		expect(checkRequest?.headers["x-lease-token"]).toBe("git1:1,git2:2");
		const preCommitBody = JSON.parse(
			checkRequest?.bodyText ?? "{}",
		) as { absPath?: string };
		expect(preCommitBody).toMatchObject({
			agentId: "git-agent",
			op: "write",
		});
		expect(preCommitBody.absPath).toMatch(/tracked\.ts$/);
	});

	it("forwards X-Lease-Token on SessionEnd abort requests", async () => {
		const { url, requests } = await startCaptureServer((_request, url) => {
			if (url.pathname === "/api/hub/abort") {
				return jsonResponse({ success: true, data: { aborted: 1 } });
			}
			return jsonResponse({ success: true, data: { recorded: 1 } });
		});
		const hookPath = join(process.cwd(), "bin/agent-hub-hook");
		const result = await runProcess(process.execPath, [hookPath], {
			input: JSON.stringify({
				hook_event_name: "SessionEnd",
				session_id: "session-lease",
			}),
			env: cleanEnv({
				AGENT_HUB_URL: url,
				AGENT_HUB_SUBJECT: "alice",
				AGENT_HUB_LEASE_TOKEN: "session-claim:2",
				AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
			}),
		});
		expect(result.status).toBe(0);
		const abortRequest = requests.find(
			(request) => request.pathname === "/api/hub/abort",
		);
		expect(abortRequest?.method).toBe("POST");
		expect(abortRequest?.headers["x-lease-token"]).toBe("session-claim:2");
		expect(JSON.parse(abortRequest?.bodyText ?? "{}")).toMatchObject({
			agentId: "alice:session-lease",
			all: true,
			reason: "Session ended",
		});
	});
});

describe("hook and pre-commit contract alignment", () => {
	async function initGitRepository(prefix: string): Promise<string> {
		const repo = makeTempDir(prefix);
		for (const args of [
			["init", "-q"],
			["config", "user.email", "adapter@example.test"],
			["config", "user.name", "Adapter Test"],
		]) {
			const result = await runProcess("git", args, {
				cwd: repo,
				env: cleanEnv({}),
			});
			expect(result.status).toBe(0);
		}
		return repo;
	}

	it("omits agentId in authenticated mode when no session_id or AGENT_HUB_NAME is set", async () => {
		const root = makeTempDir();
		const filePath = writeFile(root, "auth-mode.ts", "export const auth = true;\n");
		const { url, requests } = await startCaptureServer((_request, url) => {
			if (url.pathname === "/api/hub/check") {
				return jsonResponse({
					success: true,
					data: {
						decision: "allow",
						path: filePath,
						op: "write",
						report: { mode: "advisory", allowed: true, violations: [] },
					},
				});
			}
			if (url.pathname === "/api/hub/abort") {
				return jsonResponse({ success: true, data: { aborted: 0 } });
			}
			return jsonResponse({ success: true, data: { recorded: 1 } });
		});
		const hookPath = join(process.cwd(), "bin/agent-hub-hook");
		const authenticatedEnv = cleanEnv({
			AGENT_HUB_URL: url,
			AGENT_HUB_TOKEN: "hook-token",
			AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
		});
		const pre = await runProcess(process.execPath, [hookPath], {
			input: JSON.stringify({
				hook_event_name: "PreToolUse",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			}),
			env: authenticatedEnv,
		});
		expect(pre.status).toBe(0);
		const post = await runProcess(process.execPath, [hookPath], {
			input: JSON.stringify({
				hook_event_name: "PostToolUse",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			}),
			env: authenticatedEnv,
		});
		expect(post.status).toBe(0);
		const sessionEnd = await runProcess(process.execPath, [hookPath], {
			input: JSON.stringify({ hook_event_name: "SessionEnd" }),
			env: authenticatedEnv,
		});
		expect(sessionEnd.status).toBe(0);

		const checkBody = JSON.parse(
			requests.find((request) => request.pathname === "/api/hub/check")
				?.bodyText ?? "{}",
		) as Record<string, unknown>;
		expect(checkBody).not.toHaveProperty("agentId");
		expect(JSON.stringify(checkBody)).not.toContain("unknown-agent");
		const reportBody = JSON.parse(
			requests.find((request) => request.pathname === "/api/hub/report-write")
				?.bodyText ?? "{}",
		) as Record<string, unknown>;
		expect(reportBody).not.toHaveProperty("agentId");
		const abortBody = JSON.parse(
			requests.find((request) => request.pathname === "/api/hub/abort")
				?.bodyText ?? "{}",
		) as Record<string, unknown>;
		expect(abortBody).not.toHaveProperty("agentId");
		expect(JSON.stringify(abortBody)).not.toContain("unknown-agent");
		expect(abortBody).toMatchObject({
			all: true,
			reason: "Session ended",
		});

		const localStart = requests.length;
		const local = await runProcess(process.execPath, [hookPath], {
			input: JSON.stringify({
				hook_event_name: "PreToolUse",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			}),
			env: cleanEnv({
				AGENT_HUB_URL: url,
				AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
			}),
		});
		expect(local.status).toBe(0);
		const localCheck = requests
			.slice(localStart)
			.find((request) => request.pathname === "/api/hub/check");
		expect(JSON.parse(localCheck?.bodyText ?? "{}")).toMatchObject({
			agentId: "unknown-agent",
		});
	});

	it("applies AGENT_HUB_SUBJECT prefix parity in hub-pre-commit", async () => {
		const { url, requests } = await startCaptureServer((_request, url) => {
			if (url.pathname === "/api/hub/check") {
				return jsonResponse({
					success: true,
					data: {
						decision: "allow",
						report: { allowed: true, violations: [] },
					},
				});
			}
			return jsonResponse({ success: true, data: { recorded: 1 } });
		});
		const repo = await initGitRepository("occupancy-folder-adapter-subject-");
		writeFile(repo, "prefixed.ts", "export const prefixed = true;\n");
		const add = await runProcess("git", ["add", "prefixed.ts"], {
			cwd: repo,
			env: cleanEnv({}),
		});
		expect(add.status).toBe(0);
		const preCommitPath = join(process.cwd(), "scripts/hub-pre-commit");
		const unprefixed = await runProcess(process.execPath, [preCommitPath], {
			cwd: repo,
			env: cleanEnv({
				AGENT_HUB_URL: url,
				AGENT_HUB_SUBJECT: "alice",
				AGENT_HUB_ID: "commit-1",
				AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
			}),
		});
		expect(unprefixed.status).toBe(0);
		const prefixed = await runProcess(process.execPath, [preCommitPath], {
			cwd: repo,
			env: cleanEnv({
				AGENT_HUB_URL: url,
				AGENT_HUB_SUBJECT: "alice",
				AGENT_HUB_ID: "alice:commit-2",
				AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
			}),
		});
		expect(prefixed.status).toBe(0);
		const checkRequests = requests.filter(
			(request) => request.pathname === "/api/hub/check",
		);
		expect(checkRequests).toHaveLength(2);
		expect(JSON.parse(checkRequests[0]?.bodyText ?? "{}")).toMatchObject({
			agentId: "alice:commit-1",
		});
		expect(JSON.parse(checkRequests[1]?.bodyText ?? "{}")).toMatchObject({
			agentId: "alice:commit-2",
		});
	});

	it("surfaces LEASE_TOKEN_INVALID and leaseTokenError.reason in hook diagnostics", async () => {
		const root = makeTempDir();
		const filePath = writeFile(root, "lease-invalid.ts", "export const lease = 1;\n");
		let decision: "deny" | "warn" = "deny";
		const { url } = await startCaptureServer((_request, url) => {
			if (url.pathname === "/api/hub/check") {
				return jsonResponse({
					success: true,
					data: {
						decision,
						path: filePath,
						op: "write",
						reason: "LEASE_TOKEN_INVALID",
						report: {
							mode: decision === "deny" ? "enforce" : "advisory",
							allowed: false,
							violations: [],
							reason: "LEASE_TOKEN_INVALID",
							leaseTokenError: {
								reason: "superseded",
								claimId: "claim-lease-1",
								epoch: 1,
								message: "lease token was superseded",
							},
						},
					},
				});
			}
			return jsonResponse({ success: true, data: { recorded: 1 } });
		});
		const hookPath = join(process.cwd(), "bin/agent-hub-hook");
		for (const current of ["deny", "warn"] as const) {
			decision = current;
			const result = await runProcess(process.execPath, [hookPath], {
				input: JSON.stringify({
					hook_event_name: "PreToolUse",
					session_id: "session-lease-invalid",
					tool_name: "Edit",
					tool_input: { file_path: filePath },
				}),
				env: cleanEnv({
					AGENT_HUB_URL: url,
					AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
				}),
			});
			expect(result.status, current).toBe(0);
			const output = JSON.parse(result.stdout.trim()) as {
				hookSpecificOutput?: {
					permissionDecision?: string;
					permissionDecisionReason?: string;
					additionalContext?: string;
				};
			};
			const message =
				current === "deny"
					? (output.hookSpecificOutput?.permissionDecisionReason ?? "")
					: (output.hookSpecificOutput?.additionalContext ?? "");
			expect(
				output.hookSpecificOutput?.permissionDecision,
				current,
			).toBe(current === "deny" ? "deny" : "allow");
			expect(message, current).toContain("LEASE_TOKEN_INVALID");
			expect(message, current).toContain("superseded");
		}
	});

	it("surfaces LEASE_TOKEN_INVALID and leaseTokenError.reason in pre-commit diagnostics", async () => {
		let decision: "deny" | "warn" = "deny";
		const { url } = await startCaptureServer((_request, url) => {
			if (url.pathname === "/api/hub/check") {
				return jsonResponse({
					success: true,
					data: {
						decision,
						reason: "LEASE_TOKEN_INVALID",
						report: {
							mode: decision === "deny" ? "enforce" : "advisory",
							allowed: false,
							violations: [],
							reason: "LEASE_TOKEN_INVALID",
							leaseTokenError: {
								reason: "superseded",
								claimId: "claim-lease-2",
								epoch: 1,
								message: "lease token was superseded",
							},
						},
					},
				});
			}
			return jsonResponse({ success: true, data: { recorded: 1 } });
		});
		const repo = await initGitRepository("occupancy-folder-adapter-diagnostics-");
		writeFile(repo, "diagnostic.ts", "export const diagnostic = true;\n");
		const add = await runProcess("git", ["add", "diagnostic.ts"], {
			cwd: repo,
			env: cleanEnv({}),
		});
		expect(add.status).toBe(0);
		const preCommitPath = join(process.cwd(), "scripts/hub-pre-commit");
		for (const current of ["deny", "warn"] as const) {
			decision = current;
			const result = await runProcess(process.execPath, [preCommitPath], {
				cwd: repo,
				env: cleanEnv({
					AGENT_HUB_URL: url,
					AGENT_HUB_ID: "commit-diagnostics",
					AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
				}),
			});
			expect(result.status, current).toBe(current === "deny" ? 1 : 0);
			expect(result.stderr, current).toContain(
				current === "deny" ? "DENY" : "WARN",
			);
			expect(result.stderr, current).toContain("LEASE_TOKEN_INVALID");
			expect(result.stderr, current).toContain("superseded");
		}
	});
});
