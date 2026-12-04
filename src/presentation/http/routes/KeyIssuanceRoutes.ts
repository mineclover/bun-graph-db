import type { KeyIssuanceService } from "@/application/services/KeyIssuanceService.js";
import type {
	AllocateKeyInput,
	CommitKeyReservationInput,
	ListKeyIssuancesFilter,
	RegisterKeyRuleInput,
	ReserveKeyInput,
	VerifyKeyInput,
	VoidKeyInput,
} from "@/application/services/KeyIssuanceTypes.js";
import type { KeyIssuanceStatus } from "@/domain/services/KeyDesignGovernance.js";
import type { WorkflowArchetype } from "@/domain/services/WorkflowArchetypeGrammar.js";
import { BaseException } from "@/shared/exceptions/DomainException.js";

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

function errorResponse(error: unknown): Response {
	if (error instanceof BaseException) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: error.context,
			},
			error.statusCode,
		);
	}
	return jsonResponse(
		{
			success: false,
			error: error instanceof Error ? error.message : String(error),
		},
		500,
	);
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

export async function handleKeyIssuanceRoute(
	request: Request,
	url: URL,
	keyIssuanceService: KeyIssuanceService,
): Promise<Response | null> {
	const { pathname } = url;
	const method = request.method.toUpperCase();

	try {
		if (method === "GET" && pathname === "/api/keys/rules") {
			const archetype = url.searchParams.get("archetype")?.trim() || undefined;
			const targetTable =
				url.searchParams.get("targetTable")?.trim() || undefined;
			const rules = await keyIssuanceService.listRules({
				...(archetype ? { archetype: archetype as WorkflowArchetype } : {}),
				...(targetTable ? { targetTable } : {}),
			});
			return jsonResponse({ success: true, data: rules });
		}

		if (method === "POST" && pathname === "/api/keys/rules") {
			const body = await parseJsonBody(request);
			if (!body) {
				return jsonResponse(
					{ success: false, error: "Request body must be valid JSON object." },
					400,
				);
			}
			const created = await keyIssuanceService.registerRule(
				body as unknown as RegisterKeyRuleInput,
			);
			return jsonResponse({ success: true, data: created });
		}

		if (method === "POST" && pathname === "/api/keys/allocate") {
			const body = await parseJsonBody(request);
			if (!body) {
				return jsonResponse(
					{ success: false, error: "Request body must be valid JSON object." },
					400,
				);
			}
			const result = await keyIssuanceService.allocateKey(
				body as unknown as AllocateKeyInput,
			);
			return jsonResponse({ success: true, data: result });
		}

		if (method === "POST" && pathname === "/api/keys/reserve") {
			const body = await parseJsonBody(request);
			if (!body) {
				return jsonResponse(
					{ success: false, error: "Request body must be valid JSON object." },
					400,
				);
			}
			const result = await keyIssuanceService.reserveKey(
				body as unknown as ReserveKeyInput,
			);
			return jsonResponse({ success: true, data: result });
		}

		if (method === "POST" && pathname === "/api/keys/commit") {
			const body = await parseJsonBody(request);
			if (!body) {
				return jsonResponse(
					{ success: false, error: "Request body must be valid JSON object." },
					400,
				);
			}
			const record = await keyIssuanceService.commitReservation(
				body as unknown as CommitKeyReservationInput,
			);
			return jsonResponse({ success: true, data: record });
		}

		if (method === "POST" && pathname === "/api/keys/void") {
			const body = await parseJsonBody(request);
			if (!body) {
				return jsonResponse(
					{ success: false, error: "Request body must be valid JSON object." },
					400,
				);
			}
			const record = await keyIssuanceService.voidKey(
				body as unknown as VoidKeyInput,
			);
			return jsonResponse({ success: true, data: record });
		}

		if (method === "POST" && pathname === "/api/keys/verify") {
			const body = await parseJsonBody(request);
			if (!body) {
				return jsonResponse(
					{ success: false, error: "Request body must be valid JSON object." },
					400,
				);
			}
			const result = await keyIssuanceService.verifyKey(
				body as unknown as VerifyKeyInput,
			);
			return jsonResponse({ success: true, data: result });
		}

		if (method === "GET" && pathname === "/api/keys/ledger") {
			const ruleCode = url.searchParams.get("ruleCode")?.trim() || undefined;
			const status = url.searchParams.get("status")?.trim() || undefined;
			const targetTable =
				url.searchParams.get("targetTable")?.trim() || undefined;
			const limitRaw = url.searchParams.get("limit");
			const limit =
				limitRaw && Number.isFinite(Number(limitRaw))
					? Number(limitRaw)
					: undefined;
			const filter: ListKeyIssuancesFilter = {
				...(ruleCode ? { ruleCode } : {}),
				...(status ? { status: status as KeyIssuanceStatus } : {}),
				...(targetTable ? { targetTable } : {}),
				...(limit ? { limit } : {}),
			};
			const records = await keyIssuanceService.listIssuances(filter);
			return jsonResponse({ success: true, data: records });
		}

		if (method === "GET" && pathname === "/api/keys/stats") {
			const ruleCode = url.searchParams.get("ruleCode")?.trim() || undefined;
			const stats = await keyIssuanceService.getIssuanceStats(ruleCode);
			return jsonResponse({ success: true, data: stats });
		}

		return null;
	} catch (error) {
		return errorResponse(error);
	}
}
