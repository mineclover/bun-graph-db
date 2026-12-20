/**
 * Portable path occupancy layer for the agent hub (M2). It adds path-scope
 * semantics (subtree/node, pending paths, row locks) on top of the existing
 * workspace claims, row locks, and occupancy policy without creating a
 * parallel claim table. No Node built-ins are used.
 */

import {
	type AgentWorkspaceCrdtService,
	type CrdtRegisterRecord,
	isRegisterActive,
	type WorkspaceClaimRecord,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import {
	buildOccupancyReport,
	findPropertyOverlap,
	isOccupancyMode,
	normalizePropertyScope,
	type OccupancyMode,
	type OccupancyReport,
	type OccupancyViolation,
	type OccupancyViolationKind,
	resolveOccupancyMode,
	WILDCARD_PROPERTY,
} from "@/application/services/OccupancyPolicy.js";
import type {
	RowConcurrencyService,
	RowLockRecord,
} from "@/application/services/RowConcurrencyService.js";
import type { WorkspaceEventSink } from "@/application/services/WorkspaceEvents.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	escapeSqlLike,
	HubValidationError,
	isAbsolutePathString,
	isDescendantOrSelf,
	normalizeRelativePath,
	PathOutsideSpaceError,
} from "./PathNormalization.js";
import {
	type HubSpaceRecord,
	type PathIndexNode,
	type PathIndexService,
	SpaceNotFoundError,
} from "./PathIndexService.js";

const DEFAULT_PLAN_TTL_MS = 15 * 60_000;
const DEFAULT_CLAIM_TTL_MS = 10 * 60_000;
const DEFAULT_HANDOFF_LIMIT = 50;
const MAX_HANDOFF_LIMIT = 500;

export type PathOccupancyScope = "node" | "subtree";

export type HubCheckOp = "write" | "delete" | "move";

export type HubCheckDecision = "allow" | "warn" | "deny";

export interface PathOccupancyViolation extends OccupancyViolation {
	/** Path of the occupancy that overlaps the requested path. */
	path: string;
	/** Requested path that produced this violation. */
	requestedPath: string;
	/** Scope of the overlapping occupancy. */
	scope: PathOccupancyScope;
}

export type PathOccupancyReport = OccupancyReport & {
	violations: PathOccupancyViolation[];
};

export interface PathClaimConflict {
	/** Path of the occupancy that blocks the claim. */
	path: string;
	/** Requested path that conflicted. */
	requestedPath: string;
	holderId: string;
	holderClaimId: string | null;
	holderPlanId: string | null;
	kind: OccupancyViolationKind;
	scope: PathOccupancyScope;
	overlappingProperties: string[];
	notice: string | null;
	expiresAt: string;
	tableId: string;
	nodeId: string;
}

export class PathClaimConflictError extends Error {
	readonly code = "WORKSPACE_CLAIM_CONFLICT" as const;
	readonly statusCode = 409;
	readonly conflicts: PathClaimConflict[];

	constructor(conflicts: PathClaimConflict[], message?: string) {
		const first = conflicts[0];
		super(
			message ??
				(first
					? `Path '${first.requestedPath}' conflicts with occupancy held by '${first.holderId}' at '${first.path}'`
					: "Path claim conflicts with existing occupancy"),
		);
		this.name = "PathClaimConflictError";
		this.conflicts = conflicts;
	}
}

export interface HubPlanInput {
	space: HubSpaceRecord | string;
	paths: readonly string[];
	agentId: string;
	planId?: string;
	notice?: string;
	ttlMs?: number;
	properties?: readonly string[];
	scope?: PathOccupancyScope;
	nowIso?: string;
}

export interface HubClaimInput {
	space: HubSpaceRecord | string;
	paths: readonly string[];
	agentId: string;
	scope?: PathOccupancyScope;
	properties?: readonly string[];
	ttlMs?: number;
	notice?: string;
	planId?: string;
	nowIso?: string;
}

export interface HubHeartbeatInput {
	agentId: string;
	claimIds: readonly string[];
	ttlMs?: number;
	nowIso?: string;
}

export interface HubCompleteInput {
	agentId: string;
	claimIds: readonly string[];
	handoffSummary: string;
	changedPaths?: readonly string[];
	nowIso?: string;
}

export interface HubAbortInput {
	agentId: string;
	claimIds?: readonly string[];
	all?: boolean;
	space?: HubSpaceRecord | string;
	reason?: string;
	nowIso?: string;
}

export interface HubCheckInput {
	space?: HubSpaceRecord | string;
	absPath?: string;
	path?: string;
	agentId: string;
	op: HubCheckOp;
	mode?: OccupancyMode;
	properties?: readonly string[];
	nowIso?: string;
}

export interface HubContextInput {
	space: HubSpaceRecord | string;
	path?: string;
	handoffLimit?: number;
	nowIso?: string;
}

export interface HubPlanResult {
	space: HubSpaceRecord;
	plans: CrdtRegisterRecord[];
	overlappingClaims: PathOccupancyViolation[];
}

export interface HubClaimResult {
	space: HubSpaceRecord;
	claims: WorkspaceClaimRecord[];
	overlappingPlans: CrdtRegisterRecord[];
}

