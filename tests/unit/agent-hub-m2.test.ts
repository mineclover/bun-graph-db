import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	PathIndexService,
	type HubSpaceRecord,
} from "@/application/hub/PathIndexService.js";
import {
	HubValidationError,
	PathOutsideSpaceError,
} from "@/application/hub/PathNormalization.js";
import {
	type PathOccupancyScope,
	PathClaimConflictError,
	PathOccupancyService,
} from "@/application/hub/PathOccupancyService.js";
import {
	SpaceMirror,
	resolveCanonicalRoot,
} from "@/application/hub/SpaceMirror.js";
import {
	AccessControl,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
import type {
	AgentWorkspaceCrdtService,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type {
	RowConcurrencyService,
} from "@/application/services/RowConcurrencyService.js";
import type {
	WorkspaceEvent,
	WorkspaceEventBus,
} from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import { handleHubRoute } from "@/presentation/http/routes/HubRoutes.js";

const tempDirectories: string[] = [];
const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];

const T0 = "2026-06-01T10:00:00.000Z";
const MINUTE = 60_000;

function at(offsetMs: number): string {
	return new Date(Date.parse(T0) + offsetMs).toISOString();
}

function makeTempDir(prefix = "agent-hub-m2-"): string {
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

interface TestEnv {
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
	concurrency: RowConcurrencyService;
	workspace: AgentWorkspaceCrdtService;
	occupancy: PathOccupancyService;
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
	const mirror = new SpaceMirror(pathIndex, { debounceMs: 25 });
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
	};
}

async function makeSpace(
	files: Record<string, string>,
	options: { identifier?: string; mode?: "advisory" | "enforce" } = {},
): Promise<{
	env: TestEnv;
	root: string;
	space: HubSpaceRecord;
}> {
	const env = await makeEnv();
	const root = makeTempDir();
	for (const [rel, content] of Object.entries(files)) {
		write(root, rel, content);
	}
	const { space } = env.mirror.registerAndScanSpace({
		identifier: options.identifier ?? "hub-space",
		rootPath: root,
		mode: options.mode,
		autoWatch: false,
	});
	return { env, root, space };
}

function collectEvents(bus: WorkspaceEventBus): {
	events: WorkspaceEvent[];
	unsubscribe: () => void;
} {
	const events: WorkspaceEvent[] = [];
	const unsubscribe = bus.subscribe((event) => events.push(event));
	return { events, unsubscribe };
}

function countRows(db: ISqliteDatabase, table: string): number {
	const row = db
		.query<{ count: number | bigint }, []>(`SELECT COUNT(*) AS count FROM ${table}`)
		.get();
	return Number(row?.count ?? 0);
}

function getClaimIds(
	claims: ReadonlyArray<{ claimId: string }>,
): string[] {
	return claims.map((claim) => claim.claimId);
}

afterEach(async () => {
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

describe("M2 overlap rules (§6.1)", () => {
	it("rule 1: same-path property overlap follows wildcard and anchor rules", async () => {
		const { env, space } = await makeSpace({
			"src/a.ts": "a",
			"src/b.ts": "b",
			"src/c.ts": "c",
			"src/d.ts": "d",
			"src/e.ts": "e",
		});
		const { occupancy } = env;

		const wildcard = occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-a",
			nowIso: T0,
		});
		expect(wildcard.claims[0]).toMatchObject({
			tableId: space.tableId,
			agentId: "agent-a",
			properties: ["*"],
			status: "claimed",
		});
		expect(wildcard.claims[0]?.metadata).toMatchObject({
			scope: "node",
			path: "src/a.ts",
		});
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src/a.ts"],
				agentId: "agent-b",
				nowIso: T0,
			}),
		).toThrowError(PathClaimConflictError);
		try {
			occupancy.claim({
				space,
				paths: ["src/a.ts"],
				agentId: "agent-b",
				nowIso: T0,
			});
		} catch (error) {
			expect(error).toBeInstanceOf(PathClaimConflictError);
			const conflict = error as PathClaimConflictError;
			expect(conflict.statusCode).toBe(409);
			expect(conflict.code).toBe("WORKSPACE_CLAIM_CONFLICT");
			expect(conflict.conflicts[0]).toMatchObject({
				path: "src/a.ts",
				requestedPath: "src/a.ts",
				holderId: "agent-a",
				kind: "workspace-claim",
				overlappingProperties: ["*"],
			});
		}

		// "*" vs "anchor" conflicts.
		occupancy.claim({
			space,
			paths: ["src/b.ts"],
			agentId: "agent-a",
			properties: ["*"],
			nowIso: T0,
		});
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src/b.ts"],
				agentId: "agent-b",
				properties: ["anchor"],
				nowIso: T0,
			}),
		).toThrowError(PathClaimConflictError);

		// "anchor" vs "*" conflicts.
		occupancy.claim({
			space,
			paths: ["src/c.ts"],
			agentId: "agent-a",
			properties: ["anchor"],
			nowIso: T0,
		});
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src/c.ts"],
				agentId: "agent-b",
				properties: ["*"],
				nowIso: T0,
			}),
		).toThrowError(PathClaimConflictError);

		// Same anchor conflicts.
		occupancy.claim({
			space,
			paths: ["src/d.ts"],
			agentId: "agent-a",
			properties: ["summary"],
			nowIso: T0,
		});
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src/d.ts"],
				agentId: "agent-b",
				properties: ["summary"],
				nowIso: T0,
			}),
		).toThrowError(PathClaimConflictError);

		// Disjoint anchors coexist.
		const anchorA = occupancy.claim({
			space,
			paths: ["src/e.ts"],
			agentId: "agent-a",
			properties: ["summary"],
			nowIso: T0,
		});
		const anchorB = occupancy.claim({
			space,
			paths: ["src/e.ts"],
			agentId: "agent-b",
			properties: ["body"],
			nowIso: T0,
		});
		expect(anchorA.claims[0]?.properties).toEqual(["summary"]);
		expect(anchorB.claims[0]?.properties).toEqual(["body"]);
		expect(
			occupancy.check({
				space,
				path: "src/e.ts",
				agentId: "agent-c",
				op: "write",
				properties: ["summary"],
				nowIso: T0,
			}).decision,
		).toBe("warn");
		expect(
			occupancy.check({
				space,
				path: "src/e.ts",
				agentId: "agent-c",
				op: "write",
				properties: ["other"],
				nowIso: T0,
			}).decision,
		).toBe("allow");
	});

	it("rule 2: subtree conflicts with descendants, new paths, but not sibling prefixes", async () => {
		const { env, space } = await makeSpace({
			"src/auth/login.ts": "login",
			"src/auth/register.ts": "register",
			"src2/a.ts": "sibling",
			"src2/b.ts": "sibling-b",
			"lib/auth/user.ts": "user",
		});
		const { occupancy, pathIndex } = env;

		const dirClaim = occupancy.claim({
			space,
			paths: ["src"],
			agentId: "agent-a",
			nowIso: T0,
		});
		expect(dirClaim.claims[0]?.metadata).toMatchObject({
			scope: "subtree",
			path: "src",
		});

		// Existing child conflicts with the ancestor subtree.
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src/auth/login.ts"],
				agentId: "agent-b",
				nowIso: T0,
			}),
		).toThrowError(PathClaimConflictError);

		// New non-existent child is blocked too (§10.2 default).
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src/new/file.ts"],
				agentId: "agent-b",
				nowIso: T0,
			}),
		).toThrowError(PathClaimConflictError);
		expect(pathIndex.getNodeByPath(space.tableId, "src/new/file.ts")).toBeNull();
		expect(pathIndex.getNodeByPath(space.tableId, "src/new")).toBeNull();

		const warnCheck = occupancy.check({
			space,
			path: "src/new/file.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: T0,
		});
		expect(warnCheck.decision).toBe("warn");
		expect(warnCheck.report.allowed).toBe(true);
		expect(warnCheck.report.violations[0]).toMatchObject({
			path: "src",
			requestedPath: "src/new/file.ts",
			holderId: "agent-a",
			scope: "subtree",
			overlappingProperties: ["*"],
		});

		// Sibling prefix is not a descendant.
		const siblingClaim = occupancy.claim({
			space,
			paths: ["src2/a.ts"],
			agentId: "agent-b",
			nowIso: T0,
		});
		expect(siblingClaim.claims[0]?.metadata).toMatchObject({
			scope: "node",
			path: "src2/a.ts",
		});
		expect(
			occupancy.check({
				space,
				path: "src2/other.ts",
				agentId: "agent-c",
				op: "write",
				nowIso: T0,
			}).decision,
		).toBe("allow");
		expect(
			occupancy.check({
				space,
				path: "src2/a.ts",
				agentId: "agent-b",
				op: "write",
				nowIso: T0,
			}).decision,
		).toBe("allow");

		// Vice versa: a claimed file blocks a new ancestor subtree claim.
		occupancy.claim({
			space,
			paths: ["lib/auth/user.ts"],
			agentId: "agent-c",
			nowIso: T0,
		});
		expect(() =>
			occupancy.claim({
				space,
				paths: ["lib"],
				agentId: "agent-d",
				nowIso: T0,
			}),
		).toThrowError(PathClaimConflictError);

		// Explicit subtree on a non-existent (pending) path is preserved.
		const pendingDir = occupancy.claim({
			space,
			paths: ["future"],
			agentId: "agent-d",
			scope: "subtree",
			nowIso: T0,
		});
		expect(pendingDir.claims[0]?.metadata).toMatchObject({
			scope: "subtree",
			path: "future",
		});
		expect(pathIndex.getNodeByPath(space.tableId, "future")?.kind).toBe(
			"pending",
		);
		expect(() =>
			occupancy.claim({
				space,
				paths: ["future/file.ts"],
				agentId: "agent-e",
				nowIso: T0,
			}),
		).toThrowError(PathClaimConflictError);

		// Files always stay node-scoped even when the caller asks for subtree.
		const fileClaim = occupancy.claim({
			space,
			paths: ["src2/b.ts"],
			agentId: "agent-c",
			scope: "subtree",
			nowIso: T0,
		});
		expect(fileClaim.claims[0]?.metadata).toMatchObject({
			scope: "node",
			path: "src2/b.ts",
		});

		// Validation errors.
		expect(() =>
			occupancy.claim({
				space,
				paths: ["src2/a.ts"],
				agentId: "agent-z",
				scope: "bogus" as PathOccupancyScope,
				nowIso: T0,
			}),
		).toThrowError(HubValidationError);
		expect(() =>
			occupancy.claim({ space, paths: [], agentId: "agent-z", nowIso: T0 }),
		).toThrowError(HubValidationError);
		expect(() =>
			occupancy.claim({ space, paths: ["a.ts"], agentId: "  ", nowIso: T0 }),
		).toThrowError(HubValidationError);
		expect(() =>
			occupancy.claim({
				space,
				paths: ["../escape.ts"],
				agentId: "agent-z",
				nowIso: T0,
			}),
		).toThrowError(PathOutsideSpaceError);
	});

	it("rule 3: row locks act as subtree + wildcard", async () => {
		const { env, space } = await makeSpace({
			"src/auth/login.ts": "login",
		});
		const { occupancy, concurrency, pathIndex } = env;
		const dirNode = pathIndex.getNodeByPath(space.tableId, "src");
		expect(dirNode).not.toBeNull();

		concurrency.claimLock({
			nodeId: dirNode?.id ?? "",
			tableId: space.identifier,
			ownerId: "lock-owner",
			ttlMs: 10 * MINUTE,
			note: "batch lock",
			nowIso: T0,
		});

		expect(() =>
			occupancy.claim({
				space,
				paths: ["src/auth/login.ts"],
				agentId: "agent-b",
				nowIso: at(MINUTE),
			}),
		).toThrowError(PathClaimConflictError);
		try {
			occupancy.claim({
				space,
				paths: ["src/auth/login.ts"],
				agentId: "agent-b",
				nowIso: at(MINUTE),
			});
		} catch (error) {
			const conflict = error as PathClaimConflictError;
			expect(conflict.conflicts[0]).toMatchObject({
				path: "src",
				requestedPath: "src/auth/login.ts",
				holderId: "lock-owner",
				holderClaimId: null,
				holderPlanId: null,
				kind: "row-lock",
				scope: "subtree",
				overlappingProperties: ["*"],
				notice: "batch lock",
			});
			expect(conflict.conflicts[0]?.expiresAt).toBe(at(10 * MINUTE));
		}

		const advisory = occupancy.check({
			space,
			path: "src/auth/login.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: at(2 * MINUTE),
		});
		expect(advisory.decision).toBe("warn");
		expect(advisory.report.allowed).toBe(true);
		expect(advisory.report.violations[0]).toMatchObject({
			kind: "row-lock",
			holderId: "lock-owner",
			path: "src",
			scope: "subtree",
			overlappingProperties: ["*"],
		});

		const enforced = occupancy.check({
			space,
			path: "src/auth/login.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: at(2 * MINUTE),
		});
		expect(enforced.decision).toBe("warn");
		const denied = occupancy.check({
			space,
			path: "src/auth/login.ts",
			agentId: "agent-b",
			op: "write",
			mode: "enforce",
			nowIso: at(2 * MINUTE),
		});
		expect(denied.decision).toBe("deny");
		expect(denied.report.allowed).toBe(false);
		expect(denied.report.mode).toBe("enforce");
	});

	it("allows the same agent to claim and check inside its own subtree", async () => {
		const { env, space } = await makeSpace({
			"src/a.ts": "a",
		});
		const { occupancy } = env;

		occupancy.claim({
			space,
			paths: ["src"],
			agentId: "agent-a",
			nowIso: T0,
		});
		const child = occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-a",
			nowIso: at(MINUTE),
		});
		expect(child.claims[0]?.metadata).toMatchObject({
			scope: "node",
			path: "src/a.ts",
		});
		// Re-claiming the same path as the same agent is allowed.
		const reclaimed = occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-a",
			nowIso: at(90_000),
		});
		expect(reclaimed.claims[0]?.agentId).toBe("agent-a");

		for (const mode of ["advisory", "enforce"] as const) {
			const existing = occupancy.check({
				space,
				path: "src/a.ts",
				agentId: "agent-a",
				op: "write",
				mode,
				nowIso: at(2 * MINUTE),
			});
			expect(existing.decision).toBe("allow");
			expect(existing.report.violations).toEqual([]);
			expect(existing.report.allowed).toBe(true);
			const future = occupancy.check({
				space,
				path: "src/new.ts",
				agentId: "agent-a",
				op: "write",
				mode,
				nowIso: at(2 * MINUTE),
			});
			expect(future.decision).toBe("allow");
			expect(future.report.violations).toEqual([]);
		}
	});
});

