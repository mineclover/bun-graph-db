/**
 * Occupancy policy shared by the row-concurrency layer and the agent workspace.
 *
 * A write declares the properties it touches (its scope). Live occupancy held by
 * someone else over that scope (workspace property claims, whole-node row locks)
 * is reported as violations. The policy mode decides what a violation does:
 * `advisory` lets the write proceed and returns the violations as warnings,
 * `enforce` rejects the write with {@link OccupancyViolationError}.
 */

import {
	normalizeFacets,
	overlappingFacets,
	type Scope,
	WILDCARD_FACET,
} from "@/application/occupancy/core/index.js";
import type { LeaseTokenInvalidReason } from "@/application/occupancy/store/index.js";
import {
	BaseException,
	ErrorCode,
} from "@/shared/exceptions/DomainException.js";

/** The property name that stands for the whole node. */
export const WILDCARD_PROPERTY = WILDCARD_FACET;

export type OccupancyMode = "advisory" | "enforce";

export const OCCUPANCY_MODES: readonly OccupancyMode[] = [
	"advisory",
	"enforce",
];

export const DEFAULT_OCCUPANCY_MODE: OccupancyMode = "advisory";

export function isOccupancyMode(value: unknown): value is OccupancyMode {
	return value === "advisory" || value === "enforce";
}

/**
 * Effective mode of one call. The service mode is a floor: a request may tighten
 * `advisory` to `enforce`, but never relax a service configured to enforce.
 */
export function resolveOccupancyMode(
	floor: OccupancyMode,
	requested: OccupancyMode | undefined,
): OccupancyMode {
	if (requested !== undefined && !isOccupancyMode(requested)) {
		throw new RangeError(
			`occupancy must be one of: ${OCCUPANCY_MODES.join(", ")}`,
		);
	}
	return floor === "enforce" || requested === "enforce"
		? "enforce"
		: "advisory";
}

/** Reads a mode from configuration text such as an environment variable. */
export function parseOccupancyMode(
	raw: string | undefined,
	source: string,
): OccupancyMode {
	const value = raw?.trim();
	if (value === undefined || value.length === 0) {
		return DEFAULT_OCCUPANCY_MODE;
	}
	if (!isOccupancyMode(value)) {
		throw new RangeError(
			`${source} must be one of: ${OCCUPANCY_MODES.join(", ")} (received '${value}')`,
		);
	}
	return value;
}

/**
 * Canonical property scope: trimmed, de-duplicated and sorted; an empty scope or
 * one that names {@link WILDCARD_PROPERTY} collapses to the whole node.
 */
export function normalizePropertyScope(
	properties: readonly unknown[] | undefined,
): string[] {
	if (!properties || properties.length === 0) {
		return [WILDCARD_PROPERTY];
	}
	const cleaned: string[] = [];
	for (const raw of properties) {
		const trimmed = String(raw ?? "").trim();
		if (trimmed.length > 0) {
			cleaned.push(trimmed);
		}
	}
	if (cleaned.length === 0) {
		return [WILDCARD_PROPERTY];
	}
	const normalized = normalizeFacets(cleaned);
	return normalized === WILDCARD_FACET
		? [WILDCARD_PROPERTY]
		: [...normalized];
}

/** Properties two normalized scopes share; the wildcard overlaps everything. */
export function findPropertyOverlap(a: string[], b: string[]): string[] {
	const overlap = new Set(overlappingFacets(a, b));
	if (overlap.size === 0) {
		return [];
	}
	const aWild = a.includes(WILDCARD_PROPERTY);
	const bWild = b.includes(WILDCARD_PROPERTY);
	if (aWild && bWild) {
		return [WILDCARD_PROPERTY];
	}
	// Preserve the legacy order of the non-wildcard side while sharing the
	// protocol wildcard/intersection rules with the occupancy core.
	const ordered = aWild ? b : a;
	return ordered.filter((property) => overlap.has(property));
}

export type OccupancyViolationKind = "workspace-claim" | "row-lock";

export interface OccupancyViolation {
	kind: OccupancyViolationKind;
	tableId: string;
	nodeId: string;
	/** Agent or lock owner holding the occupancy. */
	holderId: string;
	holderClaimId: string | null;
	holderPlanId: string | null;
	/** Part of the write scope the holder occupies. */
	overlappingProperties: string[];
	notice: string | null;
	expiresAt: string;
}

export interface OccupancyScope {
	tableId: string;
	nodeId: string;
	/** Writer identity; occupancy held by the same identity is never a violation. */
	actorId: string | null;
	properties: string[];
	/** Canonical protocol scope for the row/cell being written, when available. */
	scope?: Scope;
	nowIso: string;
}

/** Source of occupancy that lives outside the row-concurrency tables. */
export interface OccupancyInspector {
	findViolations(scope: OccupancyScope): OccupancyViolation[];
}

export interface OccupancyReport {
	mode: OccupancyMode;
	dryRun: boolean;
	/** Whether the write may proceed under `mode`. */
	allowed: boolean;
	properties: string[];
	violations: OccupancyViolation[];
}

