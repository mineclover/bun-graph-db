/**
 * Read-only board endpoints for live occupancy viewers:
 *
 * - `GET /api/workspace/board?tableId=&offset=&limit=`: one page of rows with
 *   attribute values, the table's columns, and every live plan, claim, and
 *   row lock on the table.
 * - `GET /api/workspace/board/rows?tableId=&nodeIds=1,2,3`: current values of
 *   the named rows, to refresh rows after write events.
 */

import {
	MAX_BOARD_ROW_IDS,
	WorkspaceBoardNotFoundError,
	type WorkspaceBoardService,
} from "@/application/services/WorkspaceBoard.js";

export const WORKSPACE_BOARD_PATH = "/api/workspace/board";
export const WORKSPACE_BOARD_ROWS_PATH = "/api/workspace/board/rows";

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
	});
}

function invalid(error: string): Response {
	return json({ success: false, error, code: "VALIDATION_ERROR" }, 400);
}

function readInteger(url: URL, name: string): number | undefined | string {
	const raw = url.searchParams.get(name)?.trim();
	if (!raw) return undefined;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 0) {
		return `${name} must be a non-negative integer.`;
	}
	return value;
}

export function handleWorkspaceBoardRoute(
	request: Request,
	url: URL,
	board: WorkspaceBoardService,
): Response | null {
	const { pathname } = url;
	if (pathname !== WORKSPACE_BOARD_PATH && pathname !== WORKSPACE_BOARD_ROWS_PATH) {
		return null;
	}
	if (request.method.toUpperCase() !== "GET") {
		return json({ success: false, error: "Method not allowed" }, 405);
	}
	const tableKey = url.searchParams.get("tableId")?.trim();
	if (!tableKey) return invalid("tableId query parameter is required.");

	try {
		if (pathname === WORKSPACE_BOARD_ROWS_PATH) {
			const nodeIds = (url.searchParams.get("nodeIds") ?? "")
				.split(",")
				.map((id) => id.trim())
				.filter((id) => id.length > 0);
			if (nodeIds.length > MAX_BOARD_ROW_IDS) {
				return invalid(`nodeIds may name at most ${MAX_BOARD_ROW_IDS} rows.`);
			}
			return json({ success: true, data: board.rows({ tableKey, nodeIds }) });
		}

		const offset = readInteger(url, "offset");
		if (typeof offset === "string") return invalid(offset);
		const limit = readInteger(url, "limit");
		if (typeof limit === "string") return invalid(limit);
		return json({
			success: true,
			data: board.snapshot({ tableKey, offset, limit }),
		});
	} catch (error) {
		if (error instanceof WorkspaceBoardNotFoundError) {
			return json(
				{ success: false, error: error.message, code: "TABLE_NOT_FOUND" },
				404,
			);
		}
		throw error;
	}
}
