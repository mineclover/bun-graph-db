import type { AccessControl } from "@/application/security/AccessControl.js";
import { BUN_GRAPH_DB_API_VERSION } from "@/core/contracts/RestRouteContract.js";
import { EMBEDDED_ASSETS_VERSION_HASH } from "@/generated/embedded-assets.js";
import type { UiAudienceMode } from "@/presentation/ui/contracts.js";
import {
	renderAuthoringWorkbenchCss,
	renderAuthoringWorkbenchHtml,
	renderAuthoringWorkbenchJs,
} from "@/presentation/studio/AuthoringWorkbenchHtml.js";
import {
	renderStudioCss,
	renderStudioHtml,
	renderStudioJs,
} from "@/presentation/studio/StudioHtml.js";
import {
	OCCUPANCY_VIEWER_CSS_PATH,
	OCCUPANCY_VIEWER_JS_PATH,
	OCCUPANCY_VIEWER_PATH,
	renderOccupancyViewerCss,
	renderOccupancyViewerHtml,
	renderOccupancyViewerJs,
} from "@/presentation/studio/OccupancyViewerHtml.js";
import {
	HUB_VIEWER_CSS_PATH,
	HUB_VIEWER_JS_PATH,
	HUB_VIEWER_PATH,
	renderHubViewerCss,
	renderHubViewerHtml,
	renderHubViewerJs,
} from "@/presentation/studio/HubViewerHtml.js";
import {
	classifyHttpSurface,
	type MetricsExtraGauges,
	type MetricsRegistry,
	normalizeHttpRouteTemplate,
} from "./MetricsRegistry.js";

const STUDIO_CSP =
	"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'";

/** A versioned embedded asset, revalidated by ETag. */
function embeddedAsset(
	request: Request,
	etag: string,
	body: string,
	contentType: string,
): Response {
	if (matchesIfNoneMatch(request, etag)) {
		return new Response(null, {
			status: 304,
			headers: {
				ETag: etag,
				"Cache-Control": "no-cache",
				"X-Content-Type-Options": "nosniff",
			},
		});
	}
	return new Response(body, {
		headers: {
			"Content-Type": contentType,
			"Cache-Control": "no-cache",
			ETag: etag,
			"X-Content-Type-Options": "nosniff",
		},
	});
}

