/**
 * Client-side model of one agent-hub space's path tree under live editing:
 * the indexed paths, who claims, plans, or locks each path, conflicts from
 * writes and untracked changes, and directory rollups for collapsed branches.
 * DOM-free and free of Node built-ins, so it is unit-testable and portable;
 * the viewer renders from it.
 *
 * Time is the server's: snapshot `serverTime` fixes the offset, and expiry
 * (claims, plans, locks lapse on their own, without an event) is evaluated
 * against server-adjusted now.
 */

import type { HubSpaceRecord, PathIndexNode, PathNodeKind } from "@/application/hub/PathIndexService.js";
import {
	isPrefix,
	normalizeScope,
	type Scope,
	type ScopeDepth,
	type ScopeFacets,
	WILDCARD_FACET,
} from "@/application/occupancy/core/index.js";
import type {
	CrdtRegisterRecord,
	WorkspaceClaimRecord,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type { RowLockRecord } from "@/application/services/RowConcurrencyService.js";
import type {
	NodeWriteOutcome,
	WorkspaceClaimEventClaim,
	WorkspaceEvent,
	WorkspaceLockEvent,
	WorkspacePathEvent,
	WorkspacePlanEvent,
	WorkspaceUntrackedEvent,
	WorkspaceWriteEvent,
} from "@/application/services/WorkspaceEvents.js";
import {
	AGENT_COLOR_COUNT,
	type AgentActivity,
	type BoardLogEntry,
	FLASH_MS,
	type LogFilter,
	type LogTone,
	formatEpochSuffix,
	formatSecondsLeft,
	isConflictTone,
	readEpochValue,
} from "../occupancy/OccupancyBoardState.js";

const ACTIVE_CLAIM_STATUSES = new Set(["claimed", "updating"]);
const LOG_LIMIT = 200;
const ACTIVITY_LIMIT = 300;
const MAX_AGENTS = 100;
const DEFAULT_ACTIVITY_WINDOW_MS = 4_000;
const EVENT_TO_APPLY_RING_CAPACITY = 500;
const EMPTY_CLAIMS: readonly HubTreeClaim[] = [];
const EMPTY_PLANS: readonly HubTreePlan[] = [];

export type HubWriteSource = "hook" | "hub" | "watcher" | "unknown";
export type HubLogTone = LogTone | "untracked";
export type HubOccupancyScope = "node" | "subtree";

export interface HubBoardSnapshot {
	space: HubSpaceRecord;
	serverTime: string;
	/** Id of the last workspace event this snapshot already reflects. */
	eventCursor: number;
	nodes: PathIndexNode[];
	claims: WorkspaceClaimRecord[];
	/** Live registers still in the `planned` phase. */
	plans: CrdtRegisterRecord[];
	locks: RowLockRecord[];
}

export interface HubTreeClaim {
	claimId: string;
	nodeId: string;
	path: string;
	agentId: string;
	planId: string;
	properties: string[];
	status: string;
	notice: string | null;
	scope: HubOccupancyScope;
	/** Canonical WP2 protocol scope parsed from Q13 fields when available. */
	protocolScope?: Scope;
	/** Protocol v1 lease epoch when known (`WP4`). */
	epoch: number | null;
	expiresAtMs: number;
}

export interface HubTreePlan {
	key: string;
	nodeId: string;
	path: string;
	agentId: string;
	planId: string;
	properties: string[];
	notice: string | null;
	scope: HubOccupancyScope;
	/** Canonical WP2 protocol scope parsed from Q13 fields when available. */
	protocolScope?: Scope;
	expiresAtMs: number;
}

export interface HubTreeLock {
	nodeId: string;
	path: string;
	ownerId: string;
	/** Canonical WP2 protocol scope for the lock (`subtree`, `"*"`). */
	protocolScope?: Scope;
	/** Protocol v1 lease epoch when known (`WP4`). */
	epoch: number | null;
	expiresAtMs: number;
}

export interface HubTreeFlash {
	outcome: NodeWriteOutcome;
	actorId: string | null;
	holders: string[];
	source: HubWriteSource;
	path: string;
	properties: string[];
	/** Protocol v1 lease epoch when the write event carries one (`WP4`). */
	epoch: number | null;
	startedMs: number;
}

export interface HubTreeUntracked {
	path: string;
	holders: string[];
	atMs: number;
	count: number;
}

export interface HubTreeLogEntry extends Omit<BoardLogEntry, "tone" | "nodeId"> {
	tone: HubLogTone;
	nodeId: string | null;
	path: string | null;
}

export interface EventToApplyStats {
	count: number;
	p50Ms: number;
	p95Ms: number;
	maxMs: number;
}

export type EventToApplySliStatus = "idle" | "pass" | "warn" | "fail";
export type EventToApplySliLabel = "Pass" | "Warn" | "Fail" | "-";

/** Formats a millisecond value for compact diagnostic display. */
export function formatEventToApplyMs(ms: number): string {
	if (typeof ms !== "number" || !Number.isFinite(ms)) return "-";
	return `${Math.round(Math.max(0, ms) * 10) / 10}ms`;
}

/** Classifies the p95 event-to-apply latency against the SLI-11 thresholds. */
export function eventToApplySliStatus(
	stats: EventToApplyStats,
): EventToApplySliStatus {
	if (!stats || stats.count <= 0 || !Number.isFinite(stats.p95Ms)) {
		return "idle";
	}
	if (stats.p95Ms <= 200) return "pass";
	if (stats.p95Ms <= 500) return "warn";
	return "fail";
}

/** Human-readable SLI-11 status label; idle renders as `-`. */
export function eventToApplySliLabel(
	status: EventToApplySliStatus,
): EventToApplySliLabel {
	if (status === "pass") return "Pass";
	if (status === "warn") return "Warn";
	if (status === "fail") return "Fail";
	return "-";
}

/** Pure one-line diagnostic summary of event-to-apply latency samples. */
export function formatEventToApplyDiagnostic(
	stats: EventToApplyStats,
): string {
	const status = eventToApplySliStatus(stats);
	return `count ${stats.count} · p50 ${formatEventToApplyMs(stats.p50Ms)} · p95 ${formatEventToApplyMs(stats.p95Ms)} · max ${formatEventToApplyMs(stats.maxMs)} · SLI-11 ${eventToApplySliLabel(status)}`;
}

export interface HubTreeAgentActivity extends AgentActivity {
	claimCount: number;
	planCount: number;
}

export interface DirectoryRollup {
	path: string;
	directClaimCount: number;
	subtreeClaimCount: number;
	directPlanCount: number;
	subtreePlanCount: number;
	directConflictCount: number;
	subtreeConflictCount: number;
	directUntrackedCount: number;
	subtreeUntrackedCount: number;
	directLockCount: number;
	subtreeLockCount: number;
	hasSubtreeActivity: boolean;
	contested: boolean;
}

export interface FlatTreeRow extends PathIndexNode {
	index: number;
	isDirectory: boolean;
	isLeaf: boolean;
	expanded: boolean;
	isAncestorContext: boolean;
	isSearchMatch: boolean;
	claims: readonly HubTreeClaim[];
	claim: HubTreeClaim | null;
	plans: readonly HubTreePlan[];
	lock: HubTreeLock | null;
	flash: HubTreeFlash | null;
	untracked: HubTreeUntracked | null;
	source: HubWriteSource | null;
	directClaimCount: number;
	subtreeClaimCount: number;
	directPlanCount: number;
	subtreePlanCount: number;
	directConflictCount: number;
	subtreeConflictCount: number;
	directUntrackedCount: number;
	subtreeUntrackedCount: number;
	directLockCount: number;
	subtreeLockCount: number;
	hasSubtreeActivity: boolean;
	contested: boolean;
}

export interface HubApplyResult {
	refreshNodeIds: string[];
	refreshPaths: string[];
	resync: boolean;
	changed: boolean;
}

type RollupNumberField =
	| "directClaimCount"
	| "subtreeClaimCount"
	| "directPlanCount"
	| "subtreePlanCount"
	| "directConflictCount"
	| "subtreeConflictCount"
	| "directUntrackedCount"
	| "subtreeUntrackedCount"
	| "directLockCount"
	| "subtreeLockCount";

interface ActivityPoint {
	atMs: number;
	path: string;
	agentId: string | null;
}

interface ClaimEventExtras extends Omit<WorkspaceClaimEventClaim, "path"> {
	metadata?: Record<string, unknown> | null;
	path?: unknown;
}

interface PlanEventExtras extends Omit<WorkspacePlanEvent, "path"> {
	value?: Record<string, unknown> | null;
	metadata?: Record<string, unknown> | null;
	path?: unknown;
}

interface LockEventExtras extends Omit<WorkspaceLockEvent, "path"> {
	path?: unknown;
}

interface PathEventExtras extends Omit<WorkspacePathEvent, "nodeId"> {
	nodeId?: unknown;
}

type WriteEventExtras = WorkspaceWriteEvent;

function parseMs(value: string | null | undefined): number {
	if (value === null || value === undefined) return Number.POSITIVE_INFINITY;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

function parentPathOf(path: string): string | null {
	if (path === "") return null;
	const slash = path.lastIndexOf("/");
	return slash < 0 ? "" : path.slice(0, slash);
}

function baseNameOf(path: string): string {
	if (path === "") return "";
	const slash = path.lastIndexOf("/");
	return slash < 0 ? path : path.slice(slash + 1);
}

function depthOf(path: string): number {
	if (path === "") return 0;
	return path.split("/").length;
}

function planKey(nodeId: string, agentId: string, planId: string): string {
	return `${nodeId}\u0000${agentId}\u0000${planId}`;
}

function isHubConflictTone(tone: HubLogTone): boolean {
	return tone === "untracked" || isConflictTone(tone);
}

function propertyList(properties: readonly string[]): string {
	return properties.includes("*") ? "경로 전체" : properties.join(", ");
}

function pathSegments(path: string | null | undefined): string[] {
	if (path === null || path === undefined || path.length === 0) return [];
	return path.split("/").filter((segment) => segment.length > 0);
}

/** Segment-wise prefix via WP2 core (`src` is not a prefix of `src2`). */
function isPathWithin(prefixPath: string, targetPath: string): boolean {
	return isPrefix(pathSegments(prefixPath), pathSegments(targetPath));
}

function isScopeObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return false;
	}
	const record = value as Record<string, unknown>;
	if (typeof record.space === "string") return true;
	return (
		Array.isArray(record.path) &&
		(record.depth !== undefined || record.facets !== undefined)
	);
}

