/**
 * HTTP helpers shared by the concurrency and workspace routes for the occupancy
 * policy: request fields (`occupancy`, `dryRun`) and the 409 violation payload.
 */

import {
	isOccupancyMode,
	OCCUPANCY_MODES,
	type OccupancyMode,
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
