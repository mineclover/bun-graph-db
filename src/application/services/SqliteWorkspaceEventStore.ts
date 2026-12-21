/**
 * @packageDocumentation
 * Portable SQLite-backed append-only workspace event log and persistent
 * monotonic sequence (`workspace_events` / `workspace_event_seq`). The store
 * has no Node built-in imports so embedded and Cloudflare Durable Object
 * bundles can share the same implementation.
 */

import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	createWorkspaceEvent,
	parseWorkspaceEventCursor,
	WORKSPACE_EVENT_SCHEMA_VERSION,
	type WorkspaceEvent,
	type WorkspaceEventAppendOptions,
	type WorkspaceEventPayload,
	type WorkspaceEventReadResult,
	type WorkspaceEventStore,
	workspaceEventTableKeys,
} from "./WorkspaceEvents.js";

export const WORKSPACE_EVENTS_TABLE = "workspace_events";
export const WORKSPACE_EVENT_SEQ_TABLE = "workspace_event_seq";
export const WORKSPACE_EVENTS_AT_INDEX = "idx_workspace_events_at";

/** Q12 default retention: 24 hours. */
export const DEFAULT_WORKSPACE_EVENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Q12 default retention: at most 100,000 events (whichever limit hits first). */
export const DEFAULT_WORKSPACE_EVENT_MAX_EVENTS = 100_000;

export interface SqliteWorkspaceEventStoreOptions {
	/** Retention window in milliseconds; defaults to 24 hours. */
	maxAgeMs?: number;
	/** Alias for {@link maxAgeMs}. */
	retentionMs?: number;
	/** Maximum retained rows; defaults to 100,000. */
	maxEvents?: number;
	/** Alias for {@link maxEvents}. */
	maxCount?: number;
	/** Grouped retention limits (`maxAgeMs` / `maxEvents`). */
	retention?: {
		maxAgeMs?: number;
		maxEvents?: number;
	};
	/** Clock used for event timestamps and retention; defaults to `new Date()`. */
	now?: () => Date;
}

interface WorkspaceEventRow {
	id: number | bigint | string;
	type: string;
	at: string;
	table_keys_json: string;
	payload_json: string;
	schema_version: number | bigint | string;
}

interface CountRow {
	count: number | bigint | string;
}

interface OldestRow {
	oldest: number | bigint | string | null;
}

interface HeadRow {
	last_id: number | bigint | string;
}

/**
 * Idempotent schema bootstrap shared by migration `v16` and containers opened
 * without migrations (embedded runtime). Never resets the persistent sequence;
 * if rows exist without a sequence row it advances the high-water mark to the
 * maximum stored id so pruned/deleted ids are never reused.
 */
export function ensureWorkspaceEventsSchema(
	database: ISqliteDatabase,
): void {
	database.exec(`
    CREATE TABLE IF NOT EXISTS ${WORKSPACE_EVENTS_TABLE} (
      id INTEGER PRIMARY KEY,
      type TEXT NOT NULL,
      at TEXT NOT NULL,
      table_keys_json TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT ${WORKSPACE_EVENT_SCHEMA_VERSION}
    );

    CREATE TABLE IF NOT EXISTS ${WORKSPACE_EVENT_SEQ_TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      last_id INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS ${WORKSPACE_EVENTS_AT_INDEX}
    ON ${WORKSPACE_EVENTS_TABLE}(at);

    INSERT OR IGNORE INTO ${WORKSPACE_EVENT_SEQ_TABLE} (id, last_id)
    VALUES (1, 0);

    UPDATE ${WORKSPACE_EVENT_SEQ_TABLE}
    SET last_id = MAX(
      last_id,
      COALESCE((SELECT MAX(id) FROM ${WORKSPACE_EVENTS_TABLE}), 0)
    )
    WHERE id = 1;
  `);
}

export class SqliteWorkspaceEventStore implements WorkspaceEventStore {
	readonly maxAgeMs: number;
	readonly maxEvents: number;
	private readonly clock: () => Date;
	private readonly hasExplicitClock: boolean;

