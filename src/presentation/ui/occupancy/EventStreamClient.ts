/**
 * @packageDocumentation
 * Server-Sent Events over `fetch`, so a stream can carry request headers
 * (an `Authorization` bearer token) that `EventSource` cannot send.
 * Reconnects after the server's `retry` delay; stops on 401/403, where
 * retrying with the same credentials cannot succeed.
 *
 * Tracks the last received SSE event `id` and sends it as `Last-Event-ID` on
 * reconnect (seeded by an optional board snapshot `eventCursor`). Resync
 * frames are surfaced to `onResync`, and workspace event frames dual-read Q13
 * scope shapes (structured `Scope` object or legacy `"node" | "subtree"`).
 */

import type { Scope } from "@/application/occupancy/core/index.js";
import {
	normalizeEventDepth,
	normalizeEventScope,
	type WorkspaceEventDepth,
} from "@/application/services/WorkspaceEvents.js";

export interface StreamMessage {
	id: string | null;
	event: string;
	data: string;
}

export type StreamFailure =
	| { kind: "unauthorized"; status: number }
	| { kind: "disconnected"; status: number | null; retryInMs: number };

export interface EventStreamHandlers {
	/** The response arrived and is a stream; messages follow. */
	onOpen?: () => void;
	onMessage: (message: StreamMessage) => void;
	onFailure?: (failure: StreamFailure) => void;
	/** A `resync` frame arrived; the caller should reload its snapshot. */
	onResync?: (event: Record<string, unknown>, message: StreamMessage) => void;
	/**
	 * Parsed workspace event frame with additive Q13 fields (`depth`,
	 * `protocolScope`, `eventSchemaVersion`) merged without changing `scope`.
	 */
	onEvent?: (event: Record<string, unknown>, message: StreamMessage) => void;
}

export interface EventStreamOptions {
	headers?: () => Record<string, string>;
	/** Delay before reconnecting until the server sends `retry:`. */
	initialRetryMs?: number;
	/** Longest delay between attempts while the server stays unreachable. */
	maxRetryMs?: number;
	fetch?: typeof fetch;
	/** Resume cursor from a board snapshot (`eventCursor`). */
	initialCursor?: number | string | null;
	/** Alias for {@link initialCursor}. */
	eventCursor?: number | string | null;
	/** Alias for {@link initialCursor}. */
	lastEventId?: number | string | null;
	/** Alias for {@link initialCursor}. */
	initialLastEventId?: number | string | null;
	/** Alias for {@link initialCursor}. */
	initialEventCursor?: number | string | null;
	/** Alias for {@link initialCursor}. */
	cursor?: number | string | null;
}

const DEFAULT_RETRY_MS = 3_000;
const DEFAULT_MAX_RETRY_MS = 30_000;

const WORKSPACE_EVENT_NAMES: ReadonlySet<string> = new Set([
	"plan",
	"claim",
	"lock",
	"change",
	"write",
	"path",
	"untracked",
	"resync",
]);

/** Normalizes a board snapshot cursor / explicit Last-Event-ID for sending. */
export function normalizeEventStreamCursor(value: unknown): string | null {
	if (typeof value === "number") {
		if (!Number.isSafeInteger(value) || value < 0) return null;
		return String(value);
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : null;
	}
	return null;
}

/** Q13 dual-read: structured `scope: Scope` or legacy string + `depth`. */
export function readStreamEventScope(raw: unknown): {
	scope: Scope | null;
	depth: WorkspaceEventDepth | null;
} {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		return { scope: null, depth: null };
	}
	const record = raw as Record<string, unknown>;
	return {
		scope: normalizeEventScope(record),
		depth: normalizeEventDepth(record),
	};
}

function normalizeQ13EventFields(
	record: Record<string, unknown>,
): Record<string, unknown> {
	const fields: Record<string, unknown> = {};
	const depth = normalizeEventDepth(record);
	if (depth !== null && record.depth === undefined) fields.depth = depth;
	const scope = normalizeEventScope(record);
	if (scope !== null && record.protocolScope === undefined) {
		fields.protocolScope = scope;
	}
	if (
		record.eventSchemaVersion === undefined &&
		(record.scope !== undefined || scope !== null)
	) {
		fields.eventSchemaVersion = 1;
	}
	return fields;
}