describe("M2 claim atomicity and conflict behavior", () => {
	it("rejects a conflicting multi-path claim atomically with zero events", async () => {
		const { env, space } = await makeSpace({
			"a.ts": "a",
			"b.ts": "b",
		});
		const { occupancy, workspace, bus, db } = env;
		occupancy.claim({
			space,
			paths: ["b.ts"],
			agentId: "agent-b",
			nowIso: T0,
		});
		const nodeCountBefore = countRows(db, "nodes");
		const { events, unsubscribe } = collectEvents(bus);

		expect(() =>
			occupancy.claim({
				space,
				paths: ["a.ts", "b.ts"],
				agentId: "agent-a",
				nowIso: at(MINUTE),
			}),
		).toThrowError(PathClaimConflictError);
		expect(events).toEqual([]);
		expect(countRows(db, "nodes")).toBe(nodeCountBefore);
		expect(
			workspace
				.listClaims({ tableId: space.tableId, nowIso: at(MINUTE) })
				.filter((claim) => claim.agentId === "agent-a"),
		).toEqual([]);
		expect(
			occupancy.check({
				space,
				path: "a.ts",
				agentId: "agent-a",
				op: "write",
				nowIso: at(MINUTE),
			}).decision,
		).toBe("allow");
		unsubscribe();
	});

	it("always rejects conflicting claims with 409 regardless of advisory or enforce mode", async () => {
		for (const mode of ["advisory", "enforce"] as const) {
			const { env, space } = await makeSpace(
				{ "a.ts": "a" },
				{ identifier: `space-${mode}`, mode },
			);
			const { occupancy } = env;
			occupancy.claim({
				space,
				paths: ["a.ts"],
				agentId: "agent-a",
				nowIso: T0,
			});
			expect(() =>
				occupancy.claim({
					space,
					paths: ["a.ts"],
					agentId: "agent-b",
					nowIso: T0,
				}),
			).toThrowError(PathClaimConflictError);
			try {
				occupancy.claim({
					space,
					paths: ["a.ts"],
					agentId: "agent-b",
					nowIso: T0,
				});
			} catch (error) {
				expect(error).toMatchObject({
					name: "PathClaimConflictError",
					code: "WORKSPACE_CLAIM_CONFLICT",
					statusCode: 409,
				});
			}
		}
	});

	it("reports foreign overlapping plans without blocking claims", async () => {
		const { env, space } = await makeSpace({ "planned.ts": "planned" });
		const { occupancy } = env;
		const planned = occupancy.plan({
			space,
			paths: ["planned.ts"],
			agentId: "agent-planner",
			planId: "plan-planner",
			notice: "planning to edit",
			nowIso: T0,
		});
		expect(planned.plans[0]?.planId).toBe("plan-planner");

		const claimed = occupancy.claim({
			space,
			paths: ["planned.ts"],
			agentId: "agent-worker",
			planId: "plan-worker",
			nowIso: at(MINUTE),
		});
		expect(claimed.claims[0]?.planId).toBe("plan-worker");
		expect(claimed.overlappingPlans).toHaveLength(1);
		expect(claimed.overlappingPlans[0]).toMatchObject({
			agentId: "agent-planner",
			planId: "plan-planner",
			notice: "planning to edit",
		});
	});

	it("mode table: allow, warn, deny, and server enforce floor", async () => {
		const { env, space } = await makeSpace({
			"own.ts": "own",
			"free.ts": "free",
			"busy.ts": "busy",
		});
		const { occupancy, db, workspace, concurrency, bus } = env;

		occupancy.claim({
			space,
			paths: ["own.ts", "busy.ts"],
			agentId: "agent-a",
			nowIso: T0,
		});

		// Own claim is allowed in both modes.
		for (const mode of ["advisory", "enforce"] as const) {
			const own = occupancy.check({
				space,
				path: "own.ts",
				agentId: "agent-a",
				op: "write",
				mode,
				nowIso: T0,
			});
			expect(own.decision).toBe("allow");
			expect(own.report.allowed).toBe(true);
			expect(own.report.violations).toEqual([]);

			const free = occupancy.check({
				space,
				path: "free.ts",
				agentId: "agent-a",
				op: "write",
				mode,
				nowIso: T0,
			});
			expect(free.decision).toBe("allow");
			expect(free.report.allowed).toBe(true);
			expect(free.report.violations).toEqual([]);
		}

		// Foreign overlap: advisory warns, enforce denies.
		const warned = occupancy.check({
			space,
			path: "busy.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: T0,
		});
		expect(warned.decision).toBe("warn");
		expect(warned.report.allowed).toBe(true);
		expect(warned.report.mode).toBe("advisory");
		expect(warned.report.dryRun).toBe(true);
		expect(warned.report.properties).toEqual(["*"]);
		expect(warned.report.violations.length).toBeGreaterThan(0);
		expect(warned.report.violations[0]).toMatchObject({
			holderId: "agent-a",
			path: "busy.ts",
		});

		const denied = occupancy.check({
			space,
			path: "busy.ts",
			agentId: "agent-b",
			op: "write",
			mode: "enforce",
			nowIso: T0,
		});
		expect(denied.decision).toBe("deny");
		expect(denied.report.allowed).toBe(false);
		expect(denied.report.mode).toBe("enforce");

		// Server mode floor is enforce; request "advisory" cannot relax it.
		const floorRoot = makeTempDir();
		write(floorRoot, "f.ts", "floor");
		const floorPathIndex = new PathIndexService(db, {
			occupancyMode: "enforce",
			events: bus,
		});
		const floorSpace = floorPathIndex.createSpace({
			identifier: "floor-space",
			rootPath: resolveCanonicalRoot(floorRoot),
			mode: "advisory",
		});
		expect(floorPathIndex.getEffectiveMode(floorSpace)).toBe("enforce");
		const floorOccupancy = new PathOccupancyService(
			db,
			workspace,
			concurrency,
			floorPathIndex,
			{ events: bus },
		);
		floorOccupancy.claim({
			space: floorSpace,
			paths: ["f.ts"],
			agentId: "agent-a",
			nowIso: T0,
		});
		for (const mode of [undefined, "advisory"] as const) {
			const floorCheck = floorOccupancy.check({
				space: floorSpace,
				path: "f.ts",
				agentId: "agent-b",
				op: "write",
				mode,
				nowIso: T0,
			});
			expect(floorCheck.decision).toBe("deny");
			expect(floorCheck.report.mode).toBe("enforce");
			expect(floorCheck.report.allowed).toBe(false);
		}

		// Invalid op/mode inputs are validation errors.
		expect(() =>
			occupancy.check({
				space,
				path: "free.ts",
				agentId: "agent-b",
				op: "bogus" as "write",
				nowIso: T0,
			}),
		).toThrowError(HubValidationError);
		expect(() =>
			occupancy.check({
				space,
				path: "free.ts",
				agentId: "agent-b",
				op: "write",
				mode: "bogus" as "advisory",
				nowIso: T0,
			}),
		).toThrowError(HubValidationError);
		const deleteCheck = occupancy.check({
			space,
			path: "free.ts",
			agentId: "agent-b",
			op: "delete",
			nowIso: T0,
		});
		expect(deleteCheck.decision).toBe("allow");
	});
});

