import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	AgentWorkspaceCrdtService,
	type CrdtRegisterRecord,
	type CrdtSnapshot,
	MAX_LAMPORT,
	WorkspaceClaimConflictError,
	WorkspaceClaimNotFoundError,
	WorkspaceClaimNotOwnedError,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import { Database } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import { configureSqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePragmas.js";
import { handleWorkspaceRoute } from "@/presentation/http/routes/WorkspaceRoutes.js";

const openDatabases: Database[] = [];
const tempDirs: string[] = [];

function createDb(filename = ":memory:"): Database {
	const db = new Database(filename);
	openDatabases.push(db);
	return db;
}

function createPair(db = createDb()) {
	const concurrency = new RowConcurrencyService(db);
	const workspace = new AgentWorkspaceCrdtService(db, concurrency);
	workspace.ensureSchema();
	return { db, concurrency, workspace };
}

function canonicalRegisters(snapshot: CrdtSnapshot) {
	return snapshot.registers.map((r) => ({
		tableId: r.tableId,
		nodeId: r.nodeId,
		agentId: r.agentId,
		planId: r.planId,
		phase: r.phase,
		targetProperties: r.targetProperties,
		notice: r.notice,
		value: r.value,
		lamport: r.lamport,
		hlcTs: r.hlcTs,
		expiresAt: r.expiresAt,
		deleted: r.deleted,
	}));
}

const T0 = "2026-12-19T06:00:00.000Z";

function snapshotOf(
	registers: CrdtRegisterRecord[],
	lamportClock = 0,
): CrdtSnapshot {
	return {
		schemaVersion: "bgdb-workspace-crdt/v2",
		lamportClock,
		exportedAt: T0,
		registers,
	};
}

function register(
	overrides: Partial<CrdtRegisterRecord> = {},
): CrdtRegisterRecord {
	return {
		tableId: "t",
		nodeId: "N",
		agentId: "agent-x",
		planId: "plan-x",
		phase: "planned",
		targetProperties: ["a"],
		notice: null,
		value: null,
		lamport: 1,
		hlcTs: T0,
		expiresAt: null,
		deleted: false,
		...overrides,
	};
}

afterEach(() => {
	while (openDatabases.length > 0) {
		openDatabases.pop()?.close();
	}
	while (tempDirs.length > 0) {
		const tempDir = tempDirs.pop();
		if (tempDir) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	}
});

describe("AgentWorkspaceCrdtService", () => {
	it("supports non-blocking plan announcements and flags multi-agent conflicts", () => {
		const { workspace } = createPair();
		workspace.announcePlan({
			tableId: "identifier_conversion_matrix",
			nodeId: "T23-053",
			agentId: "agent-a",
			planId: "plan-hash8",
			properties: ["proposed_target_format"],
			notice: "Planning to align mem-* format to hash8.",
			nowIso: "2026-12-19T06:00:00.000Z",
		});
		workspace.announcePlan({
			tableId: "identifier_conversion_matrix",
			nodeId: "T23-053",
			agentId: "agent-b",
			planId: "plan-review",
			properties: ["proposed_target_format"],
			notice: "Planning to rewrite target authority format.",
			nowIso: "2026-12-19T06:01:00.000Z",
		});

		const ctx = workspace.inspectContext({
			tableId: "identifier_conversion_matrix",
			nodeId: "T23-053",
			nowIso: "2026-12-19T06:02:00.000Z",
		});
		expect(ctx.plannedIntents).toHaveLength(2);
		expect(ctx.conflicts).toHaveLength(1);
		expect(ctx.conflicts[0]?.propertyKey).toBe("proposed_target_format");
		expect(ctx.conflicts[0]?.agents).toHaveLength(2);
	});

	it("allows disjoint property claims while rejecting overlapping or wildcard claims", () => {
		const { workspace } = createPair();
		const claimA = workspace.claimWorkspace({
			tableId: "matrix",
			nodeId: "T23-017",
			agentId: "agent-a",
			planId: "plan-a",
			properties: ["proposed_target_format"],
			notice: "Updating format column",
			nowIso: "2026-12-19T06:00:00.000Z",
		});
		const claimB = workspace.claimWorkspace({
			tableId: "matrix",
			nodeId: "T23-017",
			agentId: "agent-b",
			planId: "plan-b",
			properties: ["reviewer_notes"],
			notice: "Updating notes column",
			nowIso: "2026-12-19T06:00:01.000Z",
		});
		expect(claimA.rowLockAcquired).toBe(false);
		expect(claimB.rowLockAcquired).toBe(false);

		expect(() =>
			workspace.claimWorkspace({
				tableId: "matrix",
				nodeId: "T23-017",
				agentId: "agent-c",
				planId: "plan-c",
				properties: ["proposed_target_format"],
				nowIso: "2026-12-19T06:00:02.000Z",
			}),
		).toThrowError(WorkspaceClaimConflictError);

		expect(() =>
			workspace.claimWorkspace({
				tableId: "matrix",
				nodeId: "T23-017",
				agentId: "agent-d",
				planId: "plan-d",
				properties: ["*"],
				nowIso: "2026-12-19T06:00:03.000Z",
			}),
		).toThrowError(WorkspaceClaimConflictError);
	});

	it("runs full claim -> update -> complete handoff -> release lifecycle with row lock delegation", () => {
		const { workspace, concurrency } = createPair();
		workspace.announcePlan({
			tableId: "matrix",
			nodeId: "T23-038",
			agentId: "agent-peer",
			planId: "plan-peer",
			properties: ["reviewer_notes"],
			notice: "Heads-up: peer wants to add notes after hub check.",
			nowIso: "2026-12-19T06:00:00.000Z",
		});

		const claimed = workspace.claimWorkspace({
			tableId: "matrix",
			nodeId: "T23-038",
			agentId: "agent-main",
			planId: "plan-hub-audit",
			properties: ["*"],
			notice: "Verifying deepseek-orchestration runtime IDs",
			nowIso: "2026-12-19T06:00:05.000Z",
		});
		expect(claimed.rowLockAcquired).toBe(true);
		expect(claimed.overlappingPlans).toHaveLength(1);
		expect(
			concurrency.listActiveLocks({
				tableId: "matrix",
				nowIso: "2026-12-19T06:00:06.000Z",
			}),
		).toHaveLength(1);

		expect(() =>
			workspace.updateWorkspace({
				claimId: claimed.claim.claimId,
				agentId: "agent-other",
				nowIso: "2026-12-19T06:00:07.000Z",
			}),
		).toThrowError(WorkspaceClaimNotOwnedError);

		const updated = workspace.updateWorkspace({
			claimId: claimed.claim.claimId,
			agentId: "agent-main",
			notice: "Updating verified regex & sample",
			commitRevision: true,
			expectedVersion: 0,
			nowIso: "2026-12-19T06:00:08.000Z",
		});
		expect(updated.version).toBe(1);

		const completed = workspace.completeWorkspace({
			claimId: claimed.claim.claimId,
			agentId: "agent-main",
			handoffSummary:
				"Verified SSE id/runId/turnId; decision_status is now verified.",
			updatedProperties: ["sample_current_id", "decision_status"],
			commitRevision: true,
			expectedVersion: 1,
			nowIso: "2026-12-19T06:00:10.000Z",
		});
		expect(completed.version).toBe(2);
		expect(completed.rowLockReleased).toBe(true);
		expect(
			concurrency.listActiveLocks({
				tableId: "matrix",
				nowIso: "2026-12-19T06:00:11.000Z",
			}),
		).toHaveLength(0);

		const ctx = workspace.inspectContext({
			tableId: "matrix",
			nodeId: "T23-038",
			nowIso: "2026-12-19T06:00:12.000Z",
		});
		expect(ctx.activeClaims).toHaveLength(0);
		expect(ctx.recentHandoffs).toHaveLength(1);
		expect(ctx.recentHandoffs[0]?.handoffSummary).toContain(
			"decision_status is now verified",
		);
		expect(ctx.recentHandoffs[0]?.resultingVersion).toBe(2);

		expect(() =>
			workspace.abortWorkspace({ claimId: "missing", agentId: "agent-main" }),
		).toThrowError(WorkspaceClaimNotFoundError);
	});

	it("satisfies CRDT commutativity, associativity, idempotence, and tombstone dominance", () => {
		const a = createPair();
		const b = createPair();
		const c = createPair();

		a.workspace.announcePlan({
			tableId: "matrix",
			nodeId: "R-1",
			agentId: "agent-a",
			planId: "p-a",
			properties: ["tier"],
			notice: "A v1",
			nowIso: "2026-12-19T06:00:00.000Z",
		});
		b.workspace.announcePlan({
			tableId: "matrix",
			nodeId: "R-1",
			agentId: "agent-b",
			planId: "p-b",
			properties: ["tier"],
			notice: "B v1",
			nowIso: "2026-12-19T06:00:00.000Z",
		});
		const cClaim = c.workspace.claimWorkspace({
			tableId: "matrix",
			nodeId: "R-1",
			agentId: "agent-c",
			planId: "p-c",
			properties: ["tier"],
			notice: "C claimed",
			nowIso: "2026-12-19T06:00:05.000Z",
		});
		c.workspace.abortWorkspace({
			claimId: cClaim.claim.claimId,
			agentId: "agent-c",
			reason: "C aborted",
			nowIso: "2026-12-19T06:00:06.000Z",
		});

		const snapA = a.workspace.exportCrdtSnapshot();
		const snapB = b.workspace.exportCrdtSnapshot();
		const snapC = c.workspace.exportCrdtSnapshot();

		// Idempotence
		const idem = a.workspace.mergeCrdtSnapshot(snapA);
		expect(idem.applied).toBe(0);
		expect(idem.skippedOlderOrEqual).toBe(snapA.registers.length);

		// Commutativity: merge(A, B) == merge(B, A)
		const ab = createPair();
		ab.workspace.mergeCrdtSnapshot(snapA);
		ab.workspace.mergeCrdtSnapshot(snapB);
		const ba = createPair();
		ba.workspace.mergeCrdtSnapshot(snapB);
		ba.workspace.mergeCrdtSnapshot(snapA);
		expect(canonicalRegisters(ab.workspace.exportCrdtSnapshot())).toEqual(
			canonicalRegisters(ba.workspace.exportCrdtSnapshot()),
		);

		// Associativity: merge(merge(A, B), C) == merge(A, merge(B, C))
		const abC = createPair();
		abC.workspace.mergeCrdtSnapshot(ab.workspace.exportCrdtSnapshot());
		abC.workspace.mergeCrdtSnapshot(snapC);
		const bc = createPair();
		bc.workspace.mergeCrdtSnapshot(snapB);
		bc.workspace.mergeCrdtSnapshot(snapC);
		const aBc = createPair();
		aBc.workspace.mergeCrdtSnapshot(snapA);
		aBc.workspace.mergeCrdtSnapshot(bc.workspace.exportCrdtSnapshot());
		expect(canonicalRegisters(abC.workspace.exportCrdtSnapshot())).toEqual(
			canonicalRegisters(aBc.workspace.exportCrdtSnapshot()),
		);

		// Tombstone dominance: abort (deleted=true, lamport 2) beats stale active write (lamport 1)
		const staleSnapC: CrdtSnapshot = {
			...snapC,
			lamportClock: 1,
			registers: snapC.registers.map((r) => ({
				...r,
				phase: "claimed",
				deleted: false,
				lamport: 1,
			})),
		};
		const mergeStale = abC.workspace.mergeCrdtSnapshot(staleSnapC);
		expect(mergeStale.applied).toBe(0);
		const finalReg = abC.workspace
			.exportCrdtSnapshot()
			.registers.find((r) => r.agentId === "agent-c");
		expect(finalReg?.deleted).toBe(true);
		expect(finalReg?.phase).toBe("aborted");
	});

	it("shares WAL visibility across two SQLite connections and serves HTTP routes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bgdb-ws-crdt-"));
		tempDirs.push(dir);
		const dbPath = join(dir, "workspace.sqlite");
		const db1 = createDb(dbPath);
		const db2 = createDb(dbPath);
		configureSqliteDatabase(db1, dbPath);
		configureSqliteDatabase(db2, dbPath);
		const ws1 = new AgentWorkspaceCrdtService(db1);
		const ws2 = new AgentWorkspaceCrdtService(db2);
		ws1.ensureSchema();
		ws2.ensureSchema();

		const claimRes = await handleWorkspaceRoute(
			new Request("http://local/api/workspace/claim", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					tableId: "matrix",
					nodeId: "T01-001",
					agentId: "agent-1",
					planId: "plan-1",
					properties: ["tier"],
					notice: "Editing tier",
				}),
			}),
			new URL("http://local/api/workspace/claim"),
			ws1,
		);
		expect(claimRes?.status).toBe(200);

		const conflictRes = await handleWorkspaceRoute(
			new Request("http://local/api/workspace/claim", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					tableId: "matrix",
					nodeId: "T01-001",
					agentId: "agent-2",
					planId: "plan-2",
					properties: ["tier"],
				}),
			}),
			new URL("http://local/api/workspace/claim"),
			ws2,
		);
		expect(conflictRes?.status).toBe(409);

		const ctxRes = await handleWorkspaceRoute(
			new Request(
				"http://local/api/workspace/context?tableId=matrix&nodeId=T01-001",
			),
			new URL(
				"http://local/api/workspace/context?tableId=matrix&nodeId=T01-001",
			),
			ws2,
		);
		expect(ctxRes?.status).toBe(200);
		const ctxJson = (await ctxRes?.json()) as {
			data: { activeClaims: unknown[] };
		};
		expect(ctxJson.data.activeClaims).toHaveLength(1);
	});
});

