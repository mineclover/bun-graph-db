import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentWorkspaceCrdtService } from "@/application/services/AgentWorkspaceCrdtService.js";
import type { NodeWriteContext } from "@/application/services/NodeWriteOccupancyGuard.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import { TableSchemaProjectionService } from "@/application/services/TableSchemaProjectionService.js";
import {
	WorkspaceBoardNotFoundError,
	WorkspaceBoardService,
} from "@/application/services/WorkspaceBoard.js";
import {
	type WorkspaceEvent,
	WorkspaceEventBus,
	type WorkspaceEventPayload,
	workspaceEventMatchesTable,
} from "@/application/services/WorkspaceEvents.js";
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
import { handleWorkspaceBoardRoute } from "@/presentation/http/routes/WorkspaceBoardRoutes.js";
import { handleWorkspaceEventStream } from "@/presentation/http/routes/WorkspaceEventStream.js";
import {
	EventStreamClient,
	SseParser,
	type StreamFailure,
	type StreamMessage,
} from "@/presentation/ui/occupancy/EventStreamClient.js";
import { OccupancyBoardState } from "@/presentation/ui/occupancy/OccupancyBoardState.js";

const PLAN: WorkspaceEventPayload = {
	type: "plan",
	tableId: "tasks",
	nodeId: "1",
	agentId: "alice",
	planId: "p1",
	properties: ["owner"],
	notice: null,
	expiresAt: "2099-01-01T00:00:00.000Z",
};

describe("WorkspaceEventBus", () => {
	it("numbers events and delivers them to every listener", () => {
		const bus = new WorkspaceEventBus(() => new Date("2026-01-01T00:00:00Z"));
		const first: WorkspaceEvent[] = [];
		const second: WorkspaceEvent[] = [];
		bus.subscribe((event) => first.push(event));
		const unsubscribe = bus.subscribe((event) => second.push(event));

		bus.publish(PLAN);
		unsubscribe();
		bus.publish({ ...PLAN, planId: "p2" });

		expect(first.map((event) => event.id)).toEqual([1, 2]);
		expect(first[0]?.at).toBe("2026-01-01T00:00:00.000Z");
		expect(second.map((event) => event.id)).toEqual([1]);
		expect(bus.lastEventId()).toBe(2);
	});

	it("holds events inside atomically until the outermost work returns", () => {
		const bus = new WorkspaceEventBus();
		const seen: WorkspaceEvent[] = [];
		bus.subscribe((event) => seen.push(event));

		const result = bus.atomically(() => {
			bus.publish(PLAN);
			bus.atomically(() => bus.publish({ ...PLAN, planId: "inner" }));
			expect(seen).toHaveLength(0);
			return "done";
		});

		expect(result).toBe("done");
		expect(seen.map((event) => event.type === "plan" && event.planId)).toEqual([
			"p1",
			"inner",
		]);
	});

	it("drops events of work that throws", () => {
		const bus = new WorkspaceEventBus();
		const seen: WorkspaceEvent[] = [];
		bus.subscribe((event) => seen.push(event));

		expect(() =>
			bus.atomically(() => {
				bus.publish(PLAN);
				throw new Error("rolled back");
			}),
		).toThrow("rolled back");
		bus.publish({ ...PLAN, planId: "after" });

		expect(seen).toHaveLength(1);
		expect(seen[0]?.type === "plan" && seen[0].planId).toBe("after");
	});

	it("keeps delivering when one listener throws", () => {
		const bus = new WorkspaceEventBus();
		const seen: number[] = [];
		bus.subscribe(() => {
			throw new Error("broken viewer");
		});
		bus.subscribe((event) => seen.push(event.id));

		bus.publish(PLAN);

		expect(seen).toEqual([1]);
	});

	it("matches events to a table by any of its keys", () => {
		expect(workspaceEventMatchesTable(PLAN, new Set(["7", "tasks"]))).toBe(true);
		expect(workspaceEventMatchesTable(PLAN, new Set(["8", "other"]))).toBe(false);
		expect(
			workspaceEventMatchesTable({ type: "resync", reason: "merge" }, new Set(["8"])),
		).toBe(true);
	});
});