describe("M2 lifecycle, expiry, pending nodes, and read-only check", () => {
	it("runs plan, claim, heartbeat, complete, abort, and expiry lifecycle", async () => {
		const { env, space } = await makeSpace({
			"src/a.ts": "a",
			"src/b.ts": "b",
		});
		const { occupancy, workspace } = env;

		const claimed = occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-a",
			nowIso: T0,
		});
		const claimA = claimed.claims[0];
		expect(claimA?.expiresAt).toBe(at(10 * MINUTE));
		expect(claimA?.status).toBe("claimed");
		expect(claimA?.metadata).toMatchObject({
			scope: "node",
			path: "src/a.ts",
		});

		const planned = occupancy.plan({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-b",
			notice: "reviewing",
			nowIso: T0,
		});
		expect(planned.plans).toHaveLength(1);
		expect(planned.plans[0]).toMatchObject({
			agentId: "agent-b",
			phase: "planned",
			notice: "reviewing",
			expiresAt: at(15 * MINUTE),
			value: { scope: "node", path: "src/a.ts" },
		});
		expect(planned.plans[0]?.planId).toMatch(/^hub-plan-/);
		expect(planned.overlappingClaims).toHaveLength(1);
		expect(planned.overlappingClaims[0]).toMatchObject({
			holderId: "agent-a",
			holderClaimId: claimA?.claimId,
			path: "src/a.ts",
			requestedPath: "src/a.ts",
		});

		const heartbeated = occupancy.heartbeat({
			agentId: "agent-a",
			claimIds: getClaimIds(claimed.claims),
			ttlMs: 10 * MINUTE,
			nowIso: at(5 * MINUTE),
		});
		expect(heartbeated.claims[0]?.expiresAt).toBe(at(15 * MINUTE));

		// Original 10m TTL lapsed, but the heartbeat extended it to 15m.
		const stillHeld = occupancy.check({
			space,
			path: "src/a.ts",
			agentId: "agent-c",
			op: "write",
			nowIso: at(11 * MINUTE),
		});
		expect(stillHeld.decision).toBe("warn");
		expect(stillHeld.report.violations[0]?.holderId).toBe("agent-a");

		// At exact expiry the lease no longer blocks checks or claims.
		const expiredCheck = occupancy.check({
			space,
			path: "src/a.ts",
			agentId: "agent-c",
			op: "write",
			nowIso: at(15 * MINUTE),
		});
		expect(expiredCheck.decision).toBe("allow");
		expect(expiredCheck.report.violations).toEqual([]);

		const claimedC = occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-c",
			nowIso: at(16 * MINUTE),
		});
		expect(claimedC.claims[0]?.agentId).toBe("agent-c");

		const completed = occupancy.complete({
			agentId: "agent-c",
			claimIds: getClaimIds(claimedC.claims),
			handoffSummary: "moved auth",
			changedPaths: ["src/a.ts"],
			nowIso: at(17 * MINUTE),
		});
		expect(completed.claims[0]).toMatchObject({
			status: "completed",
			handoffSummary: "moved auth",
		});
		expect(completed.claims[0]?.metadata).toMatchObject({
			scope: "node",
			path: "src/a.ts",
			changedPaths: ["src/a.ts"],
		});

		const context = occupancy.context({
			space,
			path: "src/a.ts",
			nowIso: at(18 * MINUTE),
		});
		expect(context.space.identifier).toBe(space.identifier);
		expect(context.path).toBe("src/a.ts");
		expect(context.generatedAt).toBe(at(18 * MINUTE));
		expect(context.activeClaims).toEqual([]);
		expect(context.plannedIntents).toEqual([]);
		expect(
			context.recentHandoffs.some(
				(handoff) =>
					handoff.claimId === claimedC.claims[0]?.claimId &&
					handoff.handoffSummary === "moved auth" &&
					handoff.status === "completed",
			),
		).toBe(true);

		// Abort with explicit claimIds.
		const claimedD = occupancy.claim({
			space,
			paths: ["src/b.ts"],
			agentId: "agent-d",
			nowIso: at(18 * MINUTE),
		});
		const aborted = occupancy.abort({
			agentId: "agent-d",
			claimIds: getClaimIds(claimedD.claims),
			reason: "stopping",
			nowIso: at(19 * MINUTE),
		});
		expect(aborted.claims[0]).toMatchObject({
			status: "aborted",
			notice: "stopping",
		});
		const contextB = occupancy.context({
			space,
			path: "src/b.ts",
			nowIso: at(20 * MINUTE),
		});
		expect(
			contextB.recentHandoffs.some(
				(handoff) =>
					handoff.claimId === claimedD.claims[0]?.claimId &&
					handoff.status === "aborted",
			),
		).toBe(true);

		// Abort all live claims for an agent, optionally filtered by space.
		expect(() =>
			occupancy.abort({ agentId: "agent-d", nowIso: at(20 * MINUTE) }),
		).toThrowError(HubValidationError);
		const claimedE = occupancy.claim({
			space,
			paths: ["src/a.ts", "src/b.ts"],
			agentId: "agent-e",
			nowIso: at(20 * MINUTE),
		});
		expect(claimedE.claims).toHaveLength(2);
		const abortedAll = occupancy.abort({
			agentId: "agent-e",
			all: true,
			space,
			nowIso: at(21 * MINUTE),
		});
		expect(abortedAll.claims).toHaveLength(2);
		expect(abortedAll.claims.every((claim) => claim.status === "aborted")).toBe(
			true,
		);
		expect(
			workspace
				.listClaims({
					tableId: space.tableId,
					nowIso: at(22 * MINUTE),
				})
				.filter((claim) => claim.agentId === "agent-e"),
		).toEqual([]);

		const claimedF = occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-f",
			nowIso: at(22 * MINUTE),
		});
		expect(claimedF.claims[0]?.agentId).toBe("agent-f");
	});

	it("creates pending nodes with parent edges, preserves them on re-scan, and keeps check read-only", async () => {
		const { env, space } = await makeSpace({ "README.md": "readme" });
		const { occupancy, pathIndex, mirror, bus, db } = env;

		// Direct ensurePendingNode helper is idempotent and leaves existing nodes alone.
		const readmeBefore = pathIndex.getNodeByPath(space.tableId, "README.md");
		const readmePending = pathIndex.ensurePendingNode(
			space.tableId,
			"README.md",
		);
		expect(readmePending.id).toBe(readmeBefore?.id);
		expect(readmePending.kind).toBe("file");
		const pendingNode = pathIndex.ensurePendingNode(
			space.tableId,
			"deep/nested/future",
		);
		expect(pendingNode.kind).toBe("pending");
		expect(
			pathIndex.ensurePendingNode(space.tableId, "deep/nested/future").id,
		).toBe(pendingNode.id);

		const claimed = occupancy.claim({
			space,
			paths: ["deep/nested/future"],
			agentId: "agent-a",
			scope: "subtree",
			nowIso: T0,
		});
		expect(claimed.claims[0]?.nodeId).toBe(pendingNode.id);
		expect(claimed.claims[0]?.metadata).toMatchObject({
			scope: "subtree",
			path: "deep/nested/future",
		});
		for (const path of ["deep", "deep/nested", "deep/nested/future"]) {
			expect(pathIndex.getNodeByPath(space.tableId, path)?.kind).toBe(
				"pending",
			);
		}
		expect(
			pathIndex
				.getAncestors(space.tableId, "deep/nested/future")
				.map((node) => node.path),
		).toEqual(["", "deep", "deep/nested"]);
		const edges = db
			.query<{ parent: string; child: string }, [string]>(
				`SELECT p.content AS parent, c.content AS child
				 FROM node_relations nr
				 JOIN nodes p ON p.id = nr.source_node_id
				 JOIN nodes c ON c.id = nr.target_node_id
				 JOIN relation_types rt ON rt.id = nr.relation_type_id
				 WHERE nr.table_id = ? AND rt.identifier = 'parentOf'
				 ORDER BY c.content`,
			)
			.all(space.tableId);
		expect(edges).toEqual(
			expect.arrayContaining([
				{ parent: "", child: "README.md" },
				{ parent: "", child: "deep" },
				{ parent: "deep", child: "deep/nested" },
				{ parent: "deep/nested", child: "deep/nested/future" },
			]),
		);

		// Re-scan preserves pending nodes (and the pending path's claim).
		const scan = mirror.initialScan(space.identifier);
		expect(scan.status).toBe("completed");
		for (const path of ["deep", "deep/nested", "deep/nested/future"]) {
			expect(pathIndex.getNodeByPath(space.tableId, path)?.kind).toBe(
				"pending",
			);
		}
		expect(
			pathIndex
				.getAncestors(space.tableId, "deep/nested/future")
				.map((node) => node.path),
		).toEqual(["", "deep", "deep/nested"]);
		const afterScanContext = occupancy.context({
			space,
			path: "deep/nested/future",
			nowIso: at(MINUTE),
		});
		expect(afterScanContext.activeClaims).toHaveLength(1);

		// check on a non-existent path is strictly read-only.
		const beforeNode = pathIndex.getNodeByPath(space.tableId, "deep/nested/future");
		expect(beforeNode).not.toBeNull();
		const tables = [
			"nodes",
			"node_relations",
			"agent_workspace_claims",
			"agent_crdt_intents",
			"node_locks",
			"node_revisions",
			"node_change_log",
		] as const;
		const before = Object.fromEntries(
			tables.map((table) => [table, countRows(db, table)]),
		);
		const { events, unsubscribe } = collectEvents(bus);
		const result = occupancy.check({
			space,
			path: "deep/nested/future/new-file.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: at(2 * MINUTE),
		});
		expect(result.decision).toBe("warn");
		expect(result.report.allowed).toBe(true);
		expect(result.report.violations[0]).toMatchObject({
			path: "deep/nested/future",
			requestedPath: "deep/nested/future/new-file.ts",
			holderId: "agent-a",
			scope: "subtree",
			overlappingProperties: ["*"],
		});
		expect(
			pathIndex.getNodeByPath(space.tableId, "deep/nested/future/new-file.ts"),
		).toBeNull();
		const after = Object.fromEntries(
			tables.map((table) => [table, countRows(db, table)]),
		);
		expect(after).toEqual(before);
		expect(events).toEqual([]);
		unsubscribe();
	});
});

