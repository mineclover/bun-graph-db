import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
	HubSpaceRecord,
	PathIndexService,
} from "@/application/hub/PathIndexService.js";
import type {
	HubCheckDecision,
	PathOccupancyService,
} from "@/application/hub/PathOccupancyService.js";
import { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import { WriteReportService } from "@/application/hub/index.js";
import {
	AccessControl,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
import {
	CRDT_SNAPSHOT_SCHEMA_VERSION,
	type AgentWorkspaceCrdtService,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import type { RowConcurrencyService } from "@/application/services/RowConcurrencyService.js";
import type {
	WorkspaceEvent,
	WorkspaceEventBus,
	WorkspaceUntrackedEvent,
} from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { createGraphDbRuntimeSurface } from "@/infrastructure/container/RuntimeSurfaceFactory.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import { McpHttpServer } from "@/mcp/http-server/McpHttpServer.js";
import {
	type FetchHttpServer,
	startFetchHttpServer,
} from "@/presentation/http/NodeHttpServer.js";
import { MetricsRegistry } from "@/presentation/http/observability/MetricsRegistry.js";
import {
	type HubRouteDependencies,
	handleHubRoute,
} from "@/presentation/http/routes/HubRoutes.js";

const tempDirectories: string[] = [];
const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];
const writeReportServices: WriteReportService[] = [];
const servers: FetchHttpServer[] = [];

const HOOK_PATH = join(process.cwd(), "bin/agent-hub-hook");
const PRE_COMMIT_PATH = join(process.cwd(), "scripts/hub-pre-commit");

interface ProcessResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

interface HookOutput {
	hookSpecificOutput?: {
		hookEventName?: string;
		permissionDecision?: string;
		permissionDecisionReason?: string;
		additionalContext?: string;
	};
}

interface HubMetricsJson {
	checkDecisions: { allow: number; warn: number; deny: number };
	hookLatencyMs: { count: number; sum: number; buckets: Record<string, number> };
	untrackedTotal: number;
}

interface TestEnv {
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
	concurrency: RowConcurrencyService;
	workspace: AgentWorkspaceCrdtService;
	occupancy: PathOccupancyService;
	writeReports: WriteReportService;
	metrics: MetricsRegistry;
}

function makeTempDir(prefix = "agent-hub-m3-"): string {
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

async function waitFor<T>(
	read: () => T | null | undefined | false,
	timeoutMs = 3_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value) return value;
		if (Date.now() > deadline) {
			throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
		}
		await sleep(10);
	}
}

function cleanEnv(
	extra: Record<string, string | undefined> = {},
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	for (const key of Object.keys(env)) {
		if (key.startsWith("AGENT_HUB_")) delete env[key];
	}
	for (const [key, value] of Object.entries(extra)) {
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
	return env;
}

function runProcess(
	command: string,
	args: readonly string[],
	options: {
		input?: string;
		cwd?: string;
		env?: NodeJS.ProcessEnv;
	} = {},
): Promise<ProcessResult> {
	return new Promise((resolveResult, rejectResult) => {
		const child = spawn(command, [...args], {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8");
		child.stderr.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.stdin.on("error", () => {});
		child.once("error", rejectResult);
		child.once("close", (code) => {
			resolveResult({ status: code, stdout, stderr });
		});
		if (options.input !== undefined) child.stdin.end(options.input);
		else child.stdin.end();
	});
}

async function runHook(
	payload: Record<string, unknown>,
	env: Record<string, string | undefined> = {},
	args: readonly string[] = [],
): Promise<ProcessResult> {
	return await runProcess(process.execPath, [HOOK_PATH, ...args], {
		input: JSON.stringify(payload),
		env: cleanEnv({ AGENT_HUB_TIMEOUT_MS: "1500", ...env }),
	});
}

function parseHookOutput(stdout: string): HookOutput | null {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) return null;
	return JSON.parse(trimmed) as HookOutput;
}

async function makeEnv(
	options: {
		untrackedDelayMs?: number;
		mirrorDebounceMs?: number;
		maxRecentReports?: number;
	} = {},
): Promise<TestEnv> {
	const container = await createTestContainer();
	containers.push(container);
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
	const workspace = await container.resolve<AgentWorkspaceCrdtService>(
		CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
	);
	const occupancy = await container.resolve<PathOccupancyService>(
		CommonTokens.PATH_OCCUPANCY_SERVICE,
	);
	const metrics = new MetricsRegistry();
	const writeReports = new WriteReportService(pathIndex, occupancy, bus, {
		untrackedDelayMs: options.untrackedDelayMs ?? 5_000,
		maxRecentReports: options.maxRecentReports,
		metrics: { onUntracked: () => metrics.recordHubUntracked() },
	});
	writeReportServices.push(writeReports);
	const mirror = new SpaceMirror(pathIndex, {
		debounceMs: options.mirrorDebounceMs ?? 25,
		writeReports,
	});
	mirrors.push(mirror);
	return {
		container,
		db,
		pathIndex,
		mirror,
		bus,
		concurrency,
		workspace,
		occupancy,
		writeReports,
		metrics,
	};
}

function registerSpace(
	env: TestEnv,
	files: Record<string, string>,
	options: {
		identifier?: string;
		mode?: "advisory" | "enforce";
		autoWatch?: boolean;
	} = {},
): { root: string; space: HubSpaceRecord } {
	const root = makeTempDir();
	for (const [rel, content] of Object.entries(files)) {
		write(root, rel, content);
	}
	const { space } = env.mirror.registerAndScanSpace({
		identifier: options.identifier ?? "hub-space",
		rootPath: root,
		mode: options.mode,
		autoWatch: options.autoWatch ?? false,
	});
	return { root, space };
}

function collectEvents(bus: WorkspaceEventBus): {
	events: WorkspaceEvent[];
	unsubscribe: () => void;
} {
	const events: WorkspaceEvent[] = [];
	const unsubscribe = bus.subscribe((event) => events.push(event));
	return { events, unsubscribe };
}

interface ServerHarness {
	url: string;
	requests: string[];
}

async function startHubServer(
	deps: HubRouteDependencies,
	metrics?: MetricsRegistry,
	extra?: { mcpServer?: McpHttpServer },
): Promise<ServerHarness> {
	const requests: string[] = [];
	const server = await startFetchHttpServer({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (request: Request) => {
			const url = new URL(request.url);
			requests.push(`${request.method} ${url.pathname}${url.search}`);
			if (url.pathname === "/mcp" && extra?.mcpServer) {
				return await extra.mcpServer.handleRequest(request);
			}
			if (url.pathname === "/metrics" && metrics) {
				if (url.searchParams.get("format") === "json") {
					return new Response(JSON.stringify(metrics.toJsonSnapshot()), {
						headers: { "Content-Type": "application/json" },
					});
				}
				return new Response(metrics.renderPrometheus(), {
					headers: { "Content-Type": "text/plain; version=0.0.4" },
				});
			}
			const response = await handleHubRoute(request, url, deps);
			if (response) return response;
			return new Response(JSON.stringify({ success: false, error: "Not found" }), {
				status: 404,
				headers: { "Content-Type": "application/json" },
			});
		},
	});
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}`, requests };
}

function depsFor(env: TestEnv): HubRouteDependencies {
	return {
		pathIndex: env.pathIndex,
		mirror: env.mirror,
		events: env.bus,
		occupancy: env.occupancy,
		writeReports: env.writeReports,
		metrics: env.metrics,
	};
}

async function postJson(
	url: string,
	body: unknown,
	headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
	const response = await fetch(url, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body: JSON.stringify(body),
	});
	return {
		status: response.status,
		body: (await response.json()) as Record<string, unknown>,
	};
}

async function initGitRepo(): Promise<string> {
	const root = makeTempDir("agent-hub-git-");
	const init = await runProcess("git", ["init", "-q"], {
		cwd: root,
		env: cleanEnv({}),
	});
	expect(init.status).toBe(0);
	await runProcess("git", ["config", "user.email", "hub@example.test"], {
		cwd: root,
		env: cleanEnv({}),
	});
	await runProcess("git", ["config", "user.name", "Hub Test"], {
		cwd: root,
		env: cleanEnv({}),
	});
	return root;
}

interface McpEnvelope {
	result?: {
		isError?: boolean;
		content?: Array<{ type?: string; text?: string }>;
		structuredContent?: Record<string, unknown>;
	};
	error?: { code?: number; message?: string };
}

async function mcpRequest(
	server: McpHttpServer,
	method: string,
	params: Record<string, unknown> | undefined,
	audience?: { id?: string; role: "reader" | "writer" | "admin"; tableIds?: readonly string[] },
	id = 1,
): Promise<{ status: number; body: McpEnvelope }> {
	const response = await server.handleRequest(
		new Request("http://localhost/mcp", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id,
				method,
				...(params ? { params } : {}),
			}),
		}),
		audience,
	);
	return { status: response.status, body: (await response.json()) as McpEnvelope };
}

async function mcpTool(
	server: McpHttpServer,
	name: string,
	args: Record<string, unknown>,
	audience?: { id?: string; role: "reader" | "writer" | "admin"; tableIds?: readonly string[] },
	id = 1,
): Promise<Record<string, unknown>> {
	const { status, body } = await mcpRequest(
		server,
		"tools/call",
		{ name, arguments: args },
		audience,
		id,
	);
	expect(status).toBe(200);
	expect(body.error).toBeUndefined();
	expect(body.result?.isError).toBe(false);
	const structured = body.result?.structuredContent;
	expect(structured).toBeDefined();
	const text = body.result?.content?.[0]?.text;
	expect(typeof text).toBe("string");
	expect(JSON.parse(text ?? "")).toEqual(structured);
	return structured ?? {};
}

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await server.stop();
	}
	for (const service of writeReportServices.splice(0)) {
		service.close();
		service.dispose();
	}
	for (const mirror of mirrors.splice(0)) {
		mirror.dispose();
	}
	for (const container of containers.splice(0)) {
		await container.dispose();
	}
	for (const dir of tempDirectories.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("M3 Claude Code hook enforcement (§7.3)", () => {
	it("denies the second session in enforce spaces naming the holder and allows the owner", async () => {
		const env = await makeEnv();
		const { root, space } = registerSpace(
			env,
			{ "src/shared.ts": "v1" },
			{ identifier: "enforce-space", mode: "enforce" },
		);
		env.occupancy.claim({
			space,
			paths: ["src/shared.ts"],
			agentId: "session-a",
			notice: "editing shared file",
		});
		const { url } = await startHubServer(depsFor(env), env.metrics);
		const filePath = join(root, "src/shared.ts");

		const second = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "session-b",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			},
			{ AGENT_HUB_URL: url },
		);
		expect(second.status).toBe(0);
		const denied = parseHookOutput(second.stdout);
		expect(denied?.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
		expect(denied?.hookSpecificOutput?.permissionDecision).toBe("deny");
		const reason = denied?.hookSpecificOutput?.permissionDecisionReason ?? "";
		expect(reason).toContain("session-a");
		expect(reason).toContain("src/shared.ts");
		expect(reason).toContain("editing shared file");

		const owner = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "session-a",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			},
			{ AGENT_HUB_URL: url },
		);
		expect(owner.status).toBe(0);
		expect(owner.stdout.trim()).toBe("");
	});

	it("warns and allows in advisory spaces naming the holder", async () => {
		const env = await makeEnv();
		const { root, space } = registerSpace(
			env,
			{ "src/advisory.ts": "v1" },
			{ identifier: "advisory-space", mode: "advisory" },
		);
		env.occupancy.claim({
			space,
			paths: ["src/advisory.ts"],
			agentId: "session-a",
			notice: "advisory notice",
		});
		const { url } = await startHubServer(depsFor(env), env.metrics);

		const result = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "session-b",
				tool_name: "Write",
				tool_input: { file_path: join(root, "src/advisory.ts") },
			},
			{ AGENT_HUB_URL: url },
		);
		expect(result.status).toBe(0);
		const output = parseHookOutput(result.stdout);
		expect(output?.hookSpecificOutput?.permissionDecision).toBe("allow");
		const context = output?.hookSpecificOutput?.additionalContext ?? "";
		expect(context).toContain("session-a");
		expect(context).toContain("src/advisory.ts");
		expect(context).toContain("advisory notice");
	});

	it("fails open when the hub is offline and denies only when explicitly fail-closed", async () => {
		const temporary = await startFetchHttpServer({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => new Response("unused"),
		});
		const offlinePort = temporary.port;
		await temporary.stop();
		const offlineUrl = `http://127.0.0.1:${offlinePort}`;

		const open = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "session-b",
				tool_name: "Edit",
				tool_input: { file_path: join(makeTempDir(), "offline.ts") },
			},
			{ AGENT_HUB_URL: offlineUrl, AGENT_HUB_TIMEOUT_MS: "250" },
		);
		expect(open.status).toBe(0);
		expect(parseHookOutput(open.stdout)?.hookSpecificOutput?.permissionDecision).not.toBe(
			"deny",
		);
		expect(open.stderr).toMatch(/Agent Hub|unavailable|fail-open/i);

		const closed = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "session-b",
				tool_name: "Edit",
				tool_input: { file_path: join(makeTempDir(), "offline.ts") },
			},
			{
				AGENT_HUB_URL: offlineUrl,
				AGENT_HUB_TIMEOUT_MS: "250",
				AGENT_HUB_FAIL_CLOSED: "true",
			},
		);
		expect(closed.status).toBe(0);
		const denied = parseHookOutput(closed.stdout);
		expect(denied?.hookSpecificOutput?.permissionDecision).toBe("deny");
		expect(denied?.hookSpecificOutput?.permissionDecisionReason ?? "").toMatch(
			/Agent Hub|fail-closed|unavailable/i,
		);

		const disabled = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "session-b",
				tool_name: "Edit",
				tool_input: { file_path: join(makeTempDir(), "offline.ts") },
			},
			{},
		);
		expect(disabled.status).toBe(0);
		expect(disabled.stdout.trim()).toBe("");
	});

	it("reports PostToolUse writes with hash, writer metadata, write event, and latency metric", async () => {
		const env = await makeEnv();
		const { root, space } = registerSpace(env, { "src/edit.ts": "before" });
		const { url } = await startHubServer(depsFor(env), env.metrics);
		const { events, unsubscribe } = collectEvents(env.bus);
		const filePath = join(root, "src/edit.ts");
		writeFileSync(filePath, "after-edit", "utf8");
		const expectedHash = sha256("after-edit");

		const result = await runHook(
			{
				hook_event_name: "PostToolUse",
				session_id: "session-a",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			},
			{ AGENT_HUB_URL: url },
		);
		expect(result.status).toBe(0);

		const node = env.pathIndex.getNodeByPath(space.tableId, "src/edit.ts");
		expect(node?.lastWriter).toBe("session-a");
		expect(Number.isNaN(Date.parse(node?.lastWriteAt ?? ""))).toBe(false);
		expect(node?.contentHash).toBe(expectedHash);
		const writeEvent = events.find(
			(event) =>
				event.type === "write" &&
				event.path === "src/edit.ts" &&
				event.source === "hook",
		);
		expect(writeEvent).toBeDefined();
		if (writeEvent?.type === "write") {
			expect(writeEvent.actorId).toBe("session-a");
			expect(writeEvent.tableIdentifier).toBe(space.identifier);
			expect(writeEvent.outcome).toBe("ok");
		}
		const snapshot = env.metrics.toJsonSnapshot() as unknown as {
			hub: HubMetricsJson;
		};
		expect(snapshot.hub.hookLatencyMs.count).toBeGreaterThanOrEqual(1);

		const escaped = await postJson(`${url}/api/hub/report-write`, {
			space: space.identifier,
			path: "../escape.ts",
			agentId: "session-a",
		});
		expect(escaped.status).toBe(400);
		expect(escaped.body.code).toBe("PATH_OUTSIDE_SPACE");
		unsubscribe();
	});

	it("aborts all session claims on SessionEnd and Stop", async () => {
		const env = await makeEnv();
		const { space } = registerSpace(
			env,
			{ "src/a.ts": "a", "src/b.ts": "b" },
			{ mode: "enforce" },
		);
		env.occupancy.claim({
			space,
			paths: ["src/a.ts", "src/b.ts"],
			agentId: "session-a",
		});
		const { url } = await startHubServer(depsFor(env), env.metrics);
		expect(
			env.occupancy.check({
				space,
				path: "src/a.ts",
				agentId: "session-b",
				op: "write",
			}).decision,
		).toBe("deny");

		const ended = await runHook(
			{ hook_event_name: "SessionEnd", session_id: "session-a" },
			{ AGENT_HUB_URL: url },
		);
		expect(ended.status).toBe(0);
		expect(
			env.occupancy.check({
				space,
				path: "src/a.ts",
				agentId: "session-b",
				op: "write",
			}).decision,
		).toBe("allow");

		env.occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "session-c",
		});
		const stopped = await runHook(
			{ hook_event_name: "Stop", session_id: "session-c" },
			{ AGENT_HUB_URL: url },
		);
		expect(stopped.status).toBe(0);
		expect(
			env.occupancy.check({
				space,
				path: "src/a.ts",
				agentId: "session-b",
				op: "write",
			}).decision,
		).toBe("allow");
	});

	it("keeps SessionStart context injection off by default and injects handoffs when enabled", async () => {
		const env = await makeEnv();
		const { root, space } = registerSpace(
			env,
			{ "src/a.ts": "a" },
			{ identifier: "context-space", mode: "advisory" },
		);
		const claimed = env.occupancy.claim({
			space,
			paths: ["src/a.ts"],
			agentId: "session-old",
		});
		env.occupancy.complete({
			agentId: "session-old",
			claimIds: [claimed.claims[0]?.claimId ?? ""],
			handoffSummary: "handoff-note-42",
		});
		const { url, requests } = await startHubServer(depsFor(env), env.metrics);

		const off = await runHook(
			{
				hook_event_name: "SessionStart",
				session_id: "session-new",
				cwd: root,
			},
			{ AGENT_HUB_URL: url },
		);
		expect(off.status).toBe(0);
		expect(off.stdout.trim()).toBe("");
		expect(requests).toHaveLength(0);

		const on = await runHook(
			{
				hook_event_name: "SessionStart",
				session_id: "session-new",
				cwd: root,
			},
			{ AGENT_HUB_URL: url, AGENT_HUB_INJECT_CONTEXT: "true" },
		);
		expect(on.status).toBe(0);
		const output = parseHookOutput(on.stdout);
		expect(output?.hookSpecificOutput?.hookEventName).toBe("SessionStart");
		expect(output?.hookSpecificOutput?.additionalContext ?? "").toContain(
			"handoff-note-42",
		);
		expect(requests.length).toBeGreaterThan(0);
	});
});