interface Fixture {
	tableId: string;
	nodeIds: string[];
	summaryAttrId: string;
	db: ISqliteDatabase;
	bus: WorkspaceEventBus;
	workspace: AgentWorkspaceCrdtService;
	concurrency: RowConcurrencyService;
	contexts: AsyncLocalNodeWriteContext;
	nodeMutations: NodeMutations;
	board: WorkspaceBoardService;
}

const TABLE = "event-tasks";
let container: DIContainer;
let fixture: Fixture;
let events: WorkspaceEvent[];
let unsubscribe: () => void;

async function resolve<T>(token: symbol): Promise<T> {
	return (await container.resolve(token)) as T;
}

async function createFixture(): Promise<Fixture> {
	const createTable = await resolve<CreateTableUseCase>(
		UseCaseTokens.CREATE_TABLE_USE_CASE,
	);
	const createAttribute = await resolve<CreateAttributeUseCase>(
		UseCaseTokens.CREATE_ATTRIBUTE_USE_CASE,
	);
	const createNode = await resolve<CreateNodeUseCase>(
		UseCaseTokens.CREATE_NODE_USE_CASE,
	);
	const attributeTypes = await resolve<IAttributeTypeRepository>(
		RepositoryTokens.ATTRIBUTE_TYPE_REPOSITORY,
	);
	const stringType = await attributeTypes.findByIdentifier("string");
	if (!stringType) throw new Error("Expected the built-in string type");

	const { table } = await createTable.execute({
		identifier: TABLE,
		description: "Event feed",
	});
	await createAttribute.execute({
		tableId: table.id,
		identifier: "owner",
		attributeTypeId: stringType.getId(),
		isRequired: false,
	});
	const { attribute: summary } = await createAttribute.execute({
		tableId: table.id,
		identifier: "summary",
		attributeTypeId: stringType.getId(),
		isRequired: false,
	});
	const nodeIds: string[] = [];
	for (const name of ["first", "second", "third"]) {
		const { node } = await createNode.execute({
			tableId: table.id,
			content: name,
			attributes: { owner: "nobody", summary: `${name} draft` },
		});
		nodeIds.push(node.id);
	}

	const db = await resolve<ISqliteDatabase>(DatabaseTokens.DATABASE_CONNECTION);
	const bus = await resolve<WorkspaceEventBus>(CommonTokens.WORKSPACE_EVENT_BUS);
	const concurrency = await resolve<RowConcurrencyService>(
		CommonTokens.ROW_CONCURRENCY_SERVICE,
	);
	const workspace = new AgentWorkspaceCrdtService(db, concurrency);
	workspace.ensureSchema();

	return {
		tableId: table.id,
		nodeIds,
		summaryAttrId: summary.id,
		db,
		bus,
		workspace,
		concurrency,
		contexts: await resolve<AsyncLocalNodeWriteContext>(
			CommonTokens.NODE_WRITE_CONTEXT,
		),
		nodeMutations: await resolve<NodeMutations>(GraphQLTokens.NODE_MUTATIONS),
		board: new WorkspaceBoardService(db, workspace, concurrency, () =>
			bus.lastEventId(),
		),
	};
}

function nodeId(index: number): string {
	const id = fixture.nodeIds[index];
	if (!id) throw new Error(`No node ${index}`);
	return id;
}

function claim(agentId: string, properties: string[], row = 0) {
	return fixture.workspace.claimWorkspace({
		tableId: TABLE,
		nodeId: nodeId(row),
		agentId,
		planId: `${agentId}-plan`,
		properties,
	});
}

