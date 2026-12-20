#!/usr/bin/env node

/**
 * Agent hub M1/M2 initial-scan baseline (QA-04).
 *
 * Creates real files under a temporary root (default 200 dirs × 500 files =
 * 100,000 files), then runs SpaceMirror.registerAndScanSpace against real
 * node:sqlite through createTestContainer(). Supports in-memory and disk WAL
 * databases, optional baseline comparison, enforcement, and baseline writing.
 * Prints one JSON line:
 * { paths, dirs, files, skipped, scanMs, totalMs, rssMb, dbMode, comparison? }
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PathIndexService } from "../src/application/hub/PathIndexService.js";
import { SpaceMirror } from "../src/application/hub/SpaceMirror.js";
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

type DatabaseMode = "memory" | "file-wal";

interface CliOptions {
	dbMode: DatabaseMode;
	dirs: number;
	filesPerDir: number;
	baselinePath?: string;
	writeBaselinePath?: string;
	enforce: boolean;
	help: boolean;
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
			dbMode: "memory",
			dirs: DEFAULT_DIRS,
			filesPerDir: DEFAULT_FILES_PER_DIR,
			enforce: false,
			help: true,
		};
	}
	const baselineFlags = parseBaselineCliFlags(argv);
	let dbMode: DatabaseMode = "memory";
	let dirs = DEFAULT_DIRS;
	let filesPerDir = DEFAULT_FILES_PER_DIR;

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
		if (arg === "--db-mode" || arg.startsWith("--db-mode=")) {
			const parsed = readOptionValue(argv, index, "--db-mode");
			index = parsed.nextIndex;
			if (parsed.value !== "memory" && parsed.value !== "file-wal") {
				throw new Error("--db-mode must be 'memory' or 'file-wal'");
			}
			dbMode = parsed.value;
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
		throw new Error(`Unknown option: ${arg}`);
	}

	return {
		dbMode,
		dirs,
		filesPerDir,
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
		"Usage: pnpm run benchmark:hub:scan -- [options]",
		"",
		"Options:",
		"  --db-mode memory|file-wal  SQLite storage mode (default: memory)",
		"  --dirs <n>                 Directory count (default: 200)",
		"  --files-per-dir <n>        Files per directory (default: 500)",
		"  --baseline <path>          Compare against a versioned baseline JSON",
		"  --enforce                  Exit 1 when baseline comparison fails",
		"  --write-baseline <path>    Write the measured baseline JSON",
		"  --help                     Show this help",
	].join("\n");
}

function roundRssMb(bytes: number): number {
	return Math.round((bytes / (1024 * 1024)) * 10) / 10;
}

async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
	const options = parseCliOptions(argv);
	if (options.help) {
		process.stdout.write(`${usage()}\n`);
		return;
	}
	const startedMs = Date.now();
	const root = mkdtempSync(join(tmpdir(), "bun-graph-hub-benchmark-"));
	let databaseDirectory: string | undefined;
	let container:
		| Awaited<ReturnType<typeof createTestContainer>>
		| undefined;
	let exitCode = 0;

	try {
		const totalFiles = options.dirs * options.filesPerDir;
		for (let directory = 0; directory < options.dirs; directory += 1) {
			const dirPath = join(
				root,
				`dir-${String(directory).padStart(3, "0")}`,
			);
			mkdirSync(dirPath, { recursive: true });
			for (let file = 0; file < options.filesPerDir; file += 1) {
				writeFileSync(
					join(dirPath, `file-${String(file).padStart(3, "0")}.txt`),
					`hub benchmark ${directory}/${file}\n`,
					"utf8",
				);
			}
		}

		let databasePath: string | undefined;
		if (options.dbMode === "file-wal") {
			databaseDirectory = mkdtempSync(
				join(tmpdir(), "bun-graph-hub-benchmark-db-"),
			);
			databasePath = join(databaseDirectory, "hub-scan.sqlite");
		}
		container = await createTestContainer(
			databasePath !== undefined ? { databasePath } : {},
		);
		const db = await container.resolve<ISqliteDatabase>(
			DatabaseTokens.DATABASE_CONNECTION,
		);
		if (options.dbMode === "file-wal") {
			const journalMode = db
				.query<{ journal_mode: string }, []>("PRAGMA journal_mode")
				.get()
				?.journal_mode?.toLowerCase();
			if (journalMode !== "wal") {
				throw new Error(
					`Expected file-wal journal mode to be wal, got '${String(journalMode)}'`,
				);
			}
		}
		const pathIndex = await container.resolve<PathIndexService>(
			CommonTokens.PATH_INDEX_SERVICE,
		);
		const mirror = new SpaceMirror(pathIndex);
		const result = mirror.registerAndScanSpace({
			identifier: "benchmark-space",
			rootPath: root,
			autoWatch: false,
		});
		const countRow = db
			.query<{ count: number | bigint }, [string]>(
				`SELECT COUNT(*) AS count FROM nodes WHERE table_id = ?`,
			)
			.get(result.space.tableId);
		const paths = Number(countRow?.count ?? 0);
		const rssMb = roundRssMb(process.memoryUsage().rss);
		const scanMs = result.scan.durationMs;
		const limits = createDefaultHubBenchmarkLimits({
			maxAbsoluteMs: { scanMs: 25_000 },
			metricSpecs: {
				scanMs: {
					mode: "single-shot",
					maxAbsoluteMs: 25_000,
				},
				rssMb: {
					mode: "memory",
					maxAbsoluteMiB: 768,
				},
			},
		});
		const baselineData: HubBenchmarkBaseline = {
			schemaVersion: HUB_BENCHMARK_BASELINE_SCHEMA,
			benchmark: "hub-scan",
			generatedAt: new Date().toISOString(),
			runtime: {
				node: process.version,
				platform: process.platform,
				arch: process.arch,
				sqlite: getSqliteVersion(db),
				dbMode: options.dbMode,
			},
			metrics: { scanMs, rssMb },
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
				dirs: result.scan.dirs,
				files: result.scan.files,
				skipped: result.scan.skipped,
				scanMs,
				totalMs: Date.now() - startedMs,
				rssMb,
				dbMode: options.dbMode,
				...(comparison ? { comparison } : {}),
			}),
		);
		if (result.scan.files !== totalFiles) {
			throw new Error(
				`Expected ${totalFiles} files, scanned ${result.scan.files}`,
			);
		}
		if (options.enforce && comparison && comparison.failures.length > 0) {
			exitCode = 1;
		}
	} catch (error) {
		exitCode = 1;
		console.error(error);
	} finally {
		if (container) {
			await container.dispose();
		}
		rmSync(root, { recursive: true, force: true });
		if (databaseDirectory) {
			rmSync(databaseDirectory, { recursive: true, force: true });
		}
	}
	process.exitCode = exitCode;
}

if (import.meta.main) {
	await main().catch((error: unknown) => {
		console.error(error);
		process.exitCode = 1;
	});
}
