/**
 * Client-side model of one table under live editing: rows, and who holds,
 * plans, or locks each cell (row × property), fed by a board snapshot and the
 * workspace event stream. DOM-free, so it is unit-testable; the viewer
 * renders from it.
 *
 * Time is the server's: snapshot `serverTime` fixes the offset, and expiry
 * (claims, plans, locks lapse on their own, without an event) is evaluated
 * against server-adjusted now.
 */

import type {
	CrdtRegisterRecord,
	WorkspaceClaimRecord,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type { RowLockRecord } from "@/application/services/RowConcurrencyService.js";
import type {
	WorkspaceBoardColumn,
	WorkspaceBoardRow,
	WorkspaceBoardSnapshot,
} from "@/application/services/WorkspaceBoard.js";
import type {
	NodeWriteOutcome,
	WorkspaceClaimEventClaim,
	WorkspaceEvent,
} from "@/application/services/WorkspaceEvents.js";
import {
	covers as scopeCovers,
	type Scope,
	type ScopeFacets,
	WILDCARD_FACET,
} from "@/application/occupancy/core/index.js";

export const WHOLE_ROW = WILDCARD_FACET;
/** Node field shown as the first property column; the rest are attributes. */
export const TITLE_PROPERTY = "title";
const ACTIVE_CLAIM_STATUSES = new Set(["claimed", "updating"]);
export const FLASH_MS = 1_800;
const LOG_LIMIT = 200;
const BOARD_SPACE = "occupancy-board";
/** Activity points kept for {@link OccupancyBoardState.activityCenter}. */
const ACTIVITY_LIMIT = 300;

interface ActivityPoint {
	atMs: number;
	nodeId: string;
	agentId: string | null;
}

export interface BoardClaim {
	claimId: string;
	nodeId: string;
	agentId: string;
	planId: string;
	properties: string[];
	status: string;
	notice: string | null;
	/** Protocol v1 lease epoch when known (`WP4`). */
	epoch: number | null;
	expiresAtMs: number;
}

export interface BoardPlan {
	key: string;
	nodeId: string;
	agentId: string;
	planId: string;
	properties: string[];
	notice: string | null;
	expiresAtMs: number;
}

export interface BoardLock {
	nodeId: string;
	ownerId: string;
	/** Protocol v1 lease epoch when known (`WP4`). */
	epoch: number | null;
	expiresAtMs: number;
}

export interface BoardFlash {
	outcome: NodeWriteOutcome;
	actorId: string | null;
	holders: string[];
	/** Protocol v1 lease epoch when the write event carries one (`WP4`). */
	epoch: number | null;
	startedMs: number;
}

export type LogTone = "ok" | "warn" | "block" | "info";

/** `conflict` keeps only writes that met someone else's occupancy. */
export type LogFilter = "all" | "conflict";

export function isConflictTone(tone: LogTone): boolean {
	return tone === "warn" || tone === "block";
}

export interface BoardLogEntry {
	id: number;
	atMs: number;
	tone: LogTone;
	agentId: string | null;
	nodeId: string | null;
	text: string;
}

export interface AgentActivity {
	agentId: string;
	colorIndex: number;
	lastSeenMs: number;
	writes: Record<NodeWriteOutcome, number>;
}

export interface CellView {
	claim: BoardClaim | null;
	plans: BoardPlan[];
	lock: BoardLock | null;
	flash: BoardFlash | null;
	/** Two or more agents hold or plan this cell. */
	contested: boolean;
}

export interface ApplyResult {
	/** Rows whose values changed and should be refetched. */
	refreshNodeIds: string[];
	/** State changed in bulk; reload the snapshot. */
	resync: boolean;
}

export const AGENT_COLOR_COUNT = 12;

/** Protocol v1 lease epoch as a positive safe integer, or `null`. */
export function normalizeEpochValue(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}

function readEpochFromSource(source: unknown): number | null {
	if (source === null || typeof source !== "object" || Array.isArray(source)) {
		return null;
	}
	const record = source as Record<string, unknown>;
	const direct = normalizeEpochValue(record.epoch);
	if (direct !== null) return direct;
	const claim = record.claim;
	if (claim !== null && typeof claim === "object" && !Array.isArray(claim)) {
		const claimEpoch = normalizeEpochValue(
			(claim as Record<string, unknown>).epoch,
		);
		if (claimEpoch !== null) return claimEpoch;
	}
	const metadata = record.metadata;
	if (
		metadata !== null &&
		typeof metadata === "object" &&
		!Array.isArray(metadata)
	) {
		return normalizeEpochValue((metadata as Record<string, unknown>).epoch);
	}
	return null;
}

/** Reads `epoch` from event/record sources, including nested claim/metadata. */
export function readEpochValue(...sources: readonly unknown[]): number | null {
	for (const source of sources) {
		const epoch = readEpochFromSource(source);
		if (epoch !== null) return epoch;
	}
	return null;
}

/** Compact epoch label suffix; empty when absent so detail views stay clean. */
export function formatEpochSuffix(epoch: number | null | undefined): string {
	return typeof epoch === "number" && Number.isFinite(epoch)
		? ` · epoch ${epoch}`
		: "";
}

export function formatSecondsLeft(expiresAtMs: number, nowMs: number): string {
	if (!Number.isFinite(expiresAtMs)) return "만료 없음";
	return `${Math.max(0, Math.round((expiresAtMs - nowMs) / 1000))}초 남음`;
}

/** Tooltip/detail line for one board claim, surfacing `epoch` when present. */
export function formatBoardClaimDetail(
	claim: Pick<BoardClaim, "agentId" | "epoch" | "notice" | "expiresAtMs">,
	nowMs: number,
): string {
	return `점유: ${claim.agentId}${formatEpochSuffix(claim.epoch)} (${formatSecondsLeft(claim.expiresAtMs, nowMs)})${claim.notice ? ` · ${claim.notice}` : ""}`;
}

/** Tooltip/detail line for one board lock, surfacing `epoch` when present. */
export function formatBoardLockDetail(
	lock: Pick<BoardLock, "ownerId" | "epoch" | "expiresAtMs">,
	nowMs: number,
): string {
	return `행 락: ${lock.ownerId}${formatEpochSuffix(lock.epoch)} (${formatSecondsLeft(lock.expiresAtMs, nowMs)})`;
}

function parseMs(iso: string | null): number {
	if (iso === null) return Number.POSITIVE_INFINITY;
	const ms = Date.parse(iso);
	return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

function covers(
	nodeId: string,
	properties: readonly string[],
	property: string,
): boolean {
	if (properties.length === 0) return false;
	const leaseFacets: ScopeFacets = properties.includes(WHOLE_ROW)
		? WILDCARD_FACET
		: properties;
	const lease: Scope = {
		space: BOARD_SPACE,
		path: [nodeId],
		depth: "self",
		facets: leaseFacets,
	};
	const target: Scope = {
		space: BOARD_SPACE,
		path: [nodeId],
		depth: "self",
		facets: [property],
	};
	return scopeCovers(lease, target);
}

function planKey(nodeId: string, agentId: string, planId: string): string {
	return `${nodeId}\u0000${agentId}\u0000${planId}`;
}

function cellKey(nodeId: string, property: string): string {
	return `${nodeId}\u0000${property}`;
}

function compareNodeIds(a: string, b: string): number {
	const na = Number(a);
	const nb = Number(b);
	if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
	return a < b ? -1 : a > b ? 1 : 0;
}

function propertyList(properties: readonly string[]): string {
	return properties.includes(WHOLE_ROW) ? "행 전체" : properties.join(", ");
}

export class OccupancyBoardState {
	columns: WorkspaceBoardColumn[] = [];
	/** Property per grid column, in order: the title, then attribute identifiers. */
	properties: string[] = [TITLE_PROPERTY];
	tableLabel = "";
	tableKeys: string[] = [];
	totalRows = 0;
	/** Bumped on every change; renderers redraw when it moves. */
	version = 0;
	eventCount = 0;

	private rowOrder: string[] = [];
	private rowIndex = new Map<string, number>();
	private readonly rows = new Map<string, WorkspaceBoardRow>();
	private readonly claims = new Map<string, BoardClaim>();
	private readonly plans = new Map<string, BoardPlan>();
	private readonly locks = new Map<string, BoardLock>();
	private readonly flashes = new Map<string, BoardFlash>();
	private readonly agents = new Map<string, AgentActivity>();
	private claimsByNode = new Map<string, BoardClaim[]>();
	private plansByNode = new Map<string, BoardPlan[]>();
	private indexDirty = true;
	private log: BoardLogEntry[] = [];
	private conflictLog: BoardLogEntry[] = [];
	/** Conflicting writes seen since the board was created. */
	conflictCount = 0;
	private activity: ActivityPoint[] = [];
	private nextLogId = 1;
	private clockOffsetMs = 0;
	eventCursor = 0;

	/** Server-adjusted now. */
	now(localMs: number = Date.now()): number {
		return localMs + this.clockOffsetMs;
	}

	/** Replaces everything with a snapshot's first page and occupancy. */
	loadSnapshot(snapshot: WorkspaceBoardSnapshot, localMs: number = Date.now()): void {
		this.clockOffsetMs = Date.parse(snapshot.serverTime) - localMs;
		this.eventCursor = snapshot.eventCursor;
		this.columns = snapshot.columns;
		this.properties = [
			TITLE_PROPERTY,
			...snapshot.columns.map((column) => column.identifier),
		];
		this.tableLabel = snapshot.table.identifier;
		this.tableKeys = snapshot.tableKeys;
		this.totalRows = snapshot.totalRows;
		this.rows.clear();
		this.rowOrder = [];
		this.claims.clear();
		this.plans.clear();
		this.locks.clear();
		this.flashes.clear();
		this.appendRows(snapshot.rows);
		for (const claim of snapshot.claims) this.putClaim(fromClaimRecord(claim));
		for (const plan of snapshot.plans) this.putPlan(fromPlanRecord(plan));
		for (const lock of snapshot.locks) this.putLock(fromLockRecord(lock));
		this.touch();
	}

	/** Adds a later page of rows. */
	appendRows(rows: readonly WorkspaceBoardRow[]): void {
		this.upsertRows(rows);
	}

	/** Inserts or replaces rows, keeping id order. */
	upsertRows(rows: readonly WorkspaceBoardRow[]): void {
		let added = false;
		for (const row of rows) {
			if (!this.rows.has(row.id)) added = true;
			this.rows.set(row.id, row);
		}
		if (added) {
			this.rowOrder = [...this.rows.keys()].sort(compareNodeIds);
			this.rowIndex = new Map(this.rowOrder.map((id, index) => [id, index]));
			this.totalRows = Math.max(this.totalRows, this.rowOrder.length);
		}
		this.touch();
	}

	/** Drops rows that a refresh found gone. */
	removeRows(nodeIds: readonly string[]): void {
		let removed = false;
		for (const nodeId of nodeIds) {
			if (this.rows.delete(nodeId)) removed = true;
		}
		if (!removed) return;
		this.rowOrder = this.rowOrder.filter((id) => this.rows.has(id));
		this.rowIndex = new Map(this.rowOrder.map((id, index) => [id, index]));
		this.totalRows = Math.max(0, this.totalRows - nodeIds.length);
		this.touch();
	}

	get loadedRowCount(): number {
		return this.rowOrder.length;
	}

	rowAt(index: number): WorkspaceBoardRow | null {
		const id = this.rowOrder[index];
		return id === undefined ? null : (this.rows.get(id) ?? null);
	}

	indexOf(nodeId: string): number | null {
		return this.rowIndex.get(nodeId) ?? null;
	}

	hasRow(nodeId: string): boolean {
		return this.rows.has(nodeId);
	}

	/**
	 * Applies one feed event. Events the loaded snapshot already reflects
	 * (id at or below its cursor) are ignored.
	 */
	apply(event: WorkspaceEvent, localMs: number = Date.now()): ApplyResult {
		const result: ApplyResult = { refreshNodeIds: [], resync: false };
		const syntheticResync =
			event.type === "resync" &&
			(event.reason === "cursor_expired" || event.reason === "invalid_cursor");
		if (event.id <= this.eventCursor && !syntheticResync) return result;
		if (event.id > this.eventCursor) this.eventCursor = event.id;
		this.eventCount += 1;
		const nowMs = this.now(localMs);
		this.recordActivity(event, nowMs);
		switch (event.type) {
			case "plan": {
				const plan: BoardPlan = {
					key: planKey(event.nodeId, event.agentId, event.planId),
					nodeId: event.nodeId,
					agentId: event.agentId,
					planId: event.planId,
					properties: event.properties,
					notice: event.notice,
					expiresAtMs: parseMs(event.expiresAt),
				};
				this.putPlan(plan);
				this.seen(event.agentId, nowMs);
				this.addLog(nowMs, "info", event.agentId, event.nodeId,
					`${event.agentId} 계획 #${event.nodeId} [${propertyList(event.properties)}]${event.notice ? ` · ${event.notice}` : ""}`);
				break;
			}
			case "claim": {
				const claim = event.claim;
				this.seen(claim.agentId, nowMs);
				if (ACTIVE_CLAIM_STATUSES.has(claim.status)) {
					const known = this.claims.has(claim.claimId);
					this.putClaim(
						fromClaimEvent(claim, readEpochValue(event, claim)),
					);
					this.plans.delete(planKey(claim.nodeId, claim.agentId, claim.planId));
					if (!known) {
						this.addLog(nowMs, "info", claim.agentId, claim.nodeId,
							`${claim.agentId} 점유 #${claim.nodeId} [${propertyList(claim.properties)}]`);
					}
				} else {
					this.claims.delete(claim.claimId);
					this.plans.delete(planKey(claim.nodeId, claim.agentId, claim.planId));
					const verb = claim.status === "completed" ? "완료" : claim.status === "aborted" ? "중단" : claim.status;
					const tail = claim.handoffSummary ? ` · ${claim.handoffSummary}` : "";
					const version = claim.resultingVersion === null ? "" : ` v${claim.resultingVersion}`;
					this.addLog(nowMs, claim.status === "completed" ? "ok" : "info", claim.agentId, claim.nodeId,
						`${claim.agentId} ${verb} #${claim.nodeId}${version}${tail}`);
				}
				this.indexDirty = true;
				break;
			}
			case "lock": {
				this.seen(event.ownerId, nowMs);
				if (event.state === "held") {
					const known = this.locks.has(event.nodeId);
					this.putLock({
						nodeId: event.nodeId,
						ownerId: event.ownerId,
						epoch: readEpochValue(event),
						expiresAtMs: parseMs(event.expiresAt),
					});
					if (!known) {
						this.addLog(nowMs, "info", event.ownerId, event.nodeId,
							`${event.ownerId} 행 락 #${event.nodeId}`);
					}
				} else {
					this.locks.delete(event.nodeId);
					this.addLog(nowMs, "info", event.ownerId, event.nodeId,
						`${event.ownerId} 행 락 해제 #${event.nodeId}`);
				}
				break;
			}
			case "change": {
				if (event.actorId) this.seen(event.actorId, nowMs);
				this.addLog(nowMs, "ok", event.actorId, event.nodeId,
					`${event.actorId ?? "익명"} 커밋 #${event.nodeId} v${event.version} [${propertyList(event.properties)}]`);
				break;
			}
			case "write": {
				const actor = event.actorId ?? "익명";
				if (event.actorId) {
					this.seen(event.actorId, nowMs);
					const activity = this.agents.get(event.actorId);
					if (activity) activity.writes[event.outcome] += 1;
				}
				const flash: BoardFlash = {
					outcome: event.outcome,
					actorId: event.actorId,
					holders: [
						...new Set(event.holders.map((holder) => holder.holderId)),
					],
					epoch: readEpochValue(event),
					startedMs: nowMs,
				};
				const cells = event.properties.includes(WHOLE_ROW)
					? this.properties
					: event.properties;
				for (const property of cells) {
					this.flashes.set(cellKey(event.nodeId, property), flash);
				}
				if (event.outcome !== "blocked") {
					result.refreshNodeIds.push(event.nodeId);
				}
				const holders = flash.holders.length > 0 ? ` (점유: ${flash.holders.join(", ")})` : "";
				const label = event.outcome === "blocked" ? "쓰기 차단" : event.outcome === "warned" ? "경고 후 쓰기" : "쓰기";
				this.addLog(nowMs, event.outcome === "blocked" ? "block" : event.outcome === "warned" ? "warn" : "ok",
					event.actorId, event.nodeId,
					`${actor} ${label} #${event.nodeId} [${propertyList(event.properties)}]${holders}`);
				break;
			}
			case "path":
			case "untracked":
				break;
			case "resync":
				result.resync = true;
				break;
		}
		this.touch();
		return result;
	}

	/** Drops lapsed claims, plans, locks, and finished flashes; true if any. */
	prune(localMs: number = Date.now()): boolean {
		const nowMs = this.now(localMs);
		let changed = false;
		for (const [id, claim] of this.claims) {
			if (claim.expiresAtMs <= nowMs) {
				this.claims.delete(id);
				changed = true;
			}
		}
		for (const [key, plan] of this.plans) {
			if (plan.expiresAtMs <= nowMs) {
				this.plans.delete(key);
				changed = true;
			}
		}
		for (const [nodeId, lock] of this.locks) {
			if (lock.expiresAtMs <= nowMs) {
				this.locks.delete(nodeId);
				changed = true;
			}
		}
		for (const [key, flash] of this.flashes) {
			if (nowMs - flash.startedMs >= FLASH_MS) {
				this.flashes.delete(key);
				changed = true;
			}
		}
		if (changed) {
			this.indexDirty = true;
			this.touch();
		}
		return changed;
	}

	cell(nodeId: string, property: string): CellView {
		this.reindex();
		const claims = (this.claimsByNode.get(nodeId) ?? []).filter((claim) =>
			covers(nodeId, claim.properties, property),
		);
		const plans = (this.plansByNode.get(nodeId) ?? []).filter((plan) =>
			covers(nodeId, plan.properties, property),
		);
		const claim = claims[0] ?? null;
		const agents = new Set([
			...claims.map((c) => c.agentId),
			...plans.map((p) => p.agentId),
		]);
		return {
			claim,
			plans,
			lock: this.locks.get(nodeId) ?? null,
			flash: this.flashes.get(cellKey(nodeId, property)) ?? null,
			contested: agents.size > 1,
		};
	}

	rowLock(nodeId: string): BoardLock | null {
		return this.locks.get(nodeId) ?? null;
	}

	activeClaims(): BoardClaim[] {
		return [...this.claims.values()];
	}

	activePlans(): BoardPlan[] {
		return [...this.plans.values()];
	}

	activeLocks(): BoardLock[] {
		return [...this.locks.values()];
	}

	activeFlashes(): Array<{ nodeId: string; property: string; flash: BoardFlash }> {
		return [...this.flashes.entries()].map(([key, flash]) => {
			const [nodeId = "", property = ""] = key.split("\u0000");
			return { nodeId, property, flash };
		});
	}

	/** Agents in order of first appearance, which is also their color order. */
	agentList(): AgentActivity[] {
		return [...this.agents.values()];
	}

	agentColor(agentId: string): number {
		return this.ensureAgent(agentId).colorIndex;
	}

	/** Cells the agent holds right now (a whole-row claim counts every column). */
	heldCellCount(agentId: string): number {
		let count = 0;
		for (const claim of this.claims.values()) {
			if (claim.agentId !== agentId) continue;
			count += claim.properties.includes(WHOLE_ROW)
				? this.properties.length
				: claim.properties.length;
		}
		return count;
	}

	/** Newest first; `conflict` keeps its own longer history of warned and blocked writes. */
	recentLog(filter: LogFilter = "all"): readonly BoardLogEntry[] {
		return filter === "conflict" ? this.conflictLog : this.log;
	}

	/**
	 * Row index at the middle of recent activity (median of rows touched in
	 * the last `windowMs`), optionally of one agent; `null` when idle.
	 * Rows not loaded yet are skipped.
	 */
	activityCenter(
		windowMs: number,
		agentId: string | null = null,
		localMs: number = Date.now(),
	): number | null {
		const sinceMs = this.now(localMs) - windowMs;
		const indices: number[] = [];
		for (const point of this.activity) {
			if (point.atMs < sinceMs) break;
			if (agentId !== null && point.agentId !== agentId) continue;
			const index = this.indexOf(point.nodeId);
			if (index !== null) indices.push(index);
		}
		if (indices.length === 0) return null;
		indices.sort((a, b) => a - b);
		return indices[Math.floor((indices.length - 1) / 2)] ?? null;
	}

	private recordActivity(event: WorkspaceEvent, nowMs: number): void {
		const point = activityOf(event);
		if (!point) return;
		this.activity.unshift({ atMs: nowMs, ...point });
		if (this.activity.length > ACTIVITY_LIMIT) this.activity.length = ACTIVITY_LIMIT;
	}

	private putClaim(claim: BoardClaim): void {
		this.claims.set(claim.claimId, claim);
		this.ensureAgent(claim.agentId);
		this.indexDirty = true;
	}

	private putPlan(plan: BoardPlan): void {
		this.plans.set(plan.key, plan);
		this.ensureAgent(plan.agentId);
		this.indexDirty = true;
	}

	private putLock(lock: BoardLock): void {
		this.locks.set(lock.nodeId, lock);
		this.ensureAgent(lock.ownerId);
	}

	private ensureAgent(agentId: string): AgentActivity {
		let activity = this.agents.get(agentId);
		if (!activity) {
			activity = {
				agentId,
				colorIndex: this.agents.size % AGENT_COLOR_COUNT,
				lastSeenMs: 0,
				writes: { ok: 0, warned: 0, blocked: 0 },
			};
			this.agents.set(agentId, activity);
		}
		return activity;
	}

	private seen(agentId: string, nowMs: number): void {
		this.ensureAgent(agentId).lastSeenMs = nowMs;
	}

	private addLog(
		atMs: number,
		tone: LogTone,
		agentId: string | null,
		nodeId: string | null,
		text: string,
	): void {
		const entry = { id: this.nextLogId++, atMs, tone, agentId, nodeId, text };
		this.log.unshift(entry);
		if (this.log.length > LOG_LIMIT) this.log.length = LOG_LIMIT;
		if (isConflictTone(tone)) {
			this.conflictCount += 1;
			this.conflictLog.unshift(entry);
			if (this.conflictLog.length > LOG_LIMIT) this.conflictLog.length = LOG_LIMIT;
		}
	}

	private reindex(): void {
		if (!this.indexDirty) return;
		this.claimsByNode = groupByNode(this.claims.values());
		this.plansByNode = groupByNode(this.plans.values());
		this.indexDirty = false;
	}

	private touch(): void {
		this.version += 1;
	}
}

function groupByNode<T extends { nodeId: string }>(items: Iterable<T>): Map<string, T[]> {
	const grouped = new Map<string, T[]>();
	for (const item of items) {
		const list = grouped.get(item.nodeId) ?? [];
		list.push(item);
		grouped.set(item.nodeId, list);
	}
	return grouped;
}

function fromClaimRecord(claim: WorkspaceClaimRecord): BoardClaim {
	return {
		claimId: claim.claimId,
		nodeId: claim.nodeId,
		agentId: claim.agentId,
		planId: claim.planId,
		properties: claim.properties,
		status: claim.status,
		notice: claim.notice,
		epoch: readEpochValue(claim),
		expiresAtMs: parseMs(claim.expiresAt),
	};
}

function fromClaimEvent(
	claim: WorkspaceClaimEventClaim,
	epoch: number | null,
): BoardClaim {
	return {
		claimId: claim.claimId,
		nodeId: claim.nodeId,
		agentId: claim.agentId,
		planId: claim.planId,
		properties: claim.properties,
		status: claim.status,
		notice: claim.notice,
		epoch,
		expiresAtMs: parseMs(claim.expiresAt),
	};
}

function fromPlanRecord(plan: CrdtRegisterRecord): BoardPlan {
	return {
		key: planKey(plan.nodeId, plan.agentId, plan.planId),
		nodeId: plan.nodeId,
		agentId: plan.agentId,
		planId: plan.planId,
		properties: plan.targetProperties,
		notice: plan.notice,
		expiresAtMs: parseMs(plan.expiresAt),
	};
}

function fromLockRecord(lock: RowLockRecord): BoardLock {
	return {
		nodeId: lock.nodeId,
		ownerId: lock.ownerId,
		epoch: readEpochValue(lock),
		expiresAtMs: parseMs(lock.expiresAt),
	};
}

/** Where an event happened and who did it; releases and resyncs are not activity. */
function activityOf(event: WorkspaceEvent): { nodeId: string; agentId: string | null } | null {
	switch (event.type) {
		case "plan":
			return { nodeId: event.nodeId, agentId: event.agentId };
		case "claim":
			return { nodeId: event.claim.nodeId, agentId: event.claim.agentId };
		case "lock":
			return event.state === "held" ? { nodeId: event.nodeId, agentId: event.ownerId } : null;
		case "change":
		case "write":
			return { nodeId: event.nodeId, agentId: event.actorId };
		case "path":
			return null;
		case "untracked":
			return null;
		case "resync":
			return null;
	}
}