describe("M2 HTTP hub routes", () => {
	type RouteDeps = {
		pathIndex: PathIndexService;
		mirror: SpaceMirror;
		events: WorkspaceEventBus;
		occupancy?: PathOccupancyService;
	};

	async function call(
		deps: RouteDeps,
		method: string,
		path: string,
		body?: unknown,
	): Promise<Response | null> {
		const url = new URL(`http://localhost${path}`);
		const request = new Request(url, {
			method,
			headers:
				body === undefined ? undefined : { "Content-Type": "application/json" },
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		return handleHubRoute(request, url, deps as never);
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

	it("serves all M2 routes, absPath longest-prefix lookup, symlink rejection, and errors", async () => {
		const env = await makeEnv();
		const outer = makeTempDir();
		mkdirSync(join(outer, "inner"), { recursive: true });
		write(outer, "outer.ts", "outer");
		write(outer, "inner/x.ts", "inner");
		const outside = makeTempDir("agent-hub-m2-outside-");
		const outsideFile = write(outside, "secret.txt", "secret");
		const escapeLink = join(outer, "escape.txt");
		symlinkSync(outsideFile, escapeLink);

		env.mirror.registerAndScanSpace({
			identifier: "outer",
			rootPath: outer,
			autoWatch: false,
		});
		env.mirror.registerAndScanSpace({
			identifier: "inner",
			rootPath: join(outer, "inner"),
			autoWatch: false,
		});
		const deps: RouteDeps = {
			pathIndex: env.pathIndex,
			mirror: env.mirror,
			events: env.bus,
			occupancy: env.occupancy,
		};

		// POST /api/hub/plan
		const planned = await readJson(
			await call(deps, "POST", "/api/hub/plan", {
				space: "outer",
				paths: ["outer.ts"],
				agentId: "agent-a",
				notice: "planning",
			}),
		);
		expect(planned.status).toBe(200);
		expect(planned.body.success).toBe(true);
		const planData = planned.body.data as {
			space: HubSpaceRecord;
			plans: Array<{ planId: string; phase: string; agentId: string }>;
			overlappingClaims: unknown[];
		};
		expect(planData.space.identifier).toBe("outer");
		expect(planData.plans[0]).toMatchObject({
			phase: "planned",
			agentId: "agent-a",
		});
		expect(planData.overlappingClaims).toEqual([]);

		// POST /api/hub/claim
		const claimed = await readJson(
			await call(deps, "POST", "/api/hub/claim", {
				space: "outer",
				paths: ["outer.ts"],
				agentId: "agent-a",
				notice: "taking",
			}),
		);
		expect(claimed.status).toBe(200);
		const claimData = claimed.body.data as {
			space: HubSpaceRecord;
			claims: Array<{
				claimId: string;
				status: string;
				expiresAt: string;
				metadata: Record<string, unknown>;
			}>;
			overlappingPlans: unknown[];
		};
		const claimId = claimData.claims[0]?.claimId ?? "";
		expect(claimId).toBeTruthy();
		expect(claimData.claims[0]).toMatchObject({
			status: "claimed",
			metadata: { scope: "node", path: "outer.ts" },
		});
		expect(Array.isArray(claimData.overlappingPlans)).toBe(true);

		// 409 conflict payload.
		const conflict = await readJson(
			await call(deps, "POST", "/api/hub/claim", {
				space: "outer",
				paths: ["outer.ts"],
				agentId: "agent-b",
			}),
		);
		expect(conflict.status).toBe(409);
		expect(conflict.body.success).toBe(false);
		expect(conflict.body.code).toBe("WORKSPACE_CLAIM_CONFLICT");
		const conflictDetails = conflict.body.details as {
			conflicts: Array<Record<string, unknown>>;
		};
		expect(conflictDetails.conflicts[0]).toMatchObject({
			path: "outer.ts",
			requestedPath: "outer.ts",
			holderId: "agent-a",
			holderClaimId: claimId,
			kind: "workspace-claim",
			overlappingProperties: ["*"],
		});
		expect(
			(conflict.body.conflicts as Array<Record<string, unknown>>)[0],
		).toMatchObject({ holderId: "agent-a" });

		// POST /api/hub/heartbeat
		const heartbeated = await readJson(
			await call(deps, "POST", "/api/hub/heartbeat", {
				agentId: "agent-a",
				claimIds: [claimId],
				ttlMs: 20 * MINUTE,
			}),
		);
		expect(heartbeated.status).toBe(200);
		const heartbeatData = heartbeated.body.data as {
			claims: Array<{ expiresAt: string }>;
		};
		expect(
			Date.parse(heartbeatData.claims[0]?.expiresAt ?? "") >
				Date.parse(claimData.claims[0]?.expiresAt ?? ""),
		).toBe(true);

		// POST /api/hub/complete
		const completed = await readJson(
			await call(deps, "POST", "/api/hub/complete", {
				agentId: "agent-a",
				claimIds: [claimId],
				handoffSummary: "finished outer",
				changedPaths: ["outer.ts"],
			}),
		);
		expect(completed.status).toBe(200);
		const completedData = completed.body.data as {
			claims: Array<{
				status: string;
				handoffSummary: string;
				metadata: Record<string, unknown>;
			}>;
		};
		expect(completedData.claims[0]).toMatchObject({
			status: "completed",
			handoffSummary: "finished outer",
			metadata: { changedPaths: ["outer.ts"] },
		});

		// POST /api/hub/abort with claimIds.
		const claimedC = await readJson(
			await call(deps, "POST", "/api/hub/claim", {
				space: "outer",
				paths: ["outer.ts"],
				agentId: "agent-c",
			}),
		);
		const claimCId = (
			claimedC.body.data as { claims: Array<{ claimId: string }> }
		).claims[0]?.claimId;
		const aborted = await readJson(
			await call(deps, "POST", "/api/hub/abort", {
				agentId: "agent-c",
				claimIds: [claimCId],
				reason: "cancelled",
			}),
		);
		expect(aborted.status).toBe(200);
		expect(
			(aborted.body.data as { claims: Array<{ status: string }> }).claims[0]
				?.status,
		).toBe("aborted");

		// POST /api/hub/abort with all: true.
		const claimedD = await readJson(
			await call(deps, "POST", "/api/hub/claim", {
				space: "outer",
				paths: ["outer.ts", "inner/x.ts"],
				agentId: "agent-d",
			}),
		);
		expect(claimedD.status).toBe(200);
		const abortedAll = await readJson(
			await call(deps, "POST", "/api/hub/abort", {
				agentId: "agent-d",
				all: true,
			}),
		);
		expect(abortedAll.status).toBe(200);
		expect(
			(abortedAll.body.data as { claims: Array<{ status: string }> }).claims,
		).toHaveLength(2);
		expect(
			(
				abortedAll.body.data as { claims: Array<{ status: string }> }
			).claims.every((claim) => claim.status === "aborted"),
		).toBe(true);

		// POST /api/hub/check with space + path.
		const allowed = await readJson(
			await call(deps, "POST", "/api/hub/check", {
				space: "outer",
				path: "inner/x.ts",
				agentId: "agent-e",
				op: "write",
			}),
		);
		expect(allowed.status).toBe(200);
		const allowedData = allowed.body.data as {
			space: HubSpaceRecord;
			path: string;
			op: string;
			decision: string;
			report: { allowed: boolean; dryRun: boolean; violations: unknown[] };
		};
		expect(allowedData.space.identifier).toBe("outer");
		expect(allowedData.path).toBe("inner/x.ts");
		expect(allowedData.op).toBe("write");
		expect(allowedData.decision).toBe("allow");
		expect(allowedData.report).toMatchObject({
			allowed: true,
			dryRun: true,
			violations: [],
		});

		// absPath resolves the longest registered space root.
		const byAbs = await readJson(
			await call(deps, "POST", "/api/hub/check", {
				absPath: join(outer, "inner", "x.ts"),
				agentId: "agent-e",
				op: "write",
			}),
		);
		expect(byAbs.status).toBe(200);
		const byAbsData = byAbs.body.data as {
			space: HubSpaceRecord;
			path: string;
			decision: string;
		};
		expect(byAbsData.space.identifier).toBe("inner");
		expect(byAbsData.path).toBe("x.ts");
		expect(byAbsData.decision).toBe("allow");

		// Symlink escapes are rejected on check.
		const symlinkByAbs = await readJson(
			await call(deps, "POST", "/api/hub/check", {
				absPath: join(outer, "escape.txt"),
				agentId: "agent-e",
				op: "write",
			}),
		);
		expect(symlinkByAbs.status).toBe(400);
		expect(symlinkByAbs.body.code).toBe("PATH_OUTSIDE_SPACE");
		const symlinkByPath = await readJson(
			await call(deps, "POST", "/api/hub/check", {
				space: "outer",
				path: "escape.txt",
				agentId: "agent-e",
				op: "write",
			}),
		);
		expect(symlinkByPath.status).toBe(400);
		expect(symlinkByPath.body.code).toBe("PATH_OUTSIDE_SPACE");

		// Warn / deny for a foreign claim.
		const claimedF = await readJson(
			await call(deps, "POST", "/api/hub/claim", {
				space: "outer",
				paths: ["outer.ts"],
				agentId: "agent-f",
			}),
		);
		expect(claimedF.status).toBe(200);
		const warned = await readJson(
			await call(deps, "POST", "/api/hub/check", {
				space: "outer",
				path: "outer.ts",
				agentId: "agent-e",
				op: "write",
			}),
		);
		expect(warned.status).toBe(200);
		expect((warned.body.data as { decision: string }).decision).toBe("warn");
		const denied = await readJson(
			await call(deps, "POST", "/api/hub/check", {
				space: "outer",
				path: "outer.ts",
				agentId: "agent-e",
				op: "write",
				mode: "enforce",
			}),
		);
		expect(denied.status).toBe(200);
		const deniedData = denied.body.data as {
			decision: string;
			report: { allowed: boolean; mode: string };
		};
		expect(deniedData.decision).toBe("deny");
		expect(deniedData.report).toMatchObject({
			allowed: false,
			mode: "enforce",
		});

		// GET /api/hub/context
		const context = await readJson(
			await call(
				deps,
				"GET",
				"/api/hub/context?space=outer&path=outer.ts&handoffLimit=5",
			),
		);
		expect(context.status).toBe(200);
		const contextData = context.body.data as {
			space: HubSpaceRecord;
			path: string;
			generatedAt: string;
			activeClaims: Array<{ agentId: string }>;
			plannedIntents: unknown[];
			activeLocks: unknown[];
			recentHandoffs: Array<{ handoffSummary: string | null }>;
		};
		expect(contextData.space.identifier).toBe("outer");
		expect(contextData.path).toBe("outer.ts");
		expect(Number.isNaN(Date.parse(contextData.generatedAt))).toBe(false);
		expect(
			contextData.activeClaims.some((claim) => claim.agentId === "agent-f"),
		).toBe(true);
		expect(Array.isArray(contextData.plannedIntents)).toBe(true);
		expect(Array.isArray(contextData.activeLocks)).toBe(true);
		expect(
			contextData.recentHandoffs.some(
				(handoff) => handoff.handoffSummary === "finished outer",
			),
		).toBe(true);
		const badHandoffLimit = await readJson(
			await call(
				deps,
				"GET",
				"/api/hub/context?space=outer&handoffLimit=abc",
			),
		);
		expect(badHandoffLimit.status).toBe(400);
		expect(badHandoffLimit.body.code).toBe("VALIDATION_ERROR");

		// 404s for unknown spaces and claims.
		const unknownSpace = await readJson(
			await call(deps, "POST", "/api/hub/plan", {
				space: "missing",
				paths: ["a.ts"],
				agentId: "agent-e",
			}),
		);
		expect(unknownSpace.status).toBe(404);
		expect(unknownSpace.body.code).toBe("SPACE_NOT_FOUND");
		const unknownContext = await readJson(
			await call(deps, "GET", "/api/hub/context?space=missing"),
		);
		expect(unknownContext.status).toBe(404);
		expect(unknownContext.body.code).toBe("SPACE_NOT_FOUND");
		const unknownClaim = await readJson(
			await call(deps, "POST", "/api/hub/heartbeat", {
				agentId: "agent-e",
				claimIds: ["clm-missing"],
			}),
		);
		expect(unknownClaim.status).toBe(404);
		expect(unknownClaim.body.code).toBe("WORKSPACE_CLAIM_NOT_FOUND");

		// Complete on another agent's claim is a 409.
		const claimedG = await readJson(
			await call(deps, "POST", "/api/hub/claim", {
				space: "inner",
				paths: ["x.ts"],
				agentId: "agent-g",
			}),
		);
		const claimGId = (
			claimedG.body.data as { claims: Array<{ claimId: string }> }
		).claims[0]?.claimId ?? "";
		const notOwned = await readJson(
			await call(deps, "POST", "/api/hub/complete", {
				agentId: "agent-h",
				claimIds: [claimGId],
				handoffSummary: "not mine",
			}),
		);
		expect(notOwned.status).toBe(409);
		expect(notOwned.body.code).toBe("WORKSPACE_CLAIM_NOT_OWNED");

		// M1 callers without occupancy still work for M1 routes and get 501 for M2 routes.
		const m1Deps: RouteDeps = {
			pathIndex: env.pathIndex,
			mirror: env.mirror,
			events: env.bus,
		};
		const spaces = await readJson(await call(m1Deps, "GET", "/api/hub/spaces"));
		expect(spaces.status).toBe(200);
		const noOccupancy = await readJson(
			await call(m1Deps, "POST", "/api/hub/plan", {
				space: "outer",
				paths: ["outer.ts"],
				agentId: "agent-a",
			}),
		);
		expect(noOccupancy.status).toBe(501);
		expect(noOccupancy.body.code).toBe("NOT_IMPLEMENTED");
	});

	it("checks out-of-space paths and relative escapes", async () => {
		const { env, space } = await makeSpace({ "a.ts": "a" });
		const deps: RouteDeps = {
			pathIndex: env.pathIndex,
			mirror: env.mirror,
			events: env.bus,
			occupancy: env.occupancy,
		};
		const escaped = await readJson(
			await call(deps, "POST", "/api/hub/check", {
				space: space.identifier,
				path: "../escape.ts",
				agentId: "agent-a",
				op: "write",
			}),
		);
		expect(escaped.status).toBe(400);
		expect(escaped.body.code).toBe("PATH_OUTSIDE_SPACE");
		const missing = await readJson(
			await call(deps, "POST", "/api/hub/check", {
				space: space.identifier,
				path: "a.ts",
				agentId: "agent-a",
				op: "write",
			}),
		);
		expect(missing.status).toBe(200);
		expect((missing.body.data as { decision: string }).decision).toBe("allow");
	});
});

describe("M2 access control classification", () => {
	it("treats POST /api/hub/check as read-only and keeps space scoping", async () => {
		const control = AccessControl.fromEnvironment({
			NODE_ENV: "production",
			BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
				admin: { id: "admin", role: "admin", tableIds: ["*"] },
				readerX: { id: "reader-x", role: "reader", tableIds: ["X"] },
				writerX: { id: "writer-x", role: "writer", tableIds: ["X"] },
				readerY: { id: "reader-y", role: "reader", tableIds: ["Y"] },
			}),
		});

		const checkOwn = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/check", {
				method: "POST",
				headers: {
					Authorization: "Bearer readerX",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					space: "X",
					path: "a.ts",
					agentId: "agent",
					op: "write",
				}),
			}),
		);
		expect(checkOwn).toMatchObject({ allowed: true });

		const checkWrongSpace = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/check", {
				method: "POST",
				headers: {
					Authorization: "Bearer readerX",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					space: "Y",
					path: "a.ts",
					agentId: "agent",
					op: "write",
				}),
			}),
		);
		expect(checkWrongSpace).toEqual({
			allowed: false,
			status: 404,
			code: "not_found",
		});

		const checkY = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/check", {
				method: "POST",
				headers: {
					Authorization: "Bearer readerY",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					space: "Y",
					path: "a.ts",
					agentId: "agent",
					op: "write",
				}),
			}),
		);
		expect(checkY).toMatchObject({ allowed: true });

		const planByReader = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/plan", {
				method: "POST",
				headers: {
					Authorization: "Bearer readerX",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					space: "X",
					paths: ["a.ts"],
					agentId: "agent",
				}),
			}),
		);
		expect(planByReader).toMatchObject({
			allowed: false,
			status: 403,
			code: "forbidden",
		});
	});
});

