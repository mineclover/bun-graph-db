import { afterEach, describe, expect, it } from "vitest";
import {
	AgentWorkspaceCrdtService,
	WorkspaceClaimOccupancyInspector,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import {
	findPropertyOverlap,
	normalizePropertyScope,
	type OccupancyMode,
	OccupancyViolationError,
	parseOccupancyMode,
	resolveOccupancyMode,
} from "@/application/services/OccupancyPolicy.js";
import {
	ConcurrencyConflictError,
	RowConcurrencyService,
} from "@/application/services/RowConcurrencyService.js";
import { Database } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import { handleConcurrencyRoute } from "@/presentation/http/routes/ConcurrencyRoutes.js";
import { handleWorkspaceRoute } from "@/presentation/http/routes/WorkspaceRoutes.js";

const T0 = "2026-12-19T06:00:00.000Z";
const T1 = "2026-12-19T06:00:10.000Z";
const AFTER_LEASE = "2026-12-19T06:05:00.000Z";

const openDatabases: Database[] = [];

afterEach(() => {
	while (openDatabases.length > 0) {
		openDatabases.pop()?.close();
	}
});

function createDb(): Database {
	const db = new Database(":memory:");
	openDatabases.push(db);
	return db;
}

function createStack(occupancyMode?: OccupancyMode, db = createDb()) {
	const concurrency = new RowConcurrencyService(db, {
		occupancyMode,
		occupancyInspector: new WorkspaceClaimOccupancyInspector(db),
	});
	const workspace = new AgentWorkspaceCrdtService(db, concurrency);
	workspace.ensureSchema();
	return { db, concurrency, workspace };
}

/** `nowIso: null` uses the real clock, as HTTP routes do. */
function claimOwnerByAgentA(
	workspace: AgentWorkspaceCrdtService,
	nowIso: string | null = T0,
) {
	return workspace.claimWorkspace({
		tableId: "tasks",
		nodeId: "N",
		agentId: "agent-a",
		planId: "plan-a",
		properties: ["owner"],
		notice: "reassigning",
		nowIso: nowIso ?? undefined,
	}).claim;
}

function captureError(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("Expected function to throw");
}

async function invoke(
	handler: (request: Request, url: URL) => Promise<Response | null>,
	path: string,
	body: unknown,
): Promise<{ status: number; payload: Record<string, unknown> }> {
	const request = new Request(`http://localhost${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const response = await handler(request, new URL(request.url));
	if (!response) {
		throw new Error(`No route handled ${path}`);
	}
	return {
		status: response.status,
		payload: (await response.json()) as Record<string, unknown>,
	};
}

describe("occupancy policy helpers", () => {
	it("treats the service mode as a floor that requests can only tighten", () => {
		expect(resolveOccupancyMode("advisory", undefined)).toBe("advisory");
		expect(resolveOccupancyMode("advisory", "enforce")).toBe("enforce");
		expect(resolveOccupancyMode("enforce", "advisory")).toBe("enforce");
		expect(resolveOccupancyMode("enforce", undefined)).toBe("enforce");
		expect(() =>
			resolveOccupancyMode("advisory", "strict" as OccupancyMode),
		).toThrow(RangeError);
	});

	it("defaults configuration to advisory and rejects unknown modes", () => {
		expect(parseOccupancyMode(undefined, "ENV")).toBe("advisory");
		expect(parseOccupancyMode("  ", "ENV")).toBe("advisory");
		expect(parseOccupancyMode(" enforce ", "ENV")).toBe("enforce");
		expect(() => parseOccupancyMode("block", "ENV")).toThrow(/ENV/);
		expect(
			() =>
				new RowConcurrencyService(createDb(), {
					occupancyMode: "block" as OccupancyMode,
				}),
		).toThrow(RangeError);
	});

	it("normalizes scopes and treats the wildcard as overlapping everything", () => {
		expect(normalizePropertyScope(undefined)).toEqual(["*"]);
		expect(normalizePropertyScope([" b", "a", "b", ""])).toEqual(["a", "b"]);
		expect(normalizePropertyScope(["a", "*"])).toEqual(["*"]);
		expect(findPropertyOverlap(["a", "b"], ["b", "c"])).toEqual(["b"]);
		expect(findPropertyOverlap(["*"], ["b", "c"])).toEqual(["b", "c"]);
		expect(findPropertyOverlap(["a"], ["c"])).toEqual([]);
	});
});

describe("property-scoped revision commits", () => {
	it("lets disjoint property claims commit against the same base version", () => {
		const { workspace } = createStack();
		const a = claimOwnerByAgentA(workspace);
		const b = workspace.claimWorkspace({
			tableId: "tasks",
			nodeId: "N",
			agentId: "agent-b",
			planId: "plan-b",
			properties: ["status"],
			nowIso: T0,
		}).claim;

		const first = workspace.updateWorkspace({
			claimId: a.claimId,
			agentId: "agent-a",
			commitRevision: true,
			expectedVersion: 0,
			nowIso: T1,
		});
		const second = workspace.updateWorkspace({
			claimId: b.claimId,
			agentId: "agent-b",
			commitRevision: true,
			expectedVersion: 0,
			nowIso: T1,
		});

		expect(first.version).toBe(1);
		expect(second.version).toBe(2);
		expect(first.occupancy?.violations).toEqual([]);
		expect(second.occupancy?.violations).toEqual([]);
	});

	it("rejects a stale write whose scope changed and names the changed properties", () => {
		const { concurrency } = createStack();
		concurrency.commitWithVersionCheck({
			nodeId: "N",
			tableId: "tasks",
			properties: ["owner"],
			expectedVersion: 0,
			actorId: "alice",
			nowIso: T0,
		});

		const scoped = captureError(() =>
			concurrency.commitWithVersionCheck({
				nodeId: "N",
				tableId: "tasks",
				properties: ["owner", "status"],
				expectedVersion: 0,
				actorId: "bob",
				nowIso: T1,
			}),
		);
		expect(scoped).toBeInstanceOf(ConcurrencyConflictError);
		expect((scoped as ConcurrencyConflictError).conflictingProperties).toEqual([
			"owner",
		]);

		const wholeNode = captureError(() =>
			concurrency.commitWithVersionCheck({
				nodeId: "N",
				tableId: "tasks",
				expectedVersion: 0,
				actorId: "bob",
				nowIso: T1,
			}),
		);
		expect(wholeNode).toBeInstanceOf(ConcurrencyConflictError);
		expect(
			(wholeNode as ConcurrencyConflictError).conflictingProperties,
		).toBeNull();

		const future = captureError(() =>
			concurrency.commitWithVersionCheck({
				nodeId: "N",
				tableId: "tasks",
				properties: ["title"],
				expectedVersion: 5,
				nowIso: T1,
			}),
		);
		expect(future).toBeInstanceOf(ConcurrencyConflictError);
	});

	it("treats a whole-node write as touching every property", () => {
		const { concurrency } = createStack();
		concurrency.commitWithVersionCheck({
			nodeId: "N",
			tableId: "tasks",
			expectedVersion: 0,
			nowIso: T0,
		});
		const error = captureError(() =>
			concurrency.commitWithVersionCheck({
				nodeId: "N",
				tableId: "tasks",
				properties: ["status"],
				expectedVersion: 0,
				nowIso: T1,
			}),
		);
		expect((error as ConcurrencyConflictError).conflictingProperties).toEqual([
			"*",
		]);
	});

	it("counts revisions written before property tracking as whole-node writes", () => {
		const db = createDb();
		db.exec(`CREATE TABLE node_revisions (
  node_id TEXT PRIMARY KEY,
  table_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);`);
		db.run(
			`INSERT INTO node_revisions (node_id, table_id, version, updated_by, updated_at)
			 VALUES ('N', 'tasks', 3, 'legacy', ?)`,
			[T0],
		);
		const concurrency = new RowConcurrencyService(db);
		concurrency.ensureSchema();

		expect(() =>
			concurrency.commitWithVersionCheck({
				nodeId: "N",
				tableId: "tasks",
				properties: ["status"],
				expectedVersion: 2,
				nowIso: T1,
			}),
		).toThrow(ConcurrencyConflictError);
		expect(
			concurrency.commitWithVersionCheck({
				nodeId: "N",
				tableId: "tasks",
				properties: ["status"],
				expectedVersion: 3,
				nowIso: T1,
			}).version,
		).toBe(4);
	});
});

describe("occupancy policy on row locks", () => {
	it("warns by default when a whole-node lock covers another agent's claim", () => {
		const { concurrency, workspace } = createStack();
		const claim = claimOwnerByAgentA(workspace);

		const lock = concurrency.claimLock({
			nodeId: "N",
			tableId: "tasks",
			ownerId: "worker-x",
			nowIso: T1,
		});

		expect(lock.occupancy).toMatchObject({
			mode: "advisory",
			allowed: true,
			dryRun: false,
		});
		expect(lock.occupancy.violations).toEqual([
			{
				kind: "workspace-claim",
				tableId: "tasks",
				nodeId: "N",
				holderId: "agent-a",
				holderClaimId: claim.claimId,
				holderPlanId: "plan-a",
				overlappingProperties: ["owner"],
				notice: "reassigning",
				expiresAt: claim.expiresAt,
			},
		]);
		expect(concurrency.listActiveLocks({ nowIso: T1 })).toHaveLength(1);
	});

	it("blocks the lock when the call or the service enforces", () => {
		const advisory = createStack();
		claimOwnerByAgentA(advisory.workspace);
		const perCall = captureError(() =>
			advisory.concurrency.claimLock({
				nodeId: "N",
				tableId: "tasks",
				ownerId: "worker-x",
				occupancy: "enforce",
				nowIso: T1,
			}),
		);
		expect(perCall).toBeInstanceOf(OccupancyViolationError);
		expect((perCall as OccupancyViolationError).report).toMatchObject({
			mode: "enforce",
			allowed: false,
		});
		expect(advisory.concurrency.listActiveLocks({ nowIso: T1 })).toEqual([]);

		const enforced = createStack("enforce");
		claimOwnerByAgentA(enforced.workspace);
		expect(() =>
			enforced.concurrency.claimLock({
				nodeId: "N",
				tableId: "tasks",
				ownerId: "worker-x",
				occupancy: "advisory",
				nowIso: T1,
			}),
		).toThrow(OccupancyViolationError);
	});

	it("ignores the caller's own claims and lapsed claims", () => {
		const { concurrency, workspace } = createStack("enforce");
		claimOwnerByAgentA(workspace);

		const own = concurrency.claimLock({
			nodeId: "N",
			tableId: "tasks",
			ownerId: "agent-a",
			nowIso: T1,
		});
		expect(own.occupancy.violations).toEqual([]);
		concurrency.releaseLock({ nodeId: "N", ownerId: "agent-a" });

		const afterLease = concurrency.claimLock({
			nodeId: "N",
			tableId: "tasks",
			ownerId: "worker-x",
			nowIso: AFTER_LEASE,
		});
		expect(afterLease.occupancy.violations).toEqual([]);
	});

	it("dry-runs a lock with the same outcome and without persisting it", () => {
		const { concurrency, workspace } = createStack();
		claimOwnerByAgentA(workspace);

		const preview = concurrency.claimLock({
			nodeId: "N",
			tableId: "tasks",
			ownerId: "worker-x",
			dryRun: true,
			nowIso: T1,
		});
		expect(preview.occupancy).toMatchObject({ dryRun: true, allowed: true });
		expect(preview.occupancy.violations).toHaveLength(1);
		expect(concurrency.listActiveLocks({ nowIso: T1 })).toEqual([]);

		expect(() =>
			concurrency.claimLock({
				nodeId: "N",
				tableId: "tasks",
				ownerId: "worker-x",
				dryRun: true,
				occupancy: "enforce",
				nowIso: T1,
			}),
		).toThrow(OccupancyViolationError);
	});
});

describe("occupancy policy on revision commits", () => {
	it("warns or blocks writes that overlap another agent's claim", () => {
		const { concurrency, workspace } = createStack();
		claimOwnerByAgentA(workspace);

		const warned = concurrency.commitWithVersionCheck({
			nodeId: "N",
			tableId: "tasks",
			properties: ["owner"],
			actorId: "bob",
			nowIso: T1,
		});
		expect(warned.version).toBe(1);
		expect(warned.occupancy.violations.map((v) => v.holderId)).toEqual([
			"agent-a",
		]);

		const blocked = captureError(() =>
			concurrency.commitWithVersionCheck({
				nodeId: "N",
				tableId: "tasks",
				properties: ["owner"],
				actorId: "bob",
				occupancy: "enforce",
				nowIso: T1,
			}),
		);
		expect(blocked).toBeInstanceOf(OccupancyViolationError);
		expect(concurrency.getNodeRevision("N")?.version).toBe(1);
		expect(concurrency.listChanges({ tableId: "tasks" })).toHaveLength(1);

		const disjoint = concurrency.commitWithVersionCheck({
			nodeId: "N",
			tableId: "tasks",
			properties: ["status"],
			actorId: "bob",
			occupancy: "enforce",
			nowIso: T1,
		});
		expect(disjoint.occupancy.violations).toEqual([]);
	});

	it("reports another owner's row lock unless the commit requires its own lock", () => {
		const { concurrency } = createStack();
		concurrency.claimLock({
			nodeId: "N",
			tableId: "tasks",
			ownerId: "worker-x",
			note: "bulk edit",
			nowIso: T0,
		});

		const warned = concurrency.commitWithVersionCheck({
			nodeId: "N",
			tableId: "tasks",
			properties: ["status"],
			actorId: "bob",
			nowIso: T1,
		});
		expect(warned.occupancy.violations).toMatchObject([
			{
				kind: "row-lock",
				holderId: "worker-x",
				overlappingProperties: ["status"],
				notice: "bulk edit",
			},
		]);
		expect(() =>
			concurrency.commitWithVersionCheck({
				nodeId: "N",
				tableId: "tasks",
				actorId: "bob",
				occupancy: "enforce",
				nowIso: T1,
			}),
		).toThrow(OccupancyViolationError);

		const owner = concurrency.commitWithVersionCheck({
			nodeId: "N",
			tableId: "tasks",
			requireLockByOwner: "worker-x",
			occupancy: "enforce",
			nowIso: T1,
		});
		expect(owner.occupancy.violations).toEqual([]);
	});

	it("dry-runs a commit without mutating, versioning, or logging", () => {
		const { concurrency } = createStack();
		let mutations = 0;
		const preview = concurrency.commitWithVersionCheck({
			nodeId: "N",
			tableId: "tasks",
			properties: ["status"],
			expectedVersion: 0,
			dryRun: true,
			nowIso: T0,
			mutate: () => {
				mutations += 1;
				return "written";
			},
		});

		expect(preview).toMatchObject({
			version: 1,
			seq: null,
			result: undefined,
			dryRun: true,
			properties: ["status"],
		});
		expect(mutations).toBe(0);
		expect(concurrency.getNodeRevision("N")).toBeNull();
		expect(concurrency.listChanges()).toEqual([]);

		expect(() =>
			concurrency.commitWithVersionCheck({
				nodeId: "N",
				tableId: "tasks",
				expectedVersion: 3,
				dryRun: true,
				nowIso: T0,
			}),
		).toThrow(ConcurrencyConflictError);
	});

	it("applies the mode to workspace commits blocked by a foreign row lock", () => {
		const { concurrency, workspace } = createStack();
		const claim = claimOwnerByAgentA(workspace);
		concurrency.claimLock({
			nodeId: "N",
			tableId: "tasks",
			ownerId: "worker-x",
			nowIso: T0,
		});

		expect(() =>
			workspace.updateWorkspace({
				claimId: claim.claimId,
				agentId: "agent-a",
				commitRevision: true,
				occupancy: "enforce",
				nowIso: T1,
			}),
		).toThrow(OccupancyViolationError);

		const warned = workspace.updateWorkspace({
			claimId: claim.claimId,
			agentId: "agent-a",
			commitRevision: true,
			nowIso: T1,
		});
		expect(warned.occupancy?.violations.map((v) => v.kind)).toEqual([
			"row-lock",
		]);

		const noCommit = workspace.updateWorkspace({
			claimId: claim.claimId,
			agentId: "agent-a",
			nowIso: T1,
		});
		expect(noCommit.occupancy).toBeNull();
	});
});

describe("occupancy preflight", () => {
	it("reports whether a write would be allowed without writing", () => {
		const { concurrency, workspace } = createStack();
		claimOwnerByAgentA(workspace);

		const advisory = concurrency.checkOccupancy({
			nodeId: "N",
			tableId: "tasks",
			actorId: "bob",
			properties: ["owner", "status"],
			nowIso: T1,
		});
		expect(advisory).toMatchObject({
			mode: "advisory",
			dryRun: true,
			allowed: true,
			properties: ["owner", "status"],
		});
		expect(advisory.violations[0]?.overlappingProperties).toEqual(["owner"]);

		const enforce = concurrency.checkOccupancy({
			nodeId: "N",
			tableId: "tasks",
			actorId: "bob",
			properties: ["owner"],
			occupancy: "enforce",
			nowIso: T1,
		});
		expect(enforce.allowed).toBe(false);

		expect(
			concurrency.checkOccupancy({
				nodeId: "N",
				tableId: "tasks",
				actorId: "agent-a",
				occupancy: "enforce",
				nowIso: T1,
			}).allowed,
		).toBe(true);
		expect(concurrency.listActiveLocks({ nowIso: T1 })).toEqual([]);
	});
});

describe("occupancy over HTTP", () => {
	it("exposes preflight, dry runs, and 409 violations on the concurrency routes", async () => {
		const { concurrency, workspace } = createStack();
		claimOwnerByAgentA(workspace, null);
		const route = (request: Request, url: URL) =>
			handleConcurrencyRoute(request, url, concurrency);

		const preflight = await invoke(route, "/api/concurrency/occupancy", {
			nodeId: "N",
			tableId: "tasks",
			actorId: "bob",
			properties: ["owner"],
			occupancy: "enforce",
		});
		expect(preflight.status).toBe(200);
		expect(preflight.payload.data).toMatchObject({
			mode: "enforce",
			allowed: false,
		});

		const blocked = await invoke(route, "/api/concurrency/claim", {
			nodeId: "N",
			tableId: "tasks",
			ownerId: "worker-x",
			occupancy: "enforce",
		});
		expect(blocked.status).toBe(409);
		expect(blocked.payload.code).toBe("OCCUPANCY_VIOLATION");
		expect(blocked.payload.details).toMatchObject({
			mode: "enforce",
			violations: [{ kind: "workspace-claim", holderId: "agent-a" }],
		});

		const dryCommit = await invoke(route, "/api/concurrency/commit", {
			nodeId: "N",
			tableId: "tasks",
			actorId: "bob",
			properties: ["owner"],
			dryRun: true,
		});
		expect(dryCommit.status).toBe(200);
		expect(dryCommit.payload.data).toMatchObject({ dryRun: true, seq: null });
		expect(concurrency.getNodeRevision("N")).toBeNull();

		for (const body of [
			{ nodeId: "N", tableId: "tasks", ownerId: "w", occupancy: "block" },
			{ nodeId: "N", tableId: "tasks", ownerId: "w", dryRun: "yes" },
		]) {
			const invalid = await invoke(route, "/api/concurrency/claim", body);
			expect(invalid.status).toBe(400);
		}
		const badScope = await invoke(route, "/api/concurrency/commit", {
			nodeId: "N",
			tableId: "tasks",
			properties: "owner",
		});
		expect(badScope.status).toBe(400);
	});

	it("passes the mode through workspace update and maps violations to 409", async () => {
		const { concurrency, workspace } = createStack();
		const claim = claimOwnerByAgentA(workspace, null);
		concurrency.claimLock({
			nodeId: "N",
			tableId: "tasks",
			ownerId: "worker-x",
		});
		const route = (request: Request, url: URL) =>
			handleWorkspaceRoute(request, url, workspace);

		const blocked = await invoke(route, "/api/workspace/update", {
			claimId: claim.claimId,
			agentId: "agent-a",
			commitRevision: true,
			occupancy: "enforce",
		});
		expect(blocked.status).toBe(409);
		expect(blocked.payload.code).toBe("OCCUPANCY_VIOLATION");

		const invalid = await invoke(route, "/api/workspace/update", {
			claimId: claim.claimId,
			agentId: "agent-a",
			occupancy: "strict",
		});
		expect(invalid.status).toBe(400);
	});
});