function writeSummary(actorId: string | null, value: string, mode?: "enforce") {
	const write = () =>
		fixture.nodeMutations.updateNodeAttributeValue(
			{},
			{ nodeId: nodeId(0), attributeId: fixture.summaryAttrId, value },
		);
	if (actorId === null) return write();
	const context: NodeWriteContext = { actorId, occupancy: mode, reports: [] };
	return fixture.contexts.run(context, write);
}

function ofType<T extends WorkspaceEvent["type"]>(type: T) {
	return events.filter(
		(event): event is Extract<WorkspaceEvent, { type: T }> => event.type === type,
	);
}

beforeEach(async () => {
	TableSchemaProjectionService.clearCache();
	container = await createTestContainer();
	fixture = await createFixture();
	events = [];
	unsubscribe = fixture.bus.subscribe((event) => events.push(event));
});

afterEach(async () => {
	unsubscribe();
	TableSchemaProjectionService.clearCache();
	await container?.dispose();
});

describe("workspace events from occupancy writes", () => {
	it("publishes plans and the claim lifecycle", () => {
		fixture.workspace.announcePlan({
			tableId: TABLE,
			nodeId: nodeId(0),
			agentId: "alice",
			planId: "alice-plan",
			properties: ["owner"],
			notice: "assigning",
		});
		const { claim: held } = claim("alice", ["owner"]);
		fixture.workspace.completeWorkspace({
			claimId: held.claimId,
			agentId: "alice",
			handoffSummary: "assigned",
			updatedProperties: ["owner"],
			commitRevision: true,
		});

		expect(ofType("plan")).toMatchObject([
			{ agentId: "alice", properties: ["owner"], notice: "assigning" },
		]);
		expect(ofType("claim").map((event) => event.claim.status)).toEqual([
			"claimed",
			"completed",
		]);
		expect(ofType("claim")[1]?.claim.handoffSummary).toBe("assigned");
		expect(ofType("change")).toHaveLength(1);
	});

	it("publishes nothing for a claim that is refused", () => {
		claim("alice", ["owner"]);
		events.length = 0;

		expect(() => claim("bob", ["owner"])).toThrow();
		expect(events).toEqual([]);
	});

	it("publishes row locks being held and released, but not dry runs", () => {
		fixture.concurrency.claimLock({
			tableId: TABLE,
			nodeId: nodeId(1),
			ownerId: "batch",
			dryRun: true,
		});
		expect(events).toEqual([]);

		fixture.concurrency.claimLock({ tableId: TABLE, nodeId: nodeId(1), ownerId: "batch" });
		fixture.concurrency.releaseLock({ nodeId: nodeId(1), ownerId: "batch" });

		expect(ofType("lock").map((event) => [event.state, event.ownerId])).toEqual([
			["held", "batch"],
			["released", "batch"],
		]);
		expect(ofType("lock")[1]?.tableId).toBe(fixture.tableId);
	});

	it("reports raw writes as ok, warned, or blocked", async () => {
		await writeSummary("carol", "free write");
		claim("alice", ["summary"]);
		await writeSummary("carol", "over alice");
		const refused = await writeSummary("carol", "refused", "enforce");
		expect(refused.success).toBe(false);

		const writes = ofType("write");
		expect(writes.map((event) => event.outcome)).toEqual(["ok", "warned", "blocked"]);
		expect(writes[1]).toMatchObject({
			actorId: "carol",
			nodeId: nodeId(0),
			tableId: fixture.tableId,
			tableIdentifier: TABLE,
			properties: ["summary"],
			holders: [{ holderId: "alice" }],
		});
	});

	it("reports system writes without an actor only while someone listens", async () => {
		await writeSummary(null, "system");
		expect(ofType("write")).toMatchObject([{ actorId: null, outcome: "ok" }]);

		unsubscribe();
		events.length = 0;
		await writeSummary(null, "unobserved");
		expect(events).toEqual([]);
	});
});

