/**
 * Shell of the live agent-hub tree viewer served at `/studio/hub`; the
 * bundled client (`/studio/hub.js`) and stylesheet (`/studio/hub.css`) are
 * embedded assets like the Studio's and the occupancy viewer's.
 */

import {
	EMBEDDED_HUB_CSS,
	EMBEDDED_HUB_JS,
} from "@/generated/embedded-assets.js";

export const HUB_VIEWER_PATH = "/studio/hub";
export const HUB_VIEWER_JS_PATH = "/studio/hub.js";
export const HUB_VIEWER_CSS_PATH = "/studio/hub.css";

export function renderHubViewerCss(): string {
	return EMBEDDED_HUB_CSS;
}

export function renderHubViewerJs(): string {
	return EMBEDDED_HUB_JS;
}

export function renderHubViewerHtml(
	options: { title?: string; version?: string } = {},
): string {
	const title = options.title ?? "에이전트 허브 트리 · Bun Graph DB";
	const version = options.version ?? "1.0.0";
	return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>${escapeHtml(title)}</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%237f77dd'/%3E%3Cpath d='M4 12V4h2v6h6v2H4z' fill='%23fff'/%3E%3C/svg%3E" />
  <link rel="stylesheet" href="${HUB_VIEWER_CSS_PATH}" />
</head>
<body data-studio-version="${escapeHtml(version)}">
  <div id="hub-viewer"></div>
  <script type="module" src="${HUB_VIEWER_JS_PATH}"></script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}