describe("M3 report-write and untracked detection (§7.1, §7.5)", () => {
	it("emits untracked with live holders after the delay and suppresses matching reports", async () => {
		const env = await makeEnv({
			untrackedDelayMs: 150,
			mirrorDebounceMs: 20,
		});
		const { root, space } = registerSpace(
			env,
			{
				"src/watched.ts": "v1",
				"src/reported.ts": "r1",
				"src/late.ts": "l1",
			},
			{ identifier: "watch-space", autoWatch: true },
		);
		const claim = env.occupancy.claim({
			space,
			paths: ["src/watched.ts"],
			agentId: "session-a",
			notice: "holding watched",
		});
		const { events, unsubscribe } = collectEvents(env.bus);
		await sleep(40);

		// Unreported shell write: watcher updates the index, untracked follows after the window.
		writeFileSync(join(root, "src/watched.ts"), "changed by shell", "utf8");
		const changedHash = sha256("changed by shell");
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(space.tableId, "src/watched.ts")
					?.contentHash === changedHash,
			2_500,
		);
		expect(events.some((event) => event.type === "untracked")).toBe(false);
		const untracked = await waitFor(
			() =>
				events.find(
					(event): event is WorkspaceUntrackedEvent & WorkspaceEvent =>
						event.type === "untracked",
				),
			2_500,
		);
		expect(untracked.tableId).toBe(space.tableId);
		expect(untracked.tableIdentifier).toBe(space.identifier);
		expect(untracked.path).toBe("src/watched.ts");
		expect(untracked.holders).toContainEqual({
			holderId: "session-a",
			kind: "workspace-claim",
			claimId: claim.claims[0]?.claimId ?? null,
			planId: claim.claims[0]?.planId ?? null,
		});
		const untrackedMetrics = env.metrics.toJsonSnapshot() as unknown as {
			hub: HubMetricsJson;
		};
		expect(untrackedMetrics.hub.untrackedTotal).toBe(1);

		// Report before the watcher fires suppresses untracked.
		writeFileSync(join(root, "src/reported.ts"), "r2", "utf8");
		env.writeReports.reportWrite({
			space,
			path: "src/reported.ts",
			agentId: "session-a",
			contentHash: sha256("r2"),
			source: "hook",
		});
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(space.tableId, "src/reported.ts")
					?.contentHash === sha256("r2"),
			2_500,
		);
		await sleep(250);
		expect(
			events.some(
				(event) =>
					event.type === "untracked" && event.path === "src/reported.ts",
			),
		).toBe(false);
		expect(
			env.pathIndex.getNodeByPath(space.tableId, "src/reported.ts")
				?.lastWriter,
		).toBe("session-a");

		// Report after watcher detection within the window cancels the timer.
		writeFileSync(join(root, "src/late.ts"), "l2", "utf8");
		await waitFor(
			() =>
				env.pathIndex.getNodeByPath(space.tableId, "src/late.ts")
					?.contentHash === sha256("l2"),
			2_500,
		);
		env.writeReports.reportWrite({
			space,
			path: "src/late.ts",
			agentId: "session-a",
			contentHash: sha256("l2"),
			source: "hook",
		});
		await sleep(250);
		expect(
			events.some(
				(event) => event.type === "untracked" && event.path === "src/late.ts",
			),
		).toBe(false);
		expect(
			env.pathIndex.getNodeByPath(space.tableId, "src/late.ts")?.lastWriter,
		).toBe("session-a");
		unsubscribe();
	});

	it("treats a report without contentHash as matching within the window", async () => {
		const env = await makeEnv({ untrackedDelayMs: 80 });
		const { space } = registerSpace(env, { "src/no-hash.ts": "v1" });
		const { events, unsubscribe } = collectEvents(env.bus);
		env.writeReports.reportWrite({
			space,
			path: "src/no-hash.ts",
			agentId: "session-a",
		});
		env.writeReports.onWatcherWrite(space, "src/no-hash.ts", "different-hash");
		await sleep(160);
		expect(events.some((event) => event.type === "untracked")).toBe(false);
		const snapshot = env.metrics.toJsonSnapshot() as unknown as {
			hub: HubMetricsJson;
		};
		expect(snapshot.hub.untrackedTotal).toBe(0);
		unsubscribe();
	});

	it("prunes expired recentReports and keeps distinct report paths bounded", async () => {
		const env = await makeEnv({
			untrackedDelayMs: 30,
			maxRecentReports: 3,
		});
		const files: Record<string, string> = {
			"src/a.ts": "a",
			"src/b.ts": "b",
			"src/c.ts": "c",
			"src/d.ts": "d",
			"src/e.ts": "e",
			"src/f.ts": "f",
		};
		const { space } = registerSpace(env, files);
		const recentReports = (
			env.writeReports as unknown as {
				recentReports: Map<
					string,
					Array<{ contentHash: string; recordedAtMs: number }>
				>;
			}
		).recentReports;

		env.writeReports.reportWrite({
			space,
			path: "src/a.ts",
			agentId: "session-a",
			contentHash: sha256("a"),
		});
		expect(
			env.writeReports.onWatcherWrite(space, "src/a.ts", sha256("a")),
		).toBe(true);
		expect(recentReports.size).toBe(0);

		for (const name of ["b", "c", "d", "e"]) {
			env.writeReports.reportWrite({
				space,
				path: `src/${name}.ts`,
				agentId: "session-a",
				contentHash: sha256(name),
			});
		}
		expect(recentReports.size).toBe(3);
		expect(
			[...recentReports.keys()].some((key) => key.endsWith("\0src/b.ts")),
		).toBe(false);

		await sleep(60);
		env.writeReports.reportWrite({
			space,
			path: "src/f.ts",
			agentId: "session-a",
			contentHash: sha256("f"),
		});
		expect(recentReports.size).toBe(1);
		expect([...recentReports.keys()]).toEqual([
			`${space.tableId}\0src/f.ts`,
		]);
	});
});

