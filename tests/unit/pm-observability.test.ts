import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HubSpaceRecord, PathIndexService } from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import { WriteReportService } from "@/application/hub/WriteReportService.js";
import { setDatabasePath } from "@/config/database.js";
import { PerformanceMonitor } from "@/core/utils/PerformanceMonitor.js";
import { getContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import {
	MetricsRegistry,
	normalizeHttpRouteTemplate,
} from "@/presentation/http/observability/MetricsRegistry.js";
import {
	handleOpsOrStudioRoute,
	recordHttpResponseMetric,
} from "@/presentation/http/observability/OpsRoutes.js";
import type { StandaloneServerHandle } from "@/presentation/http/StandaloneServer.js";
import { startStandaloneServer } from "@/presentation/http/StandaloneServer.js";
import {
	eventToApplySliLabel,
	eventToApplySliStatus,
	formatEventToApplyDiagnostic,
	formatEventToApplyMs,
	HubTreeState,
} from "@/presentation/ui/hub/HubTreeState.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const tempDirectories: string[] = [];
const handles: StandaloneServerHandle[] = [];
const savedEnv = new Map<string, string | undefined>();

function makeTempDir(prefix = "pm-observability-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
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

function write(root: string, relPath: string, content: string): string {
	const abs = join(root, relPath);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content, "utf8");
	return abs;
}

async function waitFor<T>(
	read: () => Promise<T | null | undefined | false> | T | null | undefined | false,
	timeoutMs = 8_000,
	intervalMs = 100,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (value) return value;
		if (Date.now() > deadline) {
			throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
		}
		await new Promise((resolvePromise) =>
			setTimeout(resolvePromise, intervalMs),
		);
	}
}

function metricValue(prometheus: string, name: string): number | undefined {
	const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(`^${escaped}\\s+([0-9]+(?:\\.[0-9]+)?)$`, "m").exec(
		prometheus,
	);
	return match ? Number(match[1]) : undefined;
}

