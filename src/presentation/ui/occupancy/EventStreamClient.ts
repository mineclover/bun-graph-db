/**
 * @packageDocumentation
 * Server-Sent Events over `fetch`, so a stream can carry request headers
 * (an `Authorization` bearer token) that `EventSource` cannot send.
 * Reconnects after the server's `retry` delay; stops on 401/403, where
 * retrying with the same credentials cannot succeed.
 */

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
}

export interface EventStreamOptions {
	headers?: () => Record<string, string>;
	/** Delay before reconnecting until the server sends `retry:`. */
	initialRetryMs?: number;
	/** Longest delay between attempts while the server stays unreachable. */
	maxRetryMs?: number;
	fetch?: typeof fetch;
}

const DEFAULT_RETRY_MS = 3_000;
const DEFAULT_MAX_RETRY_MS = 30_000;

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
	private readonly fetchImpl: typeof fetch;

	constructor(
		private readonly url: string,
		private readonly handlers: EventStreamHandlers,
		private readonly options: EventStreamOptions = {},
	) {
		this.retryMs = options.initialRetryMs ?? DEFAULT_RETRY_MS;
		this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
	}

	open(): void {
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

	private async run(): Promise<void> {
		const abort = new AbortController();
		this.abort = abort;
		let status: number | null = null;
		try {
			const response = await this.fetchImpl(this.url, {
				headers: { Accept: "text/event-stream", ...this.options.headers?.() },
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
				(message) => this.handlers.onMessage(message),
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
