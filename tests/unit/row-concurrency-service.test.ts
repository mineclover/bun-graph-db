import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	ConcurrencyConflictError,
	RowConcurrencyService,
	RowLockConflictError,
	RowLockNotOwnedError,
} from "@/application/services/RowConcurrencyService.js";
import { Database } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import { configureSqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePragmas.js";
import { handleConcurrencyRoute } from "@/presentation/http/routes/ConcurrencyRoutes.js";

const openDatabases: Database[] = [];
const tempDirectories: string[] = [];

function createDatabase(filename = ":memory:"): Database {
	const database = new Database(filename);
	openDatabases.push(database);
	return database;
}

function createService(database: Database): RowConcurrencyService {
	const service = new RowConcurrencyService(database);
	service.ensureSchema();
	return service;
}

function captureError(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	throw new Error("Expected function to throw");
}

afterEach(() => {
	while (openDatabases.length > 0) {
		openDatabases.pop()?.close();
	}
	while (tempDirectories.length > 0) {
		const directory = tempDirectories.pop();
		if (directory) {
			rmSync(directory, { recursive: true, force: true });
		}
	}
});

describe("RowConcurrencyService lock leases", () => {
	it("allows disjoint parallel claims and rejects colliding active claims", () => {
		const db = createDatabase();
		const service = createService(db);
		const t0 = "2030-01-01T00:00:00.000Z";

		const lockA = service.claimLock({
			nodeId: "node-a",
			tableId: "table-1",
			ownerId: "worker-a",
			ttlMs: 30_000,
			note: "editing title",
			nowIso: t0,
		});
		expect(lockA).toEqual({
			nodeId: "node-a",
			tableId: "table-1",
			ownerId: "worker-a",
			acquiredAt: t0,
			expiresAt: "2030-01-01T00:00:30.000Z",
			note: "editing title",
			occupancy: {
				mode: "advisory",
				dryRun: false,
				allowed: true,
				properties: ["*"],
				violations: [],
			},
		});

		const lockB = service.claimLock({
			nodeId: "node-b",
			tableId: "table-1",
			ownerId: "worker-b",
			nowIso: t0,
		});
		expect(lockB.ownerId).toBe("worker-b");
		expect(lockB.expiresAt).toBe("2030-01-01T00:00:30.000Z");
		expect(service.listActiveLocks({ tableId: "table-1", nowIso: t0 })).toHaveLength(2);

		const conflict = captureError(() =>
			service.claimLock({
				nodeId: "node-a",
				tableId: "table-1",
				ownerId: "worker-b",
				nowIso: t0,
			}),
		);
		expect(conflict).toBeInstanceOf(RowLockConflictError);
		const conflictError = conflict as RowLockConflictError;
		expect(conflictError.code).toBe("ROW_LOCK_CONFLICT");
		expect(conflictError.nodeId).toBe("node-a");
		expect(conflictError.holderOwnerId).toBe("worker-a");
		expect(conflictError.expiresAt).toBe("2030-01-01T00:00:30.000Z");
	});

	it("reclaims expired leases and enforces ownership on heartbeat and release", () => {
		const db = createDatabase();
		const service = createService(db);
		const t0 = Date.parse("2030-01-01T00:00:00.000Z");
		const now = (offsetMs: number) =>
			new Date(t0 + offsetMs).toISOString();

		service.claimLock({
			nodeId: "node-1",
			tableId: "table-1",
			ownerId: "worker-a",
			ttlMs: 1_000,
			note: "initial",
			nowIso: now(0),
		});
		expect(service.listActiveLocks({ nowIso: now(999) })).toHaveLength(1);
		expect(service.listActiveLocks({ nowIso: now(1_000) })).toHaveLength(0);

		const reclaimed = service.claimLock({
			nodeId: "node-1",
			tableId: "table-1",
			ownerId: "worker-b",
			ttlMs: 5_000,
			nowIso: now(1_000),
		});
		expect(reclaimed.ownerId).toBe("worker-b");
		expect(reclaimed.acquiredAt).toBe(now(1_000));
		expect(reclaimed.expiresAt).toBe(now(6_000));
		expect(reclaimed.note).toBeNull();

		const renewed = service.claimLock({
			nodeId: "node-1",
			tableId: "table-1",
			ownerId: "worker-b",
			ttlMs: 2_000,
			note: "renewed",
			nowIso: now(2_000),
		});
		expect(renewed.expiresAt).toBe(now(4_000));
		expect(renewed.note).toBe("renewed");

		const heartbeat = service.heartbeatLock({
			nodeId: "node-1",
			ownerId: "worker-b",
			ttlMs: 10_000,
			nowIso: now(3_000),
		});
		expect(heartbeat.expiresAt).toBe(now(13_000));
		expect(heartbeat.acquiredAt).toBe(now(2_000));
		expect(heartbeat.note).toBe("renewed");

		const heartbeatConflict = captureError(() =>
			service.heartbeatLock({
				nodeId: "node-1",
				ownerId: "worker-c",
				nowIso: now(3_500),
			}),
		);
		expect(heartbeatConflict).toBeInstanceOf(RowLockNotOwnedError);
		const heartbeatError = heartbeatConflict as RowLockNotOwnedError;
		expect(heartbeatError.code).toBe("ROW_LOCK_NOT_OWNED");
		expect(heartbeatError.nodeId).toBe("node-1");
		expect(heartbeatError.ownerId).toBe("worker-c");

		const releaseConflict = captureError(() =>
			service.releaseLock({
				nodeId: "node-1",
				ownerId: "worker-c",
			}),
		);
		expect(releaseConflict).toBeInstanceOf(RowLockNotOwnedError);
		expect((releaseConflict as RowLockNotOwnedError).code).toBe(
			"ROW_LOCK_NOT_OWNED",
		);

		const expiredHeartbeat = captureError(() =>
			service.heartbeatLock({
				nodeId: "node-1",
				ownerId: "worker-b",
				nowIso: now(13_000),
			}),
		);
		expect(expiredHeartbeat).toBeInstanceOf(RowLockNotOwnedError);

		expect(
			service.releaseLock({ nodeId: "node-1", ownerId: "worker-b" }),
		).toEqual({ released: true });
		expect(
			service.releaseLock({ nodeId: "node-1", ownerId: "worker-b" }),
		).toEqual({ released: false });
	});

	it("lists active locks and reaps only expired leases", () => {
		const db = createDatabase();
		const service = createService(db);
		const t0 = Date.parse("2030-01-01T00:00:00.000Z");
		const now = (offsetMs: number) =>
			new Date(t0 + offsetMs).toISOString();

		service.claimLock({
			nodeId: "n-short",
			tableId: "t1",
			ownerId: "owner-a",
			ttlMs: 1_000,
			nowIso: now(0),
		});
		service.claimLock({
			nodeId: "n-long",
			tableId: "t2",
			ownerId: "owner-b",
			ttlMs: 10_000,
			nowIso: now(0),
		});

		expect(
			service
				.listActiveLocks({ nowIso: now(500) })
				.map((lock) => lock.nodeId),
		).toEqual(["n-short", "n-long"]);
		expect(
			service
				.listActiveLocks({ tableId: "t1", nowIso: now(500) })
				.map((lock) => lock.nodeId),
		).toEqual(["n-short"]);
		expect(
			service
				.listActiveLocks({ nowIso: now(1_000) })
				.map((lock) => lock.nodeId),
		).toEqual(["n-long"]);

		expect(service.reapExpiredLocks(now(1_000))).toBe(1);
		expect(
			service
				.listActiveLocks({ nowIso: now(1_000) })
				.map((lock) => lock.nodeId),
		).toEqual(["n-long"]);
		expect(service.reapExpiredLocks(now(1_000))).toBe(0);
	});

	it("keeps claimLock and claimTableLock dry runs read-only when an expired lease exists", () => {
		const db = createDatabase();
		const service = createService(db);
		const t0 = Date.parse("2030-01-01T00:00:00.000Z");
		const now = (offsetMs: number) =>
			new Date(t0 + offsetMs).toISOString();
		service.claimLock({
			nodeId: "node-expired",
			tableId: "table-1",
			ownerId: "worker-a",
			ttlMs: 1_000,
			nowIso: now(0),
		});
		const snapshot = () =>
			db
				.query<Record<string, unknown>, []>(
					"SELECT * FROM leases ORDER BY lease_id",
				)
				.all();
		const before = snapshot();
		expect(before).toHaveLength(1);
		expect(before[0]?.status).toBe("claimed");

		const dryLock = service.claimLock({
			nodeId: "node-expired",
			tableId: "table-1",
			ownerId: "worker-b",
			dryRun: true,
			nowIso: now(2_000),
		});
		expect(dryLock.ownerId).toBe("worker-b");
		expect(snapshot()).toEqual(before);

		const dryTableLock = service.claimTableLock({
			tableId: "table-1",
			ownerId: "worker-b",
			dryRun: true,
			nowIso: now(2_000),
		});
		expect(dryTableLock.ownerId).toBe("worker-b");
		expect(snapshot()).toEqual(before);
	});
});

describe("RowConcurrencyService versioned commits", () => {
	it("enforces optimistic version checks and writes no audit trace on conflict", () => {
		const db = createDatabase();
		const service = createService(db);
		const t0 = "2030-01-01T00:00:00.000Z";
		let mutations = 0;

		const first = service.commitWithVersionCheck({
			nodeId: "node-1",
			tableId: "table-1",
			expectedVersion: 0,
			actorId: "alice",
			op: "create",
			summary: { fields: ["title"] },
			nowIso: t0,
			mutate: () => {
				mutations += 1;
				return { ok: 1 };
			},
		});
		expect(first).toEqual({
			version: 1,
			seq: 1,
			op: "create",
			changedAt: t0,
			result: { ok: 1 },
			properties: ["*"],
			dryRun: false,
			occupancy: {
				mode: "advisory",
				dryRun: false,
				allowed: true,
				properties: ["*"],
				violations: [],
			},
		});
		expect(service.getNodeRevision("node-1")).toEqual({
			nodeId: "node-1",
			tableId: "table-1",
			version: 1,
			updatedBy: "alice",
			updatedAt: t0,
		});
		expect(service.getNodeRevision("missing-node")).toBeNull();
		expect(service.listRevisions("table-1")).toHaveLength(1);
		expect(service.listRevisions("table-2")).toHaveLength(0);

		const second = service.commitWithVersionCheck({
			nodeId: "node-1",
			tableId: "table-1",
			expectedVersion: 1,
			actorId: "bob",
			op: "update",
			nowIso: "2030-01-01T00:00:05.000Z",
			mutate: () => {
				mutations += 1;
				return "second";
			},
		});
		expect(second.version).toBe(2);
		expect(second.seq).toBe(2);
		expect(second.op).toBe("update");
		expect(second.result).toBe("second");

		const beforeLogCount = service.listChanges({ tableId: "table-1" }).length;
		const conflict = captureError(() =>
			service.commitWithVersionCheck({
				nodeId: "node-1",
				tableId: "table-1",
				expectedVersion: 1,
				actorId: "carol",
				nowIso: "2030-01-01T00:00:10.000Z",
				mutate: () => {
					mutations += 1;
					return "should-not-run";
				},
			}),
		);
		expect(conflict).toBeInstanceOf(ConcurrencyConflictError);
		const conflictError = conflict as ConcurrencyConflictError;
		expect(conflictError.code).toBe("CONCURRENCY_CONFLICT");
		expect(conflictError.nodeId).toBe("node-1");
		expect(conflictError.expectedVersion).toBe(1);
		expect(conflictError.currentVersion).toBe(2);
		expect(mutations).toBe(2);
		expect(service.listChanges({ tableId: "table-1" })).toHaveLength(
			beforeLogCount,
		);
		expect(service.getNodeRevision("node-1")?.version).toBe(2);

		const mutateFailure = captureError(() =>
			service.commitWithVersionCheck({
				nodeId: "node-2",
				tableId: "table-1",
				expectedVersion: 0,
				mutate: () => {
					throw new Error("boom");
				},
			}),
		);
		expect(mutateFailure).toBeInstanceOf(Error);
		expect((mutateFailure as Error).message).toBe("boom");
		expect(service.getNodeRevision("node-2")).toBeNull();
		expect(service.listChanges({ tableId: "table-1" })).toHaveLength(
			beforeLogCount,
		);
	});

	it("requires an unexpired lock owned by the committing worker when requested", () => {
		const db = createDatabase();
		const service = createService(db);
		const t0 = Date.parse("2030-01-01T00:00:00.000Z");
		const now = (offsetMs: number) =>
			new Date(t0 + offsetMs).toISOString();

		const unlocked = captureError(() =>
			service.commitWithVersionCheck({
				nodeId: "node-1",
				tableId: "table-1",
				requireLockByOwner: "worker-a",
				nowIso: now(0),
			}),
		);
		expect(unlocked).toBeInstanceOf(RowLockNotOwnedError);
		expect((unlocked as RowLockNotOwnedError).code).toBe(
			"ROW_LOCK_NOT_OWNED",
		);
		expect(service.getNodeRevision("node-1")).toBeNull();
		expect(service.listChanges()).toHaveLength(0);

		service.claimLock({
			nodeId: "node-1",
			tableId: "table-1",
			ownerId: "worker-a",
			ttlMs: 5_000,
			nowIso: now(0),
		});

		const otherOwner = captureError(() =>
			service.commitWithVersionCheck({
				nodeId: "node-1",
				tableId: "table-1",
				expectedVersion: 0,
				requireLockByOwner: "worker-b",
				nowIso: now(1_000),
			}),
		);
		expect(otherOwner).toBeInstanceOf(RowLockNotOwnedError);
		expect((otherOwner as RowLockNotOwnedError).nodeId).toBe("node-1");
		expect((otherOwner as RowLockNotOwnedError).ownerId).toBe("worker-b");
		expect(service.listChanges()).toHaveLength(0);

		const committed = service.commitWithVersionCheck({
			nodeId: "node-1",
			tableId: "table-1",
			expectedVersion: 0,
			actorId: "worker-a",
			requireLockByOwner: "worker-a",
			nowIso: now(2_000),
			mutate: () => "locked-write",
		});
		expect(committed.version).toBe(1);
		expect(committed.result).toBe("locked-write");

		const expired = captureError(() =>
			service.commitWithVersionCheck({
				nodeId: "node-1",
				tableId: "table-1",
				expectedVersion: 1,
				requireLockByOwner: "worker-a",
				nowIso: now(5_000),
			}),
		);
		expect(expired).toBeInstanceOf(RowLockNotOwnedError);
		expect(service.getNodeRevision("node-1")?.version).toBe(1);
	});
});

describe("RowConcurrencyService change log", () => {
	it("returns changes in ascending seq order with tableId, sinceSeq, and limit filters", () => {
		const db = createDatabase();
		const service = createService(db);
		const base = "2030-01-01T00:00:00.000Z";

		service.commitWithVersionCheck({
			nodeId: "n1",
			tableId: "t1",
			op: "create",
			actorId: "a",
			summary: { step: 1 },
			nowIso: base,
		});
		service.commitWithVersionCheck({
			nodeId: "n2",
			tableId: "t2",
			op: "create",
			actorId: "b",
			nowIso: base,
		});
		service.commitWithVersionCheck({
			nodeId: "n1",
			tableId: "t1",
			op: "update",
			actorId: "a",
			summary: { step: 2 },
			nowIso: base,
		});
		service.commitWithVersionCheck({
			nodeId: "n3",
			tableId: "t1",
			op: "delete",
			actorId: "c",
			nowIso: base,
		});

		const all = service.listChanges();
		expect(all.map((entry) => entry.seq)).toEqual([1, 2, 3, 4]);
		expect(all[0]).toMatchObject({
			seq: 1,
			tableId: "t1",
			nodeId: "n1",
			op: "create",
			version: 1,
			actorId: "a",
			changedAt: base,
			summary: { step: 1 },
		});
		expect(all[1]?.summary).toBeNull();

		const tableOne = service.listChanges({ tableId: "t1" });
		expect(tableOne.map((entry) => entry.seq)).toEqual([1, 3, 4]);
		expect(tableOne.every((entry) => entry.tableId === "t1")).toBe(true);

		expect(service.listChanges({ sinceSeq: 2 }).map((entry) => entry.seq)).toEqual(
			[3, 4],
		);
		expect(
			service
				.listChanges({ tableId: "t1", sinceSeq: 1 })
				.map((entry) => entry.seq),
		).toEqual([3, 4]);
		expect(service.listChanges({ limit: 2 }).map((entry) => entry.seq)).toEqual(
			[1, 2],
		);
		expect(
			service
				.listChanges({ sinceSeq: 1, limit: 1 })
				.map((entry) => entry.seq),
		).toEqual([2]);
	});

	it("defaults listChanges limit to 100 and caps explicit limits at 1000", () => {
		const db = createDatabase();
		const service = createService(db);
		const inserted = db.transaction(() => {
			for (let i = 0; i < 1005; i += 1) {
				db.run(
					`INSERT INTO node_change_log (
						table_id, node_id, op, version, actor_id, changed_at, summary_json
					 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
					[
						"table-1",
						`node-${i}`,
						"update",
						1,
						null,
						"2030-01-01T00:00:00.000Z",
						null,
					],
				);
			}
			return 1005;
		})();
		expect(inserted).toBe(1005);

		const defaults = service.listChanges({ tableId: "table-1" });
		expect(defaults).toHaveLength(100);
		expect(defaults[0]?.seq).toBe(1);
		expect(defaults[99]?.seq).toBe(100);

		const capped = service.listChanges({
			tableId: "table-1",
			limit: 5000,
		});
		expect(capped).toHaveLength(1000);
		expect(capped[999]?.seq).toBe(1000);
	});
});

describe("cross-connection SQLite WAL behavior", () => {
	it("detects stale CAS across connections and enforces cross-connection lock exclusion", () => {
		const directory = mkdtempSync(
			join(tmpdir(), "bun-graph-row-concurrency-"),
		);
		tempDirectories.push(directory);
		const databasePath = join(directory, "concurrency.sqlite");

		const connA = createDatabase(databasePath);
		configureSqliteDatabase(connA, databasePath);
		const connB = createDatabase(databasePath);
		configureSqliteDatabase(connB, databasePath);

		expect(
			connA
				.query<{ journal_mode: string }, []>("PRAGMA journal_mode")
				.get()?.journal_mode,
		).toBe("wal");
		expect(
			connB
				.query<{ journal_mode: string }, []>("PRAGMA journal_mode")
				.get()?.journal_mode,
		).toBe("wal");

		const serviceA = createService(connA);
		const serviceB = createService(connB);

		const first = serviceA.commitWithVersionCheck({
			nodeId: "shared-node",
			tableId: "table-1",
			expectedVersion: 0,
			actorId: "conn-a",
			op: "update",
			summary: { source: "conn-a" },
			mutate: () => "a-write",
		});
		expect(first.version).toBe(1);
		expect(first.result).toBe("a-write");

		const stale = captureError(() =>
			serviceB.commitWithVersionCheck({
				nodeId: "shared-node",
				tableId: "table-1",
				expectedVersion: 0,
				actorId: "conn-b",
				mutate: () => "b-write-stale",
			}),
		);
		expect(stale).toBeInstanceOf(ConcurrencyConflictError);
		expect((stale as ConcurrencyConflictError).expectedVersion).toBe(0);
		expect((stale as ConcurrencyConflictError).currentVersion).toBe(1);

		const retry = serviceB.commitWithVersionCheck({
			nodeId: "shared-node",
			tableId: "table-1",
			expectedVersion: 1,
			actorId: "conn-b",
			op: "update",
			summary: { source: "conn-b" },
			mutate: () => "b-write",
		});
		expect(retry.version).toBe(2);
		expect(retry.result).toBe("b-write");

		expect(serviceA.getNodeRevision("shared-node")?.version).toBe(2);
		expect(serviceA.listRevisions("table-1").map((row) => row.version)).toEqual(
			[2],
		);
		const changes = serviceA.listChanges({ tableId: "table-1" });
		expect(changes.map((entry) => entry.actorId)).toEqual([
			"conn-a",
			"conn-b",
		]);
		expect(changes.map((entry) => entry.version)).toEqual([1, 2]);
		expect(changes[0]?.seq).toBeLessThan(changes[1]?.seq ?? 0);

		const claimed = serviceA.claimLock({
			nodeId: "shared-node",
			tableId: "table-1",
			ownerId: "worker-a",
			ttlMs: 60_000,
			note: "conn-a",
		});
		expect(claimed.ownerId).toBe("worker-a");

		const collision = captureError(() =>
			serviceB.claimLock({
				nodeId: "shared-node",
				tableId: "table-1",
				ownerId: "worker-b",
				ttlMs: 60_000,
			}),
		);
		expect(collision).toBeInstanceOf(RowLockConflictError);
		const collisionError = collision as RowLockConflictError;
		expect(collisionError.code).toBe("ROW_LOCK_CONFLICT");
		expect(collisionError.holderOwnerId).toBe("worker-a");
		expect(collisionError.expiresAt).toBe(claimed.expiresAt);

		const unlockedOther = captureError(() =>
			serviceB.commitWithVersionCheck({
				nodeId: "shared-node",
				tableId: "table-1",
				requireLockByOwner: "worker-b",
				mutate: () => "should-not-write",
			}),
		);
		expect(unlockedOther).toBeInstanceOf(RowLockNotOwnedError);
		expect(serviceA.getNodeRevision("shared-node")?.version).toBe(2);

		const lockedCommit = serviceA.commitWithVersionCheck({
			nodeId: "shared-node",
			tableId: "table-1",
			expectedVersion: 2,
			actorId: "worker-a",
			requireLockByOwner: "worker-a",
			mutate: () => "locked-write",
		});
		expect(lockedCommit.version).toBe(3);
		expect(lockedCommit.result).toBe("locked-write");

		const heartbeat = serviceA.heartbeatLock({
			nodeId: "shared-node",
			ownerId: "worker-a",
			ttlMs: 90_000,
		});
		expect(heartbeat.ownerId).toBe("worker-a");

		const releaseError = captureError(() =>
			serviceB.releaseLock({
				nodeId: "shared-node",
				ownerId: "worker-b",
			}),
		);
		expect(releaseError).toBeInstanceOf(RowLockNotOwnedError);

		expect(
			serviceA.releaseLock({
				nodeId: "shared-node",
				ownerId: "worker-a",
			}),
		).toEqual({ released: true });

		const reacquired = serviceB.claimLock({
			nodeId: "shared-node",
			tableId: "table-1",
			ownerId: "worker-b",
			ttlMs: 30_000,
		});
		expect(reacquired.ownerId).toBe("worker-b");
	});
});

describe("ConcurrencyRoutes HTTP handler", () => {
	async function invoke(
		service: RowConcurrencyService,
		method: string,
		path: string,
		payload?: unknown,
	): Promise<{
		status: number;
		payload: Record<string, unknown>;
		cacheControl: string | null;
	}> {
		const requestUrl = `http://localhost${path}`;
		const request = new Request(requestUrl, {
			method,
			headers:
				payload === undefined
					? undefined
					: { "Content-Type": "application/json" },
			body: payload === undefined ? undefined : JSON.stringify(payload),
		});
		const response = await handleConcurrencyRoute(
			request,
			new URL(requestUrl),
			service,
		);
		expect(response).not.toBeNull();
		if (!response) {
			throw new Error("Expected route response");
		}
		return {
			status: response.status,
			payload: (await response.json()) as Record<string, unknown>,
			cacheControl: response.headers.get("Cache-Control"),
		};
	}

	it("serves lock lifecycle, revisions, changes, and conflict responses", async () => {
		const db = createDatabase();
		const service = createService(db);

		const emptyLocks = await invoke(
			service,
			"GET",
			"/api/concurrency/locks?tableId=table-1",
		);
		expect(emptyLocks.status).toBe(200);
		expect(emptyLocks.cacheControl).toBe("no-store");
		expect(emptyLocks.payload).toEqual({ success: true, data: [] });

		const claim = await invoke(service, "POST", "/api/concurrency/claim", {
			nodeId: "node-1",
			tableId: "table-1",
			ownerId: "worker-a",
			ttlMs: 30_000,
			note: "editing",
		});
		expect(claim.status).toBe(200);
		expect(claim.cacheControl).toBe("no-store");
		expect(claim.payload.success).toBe(true);
		expect(claim.payload.data).toMatchObject({
			nodeId: "node-1",
			tableId: "table-1",
			ownerId: "worker-a",
			note: "editing",
		});

		const conflict = await invoke(service, "POST", "/api/concurrency/claim", {
			nodeId: "node-1",
			tableId: "table-1",
			ownerId: "worker-b",
		});
		expect(conflict.status).toBe(409);
		expect(conflict.payload.success).toBe(false);
		expect(conflict.payload.code).toBe("ROW_LOCK_CONFLICT");
		expect(conflict.payload.details).toMatchObject({
			nodeId: "node-1",
			holderOwnerId: "worker-a",
		});

		const locks = await invoke(
			service,
			"GET",
			"/api/concurrency/locks?tableId=table-1",
		);
		expect(locks.status).toBe(200);
		const lockRows = locks.payload.data as Array<Record<string, unknown>>;
		expect(Array.isArray(lockRows)).toBe(true);
		expect(lockRows).toHaveLength(1);
		expect(lockRows[0]?.ownerId).toBe("worker-a");

		const wrongHeartbeat = await invoke(
			service,
			"POST",
			"/api/concurrency/heartbeat",
			{ nodeId: "node-1", ownerId: "worker-b" },
		);
		expect(wrongHeartbeat.status).toBe(409);
		expect(wrongHeartbeat.payload.code).toBe("ROW_LOCK_NOT_OWNED");

		const heartbeat = await invoke(
			service,
			"POST",
			"/api/concurrency/heartbeat",
			{ nodeId: "node-1", ownerId: "worker-a", ttlMs: 60_000 },
		);
		expect(heartbeat.status).toBe(200);
		expect(heartbeat.payload.success).toBe(true);

		const missing = await invoke(
			service,
			"GET",
			"/api/concurrency/revisions/node-1",
		);
		expect(missing.status).toBe(404);
		expect(missing.payload.success).toBe(false);
		expect(missing.payload.code).toBe("NOT_FOUND");

		const commit = await invoke(service, "POST", "/api/concurrency/commit", {
			nodeId: "node-1",
			tableId: "table-1",
			expectedVersion: 0,
			actorId: "worker-a",
			op: "update",
			summary: { title: "hello" },
			requireLockByOwner: "worker-a",
		});
		expect(commit.status).toBe(200);
		expect(commit.payload.data).toMatchObject({
			version: 1,
			seq: 1,
			op: "update",
		});

		const revision = await invoke(
			service,
			"GET",
			"/api/concurrency/revisions/node-1",
		);
		expect(revision.status).toBe(200);
		expect(revision.payload.data).toMatchObject({
			nodeId: "node-1",
			tableId: "table-1",
			version: 1,
			updatedBy: "worker-a",
		});

		const stale = await invoke(service, "POST", "/api/concurrency/commit", {
			nodeId: "node-1",
			tableId: "table-1",
			expectedVersion: 0,
			actorId: "worker-a",
		});
		expect(stale.status).toBe(409);
		expect(stale.payload.success).toBe(false);
		expect(stale.payload.code).toBe("CONCURRENCY_CONFLICT");
		expect(stale.payload.details).toMatchObject({
			nodeId: "node-1",
			expectedVersion: 0,
			currentVersion: 1,
		});

		const lockNotOwned = await invoke(
			service,
			"POST",
			"/api/concurrency/commit",
			{
				nodeId: "node-1",
				tableId: "table-1",
				expectedVersion: 1,
				requireLockByOwner: "worker-b",
			},
		);
		expect(lockNotOwned.status).toBe(409);
		expect(lockNotOwned.payload.code).toBe("ROW_LOCK_NOT_OWNED");

		const changes = await invoke(
			service,
			"GET",
			"/api/concurrency/changes?tableId=table-1&sinceSeq=0&limit=10",
		);
		expect(changes.status).toBe(200);
		expect(changes.payload.success).toBe(true);
		const changeRows = changes.payload.data as Array<
			Record<string, unknown>
		>;
		expect(changeRows).toHaveLength(1);
		expect(changeRows[0]).toMatchObject({
			seq: 1,
			tableId: "table-1",
			nodeId: "node-1",
			op: "update",
			version: 1,
			actorId: "worker-a",
			summary: { title: "hello" },
		});

		const wrongRelease = await invoke(
			service,
			"POST",
			"/api/concurrency/release",
			{ nodeId: "node-1", ownerId: "worker-b" },
		);
		expect(wrongRelease.status).toBe(409);
		expect(wrongRelease.payload.code).toBe("ROW_LOCK_NOT_OWNED");

		const release = await invoke(
			service,
			"POST",
			"/api/concurrency/release",
			{ nodeId: "node-1", ownerId: "worker-a" },
		);
		expect(release.status).toBe(200);
		expect(release.payload).toEqual({
			success: true,
			data: { released: true },
		});
	});

	it("returns validation errors and ignores unrelated routes", async () => {
		const db = createDatabase();
		const service = createService(db);

		const invalidJson = new Request("http://localhost/api/concurrency/claim", {
			method: "POST",
			body: "{",
		});
		const invalidJsonResponse = await handleConcurrencyRoute(
			invalidJson,
			new URL(invalidJson.url),
			service,
		);
		expect(invalidJsonResponse?.status).toBe(400);
		const invalidJsonBody = (await invalidJsonResponse?.json()) as Record<
			string,
			unknown
		>;
		expect(invalidJsonBody.code).toBe("VALIDATION_ERROR");

		const missingFields = await invoke(
			service,
			"POST",
			"/api/concurrency/claim",
			{ nodeId: "node-1" },
		);
		expect(missingFields.status).toBe(400);
		expect(missingFields.payload.code).toBe("VALIDATION_ERROR");

		const badTtl = await invoke(service, "POST", "/api/concurrency/claim", {
			nodeId: "node-1",
			tableId: "table-1",
			ownerId: "worker-a",
			ttlMs: 0,
		});
		expect(badTtl.status).toBe(400);
		expect(badTtl.payload.code).toBe("VALIDATION_ERROR");

		const unrelatedRequest = new Request("http://localhost/api/other");
		const unrelated = await handleConcurrencyRoute(
			unrelatedRequest,
			new URL(unrelatedRequest.url),
			service,
		);
		expect(unrelated).toBeNull();

		const dbRequestUrl = "http://localhost/api/concurrency/locks";
		const dbRequest = new Request(dbRequestUrl);
		const dbResponse = await handleConcurrencyRoute(
			dbRequest,
			new URL(dbRequestUrl),
			db,
		);
		expect(dbResponse?.status).toBe(200);
	});
});