describe("AgentWorkspaceCrdtService claim identity", () => {
	it("rejects a claimId owned by another agent, node, or plan without touching it", () => {
		const { workspace } = createPair();
		const a = workspace.claimWorkspace({
			tableId: "t",
			nodeId: "Y",
			agentId: "A",
			planId: "pa",
			properties: ["x"],
			nowIso: T0,
		});
		workspace.completeWorkspace({
			claimId: a.claim.claimId,
			agentId: "A",
			handoffSummary: "done",
			nowIso: T0,
		});

		expect(() =>
			workspace.claimWorkspace({
				claimId: a.claim.claimId,
				tableId: "t",
				nodeId: "X",
				agentId: "B",
				planId: "pb",
				properties: ["q"],
				nowIso: T0,
			}),
		).toThrowError(WorkspaceClaimNotOwnedError);

		const [record] = workspace.listClaims({
			tableId: "t",
			includeReleased: true,
			nowIso: T0,
		});
		expect(record?.agentId).toBe("A");
		expect(record?.nodeId).toBe("Y");
		expect(record?.status).toBe("completed");
		expect(record?.handoffSummary).toBe("done");
		expect(workspace.listClaims({ tableId: "t", nowIso: T0 })).toHaveLength(0);
	});

	it("never reopens the caller's own finished claim", () => {
		const { workspace } = createPair();
		const a = workspace.claimWorkspace({
			tableId: "t",
			nodeId: "Y",
			agentId: "A",
			planId: "pa",
			properties: ["x"],
			nowIso: T0,
		});
		workspace.completeWorkspace({
			claimId: a.claim.claimId,
			agentId: "A",
			handoffSummary: "done",
			nowIso: T0,
		});
		expect(() =>
			workspace.claimWorkspace({
				claimId: a.claim.claimId,
				tableId: "t",
				nodeId: "Y",
				agentId: "A",
				planId: "pa",
				properties: ["x"],
				nowIso: T0,
			}),
		).toThrowError(/completed/);
	});

	it("keeps one active claim per plan and node, widening it on re-claim", () => {
		const { workspace } = createPair();
		const first = workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a"],
			nowIso: T0,
		});
		const again = workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["b"],
			nowIso: T0,
		});
		expect(again.claim.claimId).toBe(first.claim.claimId);
		expect(again.claim.properties).toEqual(["a", "b"]);
		expect(workspace.listClaims({ tableId: "t", nowIso: T0 })).toHaveLength(1);

		expect(() =>
			workspace.claimWorkspace({
				claimId: "clm-other",
				tableId: "t",
				nodeId: "N",
				agentId: "A",
				planId: "pa",
				properties: ["c"],
				nowIso: T0,
			}),
		).toThrowError(RangeError);
	});

	it("generates unguessable claim identifiers", () => {
		const { workspace } = createPair();
		const res = workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a"],
			nowIso: T0,
		});
		expect(res.claim.claimId).toMatch(/^clm-[0-9a-f-]{32,}$/);
	});
});