describe("workspace board", () => {
	it("returns rows with values, occupancy, and the event cursor", () => {
		claim("alice", ["owner"], 1);
		fixture.concurrency.claimLock({ tableId: fixture.tableId, nodeId: nodeId(2), ownerId: "batch" });

		const snapshot = fixture.board.snapshot({ tableKey: fixture.tableId, limit: 2 });

		expect(snapshot.table.identifier).toBe(TABLE);
		expect(snapshot.tableKeys).toEqual([fixture.tableId]);
		expect(
			fixture.board.snapshot({ tableKey: TABLE, limit: 2 }).tableKeys,
		).toEqual([fixture.tableId]);
		expect(snapshot.columns.map((column) => column.identifier)).toEqual([
			"owner",
			"summary",
		]);
		expect(snapshot.totalRows).toBe(3);
		expect(snapshot.rows.map((row) => row.content)).toEqual(["first", "second"]);
		expect(snapshot.rows[0]?.values).toEqual({ owner: "nobody", summary: "first draft" });
		expect(snapshot.claims.map((held) => held.agentId)).toEqual(["alice"]);
		expect(snapshot.locks.map((lock) => lock.nodeId)).toEqual([nodeId(2)]);
		expect(snapshot.eventCursor).toBe(fixture.bus.lastEventId());
	});

	it("lists only rows that belong to the table", () => {
		const rows = fixture.board.rows({ tableKey: TABLE, nodeIds: [nodeId(2), "999999"] });
		expect(rows.map((row) => row.id)).toEqual([nodeId(2)]);
	});

	it("rejects unknown tables", () => {
		expect(() => fixture.board.snapshot({ tableKey: "missing" })).toThrow(
			WorkspaceBoardNotFoundError,
		);
	});

	it("answers board routes with validation and not-found errors", async () => {
		const call = (path: string) => {
			const url = new URL(`http://local${path}`);
			const response = handleWorkspaceBoardRoute(new Request(url), url, fixture.board);
			if (!response) throw new Error(`No route for ${path}`);
			return response;
		};

		expect(call("/api/workspace/board").status).toBe(400);
		expect(call("/api/workspace/board?tableId=missing").status).toBe(404);
		const ok = call(`/api/workspace/board/rows?tableId=${TABLE}&nodeIds=${nodeId(0)}`);
		expect(ok.status).toBe(200);
		const body = (await ok.json()) as { data: Array<{ id: string }> };
		expect(body.data.map((row) => row.id)).toEqual([nodeId(0)]);
	});
});

