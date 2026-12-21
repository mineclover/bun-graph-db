/**
 * `GET /api/workspace/events`: the workspace event feed as Server-Sent Events.
 * With `?tableId=` (numeric id or identifier) only that table's events are
 * sent; events that belong to no table (`resync`) always are.
 *
 * The stream starts with a `ready` event naming the canonical table key it
 * filters on, the current persistent `headId`, and the event `schemaVersion`.
 * Clients may resume with `Last-Event-ID` (priority) or `?lastEventId=`; the
 * route replays retained events after the cursor, or emits a synthetic
 * `resync` when the cursor is expired, in the future, or malformed.
 */

import { resolveTableKey } from "@/application/services/TableKeyResolver.js";
import {
	parseWorkspaceEventCursor,
	WORKSPACE_EVENT_SCHEMA_VERSION,
	type WorkspaceEvent,
	type WorkspaceEventBus,
	type WorkspaceEventReadResult,
	type WorkspaceResyncEvent,
	workspaceEventMatchesTable,
} from "@/application/services/WorkspaceEvents.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";

export const WORKSPACE_EVENTS_PATH = "/api/workspace/events";

export type WorkspaceEventStreamDropReason = "slow_consumer" | "abort";

export interface WorkspaceEventStreamTelemetry {
	recordSseClientConnected?: () => void;
	recordSseClientDisconnected?: () => void;
	recordSseDroppedClient?: (reason: WorkspaceEventStreamDropReason) => void;
	recordSseEventSent?: (type: string) => void;
	onClientConnected?: () => void;
	onClientDisconnected?: () => void;
	onDroppedClient?: (reason: WorkspaceEventStreamDropReason) => void;
	onEventSent?: (type: string) => void;
}

/** Comment line sent while idle so proxies keep the connection open. */
const DEFAULT_KEEP_ALIVE_MS = 15_000;

/**
 * Queued chunks a client may fall behind by before the stream is closed; it
 * reconnects and reloads its snapshot instead of the server buffering forever.
 */
const DEFAULT_MAX_QUEUED_CHUNKS = 2_000;

/** Events read per replay query; the stream pages until the head is reached. */
const REPLAY_BATCH_SIZE = 500;

export interface WorkspaceEventStreamOptions {
	keepAliveMs?: number;
	maxQueuedChunks?: number;
	/** Optional SSE lifecycle/fanout metrics sink. */
	telemetry?: WorkspaceEventStreamTelemetry;
	/** Alias for {@link telemetry}. */
	metrics?: WorkspaceEventStreamTelemetry;
}

/** The canonical table key for a key naming a table by id or identifier. */
export function resolveTableKeys(
	db: ISqliteDatabase,
	tableKey: string,
): string[] {
	return [resolveTableKey(db, tableKey)];
}