describe("AgentWorkspaceCrdtService awareness conflicts and expiry", () => {
	it("detects conflicts by property overlap, not by register key", () => {
		const { workspace } = createPair();
		workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a", "b"],
			nowIso: T0,
		});
		workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "B",
			planId: "pb",
			properties: ["a"],
			nowIso: T0,
		});
		workspace.announcePlan({
			tableId: "t",
			nodeId: "M",
			agentId: "C",
			planId: "pc",
			properties: ["x", "y"],
			nowIso: T0,
		});
		workspace.announcePlan({
			tableId: "t",
			nodeId: "M",
			agentId: "D",
			planId: "pd",
			properties: ["z", "w"],
			nowIso: T0,
		});
		workspace.announcePlan({
			tableId: "t",
			nodeId: "W",
			agentId: "E",
			planId: "pe",
			properties: ["*"],
			nowIso: T0,
		});
		workspace.announcePlan({
			tableId: "t",
			nodeId: "W",
			agentId: "F",
			planId: "pf",
			properties: ["k"],
			nowIso: T0,
		});

		const conflicts = workspace
			.inspectContext({ tableId: "t", nowIso: T0 })
			.conflicts.map((c) => [
				c.nodeId,
				c.propertyKey,
				c.agents.map((a) => a.agentId).sort(),
			]);
		expect(conflicts).toEqual(
			expect.arrayContaining([
				["N", "a", ["A", "B"]],
				["W", "k", ["E", "F"]],
			]),
		);
		expect(conflicts).toHaveLength(2);
	});

	it("does not flag the same agent running two plans as a conflict", () => {
		const { workspace } = createPair();
		workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "p1",
			properties: ["a"],
			nowIso: T0,
		});
		workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "p2",
			properties: ["a"],
			nowIso: T0,
		});
		const ctx = workspace.inspectContext({ tableId: "t", nowIso: T0 });
		expect(ctx.plannedIntents).toHaveLength(2);
		expect(ctx.conflicts).toHaveLength(0);
	});

	it("consumes a plan's intent when the same plan claims and completes", () => {
		const { workspace } = createPair();
		workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a", "b"],
			nowIso: T0,
		});
		const c = workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a"],
			nowIso: T0,
		});
		workspace.completeWorkspace({
			claimId: c.claim.claimId,
			agentId: "A",
			handoffSummary: "ok",
			nowIso: T0,
		});

		const ctx = workspace.inspectContext({ tableId: "t", nowIso: T0 });
		expect(ctx.plannedIntents).toHaveLength(0);
		expect(ctx.mergedRegisters).toHaveLength(1);
		expect(ctx.mergedRegisters[0]?.phase).toBe("completed");
		expect(ctx.mergedRegisters[0]?.expiresAt).toBeNull();
	});

	it("ages out unclaimed plans and lapsed leases", () => {
		const { workspace } = createPair();
		workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a"],
			ttlMs: 60_000,
			nowIso: T0,
		});
		workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "B",
			planId: "pb",
			properties: ["a"],
			ttlMs: 1_000,
			nowIso: T0,
		});

		const before = workspace.inspectContext({ tableId: "t", nowIso: T0 });
		expect(before.conflicts).toHaveLength(1);
		expect(before.activeClaims).toHaveLength(1);

		const later = workspace.inspectContext({
			tableId: "t",
			nowIso: "2026-12-20T06:00:00.000Z",
		});
		expect(later.plannedIntents).toHaveLength(0);
		expect(later.activeClaims).toHaveLength(0);
		expect(later.conflicts).toHaveLength(0);
		expect(later.recentHandoffs.map((h) => h.status)).toEqual(["expired"]);
	});

	it("marks a lapsed claim expired on takeover and lets its owner abort without touching the new lock", () => {
		const { workspace, concurrency } = createPair();
		const a = workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["*"],
			ttlMs: 1_000,
			nowIso: T0,
		});
		const later = "2026-12-19T07:00:00.000Z";
		workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "B",
			planId: "pb",
			properties: ["*"],
			nowIso: later,
		});

		const [lapsed] = workspace
			.listClaims({ tableId: "t", includeReleased: true, nowIso: later })
			.filter((c) => c.agentId === "A");
		expect(lapsed?.status).toBe("expired");
		expect(() =>
			workspace.completeWorkspace({
				claimId: a.claim.claimId,
				agentId: "A",
				handoffSummary: "late",
				nowIso: later,
			}),
		).toThrowError(WorkspaceClaimNotOwnedError);

		const aborted = workspace.abortWorkspace({
			claimId: a.claim.claimId,
			agentId: "A",
			nowIso: later,
		});
		expect(aborted.rowLockReleased).toBe(false);
		expect(aborted.claim.status).toBe("aborted");
		expect(
			concurrency
				.listActiveLocks({ tableId: "t", nowIso: later })
				.map((l) => l.ownerId),
		).toEqual(["B"]);
	});

	it("keeps the awareness lease in step with heartbeats", () => {
		const { workspace } = createPair();
		const c = workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a"],
			ttlMs: 1_000,
			nowIso: T0,
		});
		workspace.heartbeatClaim({
			claimId: c.claim.claimId,
			agentId: "A",
			ttlMs: 120_000,
			nowIso: "2026-12-19T06:00:00.500Z",
		});
		const ctx = workspace.inspectContext({
			tableId: "t",
			nowIso: "2026-12-19T06:01:00.000Z",
		});
		expect(ctx.activeClaims).toHaveLength(1);
		expect(ctx.mergedRegisters[0]?.expiresAt).toBe("2026-12-19T06:02:00.500Z");
	});
});

