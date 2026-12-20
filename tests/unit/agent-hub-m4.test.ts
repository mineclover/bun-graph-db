import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	CrdtRegisterRecord,
	WorkspaceClaimRecord,
	WorkspaceClaimStatus,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type { AgentWorkspaceCrdtService } from "@/application/services/AgentWorkspaceCrdtService.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import type { RowLockRecord } from "@/application/services/RowConcurrencyService.js";
import type {
	WorkspaceClaimEvent,
	WorkspaceEvent,
	WorkspaceEventBus,
	WorkspaceLockEvent,
	WorkspacePathEvent,
	WorkspacePlanEvent,
	WorkspaceUntrackedEvent,
	WorkspaceWriteEvent,
} from "@/application/services/WorkspaceEvents.js";
import {
	AccessControl,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
import type {
	HubSpaceRecord,
	MirrorChange,
	PathIndexNode,
	PathIndexService,
	PathNodeKind,
} from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import { WriteReportService } from "@/application/hub/index.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	MetricsRegistry,
	classifyHttpSurface,
} from "@/presentation/http/observability/MetricsRegistry.js";
import { handleOpsOrStudioRoute } from "@/presentation/http/observability/OpsRoutes.js";
import {
	type HubRouteDependencies,
	handleHubRoute,
} from "@/presentation/http/routes/HubRoutes.js";
import {
	FLASH_MS,
	isConflictTone,
} from "@/presentation/ui/occupancy/OccupancyBoardState.js";
import {
	HubTreeState,
	type HubBoardSnapshot,
	type HubTreeClaim,
	type HubTreeLogEntry,
	type HubTreePlan,
} from "@/presentation/ui/hub/HubTreeState.js";

const SERVER_TIME = "2026-12-20T00:00:00.000Z";
const BASE_LOCAL_MS = Date.parse("2026-12-20T00:00:01.000Z");
const FUTURE_EXPIRES_AT = "2026-12-20T00:10:00.000Z";
const SOON_EXPIRES_AT = "2026-12-20T00:00:02.000Z";

const tempDirectories: string[] = [];
const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];
const writeReportServices: WriteReportService[] = [];

function makeTempDir(prefix = "agent-hub-m4-"): string {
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
	writeReports: WriteReportService;
	metrics: MetricsRegistry;
}

async function makeEnv(): Promise<TestEnv> {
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
		untrackedDelayMs: 50,
		metrics: { onUntracked: () => metrics.recordHubUntracked() },
	});
	writeReportServices.push(writeReports);
	const mirror = new SpaceMirror(pathIndex, { debounceMs: 20, writeReports });
	mirrors.push(mirror);
	return {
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
}

function registerSpace(
	env: TestEnv,
	files: Record<string, string>,
	options: {
		identifier?: string;
		mode?: "advisory" | "enforce";
		autoWatch?: boolean;
	} = {},
): { root: string; space: HubSpaceRecord } {
	const root = makeTempDir();
	for (const [rel, content] of Object.entries(files)) {
		writeFile(root, rel, content);
	}
	const { space } = env.mirror.registerAndScanSpace({
		identifier: options.identifier ?? "hub-space",
		rootPath: root,
		mode: options.mode,
		autoWatch: options.autoWatch ?? false,
	});
	return { root, space };
}

function depsFor(env: TestEnv): HubRouteDependencies {
	return {
		pathIndex: env.pathIndex,
		mirror: env.mirror,
		events: env.bus,
		occupancy: env.occupancy,
		writeReports: env.writeReports,
		metrics: env.metrics,
	};
}

