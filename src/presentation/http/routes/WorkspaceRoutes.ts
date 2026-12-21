import {
	AgentWorkspaceCrdtService,
	WorkspaceClaimConflictError,
	WorkspaceClaimNotFoundError,
	WorkspaceClaimNotOwnedError,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import {
	LeaseRequiredError,
	LeaseTokenInvalidError,
	OccupancyViolationError,
} from "@/application/services/OccupancyPolicy.js";
import {
	ConcurrencyConflictError,
	RowLockConflictError,
	RowLockNotOwnedError,
} from "@/application/services/RowConcurrencyService.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	leaseRequiredPayload,
	leaseTokenInvalidPayload,
	occupancyViolationPayload,
	readOccupancyMode,
	readLeaseTokens,
	resolveRouteAgentId,
} from "@/presentation/http/routes/OccupancyHttp.js";

function jsonResponse(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		},
	});
}

function validationError(message: string): Response {
	return jsonResponse(
		{ success: false, error: message, code: "VALIDATION_ERROR" },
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
	if (error instanceof WorkspaceClaimConflictError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: {
					nodeId: error.nodeId,
					holderClaimId: error.holderClaimId,
					holderAgentId: error.holderAgentId,
					holderPlanId: error.holderPlanId,
					overlappingProperties: error.overlappingProperties,
					holderNotice: error.holderNotice,
					expiresAt: error.expiresAt,
				},
			},
			409,
		);
	}
	if (error instanceof WorkspaceClaimNotOwnedError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: { claimId: error.claimId, agentId: error.agentId },
			},
			409,
		);
	}
	if (error instanceof WorkspaceClaimNotFoundError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: { claimId: error.claimId },
			},
			404,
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
				details: { nodeId: error.nodeId, ownerId: error.ownerId },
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

async function parseJsonObject(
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
): { ok: true; value: string | undefined } | { ok: false } {
	const raw = body.agentId;
	if (raw === undefined || raw === null) {
		return { ok: true, value: undefined };
	}
	if (typeof raw !== "string") {
		return { ok: false };
	}
	const trimmed = raw.trim();
	return { ok: true, value: trimmed.length > 0 ? trimmed : undefined };
}

