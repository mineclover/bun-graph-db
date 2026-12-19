import {
	RowConcurrencyService,
	RowLockConflictError,
} from "@/application/services/RowConcurrencyService.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";

const DEFAULT_CLAIM_TTL_MS = 60_000;
const DEFAULT_HANDOFF_LIMIT = 50;
const MAX_HANDOFF_LIMIT = 500;
const WILDCARD_PROPERTY = "*";
const DEFAULT_REGISTER_PROPERTY = "__workspace__";

export type WorkspacePhase =
	| "planned"
	| "claimed"
	| "updating"
	| "completed"
	| "aborted";

const WORKSPACE_SCHEMA_STATEMENTS = [
	`CREATE TABLE IF NOT EXISTS agent_crdt_clock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  clock INTEGER NOT NULL
);`,
	`INSERT OR IGNORE INTO agent_crdt_clock (id, clock) VALUES (1, 0);`,
	`CREATE TABLE IF NOT EXISTS agent_crdt_registers (
  table_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  property_key TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  plan_id TEXT,
  phase TEXT NOT NULL,
  target_properties_json TEXT NOT NULL,
  notice TEXT,
  value_json TEXT,
  lamport INTEGER NOT NULL,
  hlc_ts TEXT NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (table_id, node_id, property_key, agent_id)
);`,
	`CREATE INDEX IF NOT EXISTS idx_agent_crdt_reg_node ON agent_crdt_registers(table_id, node_id, lamport DESC);`,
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

	constructor(claimId: string, agentId: string) {
		super(
			`Workspace claim '${claimId}' is not actively owned by '${agentId}'`,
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

export interface CrdtRegisterRecord {
	tableId: string;
	nodeId: string;
	propertyKey: string;
	agentId: string;
	planId: string | null;
	phase: WorkspacePhase;
	targetProperties: string[];
	notice: string | null;
	value: Record<string, unknown> | null;
	lamport: number;
	hlcTs: string;
	deleted: boolean;
}

export interface WorkspaceClaimRecord {
	claimId: string;
	tableId: string;
	nodeId: string;
	agentId: string;
	planId: string;
	properties: string[];
	status: WorkspacePhase;
	notice: string | null;
	metadata: Record<string, unknown> | null;
	handoffSummary: string | null;
	resultingVersion: number | null;
	lamport: number;
	acquiredAt: string;
	expiresAt: string;
	updatedAt: string;
	releasedAt: string | null;
}

export interface CrdtSnapshot {
	schemaVersion: "bgdb-workspace-crdt/v1";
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
	propertyKey: string;
	agents: Array<{
		agentId: string;
		planId: string | null;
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
	propertyKey?: string;
	notice?: string;
	metadata?: Record<string, unknown>;
	nowIso?: string;
}

export interface ClaimWorkspaceInput {
	claimId?: string;
	tableId: string;
	nodeId: string;
	agentId: string;
	planId: string;
	properties?: string[];
	ttlMs?: number;
	notice?: string;
	metadata?: Record<string, unknown>;
	nowIso?: string;
}

export interface ClaimWorkspaceResult {
	claim: WorkspaceClaimRecord;
	lamportClock: number;
	rowLockAcquired: boolean;
	overlappingPlans: CrdtRegisterRecord[];
}

export interface UpdateWorkspaceInput {
	claimId: string;
	agentId: string;
	notice?: string;
	metadata?: Record<string, unknown>;
	expectedVersion?: number;
	op?: string;
	commitRevision?: boolean;
	ttlMs?: number;
	nowIso?: string;
}

export interface CompleteWorkspaceInput {
	claimId: string;
	agentId: string;
	handoffSummary: string;
	notice?: string;
	updatedProperties?: string[];
	metadata?: Record<string, unknown>;
	expectedVersion?: number;
	commitRevision?: boolean;
	nowIso?: string;
}

export interface AbortWorkspaceInput {
	claimId: string;
	agentId: string;
	reason?: string;
	nowIso?: string;
}

interface CrdtRegisterRow {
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

interface ClockRow {
	clock: number | bigint;
}

function requireNonEmpty(value: string, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new RangeError(`${field} must be a non-empty string`);
	}
	return value.trim();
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

function resolveTtlMs(ttlMs: number | undefined): number {
	if (ttlMs === undefined) {
		return DEFAULT_CLAIM_TTL_MS;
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

function normalizeProperties(properties: string[] | undefined): string[] {
	if (!properties || properties.length === 0) {
		return [WILDCARD_PROPERTY];
	}
	const cleaned = new Set<string>();
	for (const raw of properties) {
		const trimmed = String(raw ?? "").trim();
		if (trimmed.length > 0) {
			cleaned.add(trimmed);
		}
	}
	if (cleaned.size === 0 || cleaned.has(WILDCARD_PROPERTY)) {
		return [WILDCARD_PROPERTY];
	}
	return Array.from(cleaned).sort();
}

function findPropertyOverlap(a: string[], b: string[]): string[] {
	const aWild = a.includes(WILDCARD_PROPERTY);
	const bWild = b.includes(WILDCARD_PROPERTY);
	if (aWild && bWild) {
		return [WILDCARD_PROPERTY];
	}
	if (aWild) {
		return [...b];
	}
	if (bWild) {
		return [...a];
	}
	const setB = new Set(b);
	return a.filter((p) => setB.has(p));
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
	if (!raw) {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (
			parsed !== null &&
			typeof parsed === "object" &&
			!Array.isArray(parsed)
		) {
			return parsed as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
	}
}

function parseStringArray(raw: string | null): string[] {
	if (!raw) {
		return [WILDCARD_PROPERTY];
	}
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (Array.isArray(parsed)) {
			return normalizeProperties(parsed.map((item) => String(item)));
		}
		return [WILDCARD_PROPERTY];
	} catch {
		return [WILDCARD_PROPERTY];
	}
}

function serializeOptionalObject(
	obj: Record<string, unknown> | undefined,
): string | null {
	if (obj === undefined) {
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

function toRegisterRecord(row: CrdtRegisterRow): CrdtRegisterRecord {
	return {
		tableId: row.table_id,
		nodeId: row.node_id,
		propertyKey: row.property_key,
		agentId: row.agent_id,
		planId: row.plan_id,
		phase: row.phase as WorkspacePhase,
		targetProperties: parseStringArray(row.target_properties_json),
		notice: row.notice,
		value: parseJsonObject(row.value_json),
		lamport: Number(row.lamport),
		hlcTs: row.hlc_ts,
		deleted: Number(row.deleted) !== 0,
	};
}

function toClaimRecord(row: WorkspaceClaimRow): WorkspaceClaimRecord {
	return {
		claimId: row.claim_id,
		tableId: row.table_id,
		nodeId: row.node_id,
		agentId: row.agent_id,
		planId: row.plan_id,
		properties: parseStringArray(row.properties_json),
		status: row.status as WorkspacePhase,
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
	};
}

/**
 * Total-order LWW register comparison (CvRDT join order):
 * higher `lamport` wins, then lexicographically later `hlcTs`, then `agentId`.
 * Returns `> 0` if `candidate` strictly dominates `existing`, `0` if identical, `< 0` otherwise.
 */
export function compareCrdtVersions(
	candidate: Pick<CrdtRegisterRecord, "lamport" | "hlcTs" | "agentId">,
	existing: Pick<CrdtRegisterRecord, "lamport" | "hlcTs" | "agentId">,
): number {
	if (candidate.lamport !== existing.lamport) {
		return candidate.lamport - existing.lamport;
	}
	if (candidate.hlcTs !== existing.hlcTs) {
		return candidate.hlcTs > existing.hlcTs ? 1 : -1;
	}
	if (candidate.agentId !== existing.agentId) {
		return candidate.agentId > existing.agentId ? 1 : -1;
	}
	return 0;
}

/**
 * Generates a compact, collision-resistant claim identifier without relying on `node:crypto`
 * so the service stays portable across Node, browsers, and Cloudflare Durable Objects.
 */
function generateClaimId(lamport: number, agentId: string): string {
	const safeAgent = agentId
		.replace(/[^A-Za-z0-9_-]/g, "")
		.slice(0, 16) || "agent";
	const rand = Math.floor(Math.random() * 0xffffff)
		.toString(16)
		.padStart(6, "0");
	return `clm-${lamport}-${safeAgent}-${rand}`;
}

/**
 * Dual-plane collaborative agent workspace coordinator built exclusively on
 * `ISqliteDatabase` + `RowConcurrencyService`:
 *
 * 1. **Awareness plane (state-based CRDT LWW-Element-Map + Lamport clock)**:
 *    Agents non-blockingly broadcast planned work intents, expected property impacts,
 *    and post-update handoff notices that merge commutatively, associatively, and
 *    idempotently across replicas.
 * 2. **Occupancy plane (property-scoped advisory leases + unified row locks + CAS)**:
 *    Agents claim whole nodes (`*`) or specific property slices; disjoint property
 *    claims coexist while overlapping claims fail closed with `WORKSPACE_CLAIM_CONFLICT`.
 */
export class AgentWorkspaceCrdtService {
	private schemaReady = false;
	private readonly db: ISqliteDatabase;
	private readonly concurrency: RowConcurrencyService;

	constructor(db: ISqliteDatabase, concurrency?: RowConcurrencyService) {
		this.db = db;
		this.concurrency = concurrency ?? new RowConcurrencyService(db);
	}

	ensureSchema(): void {
		this.concurrency.ensureSchema();
		if (this.schemaReady) {
			return;
		}
		this.db.transaction(() => {
			for (const stmt of WORKSPACE_SCHEMA_STATEMENTS) {
				this.db.exec(stmt);
			}
		})();
		this.schemaReady = true;
	}

	getLamportClock(): number {
		this.ensureSchema();
		const row = this.db
			.query<ClockRow, []>(`SELECT clock FROM agent_crdt_clock WHERE id = 1`)
			.get();
		return row ? Number(row.clock) : 0;
	}

	private tickClock(observedLamport = 0): number {
		const current = this.getLamportClock();
		const next = Math.max(current, Math.trunc(observedLamport)) + 1;
		this.db.run(`UPDATE agent_crdt_clock SET clock = ? WHERE id = 1`, [next]);
		return next;
	}

	private advanceClockTo(observedLamport: number): number {
		const current = this.getLamportClock();
		const next = Math.max(current, Math.trunc(observedLamport));
		if (next !== current) {
			this.db.run(`UPDATE agent_crdt_clock SET clock = ? WHERE id = 1`, [next]);
		}
		return next;
	}

	private upsertLocalRegister(params: {
		tableId: string;
		nodeId: string;
		propertyKey: string;
		agentId: string;
		planId: string | null;
		phase: WorkspacePhase;
		targetProperties: string[];
		notice: string | null;
		value: Record<string, unknown> | null;
		hlcTs: string;
		deleted?: boolean;
		lamport: number;
	}): CrdtRegisterRecord {
		const record: CrdtRegisterRecord = {
			tableId: params.tableId,
			nodeId: params.nodeId,
			propertyKey: params.propertyKey,
			agentId: params.agentId,
			planId: params.planId,
			phase: params.phase,
			targetProperties: params.targetProperties,
			notice: params.notice,
			value: params.value,
			lamport: params.lamport,
			hlcTs: params.hlcTs,
			deleted: params.deleted === true,
		};
		this.db.run(
			`INSERT INTO agent_crdt_registers (
				table_id, node_id, property_key, agent_id, plan_id, phase,
				target_properties_json, notice, value_json, lamport, hlc_ts, deleted
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(table_id, node_id, property_key, agent_id) DO UPDATE SET
				plan_id = excluded.plan_id,
				phase = excluded.phase,
				target_properties_json = excluded.target_properties_json,
				notice = excluded.notice,
				value_json = excluded.value_json,
				lamport = excluded.lamport,
				hlc_ts = excluded.hlc_ts,
				deleted = excluded.deleted`,
			[
				record.tableId,
				record.nodeId,
				record.propertyKey,
				record.agentId,
				record.planId,
				record.phase,
				JSON.stringify(record.targetProperties),
				record.notice,
				record.value ? JSON.stringify(record.value) : null,
				record.lamport,
				record.hlcTs,
				record.deleted ? 1 : 0,
			],
		);
		return record;
	}

	/**
	 * Non-blocking broadcast announcing that an agent plans to modify a node or
	 * set of properties based on a work plan. Never blocks other agents.
	 */
	announcePlan(input: AnnouncePlanInput): CrdtRegisterRecord {
		this.ensureSchema();
		const tableId = requireNonEmpty(input.tableId, "tableId");
		const nodeId = requireNonEmpty(input.nodeId, "nodeId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const planId = requireNonEmpty(input.planId, "planId");
		const targetProperties = normalizeProperties(input.properties);
		const propertyKey =
			input.propertyKey && input.propertyKey.trim().length > 0
				? input.propertyKey.trim()
				: targetProperties.length === 1 &&
						targetProperties[0] !== WILDCARD_PROPERTY
					? targetProperties[0]!
					: DEFAULT_REGISTER_PROPERTY;
		const { nowIso } = resolveNow(input.nowIso);

		return this.db.transaction(() => {
			const lamport = this.tickClock();
			return this.upsertLocalRegister({
				tableId,
				nodeId,
				propertyKey,
				agentId,
				planId,
				phase: "planned",
				targetProperties,
				notice: input.notice ?? null,
				value: input.metadata ?? null,
				hlcTs: nowIso,
				deleted: false,
				lamport,
			});
		})();
	}

	/**
	 * Acquires an exclusive whole-node (`*`) or property-scoped workspace lease.
	 * Disjoint property claims on the same node coexist; overlapping claims fail
	 * closed with `WorkspaceClaimConflictError`.
	 */
	claimWorkspace(input: ClaimWorkspaceInput): ClaimWorkspaceResult {
		this.ensureSchema();
		const tableId = requireNonEmpty(input.tableId, "tableId");
		const nodeId = requireNonEmpty(input.nodeId, "nodeId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const planId = requireNonEmpty(input.planId, "planId");
		const properties = normalizeProperties(input.properties);
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();
		const isWholeNode = properties.includes(WILDCARD_PROPERTY);

		return this.db.transaction(() => {
			// Check active property-scoped claims for overlap.
			const existingRows = this.db
				.query<WorkspaceClaimRow, [string, string]>(
					`SELECT * FROM agent_workspace_claims
					 WHERE table_id = ? AND node_id = ? AND status IN ('claimed', 'updating')`,
				)
				.all(tableId, nodeId);

			for (const row of existingRows) {
				if (isExpired(row.expires_at, nowMs)) {
					continue;
				}
				if (row.agent_id === agentId && row.plan_id === planId) {
					continue;
				}
				const existingProps = parseStringArray(row.properties_json);
				const overlap = findPropertyOverlap(properties, existingProps);
				if (overlap.length > 0) {
					throw new WorkspaceClaimConflictError({
						nodeId,
						holderClaimId: row.claim_id,
						holderAgentId: row.agent_id,
						holderPlanId: row.plan_id,
						overlappingProperties: overlap,
						holderNotice: row.notice,
						expiresAt: row.expires_at,
					});
				}
			}

			// Enforce compatibility with low-level RowConcurrencyService whole-node locks.
			let rowLockAcquired = false;
			if (isWholeNode) {
				try {
					this.concurrency.claimLock({
						nodeId,
						tableId,
						ownerId: agentId,
						ttlMs,
						note: input.notice ?? `plan:${planId}`,
						nowIso,
					});
					rowLockAcquired = true;
				} catch (err) {
					if (err instanceof RowLockConflictError) {
						throw new WorkspaceClaimConflictError({
							nodeId,
							holderClaimId: `row-lock:${nodeId}`,
							holderAgentId: err.holderOwnerId,
							holderPlanId: "row-lock",
							overlappingProperties: [WILDCARD_PROPERTY],
							holderNotice: err.message,
							expiresAt: err.expiresAt,
						});
					}
					throw err;
				}
			} else {
				const activeRowLocks = this.concurrency.listActiveLocks({
					tableId,
					nowIso,
				});
				const blockingRowLock = activeRowLocks.find(
					(lock) => lock.nodeId === nodeId && lock.ownerId !== agentId,
				);
				if (blockingRowLock) {
					throw new WorkspaceClaimConflictError({
						nodeId,
						holderClaimId: `row-lock:${nodeId}`,
						holderAgentId: blockingRowLock.ownerId,
						holderPlanId: "row-lock",
						overlappingProperties: properties,
						holderNotice: blockingRowLock.note,
						expiresAt: blockingRowLock.expiresAt,
					});
				}
			}

			const lamport = this.tickClock();
			const claimId =
				input.claimId && input.claimId.trim().length > 0
					? input.claimId.trim()
					: generateClaimId(lamport, agentId);
			const metadataJson = serializeOptionalObject(input.metadata);
			const notice = input.notice ?? null;

			this.db.run(
				`INSERT INTO agent_workspace_claims (
					claim_id, table_id, node_id, agent_id, plan_id, properties_json,
					status, notice, metadata_json, handoff_summary, resulting_version,
					lamport, acquired_at, expires_at, updated_at, released_at
				 ) VALUES (?, ?, ?, ?, ?, ?, 'claimed', ?, ?, NULL, NULL, ?, ?, ?, ?, NULL)
				 ON CONFLICT(claim_id) DO UPDATE SET
					properties_json = excluded.properties_json,
					status = 'claimed',
					notice = excluded.notice,
					metadata_json = excluded.metadata_json,
					lamport = excluded.lamport,
					expires_at = excluded.expires_at,
					updated_at = excluded.updated_at,
					released_at = NULL`,
				[
					claimId,
					tableId,
					nodeId,
					agentId,
					planId,
					JSON.stringify(properties),
					notice,
					metadataJson,
					lamport,
					nowIso,
					expiresAt,
					nowIso,
				],
			);

			const propKey =
				properties.length === 1 && properties[0] !== WILDCARD_PROPERTY
					? properties[0]!
					: DEFAULT_REGISTER_PROPERTY;
			this.upsertLocalRegister({
				tableId,
				nodeId,
				propertyKey: propKey,
				agentId,
				planId,
				phase: "claimed",
				targetProperties: properties,
				notice,
				value: input.metadata ?? { claimId, expiresAt },
				hlcTs: nowIso,
				deleted: false,
				lamport,
			});

			// Gather non-blocking planned intents from other agents on this node.
			const plannedRows = this.db
				.query<CrdtRegisterRow, [string, string, string]>(
					`SELECT * FROM agent_crdt_registers
					 WHERE table_id = ? AND node_id = ? AND agent_id != ?
					   AND phase = 'planned' AND deleted = 0
					 ORDER BY lamport DESC`,
				)
				.all(tableId, nodeId, agentId);
			const overlappingPlans = plannedRows
				.map(toRegisterRecord)
				.filter(
					(reg) =>
						findPropertyOverlap(properties, reg.targetProperties).length > 0,
				);

			const stored = this.db
				.query<WorkspaceClaimRow, [string]>(
					`SELECT * FROM agent_workspace_claims WHERE claim_id = ?`,
				)
				.get(claimId)!;

			return {
				claim: toClaimRecord(stored),
				lamportClock: lamport,
				rowLockAcquired,
				overlappingPlans,
			};
		})();
	}

	heartbeatClaim(input: {
		claimId: string;
		agentId: string;
		ttlMs?: number;
		nowIso?: string;
	}): WorkspaceClaimRecord {
		this.ensureSchema();
		const claimId = requireNonEmpty(input.claimId, "claimId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const ttlMs = resolveTtlMs(input.ttlMs);
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const expiresAt = new Date(nowMs + ttlMs).toISOString();

		return this.db.transaction(() => {
			const row = this.db
				.query<WorkspaceClaimRow, [string]>(
					`SELECT * FROM agent_workspace_claims WHERE claim_id = ?`,
				)
				.get(claimId);
			if (!row) {
				throw new WorkspaceClaimNotFoundError(claimId);
			}
			if (
				row.agent_id !== agentId ||
				!isActiveClaimStatus(row.status) ||
				isExpired(row.expires_at, nowMs)
			) {
				throw new WorkspaceClaimNotOwnedError(claimId, agentId);
			}
			const props = parseStringArray(row.properties_json);
			if (props.includes(WILDCARD_PROPERTY)) {
				this.concurrency.heartbeatLock({
					nodeId: row.node_id,
					ownerId: agentId,
					ttlMs,
					nowIso,
				});
			}
			this.db.run(
				`UPDATE agent_workspace_claims
				 SET expires_at = ?, updated_at = ?
				 WHERE claim_id = ?`,
				[expiresAt, nowIso, claimId],
			);
			const updated = this.db
				.query<WorkspaceClaimRow, [string]>(
					`SELECT * FROM agent_workspace_claims WHERE claim_id = ?`,
				)
				.get(claimId)!;
			return toClaimRecord(updated);
		})();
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
	} {
		this.ensureSchema();
		const claimId = requireNonEmpty(input.claimId, "claimId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const { nowIso, nowMs } = resolveNow(input.nowIso);
		const ttlMs =
			input.ttlMs !== undefined ? resolveTtlMs(input.ttlMs) : undefined;

		return this.db.transaction(() => {
			const row = this.db
				.query<WorkspaceClaimRow, [string]>(
					`SELECT * FROM agent_workspace_claims WHERE claim_id = ?`,
				)
				.get(claimId);
			if (!row) {
				throw new WorkspaceClaimNotFoundError(claimId);
			}
			if (
				row.agent_id !== agentId ||
				!isActiveClaimStatus(row.status) ||
				isExpired(row.expires_at, nowMs)
			) {
				throw new WorkspaceClaimNotOwnedError(claimId, agentId);
			}

			const props = parseStringArray(row.properties_json);
			const isWholeNode = props.includes(WILDCARD_PROPERTY);
			const nextExpiresAt =
				ttlMs !== undefined
					? new Date(nowMs + ttlMs).toISOString()
					: row.expires_at;

			let version: number | null =
				row.resulting_version === null ? null : Number(row.resulting_version);
			let seq: number | null = null;
			if (input.commitRevision === true) {
				const commitRes = this.concurrency.commitWithVersionCheck({
					nodeId: row.node_id,
					tableId: row.table_id,
					expectedVersion: input.expectedVersion,
					actorId: agentId,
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
			}

			const lamport = this.tickClock();
			const nextNotice = input.notice ?? row.notice;
			const mergedMetadata = {
				...(parseJsonObject(row.metadata_json) ?? {}),
				...(input.metadata ?? {}),
			};
			const metadataJson =
				Object.keys(mergedMetadata).length > 0
					? JSON.stringify(mergedMetadata)
					: null;

			this.db.run(
				`UPDATE agent_workspace_claims
				 SET status = 'updating',
					 notice = ?,
					 metadata_json = ?,
					 resulting_version = ?,
					 lamport = ?,
					 expires_at = ?,
					 updated_at = ?
				 WHERE claim_id = ?`,
				[
					nextNotice,
					metadataJson,
					version,
					lamport,
					nextExpiresAt,
					nowIso,
					claimId,
				],
			);

			const propKey =
				props.length === 1 && props[0] !== WILDCARD_PROPERTY
					? props[0]!
					: DEFAULT_REGISTER_PROPERTY;
			this.upsertLocalRegister({
				tableId: row.table_id,
				nodeId: row.node_id,
				propertyKey: propKey,
				agentId,
				planId: row.plan_id,
				phase: "updating",
				targetProperties: props,
				notice: nextNotice,
				value: {
					...mergedMetadata,
					claimId,
					...(version !== null ? { version } : {}),
				},
				hlcTs: nowIso,
				deleted: false,
				lamport,
			});

			const updated = this.db
				.query<WorkspaceClaimRow, [string]>(
					`SELECT * FROM agent_workspace_claims WHERE claim_id = ?`,
				)
				.get(claimId)!;
			return {
				claim: toClaimRecord(updated),
				version,
				seq,
				lamportClock: lamport,
			};
		})();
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
	} {
		this.ensureSchema();
		const claimId = requireNonEmpty(input.claimId, "claimId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const handoffSummary = requireNonEmpty(
			input.handoffSummary,
			"handoffSummary",
		);
		const { nowIso, nowMs } = resolveNow(input.nowIso);

		return this.db.transaction(() => {
			const row = this.db
				.query<WorkspaceClaimRow, [string]>(
					`SELECT * FROM agent_workspace_claims WHERE claim_id = ?`,
				)
				.get(claimId);
			if (!row) {
				throw new WorkspaceClaimNotFoundError(claimId);
			}
			if (
				row.agent_id !== agentId ||
				!isActiveClaimStatus(row.status) ||
				isExpired(row.expires_at, nowMs)
			) {
				throw new WorkspaceClaimNotOwnedError(claimId, agentId);
			}

			const claimedProps = parseStringArray(row.properties_json);
			const updatedProps = input.updatedProperties
				? normalizeProperties(input.updatedProperties)
				: claimedProps;
			const isWholeNode = claimedProps.includes(WILDCARD_PROPERTY);

			let version: number | null =
				row.resulting_version === null ? null : Number(row.resulting_version);
			let seq: number | null = null;
			if (input.commitRevision === true) {
				const commitRes = this.concurrency.commitWithVersionCheck({
					nodeId: row.node_id,
					tableId: row.table_id,
					expectedVersion: input.expectedVersion,
					actorId: agentId,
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
			}

			const lamport = this.tickClock();
			const notice = input.notice ?? handoffSummary;
			const mergedMetadata = {
				...(parseJsonObject(row.metadata_json) ?? {}),
				...(input.metadata ?? {}),
				handoffSummary,
				updatedProperties: updatedProps,
				...(version !== null ? { resultingVersion: version } : {}),
			};

			this.db.run(
				`UPDATE agent_workspace_claims
				 SET status = 'completed',
					 notice = ?,
					 metadata_json = ?,
					 handoff_summary = ?,
					 resulting_version = ?,
					 lamport = ?,
					 updated_at = ?,
					 released_at = ?
				 WHERE claim_id = ?`,
				[
					notice,
					JSON.stringify(mergedMetadata),
					handoffSummary,
					version,
					lamport,
					nowIso,
					nowIso,
					claimId,
				],
			);

			const propKey =
				claimedProps.length === 1 && claimedProps[0] !== WILDCARD_PROPERTY
					? claimedProps[0]!
					: DEFAULT_REGISTER_PROPERTY;
			this.upsertLocalRegister({
				tableId: row.table_id,
				nodeId: row.node_id,
				propertyKey: propKey,
				agentId,
				planId: row.plan_id,
				phase: "completed",
				targetProperties: updatedProps,
				notice,
				value: mergedMetadata,
				hlcTs: nowIso,
				deleted: false,
				lamport,
			});

			let rowLockReleased = false;
			if (isWholeNode) {
				rowLockReleased = this.concurrency.releaseLock({
					nodeId: row.node_id,
					ownerId: agentId,
				}).released;
			}

			const updated = this.db
				.query<WorkspaceClaimRow, [string]>(
					`SELECT * FROM agent_workspace_claims WHERE claim_id = ?`,
				)
				.get(claimId)!;
			return {
				claim: toClaimRecord(updated),
				version,
				seq,
				lamportClock: lamport,
				rowLockReleased,
			};
		})();
	}

	/**
	 * Aborts an active claim, releases locks, and records an abort tombstone/notice
	 * in the CRDT map so peer agents see that the planned change was cancelled.
	 */
	abortWorkspace(input: AbortWorkspaceInput): {
		claim: WorkspaceClaimRecord;
		lamportClock: number;
		rowLockReleased: boolean;
	} {
		this.ensureSchema();
		const claimId = requireNonEmpty(input.claimId, "claimId");
		const agentId = requireNonEmpty(input.agentId, "agentId");
		const { nowIso } = resolveNow(input.nowIso);

		return this.db.transaction(() => {
			const row = this.db
				.query<WorkspaceClaimRow, [string]>(
					`SELECT * FROM agent_workspace_claims WHERE claim_id = ?`,
				)
				.get(claimId);
			if (!row) {
				throw new WorkspaceClaimNotFoundError(claimId);
			}
			if (row.agent_id !== agentId || !isActiveClaimStatus(row.status)) {
				throw new WorkspaceClaimNotOwnedError(claimId, agentId);
			}
			const props = parseStringArray(row.properties_json);
			const lamport = this.tickClock();
			const notice = input.reason ?? "Workspace claim aborted";
			this.db.run(
				`UPDATE agent_workspace_claims
				 SET status = 'aborted',
					 notice = ?,
					 handoff_summary = ?,
					 lamport = ?,
					 updated_at = ?,
					 released_at = ?
				 WHERE claim_id = ?`,
				[notice, notice, lamport, nowIso, nowIso, claimId],
			);

			const propKey =
				props.length === 1 && props[0] !== WILDCARD_PROPERTY
					? props[0]!
					: DEFAULT_REGISTER_PROPERTY;
			this.upsertLocalRegister({
				tableId: row.table_id,
				nodeId: row.node_id,
				propertyKey: propKey,
				agentId,
				planId: row.plan_id,
				phase: "aborted",
				targetProperties: props,
				notice,
				value: { claimId, reason: notice },
				hlcTs: nowIso,
				deleted: true,
				lamport,
			});

			let rowLockReleased = false;
			if (props.includes(WILDCARD_PROPERTY)) {
				rowLockReleased = this.concurrency.releaseLock({
					nodeId: row.node_id,
					ownerId: agentId,
				}).released;
			}

			const updated = this.db
				.query<WorkspaceClaimRow, [string]>(
					`SELECT * FROM agent_workspace_claims WHERE claim_id = ?`,
				)
				.get(claimId)!;
			return {
				claim: toClaimRecord(updated),
				lamportClock: lamport,
				rowLockReleased,
			};
		})();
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
		const conds: string[] = [];
		const params: Array<string | number> = [];
		if (options.tableId) {
			conds.push("table_id = ?");
			params.push(options.tableId);
		}
		if (options.nodeId) {
			conds.push("node_id = ?");
			params.push(options.nodeId);
		}
		if (!options.includeReleased) {
			conds.push("status IN ('claimed', 'updating')");
		}
		params.push(limit);
		const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
		const rows = this.db
			.query<WorkspaceClaimRow, Array<string | number>>(
				`SELECT * FROM agent_workspace_claims
				 ${where}
				 ORDER BY updated_at DESC, lamport DESC
				 LIMIT ?`,
			)
			.all(...params);
		return rows
			.filter(
				(row) =>
					options.includeReleased === true ||
					!isExpired(row.expires_at, nowMs),
			)
			.map(toClaimRecord);
	}

	/**
	 * Returns the consolidated agent-facing context brief for a table, node, or
	 * specific property: active occupancy claims, non-blocking planned intents,
	 * durable post-update handoffs, merged CRDT registers, and multi-agent conflicts.
	 */
	inspectContext(options: {
		tableId: string;
		nodeId?: string;
		property?: string;
		handoffLimit?: number;
		nowIso?: string;
	}): WorkspaceContextReport {
		this.ensureSchema();
		const tableId = requireNonEmpty(options.tableId, "tableId");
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

		const claimConds = ["table_id = ?"];
		const claimParams: Array<string | number> = [tableId];
		if (nodeId) {
			claimConds.push("node_id = ?");
			claimParams.push(nodeId);
		}
		const allClaimRows = this.db
			.query<WorkspaceClaimRow, Array<string | number>>(
				`SELECT * FROM agent_workspace_claims
				 WHERE ${claimConds.join(" AND ")}
				 ORDER BY lamport DESC, updated_at DESC`,
			)
			.all(...claimParams);

		const matchesProp = (props: string[]): boolean =>
			property === null || findPropertyOverlap(props, [property]).length > 0;

		const activeClaims = allClaimRows
			.filter(
				(row) =>
					isActiveClaimStatus(row.status) && !isExpired(row.expires_at, nowMs),
			)
			.map(toClaimRecord)
			.filter((claim) => matchesProp(claim.properties));

		const recentHandoffs = allClaimRows
			.filter((row) => row.status === "completed" || row.status === "aborted")
			.map(toClaimRecord)
			.filter((claim) => matchesProp(claim.properties))
			.slice(0, handoffLimit);

		const regConds = ["table_id = ?"];
		const regParams: Array<string | number> = [tableId];
		if (nodeId) {
			regConds.push("node_id = ?");
			regParams.push(nodeId);
		}
		const regRows = this.db
			.query<CrdtRegisterRow, Array<string | number>>(
				`SELECT * FROM agent_crdt_registers
				 WHERE ${regConds.join(" AND ")}
				 ORDER BY lamport DESC, hlc_ts DESC, agent_id DESC`,
			)
			.all(...regParams);

		const mergedRegisters = regRows
			.map(toRegisterRecord)
			.filter((reg) => matchesProp(reg.targetProperties));

		const plannedIntents = mergedRegisters.filter(
			(reg) => !reg.deleted && reg.phase === "planned",
		);

		// Surface concurrent active awareness entries from 2+ distinct agents on the same (node, propertyKey).
		const activeByKey = new Map<string, CrdtRegisterRecord[]>();
		for (const reg of mergedRegisters) {
			if (
				reg.deleted ||
				reg.phase === "completed" ||
				reg.phase === "aborted"
			) {
				continue;
			}
			const key = `${reg.tableId}\0${reg.nodeId}\0${reg.propertyKey}`;
			const bucket = activeByKey.get(key);
			if (bucket) {
				bucket.push(reg);
			} else {
				activeByKey.set(key, [reg]);
			}
		}

		const conflicts: CrdtPropertyConflict[] = [];
		for (const bucket of activeByKey.values()) {
			const distinctAgents = new Set(bucket.map((r) => r.agentId));
			if (distinctAgents.size < 2) {
				continue;
			}
			const sample = bucket[0]!;
			conflicts.push({
				tableId: sample.tableId,
				nodeId: sample.nodeId,
				propertyKey: sample.propertyKey,
				agents: bucket.map((r) => ({
					agentId: r.agentId,
					planId: r.planId,
					phase: r.phase,
					lamport: r.lamport,
					hlcTs: r.hlcTs,
					notice: r.notice,
				})),
			});
		}

		return {
			tableId,
			nodeId,
			property,
			lamportClock: this.getLamportClock(),
			generatedAt: nowIso,
			activeClaims,
			plannedIntents,
			recentHandoffs,
			mergedRegisters,
			conflicts,
		};
	}

	/** Exports the state-based CRDT LWW-Element-Map snapshot for replica sync. */
	exportCrdtSnapshot(options: { tableId?: string } = {}): CrdtSnapshot {
		this.ensureSchema();
		const rows = options.tableId
			? this.db
					.query<CrdtRegisterRow, [string]>(
						`SELECT * FROM agent_crdt_registers
						 WHERE table_id = ?
						 ORDER BY table_id ASC, node_id ASC, property_key ASC, agent_id ASC`,
					)
					.all(options.tableId)
			: this.db
					.query<CrdtRegisterRow, []>(
						`SELECT * FROM agent_crdt_registers
						 ORDER BY table_id ASC, node_id ASC, property_key ASC, agent_id ASC`,
					)
					.all();
		return {
			schemaVersion: "bgdb-workspace-crdt/v1",
			lamportClock: this.getLamportClock(),
			exportedAt: new Date().toISOString(),
			registers: rows.map(toRegisterRecord),
		};
	}

	/**
	 * Merges a remote CRDT snapshot using LWW semilattice join (`compareCrdtVersions`).
	 * Commutative, associative, and idempotent across any delivery order.
	 */
	mergeCrdtSnapshot(snapshot: CrdtSnapshot): CrdtMergeResult {
		this.ensureSchema();
		if (
			!snapshot ||
			snapshot.schemaVersion !== "bgdb-workspace-crdt/v1" ||
			!Array.isArray(snapshot.registers)
		) {
			throw new RangeError(
				"Invalid CRDT snapshot: expected schemaVersion 'bgdb-workspace-crdt/v1' and registers array",
			);
		}

		return this.db.transaction(() => {
			let applied = 0;
			let skippedOlderOrEqual = 0;
			let maxLamport = snapshot.lamportClock ?? 0;

			for (const incoming of snapshot.registers) {
				const tableId = requireNonEmpty(incoming.tableId, "register.tableId");
				const nodeId = requireNonEmpty(incoming.nodeId, "register.nodeId");
				const propertyKey = requireNonEmpty(
					incoming.propertyKey,
					"register.propertyKey",
				);
				const agentId = requireNonEmpty(incoming.agentId, "register.agentId");
				if (
					typeof incoming.lamport !== "number" ||
					!Number.isInteger(incoming.lamport) ||
					incoming.lamport < 0
				) {
					throw new RangeError(
						"register.lamport must be a non-negative integer",
					);
				}
				if (incoming.lamport > maxLamport) {
					maxLamport = incoming.lamport;
				}
				const existingRow = this.db
					.query<CrdtRegisterRow, [string, string, string, string]>(
						`SELECT * FROM agent_crdt_registers
						 WHERE table_id = ? AND node_id = ? AND property_key = ? AND agent_id = ?`,
					)
					.get(tableId, nodeId, propertyKey, agentId);

				if (existingRow) {
					const existing = toRegisterRecord(existingRow);
					if (compareCrdtVersions(incoming, existing) <= 0) {
						skippedOlderOrEqual += 1;
						continue;
					}
				}

				this.upsertLocalRegister({
					tableId,
					nodeId,
					propertyKey,
					agentId,
					planId: incoming.planId ?? null,
					phase: incoming.phase,
					targetProperties: normalizeProperties(incoming.targetProperties),
					notice: incoming.notice ?? null,
					value: incoming.value ?? null,
					hlcTs: incoming.hlcTs,
					deleted: incoming.deleted === true,
					lamport: incoming.lamport,
				});
				applied += 1;
			}

			const lamportClock = this.advanceClockTo(maxLamport);
			return {
				received: snapshot.registers.length,
				applied,
				skippedOlderOrEqual,
				lamportClock,
			};
		})();
	}
}