async function readJson(
	response: Response | null,
): Promise<{ status: number; body: Record<string, unknown> }> {
	if (!response) throw new Error("Expected a route response");
	return {
		status: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

function makeNode(
	path: string,
	id: string,
	kind: PathNodeKind,
	overrides: Partial<PathIndexNode> = {},
): PathIndexNode {
	const parentPath =
		path === ""
			? null
			: path.includes("/")
				? path.slice(0, path.lastIndexOf("/"))
				: "";
	const name =
		path === ""
			? ""
			: path.includes("/")
				? path.slice(path.lastIndexOf("/") + 1)
				: path;
	const depth = path === "" ? 0 : path.split("/").length;
	return {
		id,
		path,
		name,
		parentPath,
		kind,
		size: kind === "file" ? 12 : 0,
		mtime: 0,
		contentHash: "",
		lastWriter: null,
		lastWriteAt: null,
		depth,
		childCount: 0,
		...overrides,
	};
}

function makeSnapshot(
	nodes: PathIndexNode[],
	overrides: Partial<HubBoardSnapshot> = {},
): HubBoardSnapshot {
	return {
		space: {
			tableId: "1",
			identifier: "space-a",
			rootPath: "/tmp/space-a",
			mode: "advisory",
			ignoreGlobs: [],
			createdAt: SERVER_TIME,
		},
		serverTime: SERVER_TIME,
		eventCursor: 10,
		nodes,
		claims: [],
		plans: [],
		locks: [],
		...overrides,
	};
}

function makeClaimRecord(input: {
	claimId: string;
	nodeId: string;
	path: string;
	agentId: string;
	planId?: string;
	expiresAt?: string;
	status?: WorkspaceClaimStatus;
	scope?: "node" | "subtree";
	properties?: string[];
	notice?: string | null;
}): WorkspaceClaimRecord {
	return {
		claimId: input.claimId,
		tableId: "1",
		nodeId: input.nodeId,
		agentId: input.agentId,
		planId: input.planId ?? `plan-${input.claimId}`,
		properties: input.properties ?? ["*"],
		status: input.status ?? "claimed",
		notice: input.notice ?? null,
		metadata: {
			scope: input.scope ?? "node",
			path: input.path,
		},
		handoffSummary: null,
		resultingVersion: null,
		lamport: 1,
		acquiredAt: SERVER_TIME,
		expiresAt: input.expiresAt ?? FUTURE_EXPIRES_AT,
		updatedAt: SERVER_TIME,
		releasedAt: null,
	};
}

function makePlanRecord(input: {
	nodeId: string;
	path: string;
	agentId: string;
	planId: string;
	properties?: string[];
	expiresAt?: string | null;
	scope?: "node" | "subtree";
	notice?: string | null;
}): CrdtRegisterRecord {
	return {
		tableId: "1",
		nodeId: input.nodeId,
		agentId: input.agentId,
		planId: input.planId,
		phase: "planned",
		targetProperties: input.properties ?? ["*"],
		notice: input.notice ?? null,
		value: {
			path: input.path,
			scope: input.scope ?? "node",
		},
		lamport: 1,
		hlcTs: SERVER_TIME,
		expiresAt: input.expiresAt === undefined ? FUTURE_EXPIRES_AT : input.expiresAt,
		deleted: false,
	};
}

function makeLockRecord(input: {
	nodeId: string;
	ownerId: string;
	expiresAt?: string;
}): RowLockRecord {
	return {
		nodeId: input.nodeId,
		tableId: "1",
		ownerId: input.ownerId,
		acquiredAt: SERVER_TIME,
		expiresAt: input.expiresAt ?? FUTURE_EXPIRES_AT,
		note: null,
	};
}

function branchNodes(): PathIndexNode[] {
	return [
		makeNode("", "1", "dir"),
		makeNode("a", "2", "dir"),
		makeNode("a/b", "3", "dir"),
		makeNode("a/b/c", "4", "dir"),
		makeNode("a/b/c/file.ts", "5", "file"),
		makeNode("a/file.ts", "6", "file"),
		makeNode("src", "7", "dir"),
		makeNode("src/ui", "8", "dir"),
		makeNode("src/ui/button.tsx", "9", "file"),
		makeNode("readme.md", "10", "file"),
		makeNode("z.txt", "11", "file"),
	];
}

function pathsOf(rows: ReadonlyArray<{ path: string }>): string[] {
	return rows.map((row) => row.path);
}

function makeWriteEvent(
	id: number,
	input: {
		path?: string;
		nodeId?: string;
		actorId?: string | null;
		outcome?: "ok" | "warned" | "blocked";
		source?: "hook" | "hub" | "watcher";
		holders?: Array<{ holderId: string; kind: "claim"; properties: string[] }>;
		properties?: string[];
		at?: string;
	} = {},
): WorkspaceWriteEvent & { id: number; at: string } {
	return {
		id,
		at: input.at ?? SERVER_TIME,
		type: "write",
		tableId: "1",
		tableIdentifier: "space-a",
		nodeId: input.nodeId ?? "5",
		actorId: input.actorId === undefined ? "agent-w" : input.actorId,
		properties: input.properties ?? ["*"],
		outcome: input.outcome ?? "ok",
		mode: null,
		holders: input.holders ?? [],
		...(input.source ? { source: input.source } : {}),
		...(input.path !== undefined ? { path: input.path } : {}),
	};
}

function makeClaimEvent(
	id: number,
	input: {
		claimId?: string;
		nodeId?: string;
		path?: string;
		agentId?: string;
		planId?: string;
		status?: string;
		expiresAt?: string;
		handoffSummary?: string | null;
		scope?: "node" | "subtree";
		notice?: string | null;
	},
): WorkspaceClaimEvent & { id: number; at: string } {
	const claim = {
		claimId: input.claimId ?? "claim-1",
		tableId: "1",
		nodeId: input.nodeId ?? "5",
		agentId: input.agentId ?? "agent-a",
		planId: input.planId ?? "plan-1",
		properties: ["*"],
		status: input.status ?? "claimed",
		notice: input.notice ?? null,
		handoffSummary: input.handoffSummary ?? null,
		resultingVersion: null,
		expiresAt: input.expiresAt ?? FUTURE_EXPIRES_AT,
		...(input.path !== undefined || input.scope !== undefined
			? {
					metadata: {
						...(input.path !== undefined ? { path: input.path } : {}),
						...(input.scope !== undefined ? { scope: input.scope } : {}),
					},
				}
			: {}),
	};
	return {
		id,
		at: SERVER_TIME,
		type: "claim",
		claim,
	} as unknown as WorkspaceClaimEvent & { id: number; at: string };
}

function makePlanEvent(
	id: number,
	input: {
		nodeId?: string;
		path?: string;
		agentId?: string;
		planId?: string;
		notice?: string | null;
		expiresAt?: string | null;
		scope?: "node" | "subtree";
	},
): WorkspacePlanEvent & { id: number; at: string } {
	return {
		id,
		at: SERVER_TIME,
		type: "plan",
		tableId: "1",
		nodeId: input.nodeId ?? "5",
		agentId: input.agentId ?? "agent-p",
		planId: input.planId ?? "plan-p",
		properties: ["*"],
		notice: input.notice ?? null,
		expiresAt: input.expiresAt === undefined ? FUTURE_EXPIRES_AT : input.expiresAt,
		...(input.path !== undefined || input.scope !== undefined
			? {
					value: {
						...(input.path !== undefined ? { path: input.path } : {}),
						...(input.scope !== undefined ? { scope: input.scope } : {}),
					},
				}
			: {}),
	} as unknown as WorkspacePlanEvent & { id: number; at: string };
}

function makeLockEvent(
	id: number,
	input: {
		nodeId?: string;
		path?: string;
		ownerId?: string;
		state?: "held" | "released";
		expiresAt?: string;
	},
): WorkspaceLockEvent & { id: number; at: string } {
	return {
		id,
		at: SERVER_TIME,
		type: "lock",
		state: input.state ?? "held",
		tableId: "1",
		nodeId: input.nodeId ?? "5",
		ownerId: input.ownerId ?? "batch",
		expiresAt: input.expiresAt ?? FUTURE_EXPIRES_AT,
		...(input.path !== undefined ? { path: input.path } : {}),
	} as unknown as WorkspaceLockEvent & { id: number; at: string };
}

function makePathEvent(
	id: number,
	input: Omit<WorkspacePathEvent, "type" | "tableId" | "tableIdentifier"> & {
		nodeId?: string;
	},
): WorkspacePathEvent & { id: number; at: string } {
	return {
		id,
		at: SERVER_TIME,
		type: "path",
		tableId: "1",
		tableIdentifier: "space-a",
		...input,
	} as unknown as WorkspacePathEvent & { id: number; at: string };
}

function makeUntrackedEvent(
	id: number,
	path: string,
	holderId = "agent-a",
): WorkspaceUntrackedEvent & { id: number; at: string } {
	return {
		id,
		at: SERVER_TIME,
		type: "untracked",
		tableId: "1",
		tableIdentifier: "space-a",
		path,
		holders: [
			{
				holderId,
				kind: "claim",
				claimId: "claim-1",
				planId: "plan-1",
			},
		],
	};
}

afterEach(async () => {
	for (const mirror of mirrors.splice(0)) {
		mirror.close();
		mirror.dispose();
	}
	for (const service of writeReportServices.splice(0)) {
		service.close();
		service.dispose();
	}
	for (const container of containers.splice(0)) {
		await container.dispose();
	}
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("M4 GET /api/hub/board snapshot", () => {
	it("returns nodes, active claims/plans/locks, serverTime, and eventCursor", async () => {
		const env = await makeEnv();
		const stopCollecting = env.bus.subscribe(() => {});
		const { space } = registerSpace(env, {
			"src/a.ts": "a",
			"src/deep/b.ts": "b",
			"readme.md": "root",
		});
		const deps = depsFor(env);

		env.occupancy.plan({
			space: space.identifier,
			paths: ["src/a.ts"],
			agentId: "agent-plan",
			planId: "plan-snapshot",
			notice: "planning",
			ttlMs: 60_000,
		});
		env.occupancy.claim({
			space: space.identifier,
			paths: ["src/deep/b.ts"],
			agentId: "agent-claim",
			notice: "claiming",
			ttlMs: 60_000,
		});
		const lockNode = env.pathIndex.getNodeByPath(space.tableId, "src/a.ts");
		expect(lockNode).not.toBeNull();
		env.concurrency.claimLock({
			tableId: space.tableId,
			nodeId: lockNode?.id ?? "",
			ownerId: "batch",
			ttlMs: 60_000,
		});
		const cursorBefore = env.bus.lastEventId();
		expect(cursorBefore).toBeGreaterThan(0);

		const url = new URL(
			`http://localhost/api/hub/board?space=${encodeURIComponent(space.identifier)}`,
		);
		const response = await handleHubRoute(
			new Request(url),
			url,
			deps,
		);
		const { status, body } = await readJson(response);
		expect(status).toBe(200);
		expect(body.success).toBe(true);
		const data = body.data as {
			space: HubSpaceRecord;
			serverTime: string;
			eventCursor: number;
			nodes: PathIndexNode[];
			claims: WorkspaceClaimRecord[];
			plans: CrdtRegisterRecord[];
			locks: RowLockRecord[];
		};
		expect(data.space).toMatchObject({
			tableId: space.tableId,
			identifier: space.identifier,
			rootPath: space.rootPath,
			mode: "advisory",
			ignoreGlobs: [],
		});
		expect(Number.isNaN(Date.parse(data.serverTime))).toBe(false);
		expect(data.eventCursor).toBe(cursorBefore);
		expect(data.eventCursor).toBe(env.bus.lastEventId());

		const nodePaths = data.nodes.map((node) => node.path).sort();
		expect(nodePaths).toEqual(
			["", "readme.md", "src", "src/a.ts", "src/deep", "src/deep/b.ts"].sort(),
		);
		for (const node of data.nodes) {
			expect(node).toEqual(
				expect.objectContaining({
					id: expect.any(String),
					path: expect.any(String),
					name: expect.any(String),
					kind: expect.any(String),
					size: expect.any(Number),
					mtime: expect.any(Number),
					contentHash: expect.any(String),
					depth: expect.any(Number),
					childCount: expect.any(Number),
				}),
			);
			expect(
				node.parentPath === null || typeof node.parentPath === "string",
			).toBe(true);
			expect(
				node.lastWriter === null || typeof node.lastWriter === "string",
			).toBe(true);
			expect(
				node.lastWriteAt === null || typeof node.lastWriteAt === "string",
			).toBe(true);
		}

		expect(data.plans).toHaveLength(1);
		expect(data.plans[0]).toMatchObject({
			agentId: "agent-plan",
			planId: "plan-snapshot",
			phase: "planned",
		});
		expect(data.claims).toHaveLength(1);
		expect(data.claims[0]).toMatchObject({
			agentId: "agent-claim",
			status: "claimed",
			metadata: { path: "src/deep/b.ts" },
		});
		// Whole-node path claims also hold a row lock, so the explicit batch
		// lock joins the one acquired by the claim.
		expect(data.locks.length).toBeGreaterThanOrEqual(1);
		expect(data.locks).toContainEqual(
			expect.objectContaining({
			ownerId: "batch",
			nodeId: lockNode?.id,
			}),
		);
		stopCollecting();
	});

	it("rejects a missing space with 400 and an unknown space with 404", async () => {
		const env = await makeEnv();
		const deps = depsFor(env);

		const missingUrl = new URL("http://localhost/api/hub/board");
		const missing = await readJson(
			await handleHubRoute(new Request(missingUrl), missingUrl, deps),
		);
		expect(missing.status).toBe(400);
		expect(missing.body.code).toBe("VALIDATION_ERROR");

		const unknownUrl = new URL(
			"http://localhost/api/hub/board?space=does-not-exist",
		);
		const unknown = await readJson(
			await handleHubRoute(new Request(unknownUrl), unknownUrl, deps),
		);
		expect(unknown.status).toBe(404);
		expect(unknown.body.code).toBe("SPACE_NOT_FOUND");

		const postUrl = new URL("http://localhost/api/hub/board?space=x");
		const post = await readJson(
			await handleHubRoute(
				new Request(postUrl, { method: "POST" }),
				postUrl,
				deps,
			),
		);
		expect(post.status).toBe(405);
	});
});

describe("M4 HubTreeState tree model", () => {
	it("flattens expanded branches, supports toggle/expandAll/collapseAll, and sorts deterministically", () => {
		const state = new HubTreeState();
		state.loadSnapshot(makeSnapshot(branchNodes()), BASE_LOCAL_MS);

		expect(state.expanded.has("")).toBe(true);
		expect(state.expanded.has("a")).toBe(true);
		expect(state.expanded.has("src")).toBe(true);
		expect(state.expanded.has("a/b")).toBe(false);
		expect(pathsOf(state.visibleRows())).toEqual([
			"",
			"a",
			"a/b",
			"a/file.ts",
			"src",
			"src/ui",
			"readme.md",
			"z.txt",
		]);
		// Directories first, then files, lexicographic by name.
		const rootChildren = state
			.visibleRows()
			.filter((row) => row.parentPath === "")
			.map((row) => row.path);
		expect(rootChildren).toEqual(["a", "src", "readme.md", "z.txt"]);

		expect(state.toggleExpanded("a/b")).toBe(true);
		expect(pathsOf(state.visibleRows())).toContain("a/b/c");
		expect(pathsOf(state.visibleRows())).not.toContain("a/b/c/file.ts");
		expect(state.toggleExpanded("a/b/c")).toBe(true);
		expect(pathsOf(state.visibleRows())).toContain("a/b/c/file.ts");
		expect(state.toggleExpanded("a/b/c")).toBe(false);
		expect(pathsOf(state.visibleRows())).not.toContain("a/b/c/file.ts");

		state.expandAll();
		expect(state.visibleRows()).toHaveLength(11);
		expect(pathsOf(state.visibleRows())).toEqual([
			"",
			"a",
			"a/b",
			"a/b/c",
			"a/b/c/file.ts",
			"a/file.ts",
			"src",
			"src/ui",
			"src/ui/button.tsx",
			"readme.md",
			"z.txt",
		]);

		state.collapseAll();
		expect(state.expanded.size).toBe(0);
		expect(pathsOf(state.visibleRows())).toEqual([""]);
		expect(state.toggleExpanded("")).toBe(true);
		expect(pathsOf(state.visibleRows())).toEqual([
			"",
			"a",
			"src",
			"readme.md",
			"z.txt",
		]);

		// Toggling a file is a no-op.
		expect(state.toggleExpanded("readme.md")).toBe(false);
	});

	it("rolls collapsed directories up from deep claims, plans, locks, conflicts, and untracked events", () => {
		const state = new HubTreeState();
		const snapshot = makeSnapshot(branchNodes(), {
			claims: [
				makeClaimRecord({
					claimId: "claim-deep",
					nodeId: "5",
					path: "a/b/c/file.ts",
					agentId: "agent-a",
				}),
			],
			plans: [
				makePlanRecord({
					nodeId: "5",
					path: "a/b/c/file.ts",
					agentId: "agent-b",
					planId: "plan-deep",
				}),
			],
			locks: [makeLockRecord({ nodeId: "5", ownerId: "batch" })],
		});
		state.loadSnapshot(snapshot, BASE_LOCAL_MS);

		state.apply(
			makeWriteEvent(11, {
				path: "a/b/c/file.ts",
				nodeId: "5",
				actorId: "agent-c",
				outcome: "warned",
				source: "hook",
				holders: [{ holderId: "agent-a", kind: "claim", properties: ["*"] }],
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			makeUntrackedEvent(12, "a/b/c/file.ts", "agent-a"),
			BASE_LOCAL_MS,
		);

		const aRollup = state.rollupFor("a");
		expect(aRollup).toMatchObject({
			path: "a",
			directClaimCount: 0,
			subtreeClaimCount: 1,
			directPlanCount: 0,
			subtreePlanCount: 1,
			subtreeConflictCount: 3,
			subtreeUntrackedCount: 1,
			subtreeLockCount: 1,
			hasSubtreeActivity: true,
		});
		expect(aRollup?.contested).toBe(false);

		const deepDirectoryRollup = state.rollupFor("a/b/c");
		expect(deepDirectoryRollup).toMatchObject({
			directClaimCount: 0,
			subtreeClaimCount: 1,
			directPlanCount: 0,
			subtreePlanCount: 1,
			directConflictCount: 0,
			subtreeConflictCount: 3,
			subtreeUntrackedCount: 1,
			subtreeLockCount: 1,
			contested: false,
			hasSubtreeActivity: true,
		});
		const deepFileRollup = state.rollupFor("a/b/c/file.ts");
		expect(deepFileRollup).toMatchObject({
			directClaimCount: 1,
			subtreeClaimCount: 1,
			directPlanCount: 1,
			subtreePlanCount: 1,
			directConflictCount: 3,
			subtreeConflictCount: 3,
			subtreeUntrackedCount: 1,
			subtreeLockCount: 1,
			contested: true,
			hasSubtreeActivity: true,
		});

		// Collapse all but the root's direct children; the deep branch is hidden
		// but the collapsed `a` row still exposes the rollups.
		state.collapseAll();
		state.toggleExpanded("");
		const collapsedRows = state.visibleRows();
		expect(pathsOf(collapsedRows)).toEqual([
			"",
			"a",
			"src",
			"readme.md",
			"z.txt",
		]);
		const aRow = collapsedRows.find((row) => row.path === "a");
		expect(aRow?.expanded).toBe(false);
		expect(aRow).toMatchObject({
			subtreeClaimCount: 1,
			subtreePlanCount: 1,
			subtreeConflictCount: 3,
			subtreeUntrackedCount: 1,
			subtreeLockCount: 1,
			hasSubtreeActivity: true,
		});
		expect(pathsOf(collapsedRows)).not.toContain("a/b/c/file.ts");

		state.expandAll();
		const deepRow = state.visibleRows().find((row) => row.path === "a/b/c/file.ts");
		expect(deepRow).toBeTruthy();
		expect(deepRow?.directClaimCount).toBe(1);
		expect(deepRow?.directPlanCount).toBe(1);
		expect(deepRow?.contested).toBe(true);
		expect(
			(deepRow?.claims ?? []).map((claim: HubTreeClaim) => claim.agentId),
		).toEqual(["agent-a"]);
		expect(
			(deepRow?.plans ?? []).map((plan: HubTreePlan) => plan.planId),
		).toEqual(["plan-deep"]);
		expect(deepRow?.lock?.ownerId).toBe("batch");
		expect(deepRow?.flash?.outcome).toBe("warned");
		expect(deepRow?.untracked?.count).toBe(1);
		expect(deepRow?.lastWriter).toBe("agent-c");
		expect(deepRow?.source).toBe("hook");
	});

	it("searches paths case-insensitively and keeps collapsed ancestors as context", () => {
		const state = new HubTreeState();
		state.loadSnapshot(makeSnapshot(branchNodes()), BASE_LOCAL_MS);
		state.collapseAll();
		expect(pathsOf(state.visibleRows())).toEqual([""]);

		state.setSearchQuery("FILE.TS");
		const matched = state.visibleRows();
		expect(pathsOf(matched)).toEqual([
			"",
			"a",
			"a/b",
			"a/b/c",
			"a/b/c/file.ts",
			"a/file.ts",
		]);
		const aRow = matched.find((row) => row.path === "a");
		expect(aRow?.isAncestorContext).toBe(true);
		expect(aRow?.isSearchMatch).toBe(false);
		const matchRow = matched.find((row) => row.path === "a/b/c/file.ts");
		expect(matchRow?.isSearchMatch).toBe(true);
		expect(matchRow?.isAncestorContext).toBe(false);
		expect(pathsOf(matched)).not.toContain("src");
		expect(pathsOf(matched)).not.toContain("z.txt");

		state.setSearchQuery("SRC/UI");
		expect(pathsOf(state.visibleRows())).toEqual([
			"",
			"src",
			"src/ui",
			"src/ui/button.tsx",
		]);
		expect(
			state.visibleRows().find((row) => row.path === "src")?.isAncestorContext,
		).toBe(true);

		state.setSearchQuery("no-such-path");
		expect(state.visibleRows()).toEqual([]);

		state.setSearchQuery("");
		expect(state.searchActive).toBe(false);
		expect(pathsOf(state.visibleRows())).toEqual([""]);
	});
});

describe("M4 HubTreeState live events", () => {
	it("ignores stale events and handles path created/moved/deleted, write outcomes, claim/plan/lock, untracked, and resync", () => {
		const state = new HubTreeState();
		const nodes = [
			makeNode("", "1", "dir"),
			makeNode("src", "2", "dir"),
			makeNode("src/a.ts", "3", "file"),
			makeNode("src/nested", "4", "dir"),
			makeNode("src/nested/c.ts", "5", "file"),
			makeNode("tmp", "6", "dir"),
			makeNode("tmp/old.ts", "7", "file"),
		];
		state.loadSnapshot(
			makeSnapshot(nodes, {
				claims: [
					makeClaimRecord({
						claimId: "claim-move",
						nodeId: "5",
						path: "src/nested/c.ts",
						agentId: "agent-a",
						scope: "node",
					}),
				],
			}),
			BASE_LOCAL_MS,
		);
		const versionBeforeStale = state.version;
		const eventCountBeforeStale = state.eventCount;
		const stale = state.apply(
			makeWriteEvent(8, {
				path: "src/a.ts",
				nodeId: "3",
				outcome: "warned",
			}),
			BASE_LOCAL_MS,
		);
		expect(stale.changed).toBe(false);
		expect(state.version).toBe(versionBeforeStale);
		expect(state.eventCount).toBe(eventCountBeforeStale);
		expect(state.activeFlashes()).toHaveLength(0);

		// path created, with implicit ancestor directories.
		const created = state.apply(
			makePathEvent(11, {
				op: "created",
				path: "new/deep/created.ts",
				kind: "file",
				nodeId: "100",
			}),
			BASE_LOCAL_MS,
		);
		expect(created.changed).toBe(true);
		expect(state.nodeAt("new/deep/created.ts")?.kind).toBe("file");
		expect(state.nodeAt("new")?.kind).toBe("dir");
		expect(state.nodeAt("new/deep")?.kind).toBe("dir");
		expect(state.nodeIdForPath("new/deep/created.ts")).toBe("100");
		expect(state.pathForNodeId("100")).toBe("new/deep/created.ts");

		// path moved preserves children and occupancy.
		state.apply(
			makePathEvent(12, {
				op: "moved",
				fromPath: "src",
				path: "pkg",
				kind: "dir",
			}),
			BASE_LOCAL_MS,
		);
		expect(state.nodeAt("src")).toBeNull();
		expect(state.nodeAt("pkg")?.kind).toBe("dir");
		expect(state.nodeAt("pkg/a.ts")?.id).toBe("3");
		expect(state.nodeAt("pkg/nested/c.ts")?.id).toBe("5");
		expect(state.nodeAt("src/nested/c.ts")).toBeNull();
		expect(state.activeClaims()).toHaveLength(1);
		expect(state.activeClaims()[0]?.path).toBe("pkg/nested/c.ts");
		expect(state.rollupFor("pkg")?.subtreeClaimCount).toBe(1);
		expect(state.rollupFor("src")).toBeNull();

		// path deleted removes its subtree, occupancy, and rollups.
		state.apply(
			makePathEvent(13, {
				op: "deleted",
				path: "new",
				kind: "dir",
			}),
			BASE_LOCAL_MS,
		);
		expect(state.nodeAt("new")).toBeNull();
		expect(state.nodeAt("new/deep/created.ts")).toBeNull();
		expect(state.pathForNodeId("100")).toBeNull();
		expect(state.rollupFor("new")).toBeNull();

		// write ok / warned / blocked on pkg/a.ts.
		state.apply(
			makeWriteEvent(14, {
				path: "pkg/a.ts",
				nodeId: "3",
				actorId: "agent-write",
				outcome: "warned",
				source: "hook",
				holders: [{ holderId: "agent-a", kind: "claim", properties: ["*"] }],
			}),
			BASE_LOCAL_MS,
		);
		state.expandAll();
		let row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.flash?.outcome).toBe("warned");
		expect(row?.flash?.holders).toEqual(["agent-a"]);
		expect(row?.lastWriter).toBe("agent-write");
		expect(row?.source).toBe("hook");
		expect(state.conflictCount).toBe(1);
		expect(state.recentLog("all")[0]).toMatchObject({
			tone: "warn",
			path: "pkg/a.ts",
		});

		const beforeBlockedWriter = row?.lastWriter;
		state.apply(
			makeWriteEvent(15, {
				path: "pkg/a.ts",
				nodeId: "3",
				actorId: "agent-intruder",
				outcome: "blocked",
				source: "hub",
			}),
			BASE_LOCAL_MS,
		);
		row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.flash?.outcome).toBe("blocked");
		expect(row?.lastWriter).toBe(beforeBlockedWriter);
		expect(state.conflictCount).toBe(2);
		expect(state.recentLog("all")[0]?.tone).toBe("block");

		state.apply(
			makeWriteEvent(16, {
				path: "pkg/a.ts",
				nodeId: "3",
				actorId: "agent-intruder",
				outcome: "ok",
				source: "hub",
			}),
			BASE_LOCAL_MS,
		);
		row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.flash?.outcome).toBe("ok");
		expect(row?.lastWriter).toBe("agent-intruder");
		expect(row?.source).toBe("hub");
		expect(state.conflictCount).toBe(2);

		state.apply(
			makeWriteEvent(17, {
				path: "pkg/a.ts",
				nodeId: "3",
				actorId: null,
				outcome: "ok",
				source: "watcher",
			}),
			BASE_LOCAL_MS,
		);
		row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.lastWriter).toBe("unknown");
		expect(row?.source).toBe("watcher");

		// claim event via metadata.path with an unknown node id, then completion.
		state.apply(
			makeClaimEvent(18, {
				claimId: "claim-event",
				nodeId: "unknown-node",
				path: "pkg/a.ts",
				agentId: "agent-claim",
				planId: "plan-event",
				status: "claimed",
				scope: "node",
			}),
			BASE_LOCAL_MS,
		);
		expect(state.activeClaims()).toHaveLength(2);
		row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.claims.map((claim) => claim.agentId)).toContain("agent-claim");
		expect(row?.directClaimCount).toBe(1);

		state.apply(
			makeClaimEvent(19, {
				claimId: "claim-event",
				nodeId: "unknown-node",
				path: "pkg/a.ts",
				agentId: "agent-claim",
				planId: "plan-event",
				status: "completed",
				handoffSummary: "done",
			}),
			BASE_LOCAL_MS,
		);
		expect(state.activeClaims()).toHaveLength(1);
		row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.claims.map((claim) => claim.agentId)).not.toContain("agent-claim");
		expect(state.recentLog("all")[0]).toMatchObject({
			tone: "ok",
			path: "pkg/a.ts",
		});

		// plan event resolved from its value.path extension.
		state.apply(
			makePlanEvent(20, {
				nodeId: "another-unknown-node",
				path: "pkg/a.ts",
				agentId: "agent-plan",
				planId: "plan-live",
				scope: "node",
			}),
			BASE_LOCAL_MS,
		);
		row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.plans.map((plan) => plan.agentId)).toEqual(["agent-plan"]);
		expect(state.rollupFor("pkg")?.subtreePlanCount).toBe(1);

		// lock held and released, resolved from the node id index.
		state.apply(
			makeLockEvent(21, {
				nodeId: "3",
				ownerId: "batch",
				state: "held",
			}),
			BASE_LOCAL_MS,
		);
		row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.lock?.ownerId).toBe("batch");
		expect(state.rollupFor("pkg")?.subtreeLockCount).toBe(1);
		state.apply(
			makeLockEvent(22, {
				nodeId: "3",
				ownerId: "batch",
				state: "released",
			}),
			BASE_LOCAL_MS,
		);
		row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.lock).toBeNull();
		expect(state.rollupFor("pkg")?.subtreeLockCount).toBe(0);

		// untracked marks the node and its ancestor rollups and logs a conflict tone.
		state.apply(makeUntrackedEvent(23, "pkg/a.ts", "agent-a"), BASE_LOCAL_MS);
		row = state
			.visibleRows()
			.find((candidate) => candidate.path === "pkg/a.ts");
		expect(row?.untracked?.count).toBe(1);
		expect(row?.untracked?.holders).toEqual(["agent-a"]);
		expect(state.rollupFor("pkg")).toMatchObject({
			subtreeConflictCount: 1,
			subtreeUntrackedCount: 1,
			hasSubtreeActivity: true,
		});
		expect(state.recentLog("conflict")[0]).toMatchObject({
			tone: "untracked",
			path: "pkg/a.ts",
		});
		expect(state.conflictCount).toBe(3);

		const resyncEvent = {
			id: 24,
			at: SERVER_TIME,
			type: "resync",
			reason: "merge",
		} as unknown as WorkspaceEvent;
		const resyncResult = state.apply(resyncEvent, BASE_LOCAL_MS);
		expect(resyncResult.resync).toBe(true);
		expect(resyncResult.changed).toBe(true);
	});

	it("syncs real WorkspaceEventBus ids and preserves pending descendants on path deletion (N-07)", async () => {
		const env = await makeEnv();
		const root = makeTempDir("agent-hub-n07-");
		writeFile(root, "docs/a.md", "# A\n");
		const { space } = env.mirror.registerAndScanSpace({
			identifier: "n07-space",
			rootPath: root,
			autoWatch: false,
		});
		const state = new HubTreeState();
		state.loadSnapshot(
			{
				space,
				serverTime: new Date().toISOString(),
				eventCursor: env.bus.lastEventId(),
				nodes: env.pathIndex.listIndexedPaths(space.tableId),
				claims: [],
				plans: [],
				locks: [],
			},
			Date.now(),
		);
		const unsubscribe = env.bus.subscribe((event) =>
			state.apply(event, Date.now()),
		);
		try {
			env.occupancy.plan({
				space,
				paths: ["docs/notes/new.md"],
				agentId: "planner",
				planId: "plan-n07",
			});
			const pendingNode = env.pathIndex.getNodeByPath(
				space.tableId,
				"docs/notes/new.md",
			);
			const pendingDir = env.pathIndex.getNodeByPath(
				space.tableId,
				"docs/notes",
			);
			expect(pendingNode?.kind).toBe("pending");
			expect(state.nodeIdForPath("docs/notes/new.md")).toBe(pendingNode?.id);
			expect(state.nodeIdForPath("docs/notes")).toBe(pendingDir?.id);
			expect(state.pathForNodeId(pendingNode?.id ?? "")).toBe(
				"docs/notes/new.md",
			);
			const planLog = state
				.recentLog("all")
				.find((entry) => entry.text.includes("계획 docs/notes/new.md"));
			expect(planLog?.nodeId).toBe(pendingNode?.id);
			expect(planLog?.text).not.toContain(`#${pendingNode?.id}`);

			env.occupancy.claim({
				space,
				paths: ["docs/notes/new.md"],
				agentId: "agent-claim",
			});
			expect(state.activeClaims()[0]).toMatchObject({
				path: "docs/notes/new.md",
				nodeId: pendingNode?.id,
			});

			// Implicit ancestor first, then the real directory event replaces its id.
			env.pathIndex.applyMirrorChanges(
				space.tableId,
				[
					{
						op: "created",
						path: "fresh/file.ts",
						kind: "file",
						size: 1,
						mtime: 1,
						contentHash: "fresh",
					},
				],
				{ emitEvents: true },
			);
			const freshFile = env.pathIndex.getNodeByPath(
				space.tableId,
				"fresh/file.ts",
			);
			expect(state.nodeIdForPath("fresh/file.ts")).toBe(freshFile?.id);
			expect(state.nodeIdForPath("fresh")).toBe("local:fresh");
			env.pathIndex.applyMirrorChanges(
				space.tableId,
				[
					{
						op: "created",
						path: "fresh",
						kind: "dir",
						size: 0,
						mtime: 1,
						contentHash: "",
					},
				],
				{ emitEvents: true },
			);
			const freshDir = env.pathIndex.getNodeByPath(space.tableId, "fresh");
			expect(state.nodeIdForPath("fresh")).toBe(freshDir?.id);
			expect(state.pathForNodeId(freshDir?.id ?? "")).toBe("fresh");

			env.pathIndex.applyMirrorChanges(
				space.tableId,
				[{ op: "deleted", path: "docs", kind: "dir" }],
				{ emitEvents: true },
			);
			expect(state.nodeAt("docs/a.md")).toBeNull();
			expect(state.nodeAt("docs")).not.toBeNull();
			expect(state.nodeAt("docs/notes")).toMatchObject({
				kind: "pending",
				id: pendingDir?.id,
			});
			expect(state.nodeAt("docs/notes/new.md")).toMatchObject({
				kind: "pending",
				id: pendingNode?.id,
			});
			expect(state.activeClaims()[0]?.path).toBe("docs/notes/new.md");
		} finally {
			unsubscribe();
		}
	});

	it("prunes expired claims, plans, locks, and finished flashes", () => {
		const state = new HubTreeState();
		const snapshot = makeSnapshot(branchNodes(), {
			claims: [
				makeClaimRecord({
					claimId: "expiring-claim",
					nodeId: "5",
					path: "a/b/c/file.ts",
					agentId: "agent-a",
					expiresAt: SOON_EXPIRES_AT,
				}),
			],
			plans: [
				makePlanRecord({
					nodeId: "5",
					path: "a/b/c/file.ts",
					agentId: "agent-b",
					planId: "expiring-plan",
					expiresAt: SOON_EXPIRES_AT,
				}),
			],
			locks: [
				makeLockRecord({
					nodeId: "5",
					ownerId: "batch",
					expiresAt: SOON_EXPIRES_AT,
				}),
			],
		});
		state.loadSnapshot(snapshot, BASE_LOCAL_MS);
		state.apply(
			makeWriteEvent(11, {
				path: "a/b/c/file.ts",
				nodeId: "5",
				outcome: "warned",
			}),
			BASE_LOCAL_MS,
		);
		expect(state.activeClaims()).toHaveLength(1);
		expect(state.activePlans()).toHaveLength(1);
		expect(state.activeLocks()).toHaveLength(1);
		expect(state.activeFlashes()).toHaveLength(1);

		// One second in: everything is still live.
		expect(state.prune(BASE_LOCAL_MS + 1_000)).toBe(false);

		// Past the claim/plan/lock expiry and the flash window.
		expect(state.prune(BASE_LOCAL_MS + FLASH_MS + 2_000)).toBe(true);
		expect(state.activeClaims()).toHaveLength(0);
		expect(state.activePlans()).toHaveLength(0);
		expect(state.activeLocks()).toHaveLength(0);
		expect(state.activeFlashes()).toHaveLength(0);
		expect(state.rollupFor("a")?.subtreeConflictCount).toBe(0);
		expect(state.prune(BASE_LOCAL_MS + FLASH_MS + 3_000)).toBe(false);
	});

	it("prunes stale sources/untracked entries and bounds the agent map (N-16)", () => {
		const state = new HubTreeState();
		state.loadSnapshot(
			makeSnapshot([
				makeNode("", "1", "dir"),
				makeNode("a.ts", "2", "file"),
			]),
			BASE_LOCAL_MS,
		);
		state.apply(makeUntrackedEvent(11, "removed.ts", "agent-ghost"), BASE_LOCAL_MS);
		state.apply(
			makeWriteEvent(12, {
				path: "removed.ts",
				nodeId: "999",
				actorId: "agent-ghost",
				outcome: "ok",
				source: "hook",
			}),
			BASE_LOCAL_MS,
		);
		state.apply(makeUntrackedEvent(13, "a.ts", "agent-live"), BASE_LOCAL_MS);
		expect(state.untrackedMarks().map((mark) => mark.path)).toEqual(
			expect.arrayContaining(["removed.ts", "a.ts"]),
		);
		expect(state.prune(BASE_LOCAL_MS + FLASH_MS + 1_000)).toBe(true);
		expect(state.untrackedMarks().map((mark) => mark.path)).toEqual(["a.ts"]);

		state.apply(
			makePathEvent(14, {
				op: "created",
				path: "removed.ts",
				kind: "file",
				nodeId: "1000",
			}),
			BASE_LOCAL_MS,
		);
		expect(state.rowForPath("removed.ts")?.source).toBeNull();

		state.apply(
			makeClaimEvent(15, {
				claimId: "claim-holder",
				nodeId: "2",
				path: "a.ts",
				agentId: "active-holder",
				planId: "plan-holder",
				status: "claimed",
			}),
			BASE_LOCAL_MS,
		);
		for (let index = 0; index < 140; index += 1) {
			state.apply(
				makeWriteEvent(16 + index, {
					path: "a.ts",
					nodeId: "2",
					actorId: `agent-${index}`,
					outcome: "ok",
					source: "hook",
				}),
				BASE_LOCAL_MS + index,
			);
		}
		expect(state.agentList().length).toBeGreaterThan(100);
		expect(state.prune(BASE_LOCAL_MS + FLASH_MS + 2_000)).toBe(true);
		const agents = state.agentList();
		expect(agents).toHaveLength(100);
		expect(agents.some((agent) => agent.agentId === "active-holder")).toBe(true);
		expect(agents.some((agent) => agent.agentId === "agent-0")).toBe(false);
		expect(state.prune(BASE_LOCAL_MS + FLASH_MS + 3_000)).toBe(false);
	});
});

