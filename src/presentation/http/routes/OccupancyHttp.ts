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
	isOccupancyMode,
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

/** Writer identity for raw node writes; claims it holds itself never count. */
export const AGENT_ID_HEADER = "X-Agent-Id";
/** Requested mode for raw node writes; can only tighten the service mode. */
export const OCCUPANCY_MODE_HEADER = "X-Occupancy-Mode";
/** URI-encoded JSON summary of the occupancy the request's writes ran into. */
export const OCCUPANCY_REPORT_HEADER = "X-Occupancy-Report";

/** Violations listed in the report header; the rest are only counted. */
const REPORT_HEADER_VIOLATION_LIMIT = 20;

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
	return { ok: true, value: { actorId, occupancy: rawMode, reports: [] } };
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