/** Additive check/dry-run fields returned when a request presents lease tokens. */
export interface OccupancyCheckReport extends OccupancyReport {
	/** Present on check/dry-run reports that evaluated presented lease tokens. */
	decision?: OccupancyCheckDecision;
	reason?: OccupancyReportReason;
	leaseTokenError?: OccupancyLeaseTokenError;
	/** Write scopes left uncovered by valid presented tokens. */
	uncoveredScopes?: Scope[];
}

export type OccupancyCheckDecision = "allow" | "warn" | "deny";

export type OccupancyReportReason =
	| "NONE"
	| "OCCUPANCY_CONFLICT"
	| "LEASE_REQUIRED"
	| "LEASE_TOKEN_INVALID";

export interface OccupancyLeaseTokenError {
	reason: LeaseTokenInvalidReason;
	claimId: string;
	epoch: number;
	message: string;
}

export function buildOccupancyReport(params: {
	mode: OccupancyMode;
	dryRun: boolean;
	properties: string[];
	violations: OccupancyViolation[];
	allowed?: boolean;
	decision?: OccupancyCheckDecision;
	reason?: OccupancyReportReason;
	leaseTokenError?: OccupancyLeaseTokenError;
	uncoveredScopes?: Scope[];
}): OccupancyReport {
	const report: OccupancyReport = {
		mode: params.mode,
		dryRun: params.dryRun,
		allowed:
			params.allowed ??
			(params.mode === "advisory" || params.violations.length === 0),
		properties: params.properties,
		violations: params.violations,
	};
	const extras = report as OccupancyCheckReport;
	if (params.decision !== undefined) extras.decision = params.decision;
	if (params.reason !== undefined) extras.reason = params.reason;
	if (params.leaseTokenError !== undefined) {
		extras.leaseTokenError = params.leaseTokenError;
	}
	if (params.uncoveredScopes !== undefined) {
		extras.uncoveredScopes = params.uncoveredScopes;
	}
	return report;
}

/** Builds a report that may carry the additive token check fields. */
export function buildOccupancyCheckReport(params: {
	mode: OccupancyMode;
	dryRun: boolean;
	properties: string[];
	violations: OccupancyViolation[];
	allowed?: boolean;
	decision?: OccupancyCheckDecision;
	reason?: OccupancyReportReason;
	leaseTokenError?: OccupancyLeaseTokenError;
	uncoveredScopes?: Scope[];
}): OccupancyCheckReport {
	return buildOccupancyReport(params) as OccupancyCheckReport;
}

export class OccupancyViolationError extends BaseException {
	readonly code = ErrorCode.OCCUPANCY_VIOLATION;
	readonly statusCode = 409;
	readonly report: OccupancyReport;

	constructor(report: OccupancyReport) {
		const holders = report.violations
			.map(
				(v) =>
					`${v.kind} '${v.holderId}' on ${v.nodeId} (${v.overlappingProperties.join(", ")})`,
			)
			.join("; ");
		super(`Write blocked by occupancy policy (enforce): ${holders}`, {
			occupancy: report,
		});
		this.report = report;
	}
}

export interface LeaseTokenInvalidErrorParams {
	reason: LeaseTokenInvalidReason;
	claimId: string;
	epoch: number;
	message?: string;
	details?: Record<string, unknown>;
}

export interface LeaseTokenInvalidDetails extends Record<string, unknown> {
	reason: LeaseTokenInvalidReason;
	claimId: string;
	epoch: number;
}

/** A presented lease fencing token failed verification (409). */
export class LeaseTokenInvalidError extends BaseException {
	readonly code = ErrorCode.LEASE_TOKEN_INVALID;
	readonly statusCode = 409;
	readonly reason: LeaseTokenInvalidReason;
	readonly claimId: string;
	readonly epoch: number;
	readonly details: LeaseTokenInvalidDetails;

	constructor(params: LeaseTokenInvalidErrorParams) {
		const details: LeaseTokenInvalidDetails = {
			...(params.details ?? {}),
			reason: params.reason,
			claimId: params.claimId,
			epoch: params.epoch,
		};
		super(
			params.message ??
				`Lease token '${params.claimId}:${params.epoch}' is invalid: ${params.reason}`,
			details,
		);
		this.name = "LeaseTokenInvalidError";
		this.reason = params.reason;
		this.claimId = params.claimId;
		this.epoch = params.epoch;
		this.details = details;
	}
}

export interface LeaseRequiredErrorParams {
	scopes?: readonly Scope[];
	scope?: Scope;
	message?: string;
	details?: Record<string, unknown>;
}

/** Presented tokens are valid but do not cover the write scope (409). */
export class LeaseRequiredError extends BaseException {
	readonly code = "LEASE_REQUIRED" as unknown as ErrorCode;
	readonly statusCode = 409;
	readonly details: Record<string, unknown>;

	constructor(params: LeaseRequiredErrorParams) {
		const scopes = params.scopes ?? (params.scope ? [params.scope] : []);
		const details: Record<string, unknown> = {
			...(params.details ?? {}),
			...(params.scope !== undefined
				? { scope: params.scope }
				: scopes.length === 1
					? { scope: scopes[0] }
					: {}),
			...(scopes.length > 0 ? { scopes } : {}),
		};
		super(
			params.message ??
				"Presented lease tokens do not cover the write scope",
			details,
		);
		this.name = "LeaseRequiredError";
		this.details = details;
	}
}