describe("M4 HubTreeState conflict tones, pause queue, agents, and activity follow", () => {
	it("reuses OccupancyBoardState conflict tones for warn/block/untracked and queues paused logs", () => {
		expect(isConflictTone("warn")).toBe(true);
		expect(isConflictTone("block")).toBe(true);
		expect(isConflictTone("ok")).toBe(false);
		expect(isConflictTone("info")).toBe(false);

		const state = new HubTreeState();
		state.loadSnapshot(
			makeSnapshot([
				makeNode("", "1", "dir"),
				makeNode("a", "2", "dir"),
				makeNode("a/x.ts", "3", "file"),
				makeNode("b", "4", "dir"),
				makeNode("b/y.ts", "5", "file"),
			]),
			BASE_LOCAL_MS,
		);

		let nextId = 11;
		state.apply(
			makeWriteEvent(nextId++, {
				path: "a/x.ts",
				nodeId: "3",
				actorId: "agent-ok",
				outcome: "ok",
				source: "hub",
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			makeWriteEvent(nextId++, {
				path: "a/x.ts",
				nodeId: "3",
				actorId: "agent-warn",
				outcome: "warned",
				source: "hook",
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			makeWriteEvent(nextId++, {
				path: "a/x.ts",
				nodeId: "3",
				actorId: "agent-block",
				outcome: "blocked",
				source: "hub",
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			makeUntrackedEvent(nextId++, "b/y.ts", "agent-warn"),
			BASE_LOCAL_MS,
		);

		expect(state.conflictCount).toBe(3);
		const conflicts = state.recentLog("conflict");
		expect(conflicts.map((entry: HubTreeLogEntry) => entry.tone)).toEqual([
			"untracked",
			"block",
			"warn",
		]);
		expect(state.recentLog("all").map((entry) => entry.tone)).toEqual([
			"untracked",
			"block",
			"warn",
			"ok",
		]);

		state.setLogFilter("conflict");
		expect(state.logFilter).toBe("conflict");
		state.setLogPaused(true);
		expect(state.isLogHeld()).toBe(true);
		state.apply(
			makeWriteEvent(nextId++, {
				path: "a/x.ts",
				nodeId: "3",
				actorId: "agent-paused",
				outcome: "warned",
				source: "hub",
			}),
			BASE_LOCAL_MS,
		);
		expect(state.queuedLogCount()).toBe(1);
		state.apply(
			makeWriteEvent(nextId++, {
				path: "a/x.ts",
				nodeId: "3",
				actorId: "agent-paused",
				outcome: "ok",
				source: "hub",
			}),
			BASE_LOCAL_MS,
		);
		// Only conflict entries count under the conflict filter while paused.
		expect(state.queuedLogCount()).toBe(1);
		state.apply(
			makeUntrackedEvent(nextId++, "b/y.ts", "agent-ok"),
			BASE_LOCAL_MS,
		);
		expect(state.queuedLogCount()).toBe(2);
		state.setLogPaused(false);
		expect(state.isLogHeld()).toBe(false);
		expect(state.queuedLogCount()).toBe(0);

		state.setLogFilter("all");
		state.setLogHovered(true);
		state.apply(
			makeWriteEvent(nextId++, {
				path: "b/y.ts",
				nodeId: "5",
				actorId: "agent-hover",
				outcome: "ok",
				source: "hub",
			}),
			BASE_LOCAL_MS,
		);
		expect(state.queuedLogCount()).toBe(1);
		state.setLogHovered(false);
		expect(state.queuedLogCount()).toBe(0);
	});

	it("tracks agents, claim counts, write outcomes, and activity follow with focus filtering", () => {
		const state = new HubTreeState();
		state.loadSnapshot(
			makeSnapshot([
				makeNode("", "1", "dir"),
				makeNode("a", "2", "dir"),
				makeNode("a/x.ts", "3", "file"),
				makeNode("b", "4", "dir"),
				makeNode("b/y.ts", "5", "file"),
			]),
			BASE_LOCAL_MS,
		);
		// Visible row indices: 0 "", 1 "a", 2 "a/x.ts", 3 "b", 4 "b/y.ts".
		state.apply(
			makeClaimEvent(11, {
				claimId: "claim-a",
				nodeId: "3",
				path: "a/x.ts",
				agentId: "agent-a",
				planId: "plan-a",
				status: "claimed",
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			makeWriteEvent(12, {
				path: "a/x.ts",
				nodeId: "3",
				actorId: "agent-a",
				outcome: "ok",
				source: "hub",
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			makeWriteEvent(13, {
				path: "b/y.ts",
				nodeId: "5",
				actorId: "agent-b",
				outcome: "warned",
				source: "hook",
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			makeWriteEvent(14, {
				path: "b/y.ts",
				nodeId: "5",
				actorId: "agent-b",
				outcome: "blocked",
				source: "hub",
			}),
			BASE_LOCAL_MS,
		);

		const agents = state.agentList();
		expect(agents.map((agent) => agent.agentId)).toContain("agent-a");
		expect(agents.map((agent) => agent.agentId)).toContain("agent-b");
		const a = agents.find((agent) => agent.agentId === "agent-a");
		const b = agents.find((agent) => agent.agentId === "agent-b");
		expect(a?.claimCount).toBe(1);
		expect(a?.writes).toEqual({ ok: 1, warned: 0, blocked: 0 });
		expect(b?.claimCount).toBe(0);
		expect(b?.writes).toEqual({ ok: 0, warned: 1, blocked: 1 });
		expect(a?.colorIndex).not.toBe(b?.colorIndex);
		expect(state.agentColor("agent-a")).toBe(a?.colorIndex);
		expect(state.heldClaimCount("agent-a")).toBe(1);

		const center = state.activityCenter(4_000, null, BASE_LOCAL_MS + 1_000);
		expect(center).toBe(2);
		expect(state.activityCenter(4_000, "agent-a", BASE_LOCAL_MS + 1_000)).toBe(2);
		expect(state.activityCenter(4_000, "agent-b", BASE_LOCAL_MS + 1_000)).toBe(4);
		// Single-argument form treats an epoch-ms value as localMs.
		expect(state.activityCenter(BASE_LOCAL_MS + 1_000)).toBe(2);
		expect(state.activityCenter(4_000, null, BASE_LOCAL_MS + 10_000)).toBeNull();
		expect(
			state.activityCenter(4_000, "no-such-agent", BASE_LOCAL_MS + 1_000),
		).toBeNull();
	});
});

describe("M4 HubTreeState 10,000-path scale", () => {
	it("loads, flattens, searches, and applies 200 live updates within interactive budgets", () => {
		const nodes: PathIndexNode[] = [makeNode("", "root", "dir")];
		const nodeIdByPath = new Map<string, string>([["", "root"]]);
		let nextNodeId = 1;
		for (let dir = 0; dir < 99; dir += 1) {
			const dirPath = `dir-${String(dir).padStart(3, "0")}`;
			const dirId = String(nextNodeId++);
			nodes.push(makeNode(dirPath, dirId, "dir"));
			nodeIdByPath.set(dirPath, dirId);
			for (let file = 0; file < 100; file += 1) {
				const filePath = `${dirPath}/file-${String(file).padStart(3, "0")}.ts`;
				const fileId = String(nextNodeId++);
				nodes.push(makeNode(filePath, fileId, "file"));
				nodeIdByPath.set(filePath, fileId);
			}
		}
		expect(nodes).toHaveLength(10_000);

		const state = new HubTreeState();
		const snapshot = makeSnapshot(nodes, { eventCursor: 100 });
		const localMs = BASE_LOCAL_MS;
		const round = (value: number): number => Math.round(value * 1000) / 1000;

		const loadStart = performance.now();
		state.loadSnapshot(snapshot, localMs);
		const loadSnapshotMs = performance.now() - loadStart;
		expect(state.nodeCount).toBe(10_000);

		const expandStart = performance.now();
		state.expandAll();
		const allRows = state.visibleRows();
		const expandAllVisibleRowsMs = performance.now() - expandStart;
		expect(allRows).toHaveLength(10_000);

		const collapseStart = performance.now();
		state.collapseAll();
		const collapsedRows = state.visibleRows();
		const collapseAllMs = performance.now() - collapseStart;
		expect(collapsedRows).toHaveLength(1);

		const searchStart = performance.now();
		state.expandAll();
		state.setSearchQuery("FILE-099");
		const searchRows = state.visibleRows();
		const searchMs = performance.now() - searchStart;
		const searchMatchedRows = searchRows.filter(
			(row) => row.isSearchMatch,
		).length;
		expect(searchMatchedRows).toBe(99);
		state.setSearchQuery("");

		const updatesStart = performance.now();
		let nextEventId = 101;
		const cycleTimes: number[] = [];
		for (let index = 0; index < 200; index += 1) {
			const cycleStart = performance.now();
			const dirPath = `dir-${String(index % 99).padStart(3, "0")}`;
			const filePath = `${dirPath}/file-${String(index % 100).padStart(3, "0")}.ts`;
			const nodeId = nodeIdByPath.get(filePath) ?? "1";
			const eventLocalMs = localMs + index * 10;
			let event: WorkspaceEvent;
			if (index % 3 === 0) {
				event = makeWriteEvent(nextEventId, {
					path: filePath,
					nodeId,
					actorId: `agent-${index % 6}`,
					outcome: index % 2 === 0 ? "ok" : "warned",
					source: "hub",
				});
			} else if (index % 3 === 1) {
				event = makeClaimEvent(nextEventId, {
					claimId: `scale-claim-${index}`,
					nodeId,
					path: filePath,
					agentId: `agent-${index % 6}`,
					planId: `scale-plan-${index}`,
					status: "claimed",
				});
			} else {
				event = makePathEvent(nextEventId, {
					op: "created",
					path: `extra-${index}/new-${index}.ts`,
					kind: "file",
				});
			}
			nextEventId += 1;
			state.apply(event, eventLocalMs);
			const rows = state.visibleRows();
			// Touch the visible virtualized slice (and its rollup getters) like
			// the browser grid does each animation frame.
			const sample = Math.min(rows.length, 16);
			for (let offset = 0; offset < sample; offset += 1) {
				const row = rows[offset];
				if (!row) continue;
				void row.claims.length;
				void row.subtreeClaimCount;
				void row.subtreeConflictCount;
				void row.subtreeUntrackedCount;
				void row.lastWriter;
			}
			cycleTimes.push(performance.now() - cycleStart);
		}
		const liveUpdatesMs = performance.now() - updatesStart;
		const avgUpdateCycleMs = liveUpdatesMs / 200;
		const sortedCycleTimes = [...cycleTimes].sort((a, b) => a - b);
		const medianUpdateCycleMs =
			sortedCycleTimes[Math.floor(sortedCycleTimes.length / 2)] ?? 0;
		const p95UpdateCycleMs =
			sortedCycleTimes[Math.floor(sortedCycleTimes.length * 0.95)] ?? 0;
		state.expandAll();
		const rowsAfterUpdates = state.visibleRows();

		expect(state.activeClaims().length).toBeGreaterThan(0);
		expect(state.nodeCount).toBeGreaterThan(10_000);
		expect(rowsAfterUpdates).toHaveLength(state.nodeCount);
		expect(state.conflictCount).toBeGreaterThan(0);

		const baseline = {
			nodes: 10_000,
			loadSnapshotMs: round(loadSnapshotMs),
			expandAllVisibleRowsMs: round(expandAllVisibleRowsMs),
			collapseAllMs: round(collapseAllMs),
			searchMs: round(searchMs),
			liveUpdatesMs: round(liveUpdatesMs),
			liveUpdatesCount: 200,
			avgUpdateCycleMs: round(avgUpdateCycleMs),
			medianUpdateCycleMs: round(medianUpdateCycleMs),
			p95UpdateCycleMs: round(p95UpdateCycleMs),
			visibleRowsAfterExpand: allRows.length,
			searchMatchedRows,
			finalNodeCount: state.nodeCount,
			finalActiveClaims: state.activeClaims().length,
		};
		console.log(`HUB_TREE_10K_BASELINE ${JSON.stringify(baseline)}`);

		expect(loadSnapshotMs).toBeLessThan(1_500);
		expect(expandAllVisibleRowsMs).toBeLessThan(2_000);
		expect(collapseAllMs).toBeLessThan(500);
		expect(searchMs).toBeLessThan(1_500);
		expect(liveUpdatesMs).toBeLessThan(8_000);
		expect(medianUpdateCycleMs).toBeLessThan(16);
		expect(avgUpdateCycleMs).toBeLessThan(32);
	});
});

describe("M4 static shell, metrics surface, and access control", () => {
	it("serves /studio/hub, hub.css, and hub.js with CSP and ETag 304 caching", async () => {
		const metrics = new MetricsRegistry();
		const htmlUrl = new URL("http://localhost/studio/hub?space=demo");
		const htmlResponse = handleOpsOrStudioRoute(
			new Request(htmlUrl),
			htmlUrl,
			metrics,
		);
		expect(htmlResponse).not.toBeNull();
		expect(htmlResponse?.status).toBe(200);
		expect(htmlResponse?.headers.get("Content-Type")).toContain("text/html");
		expect(htmlResponse?.headers.get("Content-Security-Policy")).toContain(
			"script-src 'self'",
		);
		const html = await htmlResponse?.text();
		expect(html).toContain('id="hub-viewer"');
		expect(html).toContain("/studio/hub.js");
		expect(html).toContain("/studio/hub.css");

		const cssUrl = new URL("http://localhost/studio/hub.css");
		const cssResponse = handleOpsOrStudioRoute(
			new Request(cssUrl),
			cssUrl,
			metrics,
		);
		expect(cssResponse?.status).toBe(200);
		expect(cssResponse?.headers.get("Content-Type")).toContain("text/css");
		const cssEtag = cssResponse?.headers.get("ETag");
		expect(cssEtag).toBeTruthy();
		const css = await cssResponse?.text();
		expect(css).toContain(".hub-app");
		const css304 = handleOpsOrStudioRoute(
			new Request(cssUrl, { headers: { "If-None-Match": cssEtag ?? "" } }),
			cssUrl,
			metrics,
		);
		expect(css304?.status).toBe(304);

		const jsUrl = new URL("http://localhost/studio/hub.js");
		const jsResponse = handleOpsOrStudioRoute(
			new Request(jsUrl),
			jsUrl,
			metrics,
		);
		expect(jsResponse?.status).toBe(200);
		expect(jsResponse?.headers.get("Content-Type")).toContain("text/javascript");
		const jsEtag = jsResponse?.headers.get("ETag");
		expect(jsEtag).toBeTruthy();
		const js = await jsResponse?.text();
		expect(js).toContain("/api/hub/events");
		expect(js).toContain("/api/hub/board");
		const js304 = handleOpsOrStudioRoute(
			new Request(jsUrl, { headers: { "If-None-Match": `W/${jsEtag ?? ""}` } }),
			jsUrl,
			metrics,
		);
		expect(js304?.status).toBe(304);

		expect(classifyHttpSurface("/studio/hub")).toBe("studio");
		expect(classifyHttpSurface("/studio/hub.css")).toBe("studio");
		expect(classifyHttpSurface("/studio/hub.js")).toBe("studio");
	});

	it("allows anonymous GET for the hub shell while /api/hub/board stays table-scoped", async () => {
		const control = AccessControl.fromEnvironment({
			NODE_ENV: "production",
			BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
				readerX: { id: "reader-x", role: "reader", tableIds: ["X"] },
				readerY: { id: "reader-y", role: "reader", tableIds: ["Y"] },
				admin: { id: "admin", role: "admin", tableIds: ["*"] },
			}),
		});
		for (const path of [
			"/studio/hub",
			"/studio/hub.css",
			"/studio/hub.js",
		]) {
			const decision = await authorizeExternalRequest(
				control,
				new Request(`http://localhost${path}`),
			);
			expect(decision, path).toMatchObject({ allowed: true });
		}

		const anonymousBoard = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/board?space=X"),
		);
		expect(anonymousBoard).toEqual({
			allowed: false,
			status: 401,
			code: "authentication_required",
		});

		const ownBoard = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/board?space=X", {
				headers: { Authorization: "Bearer readerX" },
			}),
		);
		expect(ownBoard).toMatchObject({ allowed: true });

		const otherBoard = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/board?space=X", {
				headers: { Authorization: "Bearer readerY" },
			}),
		);
		expect(otherBoard).toEqual({
			allowed: false,
			status: 404,
			code: "not_found",
		});

		const adminBoard = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/board?space=X", {
				headers: { Authorization: "Bearer admin" },
			}),
		);
		expect(adminBoard).toMatchObject({ allowed: true });
	});
});

