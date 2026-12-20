#!/usr/bin/env node

/**
 * Agent hub board/tree pipeline baseline (QA-05).
 *
 * Creates a real SQLite-backed hub space with --nodes files (default 10,000 =
 * 100 dirs × 100 files) through PathIndexService, adds active claims, plans,
 * and row locks, then measures the real GET /api/hub/board route response,
 * JSON parsing, HubTreeState.loadSnapshot, expand/collapse/search, and 200
 * live mixed update cycles.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	HubSpaceRecord,
	PathIndexNode,
	PathIndexService,
} from "../src/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "../src/application/hub/PathOccupancyService.js";
import { SpaceMirror } from "../src/application/hub/SpaceMirror.js";
import type { RowConcurrencyService } from "../src/application/services/RowConcurrencyService.js";
import type {
	WorkspaceEvent,
	WorkspaceEventBus,
} from "../src/application/services/WorkspaceEvents.js";
import { createTestContainer } from "../src/infrastructure/container/ContainerBootstrap.js";
import { CommonTokens } from "../src/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "../src/infrastructure/container/tokens/DatabaseTokens.js";
import { getSqliteVersion } from "../src/infrastructure/database/sqlite/SqliteAdapter.js";
import type { ISqliteDatabase } from "../src/infrastructure/database/sqlite/SqlitePort.js";
import {
	type HubRouteDependencies,
	handleHubRoute,
} from "../src/presentation/http/routes/HubRoutes.js";
import {
	type HubBoardSnapshot,
	HubTreeState,
} from "../src/presentation/ui/hub/HubTreeState.js";
import {
	type HubBenchmarkBaseline,
	HUB_BENCHMARK_BASELINE_SCHEMA,
	type HubBaselineComparison,
	compareHubBaseline,
	createDefaultHubBenchmarkLimits,
	loadBaseline,
	parseBaselineCliFlags,
	writeBaseline,
} from "./hub-benchmark-baseline.js";

const DEFAULT_NODES = 10_000;
const LIVE_UPDATE_EVENTS = 200;

interface CliOptions {
	nodes: number;
	baselinePath?: string;
	writeBaselinePath?: string;
	enforce: boolean;
	help: boolean;
}

function round(value: number, precision = 3): number {
	const factor = 10 ** precision;
	return Math.round(value * factor) / factor;
}

function percentile(sorted: readonly number[], quantile: number): number {
	if (sorted.length === 0) return 0;
	const rank = Math.min(
		sorted.length,
		Math.max(1, Math.ceil(quantile * sorted.length)),
	);
	return sorted[rank - 1] ?? 0;
}

function readOptionValue(
	argv: readonly string[],
	index: number,
	name: string,
): { value: string; nextIndex: number } {
	const arg = argv[index] ?? "";
	if (arg === name) {
		const value = argv[index + 1];
		if (!value || value.startsWith("--")) {
			throw new Error(`${name} requires a value`);
		}
		return { value, nextIndex: index + 1 };
	}
	const prefix = `${name}=`;
	return { value: arg.slice(prefix.length), nextIndex: index };
}

function parseCliOptions(argv: readonly string[]): CliOptions {
	if (argv.includes("--help")) {
		return {
			nodes: DEFAULT_NODES,
			enforce: false,
			help: true,
		};
	}
	const baselineFlags = parseBaselineCliFlags(argv);
	let nodes = DEFAULT_NODES;

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === undefined) continue;
		if (!arg.startsWith("--")) {
			throw new Error(`Unexpected argument: ${arg}`);
		}
		if (arg === "--enforce") continue;
		if (arg === "--baseline" || arg === "--write-baseline") {
			index += 1;
			continue;
		}
		if (arg.startsWith("--baseline=") || arg.startsWith("--write-baseline=")) {
			continue;
		}
		if (arg === "--nodes" || arg.startsWith("--nodes=")) {
			const parsed = readOptionValue(argv, index, "--nodes");
			index = parsed.nextIndex;
			const value = Number(parsed.value);
			if (!Number.isSafeInteger(value) || value <= 0) {
				throw new Error("--nodes must be a positive integer");
			}
			nodes = value;
			continue;
		}
		throw new Error(`Unknown option: ${arg}`);
	}

	return {
		nodes,
		...(baselineFlags.baselinePath !== undefined
			? { baselinePath: baselineFlags.baselinePath }
			: {}),
		...(baselineFlags.writeBaselinePath !== undefined
			? { writeBaselinePath: baselineFlags.writeBaselinePath }
			: {}),
		enforce: baselineFlags.enforce,
		help: false,
	};
}

function usage(): string {
	return [
		"Usage: pnpm run benchmark:hub:board -- [options]",
		"",
		"Options:",
		"  --nodes <n>               File nodes to index (default: 10000)",
		"  --baseline <path>         Compare against a versioned baseline JSON",
		"  --enforce                 Exit 1 when baseline comparison fails",
		"  --write-baseline <path>   Write the measured baseline JSON",
		"  --help                    Show this help",
	].join("\n");
}

function makeWriteEvent(
	id: number,
	at: string,
	space: HubSpaceRecord,
	node: PathIndexNode,
	input: {
		actorId?: string | null;
		outcome?: "ok" | "warned" | "blocked";
		source?: "hook" | "hub" | "watcher";
	} = {},
): WorkspaceEvent {
	return {
		id,
		at,
		type: "write",
		tableId: space.tableId,
		tableIdentifier: space.identifier,
		nodeId: node.id,
		actorId: input.actorId === undefined ? "bench-agent" : input.actorId,
		properties: ["*"],
		outcome: input.outcome ?? "ok",
		mode: null,
		holders: [],
		...(input.source ? { source: input.source } : {}),
		path: node.path,
	};
}

function makeClaimEvent(
	id: number,
	at: string,
	space: HubSpaceRecord,
	node: PathIndexNode,
	index: number,
): WorkspaceEvent {
	const expiresAt = new Date(Date.parse(at) + 600_000).toISOString();
	const claim = {
		claimId: `board-bench-live-claim-${index}`,
		tableId: space.tableId,
		nodeId: node.id,
		agentId: `bench-agent-${index % 6}`,
		planId: `board-bench-live-plan-${index}`,
		properties: ["*"],
		status: "claimed",
		notice: null,
		handoffSummary: null,
		resultingVersion: null,
		expiresAt,
		metadata: { path: node.path, scope: "node" },
	};
	return {
		id,
		at,
		type: "claim",
		claim,
	} as unknown as WorkspaceEvent;
}

function makePathCreatedEvent(
	id: number,
	at: string,
	space: HubSpaceRecord,
	index: number,
): WorkspaceEvent {
	return {
		id,
		at,
		type: "path",
		tableId: space.tableId,
		tableIdentifier: space.identifier,
		op: "created",
		path: `extra-${index}/new-${index}.ts`,
		kind: "file",
	};
}

async function main(
	argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
	const options = parseCliOptions(argv);
	if (options.help) {
		process.stdout.write(`${usage()}\n`);
		return;
	}

	const root = mkdtempSync(join(tmpdir(), "bun-graph-hub-board-benchmark-"));
	let container:
		| Awaited<ReturnType<typeof createTestContainer>>
		| undefined;
	let mirror: SpaceMirror | undefined;
	let exitCode = 0;

	try {
		const dirCount = Math.min(100, options.nodes);
		const directoryPaths: string[] = [];
		for (let directory = 0; directory < dirCount; directory += 1) {
			const dirPath = join(
				root,
				`dir-${String(directory).padStart(3, "0")}`,
			);
			mkdirSync(dirPath, { recursive: true });
			directoryPaths.push(dirPath);
		}
		for (let file = 0; file < options.nodes; file += 1) {
			const dirIndex = file % dirCount;
			const fileIndexInDir = Math.floor(file / dirCount);
			const dirPath = directoryPaths[dirIndex];
			if (dirPath === undefined) {
				throw new Error(`Missing benchmark directory at index ${dirIndex}`);
			}
			writeFileSync(
				join(
					dirPath,
					`file-${String(fileIndexInDir).padStart(3, "0")}.ts`,
				),
				`export const boardBenchmark${file} = ${file};\n`,
				"utf8",
			);
		}
		const maxFileIndex = Math.ceil(options.nodes / dirCount) - 1;
		const searchPattern = `FILE-${String(maxFileIndex).padStart(3, "0")}`;

		container = await createTestContainer();
		const db = await container.resolve<ISqliteDatabase>(
			DatabaseTokens.DATABASE_CONNECTION,
		);
		const pathIndex = await container.resolve<PathIndexService>(
			CommonTokens.PATH_INDEX_SERVICE,
		);
		const bus = await container.resolve<WorkspaceEventBus>(
			CommonTokens.WORKSPACE_EVENT_BUS,
		);
		const concurrency = await container.resolve<RowConcurrencyService>(
			CommonTokens.ROW_CONCURRENCY_SERVICE,
		);
		const occupancy = await container.resolve<PathOccupancyService>(
			CommonTokens.PATH_OCCUPANCY_SERVICE,
		);
		mirror = new SpaceMirror(pathIndex);
		const { space } = mirror.registerAndScanSpace({
			identifier: "hub-board-benchmark",
			rootPath: root,
			autoWatch: false,
		});
		const indexedNodes = pathIndex.listIndexedPaths(space.tableId);
		const fileNodes = indexedNodes.filter((node) => node.kind === "file");
		if (fileNodes.length !== options.nodes) {
			throw new Error(
				`Expected ${options.nodes} indexed files, got ${fileNodes.length}`,
			);
		}

		let cursor = 0;
		const takeTargets = (count: number): PathIndexNode[] => {
			const selected = fileNodes.slice(cursor, cursor + count);
			cursor += selected.length;
			return selected;
		};
		const planTargets = takeTargets(
			Math.min(
				20,
				Math.floor(fileNodes.length * 0.2) ||
					(fileNodes.length > 0 ? 1 : 0),
			),
		);
		const claimTargets = takeTargets(
			Math.min(40, Math.floor(fileNodes.length * 0.4)),
		);
		const lockTargets = takeTargets(
			Math.min(20, Math.floor(fileNodes.length * 0.2)),
		);
		for (const [index, node] of planTargets.entries()) {
			occupancy.plan({
				space: space.identifier,
				paths: [node.path],
				agentId: `bench-plan-agent-${index % 5}`,
				planId: `bench-plan-${index}`,
				notice: "board benchmark planned edit",
				ttlMs: 3_600_000,
			});
		}
		for (const [index, node] of claimTargets.entries()) {
			occupancy.claim({
				space: space.identifier,
				paths: [node.path],
				agentId: `bench-claim-agent-${index % 8}`,
				planId: `bench-claim-plan-${index}`,
				notice: "board benchmark active claim",
				ttlMs: 3_600_000,
			});
		}
		for (const [index, node] of lockTargets.entries()) {
			concurrency.claimLock({
				tableId: space.tableId,
				nodeId: node.id,
				ownerId: `bench-lock-owner-${index % 4}`,
				ttlMs: 3_600_000,
				note: "board benchmark row lock",
			});
		}

		const deps: HubRouteDependencies = {
			pathIndex,
			mirror,
			events: bus,
			occupancy,
		};
		const url = new URL(
			`http://localhost/api/hub/board?space=${encodeURIComponent(space.identifier)}`,
		);
		const boardStart = performance.now();
		const response = await handleHubRoute(new Request(url), url, deps);
		if (!response) throw new Error("Board route did not handle the request");
		const responseText = await response.text();
		const boardRequestMs = round(performance.now() - boardStart);
		if (response.status !== 200) {
			throw new Error(
				`Expected 200 from /api/hub/board, got ${response.status}`,
			);
		}
		const boardPayloadBytes = Buffer.byteLength(responseText, "utf8");

		const parseStart = performance.now();
		const parsed = JSON.parse(responseText) as {
			success?: boolean;
			data?: HubBoardSnapshot;
		};
		const jsonParseMs = round(performance.now() - parseStart);
		if (!parsed.success || !parsed.data) {
			throw new Error("Board response is missing success/data");
		}
		const snapshot = parsed.data;
		if (snapshot.nodes.length !== indexedNodes.length) {
			throw new Error(
				`Board snapshot returned ${snapshot.nodes.length} nodes, expected ${indexedNodes.length}`,
			);
		}
		if (snapshot.claims.length < claimTargets.length) {
			throw new Error(
				`Board snapshot returned ${snapshot.claims.length} claims, expected at least ${claimTargets.length}`,
			);
		}
		if (snapshot.plans.length < planTargets.length) {
			throw new Error(
				`Board snapshot returned ${snapshot.plans.length} plans, expected at least ${planTargets.length}`,
			);
		}
		if (snapshot.locks.length < lockTargets.length) {
			throw new Error(
				`Board snapshot returned ${snapshot.locks.length} locks, expected at least ${lockTargets.length}`,
			);
		}

		const state = new HubTreeState();
		const localMs = Date.now();
		const loadStart = performance.now();
		state.loadSnapshot(snapshot, localMs);
		const loadSnapshotMs = round(performance.now() - loadStart);
		if (state.nodeCount !== snapshot.nodes.length) {
			throw new Error(
				`HubTreeState loaded ${state.nodeCount} nodes, expected ${snapshot.nodes.length}`,
			);
		}

		const expandStart = performance.now();
		state.expandAll();
		const expandedRows = state.visibleRows();
		const expandAllVisibleRowsMs = round(performance.now() - expandStart);
		if (expandedRows.length !== state.nodeCount) {
			throw new Error(
				`Expected ${state.nodeCount} visible rows after expandAll, got ${expandedRows.length}`,
			);
		}

		const collapseStart = performance.now();
		state.collapseAll();
		const collapsedRows = state.visibleRows();
		const collapseAllMs = round(performance.now() - collapseStart);
		if (collapsedRows.length !== 1) {
			throw new Error(
				`Expected 1 visible row after collapseAll, got ${collapsedRows.length}`,
			);
		}

		state.expandAll();
		const searchStart = performance.now();
		state.setSearchQuery(searchPattern);
		const searchRows = state.visibleRows();
		const searchMs = round(performance.now() - searchStart);
		const searchMatchedRows = searchRows.filter(
			(row) => row.isSearchMatch,
		).length;
		if (searchMatchedRows === 0) {
			throw new Error(
				`Search '${searchPattern}' matched no rows`,
			);
		}
		state.setSearchQuery("");

		const liveNodes = snapshot.nodes.filter(
			(node) => node.kind === "file",
		);
		if (liveNodes.length === 0) {
			throw new Error("No file nodes available for live update cycle");
		}
		let nextEventId = snapshot.eventCursor + 1;
		const cycleTimes: number[] = [];
		for (let index = 0; index < LIVE_UPDATE_EVENTS; index += 1) {
			const cycleStart = performance.now();
			const liveNode = liveNodes[index % liveNodes.length];
			if (!liveNode) continue;
			const eventAt = snapshot.serverTime;
			let event: WorkspaceEvent;
			if (index % 3 === 0) {
				event = makeWriteEvent(
					nextEventId,
					eventAt,
					space,
					liveNode,
					{
						actorId: `bench-agent-${index % 6}`,
						outcome: index % 2 === 0 ? "ok" : "warned",
						source: "hub",
					},
				);
			} else if (index % 3 === 1) {
				event = makeClaimEvent(
					nextEventId,
					eventAt,
					space,
					liveNode,
					index,
				);
			} else {
				event = makePathCreatedEvent(
					nextEventId,
					eventAt,
					space,
					index,
				);
			}
			nextEventId += 1;
			state.apply(event, localMs + index * 10);
			const rows = state.visibleRows();
			const sample = Math.min(rows.length, 16);
			for (let offset = 0; offset < sample; offset += 1) {
				const row = rows[offset];
				if (!row) continue;
				void row.claims.length;
				void row.subtreeClaimCount;
				void row.subtreeConflictCount;
				void row.subtreeUntrackedCount;
				void row.lastWriter;
			}
			cycleTimes.push(performance.now() - cycleStart);
		}
		if (state.activeClaims().length === 0) {
			throw new Error("Expected active claims after live update events");
		}
		const sortedCycles = [...cycleTimes].sort((left, right) => left - right);
		const p50UpdateCycleMs = round(percentile(sortedCycles, 0.5));
		const p95UpdateCycleMs = round(percentile(sortedCycles, 0.95));
		const avgUpdateCycleMs = round(
			cycleTimes.reduce((sum, value) => sum + value, 0) /
				Math.max(1, cycleTimes.length),
		);
		const rssMb = round(process.memoryUsage().rss / (1024 * 1024), 1);

		const limits = createDefaultHubBenchmarkLimits({
			metricSpecs: {
				boardRequestMs: { mode: "single-shot" },
				jsonParseMs: { mode: "single-shot" },
				loadSnapshotMs: { mode: "single-shot" },
				expandAllVisibleRowsMs: { mode: "single-shot" },
				collapseAllMs: { mode: "single-shot" },
				searchMs: { mode: "single-shot" },
				p50UpdateCycleMs: { mode: "median" },
				p95UpdateCycleMs: { mode: "p95" },
				avgUpdateCycleMs: { mode: "single-shot" },
				rssMb: { mode: "memory", maxAbsoluteMiB: 768 },
			},
		});
		const baselineData: HubBenchmarkBaseline = {
			schemaVersion: HUB_BENCHMARK_BASELINE_SCHEMA,
			benchmark: "hub-board",
			generatedAt: new Date().toISOString(),
			runtime: {
				node: process.version,
				platform: process.platform,
				arch: process.arch,
				sqlite: getSqliteVersion(db),
				dbMode: "memory",
				nodes: options.nodes,
			},
			metrics: {
				boardRequestMs,
				jsonParseMs,
				loadSnapshotMs,
				expandAllVisibleRowsMs,
				collapseAllMs,
				searchMs,
				p50UpdateCycleMs,
				p95UpdateCycleMs,
				avgUpdateCycleMs,
				rssMb,
			},
			limits,
		};
		let comparison: HubBaselineComparison | undefined;
		if (options.baselinePath) {
			const baseline = loadBaseline(options.baselinePath);
			comparison = compareHubBaseline(baselineData, baseline, limits);
		}
		if (options.writeBaselinePath) {
			writeBaseline(options.writeBaselinePath, baselineData);
		}
		console.log(
			JSON.stringify({
				nodes: options.nodes,
				paths: snapshot.nodes.length,
				dirs: dirCount,
				files: fileNodes.length,
				claims: snapshot.claims.length,
				plans: snapshot.plans.length,
				locks: snapshot.locks.length,
				boardRequestMs,
				boardPayloadBytes,
				jsonParseMs,
				loadSnapshotMs,
				expandAllVisibleRowsMs,
				collapseAllMs,
				searchMs,
				searchMatchedRows,
				liveUpdateEvents: cycleTimes.length,
				p50UpdateCycleMs,
				p95UpdateCycleMs,
				avgUpdateCycleMs,
				rssMb,
				...(comparison ? { comparison } : {}),
			}),
		);
		if (options.enforce && comparison && comparison.failures.length > 0) {
			exitCode = 1;
		}
	} catch (error) {
		exitCode = 1;
		console.error(error);
	} finally {
		if (mirror) {
			mirror.dispose();
		}
		if (container) {
			await container.dispose();
		}
		rmSync(root, { recursive: true, force: true });
	}
	process.exitCode = exitCode;
}

if (import.meta.main) {
	await main().catch((error: unknown) => {
		console.error(error);
		process.exitCode = 1;
	});
}
