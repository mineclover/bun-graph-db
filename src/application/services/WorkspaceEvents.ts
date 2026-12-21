/**
 * In-process feed of workspace activity: plans, claims, row locks, committed
 * revisions, and the outcome of raw node writes. Services publish to a
 * {@link WorkspaceEventSink}; transports (the SSE route) subscribe to the
 * {@link WorkspaceEventBus}. Events describe state that already changed, so a
 * subscriber that missed some reloads a snapshot instead of replaying.
 *
 * With a durable {@link WorkspaceEventStore} attached the bus appends
 * state-changing events inside the caller's SQLite transaction, persists a
 * monotonic sequence across restarts, and replays events by cursor for SSE
 * `Last-Event-ID` resume.
 *
 * Portable: no Node built-ins, so embedded and worker bundles can carry it.
 */

import {
	normalizeScope,
	type Scope,
} from "@/application/occupancy/core/index.js";
import type {
	OccupancyMode,
	OccupancyViolationKind,
} from "./OccupancyPolicy.js";

/** Additive event schema version for Q13 dual-read fields. */
export const WORKSPACE_EVENT_SCHEMA_VERSION = 1 as const;

export type WorkspaceEventLegacyScope = "node" | "subtree";
export type WorkspaceEventScopeValue = WorkspaceEventLegacyScope | Scope;
export type WorkspaceEventDepth = "self" | "subtree";

export interface WorkspacePlanEvent {
	type: "plan";
	tableId: string;
	nodeId: string;
	agentId: string;
	planId: string;
	properties: string[];
	notice: string | null;
	expiresAt: string | null;
	/** Space-relative path when the register targets a hub path node. */
	path?: string;
	/** Path occupancy scope (`node` or `subtree`) when known. */
	scope?: WorkspaceEventScopeValue;
	/** Intent metadata value (hub plans carry `path` and `scope`). */
	metadata?: Record<string, unknown> | null;
	value?: Record<string, unknown> | null;
}

export interface WorkspaceClaimEventClaim {
	claimId: string;
	tableId: string;
	nodeId: string;
	agentId: string;
	planId: string;
	properties: string[];
	status: string;
	notice: string | null;
	handoffSummary: string | null;
	resultingVersion: number | null;
	expiresAt: string;
	/** Space-relative path when the claim targets a hub path node. */
	path?: string;
	/** Path occupancy scope (`node` or `subtree`) when known. */
	scope?: WorkspaceEventScopeValue;
	/** Hub claim metadata, including `path` and `scope`. */
	metadata?: Record<string, unknown> | null;
}

/** A claim was taken, refreshed, updated, completed, or aborted. */
export interface WorkspaceClaimEvent {
	type: "claim";
	claim: WorkspaceClaimEventClaim;
	/** Mirror of `claim.path` for subscribers that read top-level fields. */
	path?: string;
	scope?: WorkspaceEventScopeValue;
	metadata?: Record<string, unknown> | null;
}

/** A whole-row lease was taken or refreshed (`held`) or given up (`released`). */
export interface WorkspaceLockEvent {
	type: "lock";
	state: "held" | "released";
	tableId: string | null;
	nodeId: string;
	ownerId: string;
	expiresAt: string | null;
	/** Space-relative path when the lock targets a hub path node. */
	path?: string;
	/** Row locks always cover `subtree` when attached to a hub path. */
	scope?: WorkspaceEventScopeValue;
	metadata?: Record<string, unknown> | null;
}

/** A revision was committed to the change log. */
export interface WorkspaceChangeEvent {
	type: "change";
	seq: number;
	tableId: string;
	nodeId: string;
	op: string;
	version: number;
	actorId: string | null;
	properties: string[];
}

export type NodeWriteOutcome = "ok" | "warned" | "blocked";

export interface NodeWriteHolder {
	holderId: string;
	kind: OccupancyViolationKind;
	properties: string[];
}

/**
 * A raw node write (GraphQL, REST, MCP) and what the occupancy policy made of
 * it: `ok` with no foreign occupancy, `warned` when it went through over
 * occupancy, `blocked` when enforce stopped it. `*` among the properties means
 * the whole node, as for a delete.
 */