function readScopePathFromObject(value: unknown): string | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		return null;
	}
	const record = value as Record<string, unknown>;
	for (const key of ["protocolScope", "scope"] as const) {
		const candidate = record[key];
		if (!isScopeObject(candidate)) continue;
		const path = candidate.path;
		if (
			Array.isArray(path) &&
			path.every((segment) => typeof segment === "string")
		) {
			return (path as string[]).join("/");
		}
	}
	return null;
}

function readPathFromObject(value: unknown): string | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	if (typeof record.path === "string") return record.path;
	const scopePath = readScopePathFromObject(record);
	if (scopePath !== null) return scopePath;
	const nestedValue = readPathFromObject(record.value);
	if (nestedValue !== null) return nestedValue;
	const metadata = record.metadata;
	if (
		metadata &&
		typeof metadata === "object" &&
		!Array.isArray(metadata)
	) {
		const metadataRecord = metadata as Record<string, unknown>;
		if (typeof metadataRecord.path === "string") return metadataRecord.path;
		const metadataScopePath = readScopePathFromObject(metadataRecord);
		if (metadataScopePath !== null) return metadataScopePath;
	}
	return null;
}

function collectScopeSources(...values: readonly unknown[]): unknown[] {
	const sources: unknown[] = [];
	const seen = new Set<unknown>();
	const visit = (value: unknown): void => {
		if (value === null || typeof value !== "object" || Array.isArray(value)) {
			return;
		}
		if (seen.has(value)) return;
		seen.add(value);
		sources.push(value);
		const record = value as Record<string, unknown>;
		if (record.value !== null && typeof record.value === "object") {
			visit(record.value);
		}
		if (record.metadata !== null && typeof record.metadata === "object") {
			visit(record.metadata);
		}
		if (record.claim !== null && typeof record.claim === "object") {
			visit(record.claim);
		}
	};
	for (const value of values) visit(value);
	return sources;
}

interface HubScopeResolution {
	scope: HubOccupancyScope;
	protocolScope: Scope;
}

/**
 * Q13 dual-read: structured WP2 `Scope` (`protocolScope` or object `scope`)
 * first, then legacy `"node" | "subtree"` string + additive `depth`.
 */
function resolveHubScope(input: {
	space: string | null | undefined;
	path: string | null;
	kind?: PathNodeKind;
	sources: readonly unknown[];
	defaultDepth?: ScopeDepth;
}): HubScopeResolution {
	const fallbackSpace =
		typeof input.space === "string" && input.space.trim().length > 0
			? input.space
			: "hub-space";
	const fallbackPath = pathSegments(input.path);
	let explicit: Scope | null = null;
	let depthHint: ScopeDepth | null = null;
	for (const source of input.sources) {
		if (source === null || typeof source !== "object" || Array.isArray(source)) {
			continue;
		}
		const record = source as Record<string, unknown>;
		if (explicit === null) {
			for (const candidate of [record.protocolScope, record.scope]) {
				if (!isScopeObject(candidate)) continue;
				try {
					const candidateSpace =
						typeof candidate.space === "string" &&
						candidate.space.trim().length > 0
							? candidate.space
							: fallbackSpace;
					const candidatePath = Array.isArray(candidate.path)
						? (candidate.path as unknown[]).filter(
								(segment): segment is string =>
									typeof segment === "string" && segment.length > 0,
							)
						: fallbackPath;
					const candidateDepth =
						candidate.depth === "self" || candidate.depth === "subtree"
							? candidate.depth
							: "self";
					explicit = normalizeScope({
						space: candidateSpace,
						path: candidatePath,
						depth: candidateDepth,
						facets:
							candidate.facets === undefined
								? (WILDCARD_FACET as ScopeFacets)
								: (candidate.facets as ScopeFacets),
					});
					break;
				} catch {
					explicit = null;
				}
			}
		}
		if (depthHint === null) {
			if (record.depth === "self" || record.depth === "subtree") {
				depthHint = record.depth;
			} else if (record.scope === "subtree") {
				depthHint = "subtree";
			} else if (record.scope === "node") {
				depthHint = "self";
			}
		}
	}
	const baseDepth =
		explicit?.depth ??
		depthHint ??
		input.defaultDepth ??
		(input.kind === "dir" ? "subtree" : "self");
	const effectiveDepth: ScopeDepth =
		baseDepth === "subtree" && input.kind === "file" ? "self" : baseDepth;
	let protocolScope: Scope;
	if (explicit !== null) {
		protocolScope =
			explicit.depth === effectiveDepth
				? explicit
				: normalizeScope({
						space: explicit.space,
						path: explicit.path,
						depth: effectiveDepth,
						facets: effectiveDepth === "subtree" ? "*" : explicit.facets,
					});
	} else {
		protocolScope = normalizeScope({
			space: fallbackSpace,
			path: fallbackPath,
			depth: effectiveDepth,
			facets: WILDCARD_FACET,
		});
	}
	return {
		scope: effectiveDepth === "subtree" ? "subtree" : "node",
		protocolScope,
	};
}

/** Tooltip/detail line for one tree claim, surfacing `epoch` when present. */
export function formatHubClaimDetail(
	claim: Pick<
		HubTreeClaim,
		"agentId" | "scope" | "epoch" | "notice" | "expiresAtMs"
	>,
	nowMs: number,
): string {
	return `점유: ${claim.agentId}${formatEpochSuffix(claim.epoch)} (${claim.scope}, ${formatSecondsLeft(claim.expiresAtMs, nowMs)})${claim.notice ? ` · ${claim.notice}` : ""}`;
}

/** Tooltip/detail line for one tree plan. */
export function formatHubPlanDetail(
	plan: Pick<HubTreePlan, "agentId" | "scope" | "notice">,
): string {
	return `계획: ${plan.agentId} (${plan.scope})${plan.notice ? ` · ${plan.notice}` : ""}`;
}

/** Tooltip/detail line for one tree row lock, surfacing `epoch` when present. */
export function formatHubLockDetail(
	lock: Pick<HubTreeLock, "ownerId" | "epoch" | "expiresAtMs">,
	nowMs: number,
): string {
	return `행 락: ${lock.ownerId}${formatEpochSuffix(lock.epoch)} (${formatSecondsLeft(lock.expiresAtMs, nowMs)})`;
}

function compareTreeNodes(
	a: PathIndexNode | undefined,
	b: PathIndexNode | undefined,
): number {
	if (!a || !b) return 0;
	const aDir = a.kind === "dir" ? 0 : 1;
	const bDir = b.kind === "dir" ? 0 : 1;
	if (aDir !== bDir) return aDir - bDir;
	if (a.name < b.name) return -1;
	if (a.name > b.name) return 1;
	if (a.path < b.path) return -1;
	if (a.path > b.path) return 1;
	return 0;
}

function createRollup(path: string): DirectoryRollup {
	return {
		path,
		directClaimCount: 0,
		subtreeClaimCount: 0,
		directPlanCount: 0,
		subtreePlanCount: 0,
		directConflictCount: 0,
		subtreeConflictCount: 0,
		directUntrackedCount: 0,
		subtreeUntrackedCount: 0,
		directLockCount: 0,
		subtreeLockCount: 0,
		hasSubtreeActivity: false,
		contested: false,
	};
}

export class HubTreeState {
	space: HubSpaceRecord | null = null;
	/** Bumped on every change; renderers redraw when it moves. */
	version = 0;
	eventCount = 0;
	eventCursor = 0;
	/** Conflicting events since the state was created (warn/block/untracked). */
	conflictCount = 0;
	untrackedEventCount = 0;
	readonly expanded = new Set<string>();
	searchQuery = "";
	logFilter: LogFilter = "all";
	logPaused = false;
	logHovered = false;
	focusAgent: string | null = null;

	private clockOffsetMs = 0;
	private readonly nodesByPath = new Map<string, PathIndexNode>();
	private readonly nodeIdToPath = new Map<string, string>();
	private readonly childrenByPath = new Map<string, string[]>();
	private postOrder: string[] = [];
	private treeDirty = true;
	private layoutDirty = true;
	private rollupsDirty = true;
	private directDirty = true;
	private rollupCache = new Map<string, DirectoryRollup>();
	private claimsByPath = new Map<string, HubTreeClaim[]>();
	private plansByPath = new Map<string, HubTreePlan[]>();
	private locksByPath = new Map<string, HubTreeLock>();
	private visibleCache: FlatTreeRow[] | null = null;
	private visiblePathIndex = new Map<string, number>();
	private readonly rowCache = new Map<string, FlatTreeRow>();