describe("M2 portability and exports", () => {
	it("keeps the hub occupancy layer free of node:* imports and exports it from hub/index", () => {
		const files = [
			"src/application/hub/PathOccupancyService.ts",
			"src/application/hub/PathIndexService.ts",
			"src/presentation/http/routes/HubRoutes.ts",
			"src/infrastructure/container/modules/RepositoryModule.ts",
			"src/application/security/AccessControl.ts",
		];
		for (const file of files) {
			expect(existsSync(join(process.cwd(), file))).toBe(true);
			const source = readFileSync(join(process.cwd(), file), "utf8");
			expect(source).not.toMatch(/from\s+["']node:/);
			expect(source).not.toMatch(/import\s*\(\s*["']node:/);
		}
		const indexSource = readFileSync(
			join(process.cwd(), "src/application/hub/index.ts"),
			"utf8",
		);
		expect(indexSource).toContain("PathOccupancyService");
		expect(indexSource).not.toContain("SpaceMirror");
	});
});

describe("M2 P1 regressions (F-03, F-04)", () => {
	it("does not truncate active claims at 500 during check, claim, abort-all, or counts (F-03)", async () => {
		const env = await makeEnv();
		const root = makeTempDir("agent-hub-f03-");
		const { space } = env.mirror.registerAndScanSpace({
			identifier: "f03-space",
			rootPath: root,
			mode: "enforce",
			autoWatch: false,
		});

		const ownedFile = env.occupancy.claim({
			space,
			paths: ["target.txt"],
			agentId: "agent-a",
			nowIso: "2026-12-20T00:00:00.000Z",
		});
		const ownedDir = env.occupancy.claim({
			space,
			paths: ["d"],
			scope: "subtree",
			agentId: "agent-a",
			nowIso: "2026-12-20T00:00:01.000Z",
		});
		expect(ownedFile.claims).toHaveLength(1);
		expect(ownedDir.claims).toHaveLength(1);

		const extraPaths = Array.from(
			{ length: 505 },
			(_, idx) => `bulk/file-${String(idx).padStart(3, "0")}.ts`,
		);
		env.occupancy.claim({
			space,
			paths: extraPaths,
			agentId: "agent-b",
			nowIso: "2026-12-20T00:00:02.000Z",
		});

		const checkResult = env.occupancy.check({
			space,
			path: "target.txt",
			agentId: "agent-c",
			op: "write",
			nowIso: "2026-12-20T00:01:00.000Z",
		});
		expect(checkResult.decision).toBe("deny");
		expect(checkResult.report.violations[0]?.holderId).toBe("agent-a");

		expect(() =>
			env.occupancy.claim({
				space,
				paths: ["d/x.txt"],
				agentId: "agent-c",
				nowIso: "2026-12-20T00:01:00.000Z",
			}),
		).toThrowError(PathClaimConflictError);

		expect(
			env.occupancy.getActiveCounts("2026-12-20T00:01:00.000Z").claims,
		).toBe(507);

		const aborted = env.occupancy.abort({
			space,
			agentId: "agent-a",
			all: true,
			nowIso: "2026-12-20T00:01:00.000Z",
		});
		expect(aborted.claims).toHaveLength(2);
	});

	it("updates active claim and plan metadata paths atomically on file and directory moves (F-04)", async () => {
		const env = await makeEnv();
		const root = makeTempDir("agent-hub-f04-");
		const space = env.pathIndex.createSpace({
			identifier: "f04-space",
			rootPath: resolveCanonicalRoot(root),
			mode: "enforce",
		});
		env.pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{ op: "created", path: "src", kind: "dir" },
				{ op: "created", path: "src/a.ts", kind: "file", size: 1, mtime: 1 },
				{ op: "created", path: "SRC", kind: "dir" },
				{ op: "created", path: "SRC/b.ts", kind: "file", size: 1, mtime: 1 },
				{ op: "created", path: "single", kind: "dir" },
				{ op: "created", path: "single/old.ts", kind: "file", size: 1, mtime: 1 },
				{ op: "created", path: "plan-dir", kind: "dir" },
				{ op: "created", path: "plan-dir/p.ts", kind: "file", size: 1, mtime: 1 },
			],
			{ emitEvents: false },
		);

		const nowIso = "2026-12-20T00:00:00.000Z";
		env.occupancy.claim({
			space,
			paths: ["src", "SRC", "single/old.ts"],
			agentId: "agent-a",
			nowIso,
		});
		env.occupancy.plan({
			space,
			paths: ["plan-dir"],
			agentId: "agent-a",
			nowIso,
		});

		env.pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{ op: "moved", fromPath: "src", path: "moved", kind: "dir" },
				{ op: "moved", fromPath: "single/old.ts", path: "single/new.ts", kind: "file" },
				{ op: "moved", fromPath: "plan-dir", path: "plan-moved", kind: "dir" },
			],
			{ emitEvents: false },
		);

		const movedDirDeny = env.occupancy.check({
			space,
			path: "moved/a.ts",
			agentId: "agent-b",
			op: "write",
			nowIso,
		});
		expect(movedDirDeny.decision).toBe("deny");
		expect(movedDirDeny.report.violations[0]?.path).toBe("moved");

		const oldDirAllow = env.occupancy.check({
			space,
			path: "src/a.ts",
			agentId: "agent-b",
			op: "write",
			nowIso,
		});
		expect(oldDirAllow.decision).toBe("allow");

		const upperStillDenied = env.occupancy.check({
			space,
			path: "SRC/b.ts",
			agentId: "agent-b",
			op: "write",
			nowIso,
		});
		expect(upperStillDenied.decision).toBe("deny");
		expect(upperStillDenied.report.violations[0]?.path).toBe("SRC");

		const movedFileDeny = env.occupancy.check({
			space,
			path: "single/new.ts",
			agentId: "agent-b",
			op: "write",
			nowIso,
		});
		expect(movedFileDeny.decision).toBe("deny");
		expect(movedFileDeny.report.violations[0]?.path).toBe("single/new.ts");

		const oldFileAllow = env.occupancy.check({
			space,
			path: "single/old.ts",
			agentId: "agent-b",
			op: "write",
			nowIso,
		});
		expect(oldFileAllow.decision).toBe("allow");

		const movedContext = env.occupancy.context({
			space,
			path: "moved/a.ts",
			nowIso,
		});
		expect(
			movedContext.activeClaims.some((claim) => claim.metadata?.path === "moved"),
		).toBe(true);

		const planContext = env.occupancy.context({
			space,
			path: "plan-moved",
			nowIso,
		});
		expect(
			planContext.plannedIntents.some((plan) => plan.value?.path === "plan-moved"),
		).toBe(true);
	});

	it("emits directory moves with child moves without double-moving or orphaning directory claims (N-02)", async () => {
		const env = await makeEnv();
		const root = makeTempDir("agent-hub-n02-");
		const space = env.pathIndex.createSpace({
			identifier: "n02-space",
			rootPath: resolveCanonicalRoot(root),
			mode: "enforce",
		});
		env.pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{ op: "created", path: "old", kind: "dir" },
				{ op: "created", path: "old/nested", kind: "dir" },
				{
					op: "created",
					path: "old/nested/a.ts",
					kind: "file",
					size: 1,
					mtime: 1,
					contentHash: "hash-a",
				},
			],
			{ emitEvents: false },
		);
		const nowIso = "2026-12-20T00:00:00.000Z";
		env.occupancy.claim({
			space,
			paths: ["old"],
			scope: "subtree",
			agentId: "agent-owner",
			nowIso,
		});
		env.occupancy.claim({
			space,
			paths: ["old/nested/a.ts"],
			agentId: "agent-owner",
			nowIso,
		});
		env.occupancy.plan({
			space,
			paths: ["old"],
			scope: "subtree",
			agentId: "agent-owner",
			planId: "plan-dir",
			nowIso,
		});
		const beforeFile = env.pathIndex.getNodeByPath(
			space.tableId,
			"old/nested/a.ts",
		);
		env.pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{ op: "moved", fromPath: "old", path: "new", kind: "dir" },
				{
					op: "moved",
					fromPath: "old/nested/a.ts",
					path: "new/nested/a.ts",
					kind: "file",
				},
			],
			{ emitEvents: false },
		);
		expect(env.pathIndex.getNodeByPath(space.tableId, "old")).toBeNull();
		expect(
			env.pathIndex.getNodeByPath(space.tableId, "old/nested/a.ts"),
		).toBeNull();
		expect(
			env.pathIndex.getNodeByPath(space.tableId, "new/nested/a.ts")?.id,
		).toBe(beforeFile?.id);

		const denied = env.occupancy.check({
			space,
			path: "new/nested/a.ts",
			agentId: "agent-check",
			op: "write",
			nowIso,
		});
		expect(denied.decision).toBe("deny");
		expect(
			denied.report.violations.some(
				(violation) =>
					violation.path === "new" &&
					violation.holderId === "agent-owner",
			),
		).toBe(true);
		expect(
			env.occupancy.check({
				space,
				path: "old/nested/a.ts",
				agentId: "agent-check",
				op: "write",
				nowIso,
			}).decision,
		).toBe("allow");
		const movedContext = env.occupancy.context({
			space,
			path: "new",
			nowIso,
		});
		expect(
			movedContext.activeClaims.some(
				(claim) => claim.metadata?.path === "new",
			),
		).toBe(true);
		expect(
			movedContext.plannedIntents.some(
				(plan) => plan.value?.path === "new",
			),
		).toBe(true);
	});

	it("cleans active destination claims and planned intents overwritten by a move (N-03)", async () => {
		const env = await makeEnv();
		const root = makeTempDir("agent-hub-n03-");
		const space = env.pathIndex.createSpace({
			identifier: "n03-space",
			rootPath: resolveCanonicalRoot(root),
			mode: "enforce",
		});
		env.pathIndex.applyMirrorChanges(
			space.tableId,
			[
				{ op: "created", path: "src", kind: "dir" },
				{
					op: "created",
					path: "src/a.ts",
					kind: "file",
					size: 4,
					mtime: 1,
					contentHash: "srch",
				},
				{ op: "created", path: "dst", kind: "dir" },
				{
					op: "created",
					path: "dst/a.ts",
					kind: "file",
					size: 4,
					mtime: 1,
					contentHash: "dsth",
				},
			],
			{ emitEvents: false },
		);
		const nowIso = "2026-12-20T00:00:00.000Z";
		env.occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-src",
			nowIso,
		});
		const overwrittenClaim = env.occupancy.claim({
			space,
			paths: ["dst/a.ts"],
			agentId: "agent-dst",
			nowIso,
		}).claims[0];
		const sourcePlan = env.occupancy.plan({
			space,
			paths: ["src/a.ts"],
			agentId: "agent-src",
			planId: "plan-src",
			nowIso,
		}).plans[0];
		const overwrittenPlan = env.occupancy.plan({
			space,
			paths: ["dst/a.ts"],
			agentId: "agent-dst",
			planId: "plan-dst",
			nowIso,
		}).plans[0];
		if (!overwrittenClaim || !sourcePlan || !overwrittenPlan) {
			throw new Error("Expected seeded claims and plans");
		}
		const overwrittenLeases = env.db
			.query<
				{ kind: string; holder_agent_id: string; facets_json: string },
				[string]
			>(
				`SELECT kind, holder_agent_id, facets_json FROM leases WHERE lease_id = ?`,
			)
			.all(overwrittenClaim.claimId);
		expect(overwrittenLeases).toEqual([
			{
				kind: "claim",
				holder_agent_id: "agent-dst",
				facets_json: '"*"',
			},
		]);
		expect(
			env.db
				.query<{ lease_id: string }, [string]>(
					`SELECT lease_id FROM leases WHERE kind = 'lock' AND path_json = ?`,
				)
				.get(JSON.stringify([overwrittenClaim.nodeId])),
		).toBeNull();

		env.pathIndex.applyMirrorChanges(
			space.tableId,
			[{ op: "moved", fromPath: "src", path: "dst", kind: "dir" }],
			{ emitEvents: false },
		);

		const checked = env.occupancy.check({
			space,
			path: "dst/a.ts",
			agentId: "agent-check",
			op: "write",
			nowIso,
		});
		expect(checked.decision).toBe("deny");
		const holders = checked.report.violations.map(
			(violation) => violation.holderId,
		);
		expect(holders).toContain("agent-src");
		expect(holders).not.toContain("agent-dst");

		const context = env.occupancy.context({
			space,
			path: "dst/a.ts",
			nowIso,
		});
		expect(
			context.activeClaims.map((claim) => claim.agentId),
		).toContain("agent-src");
		expect(
			context.activeClaims.map((claim) => claim.agentId),
		).not.toContain("agent-dst");
		expect(
			context.plannedIntents.map((plan) => plan.agentId),
		).toContain("agent-src");
		expect(
			context.plannedIntents.map((plan) => plan.agentId),
		).not.toContain("agent-dst");
		expect(
			context.plannedIntents.some(
				(plan) =>
					plan.agentId === sourcePlan.agentId &&
					plan.planId === sourcePlan.planId &&
					plan.value?.path === "dst/a.ts",
			),
		).toBe(true);

		const claimRow = env.db
			.query<{ status: string }, [string]>(
				`SELECT status FROM leases WHERE lease_id = ?`,
			)
			.get(overwrittenClaim.claimId);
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
				.get(JSON.stringify([overwrittenClaim.nodeId])),
		).toBeNull();
	});
});

