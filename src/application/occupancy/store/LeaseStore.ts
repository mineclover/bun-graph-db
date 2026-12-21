/**
 * @packageDocumentation
 * Portable unified lease storage for workspace claims and row/table locks.
 * Every lease is addressed by a canonical {@link Scope} and persisted in the
 * `leases` table; overlap checks and writes run in one SQLite transaction.
 */

import {
	covers,
	normalizeFacets,
	normalizeScope,
	overlaps,
	type Scope,
	type ScopeDepth,
	type ScopeFacets,
	WILDCARD_FACET,
} from "@/application/occupancy/core/index.js";
import { TableKeyResolver } from "@/application/services/TableKeyResolver.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	type LeaseToken,
	type LeaseTokenInput,
	type LeaseTokenInvalidReason,
	type LeaseTokenVerification,
	parseLeaseTokenValue,
	verifyLeaseTokenRecord,
} from "./FencingToken.js";

export const LEASES_TABLE = "leases";
export const LEASE_EPOCH_STATE_TABLE = "lease_epoch_state";
/** Alias for {@link LEASE_EPOCH_STATE_TABLE}. */
export const LEASE_EPOCH_TABLE = LEASE_EPOCH_STATE_TABLE;

export type LeaseKind = "claim" | "lock";

export type LeaseStatus =
	| "claimed"
	| "updating"
	| "completed"
	| "aborted"
	| "expired"
	| "released";

export const ACTIVE_LEASE_STATUSES: readonly LeaseStatus[] = [
	"claimed",
	"updating",
];

const LEASE_STATUSES: ReadonlySet<string> = new Set<LeaseStatus>([
	"claimed",
	"updating",
	"completed",
	"aborted",
	"expired",
	"released",
]);

const LEASE_KINDS: ReadonlySet<string> = new Set<LeaseKind>([
	"claim",
	"lock",
]);

/** Columns of the `leases` table, in physical order. */
export const LEASE_COLUMNS = [
	"lease_id",
	"kind",
	"space",
	"path_json",
	"depth",
	"facets_json",
	"holder_subject_id",
	"holder_agent_id",
	"plan_id",
	"status",
	"expires_at",
	"acquired_at",
	"updated_at",
	"released_at",
	"epoch",
	"notice",
	"metadata_json",
	"handoff_summary",
	"resulting_version",
	"lamport",
] as const;

