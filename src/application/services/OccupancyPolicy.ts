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

export function buildOccupancyReport(params: {
	mode: OccupancyMode;
	dryRun: boolean;
	properties: string[];
	violations: OccupancyViolation[];
}): OccupancyReport {
	return {
		...params,
		allowed: params.mode === "advisory" || params.violations.length === 0,
	};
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
