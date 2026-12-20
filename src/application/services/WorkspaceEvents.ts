/**
 * In-process feed of workspace activity: plans, claims, row locks, committed
 * revisions, and the outcome of raw node writes. Services publish to a
 * {@link WorkspaceEventSink}; transports (the SSE route) subscribe to the
 * {@link WorkspaceEventBus}. Events describe state that already changed, so a
 * subscriber that missed some reloads a snapshot instead of replaying.
 *
 * Portable: no Node built-ins, so embedded and worker bundles can carry it.
 */

import type { OccupancyMode, OccupancyViolationKind } from "./OccupancyPolicy.js";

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
	scope?: "node" | "subtree";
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
	scope?: "node" | "subtree";
	/** Hub claim metadata, including `path` and `scope`. */
	metadata?: Record<string, unknown> | null;
}

/** A claim was taken, refreshed, updated, completed, or aborted. */
export interface WorkspaceClaimEvent {
	type: "claim";
	claim: WorkspaceClaimEventClaim;
	/** Mirror of `claim.path` for subscribers that read top-level fields. */
	path?: string;
	scope?: "node" | "subtree";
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
	scope?: "node" | "subtree";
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
	/** Process-local, strictly increasing. */
	id: number;
	at: string;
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
}

/** Sink for runtimes and tests that do not observe workspace activity. */
export const SILENT_WORKSPACE_EVENTS: WorkspaceEventSink = {
	publish: () => {},
	atomically: (work) => work(),
	hasListeners: () => false,
};

export class WorkspaceEventBus implements WorkspaceEventSink {
	private readonly listeners = new Set<WorkspaceEventListener>();
	private nextId = 1;
	private depth = 0;
	private pending: WorkspaceEventPayload[] = [];

	constructor(private readonly now: () => Date = () => new Date()) {}

	subscribe(listener: WorkspaceEventListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	hasListeners(): boolean {
		return this.listeners.size > 0;
	}

	/**
	 * Id of the last delivered event. A snapshot read synchronously after this
	 * reflects exactly the events up to it, so a subscriber skips those.
	 */
	lastEventId(): number {
		return this.nextId - 1;
	}

	publish(payload: WorkspaceEventPayload): void {
		if (this.depth > 0) {
			this.pending.push(payload);
			return;
		}
		this.deliver(payload);
	}

	atomically<T>(work: () => T): T {
		this.depth += 1;
		let result: T;
		try {
			result = work();
		} catch (error) {
			this.depth -= 1;
			if (this.depth === 0) this.pending = [];
			throw error;
		}
		this.depth -= 1;
		if (this.depth === 0) {
			const ready = this.pending;
			this.pending = [];
			for (const payload of ready) this.deliver(payload);
		}
		return result;
	}

	private deliver(payload: WorkspaceEventPayload): void {
		if (this.listeners.size === 0) return;
		const event = {
			...payload,
			id: this.nextId++,
			at: this.now().toISOString(),
		} as WorkspaceEvent;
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
 * Every key the event's table is known by. Claims, locks, and revisions carry
 * whatever table key their caller used (numeric id or identifier); node writes
 * carry both.
 */
export function workspaceEventTableKeys(event: WorkspaceEventPayload): string[] {
	switch (event.type) {
		case "plan":
		case "change":
			return [event.tableId];
		case "claim":
			return [event.claim.tableId];
		case "lock":
			return event.tableId === null ? [] : [event.tableId];
		case "write":
			return event.tableIdentifier === null
				? [event.tableId]
				: [event.tableId, event.tableIdentifier];
		case "path":
		case "untracked":
			return event.tableIdentifier === null
				? [event.tableId]
				: [event.tableId, event.tableIdentifier];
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