function matchesIfNoneMatch(request: Request, etag: string): boolean {
	const header = request.headers.get("If-None-Match");
	if (!header) return false;
	if (header.trim() === "*") return true;
	const normalize = (tag: string): string =>
		tag.trim().replace(/^W\//i, "");
	const expected = normalize(etag);
	return header
		.split(",")
		.some((candidate) => normalize(candidate) === expected);
}

function resolveStudioQueryAudience(url: URL): UiAudienceMode | undefined {
	const param =
		url.searchParams.get("mode") ?? url.searchParams.get("audience");
	if (param === "developer" || param === "dev") return "developer";
	if (param === "user") return "user";
	return undefined;
}

/**
 * Shared handler for operational observability & inspector routes (`/studio`, `/studio/user`, `/studio/dev`, `/metrics`, `/api/audit-log`).
 * Returns `null` when the request does not match an ops/studio route.
 */
export function handleOpsOrStudioRoute(
	request: Request,
	url: URL,
	metrics: MetricsRegistry,
	accessControl?: AccessControl,
	studioTitleOrExtraGauges?:
		| string
		| (() => Partial<MetricsExtraGauges>),
	extraGaugesProvider?: () => Partial<MetricsExtraGauges>,
): Response | null {
	if (request.method !== "GET") return null;
	const studioTitle =
		typeof studioTitleOrExtraGauges === "string"
			? studioTitleOrExtraGauges
			: undefined;
	const resolvedExtraGaugesProvider =
		typeof studioTitleOrExtraGauges === "function"
			? studioTitleOrExtraGauges
			: extraGaugesProvider;

	const studioHeaders = {
		"Content-Type": "text/html; charset=utf-8",
		"Cache-Control": "no-cache",
		"Content-Security-Policy": STUDIO_CSP,
		"X-Content-Type-Options": "nosniff",
		"Referrer-Policy": "no-referrer",
	};

	if (url.pathname === "/studio") {
		const audience = resolveStudioQueryAudience(url);
		return new Response(
			renderStudioHtml({
				title: studioTitle,
				version: BUN_GRAPH_DB_API_VERSION,
				...(audience ? { audience } : {}),
			}),
			{ headers: studioHeaders },
		);
	}

	if (url.pathname === "/studio/user") {
		return new Response(
			renderStudioHtml({
				title: studioTitle
					? `${studioTitle} · Workspace`
					: "Bun Graph DB Workspace",
				version: BUN_GRAPH_DB_API_VERSION,
				audience: "user",
			}),
			{ headers: studioHeaders },
		);
	}

	if (url.pathname === "/studio/dev") {
		return new Response(
			renderStudioHtml({
				title: studioTitle
					? `${studioTitle} · Developer`
					: "Bun Graph DB Developer Studio",
				version: BUN_GRAPH_DB_API_VERSION,
				audience: "developer",
			}),
			{ headers: studioHeaders },
		);
	}

	if (url.pathname === OCCUPANCY_VIEWER_PATH) {
		return new Response(
			renderOccupancyViewerHtml({ version: BUN_GRAPH_DB_API_VERSION }),
			{ headers: studioHeaders },
		);
	}

	if (url.pathname === "/studio/author") {
		return new Response(
			renderAuthoringWorkbenchHtml({
				title: studioTitle
					? `${studioTitle} · Author`
					: "문서 · 노트 작성 워크벤치",
				version: BUN_GRAPH_DB_API_VERSION,
			}),
			{ headers: studioHeaders },
		);
	}

	if (url.pathname === HUB_VIEWER_PATH) {
		return new Response(
			renderHubViewerHtml({ version: BUN_GRAPH_DB_API_VERSION }),
			{ headers: studioHeaders },
		);
	}

	if (url.pathname === "/studio/author.css") {
		return new Response(renderAuthoringWorkbenchCss(), {
			headers: {
				"Content-Type": "text/css; charset=utf-8",
				"Cache-Control": "no-cache",
				"X-Content-Type-Options": "nosniff",
			},
		});
	}

	if (url.pathname === "/studio/author.js") {
		return new Response(renderAuthoringWorkbenchJs(), {
			headers: {
				"Content-Type": "text/javascript; charset=utf-8",
				"Cache-Control": "no-cache",
				"X-Content-Type-Options": "nosniff",
			},
		});
	}

	const assetEtag = `"${EMBEDDED_ASSETS_VERSION_HASH}"`;

	if (url.pathname === OCCUPANCY_VIEWER_CSS_PATH) {
		return embeddedAsset(
			request,
			assetEtag,
			renderOccupancyViewerCss(),
			"text/css; charset=utf-8",
		);
	}

	if (url.pathname === OCCUPANCY_VIEWER_JS_PATH) {
		return embeddedAsset(
			request,
			assetEtag,
			renderOccupancyViewerJs(),
			"text/javascript; charset=utf-8",
		);
	}

	if (url.pathname === HUB_VIEWER_CSS_PATH) {
		return embeddedAsset(
			request,
			assetEtag,
			renderHubViewerCss(),
			"text/css; charset=utf-8",
		);
	}

	if (url.pathname === HUB_VIEWER_JS_PATH) {
		return embeddedAsset(
			request,
			assetEtag,
			renderHubViewerJs(),
			"text/javascript; charset=utf-8",
		);
	}

	if (url.pathname === "/studio.css") {
		if (matchesIfNoneMatch(request, assetEtag)) {
			return new Response(null, {
				status: 304,
				headers: {
					ETag: assetEtag,
					"Cache-Control": "no-cache",
					"X-Content-Type-Options": "nosniff",
				},
			});
		}
		return new Response(renderStudioCss(), {
			headers: {
				"Content-Type": "text/css; charset=utf-8",
				"Cache-Control": "no-cache",
				ETag: assetEtag,
				"X-Content-Type-Options": "nosniff",
			},
		});
	}

	if (url.pathname === "/studio.js") {
		if (matchesIfNoneMatch(request, assetEtag)) {
			return new Response(null, {
				status: 304,
				headers: {
					ETag: assetEtag,
					"Cache-Control": "no-cache",
					"X-Content-Type-Options": "nosniff",
				},
			});
		}
		return new Response(renderStudioJs(), {
			headers: {
				"Content-Type": "text/javascript; charset=utf-8",
				"Cache-Control": "no-cache",
				ETag: assetEtag,
				"X-Content-Type-Options": "nosniff",
			},
		});
	}

	if (url.pathname === "/metrics") {
		const activeTokens = accessControl?.listPrincipals().length;
		let providedGauges: Partial<MetricsExtraGauges> = {};
		if (resolvedExtraGaugesProvider) {
			try {
				providedGauges = resolvedExtraGaugesProvider() ?? {};
			} catch {
				providedGauges = {};
			}
		}
		const gauges: Partial<MetricsExtraGauges> = {
			...providedGauges,
			activeTokens,
		};
		if (url.searchParams.get("format") === "json") {
			return new Response(
				JSON.stringify(metrics.toJsonSnapshot(gauges)),
				{
					headers: {
						"Content-Type": "application/json",
						"Cache-Control": "no-store",
					},
				},
			);
		}

		return new Response(metrics.renderPrometheus(gauges), {
			headers: {
				"Content-Type": "text/plain; version=0.0.4; charset=utf-8",
				"Cache-Control": "no-store",
			},
		});
	}

	if (url.pathname === "/api/audit-log") {
		const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
		const limit =
			Number.isSafeInteger(rawLimit) && rawLimit > 0
				? Math.min(rawLimit, 500)
				: 100;
		const outcomeParam = url.searchParams.get("outcome");
		const outcome =
			outcomeParam === "allowed" || outcomeParam === "denied"
				? outcomeParam
				: undefined;
		const principalId =
			url.searchParams.get("principalId")?.trim() || undefined;
		const events =
			accessControl?.getAuditEvents({ limit, outcome, principalId }) ?? [];
		return new Response(
			JSON.stringify({
				success: true,
				events,
				total: events.length,
			}),
			{
				headers: {
					"Content-Type": "application/json",
					"Cache-Control": "no-store",
				},
			},
		);
	}

	return null;
}

export function recordHttpResponseMetric(
	metrics: MetricsRegistry,
	request: Request,
	pathname: string,
	response: Response,
	startedAtMs: number,
): Response {
	const isMutation =
		pathname.startsWith("/api/") &&
		!["GET", "HEAD", "OPTIONS"].includes(request.method.toUpperCase());
	const durationMs = Math.max(0, Date.now() - startedAtMs);
	metrics.recordHttpRequest({
		method: request.method,
		surface: classifyHttpSurface(pathname),
		status: response.status,
		durationMs,
		isMutation,
		route: normalizeHttpRouteTemplate(pathname),
	});
	return response;
}