describe("AgentWorkspaceCrdtService in-flight intent scope", () => {
	it("keeps the unclaimed part of a plan visible until the plan completes", () => {
		const { workspace } = createPair();
		workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a", "b"],
			nowIso: T0,
		});
		workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "B",
			planId: "pb",
			properties: ["b"],
			nowIso: T0,
		});
		const claim = workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a"],
			nowIso: T0,
		});
		expect(claim.claim.properties).toEqual(["a"]);

		const during = workspace.inspectContext({ tableId: "t", nowIso: T0 });
		expect(during.conflicts.map((c) => c.propertyKey)).toEqual(["b"]);
		workspace.heartbeatClaim({
			claimId: claim.claim.claimId,
			agentId: "A",
			nowIso: T0,
		});
		workspace.updateWorkspace({
			claimId: claim.claim.claimId,
			agentId: "A",
			nowIso: T0,
		});
		expect(
			workspace
				.inspectContext({ tableId: "t", nowIso: T0 })
				.conflicts.map((c) => c.propertyKey),
		).toEqual(["b"]);

		workspace.completeWorkspace({
			claimId: claim.claim.claimId,
			agentId: "A",
			handoffSummary: "a done",
			nowIso: T0,
		});
		expect(
			workspace.inspectContext({ tableId: "t", nowIso: T0 }).conflicts,
		).toHaveLength(0);
	});

	it("drops a lapsed plan's scope instead of carrying it into a later claim", () => {
		const { workspace } = createPair();
		workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a", "b"],
			ttlMs: 1_000,
			nowIso: T0,
		});
		workspace.claimWorkspace({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "pa",
			properties: ["a"],
			nowIso: "2026-12-19T06:10:00.000Z",
		});
		const [reg] = workspace.exportCrdtSnapshot().registers;
		expect(reg?.targetProperties).toEqual(["a"]);
	});
});

