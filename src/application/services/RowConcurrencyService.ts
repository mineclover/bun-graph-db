import {
	createTableLockScope,
	createTableRowScope,
	type Scope,
} from "@/application/occupancy/core/index.js";
import {
	buildOccupancyReport,
	DEFAULT_OCCUPANCY_MODE,
	isOccupancyMode,
	normalizePropertyScope,
	type OccupancyInspector,
	type OccupancyMode,
	type OccupancyReport,
	type OccupancyViolation,
	OccupancyViolationError,
	resolveOccupancyMode,
	WILDCARD_PROPERTY,
} from "@/application/services/OccupancyPolicy.js";
import {
	SILENT_WORKSPACE_EVENTS,
	type WorkspaceEventSink,
} from "@/application/services/WorkspaceEvents.js";
import { TableKeyResolver } from "@/application/services/TableKeyResolver.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";

const DEFAULT_LOCK_TTL_MS = 30_000;
const DEFAULT_CHANGE_LIMIT = 100;
const MAX_CHANGE_LIMIT = 1000;
const DEFAULT_CHANGE_OP = "update";

const PROPERTY_REVISION_TABLE = "node_property_revisions";

const PROPERTY_REVISION_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS ${PROPERTY_REVISION_TABLE} (
  node_id TEXT NOT NULL,
  property_key TEXT NOT NULL,
  table_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (node_id, property_key)
);`,
] as const;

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
	/** For a property-scoped write: the scoped properties changed after `expectedVersion`. */
	readonly conflictingProperties: string[] | null;

	constructor(
		nodeId: string,
		expectedVersion: number,
		currentVersion: number,
		conflictingProperties: string[] | null = null,
	) {
		const scopeText =
			conflictingProperties && conflictingProperties.length > 0
				? ` (changed: ${conflictingProperties.join(", ")})`
				: "";
		super(
			`Version conflict for node '${nodeId}': expected ${expectedVersion}, current ${currentVersion}${scopeText}`,
		);
		this.name = "ConcurrencyConflictError";
		this.nodeId = nodeId;
		this.expectedVersion = expectedVersion;
		this.currentVersion = currentVersion;
		this.conflictingProperties = conflictingProperties;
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

/** Per-call occupancy controls accepted by every guarded write. */
export interface OccupancyControls {
	/** Tightens the service mode for this call; it can never relax `enforce`. */
	occupancy?: OccupancyMode;
	/** Runs every check and returns the same outcome without persisting anything. */
	dryRun?: boolean;
}

export interface ClaimLockInput extends OccupancyControls {
	nodeId: string;
	tableId: string;
	ownerId: string;
	ttlMs?: number;
	note?: string;
	nowIso?: string;
}

export interface ClaimLockResult extends RowLockRecord {
	occupancy: OccupancyReport;
}

export interface CheckOccupancyInput {
	nodeId: string;
	tableId: string;
	actorId?: string;
	properties?: string[];
	occupancy?: OccupancyMode;
	nowIso?: string;
}

export interface RowConcurrencyServiceOptions {
	/** Service-wide floor for the occupancy policy. Defaults to `advisory`. */
	occupancyMode?: OccupancyMode;
	/** Additional occupancy source, such as agent workspace property claims. */
	occupancyInspector?: OccupancyInspector;
	/** Receives lock and revision events once their transaction commits. */
	events?: WorkspaceEventSink;
}

export interface HeartbeatLockInput {
	nodeId: string;
	ownerId: string;
	ttlMs?: number;
	nowIso?: string;
}

export interface CommitWithVersionCheckInput<T> extends OccupancyControls {
	nodeId: string;
	tableId: string;
	/**
	 * Properties this write touches; omitted means the whole node. With a property
	 * scope, `expectedVersion` only conflicts when one of these properties (or the
	 * whole node) was written after that version.
	 */
	properties?: string[];
	expectedVersion?: number;
	actorId?: string;
	op?: string;
	summary?: Record<string, unknown>;
	requireLockByOwner?: string;
	nowIso?: string;
	mutate?: () => T;
}

export interface CommitWithVersionCheckResult<T> {
	/** The committed version, or the version a dry run would commit. */
	version: number;
	/** Change-log sequence; `null` for a dry run. */
	seq: number | null;
	op: string;
	changedAt: string;
	/** `mutate`'s return value; `undefined` for a dry run, which never calls it. */
	result: T | undefined;
	properties: string[];
	dryRun: boolean;
	occupancy: OccupancyReport;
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

	private readonly tableKeys: TableKeyResolver;

	private readonly occupancyMode: OccupancyMode;

	private readonly occupancyInspector: OccupancyInspector | null;

	private readonly events: WorkspaceEventSink;

	constructor(db: ISqliteDatabase, options: RowConcurrencyServiceOptions = {}) {
		this.db = db;
		this.tableKeys = new TableKeyResolver(db);
		const mode = options.occupancyMode ?? DEFAULT_OCCUPANCY_MODE;
		if (!isOccupancyMode(mode)) {
			throw new RangeError("occupancyMode must be 'advisory' or 'enforce'");
		}
		this.occupancyMode = mode;
		this.occupancyInspector = options.occupancyInspector ?? null;
		this.events = options.events ?? SILENT_WORKSPACE_EVENTS;
	}

	/** Where this service publishes; services layered on it publish there too. */
	getEventSink(): WorkspaceEventSink {
		return this.events;
	}

	/** The service-wide occupancy floor. */
	getOccupancyMode(): OccupancyMode {
		return this.occupancyMode;
	}

	/**
	 * Resolves hub path metadata for a row-lock event when the locked node
	 * belongs to a registered hub space. Non-hub tables produce no extras.
	 */
	private lockEventPathExtras(
		tableId: string | null,
		nodeId: string,
	): {
		path?: string;
		scope?: "subtree";
		metadata?: Record<string, unknown>;
	} {
		if (tableId === null) return {};
		try {
			const row = this.db
				.query<{ content: string }, [string, string]>(
					`SELECT n.content AS content
					 FROM nodes n
					 JOIN hub_spaces hs ON hs.table_id = n.table_id
					 WHERE CAST(hs.table_id AS TEXT) = ?
					   AND CAST(n.id AS TEXT) = ?
					 LIMIT 1`,
				)
				.get(tableId, nodeId);
			if (!row) return {};
			return {
				path: row.content,
				scope: "subtree",
				metadata: { path: row.content, scope: "subtree" },
			};
		} catch {
			return {};
		}
	}

	ensureSchema(): void {
		if (this.schemaReady) {
			return;
		}
		this.db.transaction(() => {
			for (const statement of SCHEMA_STATEMENTS) {
				this.db.exec(statement);
			}
			const propertyRevisionsExisted = this.db
				.query<{ name: string }, [string]>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
				)
				.get(PROPERTY_REVISION_TABLE);
			for (const statement of PROPERTY_REVISION_STATEMENTS) {
				this.db.exec(statement);
			}
			if (!propertyRevisionsExisted) {
				// History written before property tracking was whole-node writes.
				this.db.run(
					`INSERT OR IGNORE INTO ${PROPERTY_REVISION_TABLE} (
						node_id, property_key, table_id, version, updated_at
					 )
					 SELECT node_id, ?, table_id, version, updated_at FROM node_revisions`,
					[WILDCARD_PROPERTY],
				);
			}
			this.migrateTableKeys();
		})();
		this.schemaReady = true;
	}

	/**
	 * Moves stored revision, property revision, lock, and change-log table keys
	 * to the canonical numeric table id. Idempotent: canonical keys are left
	 * untouched.
	 */
	private migrateTableKeys(): void {
		const tables = [
			"node_revisions",
			PROPERTY_REVISION_TABLE,
			"node_locks",
			"node_change_log",
		];
		for (const table of tables) {
			const rows = this.db
				.query<{ table_id: string }, []>(
					`SELECT DISTINCT table_id FROM ${table}`,
				)
				.all();
			for (const row of rows) {
				const canonical = this.tableKeys.resolve(row.table_id);
				if (canonical !== row.table_id) {
					this.db.run(
						`UPDATE ${table} SET table_id = ? WHERE table_id = ?`,
						[canonical, row.table_id],
					);
				}
			}
		}
	}

	/**
	 * Live occupancy by others over a write scope: whole-node row locks held by a
	 * different owner (unless `includeRowLocks` is false) plus whatever the
	 * configured inspector reports, such as workspace property claims.
	 */
	private collectViolations(
		scope: {
			tableId: string;
			nodeId: string;
			actorId: string | null;
			properties: string[];
			coreScope: Scope;
			nowIso: string;
			nowMs: number;
		},
		includeRowLocks: boolean,
	): OccupancyViolation[] {
		const violations: OccupancyViolation[] = [];
		if (includeRowLocks) {
			const lock = this.db
				.query<NodeLockRow, [string]>(
					`SELECT node_id, table_id, owner_id, acquired_at, expires_at, note
					 FROM node_locks
					 WHERE node_id = ?`,
				)
				.get(scope.nodeId);
			if (
				lock &&
				!isLockExpired(lock.expires_at, scope.nowMs) &&
				lock.owner_id !== scope.actorId
			) {
				violations.push({
					kind: "row-lock",
					tableId: lock.table_id,
					nodeId: lock.node_id,
					holderId: lock.owner_id,
					holderClaimId: null,
					holderPlanId: null,
					overlappingProperties: [...scope.properties],
					notice: lock.note,
					expiresAt: lock.expires_at,
				});
			}
		}
		if (this.occupancyInspector) {
			violations.push(
				...this.occupancyInspector.findViolations({
					tableId: scope.tableId,
					nodeId: scope.nodeId,
					actorId: scope.actorId,
					properties: scope.properties,
					scope: scope.coreScope,
					nowIso: scope.nowIso,
				}),
			);
		}
		return violations;
	}

	/** Builds the report for a write and throws when the effective mode blocks it. */
	private applyOccupancyPolicy(
		requested: OccupancyMode | undefined,
		dryRun: boolean,
		properties: string[],
		violations: OccupancyViolation[],
	): OccupancyReport {
		const report = buildOccupancyReport({
			mode: resolveOccupancyMode(this.occupancyMode, requested),
			dryRun,
			properties,
			violations,
		});
		if (!report.allowed) {
			throw new OccupancyViolationError(report);
		}
		return report;
	}

	/**
	 * Preflight for any write: reports the occupancy a write by `actorId` over
	 * `properties` would run into, and whether the effective mode allows it.
	 * Never throws for violations and never writes.
	 */
	checkOccupancy(input: CheckOccupancyInput): OccupancyReport {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const tableId = this.tableKeys.resolve(
			requireIdentifier(input.tableId, "tableId"),
		);
		const actorId =
			input.actorId !== undefined
				? requireIdentifier(input.actorId, "actorId")
				: null;
		const properties = normalizePropertyScope(input.properties);
		const coreScope = createTableRowScope(tableId, nodeId, properties);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		return buildOccupancyReport({
			mode: resolveOccupancyMode(this.occupancyMode, input.occupancy),
			dryRun: true,
			properties,
			violations: this.collectViolations(
				{
					tableId,
					nodeId,
					actorId,
					properties,
					coreScope,
					nowIso,
					nowMs,
				},
				true,
			),
		});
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
		const canonicalTableId = this.tableKeys.resolve(tableId);
		return this.db
			.query<NodeRevisionRow, [string]>(
				`SELECT node_id, table_id, version, updated_by, updated_at
				 FROM node_revisions
				 WHERE table_id = ?
				 ORDER BY node_id ASC`,
			)
			.all(canonicalTableId)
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

	/**
	 * Acquires a whole-node lease. A live lease held by another owner always
	 * conflicts; other occupancy on the node (such as workspace property claims)
	 * follows the occupancy policy.
	 */
	claimLock(input: ClaimLockInput): ClaimLockResult {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const tableId = this.tableKeys.resolve(
			requireIdentifier(input.tableId, "tableId"),
		);
		const ownerId = requireIdentifier(input.ownerId, "ownerId");
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();
		const dryRun = input.dryRun === true;
		const properties = [WILDCARD_PROPERTY];
		const coreScope = createTableLockScope(tableId, [nodeId]);

		return this.events.atomically(this.db.transaction(() => {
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

			const occupancy = this.applyOccupancyPolicy(
				input.occupancy,
				dryRun,
				properties,
				this.collectViolations(
					{
						tableId,
						nodeId,
						actorId: ownerId,
						properties,
						coreScope,
						nowIso,
						nowMs,
					},
					false,
				),
			);

			const note =
				input.note !== undefined
					? input.note
					: existing && existing.owner_id === ownerId
						? existing.note
						: null;

			const lock: ClaimLockResult = {
				nodeId,
				tableId,
				ownerId,
				acquiredAt: nowIso,
				expiresAt,
				note,
				occupancy,
			};
			if (dryRun) {
				return lock;
			}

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
			this.events.publish({
				type: "lock",
				state: "held",
				tableId,
				nodeId,
				ownerId,
				expiresAt,
				...this.lockEventPathExtras(tableId, nodeId),
			});

			return lock;
		}));
	}

	heartbeatLock(input: HeartbeatLockInput): RowLockRecord {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const ownerId = requireIdentifier(input.ownerId, "ownerId");
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();

		return this.events.atomically(this.db.transaction(() => {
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
			this.events.publish({
				type: "lock",
				state: "held",
				tableId: existing.table_id,
				nodeId,
				ownerId,
				expiresAt,
				...this.lockEventPathExtras(existing.table_id, nodeId),
			});

			return {
				nodeId: existing.node_id,
				tableId: existing.table_id,
				ownerId: existing.owner_id,
				acquiredAt: existing.acquired_at,
				expiresAt,
				note: existing.note,
			};
		}));
	}

	releaseLock(input: { nodeId: string; ownerId: string }): {
		released: boolean;
	} {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const ownerId = requireIdentifier(input.ownerId, "ownerId");

		return this.events.atomically(this.db.transaction(() => {
			const existing = this.db
				.query<Pick<NodeLockRow, "owner_id" | "table_id">, [string]>(
					`SELECT owner_id, table_id FROM node_locks WHERE node_id = ?`,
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
			this.events.publish({
				type: "lock",
				state: "released",
				tableId: existing.table_id,
				nodeId,
				ownerId,
				expiresAt: null,
				...this.lockEventPathExtras(existing.table_id, nodeId),
			});
			return { released: true };
		}));
	}

	listActiveLocks(
		options: { tableId?: string; nowIso?: string } = {},
	): RowLockRecord[] {
		this.ensureSchema();
		const { nowMs } = resolveNow(options.nowIso);
		const tableId = options.tableId
			? this.tableKeys.resolve(options.tableId)
			: undefined;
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
		const tableId = this.tableKeys.resolve(
			requireIdentifier(input.tableId, "tableId"),
		);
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
		const properties = normalizePropertyScope(input.properties);
		const coreScope = createTableRowScope(tableId, nodeId, properties);
		const dryRun = input.dryRun === true;
		let summaryJson: string | null = null;
		if (input.summary !== undefined) {
			const serialized = JSON.stringify(input.summary);
			summaryJson = serialized === undefined ? null : serialized;
		}

		return this.events.atomically(this.db.transaction(() => {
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

			const occupancy = this.applyOccupancyPolicy(
				input.occupancy,
				dryRun,
				properties,
				this.collectViolations(
					{
						tableId,
						nodeId,
						actorId: actorId ?? requireLockByOwner ?? null,
						properties,
						coreScope,
						nowIso,
						nowMs,
					},
					true,
				),
			);

			const revisionRow = this.db
				.query<Pick<NodeRevisionRow, "version">, [string]>(
					`SELECT version FROM node_revisions WHERE node_id = ?`,
				)
				.get(nodeId);
			const currentVersion = revisionRow ? Number(revisionRow.version) : 0;

			if (expectedVersion !== undefined) {
				this.assertExpectedVersion(
					nodeId,
					properties,
					expectedVersion,
					currentVersion,
				);
			}

			const nextVersion = currentVersion + 1;
			if (dryRun) {
				return {
					version: nextVersion,
					seq: null,
					op,
					changedAt: nowIso,
					result: undefined,
					properties,
					dryRun,
					occupancy,
				};
			}

			const result = input.mutate ? input.mutate() : undefined;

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
			for (const property of properties) {
				this.db.run(
					`INSERT INTO ${PROPERTY_REVISION_TABLE} (
						node_id, property_key, table_id, version, updated_at
					 ) VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT(node_id, property_key) DO UPDATE SET
						table_id = excluded.table_id,
						version = excluded.version,
						updated_at = excluded.updated_at`,
					[nodeId, property, tableId, nextVersion, nowIso],
				);
			}

			const logResult = this.db.run(
				`INSERT INTO node_change_log (
					table_id, node_id, op, version, actor_id, changed_at, summary_json
				 ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[tableId, nodeId, op, nextVersion, actorId, nowIso, summaryJson],
			);
			const seq = Number(logResult.lastInsertRowid);
			this.events.publish({
				type: "change",
				seq,
				tableId,
				nodeId,
				op,
				version: nextVersion,
				actorId,
				properties,
			});

			return {
				version: nextVersion,
				seq,
				op,
				changedAt: nowIso,
				result,
				properties,
				dryRun,
				occupancy,
			};
		}));
	}

	/**
	 * Optimistic check. A whole-node write needs the exact current version. A
	 * property-scoped write only needs that none of its properties, and no
	 * whole-node write, landed after `expectedVersion`.
	 */
	private assertExpectedVersion(
		nodeId: string,
		properties: string[],
		expectedVersion: number,
		currentVersion: number,
	): void {
		if (properties.includes(WILDCARD_PROPERTY)) {
			if (expectedVersion !== currentVersion) {
				throw new ConcurrencyConflictError(
					nodeId,
					expectedVersion,
					currentVersion,
				);
			}
			return;
		}
		if (expectedVersion > currentVersion) {
			throw new ConcurrencyConflictError(
				nodeId,
				expectedVersion,
				currentVersion,
			);
		}
		const keys = [...properties, WILDCARD_PROPERTY];
		const placeholders = keys.map(() => "?").join(", ");
		const changed = this.db
			.query<{ property_key: string; version: number | bigint }, string[]>(
				`SELECT property_key, version FROM ${PROPERTY_REVISION_TABLE}
				 WHERE node_id = ? AND property_key IN (${placeholders})`,
			)
			.all(nodeId, ...keys)
			.filter((row) => Number(row.version) > expectedVersion)
			.map((row) => row.property_key)
			.sort();
		if (changed.length > 0) {
			throw new ConcurrencyConflictError(
				nodeId,
				expectedVersion,
				currentVersion,
				changed,
			);
		}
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
		const tableId = options.tableId
			? this.tableKeys.resolve(options.tableId)
			: undefined;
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
