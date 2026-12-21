/**
 * Shell of the live occupancy viewer served at `/studio/occupancy`; the
 * bundled client (`/studio/occupancy.js`) and stylesheet
 * (`/studio/occupancy.css`) are embedded assets like the Studio's.
 */

import {
	EMBEDDED_OCCUPANCY_CSS,
	EMBEDDED_OCCUPANCY_JS,
} from "@/generated/embedded-assets.js";

export const OCCUPANCY_VIEWER_PATH = "/studio/occupancy";
export const OCCUPANCY_VIEWER_JS_PATH = "/studio/occupancy.js";
export const OCCUPANCY_VIEWER_CSS_PATH = "/studio/occupancy.css";

export function renderOccupancyViewerCss(): string {
	return EMBEDDED_OCCUPANCY_CSS;
}

export function renderOccupancyViewerJs(): string {
	return EMBEDDED_OCCUPANCY_JS;
}

export function renderOccupancyViewerHtml(
	options: { title?: string; version?: string } = {},
): string {
	const title = options.title ?? "점유 실시간 보기 · Bun Graph DB";
	const version = options.version ?? "1.0.0";
	return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="color-scheme" content="light dark" />
  <title>${escapeHtml(title)}</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%237f77dd'/%3E%3Cpath d='M4 12V4h2v6h6v2H4z' fill='%23fff'/%3E%3C/svg%3E" />
  <link rel="stylesheet" href="${OCCUPANCY_VIEWER_CSS_PATH}" />
</head>
<body data-studio-version="${escapeHtml(version)}">
  <div id="occupancy-viewer"></div>
  <script type="module" src="${OCCUPANCY_VIEWER_JS_PATH}"></script>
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
