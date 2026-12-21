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
	covers,
	isPrefix,
	normalizeScope,
	overlaps,
	overlappingFacets,
	type Scope,
	type ScopeFacets,
	ScopeValidationError,
	WILDCARD_FACET,
} from "@/application/occupancy/core/index.js";
import {
	LeaseStore,
	type LeaseTokenInput,
	type LeaseTokenSetVerification,
	mergeLeaseTokenInputs,
} from "@/application/occupancy/store/index.js";
import {
	buildOccupancyReport,
	findPropertyOverlap,
	isOccupancyMode,
	LeaseRequiredError,
	LeaseTokenInvalidError,
	normalizePropertyScope,
	type OccupancyMode,
	type OccupancyReport,
	type OccupancyReportReason,
	type OccupancyViolation,
	type OccupancyViolationKind,
	resolveOccupancyMode,
	WILDCARD_PROPERTY,
} from "@/application/services/OccupancyPolicy.js";
import type {
	RowConcurrencyService,
	RowLockRecord,
} from "@/application/services/RowConcurrencyService.js";
import { TableKeyResolver } from "@/application/services/TableKeyResolver.js";
import type { WorkspaceEventSink } from "@/application/services/WorkspaceEvents.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	HubValidationError,
	isAbsolutePathString,
	isDescendantOrSelf,
	normalizeRelativePath,
	parentRelativePath,
	PathOutsideSpaceError,
	subtreePathRange,
} from "./PathNormalization.js";
import {
	type ExtractedAnchor,
	normalizeAnchorName,
} from "./AnchorExtractor.js";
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

export type HubCheckTelemetryReason =
	| "NONE"
	| "OCCUPANCY_CONFLICT"
	| "LEASE_REQUIRED";

export type HubCheckReason =
	| OccupancyReportReason
	| "OVERWRITE_NOT_ALLOWED";

export type HubCheckTelemetrySurface = "rest" | "mcp" | "service";

export interface HubCheckDecisionTelemetry {
	decision: HubCheckDecision;
	op: HubCheckOp;
	mode: OccupancyMode;
	reason: HubCheckTelemetryReason;
	surface: HubCheckTelemetrySurface;
}

export interface AnchorReconcileTelemetry {
	kept: number;
	renamed: number;
	missing: number;
}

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
	decision?: HubCheckDecision;
	reason?: HubCheckReason;
	leaseTokenError?: HubLeaseTokenError;
	uncoveredScopes?: Scope[];
};

export interface HubLeaseTokenError {
	reason: string;
	claimId: string;
	epoch: number;
	message: string;
}

export interface HubAnchorEditInput {
	/** Anchor facets edited while keeping anchor names and structure stable. */
	anchors?: readonly string[];
	/** True when content may be structurally rewritten (renamed/dropped anchors). */
	structural?: boolean;
}

export interface HubMoveWriteScopesInput {
	space: string;
	fromPath: string;
	toPath: string;
	/** Destination is an indexed file or directory (a real overwrite target). */
	destinationExists?: boolean;
	/** Destination path carries an active lease (including a `pending` lease). */
	destinationHasPendingLease?: boolean;
	allowOverwrite?: boolean;
}

export interface HubMoveWriteScopes {
	from: Scope;
	fromParentChildren: Scope;
	toParentChildren: Scope;
	target?: Scope;
	overwrite: boolean;
	requiredScopes: Scope[];
}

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
	anchors?: readonly string[];
	scope?: PathOccupancyScope;
	subjectId?: string | null;
	holderSubjectId?: string | null;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	nowIso?: string;
}

export interface HubClaimInput {
	space: HubSpaceRecord | string;
	paths: readonly string[];
	agentId: string;
	scope?: PathOccupancyScope;
	properties?: readonly string[];
	anchors?: readonly string[];
	anchorSnapshots?: Record<string, string>;
	/** Per-path anchor snapshots keyed by normalized space-relative path. */
	anchorSnapshotsByPath?: Record<string, Record<string, string>>;
	ttlMs?: number;
	notice?: string;
	planId?: string;
	subjectId?: string | null;
	holderSubjectId?: string | null;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	nowIso?: string;
}

export interface HubHeartbeatInput {
	agentId: string;
	claimIds: readonly string[];
	ttlMs?: number;
	subjectId?: string | null;
	holderSubjectId?: string | null;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	nowIso?: string;
}

export interface HubCompleteInput {
	agentId: string;
	claimIds: readonly string[];
	handoffSummary: string;
	changedPaths?: readonly string[];
	subjectId?: string | null;
	holderSubjectId?: string | null;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	nowIso?: string;
}

export interface HubAbortInput {
	agentId: string;
	claimIds?: readonly string[];
	all?: boolean;
	space?: HubSpaceRecord | string;
	reason?: string;
	subjectId?: string | null;
	holderSubjectId?: string | null;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	nowIso?: string;
}

export interface HubCheckInput {
	space?: HubSpaceRecord | string;
	absPath?: string;
	path?: string;
	agentId: string;
	op: HubCheckOp;
	mode?: OccupancyMode;
	scope?: PathOccupancyScope;
	properties?: readonly string[];
	anchors?: readonly string[];
	/** Space-relative source path for `op: "move"` checks. */
	fromPath?: string;
	/** Alias for {@link fromPath}. */
	from?: string;
	/** Absolute source path for `op: "move"` checks. */
	fromAbsPath?: string;
	/** Alias for {@link path} used by move callers. */
	toPath?: string;
	/** Explicit overwrite opt-in for move checks targeting an existing path. */
	allowOverwrite?: boolean;
	/** True when a write may rename or drop anchors (requires content or `*`). */
	structural?: boolean;
	/** In-place anchor edit metadata; `structural: true` requires content or `*`. */
	anchorEdit?: boolean | HubAnchorEditInput | readonly string[];
	subjectId?: string | null;
	holderSubjectId?: string | null;
	leaseToken?: LeaseTokenInput;
	leaseTokens?: readonly LeaseTokenInput[];
	epoch?: number;
	/** Whether to emit check decision telemetry (defaults to `true`). */
	recordTelemetry?: boolean;
	nowIso?: string;
	/** Surface attribution for check telemetry; defaults to `service`. */
	telemetrySurface?: HubCheckTelemetrySurface;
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
	reason?: HubCheckReason;
	leaseTokenError?: HubLeaseTokenError;
	requiredScopes?: Scope[];
}

export interface AnchorRenameRecord {
	claimId: string;
	from: string;
	to: string;
	reason: "content-hash-match";
}

export interface AnchorMissingRecord {
	claimId: string;
	anchors: string[];
}

export interface ReconcileAnchorsOptions {
	nowIso?: string;
}