export interface HubHeartbeatResult {
	claims: WorkspaceClaimRecord[];
}

export interface HubCompleteResult {
	claims: WorkspaceClaimRecord[];
}

export interface HubAbortResult {
	claims: WorkspaceClaimRecord[];
}

export interface HubCheckResult {
	space: HubSpaceRecord;
	path: string;
	op: HubCheckOp;
	decision: HubCheckDecision;
	report: PathOccupancyReport;
}

export interface HubContextResult {
	space: HubSpaceRecord;
	path: string;
	generatedAt: string;
	activeClaims: WorkspaceClaimRecord[];
	plannedIntents: CrdtRegisterRecord[];
	activeLocks: RowLockRecord[];
	recentHandoffs: WorkspaceClaimRecord[];
}

export interface PathOccupancyServiceOptions {
	/** Event sink used to make multi-step mutations atomic. Defaults to the concurrency sink. */
	events?: WorkspaceEventSink;
	/** Optional observability callbacks for `check` decisions. */
	telemetry?: PathOccupancyTelemetry;
}

export interface PathOccupancyTelemetry {
	onCheckDecision?: (decision: HubCheckDecision) => void;
}

interface OccupancyEntry {
	kind: OccupancyViolationKind;
	tableId: string;
	nodeId: string;
	holderId: string;
	holderClaimId: string | null;
	holderPlanId: string | null;
	path: string;
	scope: PathOccupancyScope;
	properties: string[];
	notice: string | null;
	expiresAt: string;
}

interface OverlapSubject {
	holderId: string;
	path: string;
	scope: PathOccupancyScope;
	properties: string[];
}

interface LookupCaches {
	pathByNodeId: Map<string, string | null>;
	nodeByPath: Map<string, PathIndexNode | null>;
}

interface NodePathRow {
	content: string;
}

function createCaches(): LookupCaches {
	return {
		pathByNodeId: new Map<string, string | null>(),
		nodeByPath: new Map<string, PathIndexNode | null>(),
	};
}

function generatePlanId(): string {
	const webCrypto = (
		globalThis as { crypto?: { randomUUID?: () => string } }
	).crypto;
	if (webCrypto?.randomUUID) {
		return `hub-plan-${webCrypto.randomUUID()}`;
	}
	const rand = () =>
		Math.floor(Math.random() * 0x100000000)
			.toString(16)
			.padStart(8, "0");
	return `hub-plan-${rand()}${rand()}-${rand()}${rand()}`;
}

function requireNonEmptyString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new HubValidationError(`${field} must be a non-empty string`);
	}
	return value.trim();
}

function readOptionalString(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") {
		throw new HubValidationError(`${field} must be a string`);
	}
	return value;
}

function normalizePathList(value: unknown, field = "paths"): string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new HubValidationError(
			`${field} must be a non-empty array of paths`,
		);
	}
	const seen = new Set<string>();
	const result: string[] = [];
	for (const raw of value) {
		if (typeof raw !== "string") {
			throw new HubValidationError(`${field} must contain strings`);
		}
		const normalized = normalizeRelativePath(raw);
		if (!seen.has(normalized)) {
			seen.add(normalized);
			result.push(normalized);
		}
	}
	return result;
}

function normalizeIdList(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new HubValidationError(
			`${field} must be a non-empty array of strings`,
		);
	}
	const seen = new Set<string>();
	const result: string[] = [];
	for (const raw of value) {
		const id = requireNonEmptyString(raw, field);
		if (!seen.has(id)) {
			seen.add(id);
			result.push(id);
		}
	}
	return result;
}

function normalizeProperties(value: unknown): string[] {
	if (value === undefined) {
		return normalizePropertyScope(undefined);
	}
	if (
		!Array.isArray(value) ||
		value.some((item) => typeof item !== "string")
	) {
		throw new HubValidationError("properties must be an array of strings");
	}
	return normalizePropertyScope(value as string[]);
}

function resolvePathTtlMs(value: unknown, fallback: number): number {
	if (value === undefined) return fallback;
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		!Number.isInteger(value) ||
		value <= 0
	) {
		throw new HubValidationError("ttlMs must be a positive integer");
	}
	return value;
}

function parseOptionalScope(value: unknown): PathOccupancyScope | undefined {
	if (value === undefined || value === null) return undefined;
	if (value === "node" || value === "subtree") return value;
	throw new HubValidationError("scope must be one of: node, subtree");
}

function resolveOccupancyScope(
	node: PathIndexNode | null,
	requested: PathOccupancyScope | undefined,
): PathOccupancyScope {
	if (node && node.kind === "file") return "node";
	if (requested !== undefined) return requested;
	if (node && node.kind === "dir") return "subtree";
	return "node";
}

function resolveNow(nowIso?: string): { nowIso: string; nowMs: number } {
	if (nowIso === undefined) {
		const now = new Date();
		return { nowIso: now.toISOString(), nowMs: now.getTime() };
	}
	if (typeof nowIso !== "string") {
		throw new HubValidationError("nowIso must be a timestamp string");
	}
	const nowMs = Date.parse(nowIso);
	if (Number.isNaN(nowMs)) {
		throw new HubValidationError(`Invalid nowIso timestamp: ${nowIso}`);
	}
	return { nowIso: new Date(nowMs).toISOString(), nowMs };
}