function readOptionalString(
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

function readOptionalNumber(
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

function readOptionalStringArray(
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

function readOptionalObject(
	body: Record<string, unknown>,
	field: string,
): { ok: true; value: Record<string, unknown> | undefined } | { ok: false } {
	const raw = body[field];
	if (raw === undefined || raw === null) {
		return { ok: true, value: undefined };
	}
	if (typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false };
	}
	return { ok: true, value: raw as Record<string, unknown> };
}

export async function handleWorkspaceRoute(
	request: Request,
	url: URL,
	target: AgentWorkspaceCrdtService | ISqliteDatabase,
): Promise<Response | null> {
	const { pathname } = url;
	if (
		pathname !== "/api/workspace" &&
		!pathname.startsWith("/api/workspace/")
	) {
		return null;
	}

	const service =
		target instanceof AgentWorkspaceCrdtService
			? target
			: new AgentWorkspaceCrdtService(target);
	const method = request.method.toUpperCase();

	try {
		service.ensureSchema();

		if (method === "GET" && pathname === "/api/workspace/context") {
			const tableId = url.searchParams.get("tableId")?.trim() || "";
			if (!tableId) {
				return validationError("tableId query parameter is required.");
			}
			const nodeId = url.searchParams.get("nodeId")?.trim() || undefined;
			const property = url.searchParams.get("property")?.trim() || undefined;
			const handoffLimitRaw = url.searchParams.get("handoffLimit")?.trim();
			let handoffLimit: number | undefined;
			if (handoffLimitRaw) {
				handoffLimit = Number(handoffLimitRaw);
				if (!Number.isInteger(handoffLimit)) {
					return validationError("handoffLimit must be an integer.");
				}
			}
			const context = service.inspectContext({
				tableId,
				nodeId,
				property,
				handoffLimit,
			});
			return jsonResponse({ success: true, data: context });
		}

		if (method === "GET" && pathname === "/api/workspace/claims") {
			const tableId = url.searchParams.get("tableId")?.trim() || undefined;
			const nodeId = url.searchParams.get("nodeId")?.trim() || undefined;
			const includeReleased =
				url.searchParams.get("includeReleased") === "true";
			const claims = service.listClaims({ tableId, nodeId, includeReleased });
			return jsonResponse({ success: true, data: claims });
		}

		if (method === "POST" && pathname === "/api/workspace/plan") {
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be valid JSON object.");
			}
			const tableId = readRequiredString(body, "tableId");
			const nodeId = readRequiredString(body, "nodeId");
			const planId = readRequiredString(body, "planId");
			const agentIdField = readAgentIdField(body);
			if (!agentIdField.ok) {
				return validationError("agentId must be a string.");
			}
			const binding = resolveRouteAgentId(request, agentIdField.value, {
				endpoint: pathname,
				action: "write",
			});
			if (!binding.ok) return binding.response;
			const agentId = binding.agentId;
			if (!tableId || !nodeId || !agentId || !planId) {
				return validationError(
					"tableId, nodeId, agentId, and planId are required.",
				);
			}
			const properties = readOptionalStringArray(body, "properties");
			const ttlMs = readOptionalNumber(body, "ttlMs");
			const notice = readOptionalString(body, "notice");
			const metadata = readOptionalObject(body, "metadata");
			if (!properties.ok || !ttlMs.ok || !notice.ok || !metadata.ok) {
				return validationError(
					"Invalid types for properties, ttlMs, notice, or metadata.",
				);
			}
			const record = service.announcePlan({
				tableId,
				nodeId,
				agentId,
				planId,
				properties: properties.value,
				ttlMs: ttlMs.value,
				notice: notice.value,
				metadata: metadata.value,
			});
			return jsonResponse({ success: true, data: record });
		}

		if (method === "POST" && pathname === "/api/workspace/claim") {
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be valid JSON object.");
			}
			const tableId = readRequiredString(body, "tableId");
			const nodeId = readRequiredString(body, "nodeId");
			const planId = readRequiredString(body, "planId");
			const agentIdField = readAgentIdField(body);
			if (!agentIdField.ok) {
				return validationError("agentId must be a string.");
			}
			const binding = resolveRouteAgentId(request, agentIdField.value, {
				endpoint: pathname,
				action: "write",
			});
			if (!binding.ok) return binding.response;
			const agentId = binding.agentId;
			if (!tableId || !nodeId || !agentId || !planId) {
				return validationError(
					"tableId, nodeId, agentId, and planId are required.",
				);
			}
			const claimId = readOptionalString(body, "claimId");
			const properties = readOptionalStringArray(body, "properties");
			const ttlMs = readOptionalNumber(body, "ttlMs");
			const notice = readOptionalString(body, "notice");
			const metadata = readOptionalObject(body, "metadata");
			if (
				!claimId.ok ||
				!properties.ok ||
				!ttlMs.ok ||
				!notice.ok ||
				!metadata.ok
			) {
				return validationError(
					"Invalid types for claimId, properties, ttlMs, notice, or metadata.",
				);
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const result = service.claimWorkspace({
				claimId: claimId.value,
				tableId,
				nodeId,
				agentId,
				planId,
				properties: properties.value,
				ttlMs: ttlMs.value,
				notice: notice.value,
				metadata: metadata.value,
				leaseTokens: leaseTokens.value,
				subjectId: binding.subjectId,
			});
			return jsonResponse({ success: true, data: result });
		}

		if (method === "POST" && pathname === "/api/workspace/heartbeat") {
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be valid JSON object.");
			}
			const claimId = readRequiredString(body, "claimId");
			const agentIdField = readAgentIdField(body);
			if (!agentIdField.ok) {
				return validationError("agentId must be a string.");
			}
			const binding = resolveRouteAgentId(request, agentIdField.value, {
				endpoint: pathname,
				action: "write",
			});
			if (!binding.ok) return binding.response;
			const agentId = binding.agentId;
			if (!claimId || !agentId) {
				return validationError("claimId and agentId are required.");
			}
			const ttlMs = readOptionalNumber(body, "ttlMs");
			if (!ttlMs.ok) {
				return validationError("ttlMs must be a number.");
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const epoch = readOptionalNumber(body, "epoch");
			if (!epoch.ok) {
				return validationError("epoch must be a number.");
			}
			const claim = service.heartbeatClaim({
				claimId,
				agentId,
				ttlMs: ttlMs.value,
				leaseTokens: leaseTokens.value,
				epoch: epoch.value,
				subjectId: binding.subjectId,
			});
			return jsonResponse({ success: true, data: claim });
		}

		if (method === "POST" && pathname === "/api/workspace/update") {
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be valid JSON object.");
			}
			const claimId = readRequiredString(body, "claimId");
			const agentIdField = readAgentIdField(body);
			if (!agentIdField.ok) {
				return validationError("agentId must be a string.");
			}
			const binding = resolveRouteAgentId(request, agentIdField.value, {
				endpoint: pathname,
				action: "write",
			});
			if (!binding.ok) return binding.response;
			const agentId = binding.agentId;
			if (!claimId || !agentId) {
				return validationError("claimId and agentId are required.");
			}
			const notice = readOptionalString(body, "notice");
			const metadata = readOptionalObject(body, "metadata");
			const expectedVersion = readOptionalNumber(body, "expectedVersion");
			const op = readOptionalString(body, "op");
			const ttlMs = readOptionalNumber(body, "ttlMs");
			if (
				!notice.ok ||
				!metadata.ok ||
				!expectedVersion.ok ||
				!op.ok ||
				!ttlMs.ok
			) {
				return validationError("Invalid field type in workspace update.");
			}
			if (
				body.commitRevision !== undefined &&
				typeof body.commitRevision !== "boolean"
			) {
				return validationError("commitRevision must be a boolean.");
			}
			const occupancy = readOccupancyMode(body);
			if (!occupancy.ok) {
				return validationError(occupancy.error);
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const epoch = readOptionalNumber(body, "epoch");
			if (!epoch.ok) {
				return validationError("epoch must be a number.");
			}
			const result = service.updateWorkspace({
				occupancy: occupancy.value,
				claimId,
				agentId,
				notice: notice.value,
				metadata: metadata.value,
				expectedVersion: expectedVersion.value,
				op: op.value,
				commitRevision: body.commitRevision === true,
				ttlMs: ttlMs.value,
				leaseTokens: leaseTokens.value,
				epoch: epoch.value,
				subjectId: binding.subjectId,
			});
			return jsonResponse({ success: true, data: result });
		}

		if (method === "POST" && pathname === "/api/workspace/complete") {
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be valid JSON object.");
			}
			const claimId = readRequiredString(body, "claimId");
			const handoffSummary = readRequiredString(body, "handoffSummary");
			const agentIdField = readAgentIdField(body);
			if (!agentIdField.ok) {
				return validationError("agentId must be a string.");
			}
			const binding = resolveRouteAgentId(request, agentIdField.value, {
				endpoint: pathname,
				action: "write",
			});
			if (!binding.ok) return binding.response;
			const agentId = binding.agentId;
			if (!claimId || !agentId || !handoffSummary) {
				return validationError(
					"claimId, agentId, and handoffSummary are required.",
				);
			}
			const notice = readOptionalString(body, "notice");
			const updatedProperties = readOptionalStringArray(
				body,
				"updatedProperties",
			);
			const metadata = readOptionalObject(body, "metadata");
			const expectedVersion = readOptionalNumber(body, "expectedVersion");
			if (
				!notice.ok ||
				!updatedProperties.ok ||
				!metadata.ok ||
				!expectedVersion.ok
			) {
				return validationError("Invalid field type in workspace complete.");
			}
			if (
				body.commitRevision !== undefined &&
				typeof body.commitRevision !== "boolean"
			) {
				return validationError("commitRevision must be a boolean.");
			}
			const occupancy = readOccupancyMode(body);
			if (!occupancy.ok) {
				return validationError(occupancy.error);
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const epoch = readOptionalNumber(body, "epoch");
			if (!epoch.ok) {
				return validationError("epoch must be a number.");
			}
			const result = service.completeWorkspace({
				occupancy: occupancy.value,
				claimId,
				agentId,
				handoffSummary,
				notice: notice.value,
				updatedProperties: updatedProperties.value,
				metadata: metadata.value,
				expectedVersion: expectedVersion.value,
				commitRevision: body.commitRevision === true,
				leaseTokens: leaseTokens.value,
				epoch: epoch.value,
				subjectId: binding.subjectId,
			});
			return jsonResponse({ success: true, data: result });
		}

		if (method === "POST" && pathname === "/api/workspace/abort") {
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be valid JSON object.");
			}
			const claimId = readRequiredString(body, "claimId");
			const agentIdField = readAgentIdField(body);
			if (!agentIdField.ok) {
				return validationError("agentId must be a string.");
			}
			const binding = resolveRouteAgentId(request, agentIdField.value, {
				endpoint: pathname,
				action: "write",
			});
			if (!binding.ok) return binding.response;
			const agentId = binding.agentId;
			if (!claimId || !agentId) {
				return validationError("claimId and agentId are required.");
			}
			const reason = readOptionalString(body, "reason");
			if (!reason.ok) {
				return validationError("reason must be a string.");
			}
			const leaseTokens = readLeaseTokens(request, body);
			if (!leaseTokens.ok) {
				return validationError(leaseTokens.error);
			}
			const epoch = readOptionalNumber(body, "epoch");
			if (!epoch.ok) {
				return validationError("epoch must be a number.");
			}
			const result = service.abortWorkspace({
				claimId,
				agentId,
				reason: reason.value,
				leaseTokens: leaseTokens.value,
				epoch: epoch.value,
				subjectId: binding.subjectId,
			});
			return jsonResponse({ success: true, data: result });
		}

		if (method === "GET" && pathname === "/api/workspace/crdt/snapshot") {
			const tableId = url.searchParams.get("tableId")?.trim() || undefined;
			const snapshot = service.exportCrdtSnapshot({ tableId });
			return jsonResponse({ success: true, data: snapshot });
		}

		if (method === "POST" && pathname === "/api/workspace/crdt/merge") {
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be valid JSON object.");
			}
			const result = service.mergeCrdtSnapshot(body);
			return jsonResponse({ success: true, data: result });
		}

		return null;
	} catch (error) {
		return errorResponse(error);
	}
}