	constructor(
		private readonly db: ISqliteDatabase,
		options: SqliteWorkspaceEventStoreOptions = {},
	) {
		this.maxAgeMs = normalizeRetentionLimit(
			options.maxAgeMs ?? options.retentionMs ?? options.retention?.maxAgeMs,
			DEFAULT_WORKSPACE_EVENT_MAX_AGE_MS,
		);
		this.maxEvents = normalizeRetentionLimit(
			options.maxEvents ?? options.maxCount ?? options.retention?.maxEvents,
			DEFAULT_WORKSPACE_EVENT_MAX_EVENTS,
		);
		this.hasExplicitClock = options.now !== undefined;
		this.clock = options.now ?? (() => new Date());
		this.ensureSchema();
	}

	/** Creates the event tables/index and initializes the sequence row. */
	ensureSchema(): void {
		ensureWorkspaceEventsSchema(this.db);
	}

	/**
	 * Allocates the next persistent id, inserts the event row, and applies
	 * retention pruning (best effort) in the caller's connection/transaction.
	 */
	append(
		payload: WorkspaceEventPayload,
		options: WorkspaceEventAppendOptions = {},
	): WorkspaceEvent {
		const at = options.at ?? this.clock().toISOString();
		const tableKeys = workspaceEventTableKeys(payload);
		return this.db.transaction(() => {
			const id = this.allocateId();
			const event = createWorkspaceEvent(payload, id, at);
			this.db
				.query(
					`INSERT INTO ${WORKSPACE_EVENTS_TABLE}
           (id, type, at, table_keys_json, payload_json, schema_version)
           VALUES (?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					event.type,
					event.at,
					JSON.stringify(tableKeys),
					JSON.stringify(event),
					WORKSPACE_EVENT_SCHEMA_VERSION,
				);
			try {
				this.pruneInternal(
					this.hasExplicitClock ? this.clock() : new Date(at),
				);
			} catch {
				// Retention cleanup must never block writes or publishes.
			}
			return event;
		})();
	}

	/** Persistent high-water mark; pruned/deleted ids are never reused. */
	getHeadId(): number {
		const row = this.db
			.query<HeadRow, []>(
				`SELECT last_id FROM ${WORKSPACE_EVENT_SEQ_TABLE} WHERE id = 1`,
			)
			.get();
		const head = Number(row?.last_id ?? 0);
		return Number.isSafeInteger(head) && head >= 0 ? head : 0;
	}

	/** Oldest retained event id, or `null` when no events remain. */
	getOldestId(): number | null {
		const row = this.db
			.query<OldestRow, []>(
				`SELECT MIN(id) AS oldest FROM ${WORKSPACE_EVENTS_TABLE}`,
			)
			.get();
		if (row?.oldest === null || row?.oldest === undefined) return null;
		const oldest = Number(row.oldest);
		return Number.isSafeInteger(oldest) ? oldest : null;
	}

	/**
	 * Reads events strictly after `cursor` in ascending order and reports
	 * whether the cursor is malformed, in the future, or older than retained
	 * history (Q12 cursor-expired recovery).
	 */
	readSince(cursor: unknown, limit?: number): WorkspaceEventReadResult {
		const parsed = parseWorkspaceEventCursor(cursor);
		if (!parsed.valid) {
			return { events: [], cursorExpired: false, invalidCursor: true };
		}
		const headId = this.getHeadId();
		if (parsed.cursor > headId) {
			return { events: [], cursorExpired: false, invalidCursor: true };
		}
		if (parsed.cursor === headId) {
			return { events: [], cursorExpired: false, invalidCursor: false };
		}
		const oldestId = this.getOldestId();
		if (oldestId === null) {
			return { events: [], cursorExpired: true, invalidCursor: false };
		}
		if (parsed.cursor < oldestId - 1) {
			return { events: [], cursorExpired: true, invalidCursor: false };
		}
		let sql = `SELECT id, type, at, table_keys_json, payload_json, schema_version
      FROM ${WORKSPACE_EVENTS_TABLE}
      WHERE id > ?
      ORDER BY id ASC`;
		const params: number[] = [parsed.cursor];
		if (limit !== undefined) {
			const safeLimit = Math.floor(limit);
			if (!Number.isFinite(safeLimit) || safeLimit <= 0) {
				return { events: [], cursorExpired: false, invalidCursor: false };
			}
			sql += " LIMIT ?";
			params.push(safeLimit);
		}
		const rows = this.db
			.query<WorkspaceEventRow, number[]>(sql)
			.all(...params);
		const events: WorkspaceEvent[] = [];
		for (const row of rows) {
			const event = hydrateWorkspaceEventRow(row);
			if (event !== null) events.push(event);
		}
		return { events, cursorExpired: false, invalidCursor: false };
	}

	/**
	 * Deletes rows older than `maxAgeMs` and then trims the oldest rows above
	 * `maxEvents`. `workspace_event_seq.last_id` is never lowered.
	 */
	prune(now?: Date | string | number): number {
		return this.pruneInternal(this.resolveNow(now));
	}

	/** Wraps `work` in the database's transaction/savepoint support. */
	transaction<T>(work: () => T): T {
		return this.db.transaction(work)();
	}

	private allocateId(): number {
		this.db
			.query(
				`UPDATE ${WORKSPACE_EVENT_SEQ_TABLE}
         SET last_id = last_id + 1
         WHERE id = 1`,
			)
			.run();
		const row = this.db
			.query<HeadRow, []>(
				`SELECT last_id FROM ${WORKSPACE_EVENT_SEQ_TABLE} WHERE id = 1`,
			)
			.get();
		const id = Number(row?.last_id ?? 0);
		if (!Number.isSafeInteger(id) || id <= 0) {
			throw new Error("Workspace event sequence allocation failed");
		}
		return id;
	}

	private pruneInternal(now: Date): number {
		const nowMs = now.getTime();
		if (!Number.isFinite(nowMs)) return 0;
		let deleted = 0;
		if (Number.isFinite(this.maxAgeMs)) {
			const cutoff = new Date(nowMs - this.maxAgeMs).toISOString();
			const ageResult = this.db
				.query(`DELETE FROM ${WORKSPACE_EVENTS_TABLE} WHERE at < ?`)
				.run(cutoff);
			deleted += Number(ageResult.changes ?? 0);
		}
		if (Number.isFinite(this.maxEvents)) {
			const countRow = this.db
				.query<CountRow, []>(
					`SELECT COUNT(*) AS count FROM ${WORKSPACE_EVENTS_TABLE}`,
				)
				.get();
			const count = Number(countRow?.count ?? 0);
			const excess = count - this.maxEvents;
			if (excess > 0) {
				const countResult = this.db
					.query(
						`DELETE FROM ${WORKSPACE_EVENTS_TABLE}
             WHERE id IN (
               SELECT id FROM ${WORKSPACE_EVENTS_TABLE}
               ORDER BY id ASC
               LIMIT ?
             )`,
					)
					.run(excess);
				deleted += Number(countResult.changes ?? 0);
			}
		}
		return deleted;
	}

	private resolveNow(now?: Date | string | number): Date {
		if (now === undefined) return this.clock();
		const ms =
			now instanceof Date
				? now.getTime()
				: typeof now === "number"
					? now
					: Date.parse(now);
		return Number.isFinite(ms) ? new Date(ms) : this.clock();
	}
}

function normalizeRetentionLimit(
	value: number | undefined,
	fallback: number,
): number {
	if (value === undefined) return fallback;
	if (value === Number.POSITIVE_INFINITY) return value;
	if (!Number.isFinite(value)) return fallback;
	return Math.max(0, Math.floor(value));
}

function hydrateWorkspaceEventRow(
	row: WorkspaceEventRow,
): WorkspaceEvent | null {
	try {
		const parsed = JSON.parse(row.payload_json) as unknown;
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			return null;
		}
		const id = Number(row.id);
		if (!Number.isSafeInteger(id)) return null;
		const event: Record<string, unknown> = {
			...(parsed as Record<string, unknown>),
			id,
			type: String(row.type),
			at: String(row.at),
		};
		if (
			Number(row.schema_version) === WORKSPACE_EVENT_SCHEMA_VERSION &&
			event.eventSchemaVersion === undefined
		) {
			event.eventSchemaVersion = WORKSPACE_EVENT_SCHEMA_VERSION;
		}
		return event as unknown as WorkspaceEvent;
	} catch {
		return null;
	}
}

export default SqliteWorkspaceEventStore;