function setHeaderIgnoreCase(
	headers: Record<string, string>,
	name: string,
	value: string,
): void {
	const target = name.toLowerCase();
	for (const existing of Object.keys(headers)) {
		if (existing.toLowerCase() === target) delete headers[existing];
	}
	headers[name] = value;
}

/**
 * Splits an SSE byte stream into messages. Feed decoded text in any chunking;
 * a message is emitted at the blank line that ends it.
 */
export class SseParser {
	private buffer = "";
	private id: string | null = null;
	private event = "";
	private data: string[] = [];

	constructor(
		private readonly emit: (message: StreamMessage) => void,
		private readonly onRetry: (ms: number) => void = () => {},
	) {}

	push(text: string): void {
		this.buffer += text;
		for (;;) {
			const match = /\r\n|\r|\n/.exec(this.buffer);
			if (!match) return;
			// A lone trailing "\r" may be the first half of "\r\n".
			if (match[0] === "\r" && match.index === this.buffer.length - 1) return;
			const line = this.buffer.slice(0, match.index);
			this.buffer = this.buffer.slice(match.index + match[0].length);
			this.line(line);
		}
	}

	private line(line: string): void {
		if (line === "") {
			if (this.data.length > 0) {
				this.emit({
					id: this.id,
					event: this.event || "message",
					data: this.data.join("\n"),
				});
			}
			this.event = "";
			this.data = [];
			return;
		}
		if (line.startsWith(":")) return;
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		let value = colon < 0 ? "" : line.slice(colon + 1);
		if (value.startsWith(" ")) value = value.slice(1);
		switch (field) {
			case "event":
				this.event = value;
				break;
			case "data":
				this.data.push(value);
				break;
			case "id":
				if (!value.includes("\u0000")) this.id = value;
				break;
			case "retry":
				if (/^\d+$/.test(value)) this.onRetry(Number(value));
				break;
		}
	}
}

export class EventStreamClient {
	private abort: AbortController | null = null;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private retryMs: number;
	private failures = 0;
	private closed = true;
	private lastEventIdValue: string | null = null;
	private readonly fetchImpl: typeof fetch;

	constructor(
		private readonly url: string,
		private readonly handlers: EventStreamHandlers,
		private readonly options: EventStreamOptions = {},
	) {
		this.retryMs = options.initialRetryMs ?? DEFAULT_RETRY_MS;
		this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
		this.lastEventIdValue = normalizeEventStreamCursor(
			options.initialCursor ??
				options.eventCursor ??
				options.lastEventId ??
				options.initialLastEventId ??
				options.initialEventCursor ??
				options.cursor,
		);
	}

	/** Last SSE event id seen (or seeded initial cursor), or `null`. */
	getLastEventId(): string | null {
		return this.lastEventIdValue;
	}

	/** Sets the resume cursor (e.g. from a board snapshot `eventCursor`). */
	setLastEventId(cursor: number | string | null | undefined): void {
		this.lastEventIdValue = normalizeEventStreamCursor(cursor);
	}

	/** Alias for {@link setLastEventId}. */
	setCursor(cursor: number | string | null | undefined): void {
		this.setLastEventId(cursor);
	}

	/** Alias for {@link setLastEventId}. */
	setEventCursor(cursor: number | string | null | undefined): void {
		this.setLastEventId(cursor);
	}

	/**
	 * Seeds or advances the resume cursor from a snapshot (`eventCursor`)
	 * without rewinding a newer live SSE id already observed.
	 */
	seedCursor(cursor: number | string | null | undefined): void {
		const next = normalizeEventStreamCursor(cursor);
		if (next === null) return;
		const current = this.lastEventIdValue;
		if (current === null) {
			this.lastEventIdValue = next;
			return;
		}
		const currentNumber = Number(current);
		const nextNumber = Number(next);
		if (
			Number.isSafeInteger(currentNumber) &&
			Number.isSafeInteger(nextNumber)
		) {
			if (nextNumber > currentNumber) this.lastEventIdValue = next;
		}
	}