	private readonly claims = new Map<string, HubTreeClaim>();
	private readonly plans = new Map<string, HubTreePlan>();
	/** Keyed by node id, like the row-lock layer. */
	private readonly locks = new Map<string, HubTreeLock>();
	private readonly flashes = new Map<string, HubTreeFlash>();
	private readonly untracked = new Map<string, HubTreeUntracked>();
	private readonly sources = new Map<string, HubWriteSource>();
	private readonly agents = new Map<string, AgentActivity>();
	private nextAgentColorIndex = 0;
	private log: HubTreeLogEntry[] = [];
	private conflictLog: HubTreeLogEntry[] = [];
	private readonly activity: ActivityPoint[] = [];
	private readonly eventToApplyLatencies: number[] = [];
	private eventToApplyWriteIndex = 0;
	private nextLogId = 1;
	private logHoldMarkId = 0;
	private logHeld = false;

	/** Server-adjusted now. */
	now(localMs: number = Date.now()): number {
		return localMs + this.clockOffsetMs;
	}

	get nodeCount(): number {
		return this.nodesByPath.size;
	}

	get totalPaths(): number {
		return this.nodesByPath.size;
	}

	get visibleRowCount(): number {
		return this.visibleRows().length;
	}

	get searchActive(): boolean {
		return this.searchQuery.trim().length > 0;
	}

	get untrackedCount(): number {
		return this.untrackedEventCount;
	}

	get tableLabel(): string {
		return this.space?.identifier ?? "";
	}

	get queuedCount(): number {
		return this.queuedLogCount();
	}

	/** Replaces everything with a snapshot's nodes and active occupancy. */
	loadSnapshot(
		snapshot: HubBoardSnapshot,
		localMs: number = Date.now(),
	): void {
		const previousTableId = this.space?.tableId ?? null;
		const serverMs = Date.parse(snapshot.serverTime);
		this.clockOffsetMs = Number.isNaN(serverMs) ? 0 : serverMs - localMs;
		this.space = {
			...snapshot.space,
			ignoreGlobs: [...snapshot.space.ignoreGlobs],
		};
		this.eventCursor = snapshot.eventCursor;
		this.nodesByPath.clear();
		this.nodeIdToPath.clear();
		this.childrenByPath.clear();
		this.rollupCache.clear();
		this.rowCache.clear();
		this.visibleCache = null;
		this.visiblePathIndex.clear();
		this.claims.clear();
		this.plans.clear();
		this.locks.clear();
		this.flashes.clear();
		this.untracked.clear();
		this.sources.clear();
		this.claimsByPath = new Map();
		this.plansByPath = new Map();
		this.locksByPath = new Map();

		for (const rawNode of snapshot.nodes ?? []) {
			const node: PathIndexNode = { ...rawNode };
			this.nodesByPath.set(node.path, node);
			this.nodeIdToPath.set(node.id, node.path);
		}
		this.ensureRoot();
		for (const path of [...this.nodesByPath.keys()]) {
			if (path !== "") this.ensureAncestors(path);
		}
		for (const claim of snapshot.claims ?? []) {
			if (!ACTIVE_CLAIM_STATUSES.has(claim.status)) continue;
			const path = this.resolveClaimRecordPath(claim);
			if (path === null) continue;
			this.putClaim(this.toTreeClaim(claim, path));
		}
		for (const plan of snapshot.plans ?? []) {
			if (plan.phase !== "planned" || plan.deleted) continue;
			const path = this.resolvePlanRecordPath(plan);
			if (path === null) continue;
			this.putPlan(this.toTreePlan(plan, path));
		}
		for (const lock of snapshot.locks ?? []) {
			const path = this.resolveLockRecordPath(lock);
			if (path === null) continue;
			this.putLock(this.toTreeLock(lock, path));
		}
		if (previousTableId !== snapshot.space.tableId) {
			this.expanded.clear();
			this.expanded.add("");
			for (const node of this.nodesByPath.values()) {
				if (
					node.kind === "dir" &&
					node.path !== "" &&
					parentPathOf(node.path) === ""
				) {
					this.expanded.add(node.path);
				}
			}
			this.searchQuery = "";
			this.focusAgent = null;
		}
		this.treeDirty = true;
		this.layoutDirty = true;
		this.rollupsDirty = true;
		this.directDirty = true;
		this.visibleCache = null;
		this.invalidateData();
	}

	nodeAt(path: string): PathIndexNode | null {
		return this.nodesByPath.get(path) ?? null;
	}

	nodeIdForPath(path: string): string | null {
		return this.nodesByPath.get(path)?.id ?? null;
	}

	pathForNodeId(nodeId: string): string | null {
		return this.nodeIdToPath.get(nodeId) ?? null;
	}

	isExpanded(path: string): boolean {
		return this.expanded.has(path);
	}

	setExpanded(path: string, expanded: boolean): boolean {
		const node = this.nodesByPath.get(path);
		if (node?.kind !== "dir") return false;
		const had = this.expanded.has(path);
		if (expanded === had) return false;
		if (expanded) this.expanded.add(path);
		else this.expanded.delete(path);
		this.invalidateLayout();
		return true;
	}

	toggleExpanded(path: string): boolean {
		const node = this.nodesByPath.get(path);
		if (node?.kind !== "dir") return this.expanded.has(path);
		const next = !this.expanded.has(path);
		if (next) this.expanded.add(path);
		else this.expanded.delete(path);
		this.invalidateLayout();
		return next;
	}

	expandAll(): void {
		let changed = false;
		if (!this.expanded.has("")) changed = true;
		for (const node of this.nodesByPath.values()) {
			if (node.kind !== "dir") continue;
			if (!this.expanded.has(node.path)) {
				changed = true;
				this.expanded.add(node.path);
			}
		}
		if (changed) this.invalidateLayout();
	}

	collapseAll(): void {
		if (this.expanded.size === 0) return;
		this.expanded.clear();
		this.invalidateLayout();
	}

	/** Expands every ancestor directory of `path`; returns true if any changed. */
	expandAncestors(path: string): boolean {
		let changed = false;
		let parent = parentPathOf(path);
		while (parent !== null) {
			const node = this.nodesByPath.get(parent);
			if (node?.kind === "dir" && !this.expanded.has(parent)) {
				this.expanded.add(parent);
				changed = true;
			}
			if (parent === "") break;
			parent = parentPathOf(parent);
		}
		if (changed) this.invalidateLayout();
		return changed;
	}

	expandTo(path: string): boolean {
		return this.expandAncestors(path);
	}

	setSearchQuery(query: string): void {
		const next = typeof query === "string" ? query.trim() : "";
		if (next === this.searchQuery) return;
		this.searchQuery = next;
		this.invalidateLayout();
	}

	setFocusAgent(agentId: string | null): void {
		if (this.focusAgent === agentId) return;
		this.focusAgent = agentId;
		this.invalidateLayout();
	}

	setLogFilter(filter: LogFilter): void {
		if (this.logFilter === filter) return;
		this.logFilter = filter;
		this.invalidateLayout();
	}

	setLogPaused(paused: boolean): void {
		if (this.logPaused === paused) return;
		this.logPaused = paused;
		this.syncLogHold();
		this.invalidateLayout();
	}

	setLogHovered(hovered: boolean): void {
		if (this.logHovered === hovered) return;
		this.logHovered = hovered;
		this.syncLogHold();
		this.invalidateLayout();
	}

	isLogHeld(): boolean {
		return this.logPaused || this.logHovered;
	}

	/** New log entries waiting while the log is paused or hovered. */
	queuedLogCount(filter: LogFilter = this.logFilter): number {
		if (!this.isLogHeld()) return 0;
		let count = 0;
		for (const entry of this.recentLog(filter)) {
			if (entry.id > this.logHoldMarkId) count += 1;
		}
		return count;
	}

	visibleRows(): readonly FlatTreeRow[] {
		if (!this.layoutDirty && this.visibleCache !== null) {
			return this.visibleCache;
		}
		this.ensureTreeIndex();
		const rows: FlatTreeRow[] = [];
		const indexMap = new Map<string, number>();
		if (this.searchActive) {
			this.flattenSearch(rows, indexMap);
		} else {
			this.flattenExpanded(rows, indexMap);
		}
		this.visibleCache = rows;
		this.visiblePathIndex = indexMap;
		this.layoutDirty = false;
		return rows;
	}

	rowAt(index: number): FlatTreeRow | null {
		return this.visibleRows()[index] ?? null;
	}

	indexOfPath(path: string): number | null {
		this.visibleRows();
		return this.visiblePathIndex.get(path) ?? null;
	}

	rowForPath(path: string): FlatTreeRow | null {
		const index = this.indexOfPath(path);
		if (index !== null) return this.rowAt(index);
		const node = this.nodesByPath.get(path);
		if (!node) return null;
		this.ensureTreeIndex();
		return this.buildRow(node, -1, false, false);
	}

	rollupFor(path: string): DirectoryRollup | null {
		this.ensureTreeIndex();
		this.ensureRollups();
		return this.rollupCache.get(path) ?? null;
	}

	directoryRollup(path: string): DirectoryRollup | null {
		return this.rollupFor(path);
	}

	rollup(path: string): DirectoryRollup | null {
		return this.rollupFor(path);
	}

