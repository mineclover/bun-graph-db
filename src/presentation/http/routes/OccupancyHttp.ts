/**
 * HTTP helpers for the occupancy policy: request fields (`occupancy`, `dryRun`)
 * and the 409 violation payload of the concurrency and workspace routes, and the
 * headers that carry the write context and report of raw node writes.
 */

import {
	mergeReports,
	type NodeWriteContext,
} from "@/application/services/NodeWriteOccupancyGuard.js";
import {
	normalizeLeaseTokenList,
	parseLeaseToken,
	parseLeaseTokenValue,
	type LeaseToken,
} from "@/application/occupancy/store/index.js";
import {
	isOccupancyMode,
	type LeaseRequiredError,
	type LeaseTokenInvalidError,
	OCCUPANCY_MODES,
	type OccupancyMode,
	type OccupancyReport,
	type OccupancyViolationError,
} from "@/application/services/OccupancyPolicy.js";

export type FieldResult<T> =
	| { ok: true; value: T }
	| { ok: false; error: string };

export function readOccupancyMode(
	body: Record<string, unknown>,
): FieldResult<OccupancyMode | undefined> {
	const raw = body.occupancy;
	if (raw === undefined || raw === null) {
		return { ok: true, value: undefined };
	}
	if (!isOccupancyMode(raw)) {
		return {
			ok: false,
			error: `occupancy must be one of: ${OCCUPANCY_MODES.join(", ")}.`,
		};
	}
	return { ok: true, value: raw };
}

export function readDryRun(
	body: Record<string, unknown>,
): FieldResult<boolean> {
	const raw = body.dryRun;
	if (raw === undefined || raw === null) {
		return { ok: true, value: false };
	}
	if (typeof raw !== "boolean") {
		return { ok: false, error: "dryRun must be a boolean." };
	}
	return { ok: true, value: raw };
}

export function occupancyViolationPayload(
	error: OccupancyViolationError,
): Record<string, unknown> {
	return {
		success: false,
		error: error.message,
		code: error.code,
		details: error.report,
	};
}

export function leaseTokenInvalidPayload(
	error: LeaseTokenInvalidError,
): Record<string, unknown> {
	return {
		success: false,
		error: error.message,
		code: error.code,
		details: error.details,
	};
}

export function leaseRequiredPayload(
	error: LeaseRequiredError,
): Record<string, unknown> {
	return {
		success: false,
		error: error.message,
		code: error.code,
		details: error.details,
	};
}

/** Writer identity for raw node writes; claims it holds itself never count. */
export const AGENT_ID_HEADER = "X-Agent-Id";
/** Requested mode for raw node writes; can only tighten the service mode. */
export const OCCUPANCY_MODE_HEADER = "X-Occupancy-Mode";
/** URI-encoded JSON summary of the occupancy the request's writes ran into. */
export const OCCUPANCY_REPORT_HEADER = "X-Occupancy-Report";
/** Lease fencing token header (`<claimId>:<epoch>`; repeated or comma-separated). */
export const LEASE_TOKEN_HEADER = "X-Lease-Token";

/** Violations listed in the report header; the rest are only counted. */
const REPORT_HEADER_VIOLATION_LIMIT = 20;

function readLeaseTokenHeader(
	raw: string | null,
): FieldResult<LeaseToken[]> {
	if (raw === null) return { ok: true, value: [] };
	if (raw.trim().length === 0) return { ok: true, value: [] };
	const tokens: LeaseToken[] = [];
	try {
		for (const segment of raw.split(",")) {
			const part = segment.trim();
			if (part.length === 0) {
				return {
					ok: false,
					error: `${LEASE_TOKEN_HEADER} contains an empty lease token.`,
				};
			}
			tokens.push(parseLeaseToken(part, LEASE_TOKEN_HEADER));
		}
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
	return { ok: true, value: normalizeLeaseTokenList(tokens) };
}

/**
 * Reads all lease tokens presented by a request: `X-Lease-Token` headers
 * (repeated or comma-separated) plus optional structured body
 * `leaseTokens: [{ claimId, epoch }]`, merged as a de-duplicated union.
 */
export function readLeaseTokens(
	request: Request,
	body?: Record<string, unknown> | null,
): FieldResult<LeaseToken[]> {
	const header = readLeaseTokenHeader(
		request.headers.get(LEASE_TOKEN_HEADER),
	);
	if (!header.ok) return header;
	const combined: LeaseToken[] = [...header.value];
	try {
		if (body) {
			const bodyTokens = body.leaseTokens;
			if (bodyTokens !== undefined && bodyTokens !== null) {
				if (!Array.isArray(bodyTokens)) {
					return {
						ok: false,
						error: "leaseTokens must be an array of { claimId, epoch } objects.",
					};
				}
				bodyTokens.forEach((raw, index) => {
					combined.push(
						parseLeaseTokenValue(raw, `leaseTokens[${index}]`),
					);
				});
			}
			if (body.leaseToken !== undefined && body.leaseToken !== null) {
				combined.push(
					parseLeaseTokenValue(body.leaseToken, "leaseToken"),
				);
			}
		}
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}
	return { ok: true, value: normalizeLeaseTokenList(combined) };
}

/** Reads the write context of a request from its occupancy headers. */
export function readNodeWriteContext(
	request: Request,
): FieldResult<NodeWriteContext> {
	const actorId = request.headers.get(AGENT_ID_HEADER)?.trim() || null;
	const rawMode =
		request.headers.get(OCCUPANCY_MODE_HEADER)?.trim() || undefined;
	if (rawMode !== undefined && !isOccupancyMode(rawMode)) {
		return {
			ok: false,
			error: `${OCCUPANCY_MODE_HEADER} must be one of: ${OCCUPANCY_MODES.join(", ")}.`,
		};
	}
	const tokens = readLeaseTokenHeader(
		request.headers.get(LEASE_TOKEN_HEADER),
	);
	if (!tokens.ok) return tokens;
	const context: NodeWriteContext = {
		actorId,
		occupancy: rawMode,
		reports: [],
	};
	if (tokens.value.length > 0) {
		context.leaseTokens = tokens.value;
	}
	return { ok: true, value: context };
}

/**
 * Adds the {@link OCCUPANCY_REPORT_HEADER} when the request's writes ran into
 * occupancy: `allowed: false` if any write was blocked, otherwise the
 * violations are advisory warnings.
 */
export function withOccupancyReport(
	response: Response,
	reports: readonly OccupancyReport[],
): Response {
	if (reports.length === 0) return response;
	const merged = mergeReports(reports);
	const summary = {
		mode: merged.mode,
		allowed: reports.every((report) => report.allowed),
		properties: merged.properties,
		violationCount: merged.violations.length,
		violations: merged.violations.slice(0, REPORT_HEADER_VIOLATION_LIMIT),
	};
	const headers = new Headers(response.headers);
	headers.set(
		OCCUPANCY_REPORT_HEADER,
		encodeURIComponent(JSON.stringify(summary)),
	);
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}