interface SseFrame {
	id?: string;
	event?: string;
	data?: unknown;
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
						if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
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

describe("workspace event stream", () => {
	function open(query: string, signal?: AbortSignal) {
		const url = new URL(`http://local/api/workspace/events${query}`);
		const response = handleWorkspaceEventStream(
			new Request(url, { signal }),
			url,
			fixture.bus,
			fixture.db,
			{ keepAliveMs: 60_000 },
		);
		if (!response?.body) throw new Error("Expected a stream");
		return { response, frames: frameReader(response.body) };
	}

	it("sends ready, then only this table's events", async () => {
		const { response, frames } = open(`?tableId=${TABLE}`);
		expect(response.headers.get("content-type")).toContain("text/event-stream");

		const ready = await frames.next();
		expect(ready).toMatchObject({
			event: "ready",
			data: { tableKeys: [fixture.tableId] },
		});

		fixture.bus.publish({ ...PLAN, tableId: "another-table" });
		claim("alice", ["owner"]);

		const next = await frames.next();
		expect(next?.event).toBe("claim");
		expect(next?.id).toBe(String(fixture.bus.lastEventId()));
		expect(next?.data).toMatchObject({
			claim: { agentId: "alice", tableId: fixture.tableId },
		});
		await frames.cancel();
	});

	it("stops listening when the client goes away", async () => {
		const abort = new AbortController();
		const { frames } = open(`?tableId=${TABLE}`, abort.signal);
		await frames.next();
		const before = fixture.bus.hasListeners();

		abort.abort();
		expect(await frames.next()).toBeNull();
		unsubscribe();

		expect(before).toBe(true);
		expect(fixture.bus.hasListeners()).toBe(false);
	});

	it("refuses methods other than GET", () => {
		const url = new URL("http://local/api/workspace/events");
		const response = handleWorkspaceEventStream(
			new Request(url, { method: "POST" }),
			url,
			fixture.bus,
			fixture.db,
		);
		expect(response?.status).toBe(405);
	});
});

describe("occupancy board state", () => {
	it("applies feed events on top of a snapshot and skips stale ones", () => {
		claim("alice", ["owner"]);
		const snapshot = fixture.board.snapshot({ tableKey: TABLE });
		const state = new OccupancyBoardState();
		const localMs = Date.parse(snapshot.serverTime);
		state.loadSnapshot(snapshot, localMs);

		expect(state.cell(nodeId(0), "owner").claim?.agentId).toBe("alice");
		expect(state.cell(nodeId(0), "summary").claim).toBeNull();

		const stale = events.at(-1);
		if (!stale) throw new Error("Expected the claim event");
		expect(state.apply(stale, localMs)).toEqual({ refreshNodeIds: [], resync: false });
		expect(state.eventCount).toBe(0);

		fixture.workspace.announcePlan({
			tableId: TABLE,
			nodeId: nodeId(0),
			agentId: "bob",
			planId: "bob-plan",
			properties: ["owner", "summary"],
		});
		const plan = events.at(-1);
		if (!plan) throw new Error("Expected the plan event");
		state.apply(plan, localMs);

		expect(state.cell(nodeId(0), "owner").contested).toBe(true);
		expect(state.cell(nodeId(0), "summary").plans.map((p) => p.agentId)).toEqual(["bob"]);
		expect(state.agentList().map((agent) => agent.agentId)).toEqual(["alice", "bob"]);
	});

	it("flashes written cells, asks for a row refresh, and expires occupancy", async () => {
		const state = new OccupancyBoardState();
		state.loadSnapshot(fixture.board.snapshot({ tableKey: TABLE }));
		const localMs = Date.now();

		claim("alice", ["summary"]);
		await writeSummary("carol", "over alice");
		const results = events.map((event) => state.apply(event, localMs));

		expect(results.at(-1)?.refreshNodeIds).toEqual([nodeId(0)]);
		const cell = state.cell(nodeId(0), "summary");
		expect(cell.flash).toMatchObject({ outcome: "warned", actorId: "carol", holders: ["alice"] });
		expect(state.recentLog()[0]?.tone).toBe("warn");

		expect(state.prune(localMs + 48 * 60 * 60 * 1000)).toBe(true);
		expect(state.cell(nodeId(0), "summary")).toMatchObject({ claim: null, flash: null });
	});
});

describe("occupancy board activity", () => {
	it("keeps conflicting writes in their own log", async () => {
		const state = new OccupancyBoardState();
		state.loadSnapshot(fixture.board.snapshot({ tableKey: TABLE }));
		claim("alice", ["summary"]);
		await writeSummary("carol", "over alice");
		await writeSummary("carol", "refused", "enforce");
		for (const event of events) state.apply(event);

		expect(state.conflictCount).toBe(2);
		expect(state.recentLog("conflict").map((entry) => entry.tone)).toEqual(["block", "warn"]);
		expect(state.recentLog("all").length).toBeGreaterThan(2);
		expect(state.recentLog("conflict")[0]).toBe(state.recentLog("all")[0]);
	});

	it("centers on the median row of recent activity, per agent if asked", () => {
		const state = new OccupancyBoardState();
		const snapshot = fixture.board.snapshot({ tableKey: TABLE });
		const localMs = Date.parse(snapshot.serverTime);
		state.loadSnapshot(snapshot, localMs);
		expect(state.activityCenter(4_000, null, localMs)).toBeNull();

		let id = snapshot.eventCursor;
		const plan = (agentId: string, row: number, at: number): WorkspaceEvent => ({
			...PLAN,
			id: ++id,
			at: new Date(at).toISOString(),
			tableId: TABLE,
			nodeId: nodeId(row),
			agentId,
			planId: `${agentId}-${id}`,
		});
		state.apply(plan("bob", 0, localMs), localMs - 10_000);
		state.apply(plan("alice", 2, localMs), localMs);
		state.apply(plan("alice", 2, localMs), localMs);
		state.apply(plan("bob", 1, localMs), localMs);

		expect(state.activityCenter(4_000, null, localMs)).toBe(2);
		expect(state.activityCenter(4_000, "bob", localMs)).toBe(1);
		expect(state.activityCenter(60_000, "bob", localMs)).toBe(0);
		expect(state.activityCenter(4_000, "nobody", localMs)).toBeNull();
	});
});

describe("event stream client", () => {
	it("parses frames across arbitrary chunk boundaries", () => {
		const messages: StreamMessage[] = [];
		const retries: number[] = [];
		const parser = new SseParser(
			(message) => messages.push(message),
			(ms) => retries.push(ms),
		);
		const text =
			"retry: 2500\r\n: keep-alive\r\n\r\nid: 7\r\nevent: claim\r\ndata: {\"a\":1}\r\n\r\ndata: one\ndata: two\n\n";
		for (const char of text) parser.push(char);

		expect(retries).toEqual([2500]);
		expect(messages).toEqual([
			{ id: "7", event: "claim", data: '{"a":1}' },
			{ id: "7", event: "message", data: "one\ntwo" },
		]);
	});

	function streamResponse(frames: string[], status = 200): Response {
		const encoder = new TextEncoder();
		return new Response(
			new ReadableStream<Uint8Array>({
				start(controller) {
					for (const frame of frames) controller.enqueue(encoder.encode(frame));
					controller.close();
				},
			}),
			{ status, headers: { "Content-Type": "text/event-stream" } },
		);
	}

	it("sends headers, delivers messages, and reconnects after the stream ends", async () => {
		const seenHeaders: Array<string | null> = [];
		let calls = 0;
		const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
			calls += 1;
			seenHeaders.push(new Headers(init?.headers).get("Authorization"));
			return streamResponse(["retry: 5\n\n", `event: ready\ndata: {"n":${calls}}\n\n`]);
		}) as typeof fetch;
		const messages: string[] = [];
		const failures: StreamFailure[] = [];
		let resolveSecond: () => void = () => {};
		const second = new Promise<void>((resolve) => {
			resolveSecond = resolve;
		});
		const client = new EventStreamClient(
			"/events",
			{
				onMessage: (message) => {
					messages.push(message.data);
					if (messages.length === 2) resolveSecond();
				},
				onFailure: (failure) => failures.push(failure),
			},
			{ fetch: fakeFetch, headers: () => ({ Authorization: "Bearer t" }) },
		);

		client.open();
		await second;
		client.close();

		expect(messages).toEqual(['{"n":1}', '{"n":2}']);
		expect(seenHeaders.slice(0, 2)).toEqual(["Bearer t", "Bearer t"]);
		expect(failures[0]).toEqual({ kind: "disconnected", status: 200, retryInMs: 5 });
	});

	it("stops on 401 instead of retrying", async () => {
		let calls = 0;
		const fakeFetch = (async () => {
			calls += 1;
			return new Response("{}", { status: 401 });
		}) as typeof fetch;
		const failure = await new Promise<StreamFailure>((resolve) => {
			new EventStreamClient(
				"/events",
				{ onMessage: () => {}, onFailure: resolve },
				{ fetch: fakeFetch, initialRetryMs: 1 },
			).open();
		});
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(failure).toEqual({ kind: "unauthorized", status: 401 });
		expect(calls).toBe(1);
	});
});