	open(cursor?: number | string | null): void {
		if (cursor !== undefined) this.setLastEventId(cursor);
		this.close();
		this.closed = false;
		void this.run();
	}

	close(): void {
		this.closed = true;
		if (this.timer !== null) clearTimeout(this.timer);
		this.timer = null;
		this.abort?.abort();
		this.abort = null;
	}

	private handleMessage(message: StreamMessage): void {
		if (message.id !== null && message.id.length > 0) {
			this.lastEventIdValue = message.id;
		}
		this.handlers.onMessage(message);
		let parsed: Record<string, unknown> | null = null;
		const trimmed = message.data.trim();
		if (trimmed.length > 0) {
			try {
				const value = JSON.parse(trimmed) as unknown;
				if (
					value !== null &&
					typeof value === "object" &&
					!Array.isArray(value)
				) {
					parsed = value as Record<string, unknown>;
				}
			} catch {
				parsed = null;
			}
		}
		if (
			parsed !== null &&
			message.event === "resync" &&
			(message.id === null || message.id.length === 0)
		) {
			// Synthetic resync may omit the SSE id line; advance to its headId
			// when present, otherwise drop the stale cursor so reconnects resume
			// from the live head instead of replaying an expired cursor forever.
			const resyncHead = parsed.id ?? parsed.headId;
			const normalizedHead = normalizeEventStreamCursor(resyncHead);
			this.lastEventIdValue = normalizedHead;
		}
		try {
			if (parsed !== null && message.event === "resync") {
				this.handlers.onResync?.(
					{ ...parsed, ...normalizeQ13EventFields(parsed) },
					message,
				);
			}
			if (parsed !== null && WORKSPACE_EVENT_NAMES.has(message.event)) {
				this.handlers.onEvent?.(
					{ ...parsed, ...normalizeQ13EventFields(parsed) },
					message,
				);
			}
		} catch {
			// An optional handler must not tear down the stream.
		}
	}

	private async run(): Promise<void> {
		const abort = new AbortController();
		this.abort = abort;
		let status: number | null = null;
		try {
			const headers: Record<string, string> = {
				Accept: "text/event-stream",
				...this.options.headers?.(),
			};
			if (this.lastEventIdValue !== null) {
				setHeaderIgnoreCase(headers, "Last-Event-ID", this.lastEventIdValue);
			}
			const response = await this.fetchImpl(this.url, {
				headers,
				cache: "no-store",
				signal: abort.signal,
			});
			status = response.status;
			if (status === 401 || status === 403) {
				await response.body?.cancel();
				this.closed = true;
				this.handlers.onFailure?.({ kind: "unauthorized", status });
				return;
			}
			const type = response.headers.get("content-type") ?? "";
			if (!response.ok || !response.body || !type.includes("text/event-stream")) {
				await response.body?.cancel();
				throw new Error(`Unexpected response ${status}`);
			}
			this.failures = 0;
			this.handlers.onOpen?.();
			const parser = new SseParser(
				(message) => this.handleMessage(message),
				(ms) => {
					this.retryMs = ms;
				},
			);
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				parser.push(decoder.decode(value, { stream: true }));
			}
		} catch {
			// Network errors and aborts end the attempt the same way.
		}
		if (abort.signal.aborted || this.closed) return;
		this.failures += 1;
		const maxRetryMs = this.options.maxRetryMs ?? DEFAULT_MAX_RETRY_MS;
		// The first reconnect waits the server's delay; repeated failures back off.
		const retryInMs = Math.min(maxRetryMs, this.retryMs * 2 ** (this.failures - 1));
		this.handlers.onFailure?.({ kind: "disconnected", status, retryInMs });
		this.timer = setTimeout(() => {
			this.timer = null;
			if (!this.closed) void this.run();
		}, retryInMs);
	}
}