afterEach(async () => {
	for (const handle of handles.splice(0)) {
		try {
			await handle.stop();
		} catch {
			// Best-effort cleanup for failed tests.
		}
	}
	restoreEnv();
	setDatabasePath(undefined);
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function configureStandaloneEnv(tempRoot: string): void {
	setEnv("NODE_ENV", "test");
	setEnv("BUN_GRAPH_DB_AUTH_REQUIRED", "false");
	setEnv("BUN_GRAPH_DB_API_TOKEN", undefined);
	setEnv("BUN_GRAPH_DB_ACCESS_TOKENS", undefined);
	setEnv("BUN_GRAPH_DB_INTERNAL_BRIDGE_TOKEN", undefined);
	setEnv("JSONL_AUTO_RESTORE", "false");
	setEnv("JSONL_AUTO_BACKUP_ON_SHUTDOWN", "false");
	setEnv("JSONL_BACKUP_DIR", join(tempRoot, "backups"));
}

describe("PM-09 UI diagnostic drawer", () => {
	it("formats event-to-apply diagnostics and SLI-11 statuses", () => {
		const idle = { count: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
		expect(eventToApplySliStatus(idle)).toBe("idle");
		expect(eventToApplySliLabel("idle")).toBe("-");
		expect(formatEventToApplyDiagnostic(idle)).toBe(
			"count 0 · p50 0ms · p95 0ms · max 0ms · SLI-11 -",
		);

		const passing = { count: 5, p50Ms: 12.34, p95Ms: 200, maxMs: 250 };
		expect(eventToApplySliStatus(passing)).toBe("pass");
		expect(eventToApplySliLabel("pass")).toBe("Pass");
		expect(formatEventToApplyDiagnostic(passing)).toBe(
			"count 5 · p50 12.3ms · p95 200ms · max 250ms · SLI-11 Pass",
		);

		expect(
			eventToApplySliStatus({ count: 1, p50Ms: 1, p95Ms: 200.5, maxMs: 300 }),
		).toBe("warn");
		expect(
			eventToApplySliStatus({ count: 2, p50Ms: 1, p95Ms: 500, maxMs: 600 }),
		).toBe("warn");
		expect(eventToApplySliLabel("warn")).toBe("Warn");
		expect(
			eventToApplySliStatus({ count: 3, p50Ms: 1, p95Ms: 501, maxMs: 700 }),
		).toBe("fail");
		expect(eventToApplySliLabel("fail")).toBe("Fail");
		expect(formatEventToApplyMs(Number.NaN)).toBe("-");
		expect(formatEventToApplyMs(1.25)).toBe("1.3ms");

		const state = new HubTreeState();
		state.loadSnapshot(
			{
				space: {
					tableId: "tbl",
					identifier: "diag-space",
					rootPath: "/tmp/diag-space",
					mode: "advisory",
					ignoreGlobs: [],
					requireLease: false,
					createdAt: "2026-01-01T00:00:00.000Z",
				},
				serverTime: "2026-01-01T00:00:00.000Z",
				eventCursor: 0,
				nodes: [],
				claims: [],
				plans: [],
				locks: [],
			},
			1_000,
		);
		state.apply(
			{
				type: "resync",
				reason: "probe",
				id: 1,
				at: "2026-01-01T00:00:00.000Z",
			} as never,
			1_000 + 80,
		);
		const stats = state.eventToApplyStats();
		expect(stats.count).toBe(1);
		expect(eventToApplySliStatus(stats)).toBe("pass");
		expect(formatEventToApplyDiagnostic(stats)).toContain("SLI-11 Pass");
	});

	it("keeps the diagnostics drawer contract separate from the virtualized row container", () => {
		const entrySource = readFileSync(
			resolve(REPO_ROOT, "src/presentation/ui/hub/hub-entry.ts"),
			"utf8",
		);
		const stateSource = readFileSync(
			resolve(REPO_ROOT, "src/presentation/ui/hub/HubTreeState.ts"),
			"utf8",
		);
		const cssSource = readFileSync(
			resolve(REPO_ROOT, "src/presentation/ui/hub/hub.css"),
			"utf8",
		);

		expect(entrySource).not.toMatch(/from\s+["']node:/);
		expect(stateSource).not.toMatch(/from\s+["']node:/);
		expect(entrySource).toContain("formatEventToApplyDiagnostic");
		expect(entrySource).toContain("eventToApplySliStatus");
		expect(entrySource).toContain('"diagnostics-toggle"');
		expect(entrySource).toContain('"diagnostics-panel"');
		expect(entrySource).toContain('"aria-expanded"');
		expect(entrySource).toContain('"aria-controls"');
		expect(entrySource).toContain('"hub-diagnostics-panel"');
		expect(entrySource).toContain("this.diagnosticsPanel.hidden = true");
		expect(entrySource).toContain(
			"this.diagnosticsPanel.hidden = !open",
		);
		expect(entrySource).toContain(
			"this.root.replaceChildren(app, this.diagnosticsPanel, this.tip)",
		);
		expect(entrySource).not.toContain("this.rowsEl.append(this.diagnostics");
		expect(entrySource).toContain(
			"if (this.diagnosticsOpen) this.scheduleRender();",
		);
		expect(entrySource).toContain(
			"if (this.diagnosticsOpen) this.renderDiagnostics();",
		);
		expect(entrySource).toContain('this.diagnosticsSummaryEl.dataset.role = "diagnostics-event-latency"');
		for (const role of [
			"diagnostics-count",
			"diagnostics-p50",
			"diagnostics-p95",
			"diagnostics-max",
			"diagnostics-sli11",
			"diagnostics-stream",
			"diagnostics-cursor",
			"diagnostics-event-count",
			"diagnostics-space",
			"diagnostics-nodes",
			"diagnostics-claims",
			"diagnostics-plans",
			"diagnostics-locks",
			"diagnostics-untracked",
		]) {
			expect(entrySource).toContain(`"${role}"`);
		}
		expect(stateSource).toContain("export function formatEventToApplyDiagnostic");
		expect(cssSource).toContain(".hub-diagnostics[hidden]");
		expect(cssSource).toContain(".hub-diagnostics-toggle");
	});
});

describe("PM-10 bounded HTTP route metrics", () => {
	it("caps route template cardinality and is idempotent", () => {
		expect(normalizeHttpRouteTemplate("/api/hub/check")).toBe(
			"/api/hub/check",
		);
		expect(normalizeHttpRouteTemplate("/api/hub/check/")).toBe(
			"/api/hub/check",
		);
		expect(normalizeHttpRouteTemplate("/studio/hub")).toBe("/studio/hub");
		expect(normalizeHttpRouteTemplate("/studio/hub.css")).toBe(
			"/studio/asset",
		);
		expect(normalizeHttpRouteTemplate("/studio/hub.js")).toBe(
			"/studio/asset",
		);
		expect(normalizeHttpRouteTemplate("/api/hub/spaces/space-42")).toBe(
			"/api/hub/spaces/:space",
		);
		expect(normalizeHttpRouteTemplate("/api/workspace/events")).toBe(
			"/api/workspace/events",
		);
		expect(normalizeHttpRouteTemplate("/api/workspace/claim")).toBe(
			"/api/workspace/:action",
		);
		expect(normalizeHttpRouteTemplate("/api/concurrency/claim")).toBe(
			"/api/concurrency/:action",
		);
		expect(normalizeHttpRouteTemplate("/api/nodes/node-1")).toBe(
			"/api/nodes/:id",
		);
		expect(normalizeHttpRouteTemplate("/api/tables/table-1")).toBe(
			"/api/tables/:id",
		);
		expect(normalizeHttpRouteTemplate("/api/attributes/tables/table-1")).toBe(
			"/api/attributes/tables/:tableId",
		);
		expect(normalizeHttpRouteTemplate("/api/relations/rel-1")).toBe(
			"/api/relations/:id",
		);
		expect(normalizeHttpRouteTemplate("/sub/table-1/mcp")).toBe(
			"/sub/:tableId/mcp",
		);
		expect(normalizeHttpRouteTemplate("/attacker/raw/path")).toBe("/other");
		expect(normalizeHttpRouteTemplate("")).toBe("/other");
		expect(normalizeHttpRouteTemplate("/bad\0path")).toBe("/other");

		const templates = new Set<string>();
		for (let index = 0; index < 500; index += 1) {
			templates.add(normalizeHttpRouteTemplate(`/api/nodes/id-${index}`));
			templates.add(
				normalizeHttpRouteTemplate(`/api/hub/spaces/space-${index}`),
			);
			templates.add(normalizeHttpRouteTemplate(`/dynamic/${index}`));
		}
		expect([...templates].sort()).toEqual([
			"/api/hub/spaces/:space",
			"/api/nodes/:id",
			"/other",
		]);
		expect(
			[...templates].every(
				(template) => normalizeHttpRouteTemplate(template) === template,
			),
		).toBe(true);
	});

	it("exports route histograms and status counters in Prometheus and JSON snapshots", () => {
		const registry = new MetricsRegistry();
		registry.recordHttpRequest({
			method: "GET",
			surface: "rest",
			status: 200,
			durationMs: 12,
			route: "/api/hub/check",
		});
		registry.recordHttpRequest({
			method: "POST",
			surface: "rest",
			status: 404,
			durationMs: 60,
			isMutation: true,
			route: "/api/nodes/raw-node-id",
		});

		const snapshot = registry.toJsonSnapshot();
		expect(snapshot.httpByStatus).toEqual({ "200": 1, "404": 1 });
		expect(snapshot.httpRouteDurationMs["/api/hub/check"]).toMatchObject({
			count: 1,
			sum: 12,
		});
		expect(snapshot.httpRouteDurationMs["/api/nodes/:id"]).toMatchObject({
			count: 1,
			sum: 60,
		});
		expect(snapshot.httpRouteDurationMs["/api/nodes/raw-node-id"]).toBeUndefined();

		const prometheus = registry.renderPrometheus();
		expect(prometheus).toContain(
			'bun_graph_db_http_responses_total{status="200"} 1',
		);
		expect(prometheus).toContain(
			'bun_graph_db_http_responses_total{status="404"} 1',
		);
		expect(prometheus).toContain(
			'bun_graph_db_http_route_duration_ms_bucket{route="/api/hub/check",le="25"} 1',
		);
		expect(prometheus).toContain(
			'bun_graph_db_http_route_duration_ms_sum{route="/api/hub/check"} 12',
		);
		expect(prometheus).toContain(
			'bun_graph_db_http_route_duration_ms_count{route="/api/hub/check"} 1',
		);
		expect(prometheus).toContain(
			'bun_graph_db_http_route_duration_ms_count{route="/api/nodes/:id"} 1',
		);
		expect(
			prometheus.match(
				/^# TYPE bun_graph_db_http_route_duration_ms histogram$/gm,
			),
		).toHaveLength(1);

		recordHttpResponseMetric(
			registry,
			new Request("http://localhost/api/hub/spaces/space-7"),
			"/api/hub/spaces/space-7",
			new Response("{}", { status: 201 }),
			Date.now() - 5,
		);
		const mapped = registry.toJsonSnapshot();
		expect(mapped.httpRouteDurationMs["/api/hub/spaces/:space"]?.count).toBe(1);
		expect(
			mapped.httpRouteDurationMs["/api/hub/spaces/space-7"],
		).toBeUndefined();
	});
});

describe("PM-11 PerformanceMonitor integration", () => {
	it("records pre-measured durations with raw PerformanceMonitor.record", () => {
		const monitor = new PerformanceMonitor({
			slowThresholdMs: 10,
			maxMetricsPerOperation: 10,
		});
		const slow = monitor.record("manual-op", 25, {
			success: false,
			metadata: { source: "test" },
		});
		expect(slow.durationMs).toBe(25);
		expect(slow.success).toBe(false);
		expect(slow.endedAt).toBeGreaterThanOrEqual(slow.startedAt);
		const fast = monitor.record("manual-op", 5);
		expect(fast.durationMs).toBe(5);
		expect(fast.success).toBe(true);
		monitor.record("manual-op", 7, { metadata: { source: "third" } });
		const recent = monitor.getRecentMetrics("manual-op", 10);
		expect(recent).toHaveLength(3);
		expect(recent[2]?.metadata).toEqual({ source: "third" });
		expect(monitor.getSlowOperations().map((item) => item.durationMs)).toContain(
			25,
		);
	});

	it("attaches, captures slow operations above threshold, bounds recent history, and detaches", () => {
		const registry = new MetricsRegistry();
		expect(registry.getSlowOperationSnapshot()).toBeNull();
		registry.recordOperationTiming("noop", 999);
		const detachedJson = registry.toJsonSnapshot();
		expect(detachedJson.slowOperations).toBeUndefined();
		expect(detachedJson.runtime).toBeUndefined();
		expect(registry.renderPrometheus()).toContain(
			"bun_graph_db_slow_operations_total 0",
		);

		const monitor = new PerformanceMonitor({ slowThresholdMs: 50 });
		registry.attachPerformanceMonitor(monitor, { slowThresholdMs: 50 });
		expect(registry.getSlowOperationSnapshot()).toEqual({
			totalCount: 0,
			slowThresholdMs: 50,
			recent: [],
		});

		registry.recordOperationTiming("op.fast", 50);
		expect(registry.getSlowOperationSnapshot()?.totalCount).toBe(0);
		expect(monitor.getRecentMetrics("op.fast", 10)).toHaveLength(1);

		registry.recordOperationTiming("op.slow", 50.5, false, { id: 1 });
		expect(registry.getSlowOperationSnapshot()).toMatchObject({
			totalCount: 1,
			slowThresholdMs: 50,
			recent: [
				{
					operation: "op.slow",
					durationMs: 50.5,
					success: false,
				},
			],
		});

		for (let index = 0; index < 25; index += 1) {
			registry.recordOperationTiming(`op.burst.${index}`, 60 + index);
		}
		const snapshot = registry.getSlowOperationSnapshot();
		expect(snapshot?.totalCount).toBe(26);
		expect(snapshot?.recent).toHaveLength(20);
		expect(snapshot?.recent[0]).toMatchObject({
			operation: "op.burst.5",
			durationMs: 65,
		});
		expect(snapshot?.recent[19]).toMatchObject({
			operation: "op.burst.24",
			durationMs: 84,
		});
		const json = registry.toJsonSnapshot();
		expect(json.slowOperations?.totalCount).toBe(26);
		expect(registry.renderPrometheus()).toContain(
			"bun_graph_db_slow_operations_total 26",
		);

		// Hub MCP tool invocations forward durations when a monitor is attached.
		registry.recordHubMcpToolInvocation("hub_tree", "ok", 120);
		expect(registry.getSlowOperationSnapshot()?.totalCount).toBe(27);
		expect(
			registry
				.getSlowOperationSnapshot()
				?.recent.some(
					(entry) =>
						entry.operation === "mcp.tool.hub_tree" &&
						entry.durationMs === 120,
				),
		).toBe(true);

		registry.attachPerformanceMonitor(null);
		expect(registry.getSlowOperationSnapshot()).toBeNull();
		expect(registry.toJsonSnapshot().slowOperations).toBeUndefined();
		expect(registry.renderPrometheus()).toContain(
			"bun_graph_db_slow_operations_total 0",
		);
	});

	it("opts in through BUN_GRAPH_DB_SLOW_OP_THRESHOLD_MS on a real standalone server", async () => {
		const tempRoot = makeTempDir();
		configureStandaloneEnv(tempRoot);
		setEnv("BUN_GRAPH_DB_SLOW_OP_THRESHOLD_MS", "0.000001");
		const databasePath = join(tempRoot, "data", "slow-ops.sqlite");
		mkdirSync(join(databasePath, ".."), { recursive: true });
		const handle = await startStandaloneServer([
			"--port",
			"0",
			"--host",
			"127.0.0.1",
			"--database-path",
			databasePath,
		]);
		handles.push(handle);

		const health = await fetch(`${handle.url}/health`);
		expect(health.status).toBe(200);
		await health.text();

		const snapshotResponse = await fetch(`${handle.url}/metrics?format=json`);
		expect(snapshotResponse.status).toBe(200);
		const snapshot = (await snapshotResponse.json()) as {
			slowOperations?: {
				totalCount: number;
				slowThresholdMs: number;
				recent: Array<{ operation: string; durationMs: number; success: boolean; endedAt: number }>;
			};
		};
		expect(snapshot.slowOperations).toBeDefined();
		expect(snapshot.slowOperations?.slowThresholdMs).toBe(0.000001);
		expect(snapshot.slowOperations?.totalCount).toBeGreaterThanOrEqual(1);
		expect(
			snapshot.slowOperations?.recent.some(
				(entry) =>
					entry.operation === "http.request" &&
					entry.durationMs >= 0 &&
					entry.success === true &&
					Number.isFinite(entry.endedAt),
			),
		).toBe(true);

		const prometheus = await (await fetch(`${handle.url}/metrics`)).text();
		expect(metricValue(prometheus, "bun_graph_db_slow_operations_total")).toBeGreaterThanOrEqual(1);
	});

	it("keeps the monitor detached and slow metrics empty when the env threshold is unset", async () => {
		const tempRoot = makeTempDir();
		configureStandaloneEnv(tempRoot);
		setEnv("BUN_GRAPH_DB_SLOW_OP_THRESHOLD_MS", undefined);
		const handle = await startStandaloneServer([
			"--port",
			"0",
			"--host",
			"127.0.0.1",
			"--database-path",
			":memory:",
		]);
		handles.push(handle);
		const response = await fetch(`${handle.url}/metrics?format=json`);
		const snapshot = (await response.json()) as {
			slowOperations?: unknown;
			runtime?: {
				processResidentMemoryBytes?: number;
				eventLoopLagMs?: number;
				sqliteWalSizeBytes?: number;
			};
		};
		expect(snapshot.slowOperations).toBeUndefined();
		expect(snapshot.runtime?.sqliteWalSizeBytes).toBe(0);
		expect(snapshot.runtime?.processResidentMemoryBytes).toBeGreaterThan(0);
		expect(snapshot.runtime?.eventLoopLagMs).toBeGreaterThanOrEqual(0);
		const prometheus = await (await fetch(`${handle.url}/metrics`)).text();
		expect(prometheus).toContain("bun_graph_db_slow_operations_total 0");
	});
});

describe("PM-12 runtime gauges, WAL size, and pending timers", () => {
	it("tracks pending untracked timers on WriteReportService and exposes WAL checkpoints", async () => {
		const events = {
			publish: () => 1,
			atomically: (fn: () => unknown) => fn(),
		};
		const writeReports = new WriteReportService(
			{} as PathIndexService,
			{} as PathOccupancyService,
			events as never,
			{ untrackedDelayMs: 60_000 },
		);
		const space = {
			tableId: "tbl-1",
			identifier: "timer-space",
			rootPath: "/tmp/timer-space",
		} as HubSpaceRecord;
		try {
			expect(writeReports.getPendingUntrackedCount()).toBe(0);
			expect(writeReports.onWatcherWrite(space, "src/a.ts", "hash-a")).toBe(
				false,
			);
			expect(writeReports.getPendingUntrackedCount()).toBe(1);
			expect(writeReports.onWatcherWrite(space, "src/b.ts", "hash-b")).toBe(
				false,
			);
			expect(writeReports.getPendingUntrackedCount()).toBe(2);
			writeReports.clearPendingTimers();
			expect(writeReports.getPendingUntrackedCount()).toBe(0);
			expect(writeReports.onWatcherWrite(space, "src/c.ts", "hash-c")).toBe(
				false,
			);
			expect(writeReports.getPendingUntrackedCount()).toBe(1);
		} finally {
			writeReports.close();
		}
		expect(writeReports.getPendingUntrackedCount()).toBe(0);

		const registry = new MetricsRegistry();
		registry.recordSqliteWalCheckpoint(12.5);
		const json = registry.toJsonSnapshot();
		expect(json.runtime?.sqliteWalCheckpointDurationMs).toBe(12.5);
		expect(registry.renderPrometheus()).toContain(
			"bun_graph_db_sqlite_wal_checkpoint_duration_ms 12.5",
		);
		registry.recordSqliteWalCheckpoint(Number.NaN);
		expect(
			registry.toJsonSnapshot().runtime?.sqliteWalCheckpointDurationMs,
		).toBe(12.5);

		const metricsResponse = handleOpsOrStudioRoute(
			new Request("http://localhost/metrics"),
			new URL("http://localhost/metrics"),
			registry,
		);
		expect(metricsResponse).not.toBeNull();
		expect(await metricsResponse?.text()).toContain(
			"bun_graph_db_sqlite_wal_checkpoint_duration_ms 12.5",
		);
	});

	it("discovers WAL size for real file paths and never checks memory databases", async () => {
		const moduleSource = readFileSync(
			resolve(REPO_ROOT, "src/presentation/http/StandaloneServer.ts"),
			"utf8",
		);
		expect(moduleSource).not.toMatch(/PRAGMA\s+wal_checkpoint/i);
		expect(moduleSource).toContain("monitorEventLoopDelay");
		expect(moduleSource).toContain("eventLoopDelay.disable()");

		const tempRoot = makeTempDir();
		configureStandaloneEnv(tempRoot);
		setEnv("BUN_GRAPH_DB_SLOW_OP_THRESHOLD_MS", undefined);
		const databasePath = join(tempRoot, "data", "runtime-gauges.sqlite");
		mkdirSync(join(databasePath, ".."), { recursive: true });
		const spaceRoot = join(tempRoot, "workspace");
		mkdirSync(spaceRoot, { recursive: true });
		write(spaceRoot, "src/initial.ts", "export const initial = true;\n");

		const handle = await startStandaloneServer([
			"--port",
			"0",
			"--host",
			"127.0.0.1",
			"--database-path",
			databasePath,
		]);
		handles.push(handle);

		const createResponse = await fetch(`${handle.url}/api/hub/spaces`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				identifier: "runtime-gauges-space",
				rootPath: spaceRoot,
				mode: "advisory",
				autoWatch: true,
			}),
		});
		expect(createResponse.status).toBe(201);
		await createResponse.text();
		const container = getContainer();
		const writeReportService = await container.resolve<WriteReportService>(
			CommonTokens.WRITE_REPORT_SERVICE,
		);
		const initialSnapshot = (await (
			await fetch(`${handle.url}/metrics?format=json`)
		).json()) as { hub?: { pendingUntrackedTimers?: number } };
		expect(initialSnapshot.hub?.pendingUntrackedTimers).toBe(0);

		let attempt = 0;
		const observedSnapshot = await waitFor(async () => {
			attempt += 1;
			write(
				spaceRoot,
				`src/unmatched-${attempt}.ts`,
				`export const probe = ${attempt};\n`,
			);
			const response = await fetch(`${handle.url}/metrics?format=json`);
			const snapshot = (await response.json()) as {
				hub?: { pendingUntrackedTimers?: number };
				runtime?: {
					processResidentMemoryBytes?: number;
					eventLoopLagMs?: number;
					sqliteWalSizeBytes?: number;
				};
			};
			const pendingObserved = snapshot.hub?.pendingUntrackedTimers ?? 0;
			return pendingObserved >= 1 ? snapshot : null;
		}, 8_000, 250);

		expect(
			observedSnapshot.hub?.pendingUntrackedTimers,
		).toBeGreaterThanOrEqual(1);
		expect(observedSnapshot.runtime).toBeDefined();
		expect(
			observedSnapshot.runtime?.processResidentMemoryBytes,
		).toBeGreaterThan(0);
		expect(observedSnapshot.runtime?.eventLoopLagMs).toBeGreaterThanOrEqual(0);
		expect(
			Number.isFinite(observedSnapshot.runtime?.eventLoopLagMs),
		).toBe(true);
		expect(
			observedSnapshot.runtime?.sqliteWalSizeBytes,
		).toBeGreaterThanOrEqual(0);
		expect(existsSync(`${databasePath}-wal`)).toBe(true);
		expect(writeReportService.getPendingUntrackedCount()).toBeGreaterThanOrEqual(
			1,
		);

		const prometheus = await (await fetch(`${handle.url}/metrics`)).text();
		expect(
			metricValue(prometheus, "bun_graph_db_process_resident_memory_bytes"),
		).toBeGreaterThan(0);
		expect(
			metricValue(prometheus, "bun_graph_db_nodejs_eventloop_lag_ms"),
		).toBeGreaterThanOrEqual(0);
		expect(
			metricValue(prometheus, "bun_graph_db_sqlite_wal_size_bytes"),
		).toBeGreaterThanOrEqual(0);
		expect(
			metricValue(prometheus, "bun_graph_db_hub_pending_untracked_timers"),
		).toBeGreaterThanOrEqual(1);

		await expect(handle.stop()).resolves.toBeUndefined();
		expect(writeReportService.getPendingUntrackedCount()).toBe(0);
	});
});

describe("CORS preflight contract for occupancy and MCP headers", () => {
	it("allows lease, SSE, and MCP method headers on OPTIONS preflight responses", async () => {
		const tempRoot = makeTempDir();
		configureStandaloneEnv(tempRoot);
		setEnv("CORS_ORIGIN", "http://allowed-origin.test");
		setEnv("BUN_GRAPH_DB_ALLOWED_ORIGINS", "http://allowed-origin.test");
		const handle = await startStandaloneServer([
			"--port",
			"0",
			"--host",
			"127.0.0.1",
			"--database-path",
			":memory:",
		]);
		handles.push(handle);

		const response = await fetch(`${handle.url}/health`, {
			method: "OPTIONS",
			headers: {
				Origin: "http://allowed-origin.test",
				"Access-Control-Request-Method": "POST",
				"Access-Control-Request-Headers":
					"X-Lease-Token, Last-Event-ID, Mcp-Method",
			},
		});
		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe(
			"http://allowed-origin.test",
		);
		const allowedHeaders = (
			response.headers.get("access-control-allow-headers") ?? ""
		)
			.split(",")
			.map((header) => header.trim());
		expect(allowedHeaders).toEqual(
			expect.arrayContaining([
				"X-Lease-Token",
				"Last-Event-ID",
				"Mcp-Method",
				"X-Agent-Id",
				"X-Occupancy-Mode",
			]),
		);
		const exposedHeaders = (
			response.headers.get("access-control-expose-headers") ?? ""
		)
			.split(",")
			.map((header) => header.trim());
		expect(exposedHeaders).toContain("X-Occupancy-Report");
	});
});

describe("raw write header validation codes", () => {
	it("returns VALIDATION_ERROR for malformed X-Lease-Token and INVALID_OCCUPANCY_MODE for bad modes", async () => {
		const tempRoot = makeTempDir();
		configureStandaloneEnv(tempRoot);
		const handle = await startStandaloneServer([
			"--port",
			"0",
			"--host",
			"127.0.0.1",
			"--database-path",
			":memory:",
		]);
		handles.push(handle);

		const malformed = await fetch(`${handle.url}/graphql`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Lease-Token": "not-a-valid-token",
			},
			body: JSON.stringify({ query: "query { healthCheck { status } }" }),
		});
		expect(malformed.status).toBe(400);
		expect(await malformed.json()).toMatchObject({
			success: false,
			code: "VALIDATION_ERROR",
		});

		const badMode = await fetch(`${handle.url}/graphql`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Occupancy-Mode": "block",
			},
			body: JSON.stringify({ query: "query { healthCheck { status } }" }),
		});
		expect(badMode.status).toBe(400);
		expect(await badMode.json()).toMatchObject({
			success: false,
			code: "INVALID_OCCUPANCY_MODE",
		});
	});
});
