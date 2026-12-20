#!/usr/bin/env node

/**
 * Agent hub M1 initial-scan baseline.
 *
 * Creates 100,000 real files in 200 directories under a temporary root, then
 * runs SpaceMirror.registerAndScanSpace against real node:sqlite through
 * createTestContainer() (in-memory database, foreign keys ON, migrations
 * v1..v14 applied; no watcher). Prints one JSON line:
 * { paths, dirs, files, skipped, scanMs, totalMs, rssMb }
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpaceMirror } from "../src/application/hub/SpaceMirror.js";
import type { PathIndexService } from "../src/application/hub/PathIndexService.js";
import { createTestContainer } from "../src/infrastructure/container/ContainerBootstrap.js";
import { CommonTokens } from "../src/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "../src/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "../src/infrastructure/database/sqlite/SqlitePort.js";

const DIRECTORY_COUNT = 200;
const FILES_PER_DIRECTORY = 500;
const TOTAL_FILES = DIRECTORY_COUNT * FILES_PER_DIRECTORY;

const startedMs = Date.now();
const root = mkdtempSync(join(tmpdir(), "bun-graph-hub-benchmark-"));
let container: Awaited<ReturnType<typeof createTestContainer>> | undefined;
let exitCode = 0;

try {
	for (let directory = 0; directory < DIRECTORY_COUNT; directory += 1) {
		const dirPath = join(root, `dir-${String(directory).padStart(3, "0")}`);
		mkdirSync(dirPath, { recursive: true });
		for (let file = 0; file < FILES_PER_DIRECTORY; file += 1) {
			writeFileSync(
				join(dirPath, `file-${String(file).padStart(3, "0")}.txt`),
				`hub benchmark ${directory}/${file}\n`,
				"utf8",
			);
		}
	}

	container = await createTestContainer();
	const db = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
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
	const rssMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
	console.log(
		JSON.stringify({
			paths,
			dirs: result.scan.dirs,
			files: result.scan.files,
			skipped: result.scan.skipped,
			scanMs: result.scan.durationMs,
			totalMs: Date.now() - startedMs,
			rssMb,
		}),
	);
	if (result.scan.files !== TOTAL_FILES) {
		throw new Error(
			`Expected ${TOTAL_FILES} files, scanned ${result.scan.files}`,
		);
	}
} catch (error) {
	exitCode = 1;
	console.error(error);
} finally {
	if (container) {
		await container.dispose();
	}
	rmSync(root, { recursive: true, force: true });
}
process.exitCode = exitCode;