describe("M3 Git pre-commit hook (§7.4)", () => {
	it("blocks a commit in enforce spaces naming the holder and allows advisory spaces", async () => {
		const enforceEnv = await makeEnv();
		const enforceRoot = await initGitRepo();
		write(enforceRoot, "src/committed.ts", "staged");
		const add = await runProcess("git", ["add", "src/committed.ts"], {
			cwd: enforceRoot,
			env: cleanEnv({}),
		});
		expect(add.status).toBe(0);
		const enforceSpace = enforceEnv.mirror.registerAndScanSpace({
			identifier: "git-enforce-repo",
			rootPath: enforceRoot,
			mode: "enforce",
			autoWatch: false,
		}).space;
		enforceEnv.occupancy.claim({
			space: enforceSpace,
			paths: ["src/committed.ts"],
			agentId: "holder-agent",
			notice: "holding staged file",
		});
		const enforceServer = await startHubServer(
			depsFor(enforceEnv),
			enforceEnv.metrics,
		);
		const denied = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: enforceRoot,
			env: cleanEnv({
				AGENT_HUB_URL: enforceServer.url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(denied.status).toBe(1);
		expect(denied.stderr).toContain("src/committed.ts");
		expect(denied.stderr).toContain("holder-agent");
		expect(denied.stderr).toContain("holding staged file");

		const advisoryEnv = await makeEnv();
		const advisoryRoot = await initGitRepo();
		write(advisoryRoot, "src/committed.ts", "staged");
		const addAdvisory = await runProcess("git", ["add", "src/committed.ts"], {
			cwd: advisoryRoot,
			env: cleanEnv({}),
		});
		expect(addAdvisory.status).toBe(0);
		const advisorySpace = advisoryEnv.mirror.registerAndScanSpace({
			identifier: "git-advisory-repo",
			rootPath: advisoryRoot,
			mode: "advisory",
			autoWatch: false,
		}).space;
		advisoryEnv.occupancy.claim({
			space: advisorySpace,
			paths: ["src/committed.ts"],
			agentId: "holder-agent",
			notice: "holding staged file",
		});
		const advisoryServer = await startHubServer(
			depsFor(advisoryEnv),
			advisoryEnv.metrics,
		);
		const warned = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: advisoryRoot,
			env: cleanEnv({
				AGENT_HUB_URL: advisoryServer.url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(warned.status).toBe(0);
		expect(warned.stderr).toContain("src/committed.ts");
		expect(warned.stderr).toContain("holder-agent");
		expect(warned.stderr).toContain("holding staged file");
	});

	it("fails open when the hub is unreachable and exits zero when the URL is unset", async () => {
		const root = await initGitRepo();
		write(root, "src/committed.ts", "staged");
		const add = await runProcess("git", ["add", "src/committed.ts"], {
			cwd: root,
			env: cleanEnv({}),
		});
		expect(add.status).toBe(0);
		const temporary = await startFetchHttpServer({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () => new Response("unused"),
		});
		const offlinePort = temporary.port;
		await temporary.stop();
		const offline = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: root,
			env: cleanEnv({
				AGENT_HUB_URL: `http://127.0.0.1:${offlinePort}`,
				AGENT_HUB_TIMEOUT_MS: "250",
			}),
		});
		expect(offline.status).toBe(0);
		expect(offline.stderr).toMatch(/Agent Hub|unavailable|fail-open/i);

		const disabled = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: root,
			env: cleanEnv({}),
		});
		expect(disabled.status).toBe(0);
		expect(disabled.stderr).toBe("");
	});

	it("parses git rename entries and blocks enforce conflicts on the new or old path and trailing staged files (F-06)", async () => {
		const env = await makeEnv();
		const root = await initGitRepo();
		write(root, "src/old.ts", "export const greeting = 'hello world from rename test';\n");
		write(root, "src/trailing.ts", "trailing");
		expect(
			(await runProcess("git", ["add", "src/old.ts", "src/trailing.ts"], {
				cwd: root,
				env: cleanEnv({}),
			})).status,
		).toBe(0);
		expect(
			(await runProcess("git", ["commit", "-m", "initial"], {
				cwd: root,
				env: cleanEnv({}),
			})).status,
		).toBe(0);

		expect(
			(await runProcess("git", ["mv", "src/old.ts", "src/renamed.ts"], {
				cwd: root,
				env: cleanEnv({}),
			})).status,
		).toBe(0);
		write(root, "src/trailing.ts", "trailing-updated");
		expect(
			(await runProcess("git", ["add", "src/trailing.ts"], {
				cwd: root,
				env: cleanEnv({}),
			})).status,
		).toBe(0);

		const space = env.mirror.registerAndScanSpace({
			identifier: "git-rename-repo",
			rootPath: root,
			mode: "enforce",
			autoWatch: false,
		}).space;
		env.occupancy.claim({
			space,
			paths: ["src/renamed.ts", "src/trailing.ts"],
			agentId: "holder-rename",
			notice: "holding renamed target and trailing file",
		});

		const server = await startHubServer(depsFor(env), env.metrics);
		const denied = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: root,
			env: cleanEnv({
				AGENT_HUB_URL: server.url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(denied.status).toBe(1);
		expect(denied.stderr).toContain("src/renamed.ts");
		expect(denied.stderr).toContain("src/trailing.ts");
		expect(denied.stderr).toContain("holder-rename");
	});

	it("checks the old path on rename and blocks when it is held (N-11)", async () => {
		const env = await makeEnv();
		const root = await initGitRepo();
		write(root, "src/old.ts", "export const oldValue = 1;\n");
		expect(
			(
				await runProcess("git", ["add", "src/old.ts"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		expect(
			(
				await runProcess("git", ["commit", "-m", "initial"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		expect(
			(
				await runProcess("git", ["mv", "src/old.ts", "src/new.ts"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);

		const space = env.mirror.registerAndScanSpace({
			identifier: "git-old-path-repo",
			rootPath: root,
			mode: "enforce",
			autoWatch: false,
		}).space;
		env.occupancy.claim({
			space,
			paths: ["src/old.ts"],
			agentId: "holder-old",
			notice: "holding old path",
		});
		const server = await startHubServer(depsFor(env), env.metrics);
		const denied = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: root,
			env: cleanEnv({
				AGENT_HUB_URL: server.url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(denied.status).toBe(1);
		expect(denied.stderr).toContain("src/old.ts");
		expect(denied.stderr).toContain("holder-old");
	});

	it("parses copy (C) entries as new paths without blocking unchanged sources (N-11)", async () => {
		const env = await makeEnv();
		const root = await initGitRepo();
		const source = Array.from(
			{ length: 20 },
			(_, index) => `export const line${index} = ${index};`,
		).join("\n");
		write(root, "src/orig.ts", source);
		expect(
			(
				await runProcess("git", ["add", "src/orig.ts"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		expect(
			(
				await runProcess("git", ["commit", "-m", "initial"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		write(root, "src/copied.ts", source);
		expect(
			(
				await runProcess("git", ["add", "src/copied.ts"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		const stagedStatus = await runProcess(
			"git",
			["diff", "--cached", "--name-status", "--find-copies-harder"],
			{ cwd: root, env: cleanEnv({}) },
		);
		expect(stagedStatus.status).toBe(0);
		expect(stagedStatus.stdout).toMatch(/^C\d+\tsrc\/orig\.ts\tsrc\/copied\.ts/m);

		const space = env.mirror.registerAndScanSpace({
			identifier: "git-copy-repo",
			rootPath: root,
			mode: "enforce",
			autoWatch: false,
		}).space;
		const sourceClaim = env.occupancy.claim({
			space,
			paths: ["src/orig.ts"],
			agentId: "holder-source",
		});
		const server = await startHubServer(depsFor(env), env.metrics);
		const allowed = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: root,
			env: cleanEnv({
				AGENT_HUB_URL: server.url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(allowed.status).toBe(0);
		expect(allowed.stderr).toBe("");

		env.occupancy.abort({
			agentId: "holder-source",
			claimIds: [sourceClaim.claims[0]?.claimId ?? ""],
		});
		env.occupancy.claim({
			space,
			paths: ["src/copied.ts"],
			agentId: "holder-copy",
			notice: "holding copied path",
		});
		const denied = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: root,
			env: cleanEnv({
				AGENT_HUB_URL: server.url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(denied.status).toBe(1);
		expect(denied.stderr).toContain("src/copied.ts");
		expect(denied.stderr).toContain("holder-copy");
	});

	it("handles staged paths with spaces and Unicode names (N-11)", async () => {
		const env = await makeEnv();
		const root = await initGitRepo();
		const relPath = "dir with space/한글 파일.txt";
		write(root, relPath, "staged unicode");
		expect(
			(
				await runProcess("git", ["add", "--", relPath], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		const space = env.mirror.registerAndScanSpace({
			identifier: "git-unicode-repo",
			rootPath: root,
			mode: "enforce",
			autoWatch: false,
		}).space;
		env.occupancy.claim({
			space,
			paths: [relPath],
			agentId: "holder-unicode",
			notice: "holding unicode path",
		});
		const server = await startHubServer(depsFor(env), env.metrics);
		const denied = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: root,
			env: cleanEnv({
				AGENT_HUB_URL: server.url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(denied.status).toBe(1);
		expect(denied.stderr).toContain(relPath);
		expect(denied.stderr).toContain("holder-unicode");
	});

	it("blocks staged symlink escapes with HTTP 400 PATH_OUTSIDE_SPACE (N-11)", async () => {
		const env = await makeEnv();
		const root = await initGitRepo();
		const outside = makeTempDir("agent-hub-n11-outside-");
		const outsideFile = write(outside, "secret.txt", "secret");
		symlinkSync(outsideFile, join(root, "escape.md"));
		expect(
			(
				await runProcess("git", ["add", "escape.md"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		env.mirror.registerAndScanSpace({
			identifier: "git-symlink-repo",
			rootPath: root,
			mode: "enforce",
			autoWatch: false,
		});
		const server = await startHubServer(depsFor(env), env.metrics);
		const denied = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: root,
			env: cleanEnv({
				AGENT_HUB_URL: server.url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(denied.status).toBe(1);
		expect(denied.stderr).toContain("DENY");
		expect(denied.stderr).toContain("PATH_OUTSIDE_SPACE");
		expect(denied.stderr).toContain("escape.md");
	});

	it("blocks a tracked file replaced by an escaping symlink through Git typechange T (R-02)", async () => {
		const env = await makeEnv();
		const root = await initGitRepo();
		write(root, "src/tracked.md", "tracked content");
		expect(
			(
				await runProcess("git", ["add", "src/tracked.md"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		expect(
			(
				await runProcess("git", ["commit", "-m", "initial"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		const outside = makeTempDir("agent-hub-r02-outside-");
		const outsideFile = write(outside, "secret.md", "secret");
		rmSync(join(root, "src/tracked.md"));
		symlinkSync(outsideFile, join(root, "src/tracked.md"));
		expect(
			(
				await runProcess("git", ["add", "src/tracked.md"], {
					cwd: root,
					env: cleanEnv({}),
				})
			).status,
		).toBe(0);
		const staged = await runProcess(
			"git",
			["diff", "--cached", "--name-status", "--diff-filter=ACMRDT"],
			{ cwd: root, env: cleanEnv({}) },
		);
		expect(staged.stdout.trim().startsWith("T")).toBe(true);

		env.mirror.registerAndScanSpace({
			identifier: "git-typechange-repo",
			rootPath: root,
			mode: "enforce",
			autoWatch: false,
		});
		const server = await startHubServer(depsFor(env), env.metrics);
		const denied = await runProcess(process.execPath, [PRE_COMMIT_PATH], {
			cwd: root,
			env: cleanEnv({
				AGENT_HUB_URL: server.url,
				AGENT_HUB_ID: "commit-agent",
			}),
		});
		expect(denied.status).toBe(1);
		expect(denied.stderr).toContain("DENY");
		expect(denied.stderr).toContain("PATH_OUTSIDE_SPACE");
		expect(denied.stderr).toContain("src/tracked.md");
	});
});

describe("M3 MCP hub_* tools (§7.2)", () => {
	it("lists all eight hub tools with schema/annotations/access and runs the lifecycle", async () => {
		const env = await makeEnv();
		const { space } = registerSpace(
			env,
			{ "src/a.ts": "a", "src/b.ts": "b" },
			{ identifier: "mcp-space", mode: "enforce" },
		);
		const mcpServer = new McpHttpServer(
			"http://127.0.0.1:1/graphql",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				pathIndex: env.pathIndex,
				occupancy: env.occupancy,
				mirror: env.mirror,
				metrics: env.metrics,
			},
		);
		servers.push({
			port: 0,
			hostname: "127.0.0.1",
			stop: async () => {
				await mcpServer.close();
			},
		});

		const expectedTools = [
			"hub_tree",
			"hub_plan",
			"hub_claim",
			"hub_heartbeat",
			"hub_complete",
			"hub_abort",
			"hub_check",
			"hub_context",
		];
		const listed = await mcpRequest(mcpServer, "tools/list", undefined);
		expect(listed.status).toBe(200);
		const tools = (
			listed.body as unknown as {
				result: {
					tools: Array<{
						name: string;
						inputSchema: {
							type?: string;
							additionalProperties?: boolean;
						};
						outputSchema?: Record<string, unknown>;
						annotations?: Record<string, unknown>;
					}>;
				};
			}
		).result.tools;
		for (const name of expectedTools) {
			const tool = tools.find((candidate) => candidate.name === name);
			expect(tool, name).toBeDefined();
			expect(tool?.inputSchema.type).toBe("object");
			expect(tool?.inputSchema.additionalProperties).toBe(false);
			expect(tool?.outputSchema).toMatchObject({
				$schema: "https://json-schema.org/draft/2020-12/schema",
				type: "object",
			});
			expect(tool?.annotations).toBeDefined();
			expect(typeof tool?.annotations?.readOnlyHint).toBe("boolean");
			expect(typeof tool?.annotations?.destructiveHint).toBe("boolean");
			expect(typeof tool?.annotations?.idempotentHint).toBe("boolean");
			expect(typeof tool?.annotations?.openWorldHint).toBe("boolean");
			const readOnly = name === "hub_tree" || name === "hub_check" || name === "hub_context";
			expect(tool?.annotations?.readOnlyHint).toBe(readOnly);
		}

		if (typeof mcpServer.resolveToolAccess === "function") {
			expect(mcpServer.resolveToolAccess("hub_tree", { space: "mcp-space" })).toEqual(
				{
					action: "read",
					scope: "table",
					tableIdArgument: "space",
					tableId: "mcp-space",
				},
			);
			const checkGlobal = mcpServer.resolveToolAccess("hub_check", {});
			expect(checkGlobal).toMatchObject({ action: "read", scope: "global" });
			expect(checkGlobal?.tableId).toBeUndefined();
			const checkScoped = mcpServer.resolveToolAccess("hub_check", {
				space: "mcp-space",
			});
			expect(checkScoped).toMatchObject({
				action: "read",
				scope: "table",
				tableId: "mcp-space",
			});
			expect(mcpServer.resolveToolAccess("hub_claim", { space: "mcp-space" })).toMatchObject(
				{
					action: "write",
					scope: "table",
					tableIdArgument: "space",
					tableId: "mcp-space",
				},
			);
		}

		const audience = {
			id: "mcp-principal",
			role: "writer" as const,
			tableIds: ["*"],
		};
		const tree = await mcpTool(
			mcpServer,
			"hub_tree",
			{ space: space.identifier },
			audience,
			2,
		);
		expect(Array.isArray(tree.nodes)).toBe(true);
		expect(
			(tree.nodes as Array<{ path: string }>).map((node) => node.path),
		).toContain("src/a.ts");

		const plan = await mcpTool(
			mcpServer,
			"hub_plan",
			{ space: space.identifier, paths: ["src/a.ts"], notice: "planning" },
			audience,
			3,
		);
		const plans = plan.plans as Array<{ agentId: string; notice: string | null }>;
		expect(plans).toHaveLength(1);
		expect(plans[0]?.agentId).toBe("mcp-principal");
		expect(plans[0]?.notice).toBe("planning");

		const claimed = await mcpTool(
			mcpServer,
			"hub_claim",
			{
				space: space.identifier,
				paths: ["src/a.ts", "src/b.ts"],
				notice: "working",
			},
			audience,
			4,
		);
		const claims = claimed.claims as Array<{
			claimId: string;
			agentId: string;
			metadata: { path?: string } | null;
		}>;
		expect(claims).toHaveLength(2);
		expect(claims.every((claim) => claim.agentId === "mcp-principal")).toBe(true);
		const claimA = claims.find((claim) => claim.metadata?.path === "src/a.ts");
		const claimB = claims.find((claim) => claim.metadata?.path === "src/b.ts");
		expect(claimA?.claimId).toBeDefined();
		expect(claimB?.claimId).toBeDefined();

		const treeWithOccupancy = await mcpTool(
			mcpServer,
			"hub_tree",
			{ space: space.identifier },
			audience,
			11,
		);
		expect(treeWithOccupancy).toMatchObject({
			path: "",
			occupancy: {
				path: "",
				claimCount: 2,
				planCount: 1,
			},
		});
		const treeOccupancy = treeWithOccupancy.occupancy as {
			claims: Array<{ agentId: string }>;
			plans: Array<{ agentId: string }>;
			locks: Array<{ ownerId: string }>;
			nodes: Record<string, { directClaimCount: number }>;
		};
		expect(treeOccupancy.claims.every((claim) => claim.agentId === "mcp-principal")).toBe(
			true,
		);
		expect(treeOccupancy.plans[0]?.agentId).toBe("mcp-principal");
		expect(treeOccupancy.locks.length).toBeGreaterThanOrEqual(2);
		expect(treeOccupancy.nodes["src/a.ts"]?.directClaimCount).toBe(1);

		const otherCheck = await mcpTool(
			mcpServer,
			"hub_check",
			{
				space: space.identifier,
				path: "src/a.ts",
				agentId: "other-agent",
				op: "write",
			},
			audience,
			5,
		);
		expect(otherCheck.decision).toBe("deny");
		const otherReport = otherCheck.report as {
			violations: Array<{ holderId: string }>;
		};
		expect(otherReport.violations[0]?.holderId).toBe("mcp-principal");

		const ownCheck = await mcpTool(
			mcpServer,
			"hub_check",
			{ space: space.identifier, path: "src/a.ts", op: "write" },
			audience,
			6,
		);
		expect(ownCheck.decision).toBe("allow");

		const heartbeat = await mcpTool(
			mcpServer,
			"hub_heartbeat",
			{ claimIds: [claimA?.claimId ?? ""] },
			audience,
			7,
		);
		expect(
			(heartbeat.claims as Array<{ claimId: string }>)[0]?.claimId,
		).toBe(claimA?.claimId);

		const completed = await mcpTool(
			mcpServer,
			"hub_complete",
			{
				claimIds: [claimA?.claimId ?? ""],
				handoffSummary: "finished-lifecycle",
			},
			audience,
			8,
		);
		expect(
			(completed.claims as Array<{ status: string }>)[0]?.status,
		).toBe("completed");

		const context = await mcpTool(
			mcpServer,
			"hub_context",
			{ space: space.identifier, path: "src/a.ts" },
			audience,
			9,
		);
		expect(
			(context.recentHandoffs as Array<{ handoffSummary: string | null }>).some(
				(handoff) => handoff.handoffSummary === "finished-lifecycle",
			),
		).toBe(true);

		const aborted = await mcpTool(
			mcpServer,
			"hub_abort",
			{ claimIds: [claimB?.claimId ?? ""], reason: "cleanup" },
			audience,
			10,
		);
		expect((aborted.claims as Array<{ status: string }>)[0]?.status).toBe(
			"aborted",
		);
	});

	it("enforces mirror symlink and root containment checks for MCP hub tools (F-07)", async () => {
		const env = await makeEnv();
		const root = makeTempDir("agent-hub-f07-");
		const outside = makeTempDir("agent-hub-f07-outside-");
		const outsideFile = write(outside, "secret.md", "# Secret\n\noutside body");
		write(root, "inside.md", "# Inside\n\ninside body");
		write(root, "dir/ok.md", "# OK\n\nok body");
		symlinkSync(outsideFile, join(root, "escape.md"));
		symlinkSync(outside, join(root, "escape-dir"));
		const escapedSpace = env.mirror.registerAndScanSpace({
			identifier: "mcp-f07-space",
			rootPath: root,
			mode: "enforce",
			autoWatch: false,
		}).space;

		const symlinkParent = makeTempDir("agent-hub-f07-root-");
		const symlinkRoot = join(symlinkParent, "space");
		mkdirSync(symlinkRoot, { recursive: true });
		write(symlinkRoot, "inside.md", "# Inside\n\ninside body");
		const symlinkSpace = env.mirror.registerAndScanSpace({
			identifier: "mcp-f07-symlink-root",
			rootPath: symlinkRoot,
			mode: "enforce",
			autoWatch: false,
		}).space;
		const originalRoot = join(symlinkParent, "space-orig");
		renameSync(symlinkSpace.rootPath, originalRoot);
		symlinkSync(outside, symlinkSpace.rootPath);

		const mcpServer = new McpHttpServer(
			"http://127.0.0.1:1/graphql",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				pathIndex: env.pathIndex,
				occupancy: env.occupancy,
				mirror: env.mirror,
				metrics: env.metrics,
			},
		);
		servers.push({
			port: 0,
			hostname: "127.0.0.1",
			stop: async () => {
				await mcpServer.close();
			},
		});
		const audience = {
			id: "mcp-principal",
			role: "writer" as const,
			tableIds: ["*"],
		};
		const expectOutsideCode = async (
			name: string,
			args: Record<string, unknown>,
			caseName: string,
		): Promise<void> => {
			const { status, body } = await mcpRequest(
				mcpServer,
				"tools/call",
				{ name, arguments: args },
				audience,
			);
			expect(status, caseName).toBe(200);
			expect(body.result?.isError, caseName).toBe(true);
			const payload = JSON.parse(
				body.result?.content?.[0]?.text ?? "{}",
			) as { code?: string };
			expect(payload.code, caseName).toBe("PATH_OUTSIDE_SPACE");
		};

		await expectOutsideCode(
			"hub_check",
			{
				space: escapedSpace.identifier,
				path: "escape.md",
				agentId: "mcp-agent",
				op: "write",
			},
			"hub_check relative symlink",
		);
		await expectOutsideCode(
			"hub_check",
			{
				space: escapedSpace.identifier,
				absPath: join(root, "escape.md"),
				agentId: "mcp-agent",
				op: "write",
			},
			"hub_check absolute symlink",
		);
		await expectOutsideCode(
			"hub_check",
			{
				absPath: join(root, "escape.md"),
				agentId: "mcp-agent",
				op: "write",
			},
			"hub_check absPath-only symlink",
		);
		await expectOutsideCode(
			"hub_tree",
			{ space: escapedSpace.identifier, path: "escape-dir/secret.md" },
			"hub_tree symlink directory",
		);
		await expectOutsideCode(
			"hub_plan",
			{
				space: escapedSpace.identifier,
				paths: ["escape.md"],
				agentId: "mcp-agent",
			},
			"hub_plan symlink",
		);
		await expectOutsideCode(
			"hub_claim",
			{
				space: escapedSpace.identifier,
				paths: ["escape-dir/secret.md"],
				agentId: "mcp-agent",
			},
			"hub_claim symlink",
		);
		await expectOutsideCode(
			"hub_check",
			{
				space: symlinkSpace.identifier,
				path: "inside.md",
				agentId: "mcp-agent",
				op: "write",
			},
			"hub_check symlinked root",
		);
		await expectOutsideCode(
			"hub_tree",
			{ space: symlinkSpace.identifier },
			"hub_tree symlinked root",
		);
		await expectOutsideCode(
			"hub_context",
			{ space: escapedSpace.identifier, path: "escape.md" },
			"hub_context symlink file",
		);
		await expectOutsideCode(
			"hub_context",
			{ space: escapedSpace.identifier, path: "escape-dir/secret.md" },
			"hub_context symlink directory",
		);
		await expectOutsideCode(
			"hub_context",
			{ space: symlinkSpace.identifier, path: "inside.md" },
			"hub_context symlinked root",
		);
	});

	it("fails closed when the MCP hub mirror port is missing (N-05)", async () => {
		const env = await makeEnv();
		const { space } = registerSpace(
			env,
			{ "src/a.ts": "a" },
			{ identifier: "mcp-no-mirror-space", mode: "advisory" },
		);
		const mcpServer = new McpHttpServer(
			"http://127.0.0.1:1/graphql",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				pathIndex: env.pathIndex,
				occupancy: env.occupancy,
				metrics: env.metrics,
			},
		);
		servers.push({
			port: 0,
			hostname: "127.0.0.1",
			stop: async () => {
				await mcpServer.close();
			},
		});
		const audience = {
			id: "mcp-principal",
			role: "writer" as const,
			tableIds: ["*"],
		};
		const cases: Array<[string, Record<string, unknown>]> = [
			["hub_tree", { space: space.identifier }],
			["hub_plan", { space: space.identifier, paths: ["src/a.ts"] }],
			["hub_claim", { space: space.identifier, paths: ["src/a.ts"] }],
			[
				"hub_check",
				{
					space: space.identifier,
					path: "src/a.ts",
					agentId: "mcp-principal",
					op: "write",
				},
			],
			[
				"hub_context",
				{ space: space.identifier, path: "src/a.ts" },
			],
		];
		for (const [name, args] of cases) {
			const { status, body } = await mcpRequest(
				mcpServer,
				"tools/call",
				{ name, arguments: args },
				audience,
			);
			expect(status, name).toBe(200);
			expect(body.result?.isError, name).toBe(true);
			const payload = JSON.parse(
				body.result?.content?.[0]?.text ?? "{}",
			) as { code?: string };
			expect(payload.code, name).toBe("PATH_VALIDATION_UNAVAILABLE");
		}
	});
});

describe("M3 observability metrics and telemetry (§9)", () => {
	it("exposes check decisions, hook latency, and untracked in Prometheus and JSON", async () => {
		const env = await makeEnv({ untrackedDelayMs: 30 });
		const advisory = registerSpace(
			env,
			{ "a.ts": "a" },
			{ identifier: "metrics-advisory", mode: "advisory" },
		);
		const enforce = registerSpace(
			env,
			{ "b.ts": "b", "free.ts": "free" },
			{ identifier: "metrics-enforce", mode: "enforce" },
		);
		env.occupancy.claim({
			space: advisory.space,
			paths: ["a.ts"],
			agentId: "holder-a",
		});
		env.occupancy.claim({
			space: enforce.space,
			paths: ["b.ts"],
			agentId: "holder-b",
		});
		const { url } = await startHubServer(depsFor(env), env.metrics);

		const allow = await postJson(`${url}/api/hub/check`, {
			space: enforce.space.identifier,
			path: "free.ts",
			agentId: "session-b",
			op: "write",
		});
		expect((allow.body.data as { decision: string }).decision).toBe("allow");
		const warn = await postJson(`${url}/api/hub/check`, {
			space: advisory.space.identifier,
			path: "a.ts",
			agentId: "session-b",
			op: "write",
		});
		expect((warn.body.data as { decision: string }).decision).toBe("warn");
		const deny = await postJson(`${url}/api/hub/check`, {
			space: enforce.space.identifier,
			path: "b.ts",
			agentId: "session-b",
			op: "write",
		});
		expect((deny.body.data as { decision: string }).decision).toBe("deny");

		const reportBody = await postJson(`${url}/api/hub/report-write`, {
			space: enforce.space.identifier,
			path: "free.ts",
			agentId: "session-b",
			contentHash: sha256("free"),
			source: "hub",
			hookLatencyMs: 42,
		});
		expect(reportBody.status).toBe(200);
		const reportHeader = await postJson(
			`${url}/api/hub/report-write`,
			{
				space: enforce.space.identifier,
				path: "b.ts",
				agentId: "session-b",
				contentHash: sha256("b"),
				source: "hub",
			},
			{ "X-Hub-Hook-Latency-Ms": "8" },
		);
		expect(reportHeader.status).toBe(200);

		env.writeReports.onWatcherWrite(
			advisory.space,
			"a.ts",
			"untracked-hash",
		);
		await waitFor(
			() =>
				(
					env.metrics.toJsonSnapshot() as unknown as {
						hub: HubMetricsJson;
					}
				).hub.untrackedTotal === 1,
			1_000,
		);

		const promResponse = await fetch(`${url}/metrics`);
		expect(promResponse.status).toBe(200);
		const prom = await promResponse.text();
		expect(prom).toContain(
			'bun_graph_db_hub_check_decisions_total{decision="allow"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_check_decisions_total{decision="warn"} 1',
		);
		expect(prom).toContain(
			'bun_graph_db_hub_check_decisions_total{decision="deny"} 1',
		);
		expect(prom).toContain("bun_graph_db_hub_hook_latency_ms_count 2");
		expect(prom).toContain("bun_graph_db_hub_hook_latency_ms_sum 50");
		expect(prom).toContain(
			'bun_graph_db_hub_hook_latency_ms_bucket{le="+Inf"} 2',
		);
		expect(prom).toContain("bun_graph_db_hub_untracked_total 1");

		const jsonResponse = await fetch(`${url}/metrics?format=json`);
		const json = (await jsonResponse.json()) as {
			hub: HubMetricsJson;
		};
		expect(json.hub.checkDecisions).toEqual({ allow: 1, warn: 1, deny: 1 });
		expect(json.hub.hookLatencyMs.count).toBe(2);
		expect(json.hub.hookLatencyMs.sum).toBe(50);
		expect(json.hub.hookLatencyMs.buckets["+Inf"]).toBe(2);
		expect(json.hub.untrackedTotal).toBe(1);
	});

	it("emits optional PathOccupancyService check decision telemetry", async () => {
		const env = await makeEnv();
		const { space } = registerSpace(
			env,
			{ "src/a.ts": "a", "src/free.ts": "f" },
			{ mode: "enforce" },
		);
		env.occupancy.claim({ space, paths: ["src/a.ts"], agentId: "holder" });
		const decisions: HubCheckDecision[] = [];
		env.occupancy.setTelemetry({
			onCheckDecision: (decision) => decisions.push(decision),
		});
		env.occupancy.check({
			space,
			path: "src/free.ts",
			agentId: "other",
			op: "write",
		});
		env.occupancy.check({
			space,
			path: "src/a.ts",
			agentId: "other",
			op: "write",
		});
		expect(decisions).toEqual(["allow", "deny"]);
	});
});

describe("M3 access control, portability, and lifecycle", () => {
	it("classifies report-write as a write scoped by space and keeps check read-only", async () => {
		const control = AccessControl.fromEnvironment({
			NODE_ENV: "production",
			BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
				admin: { id: "admin", role: "admin", tableIds: ["*"] },
				globalWriter: { id: "gw", role: "writer", tableIds: ["*"] },
				writerX: { id: "wx", role: "writer", tableIds: ["X"] },
				readerX: { id: "rx", role: "reader", tableIds: ["X"] },
			}),
		});
		const request = (token: string, body: Record<string, unknown>) =>
			new Request("http://localhost/api/hub/report-write", {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			});

		expect(
			await authorizeExternalRequest(
				control,
				request("writerX", {
					space: "X",
					absPath: "/tmp/x/a.ts",
					agentId: "a",
				}),
			),
		).toMatchObject({ allowed: true });
		expect(
			await authorizeExternalRequest(
				control,
				request("globalWriter", {
					absPath: "/tmp/x/a.ts",
					agentId: "a",
				}),
			),
		).toMatchObject({ allowed: true });
		expect(
			await authorizeExternalRequest(
				control,
				request("writerX", {
					absPath: "/tmp/x/a.ts",
					agentId: "a",
				}),
			),
		).toEqual({ allowed: false, status: 403, code: "forbidden" });
		expect(
			await authorizeExternalRequest(
				control,
				request("readerX", {
					space: "X",
					absPath: "/tmp/x/a.ts",
					agentId: "a",
				}),
			),
		).toEqual({ allowed: false, status: 403, code: "forbidden" });

		const check = await authorizeExternalRequest(
			control,
			new Request("http://localhost/api/hub/check", {
				method: "POST",
				headers: {
					Authorization: "Bearer readerX",
					"Content-Type": "application/json",
				},
				body: JSON.stringify({
					space: "X",
					path: "a.ts",
					agentId: "a",
					op: "write",
				}),
			}),
		);
		expect(check).toMatchObject({ allowed: true });
	});

	it("authorizes table-scoped tokens for absPath hook calls and claim lifecycle REST/MCP calls via resourceAccessResolver (F-05)", async () => {
		const env = await makeEnv();
		const rootX = makeTempDir("agent-hub-f05-x-");
		const rootY = makeTempDir("agent-hub-f05-y-");
		write(rootX, "src/x.ts", "x");
		write(rootY, "src/y.ts", "y");
		const spaceX = env.mirror.registerAndScanSpace({
			identifier: "space-x",
			rootPath: rootX,
			mode: "enforce",
			autoWatch: false,
		}).space;
		const spaceY = env.mirror.registerAndScanSpace({
			identifier: "space-y",
			rootPath: rootY,
			mode: "enforce",
			autoWatch: false,
		}).space;
		const claimX = env.occupancy.claim({
			space: spaceX,
			paths: ["src/x.ts"],
			agentId: "writer-x",
		}).claims[0];
		const claimY = env.occupancy.claim({
			space: spaceY,
			paths: ["src/y.ts"],
			agentId: "writer-y",
		}).claims[0];
		if (!claimX || !claimY) {
			throw new Error("Expected initial claims for space-x and space-y");
		}

		const surface = await createGraphDbRuntimeSurface(env.container, {
			graphqlEndpointUrl: "http://127.0.0.1:0/graphql",
			restApiBaseUrl: "http://127.0.0.1:0/api",
			port: 0,
			inProcessFetch: async () => new Response("unused"),
			hub: {
				pathIndex: env.pathIndex,
				occupancy: env.occupancy,
				mirror: env.mirror,
				metrics: env.metrics,
			},
		});
		try {
			const control = AccessControl.fromEnvironment({
				NODE_ENV: "production",
				BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
					writerX: { id: "writer-x", role: "writer", tableIds: ["space-x"] },
					readerX: { id: "reader-x", role: "reader", tableIds: ["space-x"] },
					globalWriter: { id: "gw", role: "writer", tableIds: ["*"] },
				}),
			});
			const resolveTool = (name: string, args: unknown) =>
				surface.mcpServer.resolveToolAccess(name, args);
			const postJsonReq = (token: string, path: string, body: Record<string, unknown>) =>
				new Request(`http://localhost${path}`, {
					method: "POST",
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify(body),
				});

			// REST absPath-only check and report-write inside space-x
			expect(
				await authorizeExternalRequest(
					control,
					postJsonReq("writerX", "/api/hub/check", {
						absPath: join(rootX, "src/x.ts"),
						agentId: "other",
						op: "write",
					}),
					resolveTool,
					surface.resourceAccessResolver,
				),
			).toMatchObject({ allowed: true });
			expect(
				await authorizeExternalRequest(
					control,
					postJsonReq("readerX", "/api/hub/check", {
						absPath: join(rootX, "src/x.ts"),
						agentId: "other",
						op: "write",
					}),
					resolveTool,
					surface.resourceAccessResolver,
				),
			).toMatchObject({ allowed: true });
			expect(
				await authorizeExternalRequest(
					control,
					postJsonReq("writerX", "/api/hub/report-write", {
						absPath: join(rootX, "src/x.ts"),
						agentId: "writer-x",
					}),
					resolveTool,
					surface.resourceAccessResolver,
				),
			).toMatchObject({ allowed: true });
			expect(
				await authorizeExternalRequest(
					control,
					postJsonReq("readerX", "/api/hub/report-write", {
						absPath: join(rootX, "src/x.ts"),
						agentId: "reader-x",
					}),
					resolveTool,
					surface.resourceAccessResolver,
				),
			).toMatchObject({ allowed: false, status: 403, code: "forbidden" });
			expect(
				await authorizeExternalRequest(
					control,
					postJsonReq("writerX", "/api/hub/check", {
						absPath: join(rootY, "src/y.ts"),
						agentId: "other",
						op: "write",
					}),
					resolveTool,
					surface.resourceAccessResolver,
				),
			).toMatchObject({ allowed: false, status: 404, code: "not_found" });

			// REST lifecycle without space, resolved from claimIds
			for (const [path, body] of [
				["/api/hub/heartbeat", { agentId: "writer-x", claimIds: [claimX.claimId] }],
				[
					"/api/hub/complete",
					{
						agentId: "writer-x",
						claimIds: [claimX.claimId],
						handoffSummary: "done",
					},
				],
				["/api/hub/abort", { agentId: "writer-x", claimIds: [claimX.claimId] }],
				[
					"/api/hub/abort",
					{ agentId: "writer-x", all: true, space: "space-x" },
				],
			] as const) {
				expect(
					await authorizeExternalRequest(
						control,
						postJsonReq("writerX", path, body),
						resolveTool,
						surface.resourceAccessResolver,
					),
					path,
				).toMatchObject({ allowed: true });
			}

			// Spoofing space-x with a claim owned by space-y must be rejected
			expect(
				await authorizeExternalRequest(
					control,
					postJsonReq("writerX", "/api/hub/abort", {
						agentId: "writer-y",
						space: "space-x",
						claimIds: [claimY.claimId],
					}),
					resolveTool,
					surface.resourceAccessResolver,
				),
			).toMatchObject({ allowed: false, status: 404, code: "not_found" });

			// Unscoped abort all stays global
			expect(
				await authorizeExternalRequest(
					control,
					postJsonReq("writerX", "/api/hub/abort", {
						agentId: "writer-x",
						all: true,
					}),
					resolveTool,
					surface.resourceAccessResolver,
				),
			).toMatchObject({ allowed: false, status: 403, code: "forbidden" });

			// MCP lifecycle tools are table-scoped and accept claimIds inside the caller's space
			for (const [name, args] of [
				["hub_heartbeat", { claimIds: [claimX.claimId] }],
				["hub_complete", { claimIds: [claimX.claimId], handoffSummary: "done" }],
				["hub_abort", { claimIds: [claimX.claimId] }],
				["hub_abort", { all: true, space: "space-x" }],
				["hub_check", { absPath: join(rootX, "src/x.ts"), op: "write" }],
			] as const) {
				expect(
					await authorizeExternalRequest(
						control,
						postJsonReq("writerX", "/mcp", {
							jsonrpc: "2.0",
							id: 1,
							method: "tools/call",
							params: { name, arguments: args },
						}),
						resolveTool,
						surface.resourceAccessResolver,
					),
					`MCP ${name}`,
				).toMatchObject({ allowed: true });
			}
			expect(
				await authorizeExternalRequest(
					control,
					postJsonReq("writerX", "/mcp", {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name: "hub_abort",
							arguments: { claimIds: [claimY.claimId] },
						},
					}),
					resolveTool,
					surface.resourceAccessResolver,
				),
			).toMatchObject({ allowed: false, status: 404, code: "not_found" });
			expect(
				await authorizeExternalRequest(
					control,
					postJsonReq("writerX", "/mcp", {
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name: "hub_abort",
							arguments: { all: true },
						},
					}),
					resolveTool,
					surface.resourceAccessResolver,
				),
			).toMatchObject({ allowed: false, status: 403, code: "forbidden" });
		} finally {
			await surface.dispose();
		}
	});

	it("blocks REST hub scope spoofing and matches MCP unscoped abort-all ACL (N-01, N-06)", async () => {
		const env = await makeEnv();
		const rootX = makeTempDir("agent-hub-n01-x-");
		const rootY = makeTempDir("agent-hub-n01-y-");
		write(rootX, "src/x.ts", "x");
		write(rootY, "src/y.ts", "y");
		const spaceX = env.mirror.registerAndScanSpace({
			identifier: "spoof-space-x",
			rootPath: rootX,
			mode: "enforce",
			autoWatch: false,
		}).space;
		const spaceY = env.mirror.registerAndScanSpace({
			identifier: "spoof-space-y",
			rootPath: rootY,
			mode: "enforce",
			autoWatch: false,
		}).space;
		const claimY = env.occupancy.claim({
			space: spaceY,
			paths: ["src/y.ts"],
			agentId: "agent-y",
		}).claims[0];
		if (!claimY) {
			throw new Error("Expected a claim in spoof-space-y");
		}
		const fileX = join(rootX, "src/x.ts");
		const fileY = join(rootY, "src/y.ts");
		const surface = await createGraphDbRuntimeSurface(env.container, {
			graphqlEndpointUrl: "http://127.0.0.1:0/graphql",
			restApiBaseUrl: "http://127.0.0.1:0/api",
			port: 0,
			inProcessFetch: async () => new Response("unused"),
			hub: {
				pathIndex: env.pathIndex,
				occupancy: env.occupancy,
				mirror: env.mirror,
				metrics: env.metrics,
			},
		});
		try {
			const control = AccessControl.fromEnvironment({
				NODE_ENV: "production",
				BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
					writerX: {
						id: "writer-x",
						role: "writer",
						tableIds: [spaceX.identifier],
					},
					readerX: {
						id: "reader-x",
						role: "reader",
						tableIds: [spaceX.identifier],
					},
					globalWriter: {
						id: "global-writer",
						role: "writer",
						tableIds: ["*"],
					},
				}),
			});
			const resolveTool = (name: string, args: unknown) =>
				surface.mcpServer.resolveToolAccess(name, args);
			const request = (
				method: string,
				path: string,
				token: string,
				body?: Record<string, unknown>,
			) =>
				new Request(`http://localhost${path}`, {
					method,
					headers: {
						Authorization: `Bearer ${token}`,
						...(body !== undefined
							? { "Content-Type": "application/json" }
							: {}),
					},
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				});
			const authorize = (request: Request) =>
				authorizeExternalRequest(
					control,
					request,
					resolveTool,
					surface.resourceAccessResolver,
				);

			// Legitimate table-scoped calls still pass.
			expect(
				await authorize(
					request("POST", "/api/hub/report-write", "writerX", {
						space: spaceX.identifier,
						absPath: fileX,
						agentId: "writer-x",
					}),
				),
			).toMatchObject({ allowed: true });
			expect(
				await authorize(
					request(
						"GET",
						`/api/hub/events?space=${spaceX.identifier}`,
						"readerX",
					),
				),
			).toMatchObject({ allowed: true });
			expect(
				await authorize(
					request("POST", "/api/hub/report-write", "globalWriter", {
						absPath: fileX,
						agentId: "global-writer",
					}),
				),
			).toMatchObject({ allowed: true });

			// Query-space spoofing with body absPath resolving to another space.
			expect(
				await authorize(
					request(
						"POST",
						`/api/hub/report-write?space=${spaceX.identifier}`,
						"writerX",
						{ absPath: fileY, agentId: "writer-x" },
					),
				),
			).toMatchObject({ allowed: false });
			expect(
				await authorize(
					request(
						"POST",
						`/api/hub/check?space=${spaceX.identifier}`,
						"writerX",
						{ absPath: fileY, agentId: "writer-x", op: "write" },
					),
				),
			).toMatchObject({ allowed: false });
			expect(
				await authorize(
					request(
						"POST",
						`/api/hub/abort?space=${spaceX.identifier}`,
						"writerX",
						{ agentId: "agent-y", all: true },
					),
				),
			).toMatchObject({
				allowed: false,
				status: 403,
				code: "forbidden",
			});

			// Body tableId spoofing is ignored like query tableId*.
			expect(
				await authorize(
					request("POST", "/api/hub/check", "writerX", {
						tableId: spaceX.identifier,
						absPath: fileY,
						agentId: "writer-x",
						op: "write",
					}),
				),
			).toMatchObject({ allowed: false });
			expect(
				await authorize(
					request("POST", "/api/hub/report-write", "writerX", {
						tableId: spaceX.identifier,
						absPath: fileY,
						agentId: "writer-x",
					}),
				),
			).toMatchObject({ allowed: false });
			expect(
				await authorize(
					request("POST", "/api/hub/abort", "writerX", {
						tableId: spaceX.identifier,
						all: true,
						agentId: "writer-x",
					}),
				),
			).toMatchObject({
				allowed: false,
				status: 403,
				code: "forbidden",
			});
			expect(
				await authorize(
					request("POST", "/api/hub/heartbeat", "writerX", {
						space: spaceX.identifier,
						tableId: spaceX.identifier,
						agentId: "writer-x",
						claimIds: [claimY.claimId],
					}),
				),
			).toMatchObject({ allowed: false });
			expect(
				await authorize(
					request("POST", "/api/hub/complete", "writerX", {
						space: spaceX.identifier,
						agentId: "writer-x",
						claimIds: [claimY.claimId],
						handoffSummary: "done",
					}),
				),
			).toMatchObject({ allowed: false });
			expect(
				await authorize(
					request(
						"POST",
						`/api/hub/plan?space=${spaceX.identifier}`,
						"writerX",
						{
							space: spaceY.identifier,
							paths: ["src/y.ts"],
							agentId: "writer-x",
						},
					),
				),
			).toMatchObject({ allowed: false });

			// GET /spaces and tableId-scoped event queries require global scope.
			expect(
				await authorize(
					request(
						"GET",
						`/api/hub/spaces?space=${spaceX.identifier}`,
						"readerX",
					),
				),
			).toEqual({
				allowed: false,
				status: 403,
				code: "forbidden",
			});
			expect(
				await authorize(
					request(
						"GET",
						`/api/hub/events?tableId=${spaceX.identifier}`,
						"readerX",
					),
				),
			).toEqual({
				allowed: false,
				status: 403,
				code: "forbidden",
			});

			// SCOPED abort all:true works with body space and matches MCP.
			const restGlobalAbort = await authorize(
				request("POST", "/api/hub/abort", "globalWriter", {
					agentId: "global-writer",
					all: true,
				}),
			);
			expect(restGlobalAbort).toMatchObject({ allowed: true });
			expect(
				await authorize(
					request("POST", "/api/hub/abort", "writerX", {
						agentId: "writer-x",
						all: true,
					}),
				),
			).toEqual({
				allowed: false,
				status: 403,
				code: "forbidden",
			});
			expect(
				await authorize(
					request("POST", "/api/hub/abort", "writerX", {
						agentId: "writer-x",
						all: true,
						space: spaceX.identifier,
					}),
				),
			).toMatchObject({ allowed: true });

			const mcpAbortRequest = (
				token: string,
				args: Record<string, unknown>,
			) =>
				new Request("http://localhost/mcp", {
					method: "POST",
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "hub_abort", arguments: args },
					}),
				});
			expect(
				await authorize(
					mcpAbortRequest("globalWriter", { all: true }),
				),
			).toMatchObject({ allowed: true });
			expect(
				await authorize(mcpAbortRequest("writerX", { all: true })),
			).toEqual({
				allowed: false,
				status: 403,
				code: "forbidden",
			});
			expect(
				await authorize(
					mcpAbortRequest("writerX", {
						all: true,
						space: spaceX.identifier,
					}),
				),
			).toMatchObject({ allowed: true });
		} finally {
			await surface.dispose();
		}
	});

	it("keeps portable hub modules node-free and ships executable hook scripts", () => {
		const portableFiles = [
			"src/application/hub/WriteReportService.ts",
			"src/presentation/http/observability/MetricsRegistry.ts",
			"src/presentation/http/routes/HubRoutes.ts",
		];
		for (const file of portableFiles) {
			const absolute = join(process.cwd(), file);
			expect(existsSync(absolute), file).toBe(true);
			const source = readFileSync(absolute, "utf8");
			expect(source, file).not.toMatch(/from\s+["']node:/);
			expect(source, file).not.toMatch(/import\s*\(\s*["']node:/);
		}
		const indexSource = readFileSync(
			join(process.cwd(), "src/application/hub/index.ts"),
			"utf8",
		);
		expect(indexSource).toContain("WriteReportService");
		expect(indexSource).not.toContain("SpaceMirror");

		for (const script of [
			"bin/agent-hub-hook",
			"scripts/hub-pre-commit",
		]) {
			const absolute = join(process.cwd(), script);
			expect(existsSync(absolute), script).toBe(true);
			const source = readFileSync(absolute, "utf8");
			expect(source.startsWith("#!/usr/bin/env node\n"), script).toBe(true);
			if (process.platform !== "win32") {
				expect(statSync(absolute).mode & 0o111, script).not.toBe(0);
			}
			const specifiers = [
				...source.matchAll(/from\s+["']([^"']+)["']/g),
			].map((match) => match[1] ?? "");
			for (const specifier of specifiers) {
				expect(specifier.startsWith("node:"), `${script}: ${specifier}`).toBe(
					true,
				);
			}
		}
	});

	it("clears pending untracked timers on close, dispose, mirror close, and container dispose", async () => {
		const direct = await makeEnv({ untrackedDelayMs: 80 });
		const directSpace = registerSpace(direct, { "src/x.ts": "v1" });
		const directEvents = collectEvents(direct.bus);
		direct.writeReports.onWatcherWrite(
			directSpace.space,
			"src/x.ts",
			"hash-x",
		);
		await sleep(30);
		direct.writeReports.close();
		direct.writeReports.close();
		direct.writeReports.dispose();
		await sleep(120);
		expect(
			directEvents.events.some((event) => event.type === "untracked"),
		).toBe(false);
		directEvents.unsubscribe();

		const watched = await makeEnv({ untrackedDelayMs: 100, mirrorDebounceMs: 15 });
		const watchedSpace = registerSpace(
			watched,
			{ "src/y.ts": "v1" },
			{ autoWatch: true },
		);
		const watchedEvents = collectEvents(watched.bus);
		await sleep(40);
		writeFileSync(join(watchedSpace.root, "src/y.ts"), "changed-y", "utf8");
		await waitFor(
			() =>
				watched.pathIndex.getNodeByPath(watchedSpace.space.tableId, "src/y.ts")
					?.contentHash === sha256("changed-y"),
			2_000,
		);
		watched.mirror.dispose();
		await sleep(180);
		expect(
			watchedEvents.events.some((event) => event.type === "untracked"),
		).toBe(false);
		watchedEvents.unsubscribe();

		const container = await createTestContainer();
		containers.push(container);
		const pathIndex = await container.resolve<PathIndexService>(
			CommonTokens.PATH_INDEX_SERVICE,
		);
		const occupancy = await container.resolve<PathOccupancyService>(
			CommonTokens.PATH_OCCUPANCY_SERVICE,
		);
		const bus = await container.resolve<WorkspaceEventBus>(
			CommonTokens.WORKSPACE_EVENT_BUS,
		);
		let captured: WriteReportService | undefined;
		container.registerSingleton(
			CommonTokens.WRITE_REPORT_SERVICE,
			async () => {
				captured = new WriteReportService(pathIndex, occupancy, bus, {
					untrackedDelayMs: 200,
				});
				return captured;
			},
			[
				CommonTokens.PATH_INDEX_SERVICE,
				CommonTokens.PATH_OCCUPANCY_SERVICE,
				CommonTokens.WORKSPACE_EVENT_BUS,
			],
		);
		const mirror = await container.resolve<SpaceMirror>(
			CommonTokens.SPACE_MIRROR_SERVICE,
		);
		const root = makeTempDir();
		write(root, "src/z.ts", "v1");
		mirror.registerAndScanSpace({
			identifier: "container-space",
			rootPath: root,
			autoWatch: true,
		});
		const events = collectEvents(bus);
		await sleep(40);
		writeFileSync(join(root, "src/z.ts"), "changed-z", "utf8");
		await waitFor(
			() =>
				pathIndex.getNodeByPath(
					pathIndex.requireSpace("container-space").tableId,
					"src/z.ts",
				)?.contentHash === sha256("changed-z"),
			2_500,
		);
		expect(captured).toBeDefined();
		await container.dispose();
		await sleep(300);
		expect(events.events.some((event) => event.type === "untracked")).toBe(false);
		events.unsubscribe();
	});

	it("keeps a shared WriteReportService usable after mirror dispose (N-17)", async () => {
		const env = await makeEnv({ untrackedDelayMs: 60 });
		const { space } = registerSpace(env, { "src/shared.ts": "v1" });
		const { events, unsubscribe } = collectEvents(env.bus);
		try {
			env.mirror.dispose();
			env.writeReports.reportWrite({
				space,
				path: "src/shared.ts",
				agentId: "after-mirror-close",
				contentHash: sha256("v2"),
			});
			expect(
			events.some(
				(event) =>
					event.type === "write" &&
					event.path === "src/shared.ts" &&
						event.actorId === "after-mirror-close",
				),
			).toBe(true);
			// Let the report correlation window lapse before simulating an
			// unmatched watcher write on the restarted service.
			await sleep(90);
			expect(
				env.writeReports.onWatcherWrite(
					space,
					"src/shared.ts",
					"unmatched-hash",
				),
			).toBe(false);
			const untracked = await waitFor(() =>
				events.find((event) => event.type === "untracked"),
			);
			expect(untracked.type).toBe("untracked");
			if (untracked.type === "untracked") {
				expect(untracked.path).toBe("src/shared.ts");
			}
		} finally {
			unsubscribe();
		}
	});
});

describe("M3 reaudit regressions (N-14, N-18, N-19)", () => {
	it("scopes crdt-merge resync events to merged tables on space SSE streams (N-14)", async () => {
		const env = await makeEnv();
		const { space: spaceA } = registerSpace(
			env,
			{ "a.md": "# A\n\nbody A" },
			{ identifier: "resync-space-a" },
		);
		const { space: spaceB } = registerSpace(
			env,
			{ "b.md": "# B\n\nbody B" },
			{ identifier: "resync-space-b" },
		);
		const deps = depsFor(env);
		const openStream = async (spaceKey: string) => {
			const abort = new AbortController();
			const url = new URL(
				`http://localhost/api/hub/events?space=${encodeURIComponent(spaceKey)}`,
			);
			const response = await handleHubRoute(
				new Request(url, { signal: abort.signal }),
				url,
				deps,
			);
			expect(response?.status).toBe(200);
			if (!response?.body) throw new Error("Expected SSE body");
			const reader = response.body.getReader();
			const decoder = new TextDecoder();
			let buffer = "";
			const nextFrame = async (): Promise<{
				event?: string;
				data?: Record<string, unknown>;
			}> => {
				for (;;) {
					const end = buffer.indexOf("\n\n");
					if (end >= 0) {
						const raw = buffer.slice(0, end);
						buffer = buffer.slice(end + 2);
						const frame: {
							event?: string;
							data?: Record<string, unknown>;
						} = {};
						for (const line of raw.split("\n")) {
							if (line.startsWith("event: ")) {
								frame.event = line.slice(7);
							}
							if (line.startsWith("data: ")) {
								frame.data = JSON.parse(line.slice(6)) as Record<
									string,
									unknown
								>;
							}
						}
						if (frame.event) return frame;
						continue;
					}
					const { value, done } = await reader.read();
					if (done) throw new Error("SSE stream ended unexpectedly");
					buffer += decoder.decode(value, { stream: true });
				}
			};
			const ready = await nextFrame();
			expect(ready.event).toBe("ready");
			return {
				nextFrame,
				close: async () => {
					abort.abort();
					await reader.cancel().catch(() => {});
				},
			};
		};

		const streamA = await openStream(spaceA.identifier);
		const streamB = await openStream(spaceB.identifier);
		const resyncEvents: WorkspaceEvent[] = [];
		const unsubscribe = env.bus.subscribe((event) => {
			if (event.type === "resync") resyncEvents.push(event);
		});
		try {
			const nodeA = env.pathIndex.getNodeByPath(spaceA.tableId, "a.md");
			expect(nodeA).not.toBeNull();
			const merged = env.workspace.mergeCrdtSnapshot({
				schemaVersion: CRDT_SNAPSHOT_SCHEMA_VERSION,
				lamportClock: 10,
				exportedAt: "2026-12-20T00:00:00.000Z",
				registers: [
					{
						tableId: spaceA.tableId,
						nodeId: nodeA?.id ?? "",
						agentId: "remote-agent",
						planId: "remote-plan",
						phase: "planned",
						targetProperties: ["*"],
						notice: null,
						value: { path: "a.md", scope: "node" },
						lamport: 10,
						hlcTs: "2026-12-20T00:00:00.000Z",
						expiresAt: "2099-01-01T00:00:00.000Z",
						deleted: false,
					},
				],
			});
			expect(merged.applied).toBe(1);
			expect(resyncEvents).toHaveLength(1);
			expect(resyncEvents[0]).toMatchObject({
				type: "resync",
				reason: "crdt-merge",
				tableIds: [spaceA.tableId],
			});

			const frameA = await streamA.nextFrame();
			expect(frameA.event).toBe("resync");
			expect(frameA.data).toMatchObject({
				type: "resync",
				reason: "crdt-merge",
				tableIds: [spaceA.tableId],
			});

			env.bus.publish({
				type: "path",
				tableId: spaceB.tableId,
				tableIdentifier: spaceB.identifier,
				op: "created",
				path: "marker.md",
				kind: "file",
			});
			const frameB = await streamB.nextFrame();
			expect(frameB.event).toBe("path");
			expect(frameB.data).toMatchObject({ path: "marker.md" });
		} finally {
			unsubscribe();
			await streamA.close();
			await streamB.close();
		}
	});

	it("prefers explicit hub.mirror over the container mirror when resolving path table ids (N-18)", async () => {
		const containerEnv = await makeEnv();
		const explicitEnv = await makeEnv();
		const root = makeTempDir("agent-hub-n18-");
		write(root, "doc.md", "# Doc\n\nbody");
		const explicitSpace = explicitEnv.mirror.registerAndScanSpace({
			identifier: "n18-explicit-space",
			rootPath: root,
			autoWatch: false,
		}).space;
		const surface = await createGraphDbRuntimeSurface(containerEnv.container, {
			graphqlEndpointUrl: "http://127.0.0.1:0/graphql",
			restApiBaseUrl: "http://127.0.0.1:0/api",
			port: 0,
			inProcessFetch: async () => new Response("unused"),
			hub: {
				pathIndex: containerEnv.pathIndex,
				occupancy: containerEnv.occupancy,
				mirror: explicitEnv.mirror,
			},
		});
		try {
			expect(
				await surface.resourceAccessResolver.resolveHubPathTableId?.(
					join(root, "doc.md"),
				),
			).toBe(explicitSpace.identifier);
		} finally {
			await surface.dispose();
		}
	});

	it("includes structured conflicts and details in MCP PathClaimConflictError payloads (N-19)", async () => {
		const env = await makeEnv();
		const { space } = registerSpace(
			env,
			{ "src/a.ts": "a" },
			{ identifier: "n19-mcp-space", mode: "enforce" },
		);
		const mcpServer = new McpHttpServer(
			"http://127.0.0.1:1/graphql",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			{
				pathIndex: env.pathIndex,
				occupancy: env.occupancy,
				mirror: env.mirror,
				metrics: env.metrics,
			},
		);
		try {
			const holder = await mcpRequest(
				mcpServer,
				"tools/call",
				{
					name: "hub_claim",
					arguments: {
						space: space.identifier,
						paths: ["src/a.ts"],
						agentId: "holder-agent",
					},
				},
				{ id: "mcp-holder", role: "writer", tableIds: ["*"] },
				1,
			);
			expect(holder.body.result?.isError).toBe(false);
			const conflict = await mcpRequest(
				mcpServer,
				"tools/call",
				{
					name: "hub_claim",
					arguments: {
						space: space.identifier,
						paths: ["src/a.ts"],
						agentId: "other-agent",
					},
				},
				{ id: "mcp-other", role: "writer", tableIds: ["*"] },
				2,
			);
			expect(conflict.status).toBe(200);
			expect(conflict.body.result?.isError).toBe(true);
			const payload = JSON.parse(
				conflict.body.result?.content?.[0]?.text ?? "{}",
			) as {
				code?: string;
				conflicts?: Array<Record<string, unknown>>;
				details?: { conflicts?: unknown[] };
			};
			expect(payload.code).toBe("WORKSPACE_CLAIM_CONFLICT");
			expect(Array.isArray(payload.conflicts)).toBe(true);
			expect(payload.conflicts?.length).toBeGreaterThan(0);
			expect(payload.details?.conflicts).toEqual(payload.conflicts);
			expect(payload.conflicts?.[0]).toMatchObject({
				holderId: "holder-agent",
				requestedPath: "src/a.ts",
			});
		} finally {
			await mcpServer.close();
		}
	});
});
