/**
 * `GET /api/workspace/events`: the workspace event feed as Server-Sent Events.
 * With `?tableId=` (numeric id or identifier) only that table's events are
 * sent; events that belong to no table (`resync`) always are.
 *
 * The stream starts with a `ready` event naming the table keys it filters on.
 * Clients load a snapshot (claims, locks, rows) after `ready`, so nothing
 * published between the snapshot and the subscription is lost.
 */

import {
	type WorkspaceEvent,
	type WorkspaceEventBus,
	workspaceEventMatchesTable,
} from "@/application/services/WorkspaceEvents.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";

export const WORKSPACE_EVENTS_PATH = "/api/workspace/events";

/** Comment line sent while idle so proxies keep the connection open. */
const DEFAULT_KEEP_ALIVE_MS = 15_000;

/**
 * Queued chunks a client may fall behind by before the stream is closed; it
 * reconnects and reloads its snapshot instead of the server buffering forever.
 */
const DEFAULT_MAX_QUEUED_CHUNKS = 2_000;

export interface WorkspaceEventStreamOptions {
	keepAliveMs?: number;
	maxQueuedChunks?: number;
}

interface TableKeyRow {
	id: number | string;
	identifier: string;
}

/** The keys a table is known by: what was asked for, its id, its identifier. */
export function resolveTableKeys(
	db: ISqliteDatabase,
	tableKey: string,
): string[] {
	const keys = new Set([tableKey]);
	const row = db
		.query<TableKeyRow, [string, string]>(
			`SELECT id, identifier FROM tables WHERE CAST(id AS TEXT) = ? OR identifier = ? LIMIT 1`,
		)
		.get(tableKey, tableKey);
	if (row) {
		keys.add(String(row.id));
		keys.add(row.identifier);
	}
	return [...keys];
}

function sseFrame(event: string, data: unknown, id?: number): string {
	const idLine = id === undefined ? "" : `id: ${id}\n`;
	return `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function handleWorkspaceEventStream(
	request: Request,
	url: URL,
	bus: WorkspaceEventBus,
	db: ISqliteDatabase,
	options: WorkspaceEventStreamOptions = {},
): Response | null {
	if (url.pathname !== WORKSPACE_EVENTS_PATH) return null;
	if (request.method.toUpperCase() !== "GET") {
		return new Response(
			JSON.stringify({ success: false, error: "Method not allowed" }),
			{
				status: 405,
				headers: { "Content-Type": "application/json", Allow: "GET" },
			},
		);
	}

	const tableKey = url.searchParams.get("tableId")?.trim() || null;
	const tableKeys = tableKey ? new Set(resolveTableKeys(db, tableKey)) : null;
	return streamWorkspaceEvents(request, bus, tableKeys, options);
}

/**
 * Streams workspace events as SSE. `tableKeys` limits events to those table
 * keys (null streams every event); the `ready` frame reports the normalized
 * keys to the client.
 */
export function streamWorkspaceEvents(
	request: Request,
	bus: WorkspaceEventBus,
	tableKeys: ReadonlySet<string> | readonly string[] | null = null,
	options: WorkspaceEventStreamOptions = {},
): Response {
	const normalizedKeys =
		tableKeys === null
			? null
			: Array.isArray(tableKeys)
				? [...new Set(tableKeys as readonly string[])]
				: [...(tableKeys as ReadonlySet<string>)];
	const filterKeys = normalizedKeys ? new Set(normalizedKeys) : null;
	const keepAliveMs = options.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
	const maxQueuedChunks = options.maxQueuedChunks ?? DEFAULT_MAX_QUEUED_CHUNKS;
	const encoder = new TextEncoder();
	let stop: () => void = () => {};

	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			let closed = false;
			let keepAlive: ReturnType<typeof setInterval> | undefined;
			let unsubscribe: () => void = () => {};
			const onAbort = () => stop();

			stop = () => {
				if (closed) return;
				closed = true;
				unsubscribe();
				if (keepAlive !== undefined) clearInterval(keepAlive);
				request.signal.removeEventListener("abort", onAbort);
				try {
					controller.close();
				} catch {
					// Already closed or errored by the consumer.
				}
			};

			const send = (chunk: string) => {
				if (closed) return;
				const queued =
					controller.desiredSize === null ? 0 : -controller.desiredSize;
				if (queued > maxQueuedChunks) {
					stop();
					return;
				}
				controller.enqueue(encoder.encode(chunk));
			};

			send("retry: 3000\n\n");
			send(
				sseFrame("ready", {
					tableKeys: normalizedKeys,
				}),
			);
			unsubscribe = bus.subscribe((event: WorkspaceEvent) => {
				if (filterKeys && !workspaceEventMatchesTable(event, filterKeys)) return;
				send(sseFrame(event.type, event, event.id));
			});
			if (keepAliveMs > 0) {
				keepAlive = setInterval(() => send(": keep-alive\n\n"), keepAliveMs);
			}
			if (request.signal.aborted) {
				stop();
			} else {
				request.signal.addEventListener("abort", onAbort);
			}
		},
		cancel() {
			stop();
		},
	});

	return new Response(body, {
		headers: {
			"Content-Type": "text/event-stream; charset=utf-8",
			"Cache-Control": "no-cache, no-transform",
			Connection: "keep-alive",
			"X-Accel-Buffering": "no",
		},
	});
}
