#!/usr/bin/env node

/**
 * Agent hub incremental watcher latency baseline (QA-06).
 *
 * Creates a real temporary space (default 200 dirs × 500 files = 100,000
 * files), registers it with autoWatch: true, waits for macOS FSEvents
 * warm-up through a bounded scratch-file probe, then measures end-to-end
 * create/modify/move/delete latency across iterations. Asserts that measured
 * single-file edits only trigger incremental reconciles, never a full rescan.
 */

import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PathIndexService } from "../src/application/hub/PathIndexService.js";
import {
	SpaceMirror,
	type SpaceMirrorReconcileTelemetry,
} from "../src/application/hub/SpaceMirror.js";
import { createTestContainer } from "../src/infrastructure/container/ContainerBootstrap.js";
import { CommonTokens } from "../src/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "../src/infrastructure/container/tokens/DatabaseTokens.js";
import { getSqliteVersion } from "../src/infrastructure/database/sqlite/SqliteAdapter.js";
import type { ISqliteDatabase } from "../src/infrastructure/database/sqlite/SqlitePort.js";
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

const DEFAULT_DIRS = 200;
const DEFAULT_FILES_PER_DIR = 500;
const DEFAULT_ITERATIONS = 5;
const POLL_INTERVAL_MS = 2;
const SLI_03_P95_PASS_MS = 200;
const SLI_03_P95_FAIL_MS = 400;

type OperationName = "create" | "modify" | "move" | "delete";

interface TimingSummary {
	p50Ms: number;
	p95Ms: number;
	maxMs: number;
}

interface CliOptions {
	dirs: number;
	filesPerDir: number;
	iterations: number;
	baselinePath?: string;
	writeBaselinePath?: string;
	enforce: boolean;
	help: boolean;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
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

function summarize(samples: readonly number[]): TimingSummary {
	const sorted = [...samples].sort((left, right) => left - right);
	return {
		p50Ms: round(percentile(sorted, 0.5)),
		p95Ms: round(percentile(sorted, 0.95)),
		maxMs: round(sorted.at(-1) ?? 0),
	};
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

function parsePositiveInteger(name: string, raw: string): number {
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`${name} must be a positive integer`);
	}
	return value;
}

function parseCliOptions(argv: readonly string[]): CliOptions {
	if (argv.includes("--help")) {
		return {
			dirs: DEFAULT_DIRS,
			filesPerDir: DEFAULT_FILES_PER_DIR,
			iterations: DEFAULT_ITERATIONS,
			enforce: false,
			help: true,
		};
	}
	const baselineFlags = parseBaselineCliFlags(argv);
	let dirs = DEFAULT_DIRS;
	let filesPerDir = DEFAULT_FILES_PER_DIR;
	let iterations = DEFAULT_ITERATIONS;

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
		if (arg === "--dirs" || arg.startsWith("--dirs=")) {
			const parsed = readOptionValue(argv, index, "--dirs");
			index = parsed.nextIndex;
			dirs = parsePositiveInteger("--dirs", parsed.value);
			continue;
		}
		if (
			arg === "--files-per-dir" ||
			arg.startsWith("--files-per-dir=")
		) {
			const parsed = readOptionValue(argv, index, "--files-per-dir");
			index = parsed.nextIndex;
			filesPerDir = parsePositiveInteger(
				"--files-per-dir",
				parsed.value,
			);
			continue;
		}
		if (arg === "--iterations" || arg.startsWith("--iterations=")) {
			const parsed = readOptionValue(argv, index, "--iterations");
			index = parsed.nextIndex;
			iterations = parsePositiveInteger("--iterations", parsed.value);
			continue;
		}
		throw new Error(`Unknown option: ${arg}`);
	}

	return {
		dirs,
		filesPerDir,
		iterations,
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
		"Usage: pnpm run benchmark:hub:watch -- [options]",
		"",
		"Options:",
		"  --dirs <n>                Directory count (default: 200)",
		"  --files-per-dir <n>       Files per directory (default: 500)",
		"  --iterations <n>          Rounds per operation (default: 5)",
		"  --baseline <path>         Compare against a versioned baseline JSON",
		"  --enforce                 Exit 1 when baseline comparison fails",
		"  --write-baseline <path>   Write the measured baseline JSON",
		"  --help                    Show this help",
	].join("\n");
}

function roundRssMb(bytes: number): number {
	return round(bytes / (1024 * 1024), 1);
}