export interface WorkspaceWriteEvent {
	type: "write";
	tableId: string;
	tableIdentifier: string | null;
	nodeId: string;
	actorId: string | null;
	properties: string[];
	outcome: NodeWriteOutcome;
	mode: OccupancyMode | null;
	holders: NodeWriteHolder[];
	/** Where the write was observed: hook, hub tool, or filesystem watcher. */
	source?: "hook" | "hub" | "watcher";
	/** Space-relative path for hub path writes. */
	path?: string;
}

/** A directory entry was created, deleted, or moved in a hub space mirror. */
export interface WorkspacePathEvent {
	type: "path";
	tableId: string;
	tableIdentifier: string | null;
	op: "created" | "deleted" | "moved";
	path: string;
	fromPath?: string;
	kind: "dir" | "file" | "pending";
	nodeId?: string;
}

/** Current occupancy holder reported with an untracked mirror change. */
export interface WorkspaceUntrackedHolder {
	holderId: string;
	kind: OccupancyViolationKind;
	claimId: string | null;
	planId: string | null;
}

/**
 * The mirror observed a file write that no hook or hub write report matched
 * within the grace window. `holders` lists the live occupancies overlapping
 * that path at detection time.
 */
export interface WorkspaceUntrackedEvent {
	type: "untracked";
	tableId: string;
	tableIdentifier: string | null;
	path: string;
	holders: WorkspaceUntrackedHolder[];
}

/** State changed in bulk (a merged CRDT snapshot); subscribers reload. */
export interface WorkspaceResyncEvent {
	type: "resync";
	reason: string;
	/**
	 * Tables affected by the resync when known. Omitted means the event is
	 * broadcast to every subscriber (backwards-compatible default).
	 */
	tableIds?: string[];
}

export type WorkspaceEventPayload =
	| WorkspacePlanEvent
	| WorkspaceClaimEvent
	| WorkspaceLockEvent
	| WorkspaceChangeEvent
	| WorkspaceWriteEvent
	| WorkspacePathEvent
	| WorkspaceUntrackedEvent
	| WorkspaceResyncEvent;

export type WorkspaceEvent = WorkspaceEventPayload & {
	/** Persistent, strictly increasing across restarts (or process-local without a store). */
	id: number;
	at: string;
	/**
	 * Q13 additive schema marker. Legacy events keep their string `scope` field
	 * and carry `depth`/`protocolScope` alongside it.
	 */
	eventSchemaVersion?: 1;
	/** Scope depth dual-read from either a structured `scope` or legacy string. */
	depth?: WorkspaceEventDepth;
	/** Structured protocol v1 scope when it can be derived from the payload. */
	protocolScope?: Scope;
};

export type WorkspaceEventListener = (event: WorkspaceEvent) => void;

export interface WorkspaceEventSink {
	publish(payload: WorkspaceEventPayload): void;
	/**
	 * Runs synchronous `work` and publishes the events it produced only if it
	 * returns; if it throws, they are dropped. Nested calls join the outermost
	 * one, so a service calling another inside its transaction publishes nothing
	 * when the outer transaction rolls back.
	 */
	atomically<T>(work: () => T): T;
	/** Lets publishers skip building events nobody receives. */
	hasListeners(): boolean;
	/**
	 * Whether publishing can have an effect: live SSE listeners exist or a
	 * durable event store will persist the event even with zero listeners.
	 */
	shouldPublish(): boolean;
}

/** Sink for runtimes and tests that do not observe workspace activity. */
export const SILENT_WORKSPACE_EVENTS: WorkspaceEventSink = {
	publish: () => {},
	atomically: (work) => work(),
	hasListeners: () => false,
	shouldPublish: () => false,
};

export interface WorkspaceEventReadResult {
	events: WorkspaceEvent[];
	cursorExpired: boolean;
	invalidCursor: boolean;
}

export type ParsedWorkspaceEventCursor =
	| { valid: true; cursor: number }
	| { valid: false };

export interface WorkspaceEventAppendOptions {
	at?: string;
}

/**
 * Durable store contract used by {@link WorkspaceEventBus}. The SQLite
 * implementation lives in `SqliteWorkspaceEventStore.ts`; tests may supply a
 * lightweight implementation.
 */