export const LEASE_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS ${LEASES_TABLE} (
  lease_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('claim', 'lock')),
  space TEXT NOT NULL,
  path_json TEXT NOT NULL,
  depth TEXT NOT NULL CHECK (depth IN ('self', 'subtree')),
  facets_json TEXT NOT NULL,
  holder_subject_id TEXT,
  holder_agent_id TEXT NOT NULL,
  plan_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('claimed', 'updating', 'completed', 'aborted', 'expired', 'released')),
  expires_at TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  released_at TEXT,
  epoch INTEGER NOT NULL DEFAULT 1,
  notice TEXT,
  metadata_json TEXT,
  handoff_summary TEXT,
  resulting_version INTEGER,
  lamport INTEGER NOT NULL DEFAULT 0
);`,
	`CREATE INDEX IF NOT EXISTS idx_leases_space_status_expires
  ON ${LEASES_TABLE}(space, status, expires_at);`,
	`CREATE INDEX IF NOT EXISTS idx_leases_space_kind_status_expires
  ON ${LEASES_TABLE}(space, kind, status, expires_at);`,
	`CREATE INDEX IF NOT EXISTS idx_leases_space_path_status
  ON ${LEASES_TABLE}(space, path_json, status);`,
	`CREATE TABLE IF NOT EXISTS ${LEASE_EPOCH_STATE_TABLE} (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch INTEGER NOT NULL
);`,
	`INSERT OR IGNORE INTO ${LEASE_EPOCH_STATE_TABLE} (id, epoch) VALUES (1, 0);`,
] as const;

export interface LeaseRecord {
	leaseId: string;
	kind: LeaseKind;
	space: string;
	path: readonly string[];
	depth: ScopeDepth;
	facets: ScopeFacets;
	holderSubjectId: string | null;
	holderAgentId: string;
	planId: string | null;
	status: LeaseStatus;
	expiresAt: string;
	acquiredAt: string;
	updatedAt: string;
	releasedAt: string | null;
	epoch: number;
	notice: string | null;
	metadata: Record<string, unknown> | null;
	handoffSummary: string | null;
	resultingVersion: number | null;
	lamport: number;
	/** Canonical protocol scope derived from the stored columns. */
	scope: Scope;
}

/**
 * Input for creating or replacing a lease. `scope` is accepted only so a
 * {@link LeaseRecord} can be passed back unchanged; it is ignored and rebuilt
 * from `space`, `path`, `depth`, and `facets`.
 */
export interface LeaseInput {
	leaseId: string;
	kind: LeaseKind;
	space: string;
	path?: readonly string[];
	depth?: ScopeDepth;
	facets?: ScopeFacets;
	holderSubjectId?: string | null;
	holderAgentId: string;
	planId?: string | null;
	status?: LeaseStatus;
	expiresAt: string;
	acquiredAt: string;
	updatedAt?: string;
	releasedAt?: string | null;
	epoch?: number;
	notice?: string | null;
	metadata?: Record<string, unknown> | null;
	handoffSummary?: string | null;
	resultingVersion?: number | null;
	lamport?: number;
	scope?: Scope;
}

export interface LeaseQuery {
	space?: string;
	kind?: LeaseKind;
	statuses?: readonly LeaseStatus[];
	/** Matches a row lease whose single path segment equals this node id. */
	nodeId?: string;
	/** Matches the exact stored path. */
	path?: readonly string[];
	/** Restrict to `claimed`/`updating` and drop lapsed leases. */
	activeOnly?: boolean;
	/** Drop leases whose `expires_at` is at or before `nowIso`. */
	excludeExpired?: boolean;
	nowIso?: string;
	orderBy?: "acquired_asc" | "updated_desc" | "lamport_desc" | "expires_asc";
	limit?: number;
}

export interface OverlapQuery {
	nowIso?: string;
	kinds?: readonly LeaseKind[];
	excludeLeaseId?: string;
	excludeHolderAgentId?: string | null;
	includeExpired?: boolean;
}

export interface AcquireLeaseOptions extends OverlapQuery {
	/** Same-agent overlaps are allowed when true (default: strict). */
	allowSameHolder?: boolean;
}

export interface VerifyLeaseTokenOptions {
	nowIso?: string;
	nowMs?: number;
	highWaterMark?: number;
	holderAgentId?: string | null;
	holderSubjectId?: string | null;
	kinds?: readonly LeaseKind[];
	requiredScopes?: readonly Scope[];
}

export interface VerifyLeaseTokensOptions
	extends Omit<VerifyLeaseTokenOptions, "requiredScopes"> {
	requiredScopes?: readonly Scope[];
}

export type LeaseTokenSetVerification =
	| {
			valid: true;
			tokens: LeaseToken[];
			leases: LeaseRecord[];
	  }
	| {
			valid: false;
			reason: LeaseTokenInvalidReason | "coverage";
			message: string;
			token: LeaseToken;
			lease?: LeaseRecord;
			uncoveredScopes?: Scope[];
			tokens?: LeaseToken[];
			leases?: LeaseRecord[];
	  };

export class LeaseConflictError extends Error {
	readonly code = "LEASE_CONFLICT" as const;
	readonly conflicts: LeaseRecord[];

	constructor(conflicts: LeaseRecord[], message?: string) {
		super(
			message ??
				`Lease overlaps ${conflicts.length} active lease(s): ${conflicts
					.map((lease) => lease.leaseId)
					.join(", ")}`,
		);
		this.name = "LeaseConflictError";
		this.conflicts = conflicts;
	}
}

interface LeaseRow {
	lease_id: string;
	kind: string;
	space: string;
	path_json: string;
	depth: string;
	facets_json: string;
	holder_subject_id: string | null;
	holder_agent_id: string;
	plan_id: string | null;
	status: string;
	expires_at: string;
	acquired_at: string;
	updated_at: string;
	released_at: string | null;
	epoch: number | bigint;
	notice: string | null;
	metadata_json: string | null;
	handoff_summary: string | null;
	resulting_version: number | bigint | null;
	lamport: number | bigint;
}

interface LegacyClaimRow {
	claim_id: string;
	table_id: string;
	node_id: string;
	agent_id: string;
	plan_id: string;
	properties_json: string;
	status: string;
	notice: string | null;
	metadata_json: string | null;
	handoff_summary: string | null;
	resulting_version: number | bigint | null;
	lamport: number | bigint;
	acquired_at: string;
	expires_at: string;
	updated_at: string;
	released_at: string | null;
}

interface LegacyLockRow {
	node_id: string;
	table_id: string;
	owner_id: string;
	acquired_at: string;
	expires_at: string;
	note: string | null;
}

const SELECT_LEASE_COLUMNS = LEASE_COLUMNS.join(", ");

const INSERT_LEASE_SQL = `INSERT INTO ${LEASES_TABLE} (${SELECT_LEASE_COLUMNS})
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(lease_id) DO UPDATE SET
  kind = excluded.kind,
  space = excluded.space,
  path_json = excluded.path_json,
  depth = excluded.depth,
  facets_json = excluded.facets_json,
  holder_subject_id = excluded.holder_subject_id,
  holder_agent_id = excluded.holder_agent_id,
  plan_id = excluded.plan_id,
  status = excluded.status,
  expires_at = excluded.expires_at,
  acquired_at = excluded.acquired_at,
  updated_at = excluded.updated_at,
  released_at = excluded.released_at,
  epoch = excluded.epoch,
  notice = excluded.notice,
  metadata_json = excluded.metadata_json,
  handoff_summary = excluded.handoff_summary,
  resulting_version = excluded.resulting_version,
  lamport = excluded.lamport`;

const INSERT_LEASE_IGNORE_SQL = `INSERT OR IGNORE INTO ${LEASES_TABLE} (${SELECT_LEASE_COLUMNS})
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** Deterministic lock lease id: `lock:<space>:<nodeId>` or `lock:<space>:`. */
export function createLockLeaseId(
	space: string,
	path: readonly string[] = [],
): string {
	return `lock:${space}:${path.join("/")}`;
}

