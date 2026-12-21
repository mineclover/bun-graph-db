import type { McpToolResponse } from "../McpRootToolHandlers.js";
import { LeaseTokenSyntaxError } from "../../../application/occupancy/store/FencingToken.js";
import {
	LeaseRequiredError,
	LeaseTokenInvalidError,
} from "../../../application/services/OccupancyPolicy.js";

export interface McpToolExecutionTelemetry {
	toolName: string;
	serviceName: string;
	status: "ok" | "error" | "unavailable";
	durationMs: number;
	errorCode?: string;
	errorMessage?: string;
}

const DIRECT_MCP_RESPONSE = Symbol("directMcpResponse");

export interface DirectMcpResponseEnvelope {
	readonly [DIRECT_MCP_RESPONSE]: McpToolResponse;
}

/**
 * Allows a governed tool handler to return a pre-built JSON-RPC response
 * (for example, `-32602` parameter validation errors) through the aspect.
 */
export function directMcpResponse(
	response: McpToolResponse,
): DirectMcpResponseEnvelope {
	return { [DIRECT_MCP_RESPONSE]: response };
}

function isDirectMcpResponse(
	value: unknown,
): value is DirectMcpResponseEnvelope {
	return (
		typeof value === "object" &&
		value !== null &&
		DIRECT_MCP_RESPONSE in value
	);
}

function extractErrorCode(error: unknown): string | undefined {
	if (error instanceof LeaseTokenSyntaxError) {
		return "VALIDATION_ERROR";
	}
	if (error instanceof LeaseTokenInvalidError) {
		return "LEASE_TOKEN_INVALID";
	}
	if (error instanceof LeaseRequiredError) {
		return "LEASE_REQUIRED";
	}
	if (error !== null && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (typeof code === "string" && code.length > 0) return code;
	}
	return undefined;
}

const DETAILED_ERROR_CODES = new Set([
	"WORKSPACE_CLAIM_CONFLICT",
	"WORKSPACE_CLAIM_NOT_OWNED",
	"WORKSPACE_CLAIM_NOT_FOUND",
	"ROW_LOCK_CONFLICT",
	"ROW_LOCK_NOT_OWNED",
	"LEASE_TOKEN_INVALID",
	"LEASE_REQUIRED",
	"AGENT_ID_FORBIDDEN",
]);

const DETAIL_FIELDS = [
	"nodeId",
	"holderClaimId",
	"holderAgentId",
	"holderPlanId",
	"overlappingProperties",
	"holderNotice",
	"expiresAt",
	"claimId",
	"agentId",
	"holderOwnerId",
	"ownerId",
	"reason",
	"subjectId",
] as const;

/**
 * Mirrors the structured fields REST returns for conflict/ownership errors so
 * MCP callers can inspect the same `conflicts` and `details` payloads.
 */
function extractStructuredError(
	error: unknown,
	errorCode: string | undefined,
): { conflicts?: unknown; details?: unknown } {
	if (error === null || typeof error !== "object") return {};
	const record = error as Record<string, unknown>;
	const structured: { conflicts?: unknown; details?: unknown } = {};
	if (Array.isArray(record.conflicts)) {
		structured.conflicts = record.conflicts;
	}
	if (record.details !== undefined) {
		structured.details = record.details;
	} else if (errorCode === "LEASE_TOKEN_INVALID" && error instanceof LeaseTokenInvalidError) {
		structured.details = {
			reason: error.reason,
			claimId: error.claimId,
			epoch: error.epoch,
		};
	} else if (errorCode === "LEASE_REQUIRED" && error instanceof LeaseRequiredError) {
		structured.details = error.details;
	} else if (structured.conflicts !== undefined) {
		structured.details = { conflicts: structured.conflicts };
	} else if (
		errorCode !== undefined &&
		DETAILED_ERROR_CODES.has(errorCode)
	) {
		const details: Record<string, unknown> = {};
		for (const field of DETAIL_FIELDS) {
			if (field in record && record[field] !== undefined) {
				details[field] = record[field];
			}
		}
		if (Object.keys(details).length > 0) structured.details = details;
	}
	return structured;
}

export interface ExecuteMcpServiceToolOptions<TService> {
	id: string | number | undefined;
	toolName: string;
	serviceName: string;
	service: TService | undefined | null;
	execute: (service: TService) => Promise<unknown> | unknown;
	onTelemetry?: (event: McpToolExecutionTelemetry) => void;
}

function createTextToolResult(
	id: string | number | undefined,
	payload: unknown,
	isError: boolean,
): McpToolResponse {
	return {
		jsonrpc: "2.0",
		id,
		result: {
			content: [
				{
					type: "text",
					text: JSON.stringify(payload, null, 2),
				},
			],
			isError,
		},
	};
}

/**
 * MCP Service-Tool Around-Advice AOP:
 * 1. Guards missing service injection (`unavailable` -> `isError: true`).
 * 2. Times execution and catches domain/runtime errors into structured MCP `isError: true` envelopes.
 * 3. Emits uniform telemetry events (`ok` | `error` | `unavailable`).
 * 4. Formats standard JSON-RPC MCP text tool responses without duplicating boilerplate per handler.
 */
export async function executeMcpServiceTool<TService>(
	options: ExecuteMcpServiceToolOptions<TService>,
): Promise<McpToolResponse> {
	const startedAt = Date.now();
	const { id, toolName, serviceName, service, execute, onTelemetry } = options;

	if (!service) {
		const message = `${serviceName} is not configured on this MCP server instance`;
		onTelemetry?.({
			toolName,
			serviceName,
			status: "unavailable",
			durationMs: Math.max(0, Date.now() - startedAt),
			errorMessage: message,
		});
		return {
			jsonrpc: "2.0",
			id,
			result: {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							success: false,
							error: message,
						}),
					},
				],
				isError: true,
			},
		};
	}

	try {
		const payload = await execute(service);
		const durationMs = Math.max(0, Date.now() - startedAt);
		if (isDirectMcpResponse(payload)) {
			const direct = payload[DIRECT_MCP_RESPONSE];
			onTelemetry?.({
				toolName,
				serviceName,
				status: direct.error ? "error" : "ok",
				durationMs,
				...(direct.error ? { errorMessage: direct.error.message } : {}),
			});
			return direct;
		}
		onTelemetry?.({
			toolName,
			serviceName,
			status: "ok",
			durationMs,
		});
		return createTextToolResult(id, payload, false);
	} catch (error) {
		const durationMs = Math.max(0, Date.now() - startedAt);
		const errorMessage = error instanceof Error ? error.message : String(error);
		const errorCode = extractErrorCode(error);
		const structured = extractStructuredError(error, errorCode);
		onTelemetry?.({
			toolName,
			serviceName,
			status: "error",
			durationMs,
			...(errorCode ? { errorCode } : {}),
			errorMessage,
		});
		return createTextToolResult(
			id,
			{
				success: false,
				toolName,
				serviceName,
				error: errorMessage,
				...(errorCode ? { code: errorCode } : {}),
				...(structured.conflicts !== undefined
					? { conflicts: structured.conflicts }
					: {}),
				...(structured.details !== undefined
					? { details: structured.details }
					: {}),
			},
			true,
		);
	}
}