describe("AgentWorkspaceCrdtService merge boundary", () => {
	it("rejects Lamport values beyond the skew bound and keeps the clock usable", () => {
		const { workspace } = createPair();
		expect(() =>
			workspace.mergeCrdtSnapshot(snapshotOf([register({ lamport: 1e300 })])),
		).toThrowError(RangeError);
		expect(() =>
			workspace.mergeCrdtSnapshot(
				snapshotOf([register({ lamport: 2 ** 32 + 1 })]),
			),
		).toThrowError(/exceeds the accepted bound/);
		expect(workspace.getLamportClock()).toBe(0);

		const p1 = workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "p1",
			nowIso: T0,
		});
		const p2 = workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "p2",
			nowIso: T0,
		});
		expect(p2.lamport).toBe(p1.lamport + 1);
	});

	it("fails closed instead of losing precision when the clock is exhausted", () => {
		const db = createDb();
		const workspace = new AgentWorkspaceCrdtService(db, undefined, {
			maxMergeLamportSkew: MAX_LAMPORT,
		});
		workspace.mergeCrdtSnapshot(
			snapshotOf([register({ lamport: MAX_LAMPORT })]),
		);
		expect(() =>
			workspace.announcePlan({
				tableId: "t",
				nodeId: "N",
				agentId: "A",
				planId: "p",
				nowIso: T0,
			}),
		).toThrowError(/exhausted/);
	});

	it("validates every register and applies nothing when one is malformed", () => {
		const { workspace } = createPair();
		const bad = [
			{ ...register(), hlcTs: undefined },
			{ ...register(), phase: "bogus" },
			{ ...register(), targetProperties: "ab" },
			{ ...register(), planId: null },
			{ ...register(), value: [1] },
			{ ...register(), expiresAt: "not-a-date" },
		];
		for (const entry of bad) {
			expect(() =>
				workspace.mergeCrdtSnapshot(
					snapshotOf([
						register({ agentId: "ok" }),
						entry as unknown as CrdtRegisterRecord,
					]),
				),
			).toThrowError(RangeError);
		}
		expect(workspace.exportCrdtSnapshot().registers).toHaveLength(0);
		expect(() =>
			workspace.mergeCrdtSnapshot({
				...snapshotOf([]),
				schemaVersion: "bgdb-workspace-crdt/v1",
			}),
		).toThrowError(RangeError);
	});

	it("canonicalizes timestamps so ordering does not depend on ISO spelling", () => {
		const { workspace } = createPair();
		workspace.mergeCrdtSnapshot(
			snapshotOf([
				register({ hlcTs: "2026-12-19T06:00:00Z", notice: "early" }),
			]),
		);
		workspace.mergeCrdtSnapshot(
			snapshotOf([
				register({ hlcTs: "2026-12-19T06:00:00.500Z", notice: "late" }),
			]),
		);
		const [reg] = workspace.exportCrdtSnapshot().registers;
		expect(reg?.hlcTs).toBe("2026-12-19T06:00:00.500Z");
		expect(reg?.notice).toBe("late");
	});

	it("merges equal-version writes from two replicas independent of order", () => {
		const r1 = createPair();
		const r2 = createPair();
		r1.workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "p",
			properties: ["a"],
			notice: "from r1",
			nowIso: T0,
		});
		r2.workspace.announcePlan({
			tableId: "t",
			nodeId: "N",
			agentId: "A",
			planId: "p",
			properties: ["a"],
			notice: "from r2",
			nowIso: T0,
		});
		const s1 = r1.workspace.exportCrdtSnapshot();
		const s2 = r2.workspace.exportCrdtSnapshot();

		const x = createPair();
		x.workspace.mergeCrdtSnapshot(s1);
		x.workspace.mergeCrdtSnapshot(s2);
		const y = createPair();
		y.workspace.mergeCrdtSnapshot(s2);
		y.workspace.mergeCrdtSnapshot(s1);
		expect(canonicalRegisters(x.workspace.exportCrdtSnapshot())).toEqual(
			canonicalRegisters(y.workspace.exportCrdtSnapshot()),
		);
	});

	it("answers 400 for a malformed snapshot over HTTP", async () => {
		const { workspace } = createPair();
		const res = await handleWorkspaceRoute(
			new Request("http://local/api/workspace/crdt/merge", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(snapshotOf([{ ...register(), lamport: 1e300 }])),
			}),
			new URL("http://local/api/workspace/crdt/merge"),
			workspace,
		);
		expect(res?.status).toBe(400);
	});
});