export interface WorkspaceEventStore {
	append(
		payload: WorkspaceEventPayload,
		options?: WorkspaceEventAppendOptions,
	): WorkspaceEvent;
	getHeadId(): number;
	getOldestId(): number | null;
	readSince(cursor: unknown, limit?: number): WorkspaceEventReadResult;
	transaction?<T>(work: () => T): T;
	prune?(now?: Date | string | number): number;
}

export interface WorkspaceEventBusOptions {
	now?: () => Date;
	store?: WorkspaceEventStore;
}

export interface WorkspaceEventScopeInput {
	readonly type?: string;
	readonly scope?: WorkspaceEventScopeValue | null;
	readonly depth?: WorkspaceEventDepth;
	readonly protocolScope?: Scope | null;
	readonly eventSchemaVersion?: number;
	readonly space?: unknown;
	readonly tableId?: unknown;
	readonly nodeId?: unknown;
	readonly path?: unknown;
	readonly claim?: {
		readonly tableId?: unknown;
		readonly nodeId?: unknown;
		readonly path?: unknown;
		readonly scope?: unknown;
		readonly depth?: unknown;
	} | null;
}

function isStructuredScope(value: unknown): value is Scope {
	if (value === null || typeof value !== "object") return false;
	return typeof (value as { space?: unknown }).space === "string";
}

function firstNonEmptyString(...values: readonly unknown[]): string | null {
	for (const value of values) {
		if (typeof value === "string" && value.trim().length > 0) return value;
	}
	return null;
}

function legacyEventPath(event: WorkspaceEventScopeInput): string[] {
	const rawPath = event.path ?? event.claim?.path;
	if (Array.isArray(rawPath)) {
		return rawPath.filter(
			(segment): segment is string =>
				typeof segment === "string" && segment.length > 0,
		);
	}
	if (typeof rawPath === "string") {
		if (rawPath.length === 0) return [];
		return rawPath.split("/").filter((segment) => segment.length > 0);
	}
	const nodeId = firstNonEmptyString(event.nodeId, event.claim?.nodeId);
	return nodeId === null ? [] : [nodeId];
}

/**
 * Q13 dual-read helper: accepts either a structured protocol v1 `scope`
 * (`{ space, path, depth, facets }`, optionally under `protocolScope`) or the
 * legacy string `scope: "node" | "subtree"` plus additive `depth`.
 */
export function normalizeEventScope(
	event: WorkspaceEventScopeInput | null | undefined,
): Scope | null {
	if (!event || typeof event !== "object") return null;
	const structured = isStructuredScope(event.protocolScope)
		? event.protocolScope
		: isStructuredScope(event.scope)
			? event.scope
			: null;
	if (structured !== null) {
		try {
			return normalizeScope(structured);
		} catch {
			return null;
		}
	}
	const claimStructured = event.claim?.scope;
	if (isStructuredScope(claimStructured)) {
		try {
			return normalizeScope(claimStructured);
		} catch {
			return null;
		}
	}
	const legacyScope =
		event.scope === "node" || event.scope === "subtree"
			? event.scope
			: claimStructured === "node" || claimStructured === "subtree"
				? claimStructured
				: null;
	const explicitDepth = normalizeEventDepth(event);
	if (legacyScope === null && explicitDepth === null) return null;
	const depth =
		explicitDepth ?? (legacyScope === "subtree" ? "subtree" : "self");
	const space = firstNonEmptyString(
		event.space,
		event.tableId,
		event.claim?.tableId,
	);
	if (space === null) return null;
	try {
		return normalizeScope({
			space,
			path: legacyEventPath(event),
			depth,
			facets: "*",
		});
	} catch {
		return null;
	}
}