function overlapWithSubject(
	target: OverlapSubject,
	other: OverlapSubject,
): { overlaps: boolean; overlappingProperties: string[] } {
	if (target.holderId === other.holderId) {
		return { overlaps: false, overlappingProperties: [] };
	}
	const propertyOverlap = findPropertyOverlap(
		target.properties,
		other.properties,
	);
	if (target.path === other.path) {
		if (propertyOverlap.length > 0) {
			return { overlaps: true, overlappingProperties: propertyOverlap };
		}
		return { overlaps: false, overlappingProperties: [] };
	}
	const targetCovers = (target.scope === "subtree" && isDescendantOrSelf(target.path, other.path));
	const otherCovers = (other.scope === "subtree" && isDescendantOrSelf(other.path, target.path));
	if (targetCovers || otherCovers) {
		return {
			overlaps: true,
			overlappingProperties:
				propertyOverlap.length > 0
					? propertyOverlap
					: [...target.properties],
		};
	}
	return { overlaps: false, overlappingProperties: [] };
}

function matchesContextPath(
	entryPath: string,
	entryScope: PathOccupancyScope,
	targetPath: string,
	targetIsContainer: boolean,
): boolean {
	if (entryPath === targetPath) return true;
	if (
		targetIsContainer &&
		entryPath !== targetPath &&
		isDescendantOrSelf(targetPath, entryPath)
	) {
		return true;
	}
	return (
		entryScope === "subtree" &&
		entryPath !== targetPath &&
		isDescendantOrSelf(entryPath, targetPath)
	);
}

