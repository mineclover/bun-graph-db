/**
 * QA-12: Disk-WAL persistence, pre-M5 legacy schema upgrade, and restart
 * recovery E2E for the Agent Hub using real `startStandaloneServer` instances.
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	HubSpaceRecord,
	PathIndexNode,
	PathIndexService,
} from "@/application/hub/PathIndexService.js";
import type { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import type { WorkspaceClaimRecord } from "@/application/services/AgentWorkspaceCrdtService.js";
import {
	getContainer,
} from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import { RepositoryTokens } from "@/infrastructure/container/tokens/RepositoryTokens.js";
import { Database } from "@/infrastructure/database/sqlite/SqliteAdapter.js";
import { SqliteAttributeRepository } from "@/infrastructure/database/sqlite/SqliteAttributeRepository.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import { Attribute } from "@/domain/entities/Attribute.js";
import { setDatabasePath } from "@/config/database.js";
import {
	type StandaloneServerHandle,
	startStandaloneServer,
} from "@/presentation/http/StandaloneServer.js";

const tempDirectories: string[] = [];
const handles: StandaloneServerHandle[] = [];
const savedEnv = new Map<string, string | undefined>();

function makeTempDir(prefix = "agent-hub-restart-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
}

function write(root: string, rel: string, content: string): string {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content, "utf8");
	return abs;
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function setEnv(key: string, value: string | undefined): void {
	if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
}

function restoreEnv(): void {
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	savedEnv.clear();
}

interface JsonResult {
	status: number;
	body: Record<string, unknown>;
}

async function apiRequest(
	baseUrl: string,
	method: string,
	path: string,
	body?: unknown,
): Promise<JsonResult> {
	const response = await fetch(`${baseUrl}${path}`, {
		method,
		headers:
			body !== undefined ? { "Content-Type": "application/json" } : undefined,
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	const text = await response.text();
	let parsed: Record<string, unknown> = {};
	if (text) {
		try {
			const value = JSON.parse(text) as unknown;
			if (value !== null && typeof value === "object" && !Array.isArray(value)) {
				parsed = value as Record<string, unknown>;
			}
		} catch {
			parsed = {};
		}
	}
	return { status: response.status, body: parsed };
}

async function startServer(databasePath: string): Promise<StandaloneServerHandle> {
	const handle = await startStandaloneServer([
		"--port",
		"0",
		"--host",
		"127.0.0.1",
		"--database-path",
		databasePath,
	]);
	handles.push(handle);
	return handle;
}

function pragmaNumber(db: ISqliteDatabase, pragma: string): number {
	const row = db
		.query<Record<string, unknown>, []>(`PRAGMA ${pragma}`)
		.get();
	if (!row) return 0;
	const value = Object.values(row)[0];
	return typeof value === "number" || typeof value === "bigint"
		? Number(value)
		: Number(value ?? 0);
}

function prometheusMetric(prometheus: string, metric: string): number | undefined {
	const escaped = metric.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(`^${escaped}\\s+([0-9]+(?:\\.[0-9]+)?)$`, "m").exec(
		prometheus,
	);
	return match ? Number(match[1]) : undefined;
}

async function waitForWatcherReady(
	baseUrl: string,
	spaceIdentifier: string,
	root: string,
	timeoutMs = 10_000,
): Promise<void> {
	const probeRelPath = "src/watcher-probe.md";
	const deadline = Date.now() + timeoutMs;
	let attempt = 0;
	while (Date.now() < deadline) {
		attempt += 1;
		const content = `# watcher probe ${attempt} ${Date.now()}\n`;
		write(root, probeRelPath, content);
		const expectedHash = sha256(content);
		const attemptDeadline = Date.now() + 450;
		while (Date.now() < attemptDeadline) {
			const tree = await apiRequest(
				baseUrl,
				"GET",
				`/api/hub/tree?space=${encodeURIComponent(spaceIdentifier)}&path=${encodeURIComponent(probeRelPath)}`,
			);
			if (tree.status === 200) {
				const data = tree.body.data as {
					root?: { contentHash?: string };
				};
				if (data.root?.contentHash === expectedHash) return;
			}
			await sleep(20);
		}
	}
	throw new Error(
		`Timed out waiting for watcher readiness on '${spaceIdentifier}'`,
	);
}

async function waitForTreeHash(
	baseUrl: string,
	spaceIdentifier: string,
	relPath: string,
	expectedHash: string,
	timeoutMs = 10_000,
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const tree = await apiRequest(
			baseUrl,
			"GET",
			`/api/hub/tree?space=${encodeURIComponent(spaceIdentifier)}&path=${encodeURIComponent(relPath)}`,
		);
		if (tree.status === 200) {
			const data = tree.body.data as {
				root?: { contentHash?: string };
			};
			if (data.root?.contentHash === expectedHash) return;
		}
		await sleep(20);
	}
	throw new Error(
		`Timed out waiting for '${relPath}' contentHash to become ${expectedHash}`,
	);
}

async function resolveServices(): Promise<{
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
}> {
	const container = getContainer();
	const db = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
	const pathIndex = await container.resolve<PathIndexService>(
		CommonTokens.PATH_INDEX_SERVICE,
	);
	const mirror = await container.resolve<SpaceMirror>(
		CommonTokens.SPACE_MIRROR_SERVICE,
	);
	return { container, db, pathIndex, mirror };
}

afterEach(async () => {
	for (const handle of handles.splice(0)) {
		try {
			await handle.stop();
		} catch {
			// Ignore cleanup failures.
		}
	}
	restoreEnv();
	setDatabasePath(undefined);
	for (const dir of tempDirectories.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("QA-12 disk WAL persistence, schema upgrade, and restart recovery", () => {
	it(
		"upgrades pre-M5 schema/attributes, restarts watchers and occupancy, and shuts down cleanly",
		async () => {
			const baselineListeners = {
				sigint: process.listenerCount("SIGINT"),
				sigterm: process.listenerCount("SIGTERM"),
				uncaughtException: process.listenerCount("uncaughtException"),
				unhandledRejection: process.listenerCount("unhandledRejection"),
			};
			setEnv("NODE_ENV", "test");
			setEnv("BUN_GRAPH_DB_AUTH_REQUIRED", "false");
			setEnv("JSONL_AUTO_RESTORE", "false");
			setEnv("JSONL_AUTO_BACKUP_ON_SHUTDOWN", "false");
			const tempRoot = makeTempDir();
			setEnv("JSONL_BACKUP_DIR", join(tempRoot, "backups"));
			const spaceRoot = join(tempRoot, "workspace");
			const databasePath = join(tempRoot, "data", "hub-restart.sqlite");
			mkdirSync(spaceRoot, { recursive: true });
			mkdirSync(join(tempRoot, "data"), { recursive: true });
			write(spaceRoot, "src/existing.ts", "export const version = 1;\n");
			write(spaceRoot, "src/stable.ts", "export const stable = true;\n");
			write(spaceRoot, "README.md", "# Restart E2E\n");

			// Seed a real disk WAL database through a first standalone boot.
			const seedServer = await startServer(databasePath);
			const created = await apiRequest(
				seedServer.url,
				"POST",
				"/api/hub/spaces",
				{
					identifier: "restart-space",
					rootPath: spaceRoot,
					mode: "advisory",
					autoWatch: false,
				},
			);
			expect(created.status).toBe(201);
			const seededSpace = (
				created.body.data as { space?: HubSpaceRecord }
			).space;
			if (!seededSpace) throw new Error("Seed space was not created");
			const spaceTableId = seededSpace.tableId;
			await seedServer.stop();
			expect(existsSync(databasePath)).toBe(true);

			// Rewind the persisted schema to pre-M5 (no require_lease column and
			// legacy camelCase hub attribute identifiers).
			const fixtureDb = new Database(databasePath);
			try {
				const journalMode = fixtureDb
					.query<{ journal_mode: string }, []>("PRAGMA journal_mode")
					.get();
				expect(String(journalMode?.journal_mode ?? "").toLowerCase()).toBe(
					"wal",
				);
				fixtureDb.exec("PRAGMA foreign_keys = OFF");
				expect(pragmaNumber(fixtureDb, "foreign_keys")).toBe(0);
				fixtureDb.transaction(() => {
					fixtureDb.exec(`CREATE TABLE hub_spaces_pre_m5 (
						table_id     INTEGER PRIMARY KEY REFERENCES tables(id) ON DELETE CASCADE,
						root_path    TEXT NOT NULL UNIQUE,
						mode         TEXT NOT NULL DEFAULT 'advisory' CHECK (mode IN ('advisory','enforce')),
						ignore_globs TEXT NOT NULL DEFAULT '[]',
						created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
					)`);
					fixtureDb.run(
						`INSERT INTO hub_spaces_pre_m5 (table_id, root_path, mode, ignore_globs, created_at)
						 SELECT table_id, root_path, mode, ignore_globs, created_at FROM hub_spaces`,
					);
					fixtureDb.exec("DROP TABLE hub_spaces");
					fixtureDb.exec(
						"ALTER TABLE hub_spaces_pre_m5 RENAME TO hub_spaces",
					);
					fixtureDb.run(
						`UPDATE attributes SET identifier = CASE identifier
							WHEN 'content_hash' THEN 'contentHash'
							WHEN 'last_writer' THEN 'lastWriter'
							WHEN 'last_write_at' THEN 'lastWriteAt'
							ELSE identifier END
						 WHERE table_id = ? AND identifier IN ('content_hash', 'last_writer', 'last_write_at')`,
						[spaceTableId],
					);
				})();
			} finally {
				fixtureDb.exec("PRAGMA foreign_keys = ON");
				expect(pragmaNumber(fixtureDb, "foreign_keys")).toBe(1);
			}
			try {
				const columns = fixtureDb
					.query<{ name: string }, []>("PRAGMA table_info(hub_spaces)")
					.all();
				expect(columns.some((column) => column.name === "require_lease")).toBe(
					false,
				);
				const legacyAttributes = fixtureDb
					.query<{ identifier: string }, [string]>(
						`SELECT identifier FROM attributes WHERE table_id = ? ORDER BY identifier`,
					)
					.all(spaceTableId)
					.map((row) => row.identifier);
				expect(legacyAttributes).toEqual([
					"contentHash",
					"kind",
					"lastWriteAt",
					"lastWriter",
					"mtime",
					"size",
				]);
				expect(
					fixtureDb.query<unknown, []>("PRAGMA foreign_key_check").all(),
				).toEqual([]);
			} finally {
				fixtureDb.close();
			}

			// First scenario boot runs the idempotent upgrades and starts the
			// persisted space watcher.
			const serverA = await startServer(databasePath);
			expect(serverA.port).toBeGreaterThan(0);
			const servicesA = await resolveServices();
			const requireLeaseColumn = servicesA.db
				.query<{ name: string; notnull: number; dflt_value: string | null }, []>(
					"PRAGMA table_info(hub_spaces)",
				)
				.all()
				.find((column) => column.name === "require_lease");
			expect(requireLeaseColumn).toBeTruthy();
			expect(Number(requireLeaseColumn?.notnull)).toBe(1);
			expect(requireLeaseColumn?.dflt_value).toBe("0");
			const journalModeA = servicesA.db
				.query<{ journal_mode: string }, []>("PRAGMA journal_mode")
				.get();
			expect(String(journalModeA?.journal_mode ?? "").toLowerCase()).toBe(
				"wal",
			);
			const canonicalAttributes = servicesA.db
				.query<{ identifier: string }, [string]>(
					`SELECT identifier FROM attributes WHERE table_id = ? ORDER BY identifier`,
				)
				.all(spaceTableId)
				.map((row) => row.identifier);
			expect(canonicalAttributes).toEqual([
				"content_hash",
				"kind",
				"last_write_at",
				"last_writer",
				"mtime",
				"size",
			]);
			const attributeRepository =
				await servicesA.container.resolve<SqliteAttributeRepository>(
					RepositoryTokens.ATTRIBUTE_REPOSITORY,
				);
			expect(attributeRepository).toBeInstanceOf(SqliteAttributeRepository);
			const listedAttributes =
				await attributeRepository.findByTableId(spaceTableId);
			expect(listedAttributes.totalCount).toBe(6);
			for (const attribute of listedAttributes.nodes) {
				expect(attribute).toBeInstanceOf(Attribute);
				expect(attribute.getIdentifier()).toMatch(/^[a-z][a-z0-9_]*$/);
			}
			const listedSpaces = await apiRequest(
				serverA.url,
				"GET",
				"/api/hub/spaces",
			);
			expect(listedSpaces.status).toBe(200);
			const persistedSpace = (
				listedSpaces.body.data as HubSpaceRecord[]
			).find((space) => space.identifier === "restart-space");
			expect(persistedSpace).toMatchObject({
				requireLease: false,
				mode: "advisory",
			});
			expect(servicesA.mirror.getWatcherStats()).toEqual({
				watchedSpaces: 1,
				activeOsWatchers: 1,
				reusedWatchers: 0,
				watcherErrors: 0,
				watcherRecoveries: 0,
				deadOsWatchers: 0,
			});
			const metricsA = await (await fetch(`${serverA.url}/metrics`)).text();
			expect(
				prometheusMetric(metricsA, "bun_graph_db_hub_watched_spaces"),
			).toBeGreaterThanOrEqual(1);

			const claimExisting = await apiRequest(
				serverA.url,
				"POST",
				"/api/hub/claim",
				{
					space: "restart-space",
					paths: ["src/existing.ts"],
					agentId: "agent-existing",
					ttlMs: 3_600_000,
					notice: "existing claim",
				},
			);
			expect(claimExisting.status).toBe(200);
			const existingClaimId = (
				claimExisting.body.data as {
					claims?: WorkspaceClaimRecord[];
				}
			).claims?.[0]?.claimId;
			expect(existingClaimId).toBeTruthy();
			const claimPending = await apiRequest(
				serverA.url,
				"POST",
				"/api/hub/claim",
				{
					space: "restart-space",
					paths: ["src/future-created.ts"],
					agentId: "agent-pending",
					ttlMs: 3_600_000,
					notice: "pending claim",
				},
			);
			expect(claimPending.status).toBe(200);
			const pendingClaimId = (
				claimPending.body.data as {
					claims?: WorkspaceClaimRecord[];
				}
			).claims?.[0]?.claimId;
			expect(pendingClaimId).toBeTruthy();

			const treeA = await apiRequest(
				serverA.url,
				"GET",
				"/api/hub/tree?space=restart-space",
			);
			expect(treeA.status).toBe(200);
			const treeNodes = (treeA.body.data as { nodes?: PathIndexNode[] }).nodes ?? [];
			expect(treeNodes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						path: "src/existing.ts",
						kind: "file",
					}),
					expect.objectContaining({
						path: "src/future-created.ts",
						kind: "pending",
					}),
				]),
			);
			const boardA = await apiRequest(
				serverA.url,
				"GET",
				"/api/hub/board?space=restart-space",
			);
			expect(boardA.status).toBe(200);
			const boardAData = boardA.body.data as {
				nodes?: PathIndexNode[];
				claims?: WorkspaceClaimRecord[];
			};
			expect(boardAData.nodes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						path: "src/future-created.ts",
						kind: "pending",
					}),
				]),
			);
			expect(boardAData.claims?.map((claim) => claim.claimId).sort()).toEqual(
				[existingClaimId, pendingClaimId].sort(),
			);
			const patched = await apiRequest(
				serverA.url,
				"PATCH",
				"/api/hub/spaces/restart-space",
				{ requireLease: true, mode: "enforce" },
			);
			expect(patched.status).toBe(200);
			expect((patched.body.data as HubSpaceRecord).requireLease).toBe(true);
			expect((patched.body.data as HubSpaceRecord).mode).toBe("enforce");

			await serverA.stop();
			await serverA.stop();
			await expect(fetch(`${serverA.url}/health`)).rejects.toThrow();
			expect(() => getContainer()).toThrow(/not initialized/i);

			// Second scenario boot restores settings, claims, pending node, and
			// automatically starts the persisted space watcher again.
			const serverB = await startServer(databasePath);
			expect(serverB.port).toBeGreaterThan(0);
			const servicesB = await resolveServices();
			const spacesB = await apiRequest(
				serverB.url,
				"GET",
				"/api/hub/spaces",
			);
			expect(spacesB.status).toBe(200);
			const restartSpaceB = (
				spacesB.body.data as HubSpaceRecord[]
			).find((space) => space.identifier === "restart-space");
			expect(restartSpaceB).toMatchObject({
				requireLease: true,
				mode: "enforce",
			});
			const requireLeaseRow = servicesB.db
				.query<{ require_lease: number | bigint }, [string]>(
					`SELECT require_lease FROM hub_spaces WHERE table_id = ?`,
				)
				.get(spaceTableId);
			expect(Number(requireLeaseRow?.require_lease)).toBe(1);

			const boardB = await apiRequest(
				serverB.url,
				"GET",
				"/api/hub/board?space=restart-space",
			);
			expect(boardB.status).toBe(200);
			const boardBData = boardB.body.data as {
				nodes?: PathIndexNode[];
				claims?: WorkspaceClaimRecord[];
			};
			expect(boardBData.nodes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						path: "src/existing.ts",
						kind: "file",
					}),
					expect.objectContaining({
						path: "src/future-created.ts",
						kind: "pending",
					}),
				]),
			);
			const restoredClaims = boardBData.claims ?? [];
			expect(restoredClaims.map((claim) => claim.claimId).sort()).toEqual(
				[existingClaimId, pendingClaimId].sort(),
			);
			for (const claim of restoredClaims) {
				expect(claim.status).toBe("claimed");
				if (claim.claimId === existingClaimId) {
					expect(claim.agentId).toBe("agent-existing");
					expect(claim.metadata).toMatchObject({
						path: "src/existing.ts",
					});
				} else {
					expect(claim.agentId).toBe("agent-pending");
					expect(claim.metadata).toMatchObject({
						path: "src/future-created.ts",
					});
				}
			}
			const existingConflict = await apiRequest(
				serverB.url,
				"POST",
				"/api/hub/check",
				{
					space: "restart-space",
					path: "src/existing.ts",
					agentId: "agent-other",
					op: "write",
				},
			);
			expect(existingConflict.status).toBe(200);
			const existingCheckData = existingConflict.body.data as {
				decision?: string;
				report?: {
					mode?: string;
					violations?: Array<{ holderId?: string }>;
				};
			};
			expect(existingCheckData.decision).toBe("deny");
			expect(existingCheckData.report?.mode).toBe("enforce");
			expect(
				existingCheckData.report?.violations?.some(
					(violation) => violation.holderId === "agent-existing",
				),
			).toBe(true);
			const pendingConflict = await apiRequest(
				serverB.url,
				"POST",
				"/api/hub/check",
				{
					space: "restart-space",
					path: "src/future-created.ts",
					agentId: "agent-other",
					op: "write",
				},
			);
			expect(pendingConflict.status).toBe(200);
			const pendingCheckData = pendingConflict.body.data as {
				decision?: string;
				report?: { violations?: Array<{ holderId?: string }> };
			};
			expect(pendingCheckData.decision).toBe("deny");
			expect(
				pendingCheckData.report?.violations?.some(
					(violation) => violation.holderId === "agent-pending",
				),
			).toBe(true);
			const ownCheck = await apiRequest(
				serverB.url,
				"POST",
				"/api/hub/check",
				{
					space: "restart-space",
					path: "src/existing.ts",
					agentId: "agent-existing",
					op: "write",
				},
			);
			expect(ownCheck.status).toBe(200);
			expect((ownCheck.body.data as { decision?: string }).decision).toBe(
				"allow",
			);
			const leaseCheck = await apiRequest(
				serverB.url,
				"POST",
				"/api/hub/check",
				{
					space: "restart-space",
					path: "src/stable.ts",
					agentId: "agent-other",
					op: "write",
				},
			);
			expect(leaseCheck.status).toBe(200);
			const leaseData = leaseCheck.body.data as {
				decision?: string;
				reason?: string;
			};
			expect(leaseData.decision).toBe("deny");
			expect(leaseData.reason).toBe("LEASE_REQUIRED");

			expect(servicesB.mirror.getWatcherStats()).toEqual({
				watchedSpaces: 1,
				activeOsWatchers: 1,
				reusedWatchers: 0,
				watcherErrors: 0,
				watcherRecoveries: 0,
				deadOsWatchers: 0,
			});
			const metricsB = await (await fetch(`${serverB.url}/metrics`)).text();
			expect(
				prometheusMetric(metricsB, "bun_graph_db_hub_watched_spaces"),
			).toBeGreaterThanOrEqual(1);
			await waitForWatcherReady(
				serverB.url,
				"restart-space",
				spaceRoot,
			);
			const nextContent = "export const version = 2;\n";
			write(spaceRoot, "src/existing.ts", nextContent);
			const nextHash = sha256(nextContent);
			await waitForTreeHash(
				serverB.url,
				"restart-space",
				"src/existing.ts",
				nextHash,
			);
			const updatedTree = await apiRequest(
				serverB.url,
				"GET",
				"/api/hub/tree?space=restart-space&path=src%2Fexisting.ts",
			);
			expect(updatedTree.status).toBe(200);
			expect(
				(updatedTree.body.data as { root?: { contentHash?: string } }).root
					?.contentHash,
			).toBe(nextHash);
			const storedHash = servicesB.db
				.query<{ value: string }, [string, string]>(
					`SELECT na.value AS value
					 FROM node_attributes na
					 JOIN attributes a ON a.id = na.attribute_id
					 JOIN nodes n ON n.id = na.node_id
					 WHERE n.table_id = ? AND n.content = ? AND a.identifier = 'content_hash'
					 LIMIT 1`,
				)
				.get(spaceTableId, "src/existing.ts");
			expect(storedHash?.value).toBe(nextHash);
			const metricsAfterEdit = await (
				await fetch(`${serverB.url}/metrics`)
			).text();
			const incrementalMatch =
				/bun_graph_db_hub_watch_reconcile_duration_ms_count\{mode="incremental"\}\s+([0-9]+(?:\.[0-9]+)?)/.exec(
					metricsAfterEdit,
				);
			expect(Number(incrementalMatch?.[1] ?? 0)).toBeGreaterThanOrEqual(1);
			expect(
				prometheusMetric(
					metricsAfterEdit,
					"bun_graph_db_hub_watched_spaces",
				),
			).toBeGreaterThanOrEqual(1);

			const pendingCounts: number[] = [];
			servicesB.mirror.setTelemetry({
				onPendingPaths: (count) => pendingCounts.push(count),
			});
			await serverB.stop();
			expect(servicesB.mirror.getWatcherStats()).toEqual({
				watchedSpaces: 0,
				activeOsWatchers: 0,
				reusedWatchers: 0,
				watcherErrors: 0,
				watcherRecoveries: 0,
				deadOsWatchers: 0,
			});
			expect(pendingCounts.at(-1)).toBe(0);
			expect(() => servicesB.db.query<{ x: number }, []>("SELECT 1").get()).toThrow();
			expect(() => servicesB.db.exec("SELECT 1")).toThrow();
			expect(() => getContainer()).toThrow(/not initialized/i);
			await expect(fetch(`${serverB.url}/health`)).rejects.toThrow();
			expect(process.listenerCount("SIGINT")).toBe(baselineListeners.sigint);
			expect(process.listenerCount("SIGTERM")).toBe(baselineListeners.sigterm);
			expect(process.listenerCount("uncaughtException")).toBe(
				baselineListeners.uncaughtException,
			);
			expect(process.listenerCount("unhandledRejection")).toBe(
				baselineListeners.unhandledRejection,
			);

			const verifyDb = new Database(databasePath, { readonly: true });
			try {
				const persistedLease = verifyDb
					.query<{ require_lease: number | bigint }, [string]>(
						`SELECT require_lease FROM hub_spaces WHERE table_id = ?`,
					)
					.get(spaceTableId);
				expect(Number(persistedLease?.require_lease)).toBe(1);
				const persistedHash = verifyDb
					.query<{ value: string }, [string, string]>(
						`SELECT na.value AS value
						 FROM node_attributes na
						 JOIN attributes a ON a.id = na.attribute_id
						 JOIN nodes n ON n.id = na.node_id
						 WHERE n.table_id = ? AND n.content = ? AND a.identifier = 'content_hash'
						 LIMIT 1`,
					)
					.get(spaceTableId, "src/existing.ts");
				expect(persistedHash?.value).toBe(nextHash);
			} finally {
				verifyDb.close();
			}
		},
		120_000,
	);
});
