import {
	LeaseRequiredError,
	LeaseTokenInvalidError,
	OccupancyViolationError,
} from "@/application/services/OccupancyPolicy.js";
import {
	ConcurrencyConflictError,
	RowConcurrencyService,
	RowLockConflictError,
	RowLockNotOwnedError,
} from "@/application/services/RowConcurrencyService.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	AGENT_ID_HEADER,
	leaseRequiredPayload,
	leaseTokenInvalidPayload,
	occupancyViolationPayload,
	readDryRun,
	readLeaseTokens,
	readOccupancyMode,
	resolveRouteAgentId,
} from "@/presentation/http/routes/OccupancyHttp.js";

const REVISION_PREFIX = "/api/concurrency/revisions/";

function jsonResponse(
	payload: Record<string, unknown>,
	status = 200,
): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		},
	});
}

function validationError(
	message: string,
	details?: Record<string, unknown>,
): Response {
	return jsonResponse(
		{
			success: false,
			error: message,
			code: "VALIDATION_ERROR",
			...(details ? { details } : {}),
		},
		400,
	);
}

function errorResponse(error: unknown): Response {
	if (error instanceof OccupancyViolationError) {
		return jsonResponse(occupancyViolationPayload(error), 409);
	}
	if (error instanceof LeaseTokenInvalidError) {
		return jsonResponse(leaseTokenInvalidPayload(error), 409);
	}
	if (error instanceof LeaseRequiredError) {
		return jsonResponse(leaseRequiredPayload(error), 409);
	}
	if (error instanceof RowLockConflictError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: {
					nodeId: error.nodeId,
					holderOwnerId: error.holderOwnerId,
					expiresAt: error.expiresAt,
				},
			},
			409,
		);
	}
	if (error instanceof RowLockNotOwnedError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: {
					nodeId: error.nodeId,
					ownerId: error.ownerId,
				},
			},
			409,
		);
	}
	if (error instanceof ConcurrencyConflictError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: {
					nodeId: error.nodeId,
					expectedVersion: error.expectedVersion,
					currentVersion: error.currentVersion,
					conflictingProperties: error.conflictingProperties,
				},
			},
			409,
		);
	}
	if (error instanceof RangeError) {
		return validationError(error.message);
	}
	return jsonResponse(
		{
			success: false,
			error: error instanceof Error ? error.message : String(error),
			code: "INTERNAL_ERROR",
		},
		500,
	);
}

function serializeLockRecord<T extends object>(record: T): Record<string, unknown> {
	const source = record as Record<string, unknown>;
	const payload: Record<string, unknown> = { ...source };
	for (const key of ["claimId", "epoch", "leaseToken"]) {
		if (source[key] !== undefined) {
			payload[key] = source[key];
		}
	}
	return payload;
}

async function parseJsonBody(
	request: Request,
): Promise<Record<string, unknown> | null> {
	try {
		const raw = (await request.json()) as unknown;
		if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
			return raw as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
	}
}

