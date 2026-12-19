import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";

const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_CHANGE_LIMIT = 100;
const MAX_CHANGE_LIMIT = 1000;
const DEFAULT_CHANGE_OP = "update";

const SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS node_revisions (
  node_id TEXT PRIMARY KEY,
  table_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);`,
	`CREATE INDEX IF NOT EXISTS idx_node_revisions_table ON node_revisions(table_id);`,
	`CREATE TABLE IF NOT EXISTS node_locks (
  node_id TEXT PRIMARY KEY,
  table_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  note TEXT
);`,
	`CREATE INDEX IF NOT EXISTS idx_node_locks_table_expires ON node_locks(table_id, expires_at);`,
	`CREATE TABLE IF NOT EXISTS node_change_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  table_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  op TEXT NOT NULL,
  version INTEGER NOT NULL,
  actor_id TEXT,
  changed_at TEXT NOT NULL,
  summary_json TEXT
);`,
	`CREATE INDEX IF NOT EXISTS idx_node_change_log_table_seq ON node_change_log(table_id, seq);`,
] as const;

export class ConcurrencyConflictError extends Error {
	readonly code = "CONCURRENCY_CONFLICT" as const;
	readonly nodeId: string;
	readonly expectedVersion: number;
	readonly currentVersion: number;

	constructor(
		nodeId: string,
		expectedVersion: number,
		currentVersion: number,
	) {
		super(
			`Version conflict for node '${nodeId}': expected ${expectedVersion}, current ${currentVersion}`,
		);
		this.name = "ConcurrencyConflictError";
		this.nodeId = nodeId;
		this.expectedVersion = expectedVersion;
		this.currentVersion = currentVersion;
	}
}

export class RowLockConflictError extends Error {
	readonly code = "ROW_LOCK_CONFLICT" as const;
	readonly nodeId: string;
	readonly holderOwnerId: string;
	readonly expiresAt: string;

	constructor(
		nodeId: string,
		holderOwnerId: string,
		expiresAt: string,
	) {
		super(
			`Row '${nodeId}' is locked by '${holderOwnerId}' until ${expiresAt}`,
		);
		this.name = "RowLockConflictError";
		this.nodeId = nodeId;
		this.holderOwnerId = holderOwnerId;
		this.expiresAt = expiresAt;
	}
}

export class RowLockNotOwnedError extends Error {
	readonly code = "ROW_LOCK_NOT_OWNED" as const;
	readonly nodeId: string;
	readonly ownerId: string;

	constructor(nodeId: string, ownerId: string) {
		super(`Row lock for '${nodeId}' is not owned by '${ownerId}'`);
		this.name = "RowLockNotOwnedError";
		this.nodeId = nodeId;
		this.ownerId = ownerId;
	}
}

export interface NodeRevisionRecord {
	nodeId: string;
	tableId: string;
	version: number;
	updatedBy: string | null;
	updatedAt: string;
}

export interface RowLockRecord {
	nodeId: string;
	tableId: string;
	ownerId: string;
	acquiredAt: string;
	expiresAt: string;
	note: string | null;
}

export interface NodeChangeEntry {
	seq: number;
	tableId: string;
	nodeId: string;
	op: string;
	version: number;
	actorId: string | null;
	changedAt: string;
	summary: Record<string, unknown> | null;
}

export interface ClaimLockInput {
	nodeId: string;
	tableId: string;
	ownerId: string;
	ttlMs?: number;
	note?: string;
	nowIso?: string;
}

export interface HeartbeatLockInput {
	nodeId: string;
	ownerId: string;
	ttlMs?: number;
	nowIso?: string;
}

export interface CommitWithVersionCheckInput<T> {
	nodeId: string;
	tableId: string;
	expectedVersion?: number;
	actorId?: string;
	op?: string;
	summary?: Record<string, unknown>;
	requireLockByOwner?: string;
	nowIso?: string;
	mutate?: () => T;
}

export interface CommitWithVersionCheckResult<T> {
	version: number;
	seq: number;
	op: string;
	changedAt: string;
	result: T;
}

interface NodeRevisionRow {
	node_id: string;
	table_id: string;
	version: number | bigint;
	updated_by: string | null;
	updated_at: string;
}

interface NodeLockRow {
	node_id: string;
	table_id: string;
	owner_id: string;
	acquired_at: string;
	expires_at: string;
	note: string | null;
}

interface NodeChangeLogRow {
	seq: number | bigint;
	table_id: string;
	node_id: string;
	op: string;
	version: number | bigint;
	actor_id: string | null;
	changed_at: string;
	summary_json: string | null;
}

function requireIdentifier(value: string, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new RangeError(`${field} must be a non-empty string`);
	}
	return value;
}

function resolveTtlMs(ttlMs: number | undefined): number {
	if (ttlMs === undefined) {
		return DEFAULT_LOCK_TTL_MS;
	}
	if (
		typeof ttlMs !== "number" ||
		!Number.isFinite(ttlMs) ||
		!Number.isInteger(ttlMs) ||
		ttlMs <= 0
	) {
		throw new RangeError("ttlMs must be a positive integer");
	}
	return ttlMs;
}

function resolveNow(nowIso?: string): { nowIso: string; nowMs: number } {
	if (nowIso === undefined) {
		const now = new Date();
		return { nowIso: now.toISOString(), nowMs: now.getTime() };
	}
	const nowMs = Date.parse(nowIso);
	if (Number.isNaN(nowMs)) {
		throw new RangeError(`Invalid nowIso timestamp: ${nowIso}`);
	}
	return { nowIso, nowMs };
}

function isLockExpired(expiresAt: string, nowMs: number): boolean {
	const expiresMs = Date.parse(expiresAt);
	return Number.isNaN(expiresMs) || expiresMs <= nowMs;
}

function resolveChangeLimit(limit: number | undefined): number {
	if (limit === undefined) {
		return DEFAULT_CHANGE_LIMIT;
	}
	if (typeof limit !== "number" || !Number.isFinite(limit)) {
		throw new RangeError("limit must be a finite number");
	}
	return Math.min(MAX_CHANGE_LIMIT, Math.max(0, Math.trunc(limit)));
}

function parseSummaryJson(raw: string | null): Record<string, unknown> | null {
	if (raw === null || raw.length === 0) {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
	}
}

function toRevisionRecord(row: NodeRevisionRow): NodeRevisionRecord {
	return {
		nodeId: row.node_id,
		tableId: row.table_id,
		version: Number(row.version),
		updatedBy: row.updated_by,
		updatedAt: row.updated_at,
	};
}

function toLockRecord(row: NodeLockRow): RowLockRecord {
	return {
		nodeId: row.node_id,
		tableId: row.table_id,
		ownerId: row.owner_id,
		acquiredAt: row.acquired_at,
		expiresAt: row.expires_at,
		note: row.note,
	};
}

function toChangeEntry(row: NodeChangeLogRow): NodeChangeEntry {
	return {
		seq: Number(row.seq),
		tableId: row.table_id,
		nodeId: row.node_id,
		op: row.op,
		version: Number(row.version),
		actorId: row.actor_id,
		changedAt: row.changed_at,
		summary: parseSummaryJson(row.summary_json),
	};
}

/**
 * Portable additive row-level concurrency layer built exclusively on the
 * `ISqliteDatabase` port (Node 26 `node:sqlite`, `sql.js`, Cloudflare DO SQLite).
 *
 * It never alters existing `nodes` DDL; instead it adds optimistic version
 * tracking (`node_revisions`), time-bounded advisory row leases (`node_locks`),
 * and an append-only change ledger (`node_change_log`).
 */
export class RowConcurrencyService {
	private schemaReady = false;

	private readonly db: ISqliteDatabase;

	constructor(db: ISqliteDatabase) {
		this.db = db;
	}

	ensureSchema(): void {
		if (this.schemaReady) {
			return;
		}
		this.db.transaction(() => {
			for (const statement of SCHEMA_STATEMENTS) {
				this.db.exec(statement);
			}
		})();
		this.schemaReady = true;
	}

	getNodeRevision(nodeId: string): NodeRevisionRecord | null {
		this.ensureSchema();
		const row = this.db
			.query<NodeRevisionRow, [string]>(
				`SELECT node_id, table_id, version, updated_by, updated_at
				 FROM node_revisions
				 WHERE node_id = ?`,
			)
			.get(nodeId);
		return row ? toRevisionRecord(row) : null;
	}

	listRevisions(tableId: string): NodeRevisionRecord[] {
		this.ensureSchema();
		return this.db
			.query<NodeRevisionRow, [string]>(
				`SELECT node_id, table_id, version, updated_by, updated_at
				 FROM node_revisions
				 WHERE table_id = ?
				 ORDER BY node_id ASC`,
			)
			.all(tableId)
			.map(toRevisionRecord);
	}

	reapExpiredLocks(nowIso?: string): number {
		this.ensureSchema();
		const { nowMs } = resolveNow(nowIso);
		return this.db.transaction(() => {
			const rows = this.db
				.query<Pick<NodeLockRow, "node_id" | "expires_at">, []>(
					`SELECT node_id, expires_at FROM node_locks`,
				)
				.all();
			let reaped = 0;
			for (const row of rows) {
				if (!isLockExpired(row.expires_at, nowMs)) {
					continue;
				}
				this.db.run(`DELETE FROM node_locks WHERE node_id = ?`, [
					row.node_id,
				]);
				reaped += 1;
			}
			return reaped;
		})();
	}

	claimLock(input: ClaimLockInput): RowLockRecord {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const tableId = requireIdentifier(input.tableId, "tableId");
		const ownerId = requireIdentifier(input.ownerId, "ownerId");
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();

		return this.db.transaction(() => {
			const existing = this.db
				.query<NodeLockRow, [string]>(
					`SELECT node_id, table_id, owner_id, acquired_at, expires_at, note
					 FROM node_locks
					 WHERE node_id = ?`,
				)
				.get(nodeId);

			if (
				existing &&
				!isLockExpired(existing.expires_at, nowMs) &&
				existing.owner_id !== ownerId
			) {
				throw new RowLockConflictError(
					nodeId,
					existing.owner_id,
					existing.expires_at,
				);
			}

			const note =
				input.note !== undefined
					? input.note
					: existing && existing.owner_id === ownerId
						? existing.note
						: null;

			this.db.run(
				`INSERT INTO node_locks (
					node_id, table_id, owner_id, acquired_at, expires_at, note
				 ) VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(node_id) DO UPDATE SET
					table_id = excluded.table_id,
					owner_id = excluded.owner_id,
					acquired_at = excluded.acquired_at,
					expires_at = excluded.expires_at,
					note = excluded.note`,
				[nodeId, tableId, ownerId, nowIso, expiresAt, note],
			);

			return {
				nodeId,
				tableId,
				ownerId,
				acquiredAt: nowIso,
				expiresAt,
				note,
			};
		})();
	}

	heartbeatLock(input: HeartbeatLockInput): RowLockRecord {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const ownerId = requireIdentifier(input.ownerId, "ownerId");
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();

		return this.db.transaction(() => {
			const existing = this.db
				.query<NodeLockRow, [string]>(
					`SELECT node_id, table_id, owner_id, acquired_at, expires_at, note
					 FROM node_locks
					 WHERE node_id = ?`,
				)
				.get(nodeId);

			if (
				!existing ||
				existing.owner_id !== ownerId ||
				isLockExpired(existing.expires_at, nowMs)
			) {
				throw new RowLockNotOwnedError(nodeId, ownerId);
			}

			this.db.run(
				`UPDATE node_locks
				 SET expires_at = ?
				 WHERE node_id = ? AND owner_id = ?`,
				[expiresAt, nodeId, ownerId],
			);

			return {
				nodeId: existing.node_id,
				tableId: existing.table_id,
				ownerId: existing.owner_id,
				acquiredAt: existing.acquired_at,
				expiresAt,
				note: existing.note,
			};
		})();
	}

	releaseLock(input: { nodeId: string; ownerId: string }): {
		released: boolean;
	} {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const ownerId = requireIdentifier(input.ownerId, "ownerId");

		return this.db.transaction(() => {
			const existing = this.db
				.query<Pick<NodeLockRow, "owner_id">, [string]>(
					`SELECT owner_id FROM node_locks WHERE node_id = ?`,
				)
				.get(nodeId);
			if (!existing) {
				return { released: false };
			}
			if (existing.owner_id !== ownerId) {
				throw new RowLockNotOwnedError(nodeId, ownerId);
			}
			this.db.run(
				`DELETE FROM node_locks WHERE node_id = ? AND owner_id = ?`,
				[nodeId, ownerId],
			);
			return { released: true };
		})();
	}

	listActiveLocks(
		options: { tableId?: string; nowIso?: string } = {},
	): RowLockRecord[] {
		this.ensureSchema();
		const { nowMs } = resolveNow(options.nowIso);
		const tableId = options.tableId;
		const rows = tableId
			? this.db
					.query<NodeLockRow, [string]>(
						`SELECT node_id, table_id, owner_id, acquired_at, expires_at, note
						 FROM node_locks
						 WHERE table_id = ?
						 ORDER BY expires_at ASC, node_id ASC`,
					)
					.all(tableId)
			: this.db
					.query<NodeLockRow, []>(
						`SELECT node_id, table_id, owner_id, acquired_at, expires_at, note
						 FROM node_locks
						 ORDER BY expires_at ASC, node_id ASC`,
					)
					.all();
		return rows
			.filter((row) => !isLockExpired(row.expires_at, nowMs))
			.map(toLockRecord);
	}

	commitWithVersionCheck<T>(
		input: CommitWithVersionCheckInput<T>,
	): CommitWithVersionCheckResult<T> {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const tableId = requireIdentifier(input.tableId, "tableId");
		const expectedVersion = input.expectedVersion;
		if (
			expectedVersion !== undefined &&
			(typeof expectedVersion !== "number" ||
				!Number.isInteger(expectedVersion) ||
				expectedVersion < 0)
		) {
			throw new RangeError(
				"expectedVersion must be a non-negative integer",
			);
		}
		const requireLockByOwner =
			input.requireLockByOwner !== undefined
				? requireIdentifier(
						input.requireLockByOwner,
						"requireLockByOwner",
					)
				: undefined;
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const op =
			typeof input.op === "string" && input.op.trim().length > 0
				? input.op.trim()
				: DEFAULT_CHANGE_OP;
		const actorId = input.actorId ?? null;
		let summaryJson: string | null = null;
		if (input.summary !== undefined) {
			const serialized = JSON.stringify(input.summary);
			summaryJson = serialized === undefined ? null : serialized;
		}

		return this.db.transaction(() => {
			if (requireLockByOwner !== undefined) {
				const lock = this.db
					.query<Pick<NodeLockRow, "owner_id" | "expires_at">, [string]>(
						`SELECT owner_id, expires_at
						 FROM node_locks
						 WHERE node_id = ?`,
					)
					.get(nodeId);
				if (
					!lock ||
					lock.owner_id !== requireLockByOwner ||
					isLockExpired(lock.expires_at, nowMs)
				) {
					throw new RowLockNotOwnedError(nodeId, requireLockByOwner);
				}
			}

			const revisionRow = this.db
				.query<Pick<NodeRevisionRow, "version">, [string]>(
					`SELECT version FROM node_revisions WHERE node_id = ?`,
				)
				.get(nodeId);
			const currentVersion = revisionRow ? Number(revisionRow.version) : 0;

			if (
				expectedVersion !== undefined &&
				expectedVersion !== currentVersion
			) {
				throw new ConcurrencyConflictError(
					nodeId,
					expectedVersion,
					currentVersion,
				);
			}

			const result = input.mutate ? input.mutate() : (undefined as T);

			const nextVersion = currentVersion + 1;
			this.db.run(
				`INSERT INTO node_revisions (
					node_id, table_id, version, updated_by, updated_at
				 ) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(node_id) DO UPDATE SET
					table_id = excluded.table_id,
					version = excluded.version,
					updated_by = excluded.updated_by,
					updated_at = excluded.updated_at`,
				[nodeId, tableId, nextVersion, actorId, nowIso],
			);

			const logResult = this.db.run(
				`INSERT INTO node_change_log (
					table_id, node_id, op, version, actor_id, changed_at, summary_json
				 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[tableId, nodeId, op, nextVersion, actorId, nowIso, summaryJson],
			);

			return {
				version: nextVersion,
				seq: Number(logResult.lastInsertRowid),
				op,
				changedAt: nowIso,
				result,
			};
		})();
	}

	listChanges(
		options: {
			tableId?: string;
			sinceSeq?: number;
			limit?: number;
		} = {},
	): NodeChangeEntry[] {
		this.ensureSchema();
		const conditions: string[] = [];
		const params: Array<string | number> = [];
		const tableId = options.tableId;
		if (tableId) {
			conditions.push("table_id = ?");
			params.push(tableId);
		}
		if (options.sinceSeq !== undefined) {
			if (
				typeof options.sinceSeq !== "number" ||
				!Number.isFinite(options.sinceSeq)
			) {
				throw new RangeError("sinceSeq must be a finite number");
			}
			conditions.push("seq > ?");
			params.push(Math.trunc(options.sinceSeq));
		}
		const limit = resolveChangeLimit(options.limit);
		if (limit <= 0) {
			return [];
		}
		params.push(limit);
		const whereClause =
			conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
		return this.db
			.query<NodeChangeLogRow, Array<string | number>>(
				`SELECT seq, table_id, node_id, op, version, actor_id, changed_at, summary_json
				 FROM node_change_log
				 ${whereClause}
				 ORDER BY seq ASC
				 LIMIT ?`,
			)
			.all(...params)
			.map(toChangeEntry);
	}
}