export function isActiveLeaseStatus(status: string): status is LeaseStatus {
	return status === "claimed" || status === "updating";
}

export function isLeaseExpired(expiresAt: string, nowMs: number): boolean {
	const expiresMs = Date.parse(expiresAt);
	return Number.isNaN(expiresMs) || expiresMs <= nowMs;
}

/** Whether a stored lease is currently claimed/updating and unexpired. */
export function isActiveLease(lease: LeaseRecord, nowMs: number): boolean {
	return (
		(lease.status === "claimed" || lease.status === "updating") &&
		!isLeaseExpired(lease.expiresAt, nowMs)
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Whether the leases cover a target write scope. A `self` target with an
 * explicit facet list may be covered collectively by leases holding disjoint
 * facets, mirroring multi-column writes authorized by a token set.
 */
function leasesCoverScope(
	scope: Scope,
	leases: readonly LeaseRecord[],
): boolean {
	if (leases.some((lease) => covers(lease.scope, scope))) {
		return true;
	}
	if (
		scope.depth === "self" &&
		scope.facets !== WILDCARD_FACET &&
		scope.facets.length > 0
	) {
		return scope.facets.every((facet) =>
			leases.some((lease) =>
				covers(lease.scope, { ...scope, facets: [facet] }),
			),
		);
	}
	return false;
}

function parseJsonArray(raw: string): string[] {
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string");
	} catch {
		return [];
	}
}

function parseFacetsJson(raw: string): ScopeFacets {
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (parsed === WILDCARD_FACET) return WILDCARD_FACET;
		if (Array.isArray(parsed)) {
			const facets = parsed.filter(
				(item): item is string => typeof item === "string",
			);
			if (facets.includes(WILDCARD_FACET)) return WILDCARD_FACET;
			if (facets.length > 0) return normalizeFacets(facets);
		}
	} catch {
		// Fall through to the wildcard default.
	}
	return WILDCARD_FACET;
}