/** Reads `depth` from either a structured scope object or legacy fields. */
export function normalizeEventDepth(
	event: WorkspaceEventScopeInput | null | undefined,
): WorkspaceEventDepth | null {
	if (!event || typeof event !== "object") return null;
	if (event.depth === "self" || event.depth === "subtree") return event.depth;
	if (
		isStructuredScope(event.protocolScope) &&
		(event.protocolScope.depth === "self" ||
			event.protocolScope.depth === "subtree")
	) {
		return event.protocolScope.depth;
	}
	if (isStructuredScope(event.scope)) {
		if (event.scope.depth === "self" || event.scope.depth === "subtree") {
			return event.scope.depth;
		}
		return null;
	}
	if (event.scope === "subtree") return "subtree";
	if (event.scope === "node") return "self";
	if (event.claim?.depth === "self" || event.claim?.depth === "subtree") {
		return event.claim.depth;
	}
	const claimScope = event.claim?.scope;
	if (isStructuredScope(claimScope)) {
		if (claimScope.depth === "self" || claimScope.depth === "subtree") {
			return claimScope.depth;
		}
		return null;
	}
	if (claimScope === "subtree") return "subtree";
	if (claimScope === "node") return "self";
	return null;
}

/**
 * Builds a delivered/persisted event with additive Q13 fields. Existing
 * payload fields (including legacy string `scope`) are preserved unchanged.
 */
export function createWorkspaceEvent(
	payload: WorkspaceEventPayload,
	id: number,
	at: string,
): WorkspaceEvent {
	const depth = normalizeEventDepth(payload);
	const protocolScope = normalizeEventScope(payload);
	const event: Record<string, unknown> = {
		...payload,
		id,
		at,
		eventSchemaVersion: WORKSPACE_EVENT_SCHEMA_VERSION,
	};
	if (depth !== null) event.depth = depth;
	if (protocolScope !== null) event.protocolScope = protocolScope;
	return event as unknown as WorkspaceEvent;
}

/** Parses a resume cursor (`0`, `"12"`, ...) into a non-negative safe integer. */
export function parseWorkspaceEventCursor(
	raw: unknown,
): ParsedWorkspaceEventCursor {
	if (typeof raw === "number") {
		if (!Number.isSafeInteger(raw) || raw < 0) return { valid: false };
		return { valid: true, cursor: raw };
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (!/^\d+$/.test(trimmed)) return { valid: false };
		const value = Number(trimmed);
		if (!Number.isSafeInteger(value) || value < 0) return { valid: false };
		return { valid: true, cursor: value };
	}
	return { valid: false };
}

/**
 * Control frames (`ready`, keep-alive comments, and synthetic cursor-expired /
 * invalid-cursor `resync` frames) are never appended to the durable log.
 */
export function isDurableWorkspaceEventPayload(
	payload: WorkspaceEventPayload,
): boolean {
	return !(
		payload.type === "resync" &&
		(payload.reason === "cursor_expired" ||
			payload.reason === "invalid_cursor")
	);
}

export class WorkspaceEventBus implements WorkspaceEventSink {
	private readonly listeners = new Set<WorkspaceEventListener>();
	private nextId = 1;
	private depth = 0;
	private pending: WorkspaceEventPayload[] = [];
	private pendingEvents: WorkspaceEvent[] = [];
	private readonly now: () => Date;
	private readonly store?: WorkspaceEventStore;

	constructor(
		nowOrOptions: (() => Date) | WorkspaceEventBusOptions = () => new Date(),
		store?: WorkspaceEventStore,
	) {
		if (typeof nowOrOptions === "function") {
			this.now = nowOrOptions;
			this.store = store;
		} else {
			this.now = nowOrOptions.now ?? (() => new Date());
			this.store = nowOrOptions.store;
		}
	}

