import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
	CrdtRegisterRecord,
	WorkspaceClaimRecord,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type { RowLockRecord } from "@/application/services/RowConcurrencyService.js";
import type {
	WorkspaceEvent,
	WorkspaceWriteEvent,
} from "@/application/services/WorkspaceEvents.js";
import type {
	HubSpaceRecord,
	PathIndexNode,
	PathNodeKind,
} from "@/application/hub/PathIndexService.js";
import {
	normalizeScope,
	type Scope,
} from "@/application/occupancy/core/index.js";
import {
	formatBoardClaimDetail,
	formatBoardLockDetail,
	formatEpochSuffix,
	OccupancyBoardState,
} from "@/presentation/ui/occupancy/OccupancyBoardState.js";
import {
	EventStreamClient,
	type StreamMessage,
} from "@/presentation/ui/occupancy/EventStreamClient.js";
import {
	formatHubClaimDetail,
	formatHubLockDetail,
	HubTreeState,
	type HubBoardSnapshot,
} from "@/presentation/ui/hub/HubTreeState.js";
import { renderHubViewerHtml } from "@/presentation/studio/HubViewerHtml.js";
import { renderOccupancyViewerHtml } from "@/presentation/studio/OccupancyViewerHtml.js";

const SERVER_TIME = "2026-12-20T00:00:00.000Z";
const BASE_LOCAL_MS = Date.parse("2026-12-20T00:00:01.000Z");
const FUTURE_EXPIRES_AT = "2026-12-20T00:10:00.000Z";

function makeNode(
	path: string,
	id: string,
	kind: PathNodeKind,
): PathIndexNode {
	const slash = path.lastIndexOf("/");
	const parentPath = path === "" ? null : slash < 0 ? "" : path.slice(0, slash);
	const name = path === "" ? "" : slash < 0 ? path : path.slice(slash + 1);
	return {
		id,
		path,
		name,
		parentPath,
		kind,
		size: kind === "file" ? 12 : 0,
		mtime: 0,
		contentHash: "",
		lastWriter: null,
		lastWriteAt: null,
		depth: path === "" ? 0 : path.split("/").length,
		childCount: 0,
	};
}

function makeSpace(overrides: Partial<HubSpaceRecord> = {}): HubSpaceRecord {
	return {
		tableId: "1",
		identifier: "space-a",
		rootPath: "/tmp/space-a",
		mode: "advisory",
		ignoreGlobs: [],
		requireLease: false,
		createdAt: SERVER_TIME,
		...overrides,
	};
}

function makeSnapshot(
	nodes: PathIndexNode[],
	overrides: Partial<HubBoardSnapshot> = {},
): HubBoardSnapshot {
	return {
		space: makeSpace(),
		serverTime: SERVER_TIME,
		eventCursor: 10,
		nodes,
		claims: [],
		plans: [],
		locks: [],
		...overrides,
	};
}

function makeClaimRecord(input: {
	claimId: string;
	nodeId: string;
	path: string;
	agentId: string;
	planId?: string;
	scope?: "node" | "subtree";
	epoch?: number;
}): WorkspaceClaimRecord {
	return {
		claimId: input.claimId,
		tableId: "1",
		nodeId: input.nodeId,
		agentId: input.agentId,
		planId: input.planId ?? `plan-${input.claimId}`,
		properties: ["*"],
		status: "claimed",
		notice: null,
		metadata: {
			scope: input.scope ?? "node",
			path: input.path,
		},
		handoffSummary: null,
		resultingVersion: null,
		lamport: 1,
		acquiredAt: SERVER_TIME,
		expiresAt: FUTURE_EXPIRES_AT,
		updatedAt: SERVER_TIME,
		releasedAt: null,
		...(input.epoch !== undefined
			? { epoch: input.epoch, leaseToken: `${input.claimId}:${input.epoch}` }
			: {}),
	} as unknown as WorkspaceClaimRecord;
}