function readRequiredString(
	body: Record<string, unknown>,
	field: string,
): string | null {
	const raw = body[field];
	if (typeof raw !== "string") {
		return null;
	}
	const trimmed = raw.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function readAgentIdField(
	body: Record<string, unknown>,
	field: string,
): { ok: true; value: string | undefined } | { ok: false } {
	const raw = body[field];
	if (raw === undefined || raw === null) {
		return { ok: true, value: undefined };
	}
	if (typeof raw !== "string") {
		return { ok: false };
	}
	const trimmed = raw.trim();
	return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

function parseOptionalNumber(
	body: Record<string, unknown>,
	field: string,
): { ok: true; value: number | undefined } | { ok: false } {
	const raw = body[field];
	if (raw === undefined || raw === null) {
		return { ok: true, value: undefined };
	}
	if (typeof raw !== "number") {
		return { ok: false };
	}
	return { ok: true, value: raw };
}

function parseOptionalStringArray(
	body: Record<string, unknown>,
	field: string,
): { ok: true; value: string[] | undefined } | { ok: false } {
	const raw = body[field];
	if (raw === undefined || raw === null) {
		return { ok: true, value: undefined };
	}
	if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
		return { ok: false };
	}
	return { ok: true, value: raw as string[] };
}

function parseOptionalString(
	body: Record<string, unknown>,
	field: string,
): { ok: true; value: string | undefined } | { ok: false } {
	const raw = body[field];
	if (raw === undefined || raw === null) {
		return { ok: true, value: undefined };
	}
	if (typeof raw !== "string") {
		return { ok: false };
	}
	return { ok: true, value: raw };
}

export async function handleConcurrencyRoute(
	request: Request,
	url: URL,
	target: RowConcurrencyService | ISqliteDatabase,
): Promise<Response | null> {
	const { pathname } = url;
	if (
		pathname !== "/api/concurrency" &&
		!pathname.startsWith("/api/concurrency/")
	) {
		return null;
	}

	const service =
		target instanceof RowConcurrencyService
			? target
			: new RowConcurrencyService(target);
	const method = request.method.toUpperCase();

	try {
		service.ensureSchema();

		if (method === "GET" && pathname === "/api/concurrency/locks") {
			const tableId = url.searchParams.get("tableId")?.trim() || undefined;
			const nowIso = url.searchParams.get("nowIso")?.trim() || undefined;
			const locks = service.listActiveLocks({
				...(tableId ? { tableId } : {}),
				...(nowIso ? { nowIso } : {}),
			});
			return jsonResponse({ success: true, data: locks });
		}

		if (method === "POST" && pathname === "/api/concurrency/claim") {
			const body = await parseJsonBody(request);
			if (!body) {
				return validationError(
					"Request body must be valid JSON object.",
				);
			}
			const nodeId = readRequiredString(body, "nodeId");
			const tableId = readRequiredString(body, "tableId");
			const ownerIdField = readAgentIdField(body, "ownerId");
			if (!ownerIdField.ok) {
				return validationError(
					"nodeId, tableId and ownerId are required.",
				);
			}
			const binding = resolveRouteAgentId(request, ownerIdField.value, {
				endpoint: pathname,
				action: "write",
			});
			if (!binding.ok) return binding.response;
			const ownerId = binding.agentId;
			if (!nodeId || !tableId || !ownerId) {
				return validationError(
					"nodeId, tableId and ownerId are required.",
				);
			}
			const ttlField = parseOptionalNumber(body, "ttlMs");
			if (!ttlField.ok) {
				return validationError("ttlMs must be a number.");
			}
			const noteField = parseOptionalString(body, "note");
			if (!noteField.ok) {
				return validationError("note must be a string.");
			}
			const occupancyField = readOccupancyMode(body);
			if (!occupancyField.ok) {
				return validationError(occupancyField.error);
			}
			const dryRunField = readDryRun(body);
			if (!dryRunField.ok) {
				return validationError(dryRunField.error);
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const lock = service.claimLock({
				nodeId,
				tableId,
				ownerId,
				ttlMs: ttlField.value,
				note: noteField.value,
				occupancy: occupancyField.value,
				dryRun: dryRunField.value,
				leaseTokens: leaseTokens.value,
				subjectId: binding.subjectId,
			});
			return jsonResponse({
				success: true,
				data: serializeLockRecord(lock),
			});
		}

		if (method === "POST" && pathname === "/api/concurrency/occupancy") {
			const body = await parseJsonBody(request);
			if (!body) {
				return validationError(
					"Request body must be valid JSON object.",
				);
			}
			const nodeId = readRequiredString(body, "nodeId");
			const tableId = readRequiredString(body, "tableId");
			if (!nodeId || !tableId) {
				return validationError("nodeId and tableId are required.");
			}
			const actorIdField = readAgentIdField(body, "actorId");
			if (!actorIdField.ok) {
				return validationError("actorId must be a string.");
			}
			const propertiesField = parseOptionalStringArray(body, "properties");
			if (!propertiesField.ok) {
				return validationError("properties must be an array of strings.");
			}
			const occupancyField = readOccupancyMode(body);
			if (!occupancyField.ok) {
				return validationError(occupancyField.error);
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const headerActor =
				request.headers.get(AGENT_ID_HEADER)?.trim() || undefined;
			const binding = resolveRouteAgentId(
				request,
				actorIdField.value ?? headerActor,
				{ endpoint: pathname, action: "read" },
			);
			if (!binding.ok) return binding.response;
			const report = service.checkOccupancy({
				nodeId,
				tableId,
				actorId: binding.agentId,
				properties: propertiesField.value,
				occupancy: occupancyField.value,
				leaseTokens: leaseTokens.value,
				subjectId: binding.subjectId,
			});
			return jsonResponse({ success: true, data: report });
		}

		if (method === "POST" && pathname === "/api/concurrency/heartbeat") {
			const body = await parseJsonBody(request);
			if (!body) {
				return validationError(
					"Request body must be valid JSON object.",
				);
			}
			const nodeId = readRequiredString(body, "nodeId");
			const ownerIdField = readAgentIdField(body, "ownerId");
			if (!ownerIdField.ok) {
				return validationError("nodeId and ownerId are required.");
			}
			const binding = resolveRouteAgentId(request, ownerIdField.value, {
				endpoint: pathname,
				action: "write",
			});
			if (!binding.ok) return binding.response;
			const ownerId = binding.agentId;
			if (!nodeId || !ownerId) {
				return validationError("nodeId and ownerId are required.");
			}
			const ttlField = parseOptionalNumber(body, "ttlMs");
			if (!ttlField.ok) {
				return validationError("ttlMs must be a number.");
			}
			const claimIdField = parseOptionalString(body, "claimId");
			if (!claimIdField.ok) {
				return validationError("claimId must be a string.");
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const epochField = parseOptionalNumber(body, "epoch");
			if (!epochField.ok) {
				return validationError("epoch must be a number.");
			}
			const lock = service.heartbeatLock({
				nodeId,
				ownerId,
				ttlMs: ttlField.value,
				claimId: claimIdField.value,
				leaseTokens: leaseTokens.value,
				epoch: epochField.value,
				subjectId: binding.subjectId,
			});
			return jsonResponse({
				success: true,
				data: serializeLockRecord(lock),
			});
		}

		if (method === "POST" && pathname === "/api/concurrency/release") {
			const body = await parseJsonBody(request);
			if (!body) {
				return validationError(
					"Request body must be valid JSON object.",
				);
			}
			const nodeId = readRequiredString(body, "nodeId");
			const ownerIdField = readAgentIdField(body, "ownerId");
			if (!ownerIdField.ok) {
				return validationError("nodeId and ownerId are required.");
			}
			const binding = resolveRouteAgentId(request, ownerIdField.value, {
				endpoint: pathname,
				action: "write",
			});
			if (!binding.ok) return binding.response;
			const ownerId = binding.agentId;
			if (!nodeId || !ownerId) {
				return validationError("nodeId and ownerId are required.");
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const result = service.releaseLock({
				nodeId,
				ownerId,
				leaseTokens: leaseTokens.value,
				subjectId: binding.subjectId,
			});
			return jsonResponse({ success: true, data: result });
		}

		if (method === "GET" && pathname.startsWith(REVISION_PREFIX)) {
			const encodedNodeId = pathname.slice(REVISION_PREFIX.length);
			if (!encodedNodeId || encodedNodeId.includes("/")) {
				return null;
			}
			let nodeId: string;
			try {
				nodeId = decodeURIComponent(encodedNodeId);
			} catch {
				return validationError("Invalid nodeId encoding.");
			}
			const revision = service.getNodeRevision(nodeId);
			if (!revision) {
				return jsonResponse(
					{
						success: false,
						error: `Node revision not found: ${nodeId}`,
						code: "NOT_FOUND",
						details: { nodeId },
					},
					404,
				);
			}
			return jsonResponse({ success: true, data: revision });
		}

		if (method === "GET" && pathname === "/api/concurrency/changes") {
			const tableId = url.searchParams.get("tableId")?.trim() || undefined;
			const sinceSeqRaw = url.searchParams.get("sinceSeq")?.trim();
			const limitRaw = url.searchParams.get("limit")?.trim();
			let sinceSeq: number | undefined;
			let limit: number | undefined;
			if (sinceSeqRaw) {
				sinceSeq = Number(sinceSeqRaw);
				if (!Number.isInteger(sinceSeq)) {
					return validationError("sinceSeq must be an integer.");
				}
			}
			if (limitRaw) {
				limit = Number(limitRaw);
				if (!Number.isInteger(limit)) {
					return validationError("limit must be an integer.");
				}
			}
			const changes = service.listChanges({
				...(tableId ? { tableId } : {}),
				...(sinceSeq !== undefined ? { sinceSeq } : {}),
				...(limit !== undefined ? { limit } : {}),
			});
			return jsonResponse({ success: true, data: changes });
		}

		if (method === "POST" && pathname === "/api/concurrency/commit") {
			const body = await parseJsonBody(request);
			if (!body) {
				return validationError(
					"Request body must be valid JSON object.",
				);
			}
			const nodeId = readRequiredString(body, "nodeId");
			const tableId = readRequiredString(body, "tableId");
			if (!nodeId || !tableId) {
				return validationError("nodeId and tableId are required.");
			}
			const expectedVersionField = parseOptionalNumber(
				body,
				"expectedVersion",
			);
			if (!expectedVersionField.ok) {
				return validationError("expectedVersion must be a number.");
			}
			const actorIdField = readAgentIdField(body, "actorId");
			if (!actorIdField.ok) {
				return validationError("actorId must be a string.");
			}
			const opField = parseOptionalString(body, "op");
			if (!opField.ok) {
				return validationError("op must be a string.");
			}
			const requireLockField = parseOptionalString(
				body,
				"requireLockByOwner",
			);
			if (!requireLockField.ok) {
				return validationError(
					"requireLockByOwner must be a string.",
				);
			}
			let summary: Record<string, unknown> | undefined;
			if (body.summary !== undefined && body.summary !== null) {
				if (
					typeof body.summary !== "object" ||
					Array.isArray(body.summary)
				) {
					return validationError("summary must be a JSON object.");
				}
				summary = body.summary as Record<string, unknown>;
			}
			const propertiesField = parseOptionalStringArray(body, "properties");
			if (!propertiesField.ok) {
				return validationError("properties must be an array of strings.");
			}
			const occupancyField = readOccupancyMode(body);
			if (!occupancyField.ok) {
				return validationError(occupancyField.error);
			}
			const dryRunField = readDryRun(body);
			if (!dryRunField.ok) {
				return validationError(dryRunField.error);
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const headerActor =
				request.headers.get(AGENT_ID_HEADER)?.trim() || undefined;
			const binding = resolveRouteAgentId(
				request,
				actorIdField.value ?? headerActor,
				{ endpoint: pathname, action: "write" },
			);
			if (!binding.ok) return binding.response;
			let requireLockByOwner = requireLockField.value;
			if (
				requireLockByOwner !== undefined &&
				requireLockByOwner.trim().length > 0
			) {
				const lockBinding = resolveRouteAgentId(
					request,
					requireLockByOwner,
					{ endpoint: pathname, action: "write" },
				);
				if (!lockBinding.ok) return lockBinding.response;
				requireLockByOwner = lockBinding.agentId ?? requireLockByOwner.trim();
			}
			const result = service.commitWithVersionCheck({
				nodeId,
				tableId,
				properties: propertiesField.value,
				occupancy: occupancyField.value,
				dryRun: dryRunField.value,
				expectedVersion: expectedVersionField.value,
				actorId: binding.agentId,
				subjectId: binding.subjectId,
				op: opField.value,
				summary,
				requireLockByOwner,
				leaseTokens: leaseTokens.value,
			});
			return jsonResponse({ success: true, data: result });
		}

		return null;
	} catch (error) {
		return errorResponse(error);
	}
}