export interface HubReconcileAnchorsResult {
	space: HubSpaceRecord;
	path: string;
	claims: WorkspaceClaimRecord[];
	renamedAnchors: AnchorRenameRecord[];
	missingAnchors: AnchorMissingRecord[];
	updatedClaimIds: string[];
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

/** Per-node direct and subtree occupancy counts for a hub tree response. */
export interface PathTreeOccupancyNodeRollup {
	path: string;
	claimCount: number;
	planCount: number;
	lockCount: number;
	directClaimCount: number;
	directPlanCount: number;
	directLockCount: number;
	subtreeClaimCount: number;
	subtreePlanCount: number;
	subtreeLockCount: number;
}

/** Additive occupancy/plan rollup attached to `GET /api/hub/tree` and `hub_tree`. */
export interface PathTreeOccupancySummary {
	path: string;
	generatedAt: string;
	claims: WorkspaceClaimRecord[];
	plans: CrdtRegisterRecord[];
	locks: RowLockRecord[];
	claimCount: number;
	planCount: number;
	lockCount: number;
	nodes: Record<string, PathTreeOccupancyNodeRollup>;
}

export interface PathOccupancyServiceOptions {
	/** Event sink used to make multi-step mutations atomic. Defaults to the concurrency sink. */
	events?: WorkspaceEventSink;
	/** Optional observability callbacks for `check` decisions. */
	telemetry?: PathOccupancyTelemetry;
}

export interface PathOccupancyTelemetry {
	onCheckDecision?: (
		decision: HubCheckDecision,
		event?: HubCheckDecisionTelemetry,
	) => void;
	onCheck?: (event: HubCheckDecisionTelemetry) => void;
	onAnchorReconcile?: (stats: AnchorReconcileTelemetry) => void;
}

interface OccupancyEntry {
	kind: OccupancyViolationKind;
	tableId: string;
	nodeId: string;
	holderId: string;
	holderSubjectId: string | null;
	holderClaimId: string | null;
	holderPlanId: string | null;
	path: string;
	scope: PathOccupancyScope;
	canonicalScope: Scope;
	properties: string[];
	notice: string | null;
	expiresAt: string;
}

interface OverlapTarget {
	holderId: string;
	subjectId?: string | null;
	path: string;
	scope: PathOccupancyScope;
	canonicalScope: Scope;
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

function normalizeInputProperties(
	properties: unknown,
	anchors: unknown,
): string[] {
	if (properties === undefined && anchors === undefined) {
		return normalizePropertyScope(undefined);
	}
	const normalizeExplicitList = (
		value: unknown,
		field: "properties" | "anchors",
	): string[] => {
		if (
			!Array.isArray(value) ||
			value.some((item) => typeof item !== "string")
		) {
			throw new HubValidationError(
				`${field} must be an array of strings`,
			);
		}
		if (value.length === 0) {
			throw new HubValidationError(
				`${field} must contain at least one non-empty entry`,
			);
		}
		const entries = (value as string[]).map((item) => item.trim());
		if (entries.some((entry) => entry.length === 0)) {
			throw new HubValidationError(
				`${field} must not contain blank entries`,
			);
		}
		return entries;
	};
	const combined: string[] = [];
	if (properties !== undefined) {
		combined.push(...normalizeExplicitList(properties, "properties"));
	}
	if (anchors !== undefined) {
		combined.push(...normalizeExplicitList(anchors, "anchors"));
	}
	return normalizePropertyScope(combined);
}

function pathSegments(relPath: string): string[] {
	return relPath === "" ? [] : relPath.split("/");
}

function scopePathString(scope: Scope): string {
	return scope.path.join("/");
}

function facetsToScopeProperties(facets: ScopeFacets): string[] {
	return facets === WILDCARD_FACET ? [WILDCARD_PROPERTY] : [...facets];
}

function facetsForScope(
	scope: PathOccupancyScope,
	properties: readonly string[],
	strict: boolean,
): ScopeFacets {
	if (scope === "subtree") {
		if (properties.includes(WILDCARD_PROPERTY)) return WILDCARD_FACET;
		if (strict) {
			throw new HubValidationError(
				"Scope facets must be '*' when depth is 'subtree'; explicit facet lists are not allowed",
			);
		}
		return WILDCARD_FACET;
	}
	return properties.length === 0 ? WILDCARD_FACET : properties;
}

function createCanonicalScope(
	spaceKey: string,
	relPath: string,
	scope: PathOccupancyScope,
	properties: readonly string[],
	strict: boolean,
): Scope {
	const depth = scope === "subtree" ? "subtree" : "self";
	try {
		return normalizeScope({
			space: spaceKey,
			path: pathSegments(relPath),
			depth,
			facets: facetsForScope(scope, properties, strict),
		});
	} catch (error) {
		if (error instanceof ScopeValidationError) {
			if (strict) {
				throw new HubValidationError(error.message);
			}
			return normalizeScope({
				space: spaceKey,
				path: pathSegments(relPath),
				depth,
				facets: WILDCARD_FACET,
			});
		}
		throw error;
	}
}

function normalizeOptionalSubject(input: {
	subjectId?: unknown;
	holderSubjectId?: unknown;
}): string | null | undefined {
	const raw =
		input.subjectId !== undefined ? input.subjectId : input.holderSubjectId;
	if (raw === undefined) return undefined;
	if (raw === null) return null;
	if (typeof raw !== "string" || raw.trim().length === 0) {
		throw new HubValidationError("subjectId must be a non-empty string");
	}
	return raw.trim();
}

function normalizeOptionalEpoch(value: unknown): number | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
		throw new HubValidationError("epoch must be a positive safe integer");
	}
	return value;
}

function normalizeLeaseTokenInputs(
	leaseToken: LeaseTokenInput | undefined,
	leaseTokens: readonly LeaseTokenInput[] | undefined,
): LeaseTokenInput[] {
	return mergeLeaseTokenInputs(leaseToken, leaseTokens);
}

function holderSubjectMatches(
	leaseSubjectId: string | null,
	requestSubjectId: string | null | undefined,
): boolean {
	if (requestSubjectId === undefined || requestSubjectId === null) return true;
	return leaseSubjectId === null || leaseSubjectId === requestSubjectId;
}

function resolveInputScope(
	spaceKey: string,
	relPath: string,
	node: PathIndexNode | null,
	requestedScope: PathOccupancyScope | undefined,
	properties: readonly string[],
): { scopeKind: PathOccupancyScope; canonicalScope: Scope } {
	const scopeKind = resolveOccupancyScope(node, requestedScope);
	return {
		scopeKind,
		canonicalScope: createCanonicalScope(
			spaceKey,
			relPath,
			scopeKind,
			properties,
			true,
		),
	};
}

export function buildMoveWriteScopes(
	input: HubMoveWriteScopesInput,
): HubMoveWriteScopes {
	if (typeof input.space !== "string" || input.space.trim().length === 0) {
		throw new HubValidationError("space must be a non-empty string");
	}
	const space = input.space.trim();
	const fromPath = normalizeRelativePath(input.fromPath);
	const toPath = normalizeRelativePath(input.toPath);
	if (fromPath === "" || toPath === "") {
		throw new HubValidationError(
			"move source and destination must not be the space root",
		);
	}
	if (fromPath === toPath) {
		throw new HubValidationError(
			"move source and destination must be different",
		);
	}
	if (isPrefix(pathSegments(fromPath), pathSegments(toPath))) {
		throw new HubValidationError(
			`Cannot move path '${fromPath}' into itself ('${toPath}')`,
		);
	}
	if (isPrefix(pathSegments(toPath), pathSegments(fromPath))) {
		throw new HubValidationError(
			`Cannot replace ancestor path '${toPath}' with '${fromPath}'`,
		);
	}
	const overwrite =
		input.destinationExists === true ||
		input.destinationHasPendingLease === true;
	if (overwrite && input.allowOverwrite !== true) {
		throw new HubValidationError(
			"Move overwrite requires allowOverwrite: true",
		);
	}
	const from = createCanonicalScope(
		space,
		fromPath,
		"subtree",
		[WILDCARD_PROPERTY],
		true,
	);
	const fromParent = parentRelativePath(fromPath) ?? "";
	const toParent = parentRelativePath(toPath) ?? "";
	const fromParentChildren = createCanonicalScope(
		space,
		fromParent,
		"node",
		["children"],
		true,
	);
	const toParentChildren = createCanonicalScope(
		space,
		toParent,
		"node",
		["children"],
		true,
	);
	const target = overwrite
		? createCanonicalScope(
				space,
				toPath,
				"subtree",
				[WILDCARD_PROPERTY],
				true,
			)
		: undefined;
	const requiredScopes: Scope[] = [from, fromParentChildren];
	if (toParent !== fromParent) requiredScopes.push(toParentChildren);
	if (target) requiredScopes.push(target);
	return {
		from,
		fromParentChildren,
		toParentChildren,
		...(target ? { target } : {}),
		overwrite,
		requiredScopes,
	};
}

function buildStoredOccupancyScope(
	spaceKey: string,
	relPath: string,
	node: PathIndexNode | null,
	storedScope: unknown,
	properties: readonly string[],
): { scopeKind: PathOccupancyScope; canonicalScope: Scope } {
	let scopeKind: PathOccupancyScope;
	if (storedScope === "node" || storedScope === "subtree") {
		scopeKind = storedScope;
	} else {
		scopeKind = resolveOccupancyScope(node, undefined);
	}
	if (scopeKind === "subtree" && node?.kind === "file") {
		scopeKind = "node";
	}
	return {
		scopeKind,
		canonicalScope: createCanonicalScope(
			spaceKey,
			relPath,
			scopeKind,
			properties,
			false,
		),
	};
}

function normalizeAnchorSnapshotsInput(
	value: unknown,
): Record<string, string> | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new HubValidationError(
			"anchorSnapshots must be an object mapping anchor names to content hashes",
		);
	}
	const result: Record<string, string> = {};
	for (const [rawKey, rawValue] of Object.entries(
		value as Record<string, unknown>,
	)) {
		if (typeof rawValue !== "string") {
			throw new HubValidationError("anchorSnapshots values must be strings");
		}
		const key = normalizeAnchorName(rawKey);
		if (key.length === 0) continue;
		result[key] = rawValue;
	}
	return result;
}

function normalizeAnchorSnapshotsByPathInput(
	value: unknown,
): Record<string, Record<string, string>> | undefined {
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new HubValidationError(
			"anchorSnapshotsByPath must be an object mapping paths to anchor snapshots",
		);
	}
	const result: Record<string, Record<string, string>> = {};
	for (const [rawPath, rawSnapshots] of Object.entries(
		value as Record<string, unknown>,
	)) {
		const path = normalizeRelativePath(rawPath);
		const snapshots = normalizeAnchorSnapshotsInput(rawSnapshots);
		if (snapshots === undefined) continue;
		result[path] = snapshots;
	}
	return result;
}

function readAnchorSnapshots(value: unknown): Record<string, string> {
	const result: Record<string, string> = {};
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return result;
	}
	for (const [rawKey, rawValue] of Object.entries(
		value as Record<string, unknown>,
	)) {
		if (typeof rawValue !== "string") continue;
		const key = normalizeAnchorName(rawKey);
		if (key.length === 0) continue;
		result[key] = rawValue;
	}
	return result;
}

function readRenamedAnchors(
	value: unknown,
): Array<{ from: string; to: string; reason: "content-hash-match" }> {
	if (!Array.isArray(value)) return [];
	const result: Array<{
		from: string;
		to: string;
		reason: "content-hash-match";
	}> = [];
	for (const item of value) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const record = item as Record<string, unknown>;
		if (
			typeof record.from !== "string" ||
			typeof record.to !== "string" ||
			record.reason !== "content-hash-match"
		) {
			continue;
		}
		result.push({
			from: record.from,
			to: record.to,
			reason: "content-hash-match",
		});
	}
	return result;
}

function readMissingAnchors(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const result: string[] = [];
	for (const item of value) {
		if (typeof item === "string" && item.length > 0 && !result.includes(item)) {
			result.push(item);
		}
	}
	return result;
}