function makePlanRecord(input: {
	nodeId: string;
	path: string;
	agentId: string;
	planId: string;
	scope?: "node" | "subtree";
}): CrdtRegisterRecord {
	return {
		tableId: "1",
		nodeId: input.nodeId,
		agentId: input.agentId,
		planId: input.planId,
		phase: "planned",
		targetProperties: ["*"],
		notice: null,
		value: {
			path: input.path,
			scope: input.scope ?? "node",
		},
		lamport: 1,
		hlcTs: SERVER_TIME,
		expiresAt: FUTURE_EXPIRES_AT,
		deleted: false,
	};
}

function makeLockRecord(input: {
	nodeId: string;
	ownerId: string;
	epoch?: number;
}): RowLockRecord {
	return {
		nodeId: input.nodeId,
		tableId: "1",
		ownerId: input.ownerId,
		acquiredAt: SERVER_TIME,
		expiresAt: FUTURE_EXPIRES_AT,
		note: null,
		claimId: `lock-${input.nodeId}`,
		epoch: input.epoch ?? 1,
		leaseToken: `lock-${input.nodeId}:${input.epoch ?? 1}`,
	};
}

function writeEvent(
	id: number,
	input: {
		path: string;
		nodeId: string;
		outcome: "ok" | "warned" | "blocked";
		actorId?: string;
		epoch?: number;
	},
): WorkspaceWriteEvent & { id: number; at: string } {
	return {
		id,
		at: SERVER_TIME,
		type: "write",
		tableId: "1",
		tableIdentifier: "space-a",
		nodeId: input.nodeId,
		actorId: input.actorId ?? "writer",
		properties: ["*"],
		outcome: input.outcome,
		mode: null,
		holders: [],
		path: input.path,
		...(input.epoch !== undefined ? { epoch: input.epoch } : {}),
	} as unknown as WorkspaceWriteEvent & { id: number; at: string };
}

function untrackedEvent(
	id: number,
	path: string,
	holderId: string,
): WorkspaceEvent {
	return {
		id,
		at: SERVER_TIME,
		type: "untracked",
		tableId: "1",
		tableIdentifier: "space-a",
		path,
		holders: [
			{ holderId, kind: "workspace-claim", claimId: null, planId: null },
		],
	} as unknown as WorkspaceEvent;
}