function compareStrings(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export class PathOccupancyService {
	private readonly db: ISqliteDatabase;
	private readonly workspace: AgentWorkspaceCrdtService;
	private readonly concurrency: RowConcurrencyService;
	private readonly pathIndex: PathIndexService;
	private readonly events: WorkspaceEventSink;
	private telemetry: PathOccupancyTelemetry | undefined;

	constructor(
		db: ISqliteDatabase,
		workspace: AgentWorkspaceCrdtService,
		concurrency: RowConcurrencyService,
		pathIndex: PathIndexService,
		options: PathOccupancyServiceOptions | WorkspaceEventSink = {},
	) {
		this.db = db;
		this.workspace = workspace;
		this.concurrency = concurrency;
		this.pathIndex = pathIndex;
		const providedEvents =
			typeof (options as WorkspaceEventSink).atomically === "function"
				? (options as WorkspaceEventSink)
				: (options as PathOccupancyServiceOptions).events;
		this.events = providedEvents ?? concurrency.getEventSink();
		this.telemetry =
			typeof (options as WorkspaceEventSink).atomically === "function"
				? undefined
				: (options as PathOccupancyServiceOptions).telemetry;
		// Establish the shared schema up front so `check` and `context` calls
		// remain strictly read-only even on a fresh database.
		this.pathIndex.ensureSchema();
		this.concurrency.ensureSchema();
		this.workspace.ensureSchema();
	}

	/** Installs or replaces optional telemetry callbacks (for example metrics). */
	setTelemetry(telemetry: PathOccupancyTelemetry | undefined): void {
		this.telemetry = telemetry;
	}

	/** Event sink shared with the workspace layer (read-only accessor). */
	getEventSink(): WorkspaceEventSink {
		return this.events;
	}

	private resolveSpace(space: HubSpaceRecord | string | undefined): HubSpaceRecord {
		if (space === undefined || space === null) {
			throw new HubValidationError("space is required");
		}
		if (typeof space === "string") {
			const key = space.trim();
			if (key.length === 0) {
				throw new HubValidationError("space must be a non-empty string");
			}
			return this.pathIndex.requireSpace(key);
		}
		if (
			typeof space === "object" &&
			typeof space.tableId === "string" &&
			typeof space.identifier === "string"
		) {
			return this.pathIndex.requireSpace(space.tableId);
		}
		throw new HubValidationError("space must be a space key or record");
	}

	private spaceTableKeys(space: HubSpaceRecord): string[] {
		const keys = [space.tableId, space.identifier].filter(
			(key): key is string => typeof key === "string" && key.length > 0,
		);
		return [...new Set(keys)];
	}

	private listSpaceClaims(
		space: HubSpaceRecord,
		options: {
			includeReleased?: boolean;
			nowIso: string;
			limit?: number;
		},
	): WorkspaceClaimRecord[] {
		const seen = new Set<string>();
		const claims: WorkspaceClaimRecord[] = [];
		for (const key of this.spaceTableKeys(space)) {
			for (const claim of this.workspace.listClaims({
				tableId: key,
				includeReleased: options.includeReleased,
				nowIso: options.nowIso,
				limit: options.limit,
			})) {
				if (seen.has(claim.claimId)) continue;
				seen.add(claim.claimId);
				claims.push(claim);
			}
		}
		return claims;
	}

	private listSpaceLocks(space: HubSpaceRecord, nowIso: string): RowLockRecord[] {
		const seen = new Set<string>();
		const locks: RowLockRecord[] = [];
		for (const key of this.spaceTableKeys(space)) {
			for (const lock of this.concurrency.listActiveLocks({
				tableId: key,
				nowIso,
			})) {
				if (seen.has(lock.nodeId)) continue;
				seen.add(lock.nodeId);
				locks.push(lock);
			}
		}
		return locks;
	}

	private resolveNodePath(
		space: HubSpaceRecord,
		nodeId: string,
		caches: LookupCaches,
	): string | null {
		if (caches.pathByNodeId.has(nodeId)) {
			return caches.pathByNodeId.get(nodeId) ?? null;
		}
		const row = this.db
			.query<NodePathRow, [string, string]>(
				`SELECT content FROM nodes WHERE table_id = ? AND id = ? LIMIT 1`,
			)
			.get(space.tableId, nodeId);
		const path = row ? row.content : null;
		caches.pathByNodeId.set(nodeId, path);
		return path;
	}

	private getNode(
		space: HubSpaceRecord,
		path: string,
		caches: LookupCaches,
	): PathIndexNode | null {
		if (caches.nodeByPath.has(path)) {
			return caches.nodeByPath.get(path) ?? null;
		}
		const node = this.pathIndex.getNodeByPath(space.tableId, path);
		caches.nodeByPath.set(path, node);
		return node;
	}

	private describeClaim(
		space: HubSpaceRecord,
		claim: WorkspaceClaimRecord,
		caches: LookupCaches,
	): OccupancyEntry | null {
		let path: string | null = null;
		const metaPath = claim.metadata?.path;
		if (typeof metaPath === "string") {
			try {
				path = normalizeRelativePath(metaPath);
			} catch {
				path = null;
			}
		}
		if (path === null) {
			path = this.resolveNodePath(space, claim.nodeId, caches);
		}
		if (path === null) return null;

		const metaScope = claim.metadata?.scope;
		let scope: PathOccupancyScope;
		if (metaScope === "node" || metaScope === "subtree") {
			scope = metaScope;
		} else {
			scope = resolveOccupancyScope(
				this.getNode(space, path, caches),
				undefined,
			);
		}
		if (scope === "subtree") {
			const node = this.getNode(space, path, caches);
			if (node?.kind === "file") scope = "node";
		}

		return {
			kind: "workspace-claim",
			tableId: claim.tableId,
			nodeId: claim.nodeId,
			holderId: claim.agentId,
			holderClaimId: claim.claimId,
			holderPlanId: claim.planId,
			path,
			scope,
			properties: normalizePropertyScope(claim.properties),
			notice: claim.notice,
			expiresAt: claim.expiresAt,
		};
	}

	private describeLock(
		space: HubSpaceRecord,
		lock: RowLockRecord,
		caches: LookupCaches,
	): OccupancyEntry | null {
		const path = this.resolveNodePath(space, lock.nodeId, caches);
		if (path === null) return null;
		return {
			kind: "row-lock",
			tableId: lock.tableId,
			nodeId: lock.nodeId,
			holderId: lock.ownerId,
			holderClaimId: null,
			holderPlanId: null,
			path,
			scope: "subtree",
			properties: [WILDCARD_PROPERTY],
			notice: lock.note,
			expiresAt: lock.expiresAt,
		};
	}

	private collectOccupancyEntries(
		space: HubSpaceRecord,
		nowIso: string,
		caches: LookupCaches,
	): OccupancyEntry[] {
		const claimEntries: OccupancyEntry[] = [];
		for (const claim of this.listSpaceClaims(space, {
			nowIso,
			includeReleased: false,
		})) {
			const entry = this.describeClaim(space, claim, caches);
			if (entry) claimEntries.push(entry);
		}
		const lockEntries: OccupancyEntry[] = [];
		for (const lock of this.listSpaceLocks(space, nowIso)) {
			const entry = this.describeLock(space, lock, caches);
			if (entry) lockEntries.push(entry);
		}
		const entries = [...claimEntries];
		for (const lockEntry of lockEntries) {
			// A whole-node workspace claim delegates to a row lock; absorb that
			// internal lock into the claim entry (upgraded to subtree + `*`) so
			// one holder is reported once and the row-lock rule still applies.
			const owningClaim = claimEntries.find(
				(entry) =>
					entry.holderId === lockEntry.holderId &&
					entry.nodeId === lockEntry.nodeId &&
					entry.properties.includes(WILDCARD_PROPERTY),
			);
			if (owningClaim) {
				owningClaim.scope = "subtree";
				owningClaim.properties = [WILDCARD_PROPERTY];
				continue;
			}
			entries.push(lockEntry);
		}
		return entries;
	}

	private findOverlaps(
		targets: readonly OverlapSubject[],
		entries: readonly OccupancyEntry[],
	): PathOccupancyViolation[] {
		const violations: PathOccupancyViolation[] = [];
		for (const target of targets) {
			for (const entry of entries) {
				const { overlaps, overlappingProperties } = overlapWithSubject(
					target,
					entry,
				);
				if (!overlaps) continue;
				violations.push({
					kind: entry.kind,
					tableId: entry.tableId,
					nodeId: entry.nodeId,
					holderId: entry.holderId,
					holderClaimId: entry.holderClaimId,
					holderPlanId: entry.holderPlanId,
					overlappingProperties,
					notice: entry.notice,
					expiresAt: entry.expiresAt,
					path: entry.path,
					requestedPath: target.path,
					scope: entry.scope,
				});
			}
		}
		violations.sort(
			(a, b) =>
				compareStrings(a.requestedPath, b.requestedPath) ||
				compareStrings(a.path, b.path) ||
				compareStrings(a.holderId, b.holderId) ||
				compareStrings(a.kind, b.kind) ||
				compareStrings(a.holderClaimId ?? "", b.holderClaimId ?? ""),
		);
		return violations;
	}

	private toClaimConflict(
		violation: PathOccupancyViolation,
	): PathClaimConflict {
		return {
			path: violation.path,
			requestedPath: violation.requestedPath,
			holderId: violation.holderId,
			holderClaimId: violation.holderClaimId,
			holderPlanId: violation.holderPlanId,
			kind: violation.kind,
			scope: violation.scope,
			overlappingProperties: violation.overlappingProperties,
			notice: violation.notice,
			expiresAt: violation.expiresAt,
			tableId: violation.tableId,
			nodeId: violation.nodeId,
		};
	}

	private listSpacePlannedRegisters(
		space: HubSpaceRecord,
		nowMs: number,
	): CrdtRegisterRecord[] {
		const seen = new Set<string>();
		const registers: CrdtRegisterRecord[] = [];
		for (const key of this.spaceTableKeys(space)) {
			const snapshot = this.workspace.exportCrdtSnapshot({ tableId: key });
			for (const register of snapshot.registers) {
				if (
					register.phase !== "planned" ||
					register.deleted ||
					!isRegisterActive(register, nowMs)
				) {
					continue;
				}
				const dedupeKey = `${register.tableId}\0${register.nodeId}\0${register.agentId}\0${register.planId}`;
				if (seen.has(dedupeKey)) continue;
				seen.add(dedupeKey);
				registers.push(register);
			}
		}
		return registers;
	}

	private inspectSpaceContext(
		space: HubSpaceRecord,
		nowIso: string,
	): {
		activeClaims: WorkspaceClaimRecord[];
		plannedIntents: CrdtRegisterRecord[];
		recentHandoffs: WorkspaceClaimRecord[];
	} {
		const activeClaims: WorkspaceClaimRecord[] = [];
		const plannedIntents: CrdtRegisterRecord[] = [];
		const recentHandoffs: WorkspaceClaimRecord[] = [];
		const seenClaims = new Set<string>();
		const seenRegisters = new Set<string>();
		for (const key of this.spaceTableKeys(space)) {
			const report = this.workspace.inspectContext({
				tableId: key,
				handoffLimit: MAX_HANDOFF_LIMIT,
				nowIso,
			});
			for (const claim of report.activeClaims) {
				if (seenClaims.has(claim.claimId)) continue;
				seenClaims.add(claim.claimId);
				activeClaims.push(claim);
			}
			for (const register of report.plannedIntents) {
				const dedupeKey = `${register.tableId}\0${register.nodeId}\0${register.agentId}\0${register.planId}`;
				if (seenRegisters.has(dedupeKey)) continue;
				seenRegisters.add(dedupeKey);
				plannedIntents.push(register);
			}
			for (const claim of report.recentHandoffs) {
				if (seenClaims.has(claim.claimId)) continue;
				seenClaims.add(claim.claimId);
				recentHandoffs.push(claim);
			}
		}
		return { activeClaims, plannedIntents, recentHandoffs };
	}

	private describePlan(
		space: HubSpaceRecord,
		register: CrdtRegisterRecord,
		caches: LookupCaches,
	): { path: string; scope: PathOccupancyScope } | null {
		const value = register.value;
		let path: string | null = null;
		if (value && typeof value.path === "string") {
			try {
				path = normalizeRelativePath(value.path);
			} catch {
				path = null;
			}
		}
		if (path === null) {
			path = this.resolveNodePath(space, register.nodeId, caches);
		}
		if (path === null) return null;
		const metaScope = value?.scope;
		let scope: PathOccupancyScope;
		if (metaScope === "node" || metaScope === "subtree") {
			scope = metaScope;
		} else {
			scope = resolveOccupancyScope(
				this.getNode(space, path, caches),
				undefined,
			);
		}
		if (scope === "subtree") {
			const node = this.getNode(space, path, caches);
			if (node?.kind === "file") scope = "node";
		}
		return { path, scope };
	}

	private hasIndexedDescendants(tableId: string, relPath: string): boolean {
		if (relPath === "") {
			const row = this.db
				.query<{ found: number }, [string]>(
					`SELECT 1 AS found FROM nodes WHERE table_id = ? AND content != '' LIMIT 1`,
				)
				.get(tableId);
			return Boolean(row);
		}
		const row = this.db
			.query<{ found: number }, [string, string]>(
				`SELECT 1 AS found FROM nodes
				 WHERE table_id = ? AND content LIKE ? ESCAPE '\\' LIMIT 1`,
			)
			.get(tableId, `${escapeSqlLike(relPath)}/%`);
		return Boolean(row);
	}

	plan(input: HubPlanInput): HubPlanResult {
		const paths = normalizePathList(input.paths);
		const agentId = requireNonEmptyString(input.agentId, "agentId");
		const requestedScope = parseOptionalScope(input.scope);
		const ttlMs = resolvePathTtlMs(input.ttlMs, DEFAULT_PLAN_TTL_MS);
		const properties = normalizeProperties(input.properties);
		const notice = readOptionalString(input.notice, "notice");
		const planId =
			input.planId !== undefined
				? requireNonEmptyString(input.planId, "planId")
				: generatePlanId();
		const space = this.resolveSpace(input.space);
		const now = resolveNow(input.nowIso);

		return this.events.atomically(() =>
			this.db.transaction(() => {
				const caches = createCaches();
				const entries = this.collectOccupancyEntries(
					space,
					now.nowIso,
					caches,
				);
				const plans: CrdtRegisterRecord[] = [];
				const targets: OverlapSubject[] = [];
				for (const path of paths) {
					const existingNode = this.pathIndex.getNodeByPath(space.tableId, path);
					const scope = resolveOccupancyScope(existingNode, requestedScope);
					const node = this.pathIndex.ensurePendingNode(space.tableId, path);
					const plan = this.workspace.announcePlan({
						tableId: space.tableId,
						nodeId: node.id,
						agentId,
						planId,
						properties,
						ttlMs,
						notice,
						metadata: { scope, path },
						nowIso: now.nowIso,
					});
					plans.push(plan);
					targets.push({ holderId: agentId, path, scope, properties });
				}
				const overlappingClaims = this.findOverlaps(targets, entries);
				return { space, plans, overlappingClaims };
			})(),
		);
	}

	claim(input: HubClaimInput): HubClaimResult {
		const paths = normalizePathList(input.paths);
		const agentId = requireNonEmptyString(input.agentId, "agentId");
		const requestedScope = parseOptionalScope(input.scope);
		const properties = normalizeProperties(input.properties);
		const ttlMs = resolvePathTtlMs(input.ttlMs, DEFAULT_CLAIM_TTL_MS);
		const notice = readOptionalString(input.notice, "notice");
		const planId =
			input.planId !== undefined
				? requireNonEmptyString(input.planId, "planId")
				: generatePlanId();
		const space = this.resolveSpace(input.space);
		const now = resolveNow(input.nowIso);

		return this.events.atomically(() =>
			this.db.transaction(() => {
				const caches = createCaches();
				const entries = this.collectOccupancyEntries(
					space,
					now.nowIso,
					caches,
				);
				const targets: OverlapSubject[] = [];
				const conflicts: PathClaimConflict[] = [];
				for (const path of paths) {
					const existingNode = this.pathIndex.getNodeByPath(space.tableId, path);
					const scope = resolveOccupancyScope(existingNode, requestedScope);
					const target: OverlapSubject = {
						holderId: agentId,
						path,
						scope,
						properties,
					};
					targets.push(target);
					const overlaps = this.findOverlaps([target], entries);
					for (const violation of overlaps) {
						conflicts.push(this.toClaimConflict(violation));
					}
				}
				if (conflicts.length > 0) {
					throw new PathClaimConflictError(conflicts);
				}

				const claims: WorkspaceClaimRecord[] = [];
				const claimedTargets: OverlapSubject[] = [];
				for (const target of targets) {
					const node = this.pathIndex.ensurePendingNode(
						space.tableId,
						target.path,
					);
					const scope = resolveOccupancyScope(node, requestedScope);
					// Same-agent occupancies are never path conflicts, but the
					// workspace layer keeps one active claim per plan/node and
					// rejects overlapping claims from another plan of the same
					// agent. Supersede those own claims before claiming again.
					const ownClaims = this.workspace
						.listClaims({
							tableId: space.tableId,
							nodeId: node.id,
							nowIso: now.nowIso,
						})
						.filter((claim) => claim.agentId === agentId);
					for (const ownClaim of ownClaims) {
						if (ownClaim.planId === planId) continue;
						if (
							findPropertyOverlap(
								normalizePropertyScope(ownClaim.properties),
								properties,
							).length === 0
						) {
							continue;
						}
						this.workspace.abortWorkspace({
							claimId: ownClaim.claimId,
							agentId,
							reason: "Superseded by path claim",
							nowIso: now.nowIso,
						});
					}
					const result = this.workspace.claimWorkspace({
						tableId: space.tableId,
						nodeId: node.id,
						agentId,
						planId,
						properties,
						ttlMs,
						notice,
						metadata: { scope, path: target.path },
						nowIso: now.nowIso,
					});
					claims.push(result.claim);
					claimedTargets.push({
						holderId: agentId,
						path: target.path,
						scope,
						properties,
					});
				}

				const overlappingPlans: CrdtRegisterRecord[] = [];
				for (const register of this.listSpacePlannedRegisters(
					space,
					now.nowMs,
				)) {
					if (register.agentId === agentId) continue;
					const described = this.describePlan(space, register, caches);
					if (!described) continue;
					const planSubject: OverlapSubject = {
						holderId: register.agentId,
						path: described.path,
						scope: described.scope,
						properties: normalizePropertyScope(register.targetProperties),
					};
					const overlaps = claimedTargets.some(
						(target) => overlapWithSubject(target, planSubject).overlaps,
					);
					if (overlaps) overlappingPlans.push(register);
				}
				overlappingPlans.sort(
					(a, b) =>
						b.lamport - a.lamport ||
						compareStrings(b.hlcTs, a.hlcTs) ||
						compareStrings(a.planId, b.planId),
				);

				return { space, claims, overlappingPlans };
			})(),
		);
	}

	heartbeat(input: HubHeartbeatInput): HubHeartbeatResult {
		const agentId = requireNonEmptyString(input.agentId, "agentId");
		const claimIds = normalizeIdList(input.claimIds, "claimIds");
		const ttlMs = resolvePathTtlMs(input.ttlMs, DEFAULT_CLAIM_TTL_MS);
		const now = resolveNow(input.nowIso);

		return this.events.atomically(() =>
			this.db.transaction(() => {
				const claims = claimIds.map((claimId) =>
					this.workspace.heartbeatClaim({
						claimId,
						agentId,
						ttlMs,
						nowIso: now.nowIso,
					}),
				);
				return { claims };
			})(),
		);
	}

	complete(input: HubCompleteInput): HubCompleteResult {
		const agentId = requireNonEmptyString(input.agentId, "agentId");
		const claimIds = normalizeIdList(input.claimIds, "claimIds");
		const handoffSummary = requireNonEmptyString(
			input.handoffSummary,
			"handoffSummary",
		);
		let changedPaths: string[] | undefined;
		if (input.changedPaths !== undefined) {
			if (!Array.isArray(input.changedPaths)) {
				throw new HubValidationError(
					"changedPaths must be an array of strings",
				);
			}
			const seen = new Set<string>();
			changedPaths = [];
			for (const raw of input.changedPaths) {
				if (typeof raw !== "string") {
					throw new HubValidationError(
						"changedPaths must be an array of strings",
					);
				}
				const normalized = normalizeRelativePath(raw);
				if (!seen.has(normalized)) {
					seen.add(normalized);
					changedPaths.push(normalized);
				}
			}
		}
		const metadata =
			changedPaths !== undefined ? { changedPaths } : undefined;
		const now = resolveNow(input.nowIso);

		return this.events.atomically(() =>
			this.db.transaction(() => {
				const claims = claimIds.map(
					(claimId) =>
						this.workspace.completeWorkspace({
							claimId,
							agentId,
							handoffSummary,
							metadata,
							nowIso: now.nowIso,
						}).claim,
				);
				return { claims };
			})(),
		);
	}

	abort(input: HubAbortInput): HubAbortResult {
		const agentId = requireNonEmptyString(input.agentId, "agentId");
		const reason = readOptionalString(input.reason, "reason");
		const now = resolveNow(input.nowIso);
		if (input.all !== undefined && typeof input.all !== "boolean") {
			throw new HubValidationError("all must be a boolean");
		}

		if (input.all === true) {
			let space: HubSpaceRecord | undefined;
			if (input.space !== undefined) {
				space = this.resolveSpace(input.space);
			}
			return this.events.atomically(() =>
				this.db.transaction(() => {
					const seen = new Set<string>();
					const targets: WorkspaceClaimRecord[] = [];
					const spaces = space ? [space] : this.pathIndex.listSpaces();
					for (const targetSpace of spaces) {
						for (const claim of this.listSpaceClaims(targetSpace, {
							includeReleased: false,
							nowIso: now.nowIso,
						})) {
							if (claim.agentId !== agentId || seen.has(claim.claimId)) {
								continue;
							}
							seen.add(claim.claimId);
							targets.push(claim);
						}
					}
					const claims = targets.map(
						(claim) =>
							this.workspace.abortWorkspace({
								claimId: claim.claimId,
								agentId,
								reason,
								nowIso: now.nowIso,
							}).claim,
					);
					return { claims };
				})(),
			);
		}

		const claimIds = normalizeIdList(input.claimIds, "claimIds");
		return this.events.atomically(() =>
			this.db.transaction(() => {
				const claims = claimIds.map(
					(claimId) =>
						this.workspace.abortWorkspace({
							claimId,
							agentId,
							reason,
							nowIso: now.nowIso,
						}).claim,
				);
				return { claims };
			})(),
		);
	}

	check(input: HubCheckInput): HubCheckResult {
		const agentId = requireNonEmptyString(input.agentId, "agentId");
		if (
			input.op !== "write" &&
			input.op !== "delete" &&
			input.op !== "move"
		) {
			throw new HubValidationError("op must be one of: write, delete, move");
		}
		if (input.mode !== undefined && !isOccupancyMode(input.mode)) {
			throw new HubValidationError("mode must be one of: advisory, enforce");
		}
		const properties = normalizeProperties(input.properties);
		const now = resolveNow(input.nowIso);

		let space: HubSpaceRecord | null =
			input.space !== undefined ? this.resolveSpace(input.space) : null;
		let relPath: string;
		if (input.absPath !== undefined) {
			if (typeof input.absPath !== "string") {
				throw new HubValidationError("absPath must be a string");
			}
			if (input.absPath.includes("\0")) {
				throw new HubValidationError("absPath must not contain null bytes");
			}
			if (!isAbsolutePathString(input.absPath)) {
				throw new HubValidationError("absPath must be an absolute path");
			}
			if (!space) {
				space = this.pathIndex.resolveSpaceForPath(input.absPath);
				if (!space) throw new SpaceNotFoundError(input.absPath);
			}
			const relative = this.pathIndex.resolveRelativePath(space, input.absPath);
			if (relative === null) {
				throw new PathOutsideSpaceError(
					`Path '${input.absPath}' is outside space root '${space.rootPath}'`,
				);
			}
			relPath = normalizeRelativePath(relative);
		} else if (input.path !== undefined) {
			if (!space) {
				throw new HubValidationError("space is required when path is provided");
			}
			relPath = normalizeRelativePath(input.path);
		} else {
			throw new HubValidationError("absPath or path is required");
		}

		const caches = createCaches();
		const entries = this.collectOccupancyEntries(space, now.nowIso, caches);
		const targetNode = this.getNode(space, relPath, caches);
		let targetScope: PathOccupancyScope = "node";
		if (targetNode?.kind === "dir") {
			targetScope = "subtree";
		} else if (
			(input.op === "delete" || input.op === "move") &&
			this.hasIndexedDescendants(space.tableId, relPath)
		) {
			targetScope = "subtree";
		}
		const violations = this.findOverlaps(
			[{ holderId: agentId, path: relPath, scope: targetScope, properties }],
			entries,
		);
		const serverMode = resolveOccupancyMode(
			this.pathIndex.getEffectiveMode(space),
			this.concurrency.getOccupancyMode(),
		);
		const effectiveMode = resolveOccupancyMode(serverMode, input.mode);
		const decision: HubCheckDecision =
			violations.length === 0
				? "allow"
				: effectiveMode === "advisory"
					? "warn"
					: "deny";
		this.telemetry?.onCheckDecision?.(decision);
		const report = buildOccupancyReport({
			mode: effectiveMode,
			dryRun: true,
			properties,
			violations,
		});
		return {
			space,
			path: relPath,
			op: input.op,
			decision,
			report: { ...report, violations },
		};
	}

	context(input: HubContextInput): HubContextResult {
		const space = this.resolveSpace(input.space);
		const targetPath = normalizeRelativePath(input.path ?? "");
		let handoffLimit = DEFAULT_HANDOFF_LIMIT;
		if (input.handoffLimit !== undefined) {
			if (
				typeof input.handoffLimit !== "number" ||
				!Number.isInteger(input.handoffLimit) ||
				input.handoffLimit < 0
			) {
				throw new HubValidationError(
					"handoffLimit must be a non-negative integer",
				);
			}
			handoffLimit = Math.min(MAX_HANDOFF_LIMIT, input.handoffLimit);
		}
		const now = resolveNow(input.nowIso);
		const caches = createCaches();
		const targetNode = this.getNode(space, targetPath, caches);
		const targetIsContainer =
			targetPath === "" ||
			targetNode?.kind === "dir" ||
			targetNode?.kind === "pending";
		const spaceContext = this.inspectSpaceContext(space, now.nowIso);

		const activeClaims: WorkspaceClaimRecord[] = [];
		for (const claim of spaceContext.activeClaims) {
			const entry = this.describeClaim(space, claim, caches);
			if (!entry) continue;
			if (
				matchesContextPath(
					entry.path,
					entry.scope,
					targetPath,
					targetIsContainer,
				)
			) {
				activeClaims.push(claim);
			}
		}

		const activeLocks: RowLockRecord[] = [];
		for (const lock of this.listSpaceLocks(space, now.nowIso)) {
			const path = this.resolveNodePath(space, lock.nodeId, caches);
			if (path === null) continue;
			if (
				matchesContextPath(path, "subtree", targetPath, targetIsContainer)
			) {
				activeLocks.push(lock);
			}
		}

		const plannedIntents: CrdtRegisterRecord[] = [];
		for (const register of spaceContext.plannedIntents) {
			const described = this.describePlan(space, register, caches);
			if (!described) continue;
			if (
				matchesContextPath(
					described.path,
					described.scope,
					targetPath,
					targetIsContainer,
				)
			) {
				plannedIntents.push(register);
			}
		}
		plannedIntents.sort(
			(a, b) =>
				b.lamport - a.lamport ||
				compareStrings(b.hlcTs, a.hlcTs) ||
				compareStrings(a.planId, b.planId),
		);

		const recentHandoffs: WorkspaceClaimRecord[] = [];
		for (const claim of spaceContext.recentHandoffs) {
			const entry = this.describeClaim(space, claim, caches);
			if (!entry) continue;
			if (
				matchesContextPath(
					entry.path,
					entry.scope,
					targetPath,
					targetIsContainer,
				)
			) {
				recentHandoffs.push(claim);
			}
		}
		recentHandoffs.sort((a, b) => {
			const aTime = Date.parse(a.releasedAt ?? a.updatedAt ?? a.expiresAt);
			const bTime = Date.parse(b.releasedAt ?? b.updatedAt ?? b.expiresAt);
			const safeA = Number.isNaN(aTime) ? 0 : aTime;
			const safeB = Number.isNaN(bTime) ? 0 : bTime;
			return safeB - safeA || compareStrings(b.claimId, a.claimId);
		});

		return {
			space,
			path: targetPath,
			generatedAt: now.nowIso,
			activeClaims,
			plannedIntents,
			activeLocks,
			recentHandoffs: recentHandoffs.slice(0, handoffLimit),
		};
	}
}