function sameStringList(
	left: readonly string[],
	right: readonly string[],
): boolean {
	return (
		left.length === right.length &&
		left.every((value, index) => value === right[index])
	);
}

function sameSnapshotRecord(
	left: Record<string, string>,
	right: Record<string, string>,
	leftKeys: readonly string[],
	rightKeys: readonly string[],
): boolean {
	if (leftKeys.length !== rightKeys.length) return false;
	const leftSorted = [...leftKeys].sort();
	const rightSorted = [...rightKeys].sort();
	if (!sameStringList(leftSorted, rightSorted)) return false;
	for (const key of leftKeys) {
		if ((left[key] ?? "") !== (right[key] ?? "")) return false;
	}
	for (const key of rightKeys) {
		if (left[key] === undefined && right[key] !== undefined) return false;
	}
	return true;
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
	private readonly leaseStore: LeaseStore;
	private readonly tableKeys: TableKeyResolver;
	private readonly events: WorkspaceEventSink;
	private telemetry: PathOccupancyTelemetry | undefined;
	private reportedWriteAnchorReconciler:
		| ((
				space: HubSpaceRecord,
				relPath: string,
				options?: { nowIso?: string },
		  ) => void)
		| undefined;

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
		const sharedLeaseStore = (
			workspace as unknown as { leaseStore?: LeaseStore }
		).leaseStore;
		this.leaseStore = sharedLeaseStore ?? new LeaseStore(db);
		this.tableKeys = new TableKeyResolver(db);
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
		this.leaseStore.ensureSchema();
	}

	/** Installs or replaces optional telemetry callbacks (for example metrics). */
	setTelemetry(telemetry: PathOccupancyTelemetry | undefined): void {
		this.telemetry = telemetry;
	}

	/** Whether check decisions are currently routed to a telemetry sink. */
	hasDecisionTelemetry(): boolean {
		return (
			typeof this.telemetry?.onCheck === "function" ||
			typeof this.telemetry?.onCheckDecision === "function"
		);
	}

	/** Event sink shared with the workspace layer (read-only accessor). */
	getEventSink(): WorkspaceEventSink {
		return this.events;
	}

	/** Shared lease authority used for fencing token verification. */
	getLeaseStore(): LeaseStore {
		return this.leaseStore;
	}

	/**
	 * Registers the (node-only) mirror callback used to reconcile anchors after
	 * a portable write report updates the path index. Returns an unsubscribe
	 * handle; the latest registered handler wins.
	 */
	setReportedWriteAnchorReconciler(
		handler:
			| ((
					space: HubSpaceRecord,
					relPath: string,
					options?: { nowIso?: string },
			  ) => void)
			| undefined,
	): () => void {
		this.reportedWriteAnchorReconciler = handler;
		return () => {
			if (this.reportedWriteAnchorReconciler === handler) {
				this.reportedWriteAnchorReconciler = undefined;
			}
		};
	}

	/**
	 * Best-effort trigger called by `WriteReportService` after a hook/hub write
	 * report updates the path index. It lets the mirror reconcile anchors even
	 * when the watcher later sees no content/size change (same-size edits).
	 */
	reconcileReportedWriteAnchors(
		spaceInput: HubSpaceRecord | string,
		relPath: string,
		options?: { nowIso?: string },
	): void {
		const handler = this.reportedWriteAnchorReconciler;
		if (!handler) return;
		try {
			const space = this.resolveSpace(spaceInput);
			handler(space, relPath, options);
		} catch {
			// Best-effort: report-write must not fail because anchors failed.
		}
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

	private canonicalSpaceKey(space: HubSpaceRecord): string {
		return this.tableKeys.resolve(space.tableId);
	}

	private hasLeasesTable(): boolean {
		return Boolean(
			this.db
				.query<{ name: string }, []>(
					`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'leases' LIMIT 1`,
				)
				.get(),
		);
	}

	private spaceTableKeys(space: HubSpaceRecord): string[] {
		const canonical = this.canonicalSpaceKey(space);
		// Legacy fallback only applies when the unified `leases` table does not
		// exist yet and untouched read-only legacy tables still hold alias keys.
		if (!this.hasLeasesTable()) {
			const keys = [canonical, space.identifier].filter(
				(key): key is string =>
					typeof key === "string" && key.length > 0,
			);
			return [...new Set(keys)];
		}
		return [canonical];
	}

	private claimSubjectMatches(
		claim: WorkspaceClaimRecord,
		requestSubjectId: string | null | undefined,
	): boolean {
		if (requestSubjectId === undefined || requestSubjectId === null) {
			return true;
		}
		const lease = this.leaseStore.getLease(claim.claimId);
		return holderSubjectMatches(lease?.holderSubjectId ?? null, requestSubjectId);
	}

	private assertPresentedTokens(params: {
		tokens: readonly LeaseTokenInput[];
		nowIso: string;
		agentId: string;
		subjectId?: string | null;
		requiredScopes?: readonly Scope[];
	}): LeaseTokenSetVerification | undefined {
		if (params.tokens.length === 0) return undefined;
		const verification = this.leaseStore.verifyLeaseTokens(params.tokens, {
			nowIso: params.nowIso,
			holderAgentId: params.agentId,
			...(params.subjectId !== undefined
				? { holderSubjectId: params.subjectId }
				: {}),
			...(params.requiredScopes !== undefined
				? { requiredScopes: params.requiredScopes }
				: {}),
		});
		if (verification.valid) return verification;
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

	private verifyCheckTokens(params: {
		tokens: readonly LeaseTokenInput[];
		nowIso: string;
		agentId: string;
		subjectId?: string | null;
		requiredScopes: readonly Scope[];
	}): LeaseTokenSetVerification {
		const verification = this.leaseStore.verifyLeaseTokens(params.tokens, {
			nowIso: params.nowIso,
			holderAgentId: params.agentId,
			...(params.subjectId !== undefined
				? { holderSubjectId: params.subjectId }
				: {}),
		});
		if (!verification.valid) return verification;
		const hubScopes = verification.leases.map((lease) =>
			this.leaseToHubScope(lease),
		);
		const uncoveredScopes = params.requiredScopes.filter((scope) => {
			if (hubScopes.some((leaseScope) => covers(leaseScope, scope))) {
				return false;
			}
			if (
				scope.depth === "self" &&
				scope.facets !== WILDCARD_FACET &&
				scope.facets.length > 0
			) {
				return !scope.facets.every((facet) =>
					hubScopes.some((leaseScope) =>
						covers(leaseScope, { ...scope, facets: [facet] }),
					),
				);
			}
			return true;
		});
		if (uncoveredScopes.length === 0) return verification;
		const firstToken = verification.tokens[0] as {
			claimId: string;
			epoch: number;
		};
		return {
			valid: false,
			reason: "coverage",
			message: "Presented lease tokens do not cover the requested write scope",
			token: firstToken,
			tokens: verification.tokens,
			leases: verification.leases,
			uncoveredScopes,
		};
	}

	private leaseToHubScope(lease: {
		space: string;
		path: readonly string[];
		depth: "self" | "subtree";
		facets: ScopeFacets;
		metadata: Record<string, unknown> | null;
		scope: Scope;
	}): Scope {
		const metadata = lease.metadata;
		const metaPath =
			metadata && typeof metadata.path === "string"
				? metadata.path
				: null;
		if (metaPath === null) return lease.scope;
		let relPath: string;
		try {
			relPath = normalizeRelativePath(metaPath);
		} catch {
			return lease.scope;
		}
		const properties =
			lease.facets === WILDCARD_FACET
				? [WILDCARD_PROPERTY]
				: [...lease.facets];
		const { canonicalScope } = buildStoredOccupancyScope(
			lease.space,
			relPath,
			this.pathIndex.getNodeByPath(lease.space, relPath),
			metadata?.scope,
			properties,
		);
		return canonicalScope;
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
			const listed =
				options.includeReleased !== true && options.limit === undefined
					? this.workspace.listActiveClaims({
							tableId: key,
							nowIso: options.nowIso,
						})
					: this.workspace.listClaims({
							tableId: key,
							includeReleased: options.includeReleased,
							nowIso: options.nowIso,
							limit: options.limit,
						});
			for (const claim of listed) {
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
			.get(this.canonicalSpaceKey(space), nodeId);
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
		const spaceKey = this.canonicalSpaceKey(space);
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

		const properties = normalizePropertyScope(claim.properties);
		const { scopeKind, canonicalScope } = buildStoredOccupancyScope(
			spaceKey,
			path,
			this.getNode(space, path, caches),
			claim.metadata?.scope,
			properties,
		);
		const lease = this.leaseStore.getLease(claim.claimId);

		return {
			kind: "workspace-claim",
			tableId: claim.tableId,
			nodeId: claim.nodeId,
			holderId: claim.agentId,
			holderSubjectId: lease?.holderSubjectId ?? null,
			holderClaimId: claim.claimId,
			holderPlanId: claim.planId,
			path,
			scope: scopeKind,
			canonicalScope,
			properties,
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
		const spaceKey = this.canonicalSpaceKey(space);
		const properties = [WILDCARD_PROPERTY];
		return {
			kind: "row-lock",
			tableId: lock.tableId,
			nodeId: lock.nodeId,
			holderId: lock.ownerId,
			holderSubjectId: null,
			holderClaimId: null,
			holderPlanId: null,
			path,
			scope: "subtree",
			canonicalScope: createCanonicalScope(
				spaceKey,
				path,
				"subtree",
				properties,
				false,
			),
			properties,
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
				const node = this.getNode(space, owningClaim.path, caches);
				if (node?.kind === "file") {
					// File claims stay `node`-scoped; keep the separate lock
					// entry so the row-lock `subtree` + `*` rule still applies.
					entries.push(lockEntry);
					continue;
				}
				owningClaim.scope = "subtree";
				owningClaim.canonicalScope = lockEntry.canonicalScope;
				owningClaim.properties = [WILDCARD_PROPERTY];
				continue;
			}
			entries.push(lockEntry);
		}
		return entries;
	}

	private findOverlaps(
		targets: readonly OverlapTarget[],
		entries: readonly OccupancyEntry[],
	): PathOccupancyViolation[] {
		const violations: PathOccupancyViolation[] = [];
		for (const target of targets) {
			const matching: Array<{
				entry: OccupancyEntry;
				overlappingProperties: string[];
			}> = [];
			for (const entry of entries) {
				if (
					target.holderId === entry.holderId &&
					holderSubjectMatches(entry.holderSubjectId, target.subjectId)
				) {
					continue;
				}
				if (!overlaps(target.canonicalScope, entry.canonicalScope)) {
					continue;
				}
				const overlappingProperties = overlappingFacets(
					target.canonicalScope.facets,
					entry.canonicalScope.facets,
				);
				matching.push({ entry, overlappingProperties });
			}
			const claimKeys = new Set<string>();
			for (const { entry } of matching) {
				if (entry.kind !== "workspace-claim") continue;
				claimKeys.add(`${entry.holderId}\0${entry.nodeId}\0${entry.path}`);
			}
			for (const { entry, overlappingProperties } of matching) {
				if (
					entry.kind === "row-lock" &&
					claimKeys.has(`${entry.holderId}\0${entry.nodeId}\0${entry.path}`)
				) {
					continue;
				}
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
	): {
		path: string;
		scope: PathOccupancyScope;
		canonicalScope: Scope;
		properties: string[];
	} | null {
		const spaceKey = this.canonicalSpaceKey(space);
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
		const properties = normalizePropertyScope(register.targetProperties);
		const { scopeKind, canonicalScope } = buildStoredOccupancyScope(
			spaceKey,
			path,
			this.getNode(space, path, caches),
			value?.scope,
			properties,
		);
		return {
			path,
			scope: scopeKind,
			canonicalScope,
			properties,
		};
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
		const { lower, upper } = subtreePathRange(relPath);
		const row = this.db
			.query<{ found: number }, [string, string, string]>(
				`SELECT 1 AS found FROM nodes
				 WHERE table_id = ?
				   AND content COLLATE BINARY >= ?
				   AND content COLLATE BINARY < ?
				 LIMIT 1`,
			)
			.get(tableId, lower, upper);
		return Boolean(row);
	}

	plan(input: HubPlanInput): HubPlanResult {
		const paths = normalizePathList(input.paths);
		const agentId = requireNonEmptyString(input.agentId, "agentId");
		const requestedScope = parseOptionalScope(input.scope);
		const ttlMs = resolvePathTtlMs(input.ttlMs, DEFAULT_PLAN_TTL_MS);
		const properties = normalizeInputProperties(input.properties, input.anchors);
		const subjectId = normalizeOptionalSubject(input);
		const leaseTokens = normalizeLeaseTokenInputs(
			input.leaseToken,
			input.leaseTokens,
		);
		const epoch = normalizeOptionalEpoch(input.epoch);
		if (epoch !== undefined && leaseTokens.length === 0) {
			throw new HubValidationError(
				"epoch requires leaseTokens or leaseToken",
			);
		}
		const notice = readOptionalString(input.notice, "notice");
		const planId =
			input.planId !== undefined
				? requireNonEmptyString(input.planId, "planId")
				: generatePlanId();
		const space = this.resolveSpace(input.space);
		const now = resolveNow(input.nowIso);

		return this.events.atomically(() =>
			this.db.transaction(() => {
				this.assertPresentedTokens({
					tokens: leaseTokens,
					nowIso: now.nowIso,
					agentId,
					subjectId,
				});
				const spaceKey = this.canonicalSpaceKey(space);
				const caches = createCaches();
				const entries = this.collectOccupancyEntries(
					space,
					now.nowIso,
					caches,
				);
				const plans: CrdtRegisterRecord[] = [];
				const targets: OverlapTarget[] = [];
				for (const path of paths) {
					const existingNode = this.pathIndex.getNodeByPath(space.tableId, path);
					const { scopeKind, canonicalScope } = resolveInputScope(
						spaceKey,
						path,
						existingNode,
						requestedScope,
						properties,
					);
					const node = this.pathIndex.ensurePendingNode(space.tableId, path);
					const plan = this.workspace.announcePlan({
						tableId: space.tableId,
						nodeId: node.id,
						agentId,
						planId,
						properties,
						ttlMs,
						notice,
						metadata: {
							scope: scopeKind,
							path,
							...(subjectId !== undefined && subjectId !== null
								? { subjectId }
								: {}),
						},
						nowIso: now.nowIso,
					});
					plans.push(plan);
					targets.push({
						holderId: agentId,
						subjectId,
						path,
						scope: scopeKind,
						canonicalScope,
						properties,
					});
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
		const properties = normalizeInputProperties(input.properties, input.anchors);
		const subjectId = normalizeOptionalSubject(input);
		const leaseTokens = normalizeLeaseTokenInputs(
			input.leaseToken,
			input.leaseTokens,
		);
		const epoch = normalizeOptionalEpoch(input.epoch);
		if (epoch !== undefined && leaseTokens.length === 0) {
			throw new HubValidationError(
				"epoch requires leaseTokens or leaseToken",
			);
		}
		const anchorSnapshots = normalizeAnchorSnapshotsInput(input.anchorSnapshots);
		const anchorSnapshotsByPath = normalizeAnchorSnapshotsByPathInput(
			input.anchorSnapshotsByPath,
		);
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
				this.assertPresentedTokens({
					tokens: leaseTokens,
					nowIso: now.nowIso,
					agentId,
					subjectId,
				});
				const spaceKey = this.canonicalSpaceKey(space);
				const caches = createCaches();
				const entries = this.collectOccupancyEntries(
					space,
					now.nowIso,
					caches,
				);
				const targets: OverlapTarget[] = [];
				const conflicts: PathClaimConflict[] = [];
				for (const path of paths) {
					const existingNode = this.pathIndex.getNodeByPath(space.tableId, path);
					const { scopeKind, canonicalScope } = resolveInputScope(
						spaceKey,
						path,
						existingNode,
						requestedScope,
						properties,
					);
					const target: OverlapTarget = {
						holderId: agentId,
						subjectId,
						path,
						scope: scopeKind,
						canonicalScope,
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
				const claimedTargets: OverlapTarget[] = [];
				for (const target of targets) {
					const node = this.pathIndex.ensurePendingNode(
						space.tableId,
						target.path,
					);
					const { scopeKind, canonicalScope } = resolveInputScope(
						spaceKey,
						target.path,
						node,
						requestedScope,
						properties,
					);
					// Same-agent occupancies are never path conflicts, but the
					// workspace layer keeps one active claim per plan/node and
					// rejects overlapping claims from another plan of the same
					// agent. Supersede those own claims before claiming again.
					const ownClaims = this.workspace
						.listActiveClaims({
							tableId: space.tableId,
							nodeId: node.id,
							nowIso: now.nowIso,
						})
						.filter(
							(claim) =>
								claim.agentId === agentId &&
								this.claimSubjectMatches(claim, subjectId),
						);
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
							...(subjectId !== undefined ? { subjectId } : {}),
							reason: "Superseded by path claim",
							nowIso: now.nowIso,
						});
					}
					let effectiveSnapshots =
						anchorSnapshotsByPath?.[target.path] ?? anchorSnapshots;
					if (
						!properties.includes(WILDCARD_PROPERTY) &&
						effectiveSnapshots === undefined
					) {
						const samePlanClaim = ownClaims.find(
							(ownClaim) => ownClaim.planId === planId,
						);
						const existingSnapshots = readAnchorSnapshots(
							samePlanClaim?.metadata?.anchorSnapshots,
						);
						if (Object.keys(existingSnapshots).length > 0) {
							effectiveSnapshots = existingSnapshots;
						}
					}
					const claimMetadata: Record<string, unknown> = {
						scope: scopeKind,
						path: target.path,
					};
					if (
						!properties.includes(WILDCARD_PROPERTY) &&
						effectiveSnapshots !== undefined
					) {
						claimMetadata.anchorSnapshots = { ...effectiveSnapshots };
					}
					const result = this.workspace.claimWorkspace({
						tableId: space.tableId,
						nodeId: node.id,
						agentId,
						planId,
						properties,
						ttlMs,
						notice,
						metadata: claimMetadata,
						...(subjectId !== undefined ? { subjectId } : {}),
						...(leaseTokens.length > 0 ? { leaseTokens } : {}),
						nowIso: now.nowIso,
					});
					claims.push(result.claim);
					claimedTargets.push({
						holderId: agentId,
						subjectId,
						path: target.path,
						scope: scopeKind,
						canonicalScope,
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
					const planSubject: OverlapTarget = {
						holderId: register.agentId,
						path: described.path,
						scope: described.scope,
						canonicalScope: described.canonicalScope,
						properties: described.properties,
					};
					const hasOverlap = claimedTargets.some(
						(target) =>
							overlaps(target.canonicalScope, planSubject.canonicalScope),
					);
					if (hasOverlap) overlappingPlans.push(register);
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
		const subjectId = normalizeOptionalSubject(input);
		const leaseTokens = normalizeLeaseTokenInputs(
			input.leaseToken,
			input.leaseTokens,
		);
		const epoch = normalizeOptionalEpoch(input.epoch);
		const now = resolveNow(input.nowIso);

		return this.events.atomically(() =>
			this.db.transaction(() => {
				const claims = claimIds.map((claimId) =>
					this.workspace.heartbeatClaim({
						claimId,
						agentId,
						ttlMs,
						...(subjectId !== undefined ? { subjectId } : {}),
						...(leaseTokens.length > 0 ? { leaseTokens } : {}),
						...(epoch !== undefined ? { epoch } : {}),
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
		const subjectId = normalizeOptionalSubject(input);
		const leaseTokens = normalizeLeaseTokenInputs(
			input.leaseToken,
			input.leaseTokens,
		);
		const epoch = normalizeOptionalEpoch(input.epoch);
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
							...(subjectId !== undefined ? { subjectId } : {}),
							...(leaseTokens.length > 0 ? { leaseTokens } : {}),
							...(epoch !== undefined ? { epoch } : {}),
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
		const subjectId = normalizeOptionalSubject(input);
		const leaseTokens = normalizeLeaseTokenInputs(
			input.leaseToken,
			input.leaseTokens,
		);
		const epoch = normalizeOptionalEpoch(input.epoch);
		const now = resolveNow(input.nowIso);
		if (input.all !== undefined && typeof input.all !== "boolean") {
			throw new HubValidationError("all must be a boolean");
		}

		if (input.all === true) {
			if (epoch !== undefined && leaseTokens.length === 0) {
				throw new HubValidationError(
					"epoch requires claimIds or leaseTokens",
				);
			}
			let space: HubSpaceRecord | undefined;
			if (input.space !== undefined) {
				space = this.resolveSpace(input.space);
			}
			return this.events.atomically(() =>
				this.db.transaction(() => {
					this.assertPresentedTokens({
						tokens: leaseTokens,
						nowIso: now.nowIso,
						agentId,
						subjectId,
					});
					const seen = new Set<string>();
					const targets: WorkspaceClaimRecord[] = [];
					const spaces = space ? [space] : this.pathIndex.listSpaces();
					for (const targetSpace of spaces) {
						for (const claim of this.listSpaceClaims(targetSpace, {
							includeReleased: false,
							nowIso: now.nowIso,
						})) {
							if (
								claim.agentId !== agentId ||
								!this.claimSubjectMatches(claim, subjectId) ||
								seen.has(claim.claimId)
							) {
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
								...(subjectId !== undefined ? { subjectId } : {}),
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
							...(subjectId !== undefined ? { subjectId } : {}),
							...(leaseTokens.length > 0 ? { leaseTokens } : {}),
							...(epoch !== undefined ? { epoch } : {}),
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
		if (
			input.allowOverwrite !== undefined &&
			typeof input.allowOverwrite !== "boolean"
		) {
			throw new HubValidationError("allowOverwrite must be a boolean");
		}
		if (
			input.structural !== undefined &&
			typeof input.structural !== "boolean"
		) {
			throw new HubValidationError("structural must be a boolean");
		}
		const anchorEditRaw = input.anchorEdit;
		if (
			anchorEditRaw !== undefined &&
			typeof anchorEditRaw !== "boolean" &&
			!Array.isArray(anchorEditRaw) &&
			(anchorEditRaw === null ||
				typeof anchorEditRaw !== "object")
		) {
			throw new HubValidationError(
				"anchorEdit must be a boolean or an object",
			);
		}
		let structural = input.structural === true;
		let anchors = input.anchors;
		if (Array.isArray(anchorEditRaw)) {
			const list = anchorEditRaw as readonly unknown[];
			if (list.some((item) => typeof item !== "string")) {
				throw new HubValidationError(
					"anchorEdit must contain anchor name strings",
				);
			}
			anchors =
				input.anchors !== undefined
					? [...input.anchors, ...(list as readonly string[])]
					: (list as readonly string[]);
		} else if (
			anchorEditRaw !== undefined &&
			typeof anchorEditRaw === "object" &&
			anchorEditRaw !== null
		) {
			const anchorEdit = anchorEditRaw as HubAnchorEditInput;
			if (
				anchorEdit.structural !== undefined &&
				typeof anchorEdit.structural !== "boolean"
			) {
				throw new HubValidationError(
					"anchorEdit.structural must be a boolean",
				);
			}
			if (anchorEdit.structural === true) structural = true;
			if (anchorEdit.anchors !== undefined) {
				anchors =
					input.anchors !== undefined
						? [...input.anchors, ...anchorEdit.anchors]
						: anchorEdit.anchors;
			}
		}
		if (
			input.recordTelemetry !== undefined &&
			typeof input.recordTelemetry !== "boolean"
		) {
			throw new HubValidationError("recordTelemetry must be a boolean");
		}
		const recordTelemetry = input.recordTelemetry !== false;
		const telemetrySurface = input.telemetrySurface ?? "service";
		if (
			telemetrySurface !== "rest" &&
			telemetrySurface !== "mcp" &&
			telemetrySurface !== "service"
		) {
			throw new HubValidationError(
				"telemetrySurface must be one of: rest, mcp, service",
			);
		}
		const requestedScope = parseOptionalScope(input.scope);
		const subjectId = normalizeOptionalSubject(input);
		const leaseTokens = normalizeLeaseTokenInputs(
			input.leaseToken,
			input.leaseTokens,
		);
		normalizeOptionalEpoch(input.epoch);
		let properties = normalizeInputProperties(input.properties, anchors);
		if (structural) {
			properties = ["content"];
		}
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
		} else if (input.path !== undefined || input.toPath !== undefined) {
			if (!space) {
				throw new HubValidationError("space is required when path is provided");
			}
			const rawTargetPath = input.path ?? input.toPath;
			if (typeof rawTargetPath !== "string") {
				throw new HubValidationError("path must be a string");
			}
			relPath = normalizeRelativePath(rawTargetPath);
		} else {
			throw new HubValidationError("absPath or path is required");
		}

		let fromRelPath: string | undefined;
		const rawFromPath = input.fromPath ?? input.from;
		if (rawFromPath !== undefined) {
			if (typeof rawFromPath !== "string") {
				throw new HubValidationError("fromPath must be a string");
			}
			fromRelPath = normalizeRelativePath(rawFromPath);
		} else if (input.fromAbsPath !== undefined) {
			if (typeof input.fromAbsPath !== "string") {
				throw new HubValidationError("fromAbsPath must be a string");
			}
			if (!isAbsolutePathString(input.fromAbsPath)) {
				throw new HubValidationError("fromAbsPath must be an absolute path");
			}
			const relative = this.pathIndex.resolveRelativePath(
				space,
				input.fromAbsPath,
			);
			if (relative === null) {
				throw new PathOutsideSpaceError(
					`Path '${input.fromAbsPath}' is outside space root '${space.rootPath}'`,
				);
			}
			fromRelPath = normalizeRelativePath(relative);
		}

		const effectiveMode = resolveOccupancyMode(
			resolveOccupancyMode(
				this.pathIndex.getEffectiveMode(space),
				this.concurrency.getOccupancyMode(),
			),
			input.mode,
		);
		const spaceKey = this.canonicalSpaceKey(space);
		const caches = createCaches();
		const entries = this.collectOccupancyEntries(space, now.nowIso, caches);
		const targetNode = this.getNode(space, relPath, caches);
		let targetScopeKind: PathOccupancyScope = "node";
		let reportProperties = properties;
		let requiredScopes: Scope[];
		let targets: OverlapTarget[];

		const destinationExists =
			targetNode !== null && targetNode.kind !== "pending";
		const destinationHasLease = entries.some(
			(entry) => entry.path === relPath,
		);
		const overwrite = destinationExists || destinationHasLease;

		if (input.op === "move" && fromRelPath !== undefined) {
			if (overwrite && input.allowOverwrite !== true) {
				return this.buildCheckDenial({
					space,
					path: relPath,
					op: input.op,
					reason: "OVERWRITE_NOT_ALLOWED",
					mode: effectiveMode,
					properties: reportProperties,
					requiredScopes: [],
					recordTelemetry,
					telemetrySurface,
				});
			}
			const moveScopes = buildMoveWriteScopes({
				space: spaceKey,
				fromPath: fromRelPath,
				toPath: relPath,
				destinationExists,
				destinationHasPendingLease: destinationHasLease,
				allowOverwrite: input.allowOverwrite === true,
			});
			requiredScopes = moveScopes.requiredScopes;
			targets = requiredScopes.map((scope) => ({
				holderId: agentId,
				subjectId,
				path: scopePathString(scope),
				scope: scope.depth === "subtree" ? "subtree" : "node",
				canonicalScope: scope,
				properties: facetsToScopeProperties(scope.facets),
			}));
			targetScopeKind =
				moveScopes.target !== undefined ? "subtree" : targetScopeKind;
		} else {
			if (input.op === "move" && overwrite && input.allowOverwrite !== true) {
				return this.buildCheckDenial({
					space,
					path: relPath,
					op: input.op,
					reason: "OVERWRITE_NOT_ALLOWED",
					mode: effectiveMode,
					properties: reportProperties,
					requiredScopes: [],
					recordTelemetry,
					telemetrySurface,
				});
			}
			if (requestedScope !== undefined) {
				targetScopeKind = resolveOccupancyScope(targetNode, requestedScope);
			} else if (targetNode?.kind === "dir") {
				targetScopeKind = "subtree";
			} else if (
				(input.op === "delete" || input.op === "move") &&
				this.hasIndexedDescendants(space.tableId, relPath)
			) {
				targetScopeKind = "subtree";
			}
			const moveOverwriteTarget =
				input.op === "move" &&
				overwrite &&
				input.allowOverwrite === true;
			if (moveOverwriteTarget) {
				targetScopeKind = "subtree";
			}
			if (structural) {
				reportProperties = ["content"];
				const requiredScope = normalizeScope({
					space: spaceKey,
					path: pathSegments(relPath),
					depth:
						targetScopeKind === "subtree" ? "subtree" : "self",
					facets:
						targetScopeKind === "subtree"
							? WILDCARD_FACET
							: ["content"],
				});
				const overlapScope = createCanonicalScope(
					spaceKey,
					relPath,
					targetScopeKind,
					[WILDCARD_PROPERTY],
					true,
				);
				requiredScopes = [requiredScope];
				targets = [
					{
						holderId: agentId,
						subjectId,
						path: relPath,
						scope: targetScopeKind,
						canonicalScope: overlapScope,
						properties: facetsToScopeProperties(overlapScope.facets),
					},
				];
			} else if (moveOverwriteTarget) {
				const overwriteScope = createCanonicalScope(
					spaceKey,
					relPath,
					"subtree",
					[WILDCARD_PROPERTY],
					true,
				);
				requiredScopes = [overwriteScope];
				targets = [
					{
						holderId: agentId,
						subjectId,
						path: relPath,
						scope: "subtree",
						canonicalScope: overwriteScope,
						properties: [WILDCARD_PROPERTY],
					},
				];
			} else {
				const canonicalScope = createCanonicalScope(
					spaceKey,
					relPath,
					targetScopeKind,
					properties,
					true,
				);
				requiredScopes = [canonicalScope];
				targets = [
					{
						holderId: agentId,
						subjectId,
						path: relPath,
						scope: targetScopeKind,
						canonicalScope,
						properties,
					},
				];
			}
		}

		if (leaseTokens.length > 0) {
			const verification = this.verifyCheckTokens({
				tokens: leaseTokens,
				nowIso: now.nowIso,
				agentId,
				subjectId,
				requiredScopes,
			});
			if (!verification.valid) {
				const reason: HubCheckReason =
					verification.reason === "coverage"
						? "LEASE_REQUIRED"
						: "LEASE_TOKEN_INVALID";
				const leaseTokenError: HubLeaseTokenError | undefined =
					verification.reason === "coverage"
						? undefined
						: {
								reason: verification.reason,
								claimId: verification.token.claimId,
								epoch: verification.token.epoch,
								message: verification.message,
							};
				const report: PathOccupancyReport = {
					...buildOccupancyReport({
						mode: effectiveMode,
						dryRun: true,
						properties: reportProperties,
						violations: [],
						allowed: false,
					}),
					decision: "deny",
					reason,
					...(leaseTokenError !== undefined ? { leaseTokenError } : {}),
					...(verification.reason === "coverage" &&
					verification.uncoveredScopes !== undefined
						? { uncoveredScopes: verification.uncoveredScopes }
						: {}),
					violations: [],
				};
				const telemetryEvent: HubCheckDecisionTelemetry = {
					decision: "deny",
					op: input.op,
					mode: effectiveMode,
					reason:
						reason === "LEASE_REQUIRED"
							? "LEASE_REQUIRED"
							: "OCCUPANCY_CONFLICT",
					surface: telemetrySurface,
				};
				if (recordTelemetry) {
					this.telemetry?.onCheckDecision?.("deny", telemetryEvent);
					this.telemetry?.onCheck?.(telemetryEvent);
				}
				return {
					space,
					path: relPath,
					op: input.op,
					decision: "deny",
					reason,
					...(leaseTokenError !== undefined ? { leaseTokenError } : {}),
					requiredScopes,
					report,
				};
			}
		}

		const violations = this.findOverlaps(targets, entries);
		const hasOwnCoverage = this.hasOwnCoveringScopes(
			entries,
			agentId,
			subjectId,
			requiredScopes,
		);
		const structuralLeaseRequired =
			structural && violations.length === 0 && !hasOwnCoverage;
		const leaseRequired =
			violations.length === 0 &&
			!hasOwnCoverage &&
			(structuralLeaseRequired ||
				(effectiveMode === "enforce" && space.requireLease === true));
		let finalViolations = violations;
		if (leaseRequired) {
			finalViolations = [
				{
					kind: "workspace-claim",
					tableId: space.tableId,
					nodeId: targetNode?.id ?? "",
					holderId: "lease-required",
					holderClaimId: null,
					holderPlanId: null,
					path: relPath,
					requestedPath: relPath,
					scope: targetScopeKind,
					overlappingProperties: reportProperties,
					notice: structuralLeaseRequired
						? "Structural edit requires a content or wildcard lease"
						: "Space requires an active lease before writing",
					expiresAt: "",
				},
			];
		}
		const decision: HubCheckDecision =
			finalViolations.length === 0
				? "allow"
				: leaseRequired
					? structuralLeaseRequired || effectiveMode === "enforce"
						? "deny"
						: "warn"
					: effectiveMode === "advisory"
						? "warn"
						: "deny";
		const reason: HubCheckTelemetryReason = leaseRequired
			? "LEASE_REQUIRED"
			: finalViolations.length > 0
				? "OCCUPANCY_CONFLICT"
				: "NONE";
		const telemetryEvent: HubCheckDecisionTelemetry = {
			decision,
			op: input.op,
			mode: effectiveMode,
			reason,
			surface: telemetrySurface,
		};
		if (recordTelemetry) {
			this.telemetry?.onCheckDecision?.(decision, telemetryEvent);
			this.telemetry?.onCheck?.(telemetryEvent);
		}
		const report = buildOccupancyReport({
			mode: effectiveMode,
			dryRun: true,
			properties: reportProperties,
			violations: finalViolations,
			allowed: decision !== "deny",
		});
		return {
			space,
			path: relPath,
			op: input.op,
			decision,
			...(leaseRequired ? { reason: "LEASE_REQUIRED" as const } : {}),
			requiredScopes,
			report: {
				...report,
				decision,
				...(leaseRequired ? { reason: "LEASE_REQUIRED" as const } : {}),
				violations: finalViolations,
			},
		};
	}

	private buildCheckDenial(params: {
		space: HubSpaceRecord;
		path: string;
		op: HubCheckOp;
		reason: HubCheckReason;
		mode: OccupancyMode;
		properties: readonly string[];
		requiredScopes: Scope[];
		recordTelemetry: boolean;
		telemetrySurface: HubCheckTelemetrySurface;
	}): HubCheckResult {
		const telemetryEvent: HubCheckDecisionTelemetry = {
			decision: "deny",
			op: params.op,
			mode: params.mode,
			reason: "OCCUPANCY_CONFLICT",
			surface: params.telemetrySurface,
		};
		if (params.recordTelemetry) {
			this.telemetry?.onCheckDecision?.("deny", telemetryEvent);
			this.telemetry?.onCheck?.(telemetryEvent);
		}
		const report: PathOccupancyReport = {
			...buildOccupancyReport({
				mode: params.mode,
				dryRun: true,
				properties: [...params.properties],
				violations: [],
				allowed: false,
			}),
			decision: "deny",
			reason: params.reason,
			violations: [],
		};
		return {
			space: params.space,
			path: params.path,
			op: params.op,
			decision: "deny",
			reason: params.reason,
			requiredScopes: params.requiredScopes,
			report,
		};
	}

	private hasOwnCoveringScopes(
		entries: readonly OccupancyEntry[],
		agentId: string,
		subjectId: string | null | undefined,
		requiredScopes: readonly Scope[],
	): boolean {
		const ownEntries = entries.filter(
			(entry) =>
				entry.holderId === agentId &&
				holderSubjectMatches(entry.holderSubjectId, subjectId),
		);
		return requiredScopes.every((scope) => {
			if (ownEntries.some((entry) => covers(entry.canonicalScope, scope))) {
				return true;
			}
			if (
				scope.depth === "self" &&
				scope.facets !== WILDCARD_FACET &&
				scope.facets.length > 0
			) {
				return scope.facets.every((facet) =>
					ownEntries.some((entry) =>
						covers(entry.canonicalScope, { ...scope, facets: [facet] }),
					),
				);
			}
			return false;
		});
	}

	/** Lists live anchor-scoped (non-wildcard) claims on one space path. */
	listActiveAnchorClaims(
		spaceInput: HubSpaceRecord | string,
		relPath: string,
		options: { nowIso?: string } = {},
	): WorkspaceClaimRecord[] {
		const space = this.resolveSpace(spaceInput);
		const normalized = normalizeRelativePath(relPath);
		const now = resolveNow(options.nowIso);
		const node = this.pathIndex.getNodeByPath(space.tableId, normalized);
		if (!node) return [];
		const seen = new Set<string>();
		const claims: WorkspaceClaimRecord[] = [];
		for (const claim of this.listSpaceClaims(space, {
			includeReleased: false,
			nowIso: now.nowIso,
		})) {
			if (claim.nodeId !== node.id) continue;
			const properties = normalizePropertyScope(claim.properties);
			if (
				properties.length === 0 ||
				properties.includes(WILDCARD_PROPERTY)
			) {
				continue;
			}
			if (seen.has(claim.claimId)) continue;
			seen.add(claim.claimId);
			claims.push(claim);
		}
		return claims;
	}

	hasActiveAnchorClaims(
		spaceInput: HubSpaceRecord | string,
		relPath: string,
		options: { nowIso?: string } = {},
	): boolean {
		return (
			this.listActiveAnchorClaims(spaceInput, relPath, options).length > 0
		);
	}

	/**
	 * Reconciles anchor-scoped claims on `relPath` with the anchors extracted
	 * after a file change. A disappeared anchor migrates to a newly appeared
	 * anchor only on a unique 1:1 non-empty content-hash match that is not
	 * claimed by any other active claim; every other case keeps the old anchor
	 * and records it in `metadata.missingAnchors`.
	 */
	reconcileAnchors(
		spaceInput: HubSpaceRecord | string,
		relPath: string,
		nextAnchors: readonly (ExtractedAnchor | { name: string; contentHash: string })[],
		options: ReconcileAnchorsOptions = {},
	): HubReconcileAnchorsResult {
		const space = this.resolveSpace(spaceInput);
		const normalized = normalizeRelativePath(relPath);
		const now = resolveNow(options.nowIso);
		if (!Array.isArray(nextAnchors)) {
			throw new HubValidationError("anchors must be an array");
		}
		const nextByName = new Map<
			string,
			{ name: string; contentHash: string }
		>();
		for (const rawAnchor of nextAnchors) {
			if (
				!rawAnchor ||
				typeof rawAnchor !== "object" ||
				typeof rawAnchor.name !== "string"
			) {
				continue;
			}
			const name = normalizeAnchorName(rawAnchor.name);
			if (name.length === 0 || name === WILDCARD_PROPERTY) continue;
			const contentHash =
				typeof rawAnchor.contentHash === "string"
					? rawAnchor.contentHash
					: "";
			if (!nextByName.has(name)) {
				nextByName.set(name, { name, contentHash });
			}
		}
		const activeClaims = this.listActiveAnchorClaims(space, normalized, {
			nowIso: now.nowIso,
		}).sort((left, right) => compareStrings(left.claimId, right.claimId));
		if (activeClaims.length === 0) {
			this.telemetry?.onAnchorReconcile?.({
				kept: 0,
				renamed: 0,
				missing: 0,
			});
			return {
				space,
				path: normalized,
				claims: [],
				renamedAnchors: [],
				missingAnchors: [],
				updatedClaimIds: [],
			};
		}

		interface ClaimState {
			claim: WorkspaceClaimRecord;
			oldProperties: string[];
			metadata: Record<string, unknown>;
			snapshots: Record<string, string>;
		}
		const states: ClaimState[] = activeClaims.map((claim) => ({
			claim,
			oldProperties: normalizePropertyScope(claim.properties),
			metadata: claim.metadata ? { ...claim.metadata } : {},
			snapshots: readAnchorSnapshots(claim.metadata?.anchorSnapshots),
		}));
		const oldClaimedNames = new Set<string>();
		for (const state of states) {
			for (const name of state.oldProperties) oldClaimedNames.add(name);
		}
		const node = this.pathIndex.getNodeByPath(space.tableId, normalized);
		let wholeFileOccupied = false;
		if (node) {
			for (const claim of this.listSpaceClaims(space, {
				includeReleased: false,
				nowIso: now.nowIso,
			})) {
				if (claim.nodeId !== node.id) continue;
				if (
					normalizePropertyScope(claim.properties).includes(
						WILDCARD_PROPERTY,
					)
				) {
					wholeFileOccupied = true;
					break;
				}
			}
			if (!wholeFileOccupied) {
				for (const lock of this.listSpaceLocks(space, now.nowIso)) {
					if (lock.nodeId === node.id) {
						wholeFileOccupied = true;
						break;
					}
				}
			}
		}

		interface DisappearedEntry {
			stateIndex: number;
			anchorName: string;
			snapshotHash: string;
			candidates: string[];
		}
		const disappeared: DisappearedEntry[] = [];
		for (let stateIndex = 0; stateIndex < states.length; stateIndex += 1) {
			const state = states[stateIndex];
			if (!state) continue;
			for (const anchorName of state.oldProperties) {
				if (nextByName.has(anchorName)) continue;
				const snapshotHash = state.snapshots[anchorName] ?? "";
				const candidates: string[] = [];
				if (!wholeFileOccupied && snapshotHash.length > 0) {
					for (const [candidateName, candidate] of nextByName) {
						if (oldClaimedNames.has(candidateName)) continue;
						if (candidate.contentHash.length === 0) continue;
						if (candidate.contentHash === snapshotHash) {
							candidates.push(candidateName);
						}
					}
				}
				disappeared.push({
					stateIndex,
					anchorName,
					snapshotHash,
					candidates,
				});
			}
		}

		const uniqueCandidateCounts = new Map<string, number>();
		for (const entry of disappeared) {
			if (entry.candidates.length !== 1) continue;
			const target = entry.candidates[0];
			if (target === undefined) continue;
			uniqueCandidateCounts.set(
				target,
				(uniqueCandidateCounts.get(target) ?? 0) + 1,
			);
		}
		const migrationByStateAnchor = new Map<string, string>();
		for (const entry of disappeared) {
			if (entry.candidates.length !== 1) continue;
			const target = entry.candidates[0];
			if (target === undefined) continue;
			if ((uniqueCandidateCounts.get(target) ?? 0) !== 1) continue;
			migrationByStateAnchor.set(
				`${entry.stateIndex}\0${entry.anchorName}`,
				target,
			);
		}

		let keptCount = 0;
		let renamedCount = 0;
		let missingCount = 0;
		const result = this.events.atomically(() =>
			this.db.transaction(() => {
				const renamedAnchors: AnchorRenameRecord[] = [];
				const missingAnchors: AnchorMissingRecord[] = [];
				const updatedClaimIds: string[] = [];
				const resultingClaims: WorkspaceClaimRecord[] = [];

				for (
					let stateIndex = 0;
					stateIndex < states.length;
					stateIndex += 1
				) {
					const state = states[stateIndex];
					if (!state) continue;
					const nextProperties: string[] = [];
					const seenProperties = new Set<string>();
					const nextSnapshots: Record<string, string> = {};
					const newRenames: Array<{
						from: string;
						to: string;
						reason: "content-hash-match";
					}> = [];
					const missing: string[] = [];

					for (const anchorName of state.oldProperties) {
						const migratedTo = migrationByStateAnchor.get(
							`${stateIndex}\0${anchorName}`,
						);
						if (migratedTo !== undefined) {
							renamedCount += 1;
							if (!seenProperties.has(migratedTo)) {
								seenProperties.add(migratedTo);
								nextProperties.push(migratedTo);
							}
							nextSnapshots[migratedTo] =
								nextByName.get(migratedTo)?.contentHash ?? "";
							newRenames.push({
								from: anchorName,
								to: migratedTo,
								reason: "content-hash-match",
							});
							continue;
						}
						if (nextByName.has(anchorName)) {
							keptCount += 1;
							if (!seenProperties.has(anchorName)) {
								seenProperties.add(anchorName);
								nextProperties.push(anchorName);
							}
							nextSnapshots[anchorName] =
								nextByName.get(anchorName)?.contentHash ?? "";
							continue;
						}
						if (!seenProperties.has(anchorName)) {
							seenProperties.add(anchorName);
							nextProperties.push(anchorName);
						}
						missingCount += 1;
						nextSnapshots[anchorName] =
							state.snapshots[anchorName] ?? "";
						missing.push(anchorName);
					}

					const sortedProperties = normalizePropertyScope(nextProperties);
					const oldSnapshotsForProperties: Record<string, string> = {};
					for (const anchorName of state.oldProperties) {
						if (
							Object.hasOwn(state.snapshots, anchorName)
						) {
							oldSnapshotsForProperties[anchorName] =
								state.snapshots[anchorName] ?? "";
						}
					}
					const propertiesChanged = !sameStringList(
						state.oldProperties,
						sortedProperties,
					);
					const snapshotsChanged = !sameSnapshotRecord(
						oldSnapshotsForProperties,
						nextSnapshots,
						state.oldProperties,
						nextProperties,
					);
					const existingRenames = readRenamedAnchors(
						state.metadata.renamedAnchors,
					);
					const mergedRenames = [...existingRenames];
					let addedRename = false;
					for (const rename of newRenames) {
						const alreadyRecorded = mergedRenames.some(
							(existing) =>
								existing.from === rename.from &&
								existing.to === rename.to &&
								existing.reason === rename.reason,
						);
						if (alreadyRecorded) continue;
						mergedRenames.push(rename);
						addedRename = true;
					}
					const existingMissing = readMissingAnchors(
						state.metadata.missingAnchors,
					);
					const missingChanged = !sameStringList(
						[...existingMissing].sort(),
						[...missing].sort(),
					);

					if (
						propertiesChanged ||
						snapshotsChanged ||
						addedRename ||
						missingChanged
					) {
						const nextMetadata: Record<string, unknown> = {
							...state.metadata,
						};
						if (mergedRenames.length > 0) {
							nextMetadata.renamedAnchors = mergedRenames;
						} else {
							delete nextMetadata.renamedAnchors;
						}
						if (missing.length > 0) {
							nextMetadata.missingAnchors = missing;
						} else {
							delete nextMetadata.missingAnchors;
						}
						nextMetadata.anchorSnapshots = nextSnapshots;
						const metadataJson =
							Object.keys(nextMetadata).length > 0
								? JSON.stringify(nextMetadata)
								: null;
						const facetsJson = sortedProperties.includes(
							WILDCARD_PROPERTY,
						)
							? JSON.stringify(WILDCARD_PROPERTY)
							: JSON.stringify(sortedProperties);
						this.db.run(
							`UPDATE leases
							 SET facets_json = ?, metadata_json = ?, updated_at = ?
							 WHERE lease_id = ? AND kind = 'claim'`,
							[
								facetsJson,
								metadataJson,
								now.nowIso,
								state.claim.claimId,
							],
						);
						const registerRow = this.db
							.query<{ value_json: string | null }, [string, string, string, string]>(
								`SELECT value_json FROM agent_crdt_intents
								 WHERE table_id = ? AND node_id = ? AND agent_id = ? AND plan_id = ?`,
							)
							.get(
								state.claim.tableId,
								state.claim.nodeId,
								state.claim.agentId,
								state.claim.planId,
							);
						if (registerRow) {
							let existingValue: Record<string, unknown> = {};
							if (
								typeof registerRow.value_json === "string" &&
								registerRow.value_json.length > 0
							) {
								try {
									const parsed = JSON.parse(
										registerRow.value_json,
									) as unknown;
									if (
										parsed &&
										typeof parsed === "object" &&
										!Array.isArray(parsed)
									) {
										existingValue = parsed as Record<string, unknown>;
									}
								} catch {
									existingValue = {};
								}
							}
							const nextValue = {
								...existingValue,
								...nextMetadata,
								claimId: state.claim.claimId,
							};
							this.db.run(
								`UPDATE agent_crdt_intents
								 SET target_properties_json = ?, value_json = ?
								 WHERE table_id = ? AND node_id = ? AND agent_id = ? AND plan_id = ?`,
								[
									JSON.stringify(sortedProperties),
									JSON.stringify(nextValue),
									state.claim.tableId,
									state.claim.nodeId,
									state.claim.agentId,
									state.claim.planId,
								],
							);
						}
						const expiresMs = Date.parse(state.claim.expiresAt);
						const remainingTtlMs = Number.isFinite(expiresMs)
							? Math.max(1, expiresMs - now.nowMs)
							: DEFAULT_CLAIM_TTL_MS;
						const updated = this.workspace.heartbeatClaim({
							claimId: state.claim.claimId,
							agentId: state.claim.agentId,
							ttlMs: remainingTtlMs,
							nowIso: now.nowIso,
						});
						resultingClaims.push(updated);
						updatedClaimIds.push(state.claim.claimId);
					} else {
						resultingClaims.push(state.claim);
					}
					for (const rename of newRenames) {
						renamedAnchors.push({
							claimId: state.claim.claimId,
							from: rename.from,
							to: rename.to,
							reason: rename.reason,
						});
					}
					if (missing.length > 0) {
						missingAnchors.push({
							claimId: state.claim.claimId,
							anchors: missing,
						});
					}
				}

				return {
					space,
					path: normalized,
					claims: resultingClaims,
					renamedAnchors,
					missingAnchors,
					updatedClaimIds,
				};
			})(),
		);
		this.telemetry?.onAnchorReconcile?.({
			kept: keptCount,
			renamed: renamedCount,
			missing: missingCount,
		});
		return result;
	}

	/**
	 * Counts live workspace claims, planned intents, and row locks across every
	 * registered hub space for live operational gauges.
	 */
	getActiveCounts(
		nowIso?: string,
	): { claims: number; plans: number; locks: number } {
		const now = resolveNow(nowIso);
		const spaces = this.pathIndex.listSpaces();
		const claimIds = new Set<string>();
		const planKeys = new Set<string>();
		const lockKeys = new Set<string>();
		for (const space of spaces) {
			for (const claim of this.listSpaceClaims(space, {
				includeReleased: false,
				nowIso: now.nowIso,
			})) {
				claimIds.add(claim.claimId);
			}
			for (const register of this.listSpacePlannedRegisters(
				space,
				now.nowMs,
			)) {
				planKeys.add(
					`${register.tableId}\0${register.nodeId}\0${register.agentId}\0${register.planId}`,
				);
			}
			for (const lock of this.listSpaceLocks(space, now.nowIso)) {
				lockKeys.add(`${lock.tableId}\0${lock.nodeId}`);
			}
		}
		return {
			claims: claimIds.size,
			plans: planKeys.size,
			locks: lockKeys.size,
		};
	}

	/**
	 * Builds the additive occupancy/plan rollup for a hub tree query by reusing
	 * {@link context}. `claims`, `plans`, and `locks` list the live occupancies
	 * relevant to the requested subtree; `nodes` holds per-path direct and
	 * subtree counts keyed by space-relative path.
	 */
	treeOccupancy(input: {
		space: HubSpaceRecord | string;
		path?: string;
		nodePaths?: readonly string[];
		nowIso?: string;
	}): PathTreeOccupancySummary {
		const space = this.resolveSpace(input.space);
		const targetPath = normalizeRelativePath(input.path ?? "");
		const now = resolveNow(input.nowIso);
		const contextResult = this.context({
			space,
			path: targetPath,
			handoffLimit: 0,
			nowIso: now.nowIso,
		});
		const caches = createCaches();
		const claimPaths: string[] = [];
		for (const claim of contextResult.activeClaims) {
			const described = this.describeClaim(space, claim, caches);
			if (described) claimPaths.push(described.path);
		}
		const planPaths: string[] = [];
		for (const plan of contextResult.plannedIntents) {
			const described = this.describePlan(space, plan, caches);
			if (described) planPaths.push(described.path);
		}
		const lockPaths: string[] = [];
		for (const lock of contextResult.activeLocks) {
			const path = this.resolveNodePath(space, lock.nodeId, caches);
			if (path !== null) lockPaths.push(path);
		}
		const nodePathSet = new Set<string>();
		for (const rawNodePath of input.nodePaths ?? []) {
			try {
				nodePathSet.add(normalizeRelativePath(rawNodePath));
			} catch {
				// Ignore malformed node paths.
			}
		}
		interface OccupancyCounts {
			claims: number;
			plans: number;
			locks: number;
		}
		const directCounts = new Map<string, OccupancyCounts>();
		const bumpDirect = (
			path: string,
			key: keyof OccupancyCounts,
		): void => {
			nodePathSet.add(path);
			const counts = directCounts.get(path) ?? {
				claims: 0,
				plans: 0,
				locks: 0,
			};
			counts[key] += 1;
			directCounts.set(path, counts);
		};
		for (const path of claimPaths) bumpDirect(path, "claims");
		for (const path of planPaths) bumpDirect(path, "plans");
		for (const path of lockPaths) bumpDirect(path, "locks");
		const subtreeCounts = new Map<string, OccupancyCounts>();
		for (const [path, counts] of directCounts) {
			let current: string | null = path;
			while (current !== null) {
				const bucket = subtreeCounts.get(current) ?? {
					claims: 0,
					plans: 0,
					locks: 0,
				};
				bucket.claims += counts.claims;
				bucket.plans += counts.plans;
				bucket.locks += counts.locks;
				subtreeCounts.set(current, bucket);
				if (current === "") {
					current = null;
				} else {
					const slash = current.lastIndexOf("/");
					current = slash < 0 ? "" : current.slice(0, slash);
				}
			}
		}
		if (input.path !== undefined) nodePathSet.add(targetPath);
		const nodes: Record<string, PathTreeOccupancyNodeRollup> = {};
		for (const nodePath of nodePathSet) {
			const direct = directCounts.get(nodePath) ?? {
				claims: 0,
				plans: 0,
				locks: 0,
			};
			const subtree = subtreeCounts.get(nodePath) ?? {
				claims: 0,
				plans: 0,
				locks: 0,
			};
			nodes[nodePath] = {
				path: nodePath,
				claimCount: direct.claims,
				planCount: direct.plans,
				lockCount: direct.locks,
				directClaimCount: direct.claims,
				directPlanCount: direct.plans,
				directLockCount: direct.locks,
				subtreeClaimCount: subtree.claims,
				subtreePlanCount: subtree.plans,
				subtreeLockCount: subtree.locks,
			};
		}
		return {
			path: targetPath,
			generatedAt: now.nowIso,
			claims: contextResult.activeClaims,
			plans: contextResult.plannedIntents,
			locks: contextResult.activeLocks,
			claimCount: contextResult.activeClaims.length,
			planCount: contextResult.plannedIntents.length,
			lockCount: contextResult.activeLocks.length,
			nodes,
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