describe("WP9 viewer tree integration", () => {
	it("applies Q13 structured Scope events and legacy scope strings in HubTreeState", () => {
		const state = new HubTreeState();
		state.loadSnapshot(
			makeSnapshot([
				makeNode("", "1", "dir"),
				makeNode("src", "2", "dir"),
				makeNode("src/a.ts", "3", "file"),
				makeNode("docs", "4", "dir"),
				makeNode("docs/b.md", "5", "file"),
			]),
			BASE_LOCAL_MS,
		);
		expect(state.eventCursor).toBe(10);

		const protocolScope = normalizeScope({
			space: "1",
			path: ["src"],
			depth: "subtree",
			facets: "*",
		});
		const structuredClaimEvent = {
			id: 11,
			at: SERVER_TIME,
			type: "claim",
			eventSchemaVersion: 1,
			protocolScope,
			claim: {
				claimId: "claim-structured-protocol",
				tableId: "1",
				nodeId: "2",
				agentId: "agent-structured",
				planId: "plan-structured",
				properties: ["*"],
				status: "claimed",
				notice: null,
				handoffSummary: null,
				resultingVersion: null,
				expiresAt: FUTURE_EXPIRES_AT,
			},
		} as unknown as WorkspaceEvent;
		state.apply(structuredClaimEvent, BASE_LOCAL_MS);

		const structuredClaim = state
			.activeClaims()
			.find((claim) => claim.claimId === "claim-structured-protocol");
		expect(structuredClaim).toMatchObject({
			path: "src",
			scope: "subtree",
			protocolScope,
		});

		const objectScope: Scope = normalizeScope({
			space: "1",
			path: ["docs"],
			depth: "self",
			facets: ["*"],
		});
		const structuredScopeEvent = {
			id: 12,
			at: SERVER_TIME,
			type: "claim",
			eventSchemaVersion: 1,
			scope: objectScope,
			claim: {
				claimId: "claim-structured-object",
				tableId: "1",
				nodeId: "4",
				agentId: "agent-object",
				planId: "plan-object",
				properties: ["*"],
				status: "claimed",
				notice: null,
				handoffSummary: null,
				resultingVersion: null,
				expiresAt: FUTURE_EXPIRES_AT,
			},
		} as unknown as WorkspaceEvent;
		state.apply(structuredScopeEvent, BASE_LOCAL_MS);
		expect(
			state
				.activeClaims()
				.find((claim) => claim.claimId === "claim-structured-object"),
		).toMatchObject({
			path: "docs",
			scope: "node",
			protocolScope: objectScope,
		});

		const legacySubtreeEvent = {
			id: 13,
			at: SERVER_TIME,
			type: "claim",
			scope: "subtree",
			claim: {
				claimId: "claim-legacy-subtree",
				tableId: "1",
				nodeId: "4",
				agentId: "agent-legacy",
				planId: "plan-legacy",
				properties: ["*"],
				status: "claimed",
				notice: null,
				handoffSummary: null,
				resultingVersion: null,
				expiresAt: FUTURE_EXPIRES_AT,
				metadata: { path: "docs", scope: "subtree" },
			},
		} as unknown as WorkspaceEvent;
		state.apply(legacySubtreeEvent, BASE_LOCAL_MS);
		expect(
			state
				.activeClaims()
				.find((claim) => claim.claimId === "claim-legacy-subtree"),
		).toMatchObject({
			path: "docs",
			scope: "subtree",
			protocolScope: normalizeScope({
				space: "1",
				path: ["docs"],
				depth: "subtree",
				facets: "*",
			}),
		});

		const legacyDepthEvent = {
			id: 14,
			at: SERVER_TIME,
			type: "plan",
			tableId: "1",
			nodeId: "5",
			agentId: "agent-plan",
			planId: "plan-legacy-depth",
			properties: ["*"],
			notice: null,
			expiresAt: FUTURE_EXPIRES_AT,
			value: { path: "docs/b.md", scope: "node" },
			depth: "self",
		} as unknown as WorkspaceEvent;
		state.apply(legacyDepthEvent, BASE_LOCAL_MS);
		const planRow = state.rowForPath("docs/b.md");
		expect(planRow?.plans.find((plan) => plan.planId === "plan-legacy-depth"))
			.toMatchObject({
				path: "docs/b.md",
				scope: "node",
				protocolScope: normalizeScope({
					space: "1",
					path: ["docs", "b.md"],
					depth: "self",
					facets: "*",
				}),
			});

		// Snapshot records also dual-read structured metadata scope and epoch.
		const snapshotState = new HubTreeState();
		const snapshotClaim = makeClaimRecord({
			claimId: "claim-snapshot-structured",
			nodeId: "2",
			path: "src",
			agentId: "agent-snapshot",
			scope: "subtree",
			epoch: 42,
		});
		snapshotClaim.metadata = {
			path: "src",
			protocolScope: normalizeScope({
				space: "1",
				path: ["src"],
				depth: "subtree",
				facets: "*",
			}),
		};
		snapshotState.loadSnapshot(
			makeSnapshot(
				[makeNode("", "1", "dir"), makeNode("src", "2", "dir")],
				{ claims: [snapshotClaim] },
			),
			BASE_LOCAL_MS,
		);
		expect(snapshotState.activeClaims()[0]).toMatchObject({
			path: "src",
			scope: "subtree",
			epoch: 42,
			protocolScope: normalizeScope({
				space: "1",
				path: ["src"],
				depth: "subtree",
				facets: "*",
			}),
		});
	});

	it("rolls a collapsed directory up across WP2 path boundaries without folding src2", () => {
		const nodes = [
			makeNode("", "1", "dir"),
			makeNode("src", "2", "dir"),
			makeNode("src/a.ts", "3", "file"),
			makeNode("src/nested", "4", "dir"),
			makeNode("src/nested/b.ts", "5", "file"),
			makeNode("src2", "6", "dir"),
			makeNode("src2/c.ts", "7", "file"),
		];
		const state = new HubTreeState();
		state.loadSnapshot(
			makeSnapshot(nodes, {
				claims: [
					makeClaimRecord({
						claimId: "claim-src-a",
						nodeId: "3",
						path: "src/a.ts",
						agentId: "agent-a",
					}),
					makeClaimRecord({
						claimId: "claim-src-nested",
						nodeId: "5",
						path: "src/nested/b.ts",
						agentId: "agent-b",
					}),
					makeClaimRecord({
						claimId: "claim-src2",
						nodeId: "7",
						path: "src2/c.ts",
						agentId: "agent-c",
					}),
				],
				plans: [
					makePlanRecord({
						nodeId: "5",
						path: "src/nested/b.ts",
						agentId: "agent-planner",
						planId: "plan-src-nested",
					}),
				],
				locks: [makeLockRecord({ nodeId: "3", ownerId: "batch" })],
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			writeEvent(11, {
				path: "src/a.ts",
				nodeId: "3",
				outcome: "warned",
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			writeEvent(12, {
				path: "src2/c.ts",
				nodeId: "7",
				outcome: "blocked",
			}),
			BASE_LOCAL_MS,
		);
		state.apply(untrackedEvent(13, "src/nested/b.ts", "agent-a"), BASE_LOCAL_MS);

		const srcRollup = state.rollupFor("src");
		expect(srcRollup).toMatchObject({
			subtreeClaimCount: 2,
			subtreePlanCount: 1,
			// warned write + untracked change + contested claim/plan pair
			subtreeConflictCount: 3,
			subtreeUntrackedCount: 1,
			subtreeLockCount: 1,
		});
		const src2Rollup = state.rollupFor("src2");
		expect(src2Rollup).toMatchObject({
			subtreeClaimCount: 1,
			subtreeConflictCount: 1,
			subtreeLockCount: 0,
		});
		expect(state.rollupFor("")?.subtreeClaimCount).toBe(3);
		expect(state.rollupFor("")?.subtreeConflictCount).toBe(4);

		state.collapseAll();
		state.toggleExpanded("");
		const collapsedRows = state.visibleRows();
		expect(collapsedRows.map((row) => row.path)).toEqual([
			"",
			"src",
			"src2",
		]);
		const collapsedSrc = collapsedRows.find((row) => row.path === "src");
		expect(collapsedSrc).toMatchObject({
			expanded: false,
			subtreeClaimCount: 2,
			subtreePlanCount: 1,
			subtreeConflictCount: 3,
			subtreeUntrackedCount: 1,
			subtreeLockCount: 1,
		});
		const collapsedSrc2 = collapsedRows.find((row) => row.path === "src2");
		expect(collapsedSrc2).toMatchObject({
			subtreeClaimCount: 1,
			subtreeConflictCount: 1,
		});

		// Moving `src` must not rewrite `src2` claims or paths.
		state.apply(
			{
				id: 14,
				at: SERVER_TIME,
				type: "path",
				tableId: "1",
				tableIdentifier: "space-a",
				op: "moved",
				fromPath: "src",
				path: "pkg",
				kind: "dir",
			} as unknown as WorkspaceEvent,
			BASE_LOCAL_MS,
		);
		expect(state.nodeAt("src2/c.ts")?.id).toBe("7");
		expect(
			state.activeClaims().find((claim) => claim.claimId === "claim-src2")?.path,
		).toBe("src2/c.ts");
		expect(state.rollupFor("pkg")?.subtreeClaimCount).toBe(2);
		expect(state.rollupFor("src2")?.subtreeClaimCount).toBe(1);
		expect(state.rollupFor("src")).toBeNull();
	});

	it("tracks eventCursor, seeds Last-Event-ID from snapshot, and reloads on resync", async () => {
		const state = new HubTreeState();
		state.loadSnapshot(
			makeSnapshot([makeNode("", "1", "dir"), makeNode("a.ts", "2", "file")], {
				eventCursor: 10,
			}),
			BASE_LOCAL_MS,
		);
		state.apply(
			writeEvent(11, { path: "a.ts", nodeId: "2", outcome: "ok" }),
			BASE_LOCAL_MS,
		);
		expect(state.eventCursor).toBe(11);
		state.apply(
			writeEvent(11, { path: "a.ts", nodeId: "2", outcome: "blocked" }),
			BASE_LOCAL_MS,
		);
		expect(state.eventCount).toBe(1);
		// Synthetic cursor-expiry resync is honored even if its id matches the cursor.
		const resync = state.apply(
			{
				id: 11,
				at: SERVER_TIME,
				type: "resync",
				reason: "cursor_expired",
			} as unknown as WorkspaceEvent,
			BASE_LOCAL_MS,
		);
		expect(resync.resync).toBe(true);
		expect(state.eventCursor).toBe(11);

		const headers: Array<string | null> = [];
		const events: Array<Record<string, unknown>> = [];
		const resyncs: Array<Record<string, unknown>> = [];
		let calls = 0;
		let resolveResync: () => void = () => {};
		const resyncSeen = new Promise<void>((resolve) => {
			resolveResync = resolve;
		});
		const fakeFetch = (async (
			_input: RequestInfo | URL,
			init?: RequestInit,
		) => {
			calls += 1;
			headers.push(new Headers(init?.headers).get("Last-Event-ID"));
			if (calls === 1) {
				const encoder = new TextEncoder();
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(encoder.encode("retry: 1\n\n"));
						controller.enqueue(
							encoder.encode(
								'id: 11\nevent: claim\ndata: {"id":11,"type":"claim","claim":{"claimId":"c1","agentId":"a1"},"scope":{"space":"1","path":["2"],"depth":"self","facets":["*"]},"eventSchemaVersion":1}\n\n',
							),
						);
						controller.close();
					},
				});
				return new Response(body, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				});
			}
			const encoder = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						encoder.encode(
							'event: resync\ndata: {"headId":12,"type":"resync","reason":"cursor_expired"}\n\n',
						),
					);
				},
			});
			return new Response(body, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			});
		}) as typeof fetch;

		const client = new EventStreamClient(
			"/api/hub/events?space=space-a",
			{
				onMessage: (_message: StreamMessage) => {},
				onEvent: (event) => events.push(event),
				onResync: (event) => {
					resyncs.push(event);
					resolveResync();
				},
			},
			{ fetch: fakeFetch, eventCursor: 10 },
		);
		client.seedCursor(10);
		client.open();
		await resyncSeen;
		expect(headers.slice(0, 2)).toEqual(["10", "11"]);
		expect(events[0]).toMatchObject({
			type: "claim",
			eventSchemaVersion: 1,
			protocolScope: {
				space: "1",
				path: ["2"],
				depth: "self",
				facets: "*",
			},
		});
		expect(resyncs[0]).toMatchObject({
			type: "resync",
			reason: "cursor_expired",
		});
		expect(client.getLastEventId()).toBe("12");
		// A stale snapshot seed must not rewind past a live/resync head.
		client.seedCursor(10);
		expect(client.getLastEventId()).toBe("12");
		client.seedCursor(13);
		expect(client.getLastEventId()).toBe("13");
		client.close();
	});

	it("formats epoch in claim/lock detail views only when present", () => {
		expect(formatEpochSuffix(42)).toBe(" · epoch 42");
		expect(formatEpochSuffix(null)).toBe("");
		expect(formatEpochSuffix(undefined)).toBe("");

		const nodes = [makeNode("", "1", "dir"), makeNode("a.ts", "2", "file")];
		const state = new HubTreeState();
		state.loadSnapshot(
			makeSnapshot(nodes, {
				claims: [
					makeClaimRecord({
						claimId: "claim-epoch",
						nodeId: "2",
						path: "a.ts",
						agentId: "agent-epoch",
						epoch: 42,
					}),
					makeClaimRecord({
						claimId: "claim-plain",
						nodeId: "2",
						path: "a.ts",
						agentId: "agent-plain",
					}),
				],
				locks: [makeLockRecord({ nodeId: "2", ownerId: "batch", epoch: 7 })],
			}),
			BASE_LOCAL_MS,
		);
		const withEpoch = state
			.activeClaims()
			.find((claim) => claim.claimId === "claim-epoch");
		const withoutEpoch = state
			.activeClaims()
			.find((claim) => claim.claimId === "claim-plain");
		if (!withEpoch || !withoutEpoch) {
			throw new Error("Expected seeded claims to be active");
		}
		expect(withEpoch?.epoch).toBe(42);
		expect(withoutEpoch?.epoch).toBeNull();
		expect(formatHubClaimDetail(withEpoch, BASE_LOCAL_MS)).toContain(
			"epoch 42",
		);
		expect(formatHubClaimDetail(withoutEpoch, BASE_LOCAL_MS)).not.toContain(
			"epoch",
		);
		const lock = state.activeLocks()[0];
		if (!lock) throw new Error("Expected seeded lock to be active");
		expect(lock?.epoch).toBe(7);
		expect(formatHubLockDetail(lock, BASE_LOCAL_MS)).toContain("epoch 7");
		expect(
			formatHubLockDetail(
				{ ownerId: "batch", epoch: null, expiresAtMs: Number.POSITIVE_INFINITY },
				BASE_LOCAL_MS,
			),
		).not.toContain("epoch");

		// Live claim/lock/write events also carry epoch when provided.
		state.apply(
			{
				id: 11,
				at: SERVER_TIME,
				type: "claim",
				epoch: 55,
				claim: {
					claimId: "claim-event-epoch",
					tableId: "1",
					nodeId: "2",
					agentId: "agent-event",
					planId: "plan-event",
					properties: ["*"],
					status: "claimed",
					notice: null,
					handoffSummary: null,
					resultingVersion: null,
					expiresAt: FUTURE_EXPIRES_AT,
					metadata: { path: "a.ts", scope: "node" },
				},
			} as unknown as WorkspaceEvent,
			BASE_LOCAL_MS,
		);
		expect(
			state
				.activeClaims()
				.find((claim) => claim.claimId === "claim-event-epoch")?.epoch,
		).toBe(55);
		state.apply(
			{
				id: 12,
				at: SERVER_TIME,
				type: "lock",
				state: "held",
				tableId: "1",
				nodeId: "2",
				ownerId: "lock-event-owner",
				expiresAt: FUTURE_EXPIRES_AT,
				epoch: 8,
			} as unknown as WorkspaceEvent,
			BASE_LOCAL_MS,
		);
		expect(state.activeLocks().find((entry) => entry.ownerId === "lock-event-owner"))
			.toMatchObject({ epoch: 8 });
		state.apply(
			writeEvent(13, {
				path: "a.ts",
				nodeId: "2",
				outcome: "ok",
				epoch: 9,
			}),
			BASE_LOCAL_MS,
		);
		expect(state.activeFlashes()[0]?.epoch).toBe(9);

		const board = new OccupancyBoardState();
		const boardSnapshot = {
			table: { id: "1", identifier: "tasks", description: null },
			tableKeys: ["1"],
			columns: [{ id: "c1", identifier: "owner", name: null }],
			totalRows: 1,
			offset: 0,
			limit: 1000,
			rows: [{ id: "1", title: "Task", content: "", values: { owner: "alice" } }],
			claims: [
				makeClaimRecord({
					claimId: "board-claim",
					nodeId: "1",
					path: "1",
					agentId: "agent-board",
					epoch: 42,
				}),
			],
			locks: [makeLockRecord({ nodeId: "1", ownerId: "batch", epoch: 7 })],
			plans: [],
			serverTime: SERVER_TIME,
			eventCursor: 10,
		};
		board.loadSnapshot(boardSnapshot, BASE_LOCAL_MS);
		expect(board.eventCursor).toBe(10);
		const boardCell = board.cell("1", "owner");
		if (!boardCell.claim || !boardCell.lock) {
			throw new Error("Expected board claim and lock");
		}
		expect(boardCell.claim?.epoch).toBe(42);
		expect(formatBoardClaimDetail(boardCell.claim, BASE_LOCAL_MS)).toContain(
			"epoch 42",
		);
		expect(
			formatBoardClaimDetail(
				{ ...boardCell.claim, epoch: null },
				BASE_LOCAL_MS,
			),
		).not.toContain("epoch");
		expect(formatBoardLockDetail(boardCell.lock, BASE_LOCAL_MS)).toContain(
			"epoch 7",
		);
		expect(
			formatBoardLockDetail(
				{ ...boardCell.lock, epoch: null },
				BASE_LOCAL_MS,
			),
		).not.toContain("epoch");

		board.apply(
			{
				id: 11,
				at: SERVER_TIME,
				type: "write",
				tableId: "1",
				tableIdentifier: "tasks",
				nodeId: "1",
				actorId: "writer",
				properties: ["owner"],
				outcome: "ok",
				mode: null,
				holders: [],
				epoch: 9,
			} as unknown as WorkspaceEvent,
			BASE_LOCAL_MS,
		);
		expect(board.eventCursor).toBe(11);
		expect(board.cell("1", "owner").flash?.epoch).toBe(9);
	});

	it("ships inline favicon data URIs in both viewer HTML shells", () => {
		const hubHtml = renderHubViewerHtml();
		const occupancyHtml = renderOccupancyViewerHtml();
		for (const html of [hubHtml, occupancyHtml]) {
			expect(html).toContain('rel="icon"');
			expect(html).toContain('type="image/svg+xml"');
			expect(html).toContain("data:image/svg+xml,");
		}
		expect(hubHtml).toContain('id="hub-viewer"');
		expect(hubHtml).toContain("/studio/hub.js");
		expect(hubHtml).toContain("/studio/hub.css");
		expect(occupancyHtml).toContain('id="occupancy-viewer"');
		expect(occupancyHtml).toContain("/studio/occupancy.js");
		expect(occupancyHtml).toContain("/studio/occupancy.css");
	});

	it("keeps viewer UI free of node:* imports and wired to WP2/WP6 helpers", () => {
		const occupancyDir = join(process.cwd(), "src/presentation/ui/occupancy");
		const files = readdirSync(occupancyDir).filter((name) =>
			name.endsWith(".ts"),
		);
		expect(files.length).toBeGreaterThan(0);
		for (const file of files) {
			const source = readFileSync(join(occupancyDir, file), "utf8");
			expect(source, file).not.toMatch(
				/(?:from\s+|import\s*\(\s*|require\(\s*)["']node:/,
			);
		}
		const hubStateSource = readFileSync(
			join(process.cwd(), "src/presentation/ui/hub/HubTreeState.ts"),
			"utf8",
		);
		expect(hubStateSource).toContain(
			'@/application/occupancy/core/index.js',
		);
		expect(hubStateSource).toMatch(/\bnormalizeScope\b/);
		expect(hubStateSource).toMatch(/\bisPrefix\b/);
		const boardStateSource = readFileSync(
			join(process.cwd(), "src/presentation/ui/occupancy/OccupancyBoardState.ts"),
			"utf8",
		);
		expect(boardStateSource).toContain(
			'@/application/occupancy/core/index.js',
		);
		expect(boardStateSource).toMatch(/\bcovers as scopeCovers\b/);

		for (const entry of [
			"src/presentation/ui/hub/hub-entry.ts",
			"src/presentation/ui/occupancy/occupancy-entry.ts",
		]) {
			const source = readFileSync(join(process.cwd(), entry), "utf8");
			expect(source, entry).toContain("seedCursor");
			expect(source, entry).toContain("onResync");
			expect(source, entry).toContain("onEvent");
			expect(source, entry).not.toContain("JSON.parse(message.data)");
		}
	});
});