function sseFrame(event: string, data: unknown, id?: number): string {
	const idLine = id === undefined ? "" : `id: ${id}\n`;
	return `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * Resume cursor lookup from SSE `Last-Event-ID` (header has priority) or the
 * `?lastEventId=` query parameter. Returns `null` when no cursor was supplied.
 */
export function readWorkspaceEventStreamCursor(request: Request): string | null {
	const header = request.headers.get("Last-Event-ID")?.trim() ?? "";
	if (header.length > 0) return header;
	try {
		const url = new URL(request.url, "http://localhost");
		const query = url.searchParams.get("lastEventId")?.trim() ?? "";
		return query.length > 0 ? query : null;
	} catch {
		return null;
	}
}

function syntheticResyncEvent(
	reason: "cursor_expired" | "invalid_cursor",
	headId: number,
	tableKeys: readonly string[] | null,
): WorkspaceResyncEvent & {
	id: number;
	at: string;
	eventSchemaVersion: 1;
} {
	return {
		id: headId,
		at: new Date().toISOString(),
		type: "resync",
		reason,
		eventSchemaVersion: WORKSPACE_EVENT_SCHEMA_VERSION,
		...(tableKeys !== null ? { tableIds: [...tableKeys] } : {}),
	};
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
 * canonical keys, the persistent `headId`, and `schemaVersion`.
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
	const telemetry = options.telemetry ?? options.metrics;
	const encoder = new TextEncoder();
	let stop: (reason?: WorkspaceEventStreamDropReason) => void = () => {};

	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			let closed = false;
			let connected = false;
			let keepAlive: ReturnType<typeof setInterval> | undefined;
			let unsubscribe: () => void = () => {};
			const onAbort = () => stop("abort");

			stop = (reason?: WorkspaceEventStreamDropReason) => {
				if (closed) return;
				closed = true;
				unsubscribe();
				if (keepAlive !== undefined) clearInterval(keepAlive);
				request.signal.removeEventListener("abort", onAbort);
				if (connected) {
					connected = false;
					telemetry?.recordSseClientDisconnected?.();
					telemetry?.onClientDisconnected?.();
				}
				if (reason !== undefined) {
					telemetry?.recordSseDroppedClient?.(reason);
					telemetry?.onDroppedClient?.(reason);
				}
				try {
					controller.close();
				} catch {
					// Already closed or errored by the consumer.
				}
			};

			const send = (chunk: string, eventType?: string) => {
				if (closed) return false;
				const queued =
					controller.desiredSize === null ? 0 : -controller.desiredSize;
				if (queued > maxQueuedChunks) {
					stop("slow_consumer");
					return false;
				}
				controller.enqueue(encoder.encode(chunk));
				if (eventType !== undefined) {
					telemetry?.recordSseEventSent?.(eventType);
					telemetry?.onEventSent?.(eventType);
				}
				return true;
			};

			connected = true;
			telemetry?.recordSseClientConnected?.();
			telemetry?.onClientConnected?.();
			send("retry: 3000\n\n");

			// Subscribe buffering before reading the head so events committed
			// between registration and the snapshot are neither lost nor sent twice.
			let buffering = true;
			const buffered: WorkspaceEvent[] = [];
			let headId = 0;
			let lastSentId = 0;
			const sendLiveEvent = (event: WorkspaceEvent) => {
				if (event.id <= lastSentId) return;
				lastSentId = event.id;
				if (filterKeys && !workspaceEventMatchesTable(event, filterKeys)) return;
				send(sseFrame(event.type, event, event.id), event.type);
			};
			const flushBuffered = () => {
				const ready = buffered.splice(0, buffered.length);
				for (const event of ready) sendLiveEvent(event);
			};
			unsubscribe = bus.subscribe((event: WorkspaceEvent) => {
				if (buffering) {
					buffered.push(event);
					return;
				}
				sendLiveEvent(event);
			});
			headId = bus.getHeadId();
			lastSentId = headId;

			const rawCursor = readWorkspaceEventStreamCursor(request);
			let parsedCursor: number | null = null;
			let replayReason: "cursor_expired" | "invalid_cursor" | null = null;
			let initialBatch: WorkspaceEventReadResult | null = null;
			if (rawCursor !== null) {
				const parsed = parseWorkspaceEventCursor(rawCursor);
				if (!parsed.valid) {
					replayReason = "invalid_cursor";
				} else if (parsed.cursor > headId) {
					replayReason = "invalid_cursor";
				} else {
					parsedCursor = parsed.cursor;
					const probe = bus.readSince(parsed.cursor, REPLAY_BATCH_SIZE);
					if (probe.invalidCursor) {
						replayReason = "invalid_cursor";
					} else if (probe.cursorExpired) {
						replayReason = "cursor_expired";
					} else {
						initialBatch = probe;
					}
				}
			}

			send(
				sseFrame("ready", {
					tableKeys: normalizedKeys,
					headId,
					schemaVersion: WORKSPACE_EVENT_SCHEMA_VERSION,
				}),
			);

			let replayedThrough = parsedCursor ?? headId;
			if (
				replayReason === null &&
				parsedCursor !== null &&
				initialBatch !== null
			) {
				let current = initialBatch;
				for (;;) {
					for (const event of current.events) {
						if (event.id > headId) continue;
						if (event.id > replayedThrough) replayedThrough = event.id;
						if (filterKeys && !workspaceEventMatchesTable(event, filterKeys)) {
							continue;
						}
						send(sseFrame(event.type, event, event.id), event.type);
						if (closed) break;
					}
					if (closed) break;
					const lastRow = current.events[current.events.length - 1];
					if (
						current.events.length < REPLAY_BATCH_SIZE ||
						lastRow === undefined ||
						lastRow.id >= headId
					) {
						break;
					}
					current = bus.readSince(lastRow.id, REPLAY_BATCH_SIZE);
					if (current.invalidCursor || current.cursorExpired) break;
				}
			} else if (replayReason !== null) {
				const synthetic = syntheticResyncEvent(
					replayReason,
					headId,
					normalizedKeys,
				);
				send(sseFrame("resync", synthetic, headId), "resync");
			}

			lastSentId = Math.max(headId, replayedThrough);
			buffering = false;
			flushBuffered();

			if (keepAliveMs > 0) {
				keepAlive = setInterval(() => send(": keep-alive\n\n"), keepAliveMs);
			}
			if (request.signal.aborted) {
				stop("abort");
			} else {
				request.signal.addEventListener("abort", onAbort);
			}
		},
		cancel() {
			stop("abort");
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