	/** Applies one feed event; events at or below the snapshot cursor are ignored. */
	apply(event: WorkspaceEvent, localMs: number = Date.now()): HubApplyResult {
		const result: HubApplyResult = {
			refreshNodeIds: [],
			refreshPaths: [],
			resync: false,
			changed: false,
		};
		const syntheticResync =
			event.type === "resync" &&
			(event.reason === "cursor_expired" || event.reason === "invalid_cursor");
		if (event.id <= this.eventCursor && !syntheticResync) return result;
		this.eventCount += 1;
		if (event.id > this.eventCursor) this.eventCursor = event.id;
		const nowMs = this.now(localMs);
		const eventAtMs =
			typeof event.at === "string" ? Date.parse(event.at) : Number.NaN;
		if (Number.isFinite(eventAtMs)) {
			this.recordEventToApplyLatency(Math.max(0, nowMs - eventAtMs));
		}
		switch (event.type) {
			case "plan": {
				const raw = event as PlanEventExtras;
				const path = this.resolvePlanEventPath(raw);
				const agentId = raw.agentId;
				this.seen(agentId, nowMs);
				if (path !== null) {
					this.syncSyntheticNodeId(path, raw.nodeId);
					const nodeKind = this.nodesByPath.get(path)?.kind;
					const resolved = resolveHubScope({
						space: raw.tableId ?? this.space?.tableId ?? null,
						path,
						kind: nodeKind,
						sources: collectScopeSources(raw),
					});
					const plan: HubTreePlan = {
						key: planKey(raw.nodeId, agentId, raw.planId),
						nodeId: raw.nodeId,
						path,
						agentId,
						planId: raw.planId,
						properties: raw.properties ?? ["*"],
						notice: raw.notice,
						scope: resolved.scope,
						protocolScope: resolved.protocolScope,
						expiresAtMs: parseMs(raw.expiresAt),
					};
					this.putPlan(plan);
					this.recordActivity(path, agentId, nowMs);
					result.refreshPaths.push(path);
					const node = this.nodesByPath.get(path);
					if (node) result.refreshNodeIds.push(node.id);
					this.addLog(
						nowMs,
						"info",
						agentId,
						node?.id ?? raw.nodeId,
						`${agentId} 계획 ${path} [${propertyList(raw.properties ?? ["*"])}]${raw.notice ? ` · ${raw.notice}` : ""}`,
						path,
					);
				} else {
					this.addLog(
						nowMs,
						"info",
						agentId,
						raw.nodeId,
						`${agentId} 계획 #${raw.nodeId} [${propertyList(raw.properties ?? ["*"])}]${raw.notice ? ` · ${raw.notice}` : ""}`,
						null,
					);
				}
				break;
			}
			case "claim": {
				const raw = event.claim as ClaimEventExtras;
				const path = this.resolveClaimEventPath(raw, event);
				const agentId = raw.agentId;
				this.seen(agentId, nowMs);
				if (path !== null) {
					this.syncSyntheticNodeId(path, raw.nodeId);
				}
				const matchingPlanKey = planKey(raw.nodeId, agentId, raw.planId);
				if (ACTIVE_CLAIM_STATUSES.has(raw.status)) {
					const known = this.claims.has(raw.claimId);
					this.plans.delete(matchingPlanKey);
					if (path !== null) {
						const nodeKind = this.nodesByPath.get(path)?.kind;
						const resolved = resolveHubScope({
							space: raw.tableId ?? this.space?.tableId ?? null,
							path,
							kind: nodeKind,
							sources: collectScopeSources(event),
						});
						const claim: HubTreeClaim = {
							claimId: raw.claimId,
							nodeId: raw.nodeId,
							path,
							agentId,
							planId: raw.planId,
							properties: raw.properties ?? ["*"],
							status: raw.status,
							notice: raw.notice,
							scope: resolved.scope,
							protocolScope: resolved.protocolScope,
							epoch: readEpochValue(event, raw, raw.metadata),
							expiresAtMs: parseMs(raw.expiresAt),
						};
						this.putClaim(claim);
						this.recordActivity(path, agentId, nowMs);
						result.refreshPaths.push(path);
						const node = this.nodesByPath.get(path);
						if (node) result.refreshNodeIds.push(node.id);
						if (!known) {
							this.addLog(
								nowMs,
								"info",
								agentId,
								node?.id ?? raw.nodeId,
								`${agentId} 점유 ${path} [${propertyList(raw.properties ?? ["*"])}]${raw.notice ? ` · ${raw.notice}` : ""}`,
								path,
							);
						}
					} else if (!known) {
						this.addLog(
							nowMs,
							"info",
							agentId,
							raw.nodeId,
							`${agentId} 점유 #${raw.nodeId} [${propertyList(raw.properties ?? ["*"])}]`,
							null,
						);
					}
				} else {
					this.claims.delete(raw.claimId);
					this.plans.delete(matchingPlanKey);
					const verb =
						raw.status === "completed"
							? "완료"
							: raw.status === "aborted"
								? "중단"
								: raw.status;
					const tail = raw.handoffSummary ? ` · ${raw.handoffSummary}` : "";
					const version =
						raw.resultingVersion === null ? "" : ` v${raw.resultingVersion}`;
					const node = path !== null ? this.nodesByPath.get(path) : undefined;
					this.addLog(
						nowMs,
						raw.status === "completed" ? "ok" : "info",
						agentId,
						node?.id ?? raw.nodeId,
						`${agentId} ${verb} ${path ?? `#${raw.nodeId}`}${version}${tail}`,
						path,
					);
					if (path !== null) {
						this.recordActivity(path, agentId, nowMs);
						result.refreshPaths.push(path);
						if (node) result.refreshNodeIds.push(node.id);
					}
				}
				break;
			}
			case "lock": {
				const raw = event as LockEventExtras;
				const path =
					readPathFromObject(raw) ??
					this.nodeIdToPath.get(raw.nodeId) ??
					null;
				this.seen(raw.ownerId, nowMs);
				if (path !== null) {
					this.syncSyntheticNodeId(path, raw.nodeId);
				}
				if (raw.state === "held") {
					const known = this.locks.has(raw.nodeId);
					if (path !== null) {
						const resolved = resolveHubScope({
							space: raw.tableId ?? this.space?.tableId ?? null,
							path,
							defaultDepth: "subtree",
							sources: collectScopeSources(event),
						});
						this.putLock({
							nodeId: raw.nodeId,
							path,
							ownerId: raw.ownerId,
							protocolScope: resolved.protocolScope,
							epoch: readEpochValue(event, raw),
							expiresAtMs: parseMs(raw.expiresAt),
						});
						this.recordActivity(path, raw.ownerId, nowMs);
						result.refreshPaths.push(path);
						const node = this.nodesByPath.get(path);
						if (node) result.refreshNodeIds.push(node.id);
						if (!known) {
							this.addLog(
								nowMs,
								"info",
								raw.ownerId,
								node?.id ?? raw.nodeId,
								`${raw.ownerId} 행 락 ${path}`,
								path,
							);
						}
					} else if (!known) {
						this.addLog(
							nowMs,
							"info",
							raw.ownerId,
							raw.nodeId,
							`${raw.ownerId} 행 락 #${raw.nodeId}`,
							null,
						);
					}
				} else {
					this.locks.delete(raw.nodeId);
					const node = path !== null ? this.nodesByPath.get(path) : undefined;
					this.addLog(
						nowMs,
						"info",
						raw.ownerId,
						node?.id ?? raw.nodeId,
						`${raw.ownerId} 행 락 해제 ${path ?? `#${raw.nodeId}`}`,
						path,
					);
					if (path !== null) result.refreshPaths.push(path);
				}
				break;
			}
			case "change": {
				if (event.actorId) this.seen(event.actorId, nowMs);
				const path = this.nodeIdToPath.get(event.nodeId) ?? null;
				if (path !== null) {
					this.recordActivity(path, event.actorId, nowMs);
					result.refreshPaths.push(path);
				}
				this.addLog(
					nowMs,
					"ok",
					event.actorId,
					event.nodeId,
					`${event.actorId ?? "익명"} 커밋 #${event.nodeId} v${event.version} [${propertyList(event.properties)}]`,
					path,
				);
				break;
			}
			case "write": {
				const raw = event as WriteEventExtras;
				const path =
					typeof raw.path === "string"
						? raw.path
						: (this.nodeIdToPath.get(raw.nodeId) ?? null);
				const source: HubWriteSource =
					raw.source === "hook" ||
					raw.source === "hub" ||
					raw.source === "watcher"
						? raw.source
						: "unknown";
				const outcome = raw.outcome;
				if (raw.actorId) {
					this.seen(raw.actorId, nowMs);
					const activity = this.agents.get(raw.actorId);
					if (activity) activity.writes[outcome] += 1;
				}
				const flash: HubTreeFlash = {
					outcome,
					actorId: raw.actorId,
					holders: [
						...new Set((raw.holders ?? []).map((holder) => holder.holderId)),
					],
					source,
					path: path ?? "",
					properties: raw.properties ?? ["*"],
					epoch: readEpochValue(raw),
					startedMs: nowMs,
				};
				if (path !== null) {
					this.flashes.set(path, flash);
					this.sources.set(path, source);
					const node = this.nodesByPath.get(path);
					if (node) {
						result.refreshNodeIds.push(node.id);
						if (
							typeof raw.nodeId === "string" &&
							raw.nodeId.length > 0 &&
							raw.nodeId !== node.id
						) {
							// A guarded delete/recreate cycle can replace a node's id;
							// keep node-id lookups resolving to the same path.
							this.nodeIdToPath.delete(node.id);
							node.id = raw.nodeId;
							this.nodeIdToPath.set(raw.nodeId, path);
						}
						if (outcome !== "blocked") {
							node.lastWriter = raw.actorId ?? "unknown";
							node.lastWriteAt =
								typeof event.at === "string" && event.at.length > 0
									? event.at
									: new Date(nowMs).toISOString();
						}
					}
					this.recordActivity(path, raw.actorId, nowMs);
					result.refreshPaths.push(path);
				}
				const holders =
					flash.holders.length > 0
						? ` (점유: ${flash.holders.join(", ")})`
						: "";
				const label =
					outcome === "blocked"
						? "쓰기 차단"
						: outcome === "warned"
							? "경고 후 쓰기"
							: "쓰기";
				this.addLog(
					nowMs,
					outcome === "blocked"
						? "block"
						: outcome === "warned"
							? "warn"
							: "ok",
					raw.actorId,
					this.nodesByPath.get(path ?? "")?.id ?? raw.nodeId,
					`${raw.actorId ?? "익명"} ${label} ${path ?? `#${raw.nodeId}`} [${propertyList(raw.properties ?? ["*"])}]${holders}`,
					path,
				);
				break;
			}
			case "path": {
				const raw = event as PathEventExtras;
				const kind: PathNodeKind =
					raw.kind === "dir" || raw.kind === "pending" ? raw.kind : "file";
				if (raw.op === "created") {
					const nodeId =
						typeof raw.nodeId === "string" && raw.nodeId.length > 0
							? raw.nodeId
							: undefined;
					const before = this.nodesByPath.get(raw.path);
					const node = this.ensureNode(raw.path, kind, nodeId);
					if (before && before.kind !== kind) {
						before.kind = kind;
						if (before.kind === "dir") before.parentPath = parentPathOf(before.path);
					}
					node.kind = kind;
					this.invalidateTreeLayout();
					result.refreshPaths.push(raw.path);
					result.refreshNodeIds.push(node.id);
					this.addLog(
						nowMs,
						"info",
						null,
						node.id,
						`${kind === "dir" ? "디렉터리" : kind === "pending" ? "대기 경로" : "파일"} 생성 ${raw.path}`,
						raw.path,
					);
				} else if (raw.op === "deleted") {
					this.ensureTreeIndex();
					const removed = this.removeDeletedPathSubtree(raw.path);
					this.invalidateTreeLayout();
					result.refreshPaths.push(raw.path);
					this.addLog(
						nowMs,
						"info",
						null,
						null,
						`${raw.kind === "dir" ? "디렉터리" : "파일"} 삭제 ${raw.path}${removed.length > 1 ? ` (${removed.length}개 경로)` : ""}`,
						raw.path,
					);
				} else {
					this.ensureTreeIndex();
					const moved = this.movePathSubtree(raw.fromPath ?? "", raw.path, kind);
					this.syncSyntheticNodeId(raw.path, raw.nodeId);
					this.invalidateTreeLayout();
					result.refreshPaths.push(raw.path);
					if (raw.fromPath !== undefined) result.refreshPaths.push(raw.fromPath);
					this.addLog(
						nowMs,
						"info",
						null,
						null,
						moved
							? `이동 ${raw.fromPath ?? ""} → ${raw.path}`
							: `경로 이동 확인 ${raw.fromPath ?? ""} → ${raw.path}`,
						raw.path,
					);
				}
				break;
			}
			case "untracked": {
				const raw = event as WorkspaceUntrackedEvent & { path: string };
				const path = raw.path;
				const existing = this.untracked.get(path);
				const holders = [
					...new Set((raw.holders ?? []).map((holder) => holder.holderId)),
				];
				this.untracked.set(path, {
					path,
					holders,
					atMs: nowMs,
					count: (existing?.count ?? 0) + 1,
				});
				this.untrackedEventCount += 1;
				const node = this.nodesByPath.get(path);
				result.refreshPaths.push(path);
				if (node) result.refreshNodeIds.push(node.id);
				this.addLog(
					nowMs,
					"untracked",
					null,
					node?.id ?? null,
					`${path} 미추적 변경${holders.length > 0 ? ` · 점유: ${holders.join(", ")}` : ""}`,
					path,
				);
				break;
			}
			case "resync": {
				result.resync = true;
				this.addLog(
					nowMs,
					"info",
					null,
					null,
					"전체 상태를 다시 불러옵니다",
					null,
				);
				break;
			}
		}
		this.invalidateData();
		result.changed = true;
		return result;
	}