	subscribe(listener: WorkspaceEventListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	hasListeners(): boolean {
		return this.listeners.size > 0;
	}

	shouldPublish(): boolean {
		return this.listeners.size > 0 || this.store !== undefined;
	}

	/**
	 * Id of the last delivered event. A snapshot read synchronously after this
	 * reflects exactly the events up to it, so a subscriber skips those.
	 */
	lastEventId(): number {
		return this.getHeadId();
	}

	/** Persistent monotonic high-water mark (`0` without a durable store). */
	getHeadId(): number {
		return this.store ? this.store.getHeadId() : this.nextId - 1;
	}

	/** Oldest retained event id, or `null` when the log is empty. */
	getOldestId(): number | null {
		return this.store ? this.store.getOldestId() : this.nextId > 1 ? 1 : null;
	}

	readSince(cursor: unknown, limit?: number): WorkspaceEventReadResult {
		if (this.store) return this.store.readSince(cursor, limit);
		const parsed = parseWorkspaceEventCursor(cursor);
		if (!parsed.valid) {
			return { events: [], cursorExpired: false, invalidCursor: true };
		}
		if (parsed.cursor > this.getHeadId()) {
			return { events: [], cursorExpired: false, invalidCursor: true };
		}
		return { events: [], cursorExpired: false, invalidCursor: false };
	}

	/** Whether events are backed by a durable store. */
	isDurable(): boolean {
		return this.store !== undefined;
	}

	publish(payload: WorkspaceEventPayload): void {
		if (this.depth > 0) {
			if (this.store) {
				this.pendingEvents.push(this.persistEvent(payload));
			} else {
				this.pending.push(payload);
			}
			return;
		}
		if (this.store) {
			this.deliverEvent(this.persistEvent(payload));
			return;
		}
		this.deliver(payload);
	}

	atomically<T>(work: () => T): T {
		if (this.store && this.depth === 0) {
			this.depth = 1;
			let result: T;
			try {
				result = this.store.transaction
					? this.store.transaction(work)
					: work();
			} catch (error) {
				this.depth = 0;
				this.pending = [];
				this.pendingEvents = [];
				throw error;
			}
			this.depth = 0;
			const ready = this.pendingEvents;
			this.pendingEvents = [];
			this.pending = [];
			for (const event of ready) this.deliverEvent(event);
			return result;
		}
		this.depth += 1;
		let result: T;
		try {
			result = work();
		} catch (error) {
			this.depth -= 1;
			if (this.depth === 0) {
				this.pending = [];
				this.pendingEvents = [];
			}
			throw error;
		}
		this.depth -= 1;
		if (this.depth === 0) {
			const readyEvents = this.pendingEvents;
			this.pendingEvents = [];
			const readyPayloads = this.pending;
			this.pending = [];
			for (const event of readyEvents) this.deliverEvent(event);
			for (const payload of readyPayloads) this.deliver(payload);
		}
		return result;
	}

	private persistEvent(payload: WorkspaceEventPayload): WorkspaceEvent {
		const at = this.now().toISOString();
		if (!isDurableWorkspaceEventPayload(payload)) {
			return createWorkspaceEvent(payload, this.getHeadId(), at);
		}
		if (!this.store) {
			return createWorkspaceEvent(payload, this.nextId++, at);
		}
		return this.store.append(payload, { at });
	}

	private deliver(payload: WorkspaceEventPayload): void {
		if (this.listeners.size === 0) return;
		this.deliverEvent(
			createWorkspaceEvent(payload, this.nextId++, this.now().toISOString()),
		);
	}

	private deliverEvent(event: WorkspaceEvent): void {
		if (this.listeners.size === 0) return;
		for (const listener of [...this.listeners]) {
			try {
				listener(event);
			} catch {
				// One failing subscriber must not starve the others or the publisher.
			}
		}
	}
}

/**
 * The canonical table key the event belongs to. `tableIdentifier` is display
 * metadata; matching uses the canonical numeric table id only.
 */
export function workspaceEventTableKeys(event: WorkspaceEventPayload): string[] {
	switch (event.type) {
		case "plan":
		case "change":
		case "write":
		case "path":
		case "untracked":
			return [event.tableId];
		case "claim":
			return [event.claim.tableId];
		case "lock":
			return event.tableId === null ? [] : [event.tableId];
		case "resync":
			return event.tableIds ?? [];
	}
}

/**
 * Whether a subscriber filtering on `tableKeys` should get the event. A
 * `resync` carrying `tableIds` reaches only those tables; an unscoped `resync`
 * still reaches every subscriber.
 */
export function workspaceEventMatchesTable(
	event: WorkspaceEventPayload,
	tableKeys: ReadonlySet<string>,
): boolean {
	if (event.type === "resync") {
		if (event.tableIds === undefined) return true;
		return event.tableIds.some((key) => tableKeys.has(key));
	}
	const keys = workspaceEventTableKeys(event);
	return keys.length === 0 || keys.some((key) => tableKeys.has(key));
}