describe("AgentWorkspaceCrdtService v1 migration", () => {
	it("re-keys legacy registers by plan, joins duplicates, and leaves the v1 table intact", () => {
		const db = createDb();
		db.exec(`CREATE TABLE agent_crdt_registers (
			table_id TEXT NOT NULL, node_id TEXT NOT NULL, property_key TEXT NOT NULL, agent_id TEXT NOT NULL,
			plan_id TEXT, phase TEXT NOT NULL, target_properties_json TEXT NOT NULL, notice TEXT, value_json TEXT,
			lamport INTEGER NOT NULL, hlc_ts TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (table_id, node_id, property_key, agent_id))`);
		const insert = (
			key: string,
			plan: string | null,
			phase: string,
			lamport: number,
			value: string | null = null,
		) =>
			db.run(
				`INSERT INTO agent_crdt_registers VALUES ('t', 'N', ?, 'A', ?, ?, '["a"]', NULL, ?, ?, '2026-12-19T06:00:00Z', 0)`,
				[key, plan, phase, value, lamport],
			);
		insert("a", "pa", "planned", 1);
		insert(
			"__workspace__",
			"pa",
			"claimed",
			2,
			JSON.stringify({ expiresAt: "2026-12-19T06:05:00.000Z" }),
		);
		insert("b", null, "planned", 3);
		insert("c", "pc", "bogus", 4);

		const workspace = new AgentWorkspaceCrdtService(db);
		workspace.ensureSchema();
		const regs = workspace.exportCrdtSnapshot().registers;
		expect(
			regs.map((r) => [r.planId, r.phase, r.lamport, r.expiresAt]),
		).toEqual([
			["legacy:b", "planned", 3, "2026-12-20T06:00:00.000Z"],
			["pa", "claimed", 2, "2026-12-19T06:05:00.000Z"],
		]);
		const legacyCount = db
			.query<{ n: number }, []>(
				`SELECT COUNT(*) AS n FROM agent_crdt_registers`,
			)
			.get();
		expect(legacyCount?.n).toBe(4);
	});
});