describe("M4 portability", () => {
	it("keeps hub tree state and shell free of node:* imports and ships portable bundles", () => {
		const portableFiles = [
			"src/presentation/ui/hub/HubTreeState.ts",
			"src/presentation/ui/hub/hub-entry.ts",
			"src/presentation/studio/HubViewerHtml.ts",
			"src/presentation/ui/hub/hub.css",
		];
		for (const file of portableFiles) {
			const absolute = join(process.cwd(), file);
			expect(existsSync(absolute), file).toBe(true);
			if (!file.endsWith(".ts")) continue;
			const source = readFileSync(absolute, "utf8");
			expect(source, file).not.toMatch(/from\s+["']node:/);
			expect(source, file).not.toMatch(/import\s*\(\s*["']node:/);
		}
		for (const bundle of ["dist/ui/index.js", "dist/embedded/index.js"]) {
			const absolute = join(process.cwd(), bundle);
			expect(existsSync(absolute), bundle).toBe(true);
			const source = readFileSync(absolute, "utf8");
			const staticNodeImports = [
				...source.matchAll(
					/(?:import|export)\s+(?:[^'"]*?from\s+)?['"](node:[^'"]+)['"]/g,
				),
			].map((match) => match[1]);
			expect(staticNodeImports, bundle).toEqual([]);
		}
	});
});

describe("M4 Wave 1 regression (F-10)", () => {
	it("includes occupancy and plan rollups on GET /api/hub/tree without changing existing fields", async () => {
		const env = await makeEnv();
		const { space } = registerSpace(env, {
			"src/a.ts": "a",
			"src/deep/b.ts": "b",
		});
		env.occupancy.plan({
			space: space.identifier,
			paths: ["src/a.ts"],
			agentId: "agent-plan",
			planId: "plan-tree",
			ttlMs: 60_000,
		});
		env.occupancy.claim({
			space: space.identifier,
			paths: ["src/deep/b.ts"],
			agentId: "agent-claim",
			notice: "claiming b",
			ttlMs: 60_000,
		});
		const srcNode = env.pathIndex.getNodeByPath(space.tableId, "src");
		expect(srcNode).not.toBeNull();
		env.concurrency.claimLock({
			tableId: space.tableId,
			nodeId: srcNode?.id ?? "",
			ownerId: "batch",
			ttlMs: 60_000,
		});
		const deps = depsFor(env);

		const rootUrl = new URL(
			`http://localhost/api/hub/tree?space=${encodeURIComponent(space.identifier)}`,
		);
		const rootResponse = await readJson(
			await handleHubRoute(new Request(rootUrl), rootUrl, deps),
		);
		expect(rootResponse.status).toBe(200);
		const rootData = rootResponse.body.data as {
			space: HubSpaceRecord;
			path: string;
			depth: number;
			root: PathIndexNode;
			nodes: PathIndexNode[];
			occupancy: {
				path: string;
				claims: WorkspaceClaimRecord[];
				plans: CrdtRegisterRecord[];
				locks: RowLockRecord[];
				claimCount: number;
				planCount: number;
				lockCount: number;
				nodes: Record<
					string,
					{
						directClaimCount: number;
						subtreeClaimCount: number;
						directPlanCount: number;
						directLockCount: number;
					}
				>;
			};
		};
		expect(rootData.path).toBe("");
		expect(rootData.root.path).toBe("");
		expect(rootData.nodes.map((node) => node.path)).toEqual(
			expect.arrayContaining(["src", "src/a.ts", "src/deep/b.ts"]),
		);
		expect(rootData.occupancy).toMatchObject({
			path: "",
			claimCount: 1,
			planCount: 1,
		});
		expect(rootData.occupancy.claimCount).toBe(
			rootData.occupancy.claims.length,
		);
		expect(rootData.occupancy.plans[0]).toMatchObject({
			agentId: "agent-plan",
			planId: "plan-tree",
		});
		expect(rootData.occupancy.claims[0]).toMatchObject({
			agentId: "agent-claim",
			metadata: { path: "src/deep/b.ts" },
		});
		expect(
			rootData.occupancy.locks.some((lock) => lock.ownerId === "batch"),
		).toBe(true);
		expect(rootData.occupancy.nodes["src/deep/b.ts"]).toMatchObject({
			directClaimCount: 1,
			subtreeClaimCount: 1,
		});
		expect(rootData.occupancy.nodes["src/a.ts"]).toMatchObject({
			directPlanCount: 1,
			subtreePlanCount: 1,
			directClaimCount: 0,
		});

		const subUrl = new URL(
			`http://localhost/api/hub/tree?space=${encodeURIComponent(space.identifier)}&path=src`,
		);
		const subResponse = await readJson(
			await handleHubRoute(new Request(subUrl), subUrl, deps),
		);
		expect(subResponse.status).toBe(200);
		const subData = subResponse.body.data as {
			path: string;
			nodes: PathIndexNode[];
			occupancy: {
				path: string;
				claimCount: number;
				planCount: number;
				nodes: Record<string, { directClaimCount: number }>;
			};
		};
		expect(subData.path).toBe("src");
		expect(subData.nodes.map((node) => node.path)).toEqual([
			"src",
			"src/a.ts",
			"src/deep",
			"src/deep/b.ts",
		]);
		expect(subData.occupancy).toMatchObject({
			path: "src",
			claimCount: 1,
			planCount: 1,
		});
		expect(subData.occupancy.nodes["src/deep/b.ts"]?.directClaimCount).toBe(1);
	});
});

describe("M4 tree occupancy rollup scale (N-04)", () => {
	it("computes 10,000-node tree occupancy counts in linear time", async () => {
		const env = await makeEnv();
		const root = makeTempDir("agent-hub-n04-");
		const space = env.pathIndex.createSpace({
			identifier: "n04-scale-space",
			rootPath: root,
			mode: "advisory",
		});
		const pad = (value: number): string => String(value).padStart(3, "0");
		const created: MirrorChange[] = [];
		for (let dirIndex = 0; dirIndex < 100; dirIndex += 1) {
			const dir = `dir-${pad(dirIndex)}`;
			created.push({
				op: "created",
				path: dir,
				kind: "dir",
				size: 0,
				mtime: 1,
				contentHash: "",
			});
			for (let fileIndex = 0; fileIndex < 99; fileIndex += 1) {
				created.push({
					op: "created",
					path: `${dir}/file-${pad(fileIndex)}.ts`,
					kind: "file",
					size: 1,
					mtime: 1,
					contentHash: `h-${dirIndex}-${fileIndex}`,
				});
			}
		}
		env.pathIndex.applyMirrorChanges(space.tableId, created, {
			emitEvents: false,
		});
		const indexed = env.pathIndex.listIndexedPaths(space.tableId);
		const nodeByPath = new Map(
			indexed.map((node) => [node.path, node] as const),
		);
		const nodePaths = indexed.map((node) => node.path);
		const nowIso = "2026-12-20T00:00:00.000Z";
		const laterIso = "2026-12-20T00:00:01.000Z";
		const ttlMs = 60 * 60_000;
		const claimPaths = Array.from(
			{ length: 100 },
			(_, index) => `dir-${pad(index)}/file-000.ts`,
		);
		const planPaths = Array.from(
			{ length: 100 },
			(_, index) => `dir-${pad(index)}/file-001.ts`,
		);
		const lockPaths = Array.from(
			{ length: 100 },
			(_, index) => `dir-${pad(index)}/file-002.ts`,
		);
		env.occupancy.claim({
			space,
			paths: claimPaths,
			agentId: "scale-claim",
			ttlMs,
			nowIso,
		});
		env.occupancy.plan({
			space,
			paths: planPaths,
			agentId: "scale-plan",
			planId: "scale-plan",
			ttlMs,
			nowIso,
		});
		for (const lockPath of lockPaths) {
			const node = nodeByPath.get(lockPath);
			if (!node) throw new Error(`Missing node for ${lockPath}`);
			env.concurrency.claimLock({
				tableId: space.tableId,
				nodeId: node.id,
				ownerId: "scale-lock",
				ttlMs,
				nowIso,
			});
		}

		const startedAt = performance.now();
		const summary = env.occupancy.treeOccupancy({
			space,
			path: "",
			nodePaths,
			nowIso: laterIso,
		});
		const elapsedMs = performance.now() - startedAt;
		console.log(
			`TREE_OCCUPANCY_10K ${JSON.stringify({
				nodes: nodePaths.length,
				claims: summary.claimCount,
				plans: summary.planCount,
				locks: summary.lockCount,
				elapsedMs,
			})}`,
		);

		expect(summary.claimCount).toBe(100);
		expect(summary.planCount).toBe(100);
		expect(summary.lockCount).toBe(200);
		expect(summary.nodes[""]).toMatchObject({
			directClaimCount: 0,
			subtreeClaimCount: 100,
			directPlanCount: 0,
			subtreePlanCount: 100,
			subtreeLockCount: 200,
		});
		expect(summary.nodes["dir-000"]).toMatchObject({
			directClaimCount: 0,
			subtreeClaimCount: 1,
			directPlanCount: 0,
			subtreePlanCount: 1,
			subtreeLockCount: 2,
		});
		expect(summary.nodes["dir-000/file-000.ts"]).toMatchObject({
			directClaimCount: 1,
			subtreeClaimCount: 1,
			directPlanCount: 0,
			subtreePlanCount: 0,
			directLockCount: 1,
		});
		expect(summary.nodes["dir-000/file-001.ts"]).toMatchObject({
			directClaimCount: 0,
			subtreeClaimCount: 0,
			directPlanCount: 1,
			subtreePlanCount: 1,
		});
		expect(summary.nodes["dir-000/file-002.ts"]?.directLockCount).toBe(1);
		expect(elapsedMs).toBeLessThan(250);
	});
});
