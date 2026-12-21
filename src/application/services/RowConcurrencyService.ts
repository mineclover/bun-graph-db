import {
	createTableLockScope,
	createTableRowScope,
	overlappingFacets,
	type Scope,
} from "@/application/occupancy/core/index.js";
import {
	createLockLeaseId,
	isLeaseExpired,
	isActiveLeaseStatus,
	LeaseStore,
} from "@/application/occupancy/store/index.js";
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
	// Legacy lock table kept for pre-WP3 databases until Checkpoint B retires it;
	// new locks are written only to the unified `leases` store.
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
	/** Shared authoritative lease store; defaults to one bound to the service DB. */
	leaseStore?: LeaseStore;
	/** Receives lock and revision events once their transaction commits. */
	events?: WorkspaceEventSink;
}

export interface TableLockRecord {
	tableId: string;
	ownerId: string;
	acquiredAt: string;
	expiresAt: string;
	note: string | null;
}

export interface ClaimTableLockInput extends OccupancyControls {
	tableId: string;
	ownerId: string;
	ttlMs?: number;
	note?: string;
	nowIso?: string;
}

export interface ClaimTableLockResult extends TableLockRecord {
	occupancy: OccupancyReport;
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
 * tracking (`node_revisions`), time-bounded row/table locks in the unified
 * `leases` store, and an append-only change ledger (`node_change_log`).
 */
export class RowConcurrencyService {
	private schemaReady = false;

	private readonly db: ISqliteDatabase;

	private readonly tableKeys: TableKeyResolver;

	private readonly leaseStore: LeaseStore;

	private readonly occupancyMode: OccupancyMode;

	private readonly occupancyInspector: OccupancyInspector | null;

	private readonly events: WorkspaceEventSink;

