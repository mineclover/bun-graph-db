import type {
	DocumentAuthoringService,
	SaveAuthoringDocumentInput,
} from "@/application/spreadsheets/DocumentAuthoringService.js";
import {
	executeHttpRoute,
	type HttpRouteExecutionOptions,
} from "../aspects/HttpExecutionPipeline.js";

export type DocumentAuthoringRouteOptions = HttpRouteExecutionOptions;

function jsonResponse(
	payload: Record<string, unknown>,
	status = 200,
): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			"Content-Type": "application/json; charset=utf-8",
			"Cache-Control": "no-store",
		},
	});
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

/**
 * Shared HTTP route handler for the Document & Note Authoring Workbench (`/api/author/*`).
 * Routed through {@link executeHttpRoute} for unified error serialization and mutation telemetry hooks.
 */
export async function handleDocumentAuthoringRoute(
	request: Request,
	url: URL,
	authoringService: DocumentAuthoringService,
	options?: DocumentAuthoringRouteOptions,
): Promise<Response | null> {
	const { pathname } = url;
	if (!pathname.startsWith("/api/author")) {
		return null;
	}

	return executeHttpRoute(
		request,
		async (_req, parsedUrl) => {
			const method = request.method.toUpperCase();
			const routePath = parsedUrl.pathname;

			if (method === "GET" && routePath === "/api/author/catalog") {
				const tableIdentifier =
					parsedUrl.searchParams.get("table")?.trim() || undefined;
				const catalog = await authoringService.getCatalog(
					tableIdentifier ? { tableIdentifier } : undefined,
				);
				return jsonResponse({ success: true, data: catalog });
			}

			const itemMatch = /^\/api\/author\/items\/([^/]+)$/.exec(routePath);
			if (method === "GET" && itemMatch?.[1]) {
				const nodeId = decodeURIComponent(itemMatch[1]);
				const detail = await authoringService.getItem(nodeId);
				return jsonResponse({ success: true, data: detail });
			}

			if (method === "POST" && routePath === "/api/author/items") {
				const body = await parseJsonBody(request);
				if (!body) {
					return jsonResponse(
						{ success: false, error: "Request body must be valid JSON object." },
						400,
					);
				}
				const result = await authoringService.saveDocument(
					body as unknown as SaveAuthoringDocumentInput,
				);
				return jsonResponse({ success: true, data: result });
			}

			if (method === "POST" && routePath === "/api/author/keys/allocate") {
				const body = await parseJsonBody(request);
				const tableIdentifier =
					typeof body?.tableIdentifier === "string"
						? body.tableIdentifier.trim()
						: "";
				if (!tableIdentifier) {
					return jsonResponse(
						{ success: false, error: "tableIdentifier is required." },
						400,
					);
				}
				const allocated = await authoringService.allocateKey(tableIdentifier, {
					...(typeof body?.scopeKey === "string"
						? { scopeKey: body.scopeKey }
						: {}),
					...(typeof body?.idempotencyKey === "string"
						? { idempotencyKey: body.idempotencyKey }
						: {}),
				});
				return jsonResponse({ success: true, data: allocated });
			}

			if (method === "POST" && routePath === "/api/author/keys/verify") {
				const body = await parseJsonBody(request);
				const tableIdentifier =
					typeof body?.tableIdentifier === "string"
						? body.tableIdentifier.trim()
						: "";
				const key = typeof body?.key === "string" ? body.key : "";
				if (!tableIdentifier) {
					return jsonResponse(
						{ success: false, error: "tableIdentifier is required." },
						400,
					);
				}
				const verified = await authoringService.verifyKey(tableIdentifier, key);
				return jsonResponse({ success: true, data: verified });
			}

			if (method === "POST" && routePath === "/api/author/sync/xlsx") {
				const body = await parseJsonBody(request);
				const linkMode =
					body?.linkMode === "drive" ||
					body?.linkMode === "local" ||
					body?.linkMode === "auto"
						? body.linkMode
						: "auto";
				const outPath =
					typeof body?.outPath === "string" && body.outPath.trim()
						? body.outPath.trim()
						: undefined;
				const result = await authoringService.exportWorkbook({
					linkMode,
					...(outPath ? { outPath } : {}),
				});
				return jsonResponse({ success: true, data: result });
			}

			if (method === "POST" && routePath === "/api/author/sync/gateway") {
				const body = await parseJsonBody(request);
				const mode =
					body?.mode === "google-sheets" ? "google-sheets" : "xlsx";
				const linkMode =
					body?.linkMode === "drive" ||
					body?.linkMode === "local" ||
					body?.linkMode === "auto"
						? body.linkMode
						: "auto";
				const spreadsheetId =
					typeof body?.spreadsheetId === "string" && body.spreadsheetId.trim()
						? body.spreadsheetId.trim()
						: undefined;
				const xlsxPath =
					typeof body?.xlsxPath === "string" && body.xlsxPath.trim()
						? body.xlsxPath.trim()
						: undefined;
				const result = await authoringService.syncGateway({
					mode,
					linkMode,
					...(spreadsheetId ? { spreadsheetId } : {}),
					...(xlsxPath ? { xlsxPath } : {}),
				});
				return jsonResponse({ success: true, data: result });
			}

			if (method === "POST" && routePath === "/api/author/sync/verify") {
				const body = await parseJsonBody(request);
				const spreadsheetId =
					typeof body?.spreadsheetId === "string" && body.spreadsheetId.trim()
						? body.spreadsheetId.trim()
						: undefined;
				const result = await authoringService.verifyLiveSheet(spreadsheetId);
				return jsonResponse({ success: true, data: result });
			}

			return jsonResponse(
				{
					success: false,
					error: `Unknown authoring route: ${method} ${routePath}`,
				},
				404,
			);
		},
		options,
	);
}