function parseMetadataJson(raw: string | null): Record<string, unknown> | null {
	if (raw === null || raw.length === 0) return null;
	try {
		const parsed = JSON.parse(raw) as unknown;
		return isRecord(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function serializeOptionalJson(
	value: Record<string, unknown> | null | undefined,
): string | null {
	if (value === undefined || value === null) return null;
	const serialized = JSON.stringify(value);
	return serialized === undefined ? null : serialized;
}

function normalizeLegacyFacets(raw: string | null): ScopeFacets {
	if (!raw) return WILDCARD_FACET;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!Array.isArray(parsed)) return WILDCARD_FACET;
		const cleaned: string[] = [];
		for (const item of parsed) {
			if (typeof item !== "string") continue;
			const trimmed = item.trim();
			if (trimmed.length === 0) continue;
			if (trimmed === WILDCARD_FACET) return WILDCARD_FACET;
			cleaned.push(trimmed);
		}
		if (cleaned.length === 0) return WILDCARD_FACET;
		return normalizeFacets(cleaned);
	} catch {
		return WILDCARD_FACET;
	}
}

function normalizeLegacyStatus(raw: string): LeaseStatus {
	if (LEASE_STATUSES.has(raw)) return raw as LeaseStatus;
	return "claimed";
}

function normalizeNowMs(nowIso: string | undefined): number {
	if (nowIso === undefined) return Date.now();
	const parsed = Date.parse(nowIso);
	return Number.isNaN(parsed) ? Date.now() : parsed;
}

function leaseRowToRecord(row: LeaseRow): LeaseRecord {
	const path = parseJsonArray(row.path_json);
	const depth: ScopeDepth = row.depth === "subtree" ? "subtree" : "self";
	const facets = parseFacetsJson(row.facets_json);
	let scope: Scope;
	try {
		scope = normalizeScope({ space: row.space, path, depth, facets });
	} catch {
		scope = normalizeScope({
			space: row.space,
			path: [],
			depth: "self",
			facets: WILDCARD_FACET,
		});
	}
	return {
		leaseId: row.lease_id,
		kind: row.kind === "lock" ? "lock" : "claim",
		space: row.space,
		path: scope.path,
		depth: scope.depth,
		facets: scope.facets,
		holderSubjectId: row.holder_subject_id,
		holderAgentId: row.holder_agent_id,
		planId: row.plan_id,
		status: normalizeLegacyStatus(row.status),
		expiresAt: row.expires_at,
		acquiredAt: row.acquired_at,
		updatedAt: row.updated_at,
		releasedAt: row.released_at,
		epoch: Number(row.epoch ?? 1),
		notice: row.notice,
		metadata: parseMetadataJson(row.metadata_json),
		handoffSummary: row.handoff_summary,
		resultingVersion:
			row.resulting_version === null ? null : Number(row.resulting_version),
		lamport: Number(row.lamport ?? 0),
		scope,
	};
}

/**
 * Portable authoritative store for workspace claims (`kind: "claim"`) and row
 * or table locks (`kind: "lock"`). All SQL goes through {@link ISqliteDatabase},
 * so the same code runs on Node 26, sql.js, and Cloudflare Durable Objects.
 */
export class LeaseStore {
	private readonly tableKeys: TableKeyResolver;

	private schemaReady = false;

	constructor(private readonly db: ISqliteDatabase) {
		this.tableKeys = new TableKeyResolver(db);
	}

	/** Creates the `leases` table and indexes, then migrates legacy rows. Idempotent. */
	ensureSchema(): void {
		if (this.schemaReady) return;
		this.db.transaction(() => {
			this.createSchemaInternal();
			this.migrateLegacyTablesInternal();
			this.normalizeStoredSpacesInternal();
			this.syncEpochStateInternal();
		})();
		this.schemaReady = true;
	}

	/**
	 * One-way upgrade importer that copies pre-v15 `agent_workspace_claims` and
	 * `node_locks` rows into `leases` without modifying or dropping the legacy
	 * tables (migration `v17` drops them after import). Deterministic lease ids
	 * and `INSERT OR IGNORE` make repeated runs idempotent.
	 */
	migrateLegacyTables(): number {
		if (!this.schemaReady) {
			let migrated = 0;
			this.db.transaction(() => {
				this.createSchemaInternal();
				migrated = this.migrateLegacyTablesInternal();
				this.normalizeStoredSpacesInternal();
				this.syncEpochStateInternal();
			})();
			this.schemaReady = true;
			return migrated;
		}
		return this.db.transaction(() => {
			const migrated = this.migrateLegacyTablesInternal();
			this.normalizeStoredSpacesInternal();
			this.syncEpochStateInternal();
			return migrated;
		})();
	}

	private createSchemaInternal(): void {
		for (const statement of LEASE_SCHEMA_STATEMENTS) {
			this.db.exec(statement);
		}
	}

	private tableExists(name: string): boolean {
		return Boolean(
			this.db
				.query<{ name: string }, [string]>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
				)
				.get(name),
		);
	}

	private resolveSpace(raw: string): string {
		try {
			return this.tableKeys.resolve(raw);
		} catch {
			return raw;
		}
	}

	private migrateLegacyTablesInternal(): number {
		let migrated = 0;
		if (this.tableExists("agent_workspace_claims")) {
			const rows = this.db
				.query<LegacyClaimRow, []>(
					`SELECT * FROM agent_workspace_claims`,
				)
				.all();
			for (const row of rows) {
				if (typeof row.claim_id !== "string" || row.claim_id.length === 0) {
					continue;
				}
				const space = this.resolveSpace(String(row.table_id ?? ""));
				const nodeId =
					typeof row.node_id === "string" ? row.node_id : String(row.node_id ?? "");
				const path = nodeId.length > 0 ? [nodeId] : [];
				const facets = normalizeLegacyFacets(row.properties_json ?? null);
				const acquiredAt = String(row.acquired_at ?? row.updated_at ?? "");
				const expiresAt = String(row.expires_at ?? acquiredAt);
				const updatedAt = String(row.updated_at ?? acquiredAt);
				const result = this.db.run(INSERT_LEASE_IGNORE_SQL, [
					row.claim_id,
					"claim",
					space,
					JSON.stringify(path),
					"self",
					JSON.stringify(facets),
					null,
					String(row.agent_id ?? ""),
					row.plan_id === null || row.plan_id === undefined
						? null
						: String(row.plan_id),
					normalizeLegacyStatus(String(row.status ?? "claimed")),
					expiresAt,
					acquiredAt,
					updatedAt,
					row.released_at ?? null,
					1,
					row.notice ?? null,
					row.metadata_json ?? null,
					row.handoff_summary ?? null,
					row.resulting_version === null ||
					row.resulting_version === undefined
						? null
						: Number(row.resulting_version),
					Number(row.lamport ?? 0),
				]);
				migrated += result.changes;
			}
		}

		if (this.tableExists("node_locks")) {
			const rows = this.db
				.query<LegacyLockRow, []>(`SELECT * FROM node_locks`)
				.all();
			for (const row of rows) {
				const nodeId =
					typeof row.node_id === "string" ? row.node_id : String(row.node_id ?? "");
				const path = nodeId.length > 0 ? [nodeId] : [];
				const space = this.resolveSpace(String(row.table_id ?? ""));
				const leaseId = createLockLeaseId(space, path);
				const acquiredAt = String(row.acquired_at ?? row.expires_at ?? "");
				const expiresAt = String(row.expires_at ?? acquiredAt);
				const result = this.db.run(INSERT_LEASE_IGNORE_SQL, [
					leaseId,
					"lock",
					space,
					JSON.stringify(path),
					"subtree",
					JSON.stringify(WILDCARD_FACET),
					null,
					String(row.owner_id ?? ""),
					null,
					"claimed",
					expiresAt,
					acquiredAt,
					acquiredAt,
					null,
					1,
					row.note ?? null,
					null,
					null,
					null,
					0,
				]);
				migrated += result.changes;
			}
		}
		return migrated;
	}

	private normalizeStoredSpacesInternal(): void {
		const spaces = this.db
			.query<{ space: string }, []>(
				`SELECT DISTINCT space FROM ${LEASES_TABLE}`,
			)
			.all();
		for (const row of spaces) {
			const canonical = this.resolveSpace(row.space);
			if (canonical !== row.space) {
				this.db.run(
					`UPDATE ${LEASES_TABLE} SET space = ? WHERE space = ?`,
					[canonical, row.space],
				);
			}
		}
	}

	private readEpochStateInternal(): number {
		const row = this.db
			.query<{ epoch: number | bigint }, []>(
				`SELECT epoch FROM ${LEASE_EPOCH_STATE_TABLE} WHERE id = 1`,
			)
			.get();
		return row ? Number(row.epoch) : 0;
	}

	private readMaxLeaseEpochInternal(): number {
		const row = this.db
			.query<{ max_epoch: number | bigint | null }, []>(
				`SELECT MAX(epoch) AS max_epoch FROM ${LEASES_TABLE}`,
			)
			.get();
		const value = row?.max_epoch;
		if (value === null || value === undefined) return 0;
		return Number(value);
	}

	/**
	 * Keeps the persistent high-water mark at least as large as every stored
	 * lease epoch, so legacy/direct rows stay valid after schema creation.
	 */
	private syncEpochStateInternal(): void {
		const stored = this.readEpochStateInternal();
		const maxLeaseEpoch = this.readMaxLeaseEpochInternal();
		const next = Math.max(stored, maxLeaseEpoch);
		if (next !== stored) {
			this.db.run(
				`INSERT INTO ${LEASE_EPOCH_STATE_TABLE} (id, epoch) VALUES (1, ?)
				 ON CONFLICT(id) DO UPDATE SET epoch = excluded.epoch`,
				[next],
			);
		}
	}

	/** Current persistent epoch high-water mark (never decreases). */
	getEpochHighWaterMark(): number {
		this.ensureSchema();
		return Math.max(
			this.readEpochStateInternal(),
			this.readMaxLeaseEpochInternal(),
		);
	}

	/** Alias for {@link getEpochHighWaterMark}. */
	getCurrentEpoch(): number {
		return this.getEpochHighWaterMark();
	}

	/** Read-only preview of the next epoch without consuming it. */
	peekNextEpoch(): number {
		const current = this.getEpochHighWaterMark();
		if (!Number.isSafeInteger(current) || current >= Number.MAX_SAFE_INTEGER) {
			throw new RangeError(
				"Lease epoch exhausted: the high-water mark reached Number.MAX_SAFE_INTEGER",
			);
		}
		return current + 1;
	}

	/**
	 * Atomically allocates the next strictly increasing epoch from the
	 * persistent high-water mark. Reused after restarts, row cleanup, and
	 * release: epochs are never reissued.
	 */
	allocateEpoch(): number {
		this.ensureSchema();
		return this.db.transaction(() => {
			const current = Math.max(
				this.readEpochStateInternal(),
				this.readMaxLeaseEpochInternal(),
			);
			if (!Number.isSafeInteger(current) || current >= Number.MAX_SAFE_INTEGER) {
				throw new RangeError(
					"Lease epoch exhausted: the high-water mark reached Number.MAX_SAFE_INTEGER",
				);
			}
			const next = current + 1;
			this.db.run(
				`INSERT INTO ${LEASE_EPOCH_STATE_TABLE} (id, epoch) VALUES (1, ?)
				 ON CONFLICT(id) DO UPDATE SET epoch = excluded.epoch`,
				[next],
			);
			return next;
		})();
	}

	/** Alias for {@link allocateEpoch}. */
	nextEpoch(): number {
		return this.allocateEpoch();
	}

	/** Marks a lease superseded by a newer grant without deleting its row. */
	markLeaseSuperseded(
		leaseId: string,
		params: {
			supersededByClaimId: string;
			supersededByEpoch: number;
			nowIso: string;
		},
	): LeaseRecord | null {
		this.ensureSchema();
		const existing = this.getLease(leaseId);
		if (!existing) return null;
		return this.updateLease(leaseId, {
			status: "aborted",
			releasedAt: params.nowIso,
			updatedAt: params.nowIso,
			metadata: {
				...(existing.metadata ?? {}),
				superseded: true,
				supersededByClaimId: params.supersededByClaimId,
				supersededByEpoch: params.supersededByEpoch,
				supersededAt: params.nowIso,
			},
		});
	}

	/**
	 * Verifies one presented lease token against the authoritative store:
	 * existence, high-water/forge checks, epoch match, supersede marker, active
	 * status, server-clock expiry, and optional owner identity.
	 */
	verifyLeaseToken(
		tokenInput: LeaseTokenInput,
		options: VerifyLeaseTokenOptions = {},
	): LeaseTokenVerification<LeaseRecord> {
		this.ensureSchema();
		const token = parseLeaseTokenValue(tokenInput);
		const lease = this.getLease(token.claimId);
		if (!lease) {
			return {
				valid: false,
				reason: "unknown",
				message: `Lease token '${token.claimId}:${token.epoch}' is unknown`,
				token,
			};
		}
		if (options.kinds !== undefined && !options.kinds.includes(lease.kind)) {
			return {
				valid: false,
				reason: "unknown",
				message: `Lease token '${token.claimId}:${token.epoch}' is not an allowed lease kind`,
				token,
				lease,
			};
		}
		const verified = verifyLeaseTokenRecord(token, lease, {
			nowIso: options.nowIso,
			nowMs: options.nowMs,
			highWaterMark:
				options.highWaterMark ?? this.getEpochHighWaterMark(),
			...(options.holderAgentId !== undefined
				? { holderAgentId: options.holderAgentId }
				: {}),
			...(options.holderSubjectId !== undefined
				? { holderSubjectId: options.holderSubjectId }
				: {}),
		});
		if (!verified.valid) return verified;
		if (options.requiredScopes !== undefined) {
			const uncovered = options.requiredScopes.filter(
				(scope) => !leasesCoverScope(scope, [lease]),
			);
			if (uncovered.length > 0) {
				return {
					valid: false,
					reason: "coverage",
					message: `Lease token '${token.claimId}:${token.epoch}' does not cover the requested scope`,
					token,
					lease,
					uncoveredScopes: uncovered,
				};
			}
		}
		return verified;
	}

	/**
	 * Verifies a presented token set and, when requested, that the union of the
	 * valid leases covers every required write scope.
	 */
	verifyLeaseTokens(
		tokensInput: readonly LeaseTokenInput[],
		options: VerifyLeaseTokensOptions = {},
	): LeaseTokenSetVerification {
		this.ensureSchema();
		const tokens = tokensInput.map((raw) => parseLeaseTokenValue(raw));
		if (tokens.length === 0) {
			return {
				valid: true,
				tokens: [],
				leases: [],
			};
		}
		const leases: LeaseRecord[] = [];
		for (const raw of tokens) {
			const verified = this.verifyLeaseToken(raw, {
				...options,
				requiredScopes: undefined,
			});
			if (!verified.valid) {
				return {
					valid: false,
					reason: verified.reason,
					message: verified.message,
					token: verified.token,
					...(verified.lease !== undefined
						? { lease: verified.lease }
						: {}),
					...(verified.uncoveredScopes !== undefined
						? { uncoveredScopes: verified.uncoveredScopes }
						: {}),
				};
			}
			leases.push(verified.lease);
		}
		if (options.requiredScopes !== undefined) {
			const uncoveredScopes = options.requiredScopes.filter(
				(scope) => !leasesCoverScope(scope, leases),
			);
			if (uncoveredScopes.length > 0) {
				return {
					valid: false,
					reason: "coverage",
					message: "Presented lease tokens do not cover the requested write scope",
					token: tokens[0] as LeaseToken,
					leases,
					uncoveredScopes,
					tokens,
				};
			}
		}
		return { valid: true, tokens, leases };
	}

	private normalizeInput(input: LeaseInput): LeaseRecord {
		if (typeof input.leaseId !== "string" || input.leaseId.trim().length === 0) {
			throw new RangeError("leaseId must be a non-empty string");
		}
		if (!LEASE_KINDS.has(input.kind)) {
			throw new RangeError("kind must be 'claim' or 'lock'");
		}
		const status = input.status ?? "claimed";
		if (!LEASE_STATUSES.has(status)) {
			throw new RangeError(`status must be one of: ${[...LEASE_STATUSES].join(", ")}`);
		}
		const space = this.resolveSpace(input.space);
		const scope = normalizeScope({
			space,
			path: input.path ?? [],
			depth: input.depth ?? "self",
			facets: input.facets ?? WILDCARD_FACET,
		});
		const acquiredAt = input.acquiredAt;
		const updatedAt = input.updatedAt ?? acquiredAt;
		const epoch = input.epoch ?? 1;
		const lamport = input.lamport ?? 0;
		if (!Number.isInteger(epoch) || epoch < 0) {
			throw new RangeError("epoch must be a non-negative integer");
		}
		if (!Number.isFinite(lamport)) {
			throw new RangeError("lamport must be a finite number");
		}
		return {
			leaseId: input.leaseId,
			kind: input.kind,
			space,
			path: scope.path,
			depth: scope.depth,
			facets: scope.facets,
			holderSubjectId: input.holderSubjectId ?? null,
			holderAgentId: input.holderAgentId,
			planId: input.planId ?? null,
			status,
			expiresAt: input.expiresAt,
			acquiredAt,
			updatedAt,
			releasedAt: input.releasedAt ?? null,
			epoch,
			notice: input.notice ?? null,
			metadata: input.metadata ?? null,
			handoffSummary: input.handoffSummary ?? null,
			resultingVersion: input.resultingVersion ?? null,
			lamport,
			scope,
		};
	}

	private writeLeaseRow(record: LeaseRecord): void {
		this.db.run(INSERT_LEASE_SQL, [
			record.leaseId,
			record.kind,
			record.space,
			JSON.stringify(record.path),
			record.depth,
			JSON.stringify(record.facets),
			record.holderSubjectId,
			record.holderAgentId,
			record.planId,
			record.status,
			record.expiresAt,
			record.acquiredAt,
			record.updatedAt,
			record.releasedAt,
			record.epoch,
			record.notice,
			serializeOptionalJson(record.metadata),
			record.handoffSummary,
			record.resultingVersion,
			record.lamport,
		]);
	}

	/** Reads one lease, or `null` when absent. */
	getLease(leaseId: string): LeaseRecord | null {
		this.ensureSchema();
		const row = this.db
			.query<LeaseRow, [string]>(
				`SELECT ${SELECT_LEASE_COLUMNS} FROM ${LEASES_TABLE} WHERE lease_id = ?`,
			)
			.get(leaseId);
		return row ? leaseRowToRecord(row) : null;
	}

	/** Inserts or fully replaces a lease row. */
	upsertLease(input: LeaseInput): LeaseRecord {
		this.ensureSchema();
		const record = this.normalizeInput(input);
		this.db.transaction(() => {
			this.writeLeaseRow(record);
		})();
		return record;
	}

	/** Alias for {@link upsertLease}. */
	saveLease(input: LeaseInput): LeaseRecord {
		return this.upsertLease(input);
	}

	/** Alias for {@link upsertLease}. */
	createLease(input: LeaseInput): LeaseRecord {
		return this.upsertLease(input);
	}

	/** Applies a partial update to an existing lease. */
	updateLease(leaseId: string, patch: Partial<LeaseInput>): LeaseRecord {
		this.ensureSchema();
		const existing = this.getLease(leaseId);
		if (!existing) {
			throw new Error(`Lease not found: '${leaseId}'`);
		}
		return this.upsertLease({
			...existing,
			...patch,
			leaseId: existing.leaseId,
			space: patch.space ?? existing.space,
		});
	}

	/** Deletes a lease row, returning whether a row was removed. */
	deleteLease(leaseId: string): boolean {
		this.ensureSchema();
		const result = this.db.run(
			`DELETE FROM ${LEASES_TABLE} WHERE lease_id = ?`,
			[leaseId],
		);
		return result.changes > 0;
	}

	/** Lists leases matching the query without altering state. */
	listLeases(query: LeaseQuery = {}): LeaseRecord[] {
		this.ensureSchema();
		const conditions: string[] = [];
		const params: Array<string | number> = [];
		if (query.space !== undefined) {
			conditions.push("space = ?");
			params.push(this.resolveSpace(query.space));
		}
		if (query.kind !== undefined) {
			conditions.push("kind = ?");
			params.push(query.kind);
		}
		if (query.statuses !== undefined) {
			if (query.statuses.length === 0) return [];
			conditions.push(
				`status IN (${query.statuses.map(() => "?").join(", ")})`,
			);
			params.push(...query.statuses);
		}
		if (query.path !== undefined) {
			conditions.push("path_json = ?");
			params.push(JSON.stringify(query.path));
		}
		if (query.nodeId !== undefined) {
			conditions.push("path_json = ?");
			params.push(JSON.stringify([query.nodeId]));
		}
		if (query.activeOnly === true) {
			conditions.push("status IN ('claimed', 'updating')");
		}
		let sql = `SELECT ${SELECT_LEASE_COLUMNS} FROM ${LEASES_TABLE}`;
		if (conditions.length > 0) {
			sql += ` WHERE ${conditions.join(" AND ")}`;
		}
		switch (query.orderBy) {
			case "updated_desc":
				sql += " ORDER BY updated_at DESC, lamport DESC";
				break;
			case "lamport_desc":
				sql += " ORDER BY lamport DESC, updated_at DESC";
				break;
			case "expires_asc":
				sql += " ORDER BY expires_at ASC, lease_id ASC";
				break;
			case "acquired_asc":
				sql += " ORDER BY acquired_at ASC, lease_id ASC";
				break;
			default:
				sql += " ORDER BY acquired_at ASC, lease_id ASC";
				break;
		}
		if (query.limit !== undefined) {
			const limit = Math.max(0, Math.trunc(query.limit));
			if (limit === 0) return [];
			sql += " LIMIT ?";
			params.push(limit);
		}
		let records = this.db
			.query<LeaseRow, Array<string | number>>(sql)
			.all(...params)
			.map(leaseRowToRecord);
		if (query.activeOnly === true || query.excludeExpired === true) {
			const nowMs = normalizeNowMs(query.nowIso);
			records = records.filter(
				(record) => !isLeaseExpired(record.expiresAt, nowMs),
			);
		}
		return records;
	}

	/** Lists claimed/updating, unexpired leases. */
	listActiveLeases(
		query: Omit<LeaseQuery, "activeOnly" | "excludeExpired"> = {},
	): LeaseRecord[] {
		return this.listLeases({
			...query,
			activeOnly: true,
			excludeExpired: true,
			nowIso: query.nowIso ?? new Date().toISOString(),
		});
	}

	/**
	 * Finds live leases in the same space whose stored scopes overlap `scope`
	 * according to the protocol overlap engine.
	 */
	findOverlappingLeases(
		scope: Scope,
		options: OverlapQuery = {},
	): LeaseRecord[] {
		this.ensureSchema();
		const space = this.resolveSpace(scope.space);
		const query: LeaseQuery = {
			space,
			orderBy: "acquired_asc",
			statuses: [...ACTIVE_LEASE_STATUSES],
		};
		if (
			options.kinds !== undefined &&
			options.kinds.length === 1 &&
			options.kinds[0] !== undefined
		) {
			query.kind = options.kinds[0];
		}
		const nowMs = normalizeNowMs(options.nowIso);
		return this.listLeases(query)
			.filter((lease) => {
				if (
					options.includeExpired !== true &&
					isLeaseExpired(lease.expiresAt, nowMs)
				) {
					return false;
				}
				if (
					options.kinds !== undefined &&
					!options.kinds.includes(lease.kind)
				) {
					return false;
				}
				if (
					options.excludeLeaseId !== undefined &&
					lease.leaseId === options.excludeLeaseId
				) {
					return false;
				}
				if (
					options.excludeHolderAgentId !== undefined &&
					options.excludeHolderAgentId !== null &&
					lease.holderAgentId === options.excludeHolderAgentId
				) {
					return false;
				}
				return overlaps({ ...scope, space }, lease.scope);
			})
			.sort(
				(left, right) =>
					left.acquiredAt.localeCompare(right.acquiredAt) ||
					left.leaseId.localeCompare(right.leaseId),
			);
	}

	/**
	 * Atomically checks for overlapping active leases and inserts/replaces the
	 * lease in one SQLite transaction. Throws {@link LeaseConflictError} without
	 * writing when any active lease overlaps.
	 */
	acquireLease(
		input: LeaseInput,
		options: AcquireLeaseOptions = {},
	): LeaseRecord {
		this.ensureSchema();
		const candidate = this.normalizeInput(input);
		const nowIso = options.nowIso ?? new Date().toISOString();
		return this.db.transaction(() => {
			const conflicts = this.findOverlappingLeases(candidate.scope, {
				nowIso,
				kinds: options.kinds,
				excludeLeaseId: options.excludeLeaseId ?? candidate.leaseId,
				excludeHolderAgentId: options.allowSameHolder
					? undefined
					: options.excludeHolderAgentId,
			}).filter(
				(lease) =>
					!options.allowSameHolder ||
					lease.holderAgentId !== candidate.holderAgentId,
			);
			if (conflicts.length > 0) {
				throw new LeaseConflictError(conflicts);
			}
			this.writeLeaseRow(candidate);
			return this.getLease(candidate.leaseId) ?? candidate;
		})();
	}
}