	constructor(db: ISqliteDatabase, options: RowConcurrencyServiceOptions = {}) {
		this.db = db;
		this.tableKeys = new TableKeyResolver(db);
		this.leaseStore = options.leaseStore ?? new LeaseStore(db);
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

	/** Hub path metadata attached to lock events for a row node. */
	getLockEventPathExtras(
		tableId: string | null,
		nodeId: string,
	): {
		path?: string;
		scope?: "subtree";
		metadata?: Record<string, unknown>;
	} {
		return this.lockEventPathExtras(tableId, nodeId);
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
			this.leaseStore.ensureSchema();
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
			const locks = this.leaseStore.findOverlappingLeases(scope.coreScope, {
				nowIso: scope.nowIso,
				kinds: ["lock"],
			});
			for (const lock of locks) {
				if (lock.holderAgentId === scope.actorId) {
					continue;
				}
				const overlap = overlappingFacets(
					scope.coreScope.facets,
					lock.scope.facets,
				);
				violations.push({
					kind: "row-lock",
					tableId: lock.space,
					nodeId: lock.path[0] ?? scope.nodeId,
					holderId: lock.holderAgentId,
					holderClaimId: null,
					holderPlanId: null,
					overlappingProperties:
						overlap.length > 0 ? overlap : [...scope.properties],
					notice: lock.notice,
					expiresAt: lock.expiresAt,
				});
			}
		}
		if (this.occupancyInspector) {
			const inspected = this.occupancyInspector.findViolations({
				tableId: scope.tableId,
				nodeId: scope.nodeId,
				actorId: scope.actorId,
				properties: scope.properties,
				scope: scope.coreScope,
				nowIso: scope.nowIso,
			});
			for (const violation of inspected) {
				const duplicate = violations.some(
					(existing) =>
						existing.kind === violation.kind &&
						existing.holderId === violation.holderId &&
						existing.tableId === violation.tableId &&
						existing.nodeId === violation.nodeId &&
						existing.holderClaimId === violation.holderClaimId &&
						existing.expiresAt === violation.expiresAt,
				);
				if (!duplicate) {
					violations.push(violation);
				}
			}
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
		const { nowIso: resolvedNowIso, nowMs } = resolveNow(nowIso);
		return this.db.transaction(() => {
			const rows = this.leaseStore.listLeases({
				kind: "lock",
				statuses: ["claimed", "updating"],
			});
			let reaped = 0;
			for (const row of rows) {
				if (!isLeaseExpired(row.expiresAt, nowMs)) {
					continue;
				}
				this.leaseStore.updateLease(row.leaseId, {
					status: "expired",
					releasedAt: resolvedNowIso,
					updatedAt: resolvedNowIso,
				});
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
		const lockId = createLockLeaseId(tableId, [nodeId]);

		return this.events.atomically(this.db.transaction(() => {
			const existingLease = this.leaseStore.getLease(lockId);
			const existing =
				existingLease && existingLease.kind === "lock"
					? existingLease
					: null;

			if (
				existing &&
				isActiveLeaseStatus(existing.status) &&
				!isLeaseExpired(existing.expiresAt, nowMs) &&
				existing.holderAgentId !== ownerId
			) {
				throw new RowLockConflictError(
					nodeId,
					existing.holderAgentId,
					existing.expiresAt,
				);
			}
			const overlappingLocks = this.leaseStore.findOverlappingLeases(
				coreScope,
				{ nowIso, kinds: ["lock"] },
			);
			for (const lease of overlappingLocks) {
				if (lease.leaseId === lockId) continue;
				if (lease.holderAgentId === ownerId) continue;
				throw new RowLockConflictError(
					nodeId,
					lease.holderAgentId,
					lease.expiresAt,
				);
			}
			const wholeNodeClaim = this.leaseStore
				.findOverlappingLeases(coreScope, { nowIso, kinds: ["claim"] })
				.find(
					(lease) =>
						lease.holderAgentId !== ownerId &&
						lease.depth === "self" &&
						lease.facets === "*",
				);
			if (wholeNodeClaim) {
				throw new RowLockConflictError(
					nodeId,
					wholeNodeClaim.holderAgentId,
					wholeNodeClaim.expiresAt,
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
					: existing &&
						  isActiveLeaseStatus(existing.status) &&
						  existing.holderAgentId === ownerId
						? existing.notice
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

			this.leaseStore.saveLease({
				leaseId: lockId,
				kind: "lock",
				space: tableId,
				path: [nodeId],
				depth: "subtree",
				facets: "*",
				holderSubjectId: existing?.holderSubjectId ?? null,
				holderAgentId: ownerId,
				planId: null,
				status: "claimed",
				expiresAt,
				acquiredAt: nowIso,
				updatedAt: nowIso,
				releasedAt: null,
				epoch: existing?.epoch ?? 1,
				notice: note,
				metadata: null,
				handoffSummary: null,
				resultingVersion: null,
				lamport: 0,
			});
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
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();

		return this.events.atomically(this.db.transaction(() => {
			const existing = this.leaseStore.listLeases({
				kind: "lock",
				statuses: ["claimed", "updating"],
				nodeId,
			})[0];

			if (
				!existing ||
				existing.holderAgentId !== ownerId ||
				isLeaseExpired(existing.expiresAt, nowMs)
			) {
				throw new RowLockNotOwnedError(nodeId, ownerId);
			}

			this.leaseStore.updateLease(existing.leaseId, {
				expiresAt,
				updatedAt: nowIso,
			});
			const tableId = existing.space;
			this.events.publish({
				type: "lock",
				state: "held",
				tableId,
				nodeId,
				ownerId,
				expiresAt,
				...this.lockEventPathExtras(tableId, nodeId),
			});

			return {
				nodeId: existing.path[0] ?? nodeId,
				tableId,
				ownerId: existing.holderAgentId,
				acquiredAt: existing.acquiredAt,
				expiresAt,
				note: existing.notice,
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
			const existing = this.leaseStore.listLeases({
				kind: "lock",
				statuses: ["claimed", "updating"],
				nodeId,
			})[0];
			if (!existing) {
				return { released: false };
			}
			if (existing.holderAgentId !== ownerId) {
				throw new RowLockNotOwnedError(nodeId, ownerId);
			}
			const releasedAt = new Date().toISOString();
			this.leaseStore.updateLease(existing.leaseId, {
				status: "released",
				releasedAt,
				updatedAt: releasedAt,
			});
			this.events.publish({
				type: "lock",
				state: "released",
				tableId: existing.space,
				nodeId,
				ownerId,
				expiresAt: null,
				...this.lockEventPathExtras(existing.space, nodeId),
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
		const scope = tableId !== undefined ? { space: tableId } : {};
		const lockLeases = this.leaseStore
			.listLeases({
				...scope,
				kind: "lock",
				statuses: ["claimed", "updating"],
			})
			.filter(
				(lease) =>
					lease.path.length === 1 &&
					!isLeaseExpired(lease.expiresAt, nowMs),
			);
		const claimLeases = this.leaseStore
			.listLeases({
				...scope,
				kind: "claim",
				statuses: ["claimed", "updating"],
			})
			.filter(
				(lease) =>
					lease.path.length === 1 &&
					lease.depth === "self" &&
					lease.facets === "*" &&
					!isLeaseExpired(lease.expiresAt, nowMs),
			);
		const byNode = new Map<string, RowLockRecord>();
		for (const lease of lockLeases) {
			const nodeId = lease.path[0];
			if (nodeId === undefined) continue;
			byNode.set(`${lease.space}\0${nodeId}`, {
				nodeId,
				tableId: lease.space,
				ownerId: lease.holderAgentId,
				acquiredAt: lease.acquiredAt,
				expiresAt: lease.expiresAt,
				note: lease.notice,
			});
		}
		for (const lease of claimLeases) {
			const nodeId = lease.path[0];
			if (nodeId === undefined) continue;
			const key = `${lease.space}\0${nodeId}`;
			if (byNode.has(key)) continue;
			byNode.set(key, {
				nodeId,
				tableId: lease.space,
				ownerId: lease.holderAgentId,
				acquiredAt: lease.acquiredAt,
				expiresAt: lease.expiresAt,
				note:
					lease.notice ??
					(lease.planId ? `plan:${lease.planId}` : null),
			});
		}
		return [...byNode.values()].sort(
			(left, right) =>
				left.expiresAt.localeCompare(right.expiresAt) ||
				left.nodeId.localeCompare(right.nodeId),
		);
	}

	/**
	 * Acquires a table-wide lock (`path: []`, `subtree`, `"*"`) that excludes
	 * every row/cell claim and row/table lock in the same table.
	 */
	claimTableLock(input: ClaimTableLockInput): ClaimTableLockResult {
		this.ensureSchema();
		const tableId = this.tableKeys.resolve(
			requireIdentifier(input.tableId, "tableId"),
		);
		const ownerId = requireIdentifier(input.ownerId, "ownerId");
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();
		const dryRun = input.dryRun === true;
		const tableScope = createTableLockScope(tableId, []);
		const lockId = createLockLeaseId(tableId, []);

		return this.events.atomically(this.db.transaction(() => {
			const existingLease = this.leaseStore.getLease(lockId);
			const existing =
				existingLease && existingLease.kind === "lock"
					? existingLease
					: null;
			const overlapping = this.leaseStore.findOverlappingLeases(tableScope, {
				nowIso,
			});
			for (const lease of overlapping) {
				if (lease.leaseId === lockId && lease.holderAgentId === ownerId) {
					continue;
				}
				if (lease.leaseId === lockId) continue;
				if (lease.holderAgentId === ownerId) continue;
				throw new RowLockConflictError(
					tableId,
					lease.holderAgentId,
					lease.expiresAt,
				);
			}
			if (
				existing &&
				isActiveLeaseStatus(existing.status) &&
				!isLeaseExpired(existing.expiresAt, nowMs) &&
				existing.holderAgentId !== ownerId
			) {
				throw new RowLockConflictError(
					tableId,
					existing.holderAgentId,
					existing.expiresAt,
				);
			}
			const occupancy = this.applyOccupancyPolicy(
				input.occupancy,
				dryRun,
				[WILDCARD_PROPERTY],
				[],
			);
			const note =
				input.note !== undefined
					? input.note
					: existing &&
						  isActiveLeaseStatus(existing.status) &&
						  existing.holderAgentId === ownerId
						? existing.notice
						: null;
			const lock: ClaimTableLockResult = {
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
			this.leaseStore.saveLease({
				leaseId: lockId,
				kind: "lock",
				space: tableId,
				path: [],
				depth: "subtree",
				facets: "*",
				holderSubjectId: existing?.holderSubjectId ?? null,
				holderAgentId: ownerId,
				planId: null,
				status: "claimed",
				expiresAt,
				acquiredAt: nowIso,
				updatedAt: nowIso,
				releasedAt: null,
				epoch: existing?.epoch ?? 1,
				notice: note,
				metadata: null,
				handoffSummary: null,
				resultingVersion: null,
				lamport: 0,
			});
			this.events.publish({
				type: "lock",
				state: "held",
				tableId,
				nodeId: "",
				ownerId,
				expiresAt,
			});
			return lock;
		}));
	}

	/** Releases a table-wide lock owned by `ownerId`. */
	releaseTableLock(input: { tableId: string; ownerId: string }): {
		released: boolean;
	} {
		this.ensureSchema();
		const tableId = this.tableKeys.resolve(
			requireIdentifier(input.tableId, "tableId"),
		);
		const ownerId = requireIdentifier(input.ownerId, "ownerId");
		const lockId = createLockLeaseId(tableId, []);
		return this.events.atomically(this.db.transaction(() => {
			const existing = this.leaseStore.getLease(lockId);
			if (
				existing?.kind !== "lock" ||
				!isActiveLeaseStatus(existing?.status ?? "")
			) {
				return { released: false };
			}
			if (existing.holderAgentId !== ownerId) {
				throw new RowLockNotOwnedError(tableId, ownerId);
			}
			const releasedAt = new Date().toISOString();
			this.leaseStore.updateLease(lockId, {
				status: "released",
				releasedAt,
				updatedAt: releasedAt,
			});
			this.events.publish({
				type: "lock",
				state: "released",
				tableId,
				nodeId: "",
				ownerId,
				expiresAt: null,
			});
			return { released: true };
		}));
	}

	/** Lists active table-wide locks, optionally restricted to one table. */
	listActiveTableLocks(
		options: { tableId?: string; nowIso?: string } = {},
	): TableLockRecord[] {
		this.ensureSchema();
		const { nowMs } = resolveNow(options.nowIso);
		const leases = this.leaseStore
			.listLeases({
				...(options.tableId !== undefined
					? { space: this.tableKeys.resolve(options.tableId) }
					: {}),
				kind: "lock",
				statuses: ["claimed", "updating"],
			})
			.filter(
				(lease) =>
					lease.path.length === 0 && !isLeaseExpired(lease.expiresAt, nowMs),
			);
		return leases.map((lease) => ({
			tableId: lease.space,
			ownerId: lease.holderAgentId,
			acquiredAt: lease.acquiredAt,
			expiresAt: lease.expiresAt,
			note: lease.notice,
		}));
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
				const lockScope = createTableRowScope(tableId, nodeId, [
					WILDCARD_PROPERTY,
				]);
				const lock = this.leaseStore
					.findOverlappingLeases(lockScope, { nowIso })
					.find(
						(lease) =>
							lease.holderAgentId === requireLockByOwner &&
							(lease.kind === "lock" ||
								(lease.kind === "claim" &&
									lease.depth === "self" &&
									lease.facets === "*")),
					);
				if (!lock) {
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