async function waitForWatcherReady(
	root: string,
	pathIndex: PathIndexService,
	tableId: string,
	timeoutMs = 20_000,
): Promise<void> {
	const probeName = "watch-bench-readiness-probe.txt";
	const probePath = join(root, probeName);
	const deadline = Date.now() + timeoutMs;
	let attempt = 0;
	while (Date.now() < deadline) {
		attempt += 1;
		const content = `watch readiness probe ${attempt} ${Date.now()}\n`;
		writeFileSync(probePath, content, "utf8");
		const expectedHash = sha256(content);
		const createDeadline = Math.min(deadline, Date.now() + 1_000);
		let observedCreate = false;
		while (Date.now() < createDeadline) {
			const node = pathIndex.getNodeByPath(tableId, probeName);
			if (node?.contentHash === expectedHash) {
				observedCreate = true;
				break;
			}
			await sleep(5);
		}
		if (observedCreate) {
			unlinkSync(probePath);
			const removalDeadline = Math.min(deadline, Date.now() + 2_000);
			while (Date.now() < removalDeadline) {
				if (pathIndex.getNodeByPath(tableId, probeName) === null) {
					return;
				}
				await sleep(5);
			}
		} else {
			try {
				unlinkSync(probePath);
			} catch {
				// Probe was already removed.
			}
		}
		await sleep(30);
	}
	throw new Error(`Timed out after ${timeoutMs}ms waiting for watcher readiness`);
}

async function measureWatchLatency(
	label: OperationName,
	action: () => void,
	isApplied: () => boolean,
	timeoutMs = 20_000,
): Promise<number> {
	const started = performance.now();
	action();
	const deadline = Date.now() + timeoutMs;
	while (Date.now() <= deadline) {
		if (isApplied()) return round(performance.now() - started);
		await sleep(POLL_INTERVAL_MS);
	}
	throw new Error(
		`Timed out after ${timeoutMs}ms waiting for watch ${label} to apply`,
	);
}

