import type { InformationArchitectureService } from "@/application/services/InformationArchitectureService.js";
import {
	getGraphiForgeCapabilities,
	renderStyledSvgWithGraphiForge,
} from "@/infrastructure/diagrams/GraphiForgeBridge.js";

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

export async function handleDiagramRoute(
	request: Request,
	url: URL,
	iaService: InformationArchitectureService,
): Promise<Response | null> {
	if (request.method === "GET" && url.pathname === "/api/diagrams/themes") {
		const capabilities = await getGraphiForgeCapabilities();
		return jsonResponse({
			success: true,
			data: capabilities,
		});
	}

	if (request.method === "GET" && url.pathname === "/api/diagrams/dot") {
		const mode = url.searchParams.get("mode") === "erd" ? "erd" : "graph";
		const tableIdentifier = url.searchParams.get("table")?.trim() || undefined;
		const focusNodeId = url.searchParams.get("focus")?.trim() || undefined;
		const rankdir = url.searchParams.get("rankdir") === "TB" ? "TB" : "LR";
		const relationTypesRaw = url.searchParams.get("relationTypes")?.trim();
		const relationTypes = relationTypesRaw
			? relationTypesRaw
					.split(",")
					.map((v) => v.trim())
					.filter(Boolean)
			: undefined;

		const exported = await iaService.exportDiagramDot({
			mode,
			tableIdentifier,
			focusNodeId,
			relationTypes,
			rankdir,
		});

		if (url.searchParams.get("format") === "dot") {
			return new Response(exported.dot, {
				status: 200,
				headers: {
					"Content-Type": "text/vnd.graphviz; charset=utf-8",
					"Cache-Control": "no-store",
				},
			});
		}

		return jsonResponse({
			success: true,
			data: exported,
		});
	}

	if (request.method === "GET" && url.pathname === "/api/diagrams/graphology") {
		const mode = url.searchParams.get("mode") === "graph" ? "graph" : "schema";
		const tableIdentifier = url.searchParams.get("table")?.trim() || undefined;
		const focusNodeId = url.searchParams.get("focus")?.trim() || undefined;
		const name = url.searchParams.get("name")?.trim() || undefined;
		const relationTypesRaw = url.searchParams.get("relationTypes")?.trim();
		const relationTypes = relationTypesRaw
			? relationTypesRaw
					.split(",")
					.map((v) => v.trim())
					.filter(Boolean)
			: undefined;

		const graph = await iaService.exportGraphology({
			mode,
			tableIdentifier,
			focusNodeId,
			relationTypes,
			name,
		});

		return jsonResponse({
			success: true,
			data: graph,
		});
	}

	if (request.method === "POST" && url.pathname === "/api/diagrams/render-svg") {
		let body: Record<string, unknown>;
		try {
			body = (await request.json()) as Record<string, unknown>;
		} catch {
			return jsonResponse(
				{ success: false, error: "Request body must be valid JSON." },
				400,
			);
		}

		const mode = body.mode === "erd" ? "erd" : "graph";
		const tableIdentifier =
			typeof body.tableIdentifier === "string" && body.tableIdentifier.trim()
				? body.tableIdentifier.trim()
				: undefined;
		const focusNodeId =
			typeof body.focusNodeId === "string" && body.focusNodeId.trim()
				? body.focusNodeId.trim()
				: undefined;
		const relationTypes = Array.isArray(body.relationTypes)
			? body.relationTypes.filter((v): v is string => typeof v === "string")
			: undefined;
		const rankdir = body.rankdir === "TB" ? "TB" : "LR";
		const title =
			typeof body.title === "string" && body.title.trim()
				? body.title.trim()
				: undefined;

		let dot = typeof body.dot === "string" ? body.dot : "";
		let nodeCount: number | undefined;
		let edgeCount: number | undefined;
		if (!dot.trim()) {
			const exported = await iaService.exportDiagramDot({
				mode,
				tableIdentifier,
				focusNodeId,
				relationTypes,
				rankdir,
				title,
			});
			dot = exported.dot;
			nodeCount = exported.nodeCount;
			edgeCount = exported.edgeCount;
		}

		try {
			const rendered = await renderStyledSvgWithGraphiForge(dot, {
				theme: typeof body.theme === "string" ? body.theme : undefined,
				routing: typeof body.routing === "string" ? body.routing : undefined,
				lineJump:
					typeof body.lineJump === "boolean" ? body.lineJump : true,
				shadow: typeof body.shadow === "boolean" ? body.shadow : true,
				padding: typeof body.padding === "number" ? body.padding : 12,
			});
			return jsonResponse({
				success: true,
				data: {
					...rendered,
					mode,
					dot,
					...(nodeCount !== undefined ? { nodeCount } : {}),
					...(edgeCount !== undefined ? { edgeCount } : {}),
				},
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const isClientError = message.startsWith("Unsupported GraphiForge") || message.startsWith("DOT source");
			return jsonResponse(
				{ success: false, error: message },
				isClientError ? 400 : 503,
			);
		}
	}

	return null;
}
