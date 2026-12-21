import {
	createTableRowScope,
	intersectsFacets,
	normalizeScope,
	overlappingFacets,
	overlaps,
	type ScopeFacets,
} from "@/application/occupancy/core/index.js";
import {
	generateClaimId,
	isActiveLeaseStatus,
	LeaseStore,
	type LeaseRecord,
	type LeaseToken,
	type LeaseTokenInput,
	normalizeLeaseTokenList,
	tryFormatLeaseToken,
} from "@/application/occupancy/store/index.js";
import {
	LeaseRequiredError,
	LeaseTokenInvalidError,
	normalizePropertyScope,
	type OccupancyInspector,
	type OccupancyMode,
	type OccupancyReport,
	type OccupancyScope,
	type OccupancyViolation,
	WILDCARD_PROPERTY,
} from "@/application/services/OccupancyPolicy.js";
import { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import { TableKeyResolver } from "@/application/services/TableKeyResolver.js";
import type {
	WorkspaceEventPayload,
	WorkspaceEventSink,
} from "@/application/services/WorkspaceEvents.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";

const DEFAULT_CLAIM_TTL_MS = 60_000;
const DEFAULT_PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HANDOFF_LIMIT = 50;
const MAX_HANDOFF_LIMIT = 500;
const LEGACY_PLAN_PREFIX = "legacy:";

/** Highest Lamport value that still increments exactly in IEEE-754 doubles. */
export const MAX_LAMPORT = Number.MAX_SAFE_INTEGER;
/**
 * Default bound on how far a merged register may run ahead of the local clock.
 * Prevents a single snapshot from exhausting the Lamport space (clock poisoning)
 * while leaving ample headroom for replicas that were offline for a long time.
 */
export const DEFAULT_MAX_MERGE_LAMPORT_SKEW = 2 ** 32;

export const CRDT_SNAPSHOT_SCHEMA_VERSION = "bgdb-workspace-crdt/v2" as const;

/** Phases an awareness register can carry. */
export type WorkspacePhase =
	| "planned"
	| "claimed"
	| "updating"
	| "completed"
	| "aborted";

/** Claim lifecycle status; `expired` marks a lease that lapsed without completion. */
export type WorkspaceClaimStatus =
	| Exclude<WorkspacePhase, "planned">
	| "expired";

const REGISTER_PHASES: ReadonlySet<string> = new Set<WorkspacePhase>([
	"planned",
	"claimed",
	"updating",
	"completed",
	"aborted",
]);

const ACTIVE_REGISTER_PHASES: ReadonlySet<string> = new Set<WorkspacePhase>([
	"planned",
	"claimed",
	"updating",
]);

const LEGACY_REGISTER_TABLE = "agent_crdt_registers";
const REGISTER_TABLE = "agent_crdt_intents";

const WORKSPACE_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS agent_crdt_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  clock INTEGER NOT NULL
);`,
	`INSERT OR IGNORE INTO agent_crdt_clock (id, clock) VALUES (1, 0);`,
	`CREATE TABLE IF NOT EXISTS ${REGISTER_TABLE} (
  table_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  target_properties_json TEXT NOT NULL,
  notice TEXT,
  value_json TEXT,
  lamport INTEGER NOT NULL,
  hlc_ts TEXT NOT NULL,
  expires_at TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (table_id, node_id, agent_id, plan_id)
);`,
	`CREATE INDEX IF NOT EXISTS idx_agent_crdt_intents_node ON ${REGISTER_TABLE}(table_id, node_id, lamport DESC);`,
	// Legacy claims table kept for pre-WP3 databases until Checkpoint B retires it;
	// new claims are written only to the unified `leases` store.
	`CREATE TABLE IF NOT EXISTS agent_workspace_claims (
  claim_id TEXT PRIMARY KEY,
  table_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  properties_json TEXT NOT NULL,
  status TEXT NOT NULL,
  notice TEXT,
  metadata_json TEXT,
  handoff_summary TEXT,
  resulting_version INTEGER,
  lamport INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  released_at TEXT
);`,
	`CREATE INDEX IF NOT EXISTS idx_agent_workspace_claims_table_status ON agent_workspace_claims(table_id, status, expires_at);`,
	`CREATE INDEX IF NOT EXISTS idx_agent_workspace_claims_node ON agent_workspace_claims(table_id, node_id, status);`,
] as const;

export class WorkspaceClaimConflictError extends Error {
	readonly code = "WORKSPACE_CLAIM_CONFLICT" as const;
	readonly nodeId: string;
	readonly holderClaimId: string;
	readonly holderAgentId: string;
	readonly holderPlanId: string;
	readonly overlappingProperties: string[];
	readonly holderNotice: string | null;
	readonly expiresAt: string;

	constructor(params: {
		nodeId: string;
		holderClaimId: string;
		holderAgentId: string;
		holderPlanId: string;
		overlappingProperties: string[];
		holderNotice: string | null;
		expiresAt: string;
	}) {
		const overlapText = params.overlappingProperties.join(", ");
		super(
			`Workspace '${params.nodeId}' (${overlapText}) is claimed by '${params.holderAgentId}' (plan '${params.holderPlanId}') until ${params.expiresAt}`,
		);
		this.name = "WorkspaceClaimConflictError";
		this.nodeId = params.nodeId;
		this.holderClaimId = params.holderClaimId;
		this.holderAgentId = params.holderAgentId;
		this.holderPlanId = params.holderPlanId;
		this.overlappingProperties = params.overlappingProperties;
		this.holderNotice = params.holderNotice;
		this.expiresAt = params.expiresAt;
	}
}

export class WorkspaceClaimNotOwnedError extends Error {
	readonly code = "WORKSPACE_CLAIM_NOT_OWNED" as const;
	readonly claimId: string;
	readonly agentId: string;

	constructor(claimId: string, agentId: string, reason?: string) {
		super(
			`Workspace claim '${claimId}' is not actively owned by '${agentId}'${reason ? `: ${reason}` : ""}`,
		);
		this.name = "WorkspaceClaimNotOwnedError";
		this.claimId = claimId;
		this.agentId = agentId;
	}
}

export class WorkspaceClaimNotFoundError extends Error {
	readonly code = "WORKSPACE_CLAIM_NOT_FOUND" as const;
	readonly claimId: string;

	constructor(claimId: string) {
		super(`Workspace claim not found: '${claimId}'`);
		this.name = "WorkspaceClaimNotFoundError";
		this.claimId = claimId;
	}
}

/**
 * One awareness register. Keyed by `(tableId, nodeId, agentId, planId)`, so each
 * register has exactly one logical writer (the agent executing that plan) and a
 * plan's lifecycle (planned → claimed → updating → completed/aborted) overwrites
 * the same register instead of leaving stale intents behind.
 */
export interface CrdtRegisterRecord {
	tableId: string;
	nodeId: string;
	agentId: string;
	planId: string;
	phase: WorkspacePhase;
	targetProperties: string[];
	notice: string | null;
	value: Record<string, unknown> | null;
	lamport: number;
	hlcTs: string;
	/** When an active phase stops being relevant; `null` for terminal phases. */
	expiresAt: string | null;
	deleted: boolean;
}

export interface WorkspaceClaimRecord {
	claimId: string;
	tableId: string;
	nodeId: string;
	agentId: string;
	planId: string;
	properties: string[];
	status: WorkspaceClaimStatus;
	notice: string | null;
	metadata: Record<string, unknown> | null;
	handoffSummary: string | null;
	resultingVersion: number | null;
	lamport: number;
	acquiredAt: string;
	expiresAt: string;
	updatedAt: string;
	releasedAt: string | null;
	epoch: number;
	leaseToken: string;
}

export interface CrdtSnapshot {
	schemaVersion: typeof CRDT_SNAPSHOT_SCHEMA_VERSION;
	lamportClock: number;
	exportedAt: string;
	registers: CrdtRegisterRecord[];
}

export interface CrdtMergeResult {
	received: number;
	applied: number;
	skippedOlderOrEqual: number;
	lamportClock: number;
}

export interface CrdtPropertyConflict {
	tableId: string;
	nodeId: string;
	/** The contested property (`*` when only whole-node intents collide). */
	propertyKey: string;
	agents: Array<{
		agentId: string;
		planId: string;
		phase: WorkspacePhase;
		lamport: number;
		hlcTs: string;
		notice: string | null;
	}>;
}

export interface WorkspaceContextReport {
	tableId: string;
	nodeId: string | null;
	property: string | null;
	lamportClock: number;
	generatedAt: string;
	activeClaims: WorkspaceClaimRecord[];
	plannedIntents: CrdtRegisterRecord[];
	recentHandoffs: WorkspaceClaimRecord[];
	mergedRegisters: CrdtRegisterRecord[];
	conflicts: CrdtPropertyConflict[];
}

export interface AnnouncePlanInput {
	tableId: string;
	nodeId: string;
	agentId: string;
	planId: string;
	properties?: string[];
	/** How long the intent stays visible if never claimed. Defaults to 24h. */
	ttlMs?: number;
	notice?: string;
	metadata?: Record<string, unknown>;
	nowIso?: string;
}

export interface ClaimWorkspaceInput {
	/**
	 * Optional idempotency key. It may only name a new claim or the caller's own
	 * active claim for the same table, node, and plan.
	 */
	claimId?: string;
	tableId: string;
	nodeId: string;
	agentId: string;
	planId: string;
	properties?: string[];
	ttlMs?: number;
	notice?: string;
	metadata?: Record<string, unknown>;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	/** Authenticated subject id stored as the lease's `holderSubjectId`. */
	subjectId?: string | null;
	/** Alias for {@link subjectId}. */
	holderSubjectId?: string | null;
	nowIso?: string;
}

export interface ClaimWorkspaceResult {
	claim: WorkspaceClaimRecord;
	lamportClock: number;
	rowLockAcquired: boolean;
	overlappingPlans: CrdtRegisterRecord[];
	claimId: string;
	epoch: number;
	leaseToken: string;
}

export interface UpdateWorkspaceInput {
	claimId: string;
	agentId: string;
	/** Authenticated subject id checked against the lease's `holderSubjectId`. */
	subjectId?: string | null;
	/** Alias for {@link subjectId}. */
	holderSubjectId?: string | null;
	/** Occupancy mode for the revision commit; see `RowConcurrencyService`. */
	occupancy?: OccupancyMode;
	notice?: string;
	metadata?: Record<string, unknown>;
	expectedVersion?: number;
	op?: string;
	commitRevision?: boolean;
	ttlMs?: number;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	nowIso?: string;
}

export interface CompleteWorkspaceInput {
	claimId: string;
	agentId: string;
	/** Authenticated subject id checked against the lease's `holderSubjectId`. */
	subjectId?: string | null;
	/** Alias for {@link subjectId}. */
	holderSubjectId?: string | null;
	/** Occupancy mode for the revision commit; see `RowConcurrencyService`. */
	occupancy?: OccupancyMode;
	handoffSummary: string;
	notice?: string;
	updatedProperties?: string[];
	metadata?: Record<string, unknown>;
	expectedVersion?: number;
	commitRevision?: boolean;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	nowIso?: string;
}

export interface AbortWorkspaceInput {
	claimId: string;
	agentId: string;
	/** Authenticated subject id checked against the lease's `holderSubjectId`. */
	subjectId?: string | null;
	/** Alias for {@link subjectId}. */
	holderSubjectId?: string | null;
	reason?: string;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	nowIso?: string;
}

export interface AgentWorkspaceCrdtServiceOptions {
	/** See {@link DEFAULT_MAX_MERGE_LAMPORT_SKEW}. */
	maxMergeLamportSkew?: number;
	/** Shared authoritative lease store; defaults to one bound to the service DB. */
	leaseStore?: LeaseStore;
}

interface CrdtRegisterRow {
	table_id: string;
	node_id: string;
	agent_id: string;
	plan_id: string;
	phase: string;
	target_properties_json: string;
	notice: string | null;
	value_json: string | null;
	lamport: number | bigint;
	hlc_ts: string;
	expires_at: string | null;
	deleted: number | bigint;
}

interface LegacyRegisterRow {
	table_id: string;
	node_id: string;
	property_key: string;
	agent_id: string;
	plan_id: string | null;
	phase: string;
	target_properties_json: string;
	notice: string | null;
	value_json: string | null;
	lamport: number | bigint;
	hlc_ts: string;
	deleted: number | bigint;
}

interface WorkspaceClaimRow {
	claim_id: string;
	table_id: string;
	node_id: string;
	agent_id: string;
	holder_subject_id: string | null;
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
	epoch: number | bigint;
}

interface ClockRow {
	clock: number | bigint;
}

function requireNonEmpty(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new RangeError(`${field} must be a non-empty string`);
	}
	return value.trim();
}

/** Parses any `Date.parse`-able timestamp and returns its canonical ISO-8601 form. */
function canonicalIso(value: string, field: string): string {
	const ms = Date.parse(value);
	if (Number.isNaN(ms)) {
		throw new RangeError(`${field} must be a valid timestamp: ${value}`);
	}
	return new Date(ms).toISOString();
}

/**
 * Canonicalizes the caller clock so every stored timestamp shares one ISO format;
 * register ordering compares `hlcTs` lexicographically and relies on it.
 */
function resolveNow(nowIso?: string): { nowIso: string; nowMs: number } {
	if (nowIso === undefined) {
		const now = new Date();
		return { nowIso: now.toISOString(), nowMs: now.getTime() };
	}
	const canonical = canonicalIso(nowIso, "nowIso");
	return { nowIso: canonical, nowMs: Date.parse(canonical) };
}

function resolveTtlMs(ttlMs: number | undefined, fallback: number): number {
	if (ttlMs === undefined) {
		return fallback;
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

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
	if (!raw) {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		return isPlainObject(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseStringArray(raw: string | null): string[] {
	if (!raw) {
		return [WILDCARD_PROPERTY];
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (Array.isArray(parsed)) {
			return normalizePropertyScope(parsed.map((item) => String(item)));
		}
		return [WILDCARD_PROPERTY];
	} catch {
		return [WILDCARD_PROPERTY];
	}
}

function serializeOptionalObject(
	obj: Record<string, unknown> | null | undefined,
): string | null {
	if (obj === undefined || obj === null) {
		return null;
	}
	const serialized = JSON.stringify(obj);
	return serialized === undefined ? null : serialized;
}

function isExpired(expiresAt: string, nowMs: number): boolean {
	const ms = Date.parse(expiresAt);
	return Number.isNaN(ms) || ms <= nowMs;
}

function isActiveClaimStatus(status: string): boolean {
	return status === "claimed" || status === "updating";
}

/** Status as observed at `nowMs`: an active claim whose lease lapsed reads as `expired`. */
function effectiveClaimStatus(
	row: WorkspaceClaimRow,
	nowMs: number,
): WorkspaceClaimStatus {
	if (isActiveClaimStatus(row.status) && isExpired(row.expires_at, nowMs)) {
		return "expired";
	}
	return row.status as WorkspaceClaimStatus;
}

/** Whether a register still represents in-flight intent or occupancy at `nowMs`. */
export function isRegisterActive(
	register: Pick<CrdtRegisterRecord, "phase" | "deleted" | "expiresAt">,
	nowMs: number,
): boolean {
	if (register.deleted || !ACTIVE_REGISTER_PHASES.has(register.phase)) {
		return false;
	}
	return register.expiresAt === null || !isExpired(register.expiresAt, nowMs);
}

function toRegisterRecord(row: CrdtRegisterRow): CrdtRegisterRecord {
	return {
		tableId: row.table_id,
		nodeId: row.node_id,
		agentId: row.agent_id,
		planId: row.plan_id,
		phase: row.phase as WorkspacePhase,
		targetProperties: parseStringArray(row.target_properties_json),
		notice: row.notice,
		value: parseJsonObject(row.value_json),
		lamport: Number(row.lamport),
		hlcTs: row.hlc_ts,
		expiresAt: row.expires_at,
		deleted: Number(row.deleted) !== 0,
	};
}

function toClaimRecord(
	row: WorkspaceClaimRow,
	nowMs?: number,
): WorkspaceClaimRecord {
	const epoch = Number(row.epoch ?? 1);
	return {
		claimId: row.claim_id,
		tableId: row.table_id,
		nodeId: row.node_id,
		agentId: row.agent_id,
		planId: row.plan_id,
		properties: parseStringArray(row.properties_json),
		status:
			nowMs === undefined
				? (row.status as WorkspaceClaimStatus)
				: effectiveClaimStatus(row, nowMs),
		notice: row.notice,
		metadata: parseJsonObject(row.metadata_json),
		handoffSummary: row.handoff_summary,
		resultingVersion:
			row.resulting_version === null ? null : Number(row.resulting_version),
		lamport: Number(row.lamport),
		acquiredAt: row.acquired_at,
		expiresAt: row.expires_at,
		updatedAt: row.updated_at,
		releasedAt: row.released_at,
		epoch,
		leaseToken:
			tryFormatLeaseToken({ claimId: row.claim_id, epoch }) ??
			`${row.claim_id}:${epoch}`,
	};
}

function facetsToProperties(facets: ScopeFacets): string[] {
	return facets === "*" ? [WILDCARD_PROPERTY] : [...facets];
}

function leaseToClaimRow(lease: LeaseRecord): WorkspaceClaimRow {
	return {
		claim_id: lease.leaseId,
		table_id: lease.space,
		node_id: lease.path[0] ?? "",
		agent_id: lease.holderAgentId,
		holder_subject_id: lease.holderSubjectId,
		plan_id: lease.planId ?? "",
		properties_json: JSON.stringify(facetsToProperties(lease.facets)),
		status: lease.status,
		notice: lease.notice,
		metadata_json: serializeOptionalObject(lease.metadata),
		handoff_summary: lease.handoffSummary,
		resulting_version: lease.resultingVersion,
		lamport: lease.lamport,
		acquired_at: lease.acquiredAt,
		expires_at: lease.expiresAt,
		updated_at: lease.updatedAt,
		released_at: lease.releasedAt,
		epoch: lease.epoch,
	};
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
	holderSubjectId: string | null,
	subjectId: string | null | undefined,
): boolean {
	if (subjectId === undefined || subjectId === null) return true;
	return holderSubjectId === null || holderSubjectId === subjectId;
}

/** Deterministic JSON with sorted object keys, used as the final LWW tie-breaker. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(canonicalJson).join(",")}]`;
	}
	if (isPlainObject(value)) {
		const keys = Object.keys(value).sort();
		return `{${keys
			.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

function registerPayloadDigest(record: CrdtRegisterRecord): string {
	return canonicalJson({
		phase: record.phase,
		targetProperties: record.targetProperties,
		notice: record.notice,
		value: record.value,
		expiresAt: record.expiresAt,
		deleted: record.deleted,
	});
}

/**
 * Total order for the LWW register join (CvRDT): higher `lamport` wins, then the
 * later canonical `hlcTs`, then `agentId`, and finally the canonical payload, so
 * two distinct writes never compare equal and merge order can never matter.
 * Returns `> 0` if `candidate` strictly dominates `existing`, `0` only when they
 * are the same state, `< 0` otherwise.
 */
export function compareCrdtVersions(
	candidate: CrdtRegisterRecord,
	existing: CrdtRegisterRecord,
): number {
	if (candidate.lamport !== existing.lamport) {
		return candidate.lamport > existing.lamport ? 1 : -1;
	}
	if (candidate.hlcTs !== existing.hlcTs) {
		return candidate.hlcTs > existing.hlcTs ? 1 : -1;
	}
	if (candidate.agentId !== existing.agentId) {
		return candidate.agentId > existing.agentId ? 1 : -1;
	}
	const a = registerPayloadDigest(candidate);
	const b = registerPayloadDigest(existing);
	if (a === b) {
		return 0;
	}
	return a > b ? 1 : -1;
}

/** Validates one untrusted register from a remote snapshot and canonicalizes it. */
function parseIncomingRegister(
	raw: unknown,
	index: number,
	maxLamport: number,
): CrdtRegisterRecord {
	const at = `registers[${index}]`;
	if (!isPlainObject(raw)) {
		throw new RangeError(`${at} must be an object`);
	}
	const lamport = raw.lamport;
	if (
		typeof lamport !== "number" ||
		!Number.isSafeInteger(lamport) ||
		lamport < 0
	) {
		throw new RangeError(`${at}.lamport must be a non-negative safe integer`);
	}
	if (lamport > maxLamport) {
		throw new RangeError(
			`${at}.lamport ${lamport} exceeds the accepted bound ${maxLamport}`,
		);
	}
	const phase = raw.phase;
	if (typeof phase !== "string" || !REGISTER_PHASES.has(phase)) {
		throw new RangeError(
			`${at}.phase must be one of ${Array.from(REGISTER_PHASES).join(", ")}`,
		);
	}
	const targetProperties = raw.targetProperties;
	if (
		!Array.isArray(targetProperties) ||
		targetProperties.some((p) => typeof p !== "string")
	) {
		throw new RangeError(`${at}.targetProperties must be an array of strings`);
	}
	const notice = raw.notice ?? null;
	if (notice !== null && typeof notice !== "string") {
		throw new RangeError(`${at}.notice must be a string or null`);
	}
	const value = raw.value ?? null;
	if (value !== null && !isPlainObject(value)) {
		throw new RangeError(`${at}.value must be an object or null`);
	}
	const deleted = raw.deleted ?? false;
	if (typeof deleted !== "boolean") {
		throw new RangeError(`${at}.deleted must be a boolean`);
	}
	const expiresAtRaw = raw.expiresAt ?? null;
	if (expiresAtRaw !== null && typeof expiresAtRaw !== "string") {
		throw new RangeError(`${at}.expiresAt must be a timestamp string or null`);
	}
	return {
		tableId: requireNonEmpty(raw.tableId, `${at}.tableId`),
		nodeId: requireNonEmpty(raw.nodeId, `${at}.nodeId`),
		agentId: requireNonEmpty(raw.agentId, `${at}.agentId`),
		planId: requireNonEmpty(raw.planId, `${at}.planId`),
		phase: phase as WorkspacePhase,
		targetProperties: normalizePropertyScope(targetProperties as string[]),
		notice,
		value,
		lamport,
		hlcTs: canonicalIso(
			requireNonEmpty(raw.hlcTs, `${at}.hlcTs`),
			`${at}.hlcTs`,
		),
		expiresAt:
			expiresAtRaw === null
				? null
				: canonicalIso(expiresAtRaw, `${at}.expiresAt`),
		deleted,
	};
}

/**
 * Dual-plane collaborative agent workspace coordinator built exclusively on
 * `ISqliteDatabase` + `RowConcurrencyService`:
 *
 * 1. **Awareness plane (state-based CRDT LWW-Element-Map + Lamport clock)**:
 *    One register per `(table, node, agent, plan)` carries that plan's phase,
 *    target properties, notice, and expiry. Registers merge commutatively,
 *    associatively, and idempotently across replicas; overlap warnings are
 *    computed from target-property intersections among live registers.
 * 2. **Occupancy plane (property-scoped leases + unified row locks + CAS)**:
 *    Authoritative only within this database. Agents claim whole nodes (`*`) or
 *    property slices; disjoint claims coexist while overlapping claims fail closed
 *    with `WORKSPACE_CLAIM_CONFLICT`. A plan holds at most one active claim per node.
 */
export class AgentWorkspaceCrdtService {
	private schemaReady = false;
	private readonly db: ISqliteDatabase;
	private readonly concurrency: RowConcurrencyService;
	private readonly leaseStore: LeaseStore;
	private readonly maxMergeLamportSkew: number;
	private readonly tableKeys: TableKeyResolver;
	/** The concurrency layer's sink, so lock, revision, and claim events share one feed. */
	private readonly events: WorkspaceEventSink;

	constructor(
		db: ISqliteDatabase,
		concurrency?: RowConcurrencyService,
		options: AgentWorkspaceCrdtServiceOptions = {},
	) {
		this.db = db;
		this.tableKeys = new TableKeyResolver(db);
		this.leaseStore = options.leaseStore ?? new LeaseStore(db);
		this.concurrency =
			concurrency ??
			new RowConcurrencyService(db, {
				occupancyInspector: new WorkspaceClaimOccupancyInspector(
					db,
					this.leaseStore,
				),
				leaseStore: this.leaseStore,
			});
		this.events = this.concurrency.getEventSink();
		const skew = options.maxMergeLamportSkew ?? DEFAULT_MAX_MERGE_LAMPORT_SKEW;
		if (!Number.isSafeInteger(skew) || skew < 0) {
			throw new RangeError(
				"maxMergeLamportSkew must be a non-negative safe integer",
			);
		}
		this.maxMergeLamportSkew = skew;
	}

	/**
	 * Runs a mutating transaction and publishes the events derived from its
	 * result; nothing is published when the transaction throws or rolls back.
	 */
	private publishing<T>(
		work: () => T,
		toEvents: (result: T) => WorkspaceEventPayload[],
	): T {
		return this.events.atomically(() => {
			const result = work();
			if (this.events.hasListeners()) {
				for (const event of toEvents(result)) this.events.publish(event);
			}
			return result;
		});
	}

	ensureSchema(): void {
		this.concurrency.ensureSchema();
		this.leaseStore.ensureSchema();
		if (this.schemaReady) {
			return;
		}
		this.db.transaction(() => {
			const legacyExists = this.tableExists(LEGACY_REGISTER_TABLE);
			const registersExisted = this.tableExists(REGISTER_TABLE);
			for (const stmt of WORKSPACE_SCHEMA_STATEMENTS) {
				this.db.exec(stmt);
			}
			if (legacyExists && !registersExisted) {
				this.migrateLegacyRegisters();
			}
			this.migrateTableKeys();
		})();
		this.schemaReady = true;
	}

	getLamportClock(): number {
		this.ensureSchema();
		return this.readClock();
	}

	private tableExists(name: string): boolean {
		const row = this.db
			.query<{ name: string }, [string]>(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
			)
			.get(name);
		return Boolean(row);
	}

	/**
	 * One-time upgrade from the v1 `(table, node, propertyKey, agent)` registers.
	 * Rows are re-keyed by plan (rows without a plan get `legacy:<propertyKey>`),
	 * active phases receive an expiry derived from their timestamp, and rows that
	 * collapse onto the same new key are joined with the normal LWW order. The v1
	 * table is left in place, untouched.
	 */
	private migrateLegacyRegisters(): void {
		const rows = this.db
			.query<LegacyRegisterRow, []>(`SELECT * FROM ${LEGACY_REGISTER_TABLE}`)
			.all();
		for (const row of rows) {
			if (!REGISTER_PHASES.has(row.phase)) {
				continue;
			}
			const hlcMs = Date.parse(row.hlc_ts);
			if (Number.isNaN(hlcMs)) {
				continue;
			}
			const phase = row.phase as WorkspacePhase;
			const value = parseJsonObject(row.value_json);
			let expiresAt: string | null = null;
			if (phase === "planned") {
				expiresAt = new Date(hlcMs + DEFAULT_PLAN_TTL_MS).toISOString();
			} else if (phase === "claimed" || phase === "updating") {
				const leaseExpiry =
					typeof value?.expiresAt === "string"
						? Date.parse(value.expiresAt)
						: NaN;
				expiresAt = new Date(
					Number.isNaN(leaseExpiry)
						? hlcMs + DEFAULT_CLAIM_TTL_MS
						: leaseExpiry,
				).toISOString();
			}
			const planId =
				row.plan_id && row.plan_id.trim().length > 0
					? row.plan_id
					: `${LEGACY_PLAN_PREFIX}${row.property_key}`;
			this.joinRegister({
				tableId: this.tableKeys.resolve(row.table_id),
				nodeId: row.node_id,
				agentId: row.agent_id,
				planId,
				phase,
				targetProperties: parseStringArray(row.target_properties_json),
				notice: row.notice,
				value,
				lamport: Number(row.lamport),
				hlcTs: new Date(hlcMs).toISOString(),
				expiresAt,
				deleted: Number(row.deleted) !== 0,
			});
		}
	}

	/**
	 * Moves stored claim and register table keys to the canonical numeric table
	 * id. Registers that collapse onto the same key are joined with the normal
	 * LWW order. Idempotent: canonical keys are left untouched.
	 */
	private migrateTableKeys(): void {
		const registerTableIds = this.db
			.query<{ table_id: string }, []>(
				`SELECT DISTINCT table_id FROM ${REGISTER_TABLE}`,
			)
			.all();
		for (const { table_id: rawTableId } of registerTableIds) {
			const canonical = this.tableKeys.resolve(rawTableId);
			if (canonical === rawTableId) continue;
			const rows = this.db
				.query<CrdtRegisterRow, [string]>(
					`SELECT * FROM ${REGISTER_TABLE} WHERE table_id = ?`,
				)
				.all(rawTableId);
			for (const row of rows) {
				this.joinRegister({ ...toRegisterRecord(row), tableId: canonical });
				this.db.run(
					`DELETE FROM ${REGISTER_TABLE}
					 WHERE table_id = ? AND node_id = ? AND agent_id = ? AND plan_id = ?`,
					[row.table_id, row.node_id, row.agent_id, row.plan_id],
				);
			}
		}
	}

	private readClock(): number {
		const row = this.db
			.query<ClockRow, []>(`SELECT clock FROM agent_crdt_clock WHERE id = 1`)
			.get();
		return row ? Number(row.clock) : 0;
	}

	private tickClock(): number {
		const current = this.readClock();
		if (current >= MAX_LAMPORT) {
			throw new Error(
				"Lamport clock exhausted: the workspace clock reached Number.MAX_SAFE_INTEGER",
			);
		}
		const next = current + 1;
		this.db.run(`UPDATE agent_crdt_clock SET clock = ? WHERE id = 1`, [next]);
		return next;
	}

	private advanceClockTo(observedLamport: number): number {
		const current = this.readClock();
		const next = Math.max(current, observedLamport);
		if (next !== current) {
			this.db.run(`UPDATE agent_crdt_clock SET clock = ? WHERE id = 1`, [next]);
		}
		return next;
	}

	private readRegister(key: {
		tableId: string;
		nodeId: string;
		agentId: string;
		planId: string;
	}): CrdtRegisterRecord | null {
		const row = this.db
			.query<CrdtRegisterRow, [string, string, string, string]>(
				`SELECT * FROM ${REGISTER_TABLE}
				 WHERE table_id = ? AND node_id = ? AND agent_id = ? AND plan_id = ?`,
			)
			.get(key.tableId, key.nodeId, key.agentId, key.planId);
		return row ? toRegisterRecord(row) : null;
	}

	private writeRegister(record: CrdtRegisterRecord): void {
		this.db.run(
			`INSERT INTO ${REGISTER_TABLE} (
				table_id, node_id, agent_id, plan_id, phase, target_properties_json,
				notice, value_json, lamport, hlc_ts, expires_at, deleted
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(table_id, node_id, agent_id, plan_id) DO UPDATE SET
				phase = excluded.phase,
				target_properties_json = excluded.target_properties_json,
				notice = excluded.notice,
				value_json = excluded.value_json,
				lamport = excluded.lamport,
				hlc_ts = excluded.hlc_ts,
				expires_at = excluded.expires_at,
				deleted = excluded.deleted`,
			[
				record.tableId,
				record.nodeId,
				record.agentId,
				record.planId,
				record.phase,
				JSON.stringify(record.targetProperties),
				record.notice,
				serializeOptionalObject(record.value),
				record.lamport,
				record.hlcTs,
				record.expiresAt,
				record.deleted ? 1 : 0,
			],
		);
	}

	/** LWW join of one register into local state; returns whether it was applied. */
	private joinRegister(incoming: CrdtRegisterRecord): boolean {
		const existing = this.readRegister(incoming);
		if (existing && compareCrdtVersions(incoming, existing) <= 0) {
			return false;
		}
		this.writeRegister(incoming);
		return true;
	}

	/** Records a new local write for the agent's own `(table, node, agent, plan)` register. */
	private publishLocalRegister(
		params: Omit<CrdtRegisterRecord, "lamport" | "deleted"> & {
			deleted?: boolean;
		},
	): CrdtRegisterRecord {
		const record: CrdtRegisterRecord = {
			...params,
			deleted: params.deleted === true,
			lamport: this.tickClock(),
		};
		this.writeRegister(record);
		return record;
	}

	private readClaimRow(claimId: string): WorkspaceClaimRow | null {
		const lease = this.leaseStore.getLease(claimId);
		return lease && lease.kind === "claim" ? leaseToClaimRow(lease) : null;
	}

	private loadClaimRow(claimId: string): WorkspaceClaimRow {
		const row = this.readClaimRow(claimId);
		if (!row) {
			throw new WorkspaceClaimNotFoundError(claimId);
		}
		return row;
	}

	private requireLiveOwnedClaim(
		claimId: string,
		agentId: string,
		nowMs: number,
		subjectId?: string | null,
	): WorkspaceClaimRow {
		const row = this.readClaimRow(claimId);
		if (!row) {
			throw new WorkspaceClaimNotFoundError(claimId);
		}
		if (row.agent_id !== agentId) {
			throw new WorkspaceClaimNotOwnedError(
				claimId,
				agentId,
				"held by another agent",
			);
		}
		if (
			subjectId !== undefined &&
			subjectId !== null &&
			row.holder_subject_id !== null &&
			row.holder_subject_id !== subjectId
		) {
			throw new WorkspaceClaimNotOwnedError(
				claimId,
				agentId,
				"held by a different subject",
			);
		}
		if (!isActiveClaimStatus(row.status)) {
			throw new WorkspaceClaimNotOwnedError(
				claimId,
				agentId,
				`claim is ${row.status}`,
			);
		}
		if (isExpired(row.expires_at, nowMs)) {
			throw new WorkspaceClaimNotOwnedError(claimId, agentId, "lease expired");
		}
		return row;
	}

	private assertPresentedClaimTokens(params: {
		claimId: string;
		agentId: string;
		subjectId?: string | null;
		nowIso: string;
		leaseToken?: LeaseTokenInput;
		leaseTokens?: readonly LeaseTokenInput[];
		epoch?: number;
	}): void {
		const raw: unknown[] = [];
		if (params.leaseToken !== undefined) raw.push(params.leaseToken);
		if (params.leaseTokens !== undefined) raw.push(...params.leaseTokens);
		if (params.epoch !== undefined) {
			raw.push({ claimId: params.claimId, epoch: params.epoch });
		}
		if (raw.length === 0) return;
		const tokens = normalizeLeaseTokenList(raw);
		const verification = this.leaseStore.verifyLeaseTokens(tokens, {
			nowIso: params.nowIso,
			holderAgentId: params.agentId,
			...(params.subjectId !== undefined
				? { holderSubjectId: params.subjectId }
				: {}),
		});
		if (!verification.valid) {
			if (verification.reason === "coverage") {
				throw new LeaseRequiredError({
					scopes: verification.uncoveredScopes ?? [],
					message: verification.message,
				});
			}
			throw new LeaseTokenInvalidError({
				reason: verification.reason,
				claimId: verification.token.claimId,
				epoch: verification.token.epoch,
				message: verification.message,
			});
		}
		if (
			!verification.tokens.some(
				(token) => token.claimId === params.claimId,
			)
		) {
			const token = verification.tokens[0] as LeaseToken;
			throw new LeaseTokenInvalidError({
				reason: "unknown",
				claimId: token.claimId,
				epoch: token.epoch,
				message: `Lease token '${token.claimId}:${token.epoch}' does not match claim '${params.claimId}'`,
			});
		}
	}

	/**
	 * Releases explicit row locks owned by this agent for the node and reports
	 * whether a whole-node claim's implicit lock was also surrendered.
	 */
	private releaseOwnedRowLock(
		nodeId: string,
		agentId: string,
		tableId: string,
		implicitRelease: boolean,
		nowIso: string,
		subjectId?: string | null,
	): boolean {
		const locks = this.leaseStore
			.listLeases({
				space: tableId,
				kind: "lock",
				statuses: ["claimed", "updating"],
				nodeId,
			})
			.filter((lease) => lease.path.length === 1 && lease.path[0] === nodeId);
		if (
			locks.some(
				(lease) =>
					lease.holderAgentId !== agentId ||
					!leaseSubjectMatches(lease.holderSubjectId, subjectId),
			)
		) {
			return false;
		}
		let released = false;
		for (const lock of locks) {
			this.leaseStore.updateLease(lock.leaseId, {
				status: "released",
				releasedAt: nowIso,
				updatedAt: nowIso,
			});
			released = true;
		}
		const releasedWholeNode = released || implicitRelease;
		if (releasedWholeNode) {
			this.events.publish({
				type: "lock",
				state: "released",
				tableId,
				nodeId,
				ownerId: agentId,
				expiresAt: null,
				...this.concurrency.getLockEventPathExtras(tableId, nodeId),
			});
		}
		return releasedWholeNode;
	}

	/**
	 * Marks claims whose lease lapsed as `expired` so their record stops reading as
	 * active. Awareness registers are not rewritten: they carry their own expiry,
	 * which keeps every register single-writer.
	 */
	private markClaimsExpired(rows: WorkspaceClaimRow[], nowIso: string): void {
		for (const row of rows) {
			const lease = this.leaseStore.getLease(row.claim_id);
			if (lease && lease.kind === "claim" && isActiveLeaseStatus(lease.status)) {
				this.leaseStore.updateLease(row.claim_id, {
					status: "expired",
					updatedAt: nowIso,
					releasedAt: nowIso,
				});
			}
		}
	}

	/**
	 * Non-blocking broadcast announcing that an agent plans to modify a node or
	 * set of properties based on a work plan. Never blocks other agents. The intent
	 * stays visible until `ttlMs` elapses or the plan's claim supersedes it.
	 */
	announcePlan(input: AnnouncePlanInput): CrdtRegisterRecord {
		this.ensureSchema();
		const tableId = this.tableKeys.resolve(
			requireNonEmpty(input.tableId, "tableId"),
		);
		const nodeId = requireNonEmpty(input.nodeId, "nodeId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const planId = requireNonEmpty(input.planId, "planId");
		const targetProperties = normalizePropertyScope(input.properties);
		const ttlMs = resolveTtlMs(input.ttlMs, DEFAULT_PLAN_TTL_MS);
		const { nowIso, nowMs } = resolveNow(input.nowIso);

		return this.publishing(this.db.transaction(() =>
			this.publishLocalRegister({
				tableId,
				nodeId,
				agentId,
				planId,
				phase: "planned",
				targetProperties,
				notice: input.notice ?? null,
				value: input.metadata ?? null,
				hlcTs: nowIso,
				expiresAt: new Date(nowMs + ttlMs).toISOString(),
			}),
		), (register) => [planEvent(register)]);
	}

	/**
	 * Acquires an exclusive whole-node (`*`) or property-scoped workspace lease.
	 * Disjoint property claims on the same node coexist; overlapping claims fail
	 * closed with `WorkspaceClaimConflictError`. Claiming again under the same plan
	 * refreshes that plan's single claim on the node and widens it to the union of
	 * old and new properties.
	 */
	claimWorkspace(input: ClaimWorkspaceInput): ClaimWorkspaceResult {
		this.ensureSchema();
		const tableId = this.tableKeys.resolve(
			requireNonEmpty(input.tableId, "tableId"),
		);
		const nodeId = requireNonEmpty(input.nodeId, "nodeId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const planId = requireNonEmpty(input.planId, "planId");
		const requestedClaimId =
			input.claimId === undefined
				? undefined
				: requireNonEmpty(input.claimId, "claimId");
		const requestedProperties = normalizePropertyScope(input.properties);
		const ttlMs = resolveTtlMs(input.ttlMs, DEFAULT_CLAIM_TTL_MS);
		const subjectId = resolveInputSubject(input);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();

		return this.publishing(this.db.transaction(() => {
			const presentedTokens: unknown[] = [];
			if (input.leaseToken !== undefined) {
				presentedTokens.push(input.leaseToken);
			}
			if (input.leaseTokens !== undefined) {
				presentedTokens.push(...input.leaseTokens);
			}
			if (presentedTokens.length > 0) {
				const tokens = normalizeLeaseTokenList(presentedTokens);
				const verification = this.leaseStore.verifyLeaseTokens(tokens, {
					nowIso,
					holderAgentId: agentId,
					...(subjectId !== undefined
						? { holderSubjectId: subjectId }
						: {}),
				});
				if (!verification.valid) {
					if (verification.reason === "coverage") {
						throw new LeaseRequiredError({
							scopes: verification.uncoveredScopes ?? [],
							message: verification.message,
						});
					}
					throw new LeaseTokenInvalidError({
						reason: verification.reason,
						claimId: verification.token.claimId,
						epoch: verification.token.epoch,
						message: verification.message,
					});
				}
			}
			const activeLeases = this.leaseStore
				.listLeases({
					space: tableId,
					kind: "claim",
					statuses: ["claimed", "updating"],
					orderBy: "acquired_asc",
				})
				.filter(
					(lease) =>
						lease.path.length === 1 && lease.path[0] === nodeId,
				);
			this.markClaimsExpired(
				activeLeases
					.filter((lease) => isExpired(lease.expiresAt, nowMs))
					.map(leaseToClaimRow),
				nowIso,
			);
			const liveLeases = activeLeases.filter(
				(lease) => !isExpired(lease.expiresAt, nowMs),
			);
			const samePlanLease =
				liveLeases.find(
					(lease) =>
						lease.holderAgentId === agentId &&
						leaseSubjectMatches(lease.holderSubjectId, subjectId) &&
						(lease.planId ?? "") === planId,
				) ?? null;

			if (requestedClaimId !== undefined) {
				const existingLease = this.leaseStore.getLease(requestedClaimId);
				const existing =
					existingLease && existingLease.kind === "claim"
						? leaseToClaimRow(existingLease)
						: null;
				if (existing) {
					if (
						existing.agent_id !== agentId ||
						existing.table_id !== tableId ||
						existing.node_id !== nodeId ||
						existing.plan_id !== planId
					) {
						throw new WorkspaceClaimNotOwnedError(
							requestedClaimId,
							agentId,
							"claimId belongs to a different agent, node, or plan",
						);
					}
					if (samePlanLease?.leaseId !== requestedClaimId) {
						throw new WorkspaceClaimNotOwnedError(
							requestedClaimId,
							agentId,
							`claim is ${effectiveClaimStatus(existing, nowMs)} and cannot be reopened`,
						);
					}
				} else if (samePlanLease) {
					throw new RangeError(
						`Plan '${planId}' already holds claim '${samePlanLease.leaseId}' on '${nodeId}'; reuse that claimId or omit it`,
					);
				}
			}

			const claimId =
				samePlanLease?.leaseId ?? requestedClaimId ?? generateClaimId();
			const properties = samePlanLease
				? normalizePropertyScope([
						...facetsToProperties(samePlanLease.facets),
						...requestedProperties,
					])
				: requestedProperties;
			const isWholeNode = properties.includes(WILDCARD_PROPERTY);
			const claimScope = createTableRowScope(tableId, nodeId, properties);

			const overlapping = this.leaseStore
				.findOverlappingLeases(claimScope, { nowIso })
				.filter((lease) => lease.leaseId !== claimId)
				.sort((left, right) => {
					if (left.kind !== right.kind) {
						return left.kind === "claim" ? -1 : 1;
					}
					return (
						left.acquiredAt.localeCompare(right.acquiredAt) ||
						left.leaseId.localeCompare(right.leaseId)
					);
				});
			const supersededOwnLeases: LeaseRecord[] = [];
			for (const lease of overlapping) {
				const overlap = overlappingFacets(
					claimScope.facets,
					lease.scope.facets,
				);
				if (overlap.length === 0) {
					continue;
				}
				if (
					lease.holderAgentId === agentId &&
					leaseSubjectMatches(lease.holderSubjectId, subjectId)
				) {
					supersededOwnLeases.push(lease);
					continue;
				}
				if (lease.kind === "claim") {
					throw new WorkspaceClaimConflictError({
						nodeId,
						holderClaimId: lease.leaseId,
						holderAgentId: lease.holderAgentId,
						holderPlanId: lease.planId ?? "",
						overlappingProperties: overlap,
						holderNotice: lease.notice,
						expiresAt: lease.expiresAt,
					});
				}
				const isTableLock = lease.path.length === 0;
				throw new WorkspaceClaimConflictError({
					nodeId,
					holderClaimId: isTableLock
						? `table-lock:${lease.space}`
						: `row-lock:${lease.path[0] ?? nodeId}`,
					holderAgentId: lease.holderAgentId,
					holderPlanId: isTableLock ? "table-lock" : "row-lock",
					overlappingProperties: overlap,
					holderNotice: lease.notice,
					expiresAt: lease.expiresAt,
				});
			}

			const epoch = this.leaseStore.allocateEpoch();
			for (const lease of supersededOwnLeases) {
				if (lease.kind === "claim") {
					this.publishLocalRegister({
						tableId: lease.space,
						nodeId: lease.path[0] ?? nodeId,
						agentId: lease.holderAgentId,
						planId: lease.planId ?? "",
						phase: "aborted",
						targetProperties: facetsToProperties(lease.facets),
						notice: `Superseded by claim '${claimId}'`,
						value: {
							claimId: lease.leaseId,
							reason: "superseded",
							supersededByClaimId: claimId,
						},
						hlcTs: nowIso,
						expiresAt: null,
						deleted: true,
					});
				}
				this.leaseStore.markLeaseSuperseded(lease.leaseId, {
					supersededByClaimId: claimId,
					supersededByEpoch: epoch,
					nowIso,
				});
			}

			const rowLockAcquired = isWholeNode;
			if (isWholeNode) {
				this.events.publish({
					type: "lock",
					state: "held",
					tableId,
					nodeId,
					ownerId: agentId,
					expiresAt,
					...this.concurrency.getLockEventPathExtras(tableId, nodeId),
				});
			}
			const status: WorkspacePhase =
				samePlanLease?.status === "updating" ? "updating" : "claimed";
			const notice = input.notice ?? samePlanLease?.notice ?? null;
			const metadata =
				input.metadata ?? samePlanLease?.metadata ?? null;
			const register = this.publishLocalRegister({
				tableId,
				nodeId,
				agentId,
				planId,
				phase: status,
				targetProperties: this.inFlightScope(
					{ tableId, nodeId, agentId, planId },
					properties,
					nowMs,
				),
				notice,
				value: { ...(metadata ?? {}), claimId },
				hlcTs: nowIso,
				expiresAt,
			});

			// Ownership was verified above, so the upsert can only refresh this plan's own claim.
			this.leaseStore.saveLease({
				leaseId: claimId,
				kind: "claim",
				space: tableId,
				path: [nodeId],
				depth: "self",
				facets: isWholeNode ? "*" : properties,
				holderSubjectId:
					subjectId ?? samePlanLease?.holderSubjectId ?? null,
				holderAgentId: agentId,
				planId,
				status,
				expiresAt,
				acquiredAt: samePlanLease?.acquiredAt ?? nowIso,
				updatedAt: nowIso,
				releasedAt: samePlanLease?.releasedAt ?? null,
				epoch,
				notice,
				metadata,
				handoffSummary: samePlanLease?.handoffSummary ?? null,
				resultingVersion: samePlanLease?.resultingVersion ?? null,
				lamport: register.lamport,
			});

			const overlappingPlans = this.db
				.query<CrdtRegisterRow, [string, string, string]>(
					`SELECT * FROM ${REGISTER_TABLE}
					 WHERE table_id = ? AND node_id = ? AND agent_id != ? AND phase = 'planned'
					 ORDER BY lamport DESC`,
				)
				.all(tableId, nodeId, agentId)
				.map(toRegisterRecord)
				.filter(
					(reg) =>
						isRegisterActive(reg, nowMs) &&
						overlaps(
							claimScope,
							createTableRowScope(
								tableId,
								nodeId,
								reg.targetProperties,
							),
						),
				);

			const claim = toClaimRecord(this.loadClaimRow(claimId));
			return {
				claim,
				lamportClock: register.lamport,
				rowLockAcquired,
				overlappingPlans,
				claimId: claim.claimId,
				epoch: claim.epoch,
				leaseToken: claim.leaseToken,
			};
		}), (result) => [claimEvent(result.claim)]);
	}

	heartbeatClaim(input: {
		claimId: string;
		agentId: string;
		subjectId?: string | null;
		holderSubjectId?: string | null;
		ttlMs?: number;
		leaseToken?: LeaseTokenInput;
		leaseTokens?: readonly LeaseTokenInput[];
		epoch?: number;
		nowIso?: string;
	}): WorkspaceClaimRecord {
		this.ensureSchema();
		const claimId = requireNonEmpty(input.claimId, "claimId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const subjectId = resolveInputSubject(input);
		const ttlMs = resolveTtlMs(input.ttlMs, DEFAULT_CLAIM_TTL_MS);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();

		return this.publishing(this.db.transaction(() => {
			this.assertPresentedClaimTokens({
				claimId,
				agentId,
				subjectId,
				nowIso,
				leaseToken: input.leaseToken,
				leaseTokens: input.leaseTokens,
				epoch: input.epoch,
			});
			const row = this.requireLiveOwnedClaim(
				claimId,
				agentId,
				nowMs,
				subjectId,
			);
			if (parseStringArray(row.properties_json).includes(WILDCARD_PROPERTY)) {
				this.events.publish({
					type: "lock",
					state: "held",
					tableId: row.table_id,
					nodeId: row.node_id,
					ownerId: agentId,
					expiresAt,
					...this.concurrency.getLockEventPathExtras(
						row.table_id,
						row.node_id,
					),
				});
			}
			const register = this.publishLocalRegister({
				...this.currentClaimRegister(row, nowMs),
				hlcTs: nowIso,
				expiresAt,
			});
			this.leaseStore.updateLease(claimId, {
				expiresAt,
				updatedAt: nowIso,
				lamport: register.lamport,
			});
			return toClaimRecord(this.loadClaimRow(claimId));
		}), (claim) => [claimEvent(claim)]);
	}

	/**
	 * Awareness scope of an in-flight plan: the claimed properties plus whatever the
	 * plan's live register already announced, so a partial claim never hides the
	 * rest of the declared intent from peers before the plan completes.
	 */
	private inFlightScope(
		key: { tableId: string; nodeId: string; agentId: string; planId: string },
		claimedProperties: string[],
		nowMs: number,
	): string[] {
		const existing = this.readRegister(key);
		if (!existing || !isRegisterActive(existing, nowMs)) {
			return claimedProperties;
		}
		return normalizePropertyScope([
			...existing.targetProperties,
			...claimedProperties,
		]);
	}

	/** The register content that mirrors an active claim, reused when only its lease moves. */
	private currentClaimRegister(
		row: WorkspaceClaimRow,
		nowMs: number,
	): Omit<CrdtRegisterRecord, "lamport" | "deleted" | "hlcTs" | "expiresAt"> {
		const key = {
			tableId: row.table_id,
			nodeId: row.node_id,
			agentId: row.agent_id,
			planId: row.plan_id,
		};
		const existing = this.readRegister(key);
		return {
			tableId: row.table_id,
			nodeId: row.node_id,
			agentId: row.agent_id,
			planId: row.plan_id,
			phase: row.status === "updating" ? "updating" : "claimed",
			targetProperties: this.inFlightScope(
				key,
				parseStringArray(row.properties_json),
				nowMs,
			),
			notice: row.notice,
			value: existing?.value ?? { claimId: row.claim_id },
		};
	}

	/**
	 * Records an in-progress update under an active claim, advancing the CRDT
	 * register and optionally committing a CAS revision via `RowConcurrencyService`.
	 */
	updateWorkspace(input: UpdateWorkspaceInput): {
		claim: WorkspaceClaimRecord;
		version: number | null;
		seq: number | null;
		lamportClock: number;
		claimId: string;
		epoch: number;
		leaseToken: string;
		/** Occupancy report of the revision commit; `null` without `commitRevision`. */
		occupancy: OccupancyReport | null;
	} {
		this.ensureSchema();
		const claimId = requireNonEmpty(input.claimId, "claimId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const subjectId = resolveInputSubject(input);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const ttlMs =
			input.ttlMs !== undefined
				? resolveTtlMs(input.ttlMs, DEFAULT_CLAIM_TTL_MS)
				: undefined;

		return this.publishing(this.db.transaction(() => {
			this.assertPresentedClaimTokens({
				claimId,
				agentId,
				subjectId,
				nowIso,
				leaseToken: input.leaseToken,
				leaseTokens: input.leaseTokens,
				epoch: input.epoch,
			});
			const row = this.requireLiveOwnedClaim(
				claimId,
				agentId,
				nowMs,
				subjectId,
			);
			const props = parseStringArray(row.properties_json);
			const isWholeNode = props.includes(WILDCARD_PROPERTY);
			const nextExpiresAt =
				ttlMs !== undefined
					? new Date(nowMs + ttlMs).toISOString()
					: row.expires_at;
			if (ttlMs !== undefined && isWholeNode) {
				this.events.publish({
					type: "lock",
					state: "held",
					tableId: row.table_id,
					nodeId: row.node_id,
					ownerId: agentId,
					expiresAt: nextExpiresAt,
					...this.concurrency.getLockEventPathExtras(
						row.table_id,
						row.node_id,
					),
				});
			}

			let version: number | null =
				row.resulting_version === null ? null : Number(row.resulting_version);
			let seq: number | null = null;
			let occupancy: OccupancyReport | null = null;
			if (input.commitRevision === true) {
				const commitRes = this.concurrency.commitWithVersionCheck({
					nodeId: row.node_id,
					tableId: row.table_id,
					properties: props,
					occupancy: input.occupancy,
					expectedVersion: input.expectedVersion,
					actorId: agentId,
					subjectId,
					op: input.op ?? "workspace-update",
					requireLockByOwner: isWholeNode ? agentId : undefined,
					summary: {
						claimId,
						planId: row.plan_id,
						properties: props,
						...(input.notice ? { notice: input.notice } : {}),
						...(input.metadata ? { metadata: input.metadata } : {}),
					},
					nowIso,
				});
				version = commitRes.version;
				seq = commitRes.seq;
				occupancy = commitRes.occupancy;
			}

			const nextNotice = input.notice ?? row.notice;
			const mergedMetadata = {
				...(parseJsonObject(row.metadata_json) ?? {}),
				...(input.metadata ?? {}),
			};
			const register = this.publishLocalRegister({
				tableId: row.table_id,
				nodeId: row.node_id,
				agentId,
				planId: row.plan_id,
				phase: "updating",
				targetProperties: this.inFlightScope(
					{
						tableId: row.table_id,
						nodeId: row.node_id,
						agentId,
						planId: row.plan_id,
					},
					props,
					nowMs,
				),
				notice: nextNotice,
				value: {
					...mergedMetadata,
					claimId,
					...(version !== null ? { version } : {}),
				},
				hlcTs: nowIso,
				expiresAt: nextExpiresAt,
			});

			this.leaseStore.updateLease(claimId, {
				status: "updating",
				notice: nextNotice,
				metadata:
					Object.keys(mergedMetadata).length > 0 ? mergedMetadata : null,
				resultingVersion: version,
				lamport: register.lamport,
				expiresAt: nextExpiresAt,
				updatedAt: nowIso,
			});

			const claim = toClaimRecord(this.loadClaimRow(claimId));
			return {
				claim,
				version,
				seq,
				lamportClock: register.lamport,
				claimId: claim.claimId,
				epoch: claim.epoch,
				leaseToken: claim.leaseToken,
				occupancy,
			};
		}), (result) => [claimEvent(result.claim)]);
	}

	/**
	 * Marks a claimed workspace completed, optionally commits a final CAS version,
	 * publishes a durable post-update handoff context in the CRDT map so other
	 * agents immediately know what changed, and releases all occupancy locks.
	 */
	completeWorkspace(input: CompleteWorkspaceInput): {
		claim: WorkspaceClaimRecord;
		version: number | null;
		seq: number | null;
		lamportClock: number;
		rowLockReleased: boolean;
		claimId: string;
		epoch: number;
		leaseToken: string;
		/** Occupancy report of the revision commit; `null` without `commitRevision`. */
		occupancy: OccupancyReport | null;
	} {
		this.ensureSchema();
		const claimId = requireNonEmpty(input.claimId, "claimId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const subjectId = resolveInputSubject(input);
		const handoffSummary = requireNonEmpty(
			input.handoffSummary,
			"handoffSummary",
		);
		const { nowIso, nowMs } = resolveNow(input.nowIso);

		return this.publishing(this.db.transaction(() => {
			this.assertPresentedClaimTokens({
				claimId,
				agentId,
				subjectId,
				nowIso,
				leaseToken: input.leaseToken,
				leaseTokens: input.leaseTokens,
				epoch: input.epoch,
			});
			const row = this.requireLiveOwnedClaim(
				claimId,
				agentId,
				nowMs,
				subjectId,
			);
			const claimedProps = parseStringArray(row.properties_json);
			const updatedProps = input.updatedProperties
				? normalizePropertyScope(input.updatedProperties)
				: claimedProps;
			const isWholeNode = claimedProps.includes(WILDCARD_PROPERTY);

			let version: number | null =
				row.resulting_version === null ? null : Number(row.resulting_version);
			let seq: number | null = null;
			let occupancy: OccupancyReport | null = null;
			if (input.commitRevision === true) {
				const commitRes = this.concurrency.commitWithVersionCheck({
					nodeId: row.node_id,
					tableId: row.table_id,
					properties: updatedProps,
					occupancy: input.occupancy,
					expectedVersion: input.expectedVersion,
					actorId: agentId,
					subjectId,
					op: "workspace-complete",
					requireLockByOwner: isWholeNode ? agentId : undefined,
					summary: {
						claimId,
						planId: row.plan_id,
						handoffSummary,
						updatedProperties: updatedProps,
						...(input.notice ? { notice: input.notice } : {}),
					},
					nowIso,
				});
				version = commitRes.version;
				seq = commitRes.seq;
				occupancy = commitRes.occupancy;
			}

			const notice = input.notice ?? handoffSummary;
			const mergedMetadata = {
				...(parseJsonObject(row.metadata_json) ?? {}),
				...(input.metadata ?? {}),
				handoffSummary,
				updatedProperties: updatedProps,
				...(version !== null ? { resultingVersion: version } : {}),
			};
			const register = this.publishLocalRegister({
				tableId: row.table_id,
				nodeId: row.node_id,
				agentId,
				planId: row.plan_id,
				phase: "completed",
				targetProperties: updatedProps,
				notice,
				value: { ...mergedMetadata, claimId },
				hlcTs: nowIso,
				expiresAt: null,
			});

			this.leaseStore.updateLease(claimId, {
				status: "completed",
				notice,
				metadata: mergedMetadata,
				handoffSummary,
				resultingVersion: version,
				lamport: register.lamport,
				updatedAt: nowIso,
				releasedAt: nowIso,
			});

			const rowLockReleased = isWholeNode
				? this.releaseOwnedRowLock(
						row.node_id,
						agentId,
						row.table_id,
						true,
						nowIso,
						subjectId,
					)
				: false;

			const claim = toClaimRecord(this.loadClaimRow(claimId));
			return {
				claim,
				version,
				seq,
				lamportClock: register.lamport,
				rowLockReleased,
				claimId: claim.claimId,
				epoch: claim.epoch,
				leaseToken: claim.leaseToken,
				occupancy,
			};
		}), (result) => [claimEvent(result.claim)]);
	}

	/**
	 * Aborts the caller's claim (active or lapsed but not yet finished), releases
	 * any row lock it still holds, and records an abort tombstone in the CRDT map
	 * so peer agents see that the planned change was cancelled.
	 */
	abortWorkspace(input: AbortWorkspaceInput): {
		claim: WorkspaceClaimRecord;
		lamportClock: number;
		rowLockReleased: boolean;
		claimId: string;
		epoch: number;
		leaseToken: string;
	} {
		this.ensureSchema();
		const claimId = requireNonEmpty(input.claimId, "claimId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const subjectId = resolveInputSubject(input);
		const { nowIso } = resolveNow(input.nowIso);

		return this.publishing(this.db.transaction(() => {
			this.assertPresentedClaimTokens({
				claimId,
				agentId,
				subjectId,
				nowIso,
				leaseToken: input.leaseToken,
				leaseTokens: input.leaseTokens,
				epoch: input.epoch,
			});
			const row = this.readClaimRow(claimId);
			if (!row) {
				throw new WorkspaceClaimNotFoundError(claimId);
			}
			if (row.agent_id !== agentId) {
				throw new WorkspaceClaimNotOwnedError(
					claimId,
					agentId,
					"held by another agent",
				);
			}
			if (
				subjectId !== undefined &&
				subjectId !== null &&
				row.holder_subject_id !== null &&
				row.holder_subject_id !== subjectId
			) {
				throw new WorkspaceClaimNotOwnedError(
					claimId,
					agentId,
					"held by a different subject",
				);
			}
			if (!isActiveClaimStatus(row.status) && row.status !== "expired") {
				throw new WorkspaceClaimNotOwnedError(
					claimId,
					agentId,
					`claim is ${row.status}`,
				);
			}
			const props = parseStringArray(row.properties_json);
			const notice = input.reason ?? "Workspace claim aborted";
			const register = this.publishLocalRegister({
				tableId: row.table_id,
				nodeId: row.node_id,
				agentId,
				planId: row.plan_id,
				phase: "aborted",
				targetProperties: props,
				notice,
				value: { claimId, reason: notice },
				hlcTs: nowIso,
				expiresAt: null,
				deleted: true,
			});
			this.leaseStore.updateLease(claimId, {
				status: "aborted",
				notice,
				handoffSummary: notice,
				lamport: register.lamport,
				updatedAt: nowIso,
				releasedAt: nowIso,
			});

			const rowLockReleased = props.includes(WILDCARD_PROPERTY)
				? this.releaseOwnedRowLock(
						row.node_id,
						agentId,
						row.table_id,
						isActiveClaimStatus(row.status),
						nowIso,
						subjectId,
					)
				: false;

			const claim = toClaimRecord(this.loadClaimRow(claimId));
			return {
				claim,
				lamportClock: register.lamport,
				rowLockReleased,
				claimId: claim.claimId,
				epoch: claim.epoch,
				leaseToken: claim.leaseToken,
			};
		}), (result) => [claimEvent(result.claim)]);
	}

	listClaims(
		options: {
			tableId?: string;
			nodeId?: string;
			includeReleased?: boolean;
			nowIso?: string;
			limit?: number;
		} = {},
	): WorkspaceClaimRecord[] {
		this.ensureSchema();
		const { nowMs } = resolveNow(options.nowIso);
		const limit =
			options.limit === undefined
				? MAX_HANDOFF_LIMIT
				: Math.min(MAX_HANDOFF_LIMIT, Math.max(0, Math.trunc(options.limit)));
		if (limit === 0) {
			return [];
		}
		const leases = this.leaseStore.listLeases({
			...(options.tableId
				? { space: this.tableKeys.resolve(options.tableId) }
				: {}),
			kind: "claim",
			...(options.nodeId ? { nodeId: options.nodeId } : {}),
			...(options.includeReleased
				? {}
				: { statuses: ["claimed", "updating"] as const }),
			orderBy: "updated_desc",
			limit,
		});
		return leases
			.filter(
				(lease) =>
					options.includeReleased === true ||
					!isExpired(lease.expiresAt, nowMs),
			)
			.map((lease) => toClaimRecord(leaseToClaimRow(lease), nowMs));
	}

	/**
	 * Lists every live (unexpired `claimed`/`updating`) claim without the handoff
	 * history cap so occupancy overlap checks, counts, and abort-all stay exact.
	 */
	listActiveClaims(
		options: { tableId?: string; nodeId?: string; nowIso?: string } = {},
	): WorkspaceClaimRecord[] {
		this.ensureSchema();
		const { nowMs } = resolveNow(options.nowIso);
		const leases = this.leaseStore.listLeases({
			...(options.tableId
				? { space: this.tableKeys.resolve(options.tableId) }
				: {}),
			kind: "claim",
			...(options.nodeId ? { nodeId: options.nodeId } : {}),
			statuses: ["claimed", "updating"],
			orderBy: "updated_desc",
		});
		return leases
			.filter((lease) => !isExpired(lease.expiresAt, nowMs))
			.map((lease) => toClaimRecord(leaseToClaimRow(lease), nowMs));
	}

	/**
	 * Returns the consolidated agent-facing context brief for a table, node, or
	 * specific property: live occupancy claims, live planned intents, finished or
	 * lapsed claims as handoffs, all merged CRDT registers, and overlap conflicts
	 * among live registers of different agents.
	 */
	inspectContext(options: {
		tableId: string;
		nodeId?: string;
		property?: string;
		handoffLimit?: number;
		nowIso?: string;
	}): WorkspaceContextReport {
		this.ensureSchema();
		const tableId = this.tableKeys.resolve(
			requireNonEmpty(options.tableId, "tableId"),
		);
		const nodeId = options.nodeId?.trim() || null;
		const property = options.property?.trim() || null;
		const handoffLimit =
			options.handoffLimit === undefined
				? DEFAULT_HANDOFF_LIMIT
				: Math.min(
						MAX_HANDOFF_LIMIT,
						Math.max(0, Math.trunc(options.handoffLimit)),
					);
		const { nowIso, nowMs } = resolveNow(options.nowIso);

		const conds = ["table_id = ?"];
		const params: Array<string | number> = [tableId];
		if (nodeId) {
			conds.push("node_id = ?");
			params.push(nodeId);
		}
		const where = conds.join(" AND ");

		const matchesProp = (props: string[]): boolean =>
			property === null || intersectsFacets(props, [property]);

		const claims = this.leaseStore
			.listLeases({
				space: tableId,
				kind: "claim",
				...(nodeId ? { nodeId } : {}),
				orderBy: "lamport_desc",
			})
			.map((lease) => toClaimRecord(leaseToClaimRow(lease), nowMs))
			.filter((claim) => matchesProp(claim.properties));

		const activeClaims = claims.filter((claim) =>
			isActiveClaimStatus(claim.status),
		);
		const recentHandoffs = claims
			.filter((claim) => !isActiveClaimStatus(claim.status))
			.slice(0, handoffLimit);

		const mergedRegisters = this.db
			.query<CrdtRegisterRow, Array<string | number>>(
				`SELECT * FROM ${REGISTER_TABLE}
				 WHERE ${where}
				 ORDER BY lamport DESC, hlc_ts DESC, agent_id DESC`,
			)
			.all(...params)
			.map(toRegisterRecord)
			.filter((reg) => matchesProp(reg.targetProperties));

		const liveRegisters = mergedRegisters.filter((reg) =>
			isRegisterActive(reg, nowMs),
		);

		return {
			tableId,
			nodeId,
			property,
			lamportClock: this.readClock(),
			generatedAt: nowIso,
			activeClaims,
			plannedIntents: liveRegisters.filter((reg) => reg.phase === "planned"),
			recentHandoffs,
			mergedRegisters,
			conflicts: detectPropertyConflicts(liveRegisters),
		};
	}

	/** Exports the state-based CRDT LWW-Element-Map snapshot for replica sync. */
	exportCrdtSnapshot(options: { tableId?: string } = {}): CrdtSnapshot {
		this.ensureSchema();
		const order =
			"ORDER BY table_id ASC, node_id ASC, agent_id ASC, plan_id ASC";
		const tableId =
			options.tableId !== undefined
				? this.tableKeys.resolve(options.tableId)
				: undefined;
		const rows = tableId
			? this.db
					.query<CrdtRegisterRow, [string]>(
						`SELECT * FROM ${REGISTER_TABLE} WHERE table_id = ? ${order}`,
					)
					.all(tableId)
			: this.db
					.query<CrdtRegisterRow, []>(
						`SELECT * FROM ${REGISTER_TABLE} ${order}`,
					)
					.all();
		return {
			schemaVersion: CRDT_SNAPSHOT_SCHEMA_VERSION,
			lamportClock: this.readClock(),
			exportedAt: new Date().toISOString(),
			registers: rows.map(toRegisterRecord),
		};
	}

	/**
	 * Merges a remote CRDT snapshot using the LWW semilattice join
	 * (`compareCrdtVersions`): commutative, associative, and idempotent across any
	 * delivery order. The snapshot is untrusted input: every register is validated
	 * and Lamport values may not run more than `maxMergeLamportSkew` ahead of the
	 * local clock. Any invalid register rejects the whole snapshot.
	 */
	mergeCrdtSnapshot(snapshot: unknown): CrdtMergeResult {
		this.ensureSchema();
		if (
			!isPlainObject(snapshot) ||
			snapshot.schemaVersion !== CRDT_SNAPSHOT_SCHEMA_VERSION ||
			!Array.isArray(snapshot.registers)
		) {
			throw new RangeError(
				`Invalid CRDT snapshot: expected schemaVersion '${CRDT_SNAPSHOT_SCHEMA_VERSION}' and a registers array`,
			);
		}
		const registersRaw: unknown[] = snapshot.registers;

		const outcome = this.publishing(this.db.transaction(() => {
			const bound = Math.min(
				MAX_LAMPORT,
				this.readClock() + this.maxMergeLamportSkew,
			);
			const registers = registersRaw
				.map((raw, index) => parseIncomingRegister(raw, index, bound))
				.map((register) => ({
					...register,
					tableId: this.tableKeys.resolve(register.tableId),
				}));
			let applied = 0;
			let maxLamport = 0;
			const appliedTableIds = new Set<string>();
			for (const incoming of registers) {
				maxLamport = Math.max(maxLamport, incoming.lamport);
				if (this.joinRegister(incoming)) {
					applied += 1;
					appliedTableIds.add(incoming.tableId);
				}
			}
			return {
				result: {
					received: registers.length,
					applied,
					skippedOlderOrEqual: registers.length - applied,
					lamportClock: this.advanceClockTo(maxLamport),
				},
				tableIds: [...appliedTableIds].sort(),
			};
		}), (merged) => merged.result.applied > 0
			? [{
					type: "resync",
					reason: "crdt-merge",
					...(merged.tableIds.length > 0
						? { tableIds: merged.tableIds }
						: {}),
				}]
			: []);
		return outcome.result;
	}
}

/**
 * Finds properties targeted by live registers of two or more distinct agents on
 * the same node. A whole-node (`*`) register contends for every property on its
 * node; two whole-node registers contend on `*`.
 */
/**
 * Reports live workspace property claims held by other agents over a write
 * scope, so `RowConcurrencyService` can apply the occupancy policy to writes that
 * bypass the workspace API (raw row locks, raw revision commits).
 */
export class WorkspaceClaimOccupancyInspector implements OccupancyInspector {
	private readonly db: ISqliteDatabase;
	private readonly tableKeys: TableKeyResolver;
	private readonly leases: LeaseStore;
	private leasesTableSeen = false;

	constructor(db: ISqliteDatabase, leaseStore?: LeaseStore) {
		this.db = db;
		this.tableKeys = new TableKeyResolver(db);
		this.leases = leaseStore ?? new LeaseStore(db);
	}

	private hasLeasesTable(): boolean {
		if (!this.leasesTableSeen) {
			const row = this.db
				.query<{ name: string }, [string]>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
				)
				.get("leases");
			this.leasesTableSeen = Boolean(row);
		}
		return this.leasesTableSeen;
	}

	findViolations(scope: OccupancyScope): OccupancyViolation[] {
		if (!this.hasLeasesTable()) {
			return [];
		}
		const tableId = this.tableKeys.resolve(scope.tableId);
		if (!scope.scope && scope.properties.length === 0) {
			return [];
		}
		const targetScope = scope.scope
			? normalizeScope({
					space: tableId,
					path: scope.scope.path,
					depth: scope.scope.depth,
					facets: scope.scope.facets,
				})
			: createTableRowScope(tableId, scope.nodeId, scope.properties);
		const overlapping = this.leases.findOverlappingLeases(targetScope, {
			nowIso: scope.nowIso,
		});
		const violations: OccupancyViolation[] = [];
		for (const lease of overlapping) {
			if (lease.holderAgentId === scope.actorId) {
				continue;
			}
			const overlap = overlappingFacets(
				targetScope.facets,
				lease.scope.facets,
			);
			if (overlap.length === 0) {
				continue;
			}
			const leaseNodeId = lease.path[0] ?? scope.nodeId;
			if (lease.kind === "claim") {
				violations.push({
					kind: "workspace-claim",
					tableId: lease.space,
					nodeId: leaseNodeId,
					holderId: lease.holderAgentId,
					holderClaimId: lease.leaseId,
					holderPlanId: lease.planId,
					overlappingProperties: overlap,
					notice: lease.notice,
					expiresAt: lease.expiresAt,
				});
			} else {
				violations.push({
					kind: "row-lock",
					tableId: lease.space,
					nodeId: leaseNodeId,
					holderId: lease.holderAgentId,
					holderClaimId: null,
					holderPlanId: null,
					overlappingProperties: overlap,
					notice: lease.notice,
					expiresAt: lease.expiresAt,
				});
			}
		}
		return violations;
	}
}

function detectPropertyConflicts(
	liveRegisters: CrdtRegisterRecord[],
): CrdtPropertyConflict[] {
	const byNode = new Map<string, CrdtRegisterRecord[]>();
	for (const reg of liveRegisters) {
		const key = `${reg.tableId}\0${reg.nodeId}`;
		const bucket = byNode.get(key);
		if (bucket) {
			bucket.push(reg);
		} else {
			byNode.set(key, [reg]);
		}
	}

	const conflicts: CrdtPropertyConflict[] = [];
	for (const regs of byNode.values()) {
		const wildcard = regs.filter((r) =>
			r.targetProperties.includes(WILDCARD_PROPERTY),
		);
		const contenders = new Map<string, CrdtRegisterRecord[]>();
		contenders.set(WILDCARD_PROPERTY, [...wildcard]);
		for (const reg of regs) {
			if (reg.targetProperties.includes(WILDCARD_PROPERTY)) {
				continue;
			}
			for (const prop of reg.targetProperties) {
				const bucket = contenders.get(prop) ?? [...wildcard];
				bucket.push(reg);
				contenders.set(prop, bucket);
			}
		}
		const sorted = Array.from(contenders.entries()).sort(([a], [b]) =>
			a < b ? -1 : a > b ? 1 : 0,
		);
		for (const [prop, bucket] of sorted) {
			if (new Set(bucket.map((r) => r.agentId)).size < 2) {
				continue;
			}
			const [sample] = bucket;
			if (!sample) {
				continue;
			}
			conflicts.push({
				tableId: sample.tableId,
				nodeId: sample.nodeId,
				propertyKey: prop,
				agents: bucket
					.slice()
					.sort((a, b) => b.lamport - a.lamport)
					.map((r) => ({
						agentId: r.agentId,
						planId: r.planId,
						phase: r.phase,
						lamport: r.lamport,
						hlcTs: r.hlcTs,
						notice: r.notice,
					})),
			});
		}
	}
	return conflicts;
}

function readHubEventPath(
	metadata: Record<string, unknown> | null | undefined,
): string | undefined {
	if (!metadata) return undefined;
	return typeof metadata.path === "string" && metadata.path.length > 0
		? metadata.path
		: undefined;
}

function readHubEventScope(
	metadata: Record<string, unknown> | null | undefined,
): "node" | "subtree" | undefined {
	if (!metadata) return undefined;
	return metadata.scope === "node" || metadata.scope === "subtree"
		? metadata.scope
		: undefined;
}

function planEvent(register: CrdtRegisterRecord): WorkspaceEventPayload {
	const metadata = register.value;
	const path = readHubEventPath(metadata);
	const scope = readHubEventScope(metadata);
	return {
		type: "plan",
		tableId: register.tableId,
		nodeId: register.nodeId,
		agentId: register.agentId,
		planId: register.planId,
		properties: register.targetProperties,
		notice: register.notice,
		expiresAt: register.expiresAt,
		...(path !== undefined ? { path } : {}),
		...(scope !== undefined ? { scope } : {}),
		...(metadata !== null
			? { metadata: { ...metadata }, value: { ...metadata } }
			: {}),
	};
}

function claimEvent(claim: WorkspaceClaimRecord): WorkspaceEventPayload {
	const metadata = claim.metadata;
	const path = readHubEventPath(metadata);
	const scope = readHubEventScope(metadata);
	return {
		type: "claim",
		claim: {
			claimId: claim.claimId,
			tableId: claim.tableId,
			nodeId: claim.nodeId,
			agentId: claim.agentId,
			planId: claim.planId,
			properties: claim.properties,
			status: claim.status,
			notice: claim.notice,
			handoffSummary: claim.handoffSummary,
			resultingVersion: claim.resultingVersion,
			expiresAt: claim.expiresAt,
			...(path !== undefined ? { path } : {}),
			...(scope !== undefined ? { scope } : {}),
			...(metadata !== null ? { metadata: { ...metadata } } : {}),
		},
		...(path !== undefined ? { path } : {}),
		...(scope !== undefined ? { scope } : {}),
		...(metadata !== null ? { metadata: { ...metadata } } : {}),
	};
}
