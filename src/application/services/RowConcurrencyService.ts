import {
	createTableLockScope,
	createTableRowScope,
	overlappingFacets,
	type Scope,
} from "@/application/occupancy/core/index.js";
import {
	formatLeaseToken,
	generateClaimId,
	isLeaseExpired,
	isActiveLeaseStatus,
	type LeaseRecord,
	LeaseStore,
	type LeaseToken,
	type LeaseTokenInput,
	normalizeLeaseTokenList,
	type LeaseTokenSetVerification,
	tryFormatLeaseToken,
} from "@/application/occupancy/store/index.js";
import {
	buildOccupancyCheckReport,
	buildOccupancyReport,
	DEFAULT_OCCUPANCY_MODE,
	isOccupancyMode,
	LeaseRequiredError,
	LeaseTokenInvalidError,
	normalizePropertyScope,
	type OccupancyCheckReport,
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
	claimId: string;
	epoch: number;
	leaseToken: string;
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
	/** Authenticated subject id stored as the lease's `holderSubjectId`. */
	subjectId?: string | null;
	/** Alias for {@link subjectId}. */
	holderSubjectId?: string | null;
	ttlMs?: number;
	note?: string;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	nowIso?: string;
}

export interface ClaimLockResult extends RowLockRecord {
	occupancy: OccupancyReport;
}

export interface CheckOccupancyInput {
	nodeId: string;
	tableId: string;
	actorId?: string | null;
	/** Authenticated subject id checked against presented lease tokens. */
	subjectId?: string | null;
	/** Alias for {@link subjectId}. */
	holderSubjectId?: string | null;
	properties?: string[];
	occupancy?: OccupancyMode;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	/** Additional scopes the presented tokens must cover (for example table root rows). */
	requiredScopes?: readonly Scope[];
	/** Full token coverage scopes; overrides `coreScope` + `requiredScopes`. */
	tokenScopes?: readonly Scope[];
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
	claimId: string;
	epoch: number;
	leaseToken: string;
}

export interface ClaimTableLockInput extends OccupancyControls {
	tableId: string;
	ownerId: string;
	/** Authenticated subject id stored as the lease's `holderSubjectId`. */
	subjectId?: string | null;
	/** Alias for {@link subjectId}. */
	holderSubjectId?: string | null;
	ttlMs?: number;
	note?: string;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	nowIso?: string;
}

export interface ClaimTableLockResult extends TableLockRecord {
	occupancy: OccupancyReport;
}

export interface HeartbeatLockInput {
	nodeId: string;
	ownerId: string;
	/** Authenticated subject id checked against the lock's `holderSubjectId`. */
	subjectId?: string | null;
	/** Alias for {@link subjectId}. */
	holderSubjectId?: string | null;
	claimId?: string;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	ttlMs?: number;
	nowIso?: string;
}

export interface CommitWithVersionCheckInput<T> extends OccupancyControls {
	nodeId: string;
	tableId: string;
	/** Authenticated subject id checked against presented leases and locks. */
	subjectId?: string | null;
	/** Alias for {@link subjectId}. */
	holderSubjectId?: string | null;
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
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	nowIso?: string;
	mutate?: () => T;
}

function resolveInputSubject(input: {
	subjectId?: string | null;
	holderSubjectId?: string | null;
}): string | null | undefined {
	return input.subjectId !== undefined
		? input.subjectId
		: input.holderSubjectId;
}

function leaseSubjectMatches(
	lease: { holderSubjectId: string | null },
	subjectId: string | null | undefined,
): boolean {
	if (subjectId === undefined || subjectId === null) return true;
	return lease.holderSubjectId === null || lease.holderSubjectId === subjectId;
}

function uniqueScopes(scopes: readonly Scope[]): Scope[] {
	const seen = new Map<string, Scope>();
	for (const scope of scopes) {
		const key = JSON.stringify([
			scope.space,
			scope.path,
			scope.depth,
			scope.facets,
		]);
		if (!seen.has(key)) seen.set(key, scope);
	}
	return [...seen.values()];
}