	/**
	 * Drops lapsed claims, plans, locks, flashes, and occupancy marks or
	 * histories for paths no longer in the tree, and bounds the agent map by
	 * active holders plus the most recently seen agents. True if any changed.
	 */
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
		for (const [path, flash] of this.flashes) {
			if (nowMs - flash.startedMs >= FLASH_MS) {
				this.flashes.delete(path);
				changed = true;
			}
		}
		for (const path of [...this.sources.keys()]) {
			if (!this.nodesByPath.has(path)) {
				this.sources.delete(path);
				changed = true;
			}
		}
		for (const path of [...this.untracked.keys()]) {
			if (!this.nodesByPath.has(path)) {
				this.untracked.delete(path);
				changed = true;
			}
		}
		if (this.agents.size > MAX_AGENTS) {
			const activeAgentIds = new Set<string>();
			for (const claim of this.claims.values()) {
				activeAgentIds.add(claim.agentId);
			}
			for (const plan of this.plans.values()) {
				activeAgentIds.add(plan.agentId);
			}
			for (const lock of this.locks.values()) {
				activeAgentIds.add(lock.ownerId);
			}
			const keep = new Set(activeAgentIds);
			const recent = [...this.agents.values()].sort(
				(left, right) => right.lastSeenMs - left.lastSeenMs,
			);
			for (const activity of recent) {
				if (keep.has(activity.agentId)) continue;
				if (keep.size >= MAX_AGENTS) break;
				keep.add(activity.agentId);
			}
			for (const agentId of [...this.agents.keys()]) {
				if (!keep.has(agentId)) {
					this.agents.delete(agentId);
					changed = true;
				}
			}
		}
		if (changed) this.invalidateData();
		return changed;
	}

	private recordEventToApplyLatency(latencyMs: number): void {
		if (!Number.isFinite(latencyMs)) return;
		const value = Math.max(0, latencyMs);
		if (this.eventToApplyLatencies.length < EVENT_TO_APPLY_RING_CAPACITY) {
			this.eventToApplyLatencies.push(value);
			return;
		}
		this.eventToApplyLatencies[this.eventToApplyWriteIndex] = value;
		this.eventToApplyWriteIndex =
			(this.eventToApplyWriteIndex + 1) % EVENT_TO_APPLY_RING_CAPACITY;
	}

	/**
	 * Recent event-to-apply latency statistics in milliseconds, computed from
	 * the bounded ring buffer of the last {@link EVENT_TO_APPLY_RING_CAPACITY}
	 * accepted events whose `at` timestamp parsed cleanly.
	 */
	eventToApplyStats(): EventToApplyStats {
		const count = this.eventToApplyLatencies.length;
		if (count === 0) {
			return { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
		}
		const sorted = [...this.eventToApplyLatencies].sort((a, b) => a - b);
		const percentile = (p: number): number => {
			const rank = Math.min(
				count,
				Math.max(1, Math.ceil(p * count)),
			);
			return sorted[rank - 1] ?? 0;
		};
		return {
			count,
			p50Ms: percentile(0.5),
			p95Ms: percentile(0.95),
			maxMs: sorted[count - 1] ?? 0,
		};
	}

	activeClaims(): HubTreeClaim[] {
		return [...this.claims.values()];
	}

	activePlans(): HubTreePlan[] {
		return [...this.plans.values()];
	}

	activeLocks(): HubTreeLock[] {
		return [...this.locks.values()];
	}

	activeFlashes(): HubTreeFlash[] {
		return [...this.flashes.values()];
	}

	untrackedMarks(): HubTreeUntracked[] {
		return [...this.untracked.values()];
	}

	/** Agents in order of first appearance, which is also their color order. */
	agentList(): HubTreeAgentActivity[] {
		const claimCounts = new Map<string, number>();
		const planCounts = new Map<string, number>();
		for (const claim of this.claims.values()) {
			claimCounts.set(claim.agentId, (claimCounts.get(claim.agentId) ?? 0) + 1);
		}
		for (const plan of this.plans.values()) {
			planCounts.set(plan.agentId, (planCounts.get(plan.agentId) ?? 0) + 1);
		}
		return [...this.agents.values()].map((activity) => ({
			...activity,
			writes: { ...activity.writes },
			claimCount: claimCounts.get(activity.agentId) ?? 0,
			planCount: planCounts.get(activity.agentId) ?? 0,
		}));
	}

	agentColor(agentId: string): number {
		return this.ensureAgent(agentId).colorIndex;
	}

	heldClaimCount(agentId: string): number {
		let count = 0;
		for (const claim of this.claims.values()) {
			if (claim.agentId === agentId) count += 1;
		}
		return count;
	}

	recentLog(filter: LogFilter = "all"): readonly HubTreeLogEntry[] {
		return filter === "conflict" ? this.conflictLog : this.log;
	}

	/**
	 * Row index at the middle of recent activity (median of visible rows
	 * touched in the last `windowMs`), optionally of one agent; `null` when
	 * idle. Accepts `(windowMs, agentId?, localMs?)` or a single epoch-ms
	 * `localMs` using the default 4-second window.
	 */
	activityCenter(
		windowMsOrLocalMs: number = DEFAULT_ACTIVITY_WINDOW_MS,
		agentId: string | null = null,
		localMs?: number,
	): number | null {
		let windowMs = windowMsOrLocalMs;
		let effectiveAgent = agentId;
		let effectiveLocalMs = localMs ?? Date.now();
		if (
			localMs === undefined &&
			agentId === null &&
			windowMsOrLocalMs > 100_000_000_000
		) {
			effectiveLocalMs = windowMsOrLocalMs;
			windowMs = DEFAULT_ACTIVITY_WINDOW_MS;
			effectiveAgent = null;
		}
		this.visibleRows();
		const sinceMs = this.now(effectiveLocalMs) - windowMs;
		const indices: number[] = [];
		for (const point of this.activity) {
			if (point.atMs < sinceMs) continue;
			if (effectiveAgent !== null && point.agentId !== effectiveAgent) continue;
			const index = this.visiblePathIndex.get(point.path);
			if (index !== undefined) indices.push(index);
		}
		if (indices.length === 0) return null;
		indices.sort((a, b) => a - b);
		return indices[Math.floor((indices.length - 1) / 2)] ?? null;
	}

	private invalidateData(): void {
		this.version += 1;
		this.rollupsDirty = true;
		this.directDirty = true;
	}

	private invalidateLayout(): void {
		this.version += 1;
		this.layoutDirty = true;
		this.visibleCache = null;
	}

	private invalidateTreeLayout(): void {
		this.treeDirty = true;
		this.layoutDirty = true;
		this.visibleCache = null;
	}

	private ensureRoot(): void {
		if (this.nodesByPath.has("")) return;
		const root: PathIndexNode = {
			id: "local:root",
			path: "",
			name: "",
			parentPath: null,
			kind: "dir",
			size: 0,
			mtime: 0,
			contentHash: "",
			lastWriter: null,
			lastWriteAt: null,
			depth: 0,
			childCount: 0,
		};
		this.nodesByPath.set("", root);
		this.nodeIdToPath.set(root.id, "");
	}

	private ensureAncestors(path: string): void {
		if (path === "") {
			this.ensureRoot();
			return;
		}
		let parent = parentPathOf(path);
		while (parent !== null) {
			if (!this.nodesByPath.has(parent)) {
				const implicit: PathIndexNode = {
					id: parent === "" ? "local:root" : `local:${parent}`,
					path: parent,
					name: baseNameOf(parent),
					parentPath: parentPathOf(parent),
					kind: "dir",
					size: 0,
					mtime: 0,
					contentHash: "",
					lastWriter: null,
					lastWriteAt: null,
					depth: depthOf(parent),
					childCount: 0,
				};
				this.nodesByPath.set(parent, implicit);
				this.nodeIdToPath.set(implicit.id, parent);
			}
			if (parent === "") break;
			parent = parentPathOf(parent);
		}
		if (!this.nodesByPath.has("")) this.ensureRoot();
	}

	private ensureNode(
		path: string,
		kind: PathNodeKind,
		nodeId?: string,
	): PathIndexNode {
		const existing = this.nodesByPath.get(path);
		if (existing) {
			if (existing.kind !== kind) existing.kind = kind;
			this.syncSyntheticNodeId(path, nodeId);
			return existing;
		}
		if (path !== "") this.ensureAncestors(path);
		else this.ensureRoot();
		const id =
			nodeId ??
			(path === "" ? "local:root" : `local:${path}`);
		const node: PathIndexNode = {
			id,
			path,
			name: baseNameOf(path),
			parentPath: parentPathOf(path),
			kind,
			size: 0,
			mtime: 0,
			contentHash: "",
			lastWriter: null,
			lastWriteAt: null,
			depth: depthOf(path),
			childCount: 0,
		};
		this.nodesByPath.set(path, node);
		this.nodeIdToPath.set(id, path);
		return node;
	}

	/**
	 * Replaces a synthetic `local:*` id with the real node id once a server
	 * event supplies it, keeping the path lookup maps in sync.
	 */
	private syncSyntheticNodeId(
		path: string,
		rawNodeId: unknown,
	): PathIndexNode | null {
		const node = this.nodesByPath.get(path);
		if (!node) return null;
		if (typeof rawNodeId !== "string" || rawNodeId.length === 0) return node;
		if (rawNodeId === node.id) return node;
		if (!node.id.startsWith("local:")) return node;
		this.nodeIdToPath.delete(node.id);
		node.id = rawNodeId;
		this.nodeIdToPath.set(rawNodeId, path);
		return node;
	}

	private removePathSubtree(rootPath: string): string[] {
		if (!this.nodesByPath.has(rootPath)) return [];
		const paths: string[] = [];
		const stack = [rootPath];
		while (stack.length > 0) {
			const current = stack.pop();
			if (current === undefined) break;
			if (!this.nodesByPath.has(current)) continue;
			paths.push(current);
			const children = this.childrenByPath.get(current) ?? [];
			for (const child of children) stack.push(child);
		}
		return this.removePaths(paths);
	}

	/**
	 * Mirrors the server's failed-delete rules: pending paths and every
	 * ancestor directory needed to keep them reachable survive a `deleted`
	 * path event, while stale non-pending descendants are removed.
	 */
	private removeDeletedPathSubtree(rootPath: string): string[] {
		const root = this.nodesByPath.get(rootPath);
		if (!root || root.kind === "pending") return [];
		const subtreePaths: string[] = [];
		const stack = [rootPath];
		while (stack.length > 0) {
			const current = stack.pop();
			if (current === undefined) break;
			if (!this.nodesByPath.has(current)) continue;
			subtreePaths.push(current);
			const children = this.childrenByPath.get(current) ?? [];
			for (const child of children) stack.push(child);
		}
		const preservedAncestors = new Set<string>();
		for (const path of subtreePaths) {
			if (this.nodesByPath.get(path)?.kind !== "pending") continue;
			let ancestor = parentPathOf(path);
			while (ancestor !== null) {
				preservedAncestors.add(ancestor);
				ancestor = parentPathOf(ancestor);
			}
		}
		const removable = subtreePaths.filter((path) => {
			const kind = this.nodesByPath.get(path)?.kind;
			return kind !== "pending" && !preservedAncestors.has(path);
		});
		return this.removePaths(removable);
	}

	private removePaths(paths: readonly string[]): string[] {
		if (paths.length === 0) return [];
		const removed: string[] = [];
		for (const path of paths) {
			if (!this.nodesByPath.has(path)) continue;
			const node = this.nodesByPath.get(path);
			if (node) this.nodeIdToPath.delete(node.id);
			this.nodesByPath.delete(path);
			this.childrenByPath.delete(path);
			this.rollupCache.delete(path);
			this.rowCache.delete(path);
			this.expanded.delete(path);
			this.flashes.delete(path);
			this.untracked.delete(path);
			this.sources.delete(path);
			removed.push(path);
		}
		const removedSet = new Set(removed);
		for (const [claimId, claim] of [...this.claims]) {
			if (removedSet.has(claim.path)) this.claims.delete(claimId);
		}
		for (const [key, plan] of [...this.plans]) {
			if (removedSet.has(plan.path)) this.plans.delete(key);
		}
		for (const [nodeId, lock] of [...this.locks]) {
			if (removedSet.has(lock.path)) this.locks.delete(nodeId);
		}
		return removed;
	}

	private movePathSubtree(
		fromPath: string,
		toPath: string,
		kind: PathNodeKind,
	): boolean {
		if (fromPath === toPath) return false;
		if (fromPath === "" || toPath === "") return false;
		if (toPath !== fromPath && isPathWithin(fromPath, toPath)) return false;
		if (isPathWithin(toPath, fromPath)) {
			this.removePathSubtree(toPath);
		}
		const source = this.nodesByPath.get(fromPath);
		if (!source) {
			this.ensureNode(toPath, kind);
			return false;
		}
		if (this.nodesByPath.has(toPath)) this.removePathSubtree(toPath);
		this.ensureAncestors(toPath);
		const movedPaths: string[] = [];
		const stack = [fromPath];
		while (stack.length > 0) {
			const current = stack.pop();
			if (current === undefined) break;
			movedPaths.push(current);
			const children = this.childrenByPath.get(current) ?? [];
			for (const child of children) stack.push(child);
		}
		movedPaths.sort((a, b) => a.length - b.length);
		const movedFlashes = new Map<string, HubTreeFlash>();
		const movedUntracked = new Map<string, HubTreeUntracked>();
		const movedSources = new Map<string, HubWriteSource>();
		const movedExpanded = new Set<string>();
		const movedNodes: Array<{ oldPath: string; node: PathIndexNode }> = [];
		for (const oldPath of movedPaths) {
			const flash = this.flashes.get(oldPath);
			if (flash) movedFlashes.set(oldPath, flash);
			const mark = this.untracked.get(oldPath);
			if (mark) movedUntracked.set(oldPath, mark);
			const source = this.sources.get(oldPath);
			if (source) movedSources.set(oldPath, source);
			if (this.expanded.has(oldPath)) movedExpanded.add(oldPath);
			const node = this.nodesByPath.get(oldPath);
			if (node) movedNodes.push({ oldPath, node });
		}
		for (const oldPath of movedPaths) {
			const node = this.nodesByPath.get(oldPath);
			if (node) this.nodeIdToPath.delete(node.id);
			this.nodesByPath.delete(oldPath);
			this.childrenByPath.delete(oldPath);
			this.rollupCache.delete(oldPath);
			this.rowCache.delete(oldPath);
			this.expanded.delete(oldPath);
			this.flashes.delete(oldPath);
			this.untracked.delete(oldPath);
			this.sources.delete(oldPath);
		}
		for (const { oldPath, node } of movedNodes) {
			const newPath =
				oldPath === fromPath
					? toPath
					: `${toPath}${oldPath.slice(fromPath.length)}`;
			node.path = newPath;
			node.name = baseNameOf(newPath);
			node.parentPath = parentPathOf(newPath);
			node.depth = depthOf(newPath);
			this.rowCache.delete(newPath);
			this.nodesByPath.set(newPath, node);
			this.nodeIdToPath.set(node.id, newPath);
			const flash = movedFlashes.get(oldPath);
			if (flash) this.flashes.set(newPath, { ...flash, path: newPath });
			const mark = movedUntracked.get(oldPath);
			if (mark) this.untracked.set(newPath, { ...mark, path: newPath });
			const sourceKind = movedSources.get(oldPath);
			if (sourceKind) this.sources.set(newPath, sourceKind);
			if (movedExpanded.has(oldPath)) this.expanded.add(newPath);
		}
		for (const claim of this.claims.values()) {
			if (isPathWithin(fromPath, claim.path)) {
				claim.path = `${toPath}${claim.path.slice(fromPath.length)}`;
			}
		}
		for (const plan of this.plans.values()) {
			if (isPathWithin(fromPath, plan.path)) {
				plan.path = `${toPath}${plan.path.slice(fromPath.length)}`;
			}
		}
		for (const lock of this.locks.values()) {
			if (isPathWithin(fromPath, lock.path)) {
				lock.path = `${toPath}${lock.path.slice(fromPath.length)}`;
			}
		}
		for (const point of this.activity) {
			if (isPathWithin(fromPath, point.path)) {
				point.path = `${toPath}${point.path.slice(fromPath.length)}`;
			}
		}
		return true;
	}

	private ensureTreeIndex(): void {
		if (!this.treeDirty) return;
		this.childrenByPath.clear();
		for (const node of this.nodesByPath.values()) {
			if (node.path === "") {
				node.parentPath = null;
				node.name = "";
				node.depth = 0;
				continue;
			}
			const parent = parentPathOf(node.path);
			node.parentPath = parent;
			node.name = baseNameOf(node.path);
			node.depth = depthOf(node.path);
			const list = this.childrenByPath.get(parent ?? "");
			if (list) list.push(node.path);
			else this.childrenByPath.set(parent ?? "", [node.path]);
		}
		for (const list of this.childrenByPath.values()) {
			list.sort((a, b) =>
				compareTreeNodes(this.nodesByPath.get(a), this.nodesByPath.get(b)),
			);
		}
		for (const [path, node] of this.nodesByPath) {
			node.childCount = this.childrenByPath.get(path)?.length ?? 0;
		}
		const preorder: string[] = [];
		const stack = [""];
		const visited = new Set<string>();
		while (stack.length > 0) {
			const current = stack.pop();
			if (current === undefined) break;
			if (visited.has(current) || !this.nodesByPath.has(current)) continue;
			visited.add(current);
			preorder.push(current);
			const children = this.childrenByPath.get(current) ?? [];
			for (let index = children.length - 1; index >= 0; index -= 1) {
				const child = children[index];
				if (child !== undefined) stack.push(child);
			}
		}
		this.postOrder = [...preorder].reverse();
		this.treeDirty = false;
	}

	private ensureDirectIndex(): void {
		if (!this.directDirty) return;
		const claimsByPath = new Map<string, HubTreeClaim[]>();
		for (const claim of this.claims.values()) {
			if (!this.nodesByPath.has(claim.path)) continue;
			const list = claimsByPath.get(claim.path);
			if (list) list.push(claim);
			else claimsByPath.set(claim.path, [claim]);
		}
		const plansByPath = new Map<string, HubTreePlan[]>();
		for (const plan of this.plans.values()) {
			if (!this.nodesByPath.has(plan.path)) continue;
			const list = plansByPath.get(plan.path);
			if (list) list.push(plan);
			else plansByPath.set(plan.path, [plan]);
		}
		const locksByPath = new Map<string, HubTreeLock>();
		for (const lock of this.locks.values()) {
			if (!this.nodesByPath.has(lock.path)) continue;
			locksByPath.set(lock.path, lock);
		}
		this.claimsByPath = claimsByPath;
		this.plansByPath = plansByPath;
		this.locksByPath = locksByPath;
		this.directDirty = false;
	}

	private ensureRollups(): void {
		this.ensureTreeIndex();
		if (!this.rollupsDirty) return;
		this.ensureDirectIndex();
		for (const node of this.nodesByPath.values()) {
			const path = node.path;
			const claims = this.claimsByPath.get(path);
			const plans = this.plansByPath.get(path);
			const lock = this.locksByPath.get(path) ?? null;
			const flash = this.flashes.get(path) ?? null;
			const mark = this.untracked.get(path) ?? null;
			const directClaimCount = claims?.length ?? 0;
			const directPlanCount = plans?.length ?? 0;
			const directLockCount = lock ? 1 : 0;
			const directUntrackedCount = mark?.count ?? 0;
			let contested = false;
			if (claims || plans) {
				const agentIds = new Set<string>();
				if (claims) for (const claim of claims) agentIds.add(claim.agentId);
				if (plans) for (const plan of plans) agentIds.add(plan.agentId);
				contested = agentIds.size > 1;
			}
			const flashConflict =
				flash && (flash.outcome === "warned" || flash.outcome === "blocked")
					? 1
					: 0;
			const directConflictCount =
				flashConflict + directUntrackedCount + (contested ? 1 : 0);
			let rollup = this.rollupCache.get(path);
			if (!rollup) {
				rollup = createRollup(path);
				this.rollupCache.set(path, rollup);
			}
			rollup.path = path;
			rollup.directClaimCount = directClaimCount;
			rollup.subtreeClaimCount = directClaimCount;
			rollup.directPlanCount = directPlanCount;
			rollup.subtreePlanCount = directPlanCount;
			rollup.directConflictCount = directConflictCount;
			rollup.subtreeConflictCount = directConflictCount;
			rollup.directUntrackedCount = directUntrackedCount;
			rollup.subtreeUntrackedCount = directUntrackedCount;
			rollup.directLockCount = directLockCount;
			rollup.subtreeLockCount = directLockCount;
			rollup.contested = contested;
			rollup.hasSubtreeActivity =
				directClaimCount > 0 ||
				directPlanCount > 0 ||
				directLockCount > 0 ||
				directUntrackedCount > 0 ||
				flash !== null;
		}
		for (const path of this.postOrder) {
			if (path === "") continue;
			const rollup = this.rollupCache.get(path);
			if (!rollup) continue;
			const parent = parentPathOf(path);
			if (parent === null) continue;
			const parentRollup = this.rollupCache.get(parent);
			if (!parentRollup) continue;
			parentRollup.subtreeClaimCount += rollup.subtreeClaimCount;
			parentRollup.subtreePlanCount += rollup.subtreePlanCount;
			parentRollup.subtreeConflictCount += rollup.subtreeConflictCount;
			parentRollup.subtreeUntrackedCount += rollup.subtreeUntrackedCount;
			parentRollup.subtreeLockCount += rollup.subtreeLockCount;
			parentRollup.hasSubtreeActivity =
				parentRollup.hasSubtreeActivity || rollup.hasSubtreeActivity;
		}
		this.rollupsDirty = false;
	}

	private flattenExpanded(
		rows: FlatTreeRow[],
		indexMap: Map<string, number>,
	): void {
		const root = this.nodesByPath.get("");
		if (root) this.visitExpanded(root, rows, indexMap);
	}

	private visitExpanded(
		node: PathIndexNode,
		rows: FlatTreeRow[],
		indexMap: Map<string, number>,
	): void {
		const index = rows.length;
		rows.push(this.buildRow(node, index, false, false));
		indexMap.set(node.path, index);
		if (node.kind !== "dir" || !this.expanded.has(node.path)) return;
		const children = this.childrenByPath.get(node.path) ?? [];
		for (const childPath of children) {
			const child = this.nodesByPath.get(childPath);
			if (!child) continue;
			this.visitExpanded(child, rows, indexMap);
		}
	}

	private flattenSearch(
		rows: FlatTreeRow[],
		indexMap: Map<string, number>,
	): void {
		const query = this.searchQuery.toLowerCase();
		const matched = new Set<string>();
		for (const path of this.nodesByPath.keys()) {
			if (path.toLowerCase().includes(query)) matched.add(path);
		}
		if (matched.size === 0) return;
		const included = new Set<string>();
		for (const path of matched) {
			let current: string | null = path;
			while (current !== null && !included.has(current)) {
				included.add(current);
				current = parentPathOf(current);
			}
		}
		const root = this.nodesByPath.get("");
		const visitSearch = (node: PathIndexNode): void => {
			if (!included.has(node.path)) return;
			const index = rows.length;
			const isMatch = matched.has(node.path);
			rows.push(this.buildRow(node, index, isMatch, !isMatch));
			indexMap.set(node.path, index);
			if (node.kind !== "dir") return;
			const children = this.childrenByPath.get(node.path) ?? [];
			for (const childPath of children) {
				const child = this.nodesByPath.get(childPath);
				if (!child) continue;
				visitSearch(child);
			}
		};
		if (root) visitSearch(root);
	}

	private buildRow(
		node: PathIndexNode,
		index: number,
		isSearchMatch: boolean,
		isAncestorContext: boolean,
	): FlatTreeRow {
		const path = node.path;
		const isDirectory = node.kind === "dir";
		const expanded = isDirectory
			? this.searchActive
				? true
				: this.expanded.has(path)
			: false;
		let row = this.rowCache.get(path);
		if (!row) {
			row = this.createRow(node, path);
			this.rowCache.set(path, row);
		}
		row.index = index;
		row.isDirectory = isDirectory;
		row.isLeaf = !isDirectory;
		row.expanded = expanded;
		row.isAncestorContext = isAncestorContext;
		row.isSearchMatch = isSearchMatch;
		return row;
	}

	private createRow(node: PathIndexNode, path: string): FlatTreeRow {
		const state = this;
		return {
			index: -1,
			isDirectory: node.kind === "dir",
			isLeaf: node.kind !== "dir",
			expanded: false,
			isAncestorContext: false,
			isSearchMatch: false,
			get id(): string {
				return node.id;
			},
			get path(): string {
				return node.path;
			},
			get name(): string {
				return node.name;
			},
			get parentPath(): string | null {
				return node.parentPath;
			},
			get kind(): PathNodeKind {
				return node.kind;
			},
			get size(): number {
				return node.size;
			},
			get mtime(): number {
				return node.mtime;
			},
			get contentHash(): string {
				return node.contentHash;
			},
			get lastWriter(): string | null {
				return node.lastWriter;
			},
			get lastWriteAt(): string | null {
				return node.lastWriteAt;
			},
			get depth(): number {
				return node.depth;
			},
			get childCount(): number {
				return node.childCount;
			},
			get claims(): readonly HubTreeClaim[] {
				return state.directClaims(path);
			},
			get claim(): HubTreeClaim | null {
				return state.directClaims(path)[0] ?? null;
			},
			get plans(): readonly HubTreePlan[] {
				return state.directPlans(path);
			},
			get lock(): HubTreeLock | null {
				return state.directLock(path);
			},
			get flash(): HubTreeFlash | null {
				return state.flashes.get(path) ?? null;
			},
			get untracked(): HubTreeUntracked | null {
				return state.untracked.get(path) ?? null;
			},
			get source(): HubWriteSource | null {
				return (
					state.sources.get(path) ??
					(node.lastWriter === "unknown" ? "unknown" : null)
				);
			},
			get directClaimCount(): number {
				return state.rollupNumber(path, "directClaimCount");
			},
			get subtreeClaimCount(): number {
				return state.rollupNumber(path, "subtreeClaimCount");
			},
			get directPlanCount(): number {
				return state.rollupNumber(path, "directPlanCount");
			},
			get subtreePlanCount(): number {
				return state.rollupNumber(path, "subtreePlanCount");
			},
			get directConflictCount(): number {
				return state.rollupNumber(path, "directConflictCount");
			},
			get subtreeConflictCount(): number {
				return state.rollupNumber(path, "subtreeConflictCount");
			},
			get directUntrackedCount(): number {
				return state.rollupNumber(path, "directUntrackedCount");
			},
			get subtreeUntrackedCount(): number {
				return state.rollupNumber(path, "subtreeUntrackedCount");
			},
			get directLockCount(): number {
				return state.rollupNumber(path, "directLockCount");
			},
			get subtreeLockCount(): number {
				return state.rollupNumber(path, "subtreeLockCount");
			},
			get hasSubtreeActivity(): boolean {
				return state.rollupBoolean(path, "hasSubtreeActivity");
			},
			get contested(): boolean {
				return state.rollupBoolean(path, "contested");
			},
		};
	}

	private directClaims(path: string): readonly HubTreeClaim[] {
		this.ensureDirectIndex();
		return this.claimsByPath.get(path) ?? EMPTY_CLAIMS;
	}

	private directPlans(path: string): readonly HubTreePlan[] {
		this.ensureDirectIndex();
		return this.plansByPath.get(path) ?? EMPTY_PLANS;
	}

	private directLock(path: string): HubTreeLock | null {
		this.ensureDirectIndex();
		return this.locksByPath.get(path) ?? null;
	}

	private rollupNumber(
		path: string,
		field: RollupNumberField,
	): number {
		this.ensureRollups();
		return this.rollupCache.get(path)?.[field] ?? 0;
	}

	private rollupBoolean(
		path: string,
		field: "hasSubtreeActivity" | "contested",
	): boolean {
		this.ensureRollups();
		return this.rollupCache.get(path)?.[field] ?? false;
	}

	private putClaim(claim: HubTreeClaim): void {
		this.claims.set(claim.claimId, claim);
		this.ensureAgent(claim.agentId);
	}

	private putPlan(plan: HubTreePlan): void {
		this.plans.set(plan.key, plan);
		this.ensureAgent(plan.agentId);
	}

	private putLock(lock: HubTreeLock): void {
		this.locks.set(lock.nodeId, lock);
		this.ensureAgent(lock.ownerId);
	}

	private ensureAgent(agentId: string): AgentActivity {
		let activity = this.agents.get(agentId);
		if (!activity) {
			activity = {
				agentId,
				colorIndex: this.nextAgentColorIndex % AGENT_COLOR_COUNT,
				lastSeenMs: 0,
				writes: { ok: 0, warned: 0, blocked: 0 },
			};
			this.agents.set(agentId, activity);
			this.nextAgentColorIndex += 1;
		}
		return activity;
	}

	private seen(agentId: string, nowMs: number): void {
		this.ensureAgent(agentId).lastSeenMs = nowMs;
	}

	private recordActivity(
		path: string,
		agentId: string | null,
		nowMs: number,
	): void {
		this.activity.unshift({ atMs: nowMs, path, agentId });
		if (this.activity.length > ACTIVITY_LIMIT) {
			this.activity.length = ACTIVITY_LIMIT;
		}
	}

	private addLog(
		atMs: number,
		tone: HubLogTone,
		agentId: string | null,
		nodeId: string | null,
		text: string,
		path: string | null,
	): void {
		const entry: HubTreeLogEntry = {
			id: this.nextLogId++,
			atMs,
			tone,
			agentId,
			nodeId,
			path,
			text,
		};
		this.log.unshift(entry);
		if (this.log.length > LOG_LIMIT) this.log.length = LOG_LIMIT;
		if (isHubConflictTone(tone)) {
			this.conflictCount += 1;
			this.conflictLog.unshift(entry);
			if (this.conflictLog.length > LOG_LIMIT) {
				this.conflictLog.length = LOG_LIMIT;
			}
		}
	}

	private syncLogHold(): void {
		const held = this.logPaused || this.logHovered;
		if (held !== this.logHeld) {
			this.logHoldMarkId = this.nextLogId - 1;
			this.logHeld = held;
		}
	}

	private resolveClaimRecordPath(claim: WorkspaceClaimRecord): string | null {
		const fromObject = readPathFromObject(claim);
		if (fromObject !== null) return fromObject;
		return this.nodeIdToPath.get(claim.nodeId) ?? null;
	}

	private resolveClaimEventPath(
		claim: ClaimEventExtras,
		event?: unknown,
	): string | null {
		const fromObject = readPathFromObject(claim);
		if (fromObject !== null) return fromObject;
		const fromEvent = readPathFromObject(event);
		if (fromEvent !== null) return fromEvent;
		if (typeof claim.path === "string") return claim.path;
		return this.nodeIdToPath.get(claim.nodeId) ?? null;
	}

	private resolvePlanRecordPath(plan: CrdtRegisterRecord): string | null {
		const fromObject = readPathFromObject(plan);
		if (fromObject !== null) return fromObject;
		return this.nodeIdToPath.get(plan.nodeId) ?? null;
	}

	private resolvePlanEventPath(plan: PlanEventExtras): string | null {
		const fromObject = readPathFromObject(plan);
		if (fromObject !== null) return fromObject;
		if (typeof plan.path === "string") return plan.path;
		return this.nodeIdToPath.get(plan.nodeId) ?? null;
	}

	private resolveLockRecordPath(lock: RowLockRecord): string | null {
		return this.nodeIdToPath.get(lock.nodeId) ?? null;
	}

	private toTreeClaim(
		claim: WorkspaceClaimRecord,
		path: string,
	): HubTreeClaim {
		const nodeKind = this.nodesByPath.get(path)?.kind;
		const resolved = resolveHubScope({
			space: this.space?.tableId ?? claim.tableId ?? null,
			path,
			kind: nodeKind,
			sources: collectScopeSources(claim),
		});
		return {
			claimId: claim.claimId,
			nodeId: claim.nodeId,
			path,
			agentId: claim.agentId,
			planId: claim.planId,
			properties: claim.properties,
			status: claim.status,
			notice: claim.notice,
			scope: resolved.scope,
			protocolScope: resolved.protocolScope,
			epoch: readEpochValue(claim),
			expiresAtMs: parseMs(claim.expiresAt),
		};
	}

	private toTreePlan(
		plan: CrdtRegisterRecord,
		path: string,
	): HubTreePlan {
		const nodeKind = this.nodesByPath.get(path)?.kind;
		const resolved = resolveHubScope({
			space: this.space?.tableId ?? plan.tableId ?? null,
			path,
			kind: nodeKind,
			sources: collectScopeSources(plan),
		});
		return {
			key: planKey(plan.nodeId, plan.agentId, plan.planId),
			nodeId: plan.nodeId,
			path,
			agentId: plan.agentId,
			planId: plan.planId,
			properties: plan.targetProperties,
			notice: plan.notice,
			scope: resolved.scope,
			protocolScope: resolved.protocolScope,
			expiresAtMs: parseMs(plan.expiresAt),
		};
	}

	private toTreeLock(lock: RowLockRecord, path: string): HubTreeLock {
		const resolved = resolveHubScope({
			space: this.space?.tableId ?? lock.tableId ?? null,
			path,
			defaultDepth: "subtree",
			sources: collectScopeSources(lock),
		});
		return {
			nodeId: lock.nodeId,
			path,
			ownerId: lock.ownerId,
			protocolScope: resolved.protocolScope,
			epoch: readEpochValue(lock),
			expiresAtMs: parseMs(lock.expiresAt),
		};
	}
}