async function main(
	argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
	const options = parseCliOptions(argv);
	if (options.help) {
		process.stdout.write(`${usage()}\n`);
		return;
	}

	const root = mkdtempSync(join(tmpdir(), "bun-graph-hub-watch-benchmark-"));
	let container:
		| Awaited<ReturnType<typeof createTestContainer>>
		| undefined;
	let mirror: SpaceMirror | undefined;
	const reconcileEvents: SpaceMirrorReconcileTelemetry[] = [];
	const pendingPathSamples: number[] = [];
	let exitCode = 0;

	try {
		const totalBaseFiles = options.dirs * options.filesPerDir;
		for (let directory = 0; directory < options.dirs; directory += 1) {
			const dirPath = join(
				root,
				`dir-${String(directory).padStart(3, "0")}`,
			);
			mkdirSync(dirPath, { recursive: true });
			for (let file = 0; file < options.filesPerDir; file += 1) {
				writeFileSync(
					join(dirPath, `file-${String(file).padStart(3, "0")}.txt`),
					`hub watch benchmark ${directory}/${file}\n`,
					"utf8",
				);
			}
		}

		const moveHashes = new Map<string, string>();
		for (let roundIndex = 0; roundIndex < options.iterations; roundIndex += 1) {
			writeFileSync(
				join(root, `watch-bench-${roundIndex}-modify.txt`),
				`watch modify baseline ${roundIndex}\n`,
				"utf8",
			);
			const moveName = `watch-bench-${roundIndex}-move.txt`;
			const moveContent = `watch move content ${roundIndex} ${Date.now()}\n`;
			writeFileSync(join(root, moveName), moveContent, "utf8");
			moveHashes.set(moveName, sha256(moveContent));
			writeFileSync(
				join(root, `watch-bench-${roundIndex}-delete.txt`),
				`watch delete content ${roundIndex}\n`,
				"utf8",
			);
		}

		container = await createTestContainer();
		const db = await container.resolve<ISqliteDatabase>(
			DatabaseTokens.DATABASE_CONNECTION,
		);
		const pathIndex = await container.resolve<PathIndexService>(
			CommonTokens.PATH_INDEX_SERVICE,
		);
		mirror = new SpaceMirror(pathIndex, {
			telemetry: {
				onReconcile: (event) => {
					reconcileEvents.push(event);
				},
				onPendingPaths: (count) => {
					pendingPathSamples.push(count);
				},
			},
		});
		const { space, scan } = mirror.registerAndScanSpace({
			identifier: "benchmark-space",
			rootPath: root,
			autoWatch: true,
		});
		const expectedScanFiles =
			totalBaseFiles + options.iterations * 3;
		if (scan.files !== expectedScanFiles) {
			throw new Error(
				`Expected ${expectedScanFiles} files in initial scan, scanned ${scan.files}`,
			);
		}

		await waitForWatcherReady(root, pathIndex, space.tableId);
		// Ignore readiness-probe reconciles; only measured edits count.
		reconcileEvents.length = 0;
		pendingPathSamples.length = 0;

		const samples: Record<OperationName, number[]> = {
			create: [],
			modify: [],
			move: [],
			delete: [],
		};
		for (let roundIndex = 0; roundIndex < options.iterations; roundIndex += 1) {
			const createName = `watch-bench-${roundIndex}-create.txt`;
			const createContent = `watch create ${roundIndex} ${Date.now()}\n`;
			const createHash = sha256(createContent);
			samples.create.push(
				await measureWatchLatency(
					"create",
					() => {
						writeFileSync(join(root, createName), createContent, "utf8");
					},
					() =>
						pathIndex.getNodeByPath(space.tableId, createName)
							?.contentHash === createHash,
				),
			);

			const modifyName = `watch-bench-${roundIndex}-modify.txt`;
			const modifyContent = `watch modify ${roundIndex} ${Date.now()}\n`;
			const modifyHash = sha256(modifyContent);
			samples.modify.push(
				await measureWatchLatency(
					"modify",
					() => {
						writeFileSync(join(root, modifyName), modifyContent, "utf8");
					},
					() =>
						pathIndex.getNodeByPath(space.tableId, modifyName)
							?.contentHash === modifyHash,
				),
			);

			const moveSource = `watch-bench-${roundIndex}-move.txt`;
			const moveTarget = `watch-bench-${roundIndex}-moved.txt`;
			const moveHash = moveHashes.get(moveSource) ?? "";
			samples.move.push(
				await measureWatchLatency(
					"move",
					() => {
						renameSync(
							join(root, moveSource),
							join(root, moveTarget),
						);
					},
					() =>
						pathIndex.getNodeByPath(space.tableId, moveSource) ===
							null &&
						pathIndex.getNodeByPath(space.tableId, moveTarget)
							?.contentHash === moveHash,
				),
			);

			const deleteName = `watch-bench-${roundIndex}-delete.txt`;
			samples.delete.push(
				await measureWatchLatency(
					"delete",
					() => {
						unlinkSync(join(root, deleteName));
					},
					() =>
						pathIndex.getNodeByPath(space.tableId, deleteName) ===
						null,
				),
			);
		}

		const countRow = db
			.query<{ count: number | bigint }, [string]>(
				`SELECT COUNT(*) AS count FROM nodes WHERE table_id = ?`,
			)
			.get(space.tableId);
		const paths = Number(countRow?.count ?? 0);
		const operations: Record<OperationName, TimingSummary> = {
			create: summarize(samples.create),
			modify: summarize(samples.modify),
			move: summarize(samples.move),
			delete: summarize(samples.delete),
		};
		const overall = summarize([
			...samples.create,
			...samples.modify,
			...samples.move,
			...samples.delete,
		]);
		const incrementalReconciles = reconcileEvents.filter(
			(event) => event.mode === "incremental",
		).length;
		const fullReconciles = reconcileEvents.filter(
			(event) => event.mode === "full",
		).length;
		const reconcileDurationMs = summarize(
			reconcileEvents.map((event) => event.durationMs),
		);
		const pendingPathsMax = Math.max(
			0,
			...pendingPathSamples,
			...reconcileEvents.map((event) => event.pendingPaths),
		);
		const sli03Met = overall.p95Ms <= SLI_03_P95_PASS_MS;
		const rssMb = roundRssMb(process.memoryUsage().rss);
		const limits = createDefaultHubBenchmarkLimits({
			metricSpecs: {
				p50Ms: { mode: "median" },
				p95Ms: {
					mode: "p95",
					maxAbsoluteMs: SLI_03_P95_FAIL_MS,
				},
				rssMb: { mode: "memory", maxAbsoluteMiB: 768 },
			},
		});
		const baselineData: HubBenchmarkBaseline = {
			schemaVersion: HUB_BENCHMARK_BASELINE_SCHEMA,
			benchmark: "hub-watch",
			generatedAt: new Date().toISOString(),
			runtime: {
				node: process.version,
				platform: process.platform,
				arch: process.arch,
				sqlite: getSqliteVersion(db),
				dbMode: "memory",
			},
			metrics: {
				p50Ms: overall.p50Ms,
				p95Ms: overall.p95Ms,
				maxMs: overall.maxMs,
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
				paths,
				iterations: options.iterations,
				operations,
				p50Ms: overall.p50Ms,
				p95Ms: overall.p95Ms,
				maxMs: overall.maxMs,
				incrementalReconciles,
				fullReconciles,
				sli03Met,
				rssMb,
				telemetry: {
					reconcileModes: {
						incremental: incrementalReconciles,
						full: fullReconciles,
					},
					reconcileDurationMs,
					pendingPathsMax,
				},
				...(comparison ? { comparison } : {}),
			}),
		);
		if (fullReconciles !== 0) {
			throw new Error(
				`Expected fullReconciles === 0 during single-file edits, got ${fullReconciles}`,
			);
		}
		if (incrementalReconciles === 0) {
			throw new Error(
				"Expected at least one incremental reconcile during measured edits",
			);
		}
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