function violationKey(violation: OccupancyViolation): string {
	return [
		violation.kind,
		violation.tableId,
		violation.nodeId,
		violation.holderId,
		violation.holderClaimId ?? "",
		violation.holderPlanId ?? "",
		violation.expiresAt,
	].join("\u0000");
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

function attachHiddenLeaseFields<T extends object>(
	target: T,
	fields: { claimId: string; epoch: number; leaseToken: string },
): T {
	for (const [key, value] of Object.entries(fields)) {
		Object.defineProperty(target, key, {
			value,
			enumerable: false,
			configurable: true,
			writable: true,
		});
	}
	return target;
}

function leaseTokenFailureError(
	failure: Extract<LeaseTokenSetVerification, { valid: false }>,
): LeaseTokenInvalidError | LeaseRequiredError {
	if (failure.reason === "coverage") {
		return new LeaseRequiredError({
			scopes: failure.uncoveredScopes ?? [],
			message: failure.message,
		});
	}
	return new LeaseTokenInvalidError({
		reason: failure.reason,
		claimId: failure.token.claimId,
		epoch: failure.token.epoch,
		message: failure.message,
	});
}

function collectTokenInputs(
	leaseToken: LeaseTokenInput | undefined,
	leaseTokens: readonly LeaseTokenInput[] | undefined,
	epochToken?: { claimId?: string; epoch?: number },
): LeaseToken[] {
	const raw: unknown[] = [];
	if (leaseToken !== undefined) raw.push(leaseToken);
	if (leaseTokens !== undefined) raw.push(...leaseTokens);
	if (
		epochToken?.epoch !== undefined &&
		epochToken.claimId !== undefined &&
		epochToken.claimId.length > 0
	) {
		raw.push({ claimId: epochToken.claimId, epoch: epochToken.epoch });
	}
	return normalizeLeaseTokenList(raw);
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
			scopes?: readonly Scope[];
			nowIso: string;
			nowMs: number;
		},
		includeRowLocks: boolean,
	): OccupancyViolation[] {
		const violations: OccupancyViolation[] = [];
		const byKey = new Map<string, OccupancyViolation>();
		const record = (violation: OccupancyViolation): void => {
			const key = violationKey(violation);
			const existing = byKey.get(key);
			if (!existing) {
				const copy: OccupancyViolation = {
					...violation,
					overlappingProperties: [...violation.overlappingProperties],
				};
				byKey.set(key, copy);
				violations.push(copy);
				return;
			}
			existing.overlappingProperties = [
				...new Set([
					...existing.overlappingProperties,
					...violation.overlappingProperties,
				]),
			].sort();
		};
		const targetScopes = uniqueScopes(
			scope.scopes && scope.scopes.length > 0
				? scope.scopes
				: [scope.coreScope],
		);
		if (includeRowLocks) {
			for (const targetScope of targetScopes) {
				const locks = this.leaseStore.findOverlappingLeases(targetScope, {
					nowIso: scope.nowIso,
					kinds: ["lock"],
				});
				for (const lock of locks) {
					if (lock.holderAgentId === scope.actorId) {
						continue;
					}
					const overlap = overlappingFacets(
						targetScope.facets,
						lock.scope.facets,
					);
					record({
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
		}
		if (this.occupancyInspector) {
			for (const targetScope of targetScopes) {
				const inspected = this.occupancyInspector.findViolations({
					tableId: scope.tableId,
					nodeId: scope.nodeId,
					actorId: scope.actorId,
					properties: scope.properties,
					scope: targetScope,
					nowIso: scope.nowIso,
				});
				for (const violation of inspected) {
					record(violation);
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
		extras: {
			allowed?: boolean;
			decision?: OccupancyCheckReport["decision"];
			reason?: OccupancyCheckReport["reason"];
			leaseTokenError?: OccupancyCheckReport["leaseTokenError"];
			uncoveredScopes?: Scope[];
		} = {},
	): OccupancyReport {
		const report = buildOccupancyReport({
			mode: resolveOccupancyMode(this.occupancyMode, requested),
			dryRun,
			properties,
			violations,
			allowed: extras.allowed,
			decision: extras.decision,
			reason: extras.reason,
			leaseTokenError: extras.leaseTokenError,
			uncoveredScopes: extras.uncoveredScopes,
		});
		if (!report.allowed) {
			throw new OccupancyViolationError(report);
		}
		return report;
	}

	private evaluatePresentedLeaseTokens(
		tokenInputs: LeaseToken[],
		params: {
			nowIso: string;
			actorId?: string | null;
			fallbackOwner?: string | null;
			subjectId?: string | null;
			requiredScopes?: readonly Scope[];
		},
	): {
		presented: boolean;
		tokens: LeaseToken[];
		leases: LeaseRecord[];
		actorId: string | null;
		tokenError?: {
			reason: Exclude<
				Extract<LeaseTokenSetVerification, { valid: false }>["reason"],
				"coverage"
			>;
			claimId: string;
			epoch: number;
			message: string;
		};
		uncoveredScopes?: Scope[];
	} {
		if (tokenInputs.length === 0) {
			return {
				presented: false,
				tokens: [],
				leases: [],
				actorId: params.actorId ?? params.fallbackOwner ?? null,
			};
		}
		let expectedHolder: string | null | undefined;
		if (params.actorId !== undefined) {
			expectedHolder = params.actorId;
		} else if (params.fallbackOwner !== undefined) {
			expectedHolder = params.fallbackOwner;
		}
		const verification = this.leaseStore.verifyLeaseTokens(tokenInputs, {
			nowIso: params.nowIso,
			...(expectedHolder !== undefined
				? { holderAgentId: expectedHolder }
				: {}),
			...(params.subjectId !== undefined
				? { holderSubjectId: params.subjectId }
				: {}),
			...(params.requiredScopes !== undefined
				? { requiredScopes: params.requiredScopes }
				: {}),
		});
		if (!verification.valid) {
			if (verification.reason === "coverage") {
				return {
					presented: true,
					tokens: verification.tokens ?? tokenInputs,
					leases: verification.leases ?? [],
					actorId:
						expectedHolder === undefined ? null : expectedHolder,
					uncoveredScopes: verification.uncoveredScopes ?? [],
				};
			}
			return {
				presented: true,
				tokens: tokenInputs,
				leases: [],
				actorId: expectedHolder === undefined ? null : expectedHolder,
				tokenError: {
					reason: verification.reason as Exclude<
						Extract<LeaseTokenSetVerification, { valid: false }>["reason"],
						"coverage"
					>,
					claimId: verification.token.claimId,
					epoch: verification.token.epoch,
					message: verification.message,
				},
			};
		}
		let actorId: string | null;
		if (expectedHolder !== undefined) {
			actorId = expectedHolder;
		} else {
			const holders = new Set(
				verification.leases.map((lease) => lease.holderAgentId),
			);
			if (holders.size > 1) {
				const firstToken = tokenInputs[0] as LeaseToken;
				return {
					presented: true,
					tokens: tokenInputs,
					leases: verification.leases,
					actorId: null,
					tokenError: {
						reason: "owner_mismatch",
						claimId: firstToken.claimId,
						epoch: firstToken.epoch,
						message:
							"Presented lease tokens belong to different owners",
					},
				};
			}
			actorId = verification.leases[0]?.holderAgentId ?? null;
		}
		return {
			presented: true,
			tokens: verification.tokens,
			leases: verification.leases,
			actorId,
		};
	}

	private verifyPresentedLeaseTokens(
		tokenInputs: LeaseToken[],
		params: {
			nowIso: string;
			actorId?: string | null;
			fallbackOwner?: string | null;
			subjectId?: string | null;
			requiredScopes?: readonly Scope[];
		},
	): { presented: boolean; actorId: string | null; leases: LeaseRecord[] } {
		const evaluated = this.evaluatePresentedLeaseTokens(tokenInputs, params);
		if (evaluated.tokenError) {
			throw new LeaseTokenInvalidError({
				reason: evaluated.tokenError.reason,
				claimId: evaluated.tokenError.claimId,
				epoch: evaluated.tokenError.epoch,
				message: evaluated.tokenError.message,
			});
		}
		if (
			evaluated.uncoveredScopes !== undefined &&
			evaluated.uncoveredScopes.length > 0
		) {
			throw new LeaseRequiredError({
				scopes: evaluated.uncoveredScopes,
			});
		}
		return {
			presented: evaluated.presented,
			actorId: evaluated.actorId,
			leases: evaluated.leases,
		};
	}

	/**
	 * Preflight for any write: reports the occupancy a write by `actorId` over
	 * `properties` would run into, and whether the effective mode allows it.
	 * Never throws for violations and never writes.
	 */
	checkOccupancy(input: CheckOccupancyInput): OccupancyCheckReport {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const tableId = this.tableKeys.resolve(
			requireIdentifier(input.tableId, "tableId"),
		);
		const actorId =
			input.actorId !== undefined && input.actorId !== null
				? requireIdentifier(input.actorId, "actorId")
				: null;
		const properties = normalizePropertyScope(input.properties);
		const subjectId = resolveInputSubject(input);
		const coreScope = createTableRowScope(tableId, nodeId, properties);
		const writeScopes = uniqueScopes([
			coreScope,
			...(input.requiredScopes ?? []),
			...(input.tokenScopes ?? []),
		]);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const tokens = collectTokenInputs(input.leaseToken, input.leaseTokens);
		const requiredScopes =
			input.tokenScopes ?? [coreScope, ...(input.requiredScopes ?? [])];
		return this.db.transaction(() => {
			const evaluated = this.evaluatePresentedLeaseTokens(tokens, {
				nowIso,
				actorId: input.actorId,
				subjectId,
				...(tokens.length > 0 ? { requiredScopes } : {}),
			});
			const mode = resolveOccupancyMode(
				this.occupancyMode,
				input.occupancy,
			);
			if (evaluated.tokenError) {
				return buildOccupancyCheckReport({
					mode,
					dryRun: true,
					properties,
					violations: [],
					allowed: false,
					decision: "deny",
					reason: "LEASE_TOKEN_INVALID",
					leaseTokenError: evaluated.tokenError,
				});
			}
			if (
				evaluated.uncoveredScopes !== undefined &&
				evaluated.uncoveredScopes.length > 0
			) {
				return buildOccupancyCheckReport({
					mode,
					dryRun: true,
					properties,
					violations: [],
					allowed: false,
					decision: "deny",
					reason: "LEASE_REQUIRED",
					uncoveredScopes: evaluated.uncoveredScopes,
				});
			}
			const violations = this.collectViolations(
				{
					tableId,
					nodeId,
					actorId: evaluated.presented ? evaluated.actorId : actorId,
					properties,
					coreScope,
					scopes: writeScopes,
					nowIso,
					nowMs,
				},
				true,
			);
			if (!evaluated.presented) {
				return buildOccupancyCheckReport({
					mode,
					dryRun: true,
					properties,
					violations,
				});
			}
			return buildOccupancyCheckReport({
				mode,
				dryRun: true,
				properties,
				violations,
				decision:
					violations.length === 0
						? "allow"
						: mode === "enforce"
							? "deny"
							: "warn",
				reason: violations.length > 0 ? "OCCUPANCY_CONFLICT" : "NONE",
			});
		})();
	}

	/** Token-only preflight used when no concrete node scope is available yet. */
	verifyLeaseTokens(input: {
		leaseTokens: readonly LeaseTokenInput[];
		actorId?: string | null;
		subjectId?: string | null;
		holderSubjectId?: string | null;
		nowIso?: string;
	}): OccupancyCheckReport {
		this.ensureSchema();
		const { nowIso } = resolveNow(input.nowIso);
		const tokens = collectTokenInputs(undefined, input.leaseTokens);
		const subjectId = resolveInputSubject(input);
		return this.db.transaction(() => {
			const mode = this.occupancyMode;
			const evaluated = this.evaluatePresentedLeaseTokens(tokens, {
				nowIso,
				actorId: input.actorId,
				subjectId,
			});
			if (evaluated.tokenError) {
				return buildOccupancyCheckReport({
					mode,
					dryRun: true,
					properties: [],
					violations: [],
					allowed: false,
					decision: "deny",
					reason: "LEASE_TOKEN_INVALID",
					leaseTokenError: evaluated.tokenError,
				});
			}
			return buildOccupancyCheckReport({
				mode,
				dryRun: true,
				properties: [],
				violations: [],
				allowed: true,
				decision: "allow",
				reason: "NONE",
			});
		})();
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
		const subjectId = resolveInputSubject(input);
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();
		const dryRun = input.dryRun === true;
		const properties = [WILDCARD_PROPERTY];
		const coreScope = createTableLockScope(tableId, [nodeId]);
		const tokenInputs = collectTokenInputs(input.leaseToken, input.leaseTokens);

		return this.events.atomically(this.db.transaction(() => {
			if (tokenInputs.length > 0) {
				this.verifyPresentedLeaseTokens(tokenInputs, {
					nowIso,
					actorId: ownerId,
					subjectId,
				});
			}
			if (!dryRun) {
				for (const stale of this.leaseStore
					.findOverlappingLeases(coreScope, {
						nowIso,
						includeExpired: true,
					})
					.filter((lease) => isLeaseExpired(lease.expiresAt, nowMs))) {
					this.leaseStore.updateLease(stale.leaseId, {
						status: "expired",
						releasedAt: nowIso,
						updatedAt: nowIso,
					});
				}
			}
			const overlapping = this.leaseStore.findOverlappingLeases(coreScope, {
				nowIso,
			});
			const ownOverlapping: LeaseRecord[] = [];
			let previousOwnLock: LeaseRecord | null = null;
			for (const lease of overlapping) {
				if (
					lease.holderAgentId === ownerId &&
					leaseSubjectMatches(lease, subjectId)
				) {
					ownOverlapping.push(lease);
					if (
						lease.kind === "lock" &&
						lease.path.length === 1 &&
						lease.path[0] === nodeId
					) {
						previousOwnLock = lease;
					}
					continue;
				}
				if (lease.kind === "lock") {
					throw new RowLockConflictError(
						nodeId,
						lease.holderAgentId,
						lease.expiresAt,
					);
				}
				if (
					lease.kind === "claim" &&
					lease.depth === "self" &&
					lease.facets === "*"
				) {
					throw new RowLockConflictError(
						nodeId,
						lease.holderAgentId,
						lease.expiresAt,
					);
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
					: previousOwnLock?.notice ?? null;
			const claimId = generateClaimId();
			const epoch = dryRun
				? this.leaseStore.peekNextEpoch()
				: this.leaseStore.allocateEpoch();
			const leaseToken = formatLeaseToken({ claimId, epoch });
			const lock = attachHiddenLeaseFields(
				{
					nodeId,
					tableId,
					ownerId,
					acquiredAt: nowIso,
					expiresAt,
					note,
					occupancy,
				},
				{ claimId, epoch, leaseToken },
			) as ClaimLockResult;
			if (dryRun) {
				return lock;
			}

			for (const lease of ownOverlapping) {
				this.leaseStore.markLeaseSuperseded(lease.leaseId, {
					supersededByClaimId: claimId,
					supersededByEpoch: epoch,
					nowIso,
				});
			}

			this.leaseStore.saveLease({
				leaseId: claimId,
				kind: "lock",
				space: tableId,
				path: [nodeId],
				depth: "subtree",
				facets: "*",
				holderSubjectId:
					subjectId ?? previousOwnLock?.holderSubjectId ?? null,
				holderAgentId: ownerId,
				planId: null,
				status: "claimed",
				expiresAt,
				acquiredAt: nowIso,
				updatedAt: nowIso,
				releasedAt: null,
				epoch,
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
		const subjectId = resolveInputSubject(input);
		const requestedClaimId =
			input.claimId === undefined
				? undefined
				: requireIdentifier(input.claimId, "claimId");
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();
		const tokenInputs = collectTokenInputs(input.leaseToken, input.leaseTokens, {
			claimId: requestedClaimId,
			epoch: input.epoch,
		});

		return this.events.atomically(this.db.transaction(() => {
			if (tokenInputs.length > 0) {
				const verification = this.leaseStore.verifyLeaseTokens(tokenInputs, {
					nowIso,
					holderAgentId: ownerId,
					...(subjectId !== undefined
						? { holderSubjectId: subjectId }
						: {}),
				});
				if (!verification.valid) {
					throw leaseTokenFailureError(verification);
				}
			}
			const existing =
				requestedClaimId !== undefined
					? (() => {
							const lease = this.leaseStore.getLease(requestedClaimId);
							return lease && lease.kind === "lock" ? lease : undefined;
						})()
					: (() => {
							const candidates = this.leaseStore.listLeases({
								kind: "lock",
								statuses: ["claimed", "updating"],
								nodeId,
							});
							return (
								candidates.find(
									(lease) =>
										!isLeaseExpired(lease.expiresAt, nowMs),
								) ?? candidates[0]
							);
						})();

			if (
				!existing ||
				existing.holderAgentId !== ownerId ||
				!leaseSubjectMatches(existing, subjectId) ||
				isLeaseExpired(existing.expiresAt, nowMs)
			) {
				throw new RowLockNotOwnedError(nodeId, ownerId);
			}
			if (
				tokenInputs.length > 0 &&
				!tokenInputs.some((token) => token.claimId === existing.leaseId)
			) {
				const token = tokenInputs[0] as LeaseToken;
				throw new LeaseTokenInvalidError({
					reason: "unknown",
					claimId: token.claimId,
					epoch: token.epoch,
					message: `Lease token '${token.claimId}:${token.epoch}' does not match lock '${existing.leaseId}'`,
				});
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
				claimId: existing.leaseId,
				epoch: existing.epoch,
				leaseToken:
					tryFormatLeaseToken({
						claimId: existing.leaseId,
						epoch: existing.epoch,
					}) ?? `${existing.leaseId}:${existing.epoch}`,
			};
		}));
	}

	releaseLock(input: {
		nodeId: string;
		ownerId: string;
		subjectId?: string | null;
		holderSubjectId?: string | null;
		claimId?: string;
		leaseToken?: LeaseTokenInput;
		leaseTokens?: readonly LeaseTokenInput[];
	}): {
		released: boolean;
		claimId?: string;
		epoch?: number;
		leaseToken?: string;
	} {
		this.ensureSchema();
		const nodeId = requireIdentifier(input.nodeId, "nodeId");
		const ownerId = requireIdentifier(input.ownerId, "ownerId");
		const subjectId = resolveInputSubject(input);
		const tokenInputs = collectTokenInputs(
			input.leaseToken,
			input.leaseTokens,
		);

		return this.events.atomically(this.db.transaction(() => {
			const candidates = this.leaseStore.listLeases({
				kind: "lock",
				statuses: ["claimed", "updating"],
				nodeId,
			});
			const ownerCandidates = candidates.filter(
				(lease) =>
					lease.holderAgentId === ownerId &&
					leaseSubjectMatches(lease, subjectId),
			);
			const existing =
				ownerCandidates[ownerCandidates.length - 1] ??
				candidates[candidates.length - 1];
			if (tokenInputs.length > 0) {
				const verification = this.leaseStore.verifyLeaseTokens(tokenInputs, {
					holderAgentId: ownerId,
					...(subjectId !== undefined
						? { holderSubjectId: subjectId }
						: {}),
				});
				if (!verification.valid) {
					throw leaseTokenFailureError(verification);
				}
			}
			if (!existing) {
				return { released: false };
			}
			if (
				existing.holderAgentId !== ownerId ||
				!leaseSubjectMatches(existing, subjectId)
			) {
				throw new RowLockNotOwnedError(nodeId, ownerId);
			}
			if (
				tokenInputs.length > 0 &&
				!tokenInputs.some((token) => token.claimId === existing.leaseId)
			) {
				const token = tokenInputs[0] as LeaseToken;
				throw new LeaseTokenInvalidError({
					reason: "unknown",
					claimId: token.claimId,
					epoch: token.epoch,
					message: `Lease token '${token.claimId}:${token.epoch}' does not match lock '${existing.leaseId}'`,
				});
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
			return attachHiddenLeaseFields(
				{ released: true },
				{
					claimId: existing.leaseId,
					epoch: existing.epoch,
					leaseToken:
						tryFormatLeaseToken({
							claimId: existing.leaseId,
							epoch: existing.epoch,
						}) ?? `${existing.leaseId}:${existing.epoch}`,
				},
			);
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
				claimId: lease.leaseId,
				epoch: lease.epoch,
				leaseToken:
					tryFormatLeaseToken({
						claimId: lease.leaseId,
						epoch: lease.epoch,
					}) ?? `${lease.leaseId}:${lease.epoch}`,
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
				claimId: lease.leaseId,
				epoch: lease.epoch,
				leaseToken:
					tryFormatLeaseToken({
						claimId: lease.leaseId,
						epoch: lease.epoch,
					}) ?? `${lease.leaseId}:${lease.epoch}`,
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
		const subjectId = resolveInputSubject(input);
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();
		const dryRun = input.dryRun === true;
		const tableScope = createTableLockScope(tableId, []);
		const tokenInputs = collectTokenInputs(input.leaseToken, input.leaseTokens);

		return this.events.atomically(this.db.transaction(() => {
			if (tokenInputs.length > 0) {
				this.verifyPresentedLeaseTokens(tokenInputs, {
					nowIso,
					actorId: ownerId,
					subjectId,
				});
			}
			if (!dryRun) {
				for (const stale of this.leaseStore
					.findOverlappingLeases(tableScope, {
						nowIso,
						includeExpired: true,
					})
					.filter((lease) => isLeaseExpired(lease.expiresAt, nowMs))) {
					this.leaseStore.updateLease(stale.leaseId, {
						status: "expired",
						releasedAt: nowIso,
						updatedAt: nowIso,
					});
				}
			}
			const overlapping = this.leaseStore.findOverlappingLeases(tableScope, {
				nowIso,
			});
			const ownOverlapping: LeaseRecord[] = [];
			let previousOwnTableLock: LeaseRecord | null = null;
			for (const lease of overlapping) {
				if (
					lease.holderAgentId === ownerId &&
					leaseSubjectMatches(lease, subjectId)
				) {
					ownOverlapping.push(lease);
					if (lease.kind === "lock" && lease.path.length === 0) {
						previousOwnTableLock = lease;
					}
					continue;
				}
				throw new RowLockConflictError(
					tableId,
					lease.holderAgentId,
					lease.expiresAt,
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
					: previousOwnTableLock?.notice ?? null;
			const claimId = generateClaimId();
			const epoch = dryRun
				? this.leaseStore.peekNextEpoch()
				: this.leaseStore.allocateEpoch();
			const leaseToken = formatLeaseToken({ claimId, epoch });
			const lock: ClaimTableLockResult = {
				tableId,
				ownerId,
				acquiredAt: nowIso,
				expiresAt,
				note,
				occupancy,
				claimId,
				epoch,
				leaseToken,
			};
			if (dryRun) {
				return lock;
			}

			for (const lease of ownOverlapping) {
				this.leaseStore.markLeaseSuperseded(lease.leaseId, {
					supersededByClaimId: claimId,
					supersededByEpoch: epoch,
					nowIso,
				});
			}

			this.leaseStore.saveLease({
				leaseId: claimId,
				kind: "lock",
				space: tableId,
				path: [],
				depth: "subtree",
				facets: "*",
				holderSubjectId:
					subjectId ?? previousOwnTableLock?.holderSubjectId ?? null,
				holderAgentId: ownerId,
				planId: null,
				status: "claimed",
				expiresAt,
				acquiredAt: nowIso,
				updatedAt: nowIso,
				releasedAt: null,
				epoch,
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
	releaseTableLock(input: {
		tableId: string;
		ownerId: string;
		subjectId?: string | null;
		holderSubjectId?: string | null;
		leaseToken?: LeaseTokenInput;
		leaseTokens?: readonly LeaseTokenInput[];
	}): {
		released: boolean;
		claimId?: string;
		epoch?: number;
		leaseToken?: string;
	} {
		this.ensureSchema();
		const tableId = this.tableKeys.resolve(
			requireIdentifier(input.tableId, "tableId"),
		);
		const ownerId = requireIdentifier(input.ownerId, "ownerId");
		const subjectId = resolveInputSubject(input);
		const tokenInputs = collectTokenInputs(
			input.leaseToken,
			input.leaseTokens,
		);
		return this.events.atomically(this.db.transaction(() => {
			const tableLockCandidates = this.leaseStore
				.listLeases({
					space: tableId,
					kind: "lock",
					statuses: ["claimed", "updating"],
				})
				.filter((lease) => lease.path.length === 0);
			const ownerTableLocks = tableLockCandidates.filter(
				(lease) =>
					lease.holderAgentId === ownerId &&
					leaseSubjectMatches(lease, subjectId),
			);
			const existing =
				ownerTableLocks[ownerTableLocks.length - 1] ??
				tableLockCandidates[tableLockCandidates.length - 1];
			if (tokenInputs.length > 0) {
				const verification = this.leaseStore.verifyLeaseTokens(tokenInputs, {
					holderAgentId: ownerId,
					...(subjectId !== undefined
						? { holderSubjectId: subjectId }
						: {}),
				});
				if (!verification.valid) {
					throw leaseTokenFailureError(verification);
				}
			}
			if (
				existing?.kind !== "lock" ||
				!isActiveLeaseStatus(existing?.status ?? "")
			) {
				return { released: false };
			}
			if (
				existing.holderAgentId !== ownerId ||
				!leaseSubjectMatches(existing, subjectId)
			) {
				throw new RowLockNotOwnedError(tableId, ownerId);
			}
			if (
				tokenInputs.length > 0 &&
				!tokenInputs.some((token) => token.claimId === existing.leaseId)
			) {
				const token = tokenInputs[0] as LeaseToken;
				throw new LeaseTokenInvalidError({
					reason: "unknown",
					claimId: token.claimId,
					epoch: token.epoch,
					message: `Lease token '${token.claimId}:${token.epoch}' does not match lock '${existing.leaseId}'`,
				});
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
				tableId,
				nodeId: "",
				ownerId,
				expiresAt: null,
			});
			return attachHiddenLeaseFields(
				{ released: true },
				{
					claimId: existing.leaseId,
					epoch: existing.epoch,
					leaseToken:
						tryFormatLeaseToken({
							claimId: existing.leaseId,
							epoch: existing.epoch,
						}) ?? `${existing.leaseId}:${existing.epoch}`,
				},
			);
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
			claimId: lease.leaseId,
			epoch: lease.epoch,
			leaseToken:
				tryFormatLeaseToken({
					claimId: lease.leaseId,
					epoch: lease.epoch,
				}) ?? `${lease.leaseId}:${lease.epoch}`,
		}));
	}

	/** Alias for {@link commitWithVersionCheck}. */
	commit<T>(
		input: CommitWithVersionCheckInput<T>,
	): CommitWithVersionCheckResult<T> {
		return this.commitWithVersionCheck(input);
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
		const subjectId = resolveInputSubject(input);
		const tokenInputs = collectTokenInputs(input.leaseToken, input.leaseTokens);
		const properties = normalizePropertyScope(input.properties);
		const coreScope = createTableRowScope(tableId, nodeId, properties);
		const dryRun = input.dryRun === true;
		let summaryJson: string | null = null;
		if (input.summary !== undefined) {
			const serialized = JSON.stringify(input.summary);
			summaryJson = serialized === undefined ? null : serialized;
		}

		return this.events.atomically(this.db.transaction(() => {
			let effectiveActorId = actorId ?? requireLockByOwner ?? null;
			let tokensPresented = false;
			if (tokenInputs.length > 0) {
				const verified = this.verifyPresentedLeaseTokens(tokenInputs, {
					nowIso,
					actorId: input.actorId,
					fallbackOwner: requireLockByOwner,
					subjectId,
					requiredScopes: [coreScope],
				});
				tokensPresented = verified.presented;
				if (input.actorId === undefined && verified.actorId !== null) {
					effectiveActorId = verified.actorId;
				}
			}
			if (requireLockByOwner !== undefined) {
				const lockScope = createTableRowScope(tableId, nodeId, [
					WILDCARD_PROPERTY,
				]);
				const lock = this.leaseStore
					.findOverlappingLeases(lockScope, { nowIso })
					.find(
						(lease) =>
							lease.holderAgentId === requireLockByOwner &&
							leaseSubjectMatches(lease, subjectId) &&
							(lease.kind === "lock" ||
								(lease.kind === "claim" &&
									lease.depth === "self" &&
									lease.facets === "*")),
					);
				if (!lock) {
					throw new RowLockNotOwnedError(nodeId, requireLockByOwner);
				}
			}

			const effectiveMode = resolveOccupancyMode(
				this.occupancyMode,
				input.occupancy,
			);
			const violations = this.collectViolations(
				{
					tableId,
					nodeId,
					actorId: effectiveActorId,
					properties,
					coreScope,
					nowIso,
					nowMs,
				},
				true,
			);
			const occupancy = this.applyOccupancyPolicy(
				input.occupancy,
				dryRun,
				properties,
				violations,
				tokensPresented
					? {
							decision:
								violations.length === 0
									? "allow"
									: effectiveMode === "enforce"
										? "deny"
										: "warn",
							reason:
								violations.length > 0
									? "OCCUPANCY_CONFLICT"
									: "NONE",
						}
					: {},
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
				[nodeId, tableId, nextVersion, effectiveActorId, nowIso],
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
				[
					tableId,
					nodeId,
					op,
					nextVersion,
					effectiveActorId,
					nowIso,
					summaryJson,
				],
			);
			const seq = Number(logResult.lastInsertRowid);
			this.events.publish({
				type: "change",
				seq,
				tableId,
				nodeId,
				op,
				version: nextVersion,
				actorId: effectiveActorId,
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