describe("M2 Wave 1 regressions (F-09, F-14)", () => {
	it("publishes path, scope, and metadata on plan/claim/lock events and pending path events (F-09)", async () => {
		const { env, space } = await makeSpace({ "src/existing.ts": "x" });
		const { occupancy, pathIndex, bus, db } = env;
		const { events, unsubscribe } = collectEvents(bus);

		occupancy.plan({
			space,
			paths: ["docs/new.md"],
			agentId: "agent-plan",
			planId: "plan-f09",
			scope: "subtree",
			notice: "planning",
			nowIso: T0,
		});
		const pendingEvents = events.filter(
			(event) =>
				event.type === "path" &&
				event.op === "created" &&
				event.kind === "pending",
		);
		expect(pendingEvents.map((event) => event.path)).toEqual([
			"docs",
			"docs/new.md",
		]);
		expect(events.find((event) => event.type === "plan" && event.planId === "plan-f09")).toMatchObject({
			type: "plan",
			path: "docs/new.md",
			scope: "subtree",
			metadata: { path: "docs/new.md", scope: "subtree" },
			value: { path: "docs/new.md", scope: "subtree" },
		});

		const claimed = occupancy.claim({
			space,
			paths: ["src/claimed.md"],
			agentId: "agent-claim",
			nowIso: T0,
		});
		const claimId = claimed.claims[0]?.claimId ?? "";
		const claimNodeId = claimed.claims[0]?.nodeId ?? "";
		expect(
			events.find((event) => event.type === "claim" && event.claim.claimId === claimId),
		).toMatchObject({
			type: "claim",
			path: "src/claimed.md",
			scope: "node",
			metadata: { path: "src/claimed.md", scope: "node" },
			claim: {
				path: "src/claimed.md",
				scope: "node",
				metadata: { path: "src/claimed.md", scope: "node" },
			},
		});
		expect(
			events.find(
				(event) =>
					event.type === "lock" &&
					event.state === "held" &&
					event.nodeId === claimNodeId,
			),
		).toMatchObject({
			type: "lock",
			path: "src/claimed.md",
			scope: "subtree",
			metadata: { path: "src/claimed.md", scope: "subtree" },
		});

		// Events queued by a rolled-back transaction are dropped together.
		const eventCountBefore = events.length;
		const nodeCountBefore = countRows(db, "nodes");
		expect(() =>
			bus.atomically(() =>
				db.transaction(() => {
					occupancy.plan({
						space,
						paths: ["rollback/pending.md"],
						agentId: "agent-rollback",
						planId: "plan-rollback",
						nowIso: T0,
					});
					throw new Error("rollback");
				})(),
			),
		).toThrowError("rollback");
		expect(events).toHaveLength(eventCountBefore);
		expect(countRows(db, "nodes")).toBe(nodeCountBefore);
		expect(
			pathIndex.getNodeByPath(space.tableId, "rollback/pending.md"),
		).toBeNull();
		unsubscribe();
	});

	it("keeps a file whole-node claim scope as node while preserving row-lock subtree semantics (F-14)", async () => {
		const { env, space } = await makeSpace({ "src/file.ts": "file" });
		const { occupancy } = env;
		occupancy.claim({
			space,
			paths: ["src/file.ts"],
			agentId: "agent-a",
			nowIso: T0,
		});

		const samePath = occupancy.check({
			space,
			path: "src/file.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: at(MINUTE),
		});
		expect(samePath.report.violations).toHaveLength(1);
		expect(samePath.report.violations[0]).toMatchObject({
			kind: "workspace-claim",
			holderId: "agent-a",
			path: "src/file.ts",
			scope: "node",
			overlappingProperties: ["*"],
		});

		const descendant = occupancy.check({
			space,
			path: "src/file.ts/child.ts",
			agentId: "agent-b",
			op: "write",
			nowIso: at(MINUTE),
		});
		expect(descendant.report.violations[0]).toMatchObject({
			kind: "row-lock",
			holderId: "agent-a",
			path: "src/file.ts",
			scope: "subtree",
			overlappingProperties: ["*"],
		});

		try {
			occupancy.claim({
				space,
				paths: ["src/file.ts"],
				agentId: "agent-b",
				nowIso: at(MINUTE),
			});
			throw new Error("expected conflict");
		} catch (error) {
			expect(error).toBeInstanceOf(PathClaimConflictError);
			expect((error as PathClaimConflictError).conflicts[0]).toMatchObject({
				kind: "workspace-claim",
				path: "src/file.ts",
				scope: "node",
			});
		}
	});
});
