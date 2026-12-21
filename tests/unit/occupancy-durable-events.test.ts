import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	normalizeEventDepth,
	normalizeEventScope,
	WORKSPACE_EVENT_SCHEMA_VERSION,
	WorkspaceEventBus,
	type WorkspaceEvent,
	type WorkspacePlanEvent,
	createWorkspaceEvent,
} from "@/application/services/WorkspaceEvents.js";
import {
	DEFAULT_WORKSPACE_EVENT_MAX_AGE_MS,
	DEFAULT_WORKSPACE_EVENT_MAX_EVENTS,
	ensureWorkspaceEventsSchema,
	SqliteWorkspaceEventStore,
} from "@/application/services/SqliteWorkspaceEventStore.js";
import {
	AgentWorkspaceCrdtService,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import { WorkspaceBoardService } from "@/application/services/WorkspaceBoard.js";
import type { NodeWriteContext } from "@/application/services/NodeWriteOccupancyGuard.js";
import type { CreateAttributeUseCase } from "@/application/use-cases/attributes/CreateAttribute.js";
import type { CreateNodeUseCase } from "@/application/use-cases/nodes/CreateNode.js";
import type { CreateTableUseCase } from "@/application/use-cases/tables/CreateTable.js";
import type { IAttributeTypeRepository } from "@/domain/repositories/IAttributeTypeRepository.js";
import type { AsyncLocalNodeWriteContext } from "@/infrastructure/concurrency/AsyncLocalNodeWriteContext.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import { GraphQLTokens } from "@/infrastructure/container/tokens/GraphQLTokens.js";
import { RepositoryTokens } from "@/infrastructure/container/tokens/RepositoryTokens.js";
import { UseCaseTokens } from "@/infrastructure/container/tokens/UseCaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import type { NodeMutations } from "@/presentation/graphql/mutations/NodeMutations.js";
import {
	handleWorkspaceEventStream,
	streamWorkspaceEvents,
} from "@/presentation/http/routes/WorkspaceEventStream.js";
import {
	EventStreamClient,
	type StreamFailure,
	type StreamMessage,
} from "@/presentation/ui/occupancy/EventStreamClient.js";

const containers: DIContainer[] = [];
const tempDirectories: string[] = [];

afterEach(async () => {
	for (const container of containers.splice(0)) {
		await container.dispose();
	}
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function plan(overrides: Partial<WorkspacePlanEvent> = {}): WorkspacePlanEvent {
	return {
		type: "plan",
		tableId: "t1",
		nodeId: "n1",
		agentId: "alice",
		planId: "p1",
		properties: ["owner"],
		notice: null,
		expiresAt: "2099-01-01T00:00:00.000Z",
		...overrides,
	};
}

async function openContainer(databasePath?: string): Promise<{
	container: DIContainer;
	db: ISqliteDatabase;
	bus: WorkspaceEventBus;
}> {
	const container = await createTestContainer(
		databasePath ? { databasePath } : {},
	);
	containers.push(container);
	const db = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
	const bus = await container.resolve<WorkspaceEventBus>(
		CommonTokens.WORKSPACE_EVENT_BUS,
	);
	return { container, db, bus };
}

interface SseFrame {
	id?: string;
	event?: string;
	data?: Record<string, unknown>;
}

function frameReader(body: ReadableStream<Uint8Array>) {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	return {
		async next(): Promise<SseFrame | null> {
			for (;;) {
				const end = buffer.indexOf("\n\n");
				if (end >= 0) {
					const raw = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					const frame: SseFrame = {};
					for (const line of raw.split("\n")) {
						if (line.startsWith("id: ")) frame.id = line.slice(4);
						if (line.startsWith("event: ")) frame.event = line.slice(7);
						if (line.startsWith("data: ")) {
							frame.data = JSON.parse(line.slice(6)) as Record<string, unknown>;
						}
					}
					if (frame.event) return frame;
					continue;
				}
				const { value, done } = await reader.read();
				if (done) return null;
				buffer += decoder.decode(value, { stream: true });
			}
		},
		cancel: () => reader.cancel(),
	};
}

function openStream(
	bus: WorkspaceEventBus,
	options: {
		tableKeys?: readonly string[] | null;
		query?: string;
		headers?: Record<string, string>;
	} = {},
) {
	const url = new URL(
		`http://local/api/workspace/events${options.query ?? ""}`,
	);
	const response = streamWorkspaceEvents(
		new Request(url, { headers: options.headers }),
		bus,
		options.tableKeys ?? null,
		{ keepAliveMs: 0 },
	);
	if (!response.body) throw new Error("Expected an SSE body");
	return { response, frames: frameReader(response.body) };
}

async function readIds(
	frames: ReturnType<typeof frameReader>,
	count: number,
): Promise<SseFrame[]> {
	const collected: SseFrame[] = [];
	for (let index = 0; index < count; index += 1) {
		const frame = await frames.next();
		if (!frame) throw new Error(`Stream ended after ${index} frames`);
		collected.push(frame);
	}
	return collected;
}

describe("WP6 migration v16 durable event schema", () => {
	it("creates workspace_events, workspace_event_seq, and the retention index", async () => {
		const { db } = await openContainer();
		const tables = db
			.query<{ name: string }, []>(
				`SELECT name FROM sqlite_master
         WHERE type = 'table' AND name IN ('workspace_events', 'workspace_event_seq')
         ORDER BY name ASC`,
			)
			.all();
		expect(tables.map((table) => table.name)).toEqual([
			"workspace_event_seq",
			"workspace_events",
		]);
		const columns = db
			.query<
				{ name: string; notnull: number; dflt_value: string | null },
				[]
			>("PRAGMA table_info(workspace_events)")
			.all();
		expect(columns.map((column) => column.name)).toEqual([
			"id",
			"type",
			"at",
			"table_keys_json",
			"payload_json",
			"schema_version",
		]);
		expect(columns.find((column) => column.name === "schema_version")).toMatchObject({
			notnull: 1,
			dflt_value: "1",
		});
		expect(
			db
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_workspace_events_at'",
				)
				.get(),
		).toBeTruthy();
		expect(
			db
				.query<{ id: number; last_id: number }, []>(
					"SELECT id, last_id FROM workspace_event_seq",
				)
				.get(),
		).toEqual({ id: 1, last_id: 0 });
		// Idempotent bootstrap used by containers opened without migrations.
		expect(() => ensureWorkspaceEventsSchema(db)).not.toThrow();
		expect(() => ensureWorkspaceEventsSchema(db)).not.toThrow();
	});
});

describe("WP6 persistent sequence and replay", () => {
	it("persists with zero subscribers and aligns WorkspaceBoard.eventCursor with SSE headId", async () => {
		const { container, db, bus } = await openContainer();
		expect(bus.isDurable()).toBe(true);
		expect(bus.getHeadId()).toBe(0);
		expect(bus.lastEventId()).toBe(0);

		// No listener attached: the event must still be appended to the log.
		bus.publish(plan({ planId: "zero-subscriber" }));
		expect(bus.getHeadId()).toBe(1);
		const count = db
			.query<{ count: number }, []>(
				"SELECT COUNT(*) AS count FROM workspace_events",
			)
			.get();
		expect(Number(count?.count)).toBe(1);
		const store = new SqliteWorkspaceEventStore(db);
		expect(store.readSince(0).events).toMatchObject([
			{ id: 1, type: "plan", planId: "zero-subscriber" },
		]);

		const tableId = "1";
		db.query("INSERT INTO tables (id, identifier, description) VALUES (?, ?, ?)").run(
			tableId,
			"board-table",
			"board fixture",
		);
		const concurrency = await container.resolve<RowConcurrencyService>(
			CommonTokens.ROW_CONCURRENCY_SERVICE,
		);
		const workspaceService = new AgentWorkspaceCrdtService(db, concurrency);
		workspaceService.ensureSchema();
		concurrency.ensureSchema();

		bus.publish(plan({ tableId, planId: "board-cursor" }));
		expect(bus.getHeadId()).toBe(2);
		const board = new WorkspaceBoardService(
			db,
			workspaceService,
			concurrency,
			bus,
		);
		const snapshot = board.snapshot({ tableKey: tableId });
		expect(snapshot.eventCursor).toBe(2);
		expect(snapshot.eventCursor).toBe(bus.getHeadId());
		const cursorlessBoard = new WorkspaceBoardService(
			db,
			workspaceService,
			concurrency,
		);
		expect(cursorlessBoard.snapshot({ tableKey: tableId }).eventCursor).toBe(0);

		const { frames } = openStream(bus);
		const ready = await frames.next();
		expect(ready).toMatchObject({
			event: "ready",
			data: {
				headId: snapshot.eventCursor,
				schemaVersion: WORKSPACE_EVENT_SCHEMA_VERSION,
			},
		});
		await frames.cancel();
	});

	it("persists workspace claims, updates, completions, and raw writes with zero SSE listeners", async () => {
		const { container, db, bus } = await openContainer();
		const workspace = await container.resolve<AgentWorkspaceCrdtService>(
			CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
		);
		const concurrency = await container.resolve<RowConcurrencyService>(
			CommonTokens.ROW_CONCURRENCY_SERVICE,
		);
		const contexts = await container.resolve<AsyncLocalNodeWriteContext>(
			CommonTokens.NODE_WRITE_CONTEXT,
		);
		const nodeMutations = await container.resolve<NodeMutations>(
			GraphQLTokens.NODE_MUTATIONS,
		);
		workspace.ensureSchema();
		concurrency.ensureSchema();

		const createTable = await container.resolve<CreateTableUseCase>(
			UseCaseTokens.CREATE_TABLE_USE_CASE,
		);
		const createAttribute = await container.resolve<CreateAttributeUseCase>(
			UseCaseTokens.CREATE_ATTRIBUTE_USE_CASE,
		);
		const createNode = await container.resolve<CreateNodeUseCase>(
			UseCaseTokens.CREATE_NODE_USE_CASE,
		);
		const attributeTypes = await container.resolve<IAttributeTypeRepository>(
			RepositoryTokens.ATTRIBUTE_TYPE_REPOSITORY,
		);
		const stringType = await attributeTypes.findByIdentifier("string");
		if (!stringType) throw new Error("Expected the built-in string type");
		const { table } = await createTable.execute({
			identifier: "durable-events-table",
			description: "zero listener durable event fixture",
		});
		const { attribute: summary } = await createAttribute.execute({
			tableId: table.id,
			identifier: "summary",
			attributeTypeId: stringType.getId(),
			isRequired: false,
		});
		const { node } = await createNode.execute({
			tableId: table.id,
			content: "durable-node",
			attributes: { summary: "initial" },
		});

		expect(bus.hasListeners()).toBe(false);
		expect(bus.shouldPublish()).toBe(true);

		const claim = workspace.claimWorkspace({
			tableId: table.id,
			nodeId: node.id,
			agentId: "alice",
			planId: "durable-plan",
			properties: ["summary"],
			nowIso: "2030-01-01T00:00:00.000Z",
		});
		workspace.updateWorkspace({
			claimId: claim.claim.claimId,
			agentId: "alice",
			nowIso: "2030-01-01T00:00:01.000Z",
		});

		const context: NodeWriteContext = {
			actorId: "bob",
			occupancy: "advisory",
			reports: [],
		};
		const written = await contexts.run(context, () =>
			nodeMutations.updateNodeAttributeValue(
				{},
				{ nodeId: node.id, attributeId: summary.id, value: "updated" },
			),
		);
		expect(written.success).toBe(true);
		expect(bus.hasListeners()).toBe(false);
		workspace.completeWorkspace({
			claimId: claim.claim.claimId,
			agentId: "alice",
			handoffSummary: "done",
			nowIso: "2030-01-01T00:00:02.000Z",
		});

		const store = new SqliteWorkspaceEventStore(db);
		const persisted = store.readSince(0).events;
		expect(persisted.length).toBeGreaterThanOrEqual(4);
		expect(
			persisted.some(
				(event) =>
					event.type === "claim" &&
					event.claim.claimId === claim.claim.claimId &&
					event.claim.agentId === "alice",
			),
		).toBe(true);
		expect(
			persisted.some(
				(event) =>
					event.type === "write" &&
					event.nodeId === node.id &&
					event.actorId === "bob" &&
					event.outcome === "warned",
			),
		).toBe(true);

		const { frames } = openStream(bus, {
			headers: { "Last-Event-ID": "0" },
		});
		const ready = await frames.next();
		expect(ready).toMatchObject({
			event: "ready",
			data: { headId: persisted.at(-1)?.id ?? 0 },
		});
		const replayed = await readIds(frames, persisted.length);
		expect(replayed.map((frame) => frame.id)).toEqual(
			persisted.map((event) => String(event.id)),
		);
		await frames.cancel();
	});

	it("keeps ids monotonic across DB close/reopen and never reuses pruned ids", async () => {
		const directory = mkdtempSync(join(tmpdir(), "bgdb-wp6-events-"));
		tempDirectories.push(directory);
		const databasePath = join(directory, "events.sqlite");

		const first = await openContainer(databasePath);
		first.bus.publish(plan({ planId: "one" }));
		first.bus.publish(plan({ planId: "two" }));
		first.bus.publish(plan({ planId: "three" }));
		expect(first.bus.getHeadId()).toBe(3);
		expect(first.bus.readSince(0).events.map((event) => event.id)).toEqual([
			1, 2, 3,
		]);

		// Q12 pruning drops the two oldest rows but keeps the sequence high-water mark.
		const retaining = new SqliteWorkspaceEventStore(first.db, {
			maxAgeMs: Number.POSITIVE_INFINITY,
			maxEvents: 1,
		});
		expect(retaining.prune()).toBe(2);
		expect(retaining.getHeadId()).toBe(3);
		expect(retaining.getOldestId()).toBe(3);
		expect(retaining.readSince(0)).toMatchObject({
			events: [],
			cursorExpired: true,
			invalidCursor: false,
		});
		expect(retaining.readSince(2).events.map((event) => event.id)).toEqual([3]);

		await first.container.dispose();
		containers.splice(containers.indexOf(first.container), 1);

		const reopened = await openContainer(databasePath);
		expect(reopened.bus.getHeadId()).toBe(3);
		reopened.bus.publish(plan({ planId: "four" }));
		expect(reopened.bus.getHeadId()).toBe(4);
		const replayed = reopened.bus.readSince(3).events;
		expect(replayed.map((event) => event.id)).toEqual([4]);
		expect(replayed[0]).toMatchObject({ planId: "four" });
		expect(
			reopened.db
				.query<{ last_id: number }, []>(
					"SELECT last_id FROM workspace_event_seq WHERE id = 1",
				)
				.get()?.last_id,
		).toBe(4);
	});

	it("replays gap-free and duplicate-free using Last-Event-ID header priority over ?lastEventId=", async () => {
		const directory = mkdtempSync(join(tmpdir(), "bgdb-wp6-resume-"));
		tempDirectories.push(directory);
		const databasePath = join(directory, "resume.sqlite");

		const first = await openContainer(databasePath);
		for (let index = 1; index <= 5; index += 1) {
			first.bus.publish(plan({ planId: `event-${index}` }));
		}
		expect(first.bus.getHeadId()).toBe(5);

		// Header (2) wins over query (4): replay ids 3, 4, 5.
		const prioritized = openStream(first.bus, {
			headers: { "Last-Event-ID": "2" },
			query: "?lastEventId=4",
		});
		const prioritizedReady = await prioritized.frames.next();
		expect(prioritizedReady).toMatchObject({
			event: "ready",
			data: { headId: 5, schemaVersion: 1 },
		});
		const prioritizedFrames = await readIds(prioritized.frames, 3);
		expect(prioritizedFrames.map((frame) => frame.id)).toEqual(["3", "4", "5"]);
		expect(
			prioritizedFrames.map((frame) => frame.data?.planId),
		).toEqual(["event-3", "event-4", "event-5"]);
		await prioritized.frames.cancel();

		// Restart: new container on the same file resumes with persisted head.
		await first.container.dispose();
		containers.splice(containers.indexOf(first.container), 1);
		const restarted = await openContainer(databasePath);
		restarted.bus.publish(plan({ planId: "event-6" }));
		expect(restarted.bus.getHeadId()).toBe(6);

		const resumed = openStream(restarted.bus, {
			headers: { "Last-Event-ID": "3" },
		});
		expect(await resumed.frames.next()).toMatchObject({
			event: "ready",
			data: { headId: 6 },
		});
		const resumedFrames = await readIds(resumed.frames, 3);
		expect(resumedFrames.map((frame) => frame.id)).toEqual(["4", "5", "6"]);
		expect(resumedFrames.map((frame) => frame.data?.planId)).toEqual([
			"event-4",
			"event-5",
			"event-6",
		]);
		await resumed.frames.cancel();

		// Query-only cursor still resumes.
		const queryResumed = openStream(restarted.bus, {
			query: "?lastEventId=5",
		});
		await queryResumed.frames.next();
		const queryFrames = await readIds(queryResumed.frames, 1);
		expect(queryFrames.map((frame) => frame.id)).toEqual(["6"]);
		await queryResumed.frames.cancel();
	});

	it("emits synthetic non-persisted resync for expired, future, and malformed cursors", async () => {
		const { db, bus } = await openContainer();
		for (let index = 1; index <= 4; index += 1) {
			bus.publish(plan({ planId: `retained-${index}` }));
		}
		// Simulate Q12 retention pruning of ids 1 and 2; sequence stays at 4.
		const pruner = new SqliteWorkspaceEventStore(db, {
			maxAgeMs: Number.POSITIVE_INFINITY,
			maxEvents: 2,
		});
		expect(pruner.prune()).toBe(2);
		const eventsBefore = Number(
			db
				.query<{ count: number }, []>(
					"SELECT COUNT(*) AS count FROM workspace_events",
				)
				.get()?.count ?? -1,
		);

		const expired = openStream(bus, {
			headers: { "Last-Event-ID": "0" },
		});
		expect(await expired.frames.next()).toMatchObject({
			event: "ready",
			data: { headId: 4 },
		});
		const expiredFrame = await expired.frames.next();
		expect(expiredFrame).toMatchObject({
			event: "resync",
			id: "4",
			data: { type: "resync", reason: "cursor_expired" },
		});
		bus.publish(plan({ planId: "after-expired" }));
		const afterExpired = await expired.frames.next();
		expect(afterExpired?.event).toBe("plan");
		expect(afterExpired?.id).toBe("5");
		await expired.frames.cancel();

		const future = openStream(bus, {
			headers: { "Last-Event-ID": "999" },
		});
		expect(await future.frames.next()).toMatchObject({ event: "ready" });
		expect(await future.frames.next()).toMatchObject({
			event: "resync",
			data: { type: "resync", reason: "invalid_cursor" },
		});
		await future.frames.cancel();

		const malformed = openStream(bus, {
			headers: { "Last-Event-ID": "not-a-number" },
		});
		expect(await malformed.frames.next()).toMatchObject({ event: "ready" });
		expect(await malformed.frames.next()).toMatchObject({
			event: "resync",
			data: { type: "resync", reason: "invalid_cursor" },
		});
		await malformed.frames.cancel();

		// Synthetic resync frames were not appended (only the one live event was).
		const eventsAfter = Number(
			db
				.query<{ count: number }, []>(
					"SELECT COUNT(*) AS count FROM workspace_events",
				)
				.get()?.count ?? -1,
		);
		expect(eventsBefore).toBe(2);
		expect(eventsAfter).toBe(3);
		expect(
			db
				.query<{ count: number }, []>(
					"SELECT COUNT(*) AS count FROM workspace_events WHERE type = 'resync'",
				)
				.get()?.count,
		).toBe(0);
	});

	it("handles handleWorkspaceEventStream Last-Event-ID resume like /api/hub/events", async () => {
		const { db, bus } = await openContainer();
		const inserted = db
			.query("INSERT INTO tables (identifier, description) VALUES (?, ?)")
			.run("stream-table", "stream fixture");
		const tableId = String(inserted.lastInsertRowid);
		bus.publish(plan({ tableId, planId: "before-cursor" }));
		bus.publish(plan({ tableId, planId: "after-cursor" }));
		const url = new URL(
			`http://local/api/workspace/events?tableId=${tableId}`,
		);
		const response = handleWorkspaceEventStream(
			new Request(url, { headers: { "Last-Event-ID": "1" } }),
			url,
			bus,
			db,
			{ keepAliveMs: 0 },
		);
		if (!response?.body) throw new Error("Expected stream");
		const frames = frameReader(response.body);
		const ready = await frames.next();
		expect(ready).toMatchObject({
			event: "ready",
			data: { tableKeys: [tableId], headId: 2, schemaVersion: 1 },
		});
		const replayed = await frames.next();
		expect(replayed).toMatchObject({
			event: "plan",
			id: "2",
			data: { planId: "after-cursor" },
		});
		await frames.cancel();
	});
});

describe("WP6 transactional append atomicity", () => {
	it("persists and delivers zero events when atomically throws or rolls back", async () => {
		const { db, bus } = await openContainer();
		const delivered: WorkspaceEvent[] = [];
		const unsubscribe = bus.subscribe((event) => delivered.push(event));

		expect(() =>
			bus.atomically(() => {
				bus.publish(plan({ planId: "rolled-back-transaction" }));
				throw new Error("rollback event transaction");
			}),
		).toThrow("rollback event transaction");
		expect(delivered).toEqual([]);
		expect(bus.getHeadId()).toBe(0);

		// State mutation + event append in the same SQLite transaction roll back together.
		expect(() =>
			bus.atomically(() =>
				db.transaction(() => {
					db.query(
						"INSERT INTO tables (identifier, description) VALUES (?, ?)",
					).run("rolled-back-table", "must not persist");
					bus.publish(plan({ planId: "same-tx" }));
					throw new Error("rollback state transaction");
				})(),
			),
		).toThrow("rollback state transaction");
		expect(delivered).toEqual([]);
		expect(bus.getHeadId()).toBe(0);
		expect(
			db
				.query<{ count: number }, []>(
					"SELECT COUNT(*) AS count FROM tables WHERE identifier = 'rolled-back-table'",
				)
				.get()?.count,
		).toBe(0);
		expect(
			db
				.query<{ count: number }, []>(
					"SELECT COUNT(*) AS count FROM workspace_events",
				)
				.get()?.count,
		).toBe(0);

		// Nested atomically failures roll back every pending event too.
		expect(() =>
			bus.atomically(() => {
				bus.atomically(() => {
					bus.publish(plan({ planId: "nested" }));
				});
				throw new Error("nested outer rollback");
			}),
		).toThrow("nested outer rollback");
		expect(delivered).toEqual([]);
		expect(bus.getHeadId()).toBe(0);

		// Committed work persists and delivers only after commit.
		let persistedInsideListener = -1;
		const stopChecking = bus.subscribe(() => {
			persistedInsideListener = Number(
				db
					.query<{ count: number }, []>(
						"SELECT COUNT(*) AS count FROM workspace_events",
					)
					.get()?.count ?? 0,
			);
		});
		const result = bus.atomically(() => {
			bus.publish(plan({ planId: "committed" }));
			expect(delivered).toEqual([]);
			return "ok";
		});
		stopChecking();
		expect(result).toBe("ok");
		expect(delivered).toHaveLength(1);
		expect(delivered[0]).toMatchObject({ id: 1, planId: "committed" });
		expect(persistedInsideListener).toBe(1);
		unsubscribe();
	});
});

describe("WP6 Q12 retention pruning", () => {
	it("prunes by max-age and max-count while keeping the sequence monotonic", async () => {
		expect(DEFAULT_WORKSPACE_EVENT_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
		expect(DEFAULT_WORKSPACE_EVENT_MAX_EVENTS).toBe(100_000);

		const { db } = await openContainer();
		let now = new Date("2030-01-01T00:00:00.000Z");
		const clock = () => now;
		const store = new SqliteWorkspaceEventStore(db, {
			maxAgeMs: 1_000,
			maxEvents: 3,
			now: clock,
		});
		const bus = new WorkspaceEventBus(clock, store);

		for (let index = 1; index <= 5; index += 1) {
			bus.publish(plan({ planId: `count-${index}` }));
		}
		expect(store.getHeadId()).toBe(5);
		expect(store.getOldestId()).toBe(3);
		expect(store.readSince(0)).toMatchObject({
			events: [],
			cursorExpired: true,
			invalidCursor: false,
		});
		expect(store.readSince(1)).toMatchObject({
			events: [],
			cursorExpired: true,
		});
		expect(store.readSince(2).events.map((event) => event.id)).toEqual([
			3, 4, 5,
		]);
		expect(store.readSince(2, 2).events.map((event) => event.id)).toEqual([
			3, 4,
		]);

		// Advance beyond the 24h-style age window: old rows go, head stays.
		now = new Date(now.getTime() + 5_000);
		bus.publish(plan({ planId: "age-6" }));
		expect(store.getHeadId()).toBe(6);
		expect(store.getOldestId()).toBe(6);
		expect(store.readSince(0)).toMatchObject({
			events: [],
			cursorExpired: true,
		});
		expect(store.readSince(5).events.map((event) => event.id)).toEqual([6]);
		expect(
			db
				.query<{ last_id: number }, []>(
					"SELECT last_id FROM workspace_event_seq WHERE id = 1",
				)
				.get()?.last_id,
		).toBe(6);

		// Direct prune respects the clock and never resets the high-water mark.
		now = new Date(now.getTime() + 10_000);
		expect(store.prune()).toBe(1);
		expect(store.getHeadId()).toBe(6);
		expect(store.getOldestId()).toBeNull();
		bus.publish(plan({ planId: "after-prune" }));
		expect(store.getHeadId()).toBe(7);
		expect(store.readSince(6).events.map((event) => event.id)).toEqual([7]);
	});
});

describe("WP6 N-14 resync.tableIds filtering", () => {
	it("preserves tableIds scoping on both replay and live delivery", async () => {
		const { bus } = await openContainer();
		bus.publish(plan({ tableId: "tA", planId: "a-1" }));
		bus.publish(plan({ tableId: "tB", planId: "b-1" }));
		bus.publish({ type: "resync", reason: "crdt-merge", tableIds: ["tA"] });
		bus.publish({ type: "resync", reason: "crdt-merge" });
		bus.publish(plan({ tableId: "tA", planId: "a-2" }));
		bus.publish(plan({ tableId: "tB", planId: "b-2" }));

		const { frames } = openStream(bus, {
			tableKeys: ["tA"],
			headers: { "Last-Event-ID": "0" },
		});
		const ready = await frames.next();
		expect(ready).toMatchObject({
			event: "ready",
			data: { tableKeys: ["tA"], headId: 6 },
		});
		const replayed = await readIds(frames, 4);
		expect(
			replayed.map((frame) => [frame.event, frame.id, frame.data?.planId]),
		).toEqual([
			["plan", "1", "a-1"],
			["resync", "3", undefined],
			["resync", "4", undefined],
			["plan", "5", "a-2"],
		]);
		expect(replayed[1]?.data).toMatchObject({ tableIds: ["tA"] });
		expect(replayed[2]?.data).toMatchObject({ type: "resync" });
		expect(replayed[2]?.data?.tableIds).toBeUndefined();

		// Live: other-table events and other-table-scoped resyncs are filtered out.
		bus.publish(plan({ tableId: "tB", planId: "b-3" }));
		bus.publish(plan({ tableId: "tA", planId: "a-3" }));
		bus.publish({ type: "resync", reason: "crdt-merge", tableIds: ["tB"] });
		bus.publish({ type: "resync", reason: "crdt-merge" });
		bus.publish(plan({ tableId: "tB", planId: "b-4" }));
		bus.publish(plan({ tableId: "tA", planId: "a-4" }));
		const live = await readIds(frames, 3);
		expect(
			live.map((frame) => [frame.event, frame.id, frame.data?.planId]),
		).toEqual([
			["plan", "8", "a-3"],
			["resync", "10", undefined],
			["plan", "12", "a-4"],
		]);
		await frames.cancel();
	});
});

describe("WP6 Q13 dual-read event schema", () => {
	it("reads structured Scope objects and legacy scope/depth strings", () => {
		const structuredScope = {
			space: "t1",
			path: ["n1"],
			depth: "self" as const,
			facets: ["owner"] as const,
		};
		expect(
			normalizeEventScope({
				type: "plan",
				scope: structuredScope,
				eventSchemaVersion: 1,
			}),
		).toEqual(structuredScope);
		expect(
			normalizeEventDepth({
				type: "plan",
				scope: structuredScope,
				eventSchemaVersion: 1,
			}),
		).toBe("self");

		const legacySubtree = plan({
			tableId: "t1",
			nodeId: "n1",
			scope: "subtree",
		});
		expect(normalizeEventScope(legacySubtree)).toEqual({
			space: "t1",
			path: ["n1"],
			depth: "subtree",
			facets: "*",
		});
		expect(normalizeEventDepth(legacySubtree)).toBe("subtree");
		const legacyNode = plan({ tableId: "t1", nodeId: "n1", scope: "node" });
		expect(normalizeEventDepth(legacyNode)).toBe("self");
		expect(normalizeEventScope(legacyNode)).toEqual({
			space: "t1",
			path: ["n1"],
			depth: "self",
			facets: "*",
		});

		// Delivered events preserve the legacy string field and add Q13 fields.
		const bus = new WorkspaceEventBus(() => new Date("2030-01-01T00:00:00.000Z"));
		const seen: WorkspaceEvent[] = [];
		bus.subscribe((event) => seen.push(event));
		bus.publish(legacySubtree);
		expect(seen[0]).toMatchObject({
			id: 1,
			scope: "subtree",
			depth: "subtree",
			eventSchemaVersion: 1,
			protocolScope: {
				space: "t1",
				path: ["n1"],
				depth: "subtree",
				facets: "*",
			},
		});
		expect(
			createWorkspaceEvent(legacySubtree, 2, "2030-01-01T00:00:00.000Z"),
		).toMatchObject({
			id: 2,
			scope: "subtree",
			depth: "subtree",
			protocolScope: { space: "t1", depth: "subtree" },
		});
	});
});

describe("WP6 EventStreamClient cursor resume", () => {
	function streamResponse(frames: string[]): Response {
		const encoder = new TextEncoder();
		return new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					for (const frame of frames) controller.enqueue(encoder.encode(frame));
					controller.close();
				},
			}),
			{ status: 200, headers: { "Content-Type": "text/event-stream" } },
		);
	}

	it("sends Last-Event-ID on reconnect, seeds from board cursor, handles resync and Q13 shapes", async () => {
		const seenHeaders: Array<string | null> = [];
		let calls = 0;
		const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			calls += 1;
			seenHeaders.push(new Headers(init?.headers).get("Last-Event-ID"));
			if (calls === 1) {
				return streamResponse([
					"retry: 1\n\n",
					'event: ready\ndata: {"headId":0,"schemaVersion":1}\n\n',
					'id: 7\nevent: claim\ndata: {"id":7,"type":"claim","claim":{"claimId":"c1"}}\n\n',
				]);
			}
			return streamResponse([
				'id: 8\nevent: plan\ndata: {"id":8,"type":"plan","tableId":"t1","nodeId":"n1","scope":"subtree"}\n\n',
				'id: 9\nevent: resync\ndata: {"id":9,"type":"resync","reason":"cursor_expired"}\n\n',
			]);
		}) as typeof fetch;

		const messages: StreamMessage[] = [];
		const resyncs: Array<Record<string, unknown>> = [];
		const events: Array<Record<string, unknown>> = [];
		const failures: StreamFailure[] = [];
		let settle: () => void = () => {};
		const finished = new Promise<void>((resolve) => {
			settle = resolve;
		});
		const client = new EventStreamClient(
			"/events",
			{
				onMessage: (message) => {
					messages.push(message);
					if (messages.some((entry) => entry.event === "resync")) settle();
				},
				onEvent: (event) => events.push(event),
				onResync: (event) => resyncs.push(event),
				onFailure: (failure) => failures.push(failure),
			},
			{ fetch: fakeFetch, initialCursor: 0 },
		);
		client.setCursor(0);
		client.open();
		await finished;
		client.close();

		expect(seenHeaders.slice(0, 2)).toEqual(["0", "7"]);
		expect(messages.map((message) => message.event)).toEqual([
			"ready",
			"claim",
			"plan",
			"resync",
		]);
		expect(client.getLastEventId()).toBe("9");
		expect(failures[0]).toMatchObject({ kind: "disconnected", status: 200 });
		expect(resyncs[0]).toMatchObject({
			type: "resync",
			reason: "cursor_expired",
		});
		expect(events.find((event) => event.type === "plan")).toMatchObject({
			type: "plan",
			scope: "subtree",
			depth: "subtree",
			eventSchemaVersion: 1,
			protocolScope: {
				space: "t1",
				path: ["n1"],
				depth: "subtree",
			},
		});
	});
});

describe("WP6 static portability checks", () => {
	it("keeps WorkspaceEvents, SqliteWorkspaceEventStore, and EventStreamClient free of node:* imports", () => {
		for (const file of [
			"src/application/services/WorkspaceEvents.ts",
			"src/application/services/SqliteWorkspaceEventStore.ts",
			"src/presentation/ui/occupancy/EventStreamClient.ts",
		]) {
			const source = readFileSync(file, "utf8");
			expect(source).not.toMatch(/(?:from|import)\s*\(?["']node:/);
			expect(source).not.toMatch(/require\(["']node:/);
		}
	});
});
