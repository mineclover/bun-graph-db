import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	AgentWorkspaceCrdtService,
	type CrdtSnapshot,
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
		propertyKey: r.propertyKey,
		agentId: r.agentId,
		planId: r.planId,
		phase: r.phase,
		targetProperties: r.targetProperties,
		notice: r.notice,
		value: r.value,
		lamport: r.lamport,
		hlcTs: r.hlcTs,
		deleted: r.deleted,
	}));
}

afterEach(() => {
	while (openDatabases.length > 0) {
		openDatabases.pop()?.close();
	}
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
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
		expect(concurrency.listActiveLocks({ tableId: "matrix", nowIso: "2026-12-19T06:00:06.000Z" })).toHaveLength(1);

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
			handoffSummary: "Verified SSE id/runId/turnId; decision_status is now verified.",
			updatedProperties: ["sample_current_id", "decision_status"],
			commitRevision: true,
			expectedVersion: 1,
			nowIso: "2026-12-19T06:00:10.000Z",
		});
		expect(completed.version).toBe(2);
		expect(completed.rowLockReleased).toBe(true);
		expect(concurrency.listActiveLocks({ tableId: "matrix", nowIso: "2026-12-19T06:00:11.000Z" })).toHaveLength(0);

		const ctx = workspace.inspectContext({
			tableId: "matrix",
			nodeId: "T23-038",
			nowIso: "2026-12-19T06:00:12.000Z",
		});
		expect(ctx.activeClaims).toHaveLength(0);
		expect(ctx.recentHandoffs).toHaveLength(1);
		expect(ctx.recentHandoffs[0]?.handoffSummary).toContain("decision_status is now verified");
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
			registers: snapC.registers.map((r) => ({ ...r, phase: "claimed", deleted: false, lamport: 1 })),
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
			new Request("http://local/api/workspace/context?tableId=matrix&nodeId=T01-001"),
			new URL("http://local/api/workspace/context?tableId=matrix&nodeId=T01-001"),
			ws2,
		);
		expect(ctxRes?.status).toBe(200);
		const ctxJson = (await ctxRes?.json()) as { data: { activeClaims: unknown[] } };
		expect(ctxJson.data.activeClaims).toHaveLength(1);
	});
});
