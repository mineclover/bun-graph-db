/**
 * QA-11: Fault-injection coverage for `bin/agent-hub-hook` and
 * `scripts/hub-pre-commit` against controlled local HTTP fault servers.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PathIndexService } from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import { SpaceMirror } from "@/application/hub/SpaceMirror.js";
import { WriteReportService } from "@/application/hub/WriteReportService.js";
import type { WorkspaceEventBus } from "@/application/services/WorkspaceEvents.js";
import { createTestContainer } from "@/infrastructure/container/ContainerBootstrap.js";
import type { DIContainer } from "@/infrastructure/container/DIContainer.js";
import { CommonTokens } from "@/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "@/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "@/infrastructure/database/sqlite/SqlitePort.js";
import {
	type FetchHttpServer,
	startFetchHttpServer,
} from "@/presentation/http/NodeHttpServer.js";
import { MetricsRegistry } from "@/presentation/http/observability/MetricsRegistry.js";
import {
	type HubRouteDependencies,
	handleHubRoute,
} from "@/presentation/http/routes/HubRoutes.js";

const HOOK_PATH = join(process.cwd(), "bin/agent-hub-hook");
const PRE_COMMIT_PATH = join(process.cwd(), "scripts/hub-pre-commit");

const tempDirectories: string[] = [];
const containers: DIContainer[] = [];
const mirrors: SpaceMirror[] = [];
const writeReportServices: WriteReportService[] = [];
const servers: FetchHttpServer[] = [];

interface TestEnv {
	container: DIContainer;
	db: ISqliteDatabase;
	pathIndex: PathIndexService;
	mirror: SpaceMirror;
	bus: WorkspaceEventBus;
	occupancy: PathOccupancyService;
	writeReports: WriteReportService;
	metrics: MetricsRegistry;
}

interface CapturedRequest {
	method: string;
	pathname: string;
	headers: Record<string, string>;
	bodyText?: string;
}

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

function makeTempDir(prefix = "agent-hub-faults-"): string {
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
	options: { input?: string; args?: readonly string[] } = {},
): Promise<ProcessResult> {
	return await runProcess(process.execPath, [HOOK_PATH, ...(options.args ?? [])], {
		input: options.input ?? JSON.stringify(payload),
		env: cleanEnv({ AGENT_HUB_TIMEOUT_MS: "2000", ...env }),
	});
}

function parseHookOutput(stdout: string): HookOutput | null {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) return null;
	return JSON.parse(trimmed) as HookOutput;
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

async function makeEnv(): Promise<TestEnv> {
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
	const occupancy = await container.resolve<PathOccupancyService>(
		CommonTokens.PATH_OCCUPANCY_SERVICE,
	);
	const metrics = new MetricsRegistry();
	const writeReports = new WriteReportService(pathIndex, occupancy, bus, {
		untrackedDelayMs: 5_000,
		metrics: { onUntracked: () => metrics.recordHubUntracked() },
	});
	writeReportServices.push(writeReports);
	const mirror = new SpaceMirror(pathIndex, { debounceMs: 20, writeReports });
	mirrors.push(mirror);
	return {
		container,
		db,
		pathIndex,
		mirror,
		bus,
		occupancy,
		writeReports,
		metrics,
	};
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

async function startHubServer(
	deps: HubRouteDependencies,
): Promise<{ url: string; server: FetchHttpServer; captured: CapturedRequest[] }> {
	const captured: CapturedRequest[] = [];
	const server = await startFetchHttpServer({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (request: Request) => {
			const url = new URL(request.url);
			const headers: Record<string, string> = {};
			request.headers.forEach((value, key) => {
				headers[key.toLowerCase()] = value;
			});
			let bodyText: string | undefined;
			if (request.method !== "GET" && request.method !== "HEAD") {
				try {
					bodyText = await request.clone().text();
				} catch {
					bodyText = undefined;
				}
			}
			captured.push({
				method: request.method,
				pathname: url.pathname,
				headers,
				...(bodyText !== undefined ? { bodyText } : {}),
			});
			const response = await handleHubRoute(request, url, deps);
			if (response) return response;
			return jsonResponse(
				{ success: false, error: "Not found" },
				404,
			);
		},
	});
	servers.push(server);
	return {
		url: `http://127.0.0.1:${server.port}`,
		server,
		captured,
	};
}

type FaultHandler = (
	request: Request,
	url: URL,
	record: CapturedRequest,
) => Promise<Response> | Response;

async function startFaultServer(
	handler: FaultHandler,
): Promise<{ url: string; server: FetchHttpServer; requests: CapturedRequest[] }> {
	const requests: CapturedRequest[] = [];
	const server = await startFetchHttpServer({
		port: 0,
		hostname: "127.0.0.1",
		fetch: async (request: Request) => {
			const url = new URL(request.url);
			const headers: Record<string, string> = {};
			request.headers.forEach((value, key) => {
				headers[key.toLowerCase()] = value;
			});
			let bodyText: string | undefined;
			if (request.method !== "GET" && request.method !== "HEAD") {
				try {
					bodyText = await request.clone().text();
				} catch {
					bodyText = undefined;
				}
			}
			const record: CapturedRequest = {
				method: request.method,
				pathname: url.pathname,
				headers,
				...(bodyText !== undefined ? { bodyText } : {}),
			};
			requests.push(record);
			return await handler(request, url, record);
		},
	});
	servers.push(server);
	return {
		url: `http://127.0.0.1:${server.port}`,
		server,
		requests,
	};
}

function telemetryPayload(record: CapturedRequest | undefined): Record<string, unknown> {
	expect(record).toBeDefined();
	return JSON.parse(record?.bodyText ?? "{}") as Record<string, unknown>;
}

async function initGitRepo(): Promise<string> {
	const root = makeTempDir("agent-hub-faults-git-");
	const init = await runProcess("git", ["init", "-q"], {
		cwd: root,
		env: cleanEnv({}),
	});
	expect(init.status).toBe(0);
	const email = await runProcess(
		"git",
		["config", "user.email", "faults@example.test"],
		{ cwd: root, env: cleanEnv({}) },
	);
	expect(email.status).toBe(0);
	const name = await runProcess("git", ["config", "user.name", "Fault Test"], {
		cwd: root,
		env: cleanEnv({}),
	});
	expect(name.status).toBe(0);
	return root;
}

afterEach(async () => {
	for (const server of servers.splice(0)) {
		try {
			await server.stop();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const mirror of mirrors.splice(0)) {
		try {
			mirror.dispose();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const writeReports of writeReportServices.splice(0)) {
		try {
			writeReports.close();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const container of containers.splice(0)) {
		try {
			await container.dispose();
		} catch {
			// Ignore cleanup failures.
		}
	}
	for (const dir of tempDirectories.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("QA-11 hook timeout handling", () => {
	it("applies fail-open and fail-closed policies when the hub hangs past AGENT_HUB_TIMEOUT_MS", async () => {
		const { url } = await startFaultServer((_request, url) => {
			if (url.pathname === "/api/hub/check") {
				return new Promise<Response>(() => {});
			}
			return jsonResponse({ success: true, data: { recorded: 1 } });
		});
		const filePath = join(makeTempDir(), "slow.ts");
		const openStarted = Date.now();
		const open = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "slow-agent",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			},
			{ AGENT_HUB_URL: url, AGENT_HUB_TIMEOUT_MS: "250" },
		);
		expect(Date.now() - openStarted).toBeLessThan(5_000);
		expect(open.status).toBe(0);
		expect(open.stdout.trim()).toBe("");
		expect(parseHookOutput(open.stdout)).toBeNull();
		expect(open.stderr).toMatch(/Agent Hub unavailable \(fail-open\)/);

		const closed = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "slow-agent",
				tool_name: "Edit",
				tool_input: { file_path: filePath },
			},
			{
				AGENT_HUB_URL: url,
				AGENT_HUB_TIMEOUT_MS: "250",
				AGENT_HUB_FAIL_CLOSED: "true",
			},
		);
		expect(closed.status).toBe(0);
		const denied = parseHookOutput(closed.stdout);
		expect(denied?.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
		expect(denied?.hookSpecificOutput?.permissionDecision).toBe("deny");
		expect(denied?.hookSpecificOutput?.permissionDecisionReason ?? "").toMatch(
			/fail-closed|Agent Hub unavailable/i,
		);
	});
});

describe("QA-11 HTTP 500 fault injection", () => {
	it("handles JSON and plain-text 500 responses and reports hookFailure telemetry", async () => {
		const filePath = join(makeTempDir(), "fault-500.ts");
		const variants = [
			{
				name: "JSON error body",
				body: JSON.stringify({ error: "boom", code: "E_FAIL" }),
				contentType: "application/json",
			},
			{
				name: "plain text body",
				body: "upstream exploded",
				contentType: "text/plain",
			},
		];
		for (const variant of variants) {
			const { url, requests } = await startFaultServer((_request, url) => {
				if (url.pathname === "/api/hub/check") {
					return new Response(variant.body, {
						status: 500,
						headers: { "Content-Type": variant.contentType },
					});
				}
				if (url.pathname === "/api/hub/hook-telemetry") {
					return jsonResponse({ success: true, data: { recorded: 1 } });
				}
				return jsonResponse({ success: false, error: "Not found" }, 404);
			});
			for (const failClosed of [false, true]) {
				const start = requests.length;
				const result = await runHook(
					{
						hook_event_name: "PreToolUse",
						session_id: "fault-agent",
						tool_name: "Write",
						tool_input: { file_path: filePath },
					},
					{
						AGENT_HUB_URL: url,
						...(failClosed ? { AGENT_HUB_FAIL_CLOSED: "true" } : {}),
					},
				);
				expect(result.status, `${variant.name} failClosed=${failClosed}`).toBe(0);
				const newRequests = requests.slice(start);
				if (failClosed) {
					const denied = parseHookOutput(result.stdout);
					expect(
						denied?.hookSpecificOutput?.permissionDecision,
						variant.name,
					).toBe("deny");
				} else {
					expect(result.stdout.trim(), variant.name).toBe("");
					expect(result.stderr, variant.name).toMatch(
						/Agent Hub check failed: HTTP 500/,
					);
				}
				expect(
					newRequests.filter((r) => r.pathname === "/api/hub/check"),
					variant.name,
				).toHaveLength(1);
				const telemetryRequests = newRequests.filter(
					(r) => r.pathname === "/api/hub/hook-telemetry",
				);
				expect(telemetryRequests, variant.name).toHaveLength(1);
				const telemetry = telemetryPayload(telemetryRequests[0]);
				expect(telemetry.event, variant.name).toBe("PreToolUse");
				expect(telemetry.hookFailure, variant.name).toEqual({
					mode: failClosed ? "fail_closed" : "fail_open",
					reason: "http_500",
				});
				expect(Number(telemetry.httpRttMs)).toBeGreaterThanOrEqual(0);
				expect(Number(telemetry.clientTotalMs)).toBeGreaterThanOrEqual(
					Number(telemetry.httpRttMs),
				);
			}
		}
	});
});

describe("QA-11 malformed and partial responses", () => {
	it("handles truncated JSON 200 responses with invalid_json telemetry", async () => {
		const filePath = join(makeTempDir(), "truncated.ts");
		const { url, requests } = await startFaultServer((_request, url) => {
			if (url.pathname === "/api/hub/check") {
				return new Response('{"decision":"allow"', {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.pathname === "/api/hub/hook-telemetry") {
				return jsonResponse({ success: true, data: { recorded: 1 } });
			}
			return jsonResponse({ success: false, error: "Not found" }, 404);
		});
		for (const failClosed of [false, true]) {
			const start = requests.length;
			const result = await runHook(
				{
					hook_event_name: "PreToolUse",
					session_id: "fault-agent",
					tool_name: "Edit",
					tool_input: { file_path: filePath },
				},
				{
					AGENT_HUB_URL: url,
					...(failClosed ? { AGENT_HUB_FAIL_CLOSED: "true" } : {}),
				},
			);
			expect(result.status, `failClosed=${failClosed}`).toBe(0);
			const newRequests = requests.slice(start);
			if (failClosed) {
				const denied = parseHookOutput(result.stdout);
				expect(denied?.hookSpecificOutput?.permissionDecision).toBe("deny");
				expect(
					denied?.hookSpecificOutput?.permissionDecisionReason ?? "",
				).toMatch(/Invalid Agent Hub check response|fail-closed/i);
			} else {
				expect(result.stdout.trim()).toBe("");
				expect(result.stderr).toMatch(/Invalid Agent Hub check response/);
			}
			const telemetryRequests = newRequests.filter(
				(r) => r.pathname === "/api/hub/hook-telemetry",
			);
			expect(telemetryRequests).toHaveLength(1);
			const telemetry = telemetryPayload(telemetryRequests[0]);
			expect(telemetry.hookFailure).toEqual({
				mode: failClosed ? "fail_closed" : "fail_open",
				reason: "invalid_json",
			});
		}
	});

	it("rejects JSON bodies without a valid decision as invalid_response and honors fail-closed", async () => {
		const filePath = join(makeTempDir(), "partial.ts");
		let responseBody: Record<string, unknown> = {};
		const { url, requests } = await startFaultServer((_request, url) => {
			if (url.pathname === "/api/hub/check") {
				return jsonResponse(responseBody);
			}
			if (url.pathname === "/api/hub/hook-telemetry") {
				return jsonResponse({ success: true, data: { recorded: 1 } });
			}
			return jsonResponse({ success: false, error: "Not found" }, 404);
		});
		for (const body of [{}, { data: null }, { decision: "unexpected" }]) {
			responseBody = body;
			for (const failClosed of [false, true]) {
				const start = requests.length;
				const result = await runHook(
					{
						hook_event_name: "PreToolUse",
						session_id: "fault-agent",
						tool_name: "Edit",
						tool_input: { file_path: filePath },
					},
					{
						AGENT_HUB_URL: url,
						...(failClosed ? { AGENT_HUB_FAIL_CLOSED: "true" } : {}),
					},
				);
				expect(result.status, JSON.stringify(body)).toBe(0);
				if (failClosed) {
					const denied = parseHookOutput(result.stdout);
					expect(denied?.hookSpecificOutput?.hookEventName).toBe(
						"PreToolUse",
					);
					expect(denied?.hookSpecificOutput?.permissionDecision).toBe(
						"deny",
					);
					expect(
						denied?.hookSpecificOutput?.permissionDecisionReason ?? "",
					).toMatch(/fail-closed.*Invalid Agent Hub check decision/i);
				} else {
					expect(result.stdout.trim()).toBe("");
					expect(result.stderr).toMatch(
						/Agent Hub unavailable \(fail-open\).*Invalid Agent Hub check decision/i,
					);
				}
				const newRequests = requests.slice(start);
				expect(
					newRequests.filter((r) => r.pathname === "/api/hub/check"),
				).toHaveLength(1);
				const telemetryRequests = newRequests.filter(
					(r) => r.pathname === "/api/hub/hook-telemetry",
				);
				expect(telemetryRequests).toHaveLength(1);
				const telemetry = telemetryPayload(telemetryRequests[0]);
				expect(telemetry.hookFailure).toEqual({
					mode: failClosed ? "fail_closed" : "fail_open",
					reason: "invalid_response",
				});
			}
		}
	});

	it("keeps PostToolUse fail-open for timeout, HTTP 500, and invalid JSON responses", async () => {
		const root = makeTempDir();
		const filePath = write(root, "post.ts", "after edit\n");
		const expectedHash = sha256("after edit\n");
		let mode: "timeout" | "http500" | "invalidJson" = "timeout";
		const { url, requests } = await startFaultServer((_request, url) => {
			if (url.pathname === "/api/hub/report-write") {
				if (mode === "timeout") {
					return new Promise<Response>(() => {});
				}
				if (mode === "http500") {
					return jsonResponse({ error: "server exploded" }, 500);
				}
				return new Response('{"success":true,"data":', {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			if (url.pathname === "/api/hub/hook-telemetry") {
				return jsonResponse({ success: true, data: { recorded: 1 } });
			}
			return jsonResponse({ success: false, error: "Not found" }, 404);
		});

		const payload = {
			hook_event_name: "PostToolUse",
			session_id: "post-agent",
			tool_name: "Edit",
			tool_input: { file_path: filePath },
		};
		mode = "timeout";
		const timeoutResult = await runHook(payload, {
			AGENT_HUB_URL: url,
			AGENT_HUB_TIMEOUT_MS: "250",
		});
		expect(timeoutResult.status).toBe(0);
		expect(timeoutResult.stdout.trim()).toBe("");
		expect(timeoutResult.stderr).toMatch(
			/Agent Hub unavailable \(fail-open\).*report-write|report-write/i,
		);

		mode = "http500";
		const start500 = requests.length;
		const http500Result = await runHook(payload, { AGENT_HUB_URL: url });
		expect(http500Result.status).toBe(0);
		expect(http500Result.stdout.trim()).toBe("");
		expect(http500Result.stderr).toMatch(
			/Agent Hub report-write failed \(fail-open\).*HTTP 500/i,
		);
		const new500 = requests.slice(start500);
		const report500 = new500.find((r) => r.pathname === "/api/hub/report-write");
		expect(report500).toBeDefined();
		expect(
			JSON.parse(report500?.bodyText ?? "{}") as Record<string, unknown>,
		).toMatchObject({ contentHash: expectedHash, agentId: "post-agent" });
		const telemetry500 = new500.filter(
			(r) => r.pathname === "/api/hub/hook-telemetry",
		);
		expect(telemetry500).toHaveLength(1);
		expect(telemetryPayload(telemetry500[0]).hookFailure).toEqual({
			mode: "fail_open",
			reason: "http_500",
		});

		mode = "invalidJson";
		const startInvalid = requests.length;
		const invalidResult = await runHook(payload, { AGENT_HUB_URL: url });
		expect(invalidResult.status).toBe(0);
		expect(invalidResult.stdout.trim()).toBe("");
		const invalidRequests = requests.slice(startInvalid);
		expect(
			invalidRequests.some((r) => r.pathname === "/api/hub/report-write"),
		).toBe(true);
	});
});

describe("QA-11 malformed stdin payloads", () => {
	it("exits zero without crashing for empty or invalid JSON stdin", async () => {
		const { url, requests } = await startFaultServer(() =>
			jsonResponse({ success: true, data: {} }),
		);
		for (const input of ["", "   ", "not-json", "{", "[]", "null", "42"]) {
			const result = await runProcess(process.execPath, [HOOK_PATH], {
				input,
				env: cleanEnv({ AGENT_HUB_URL: url }),
			});
			expect(result.status, JSON.stringify(input)).toBe(0);
			expect(result.stdout.trim(), JSON.stringify(input)).toBe("");
		}
		const cliEvent = await runProcess(
			process.execPath,
			[HOOK_PATH, "--event", "PreToolUse"],
			{
				input: "",
				env: cleanEnv({ AGENT_HUB_URL: url }),
			},
		);
		expect(cliEvent.status).toBe(0);
		expect(cliEvent.stdout.trim()).toBe("");
		expect(requests).toEqual([]);
	});
});

describe("QA-11 pre-commit batching and fail-open", () => {
	it(
		"batches 220 staged files into exactly one telemetry request, blocks an enforce holder, and fails open offline",
		async () => {
			const env = await makeEnv();
			const gitRoot = await initGitRepo();
			const stagedPaths: string[] = [];
			for (let index = 0; index < 220; index += 1) {
				const dirIndex = index % 10;
				const relPath = `src-${String(dirIndex).padStart(2, "0")}/file-${String(index).padStart(3, "0")}.ts`;
				write(gitRoot, relPath, `export const value = ${index};\n`);
				stagedPaths.push(relPath);
			}
			const add = await runProcess("git", ["add", "-A", "--", "."], {
				cwd: gitRoot,
				env: cleanEnv({}),
			});
			expect(add.status).toBe(0);
			const space = env.mirror.registerAndScanSpace({
				identifier: "precommit-space",
				rootPath: gitRoot,
				mode: "advisory",
				autoWatch: false,
			}).space;
			expect(
				env.pathIndex
					.listIndexedPaths(space.tableId)
					.filter((node) => node.kind === "file"),
			).toHaveLength(220);
			const { url, captured } = await startHubServer(depsFor(env));

			const advisoryStart = captured.length;
			const advisoryStarted = Date.now();
			const advisory = await runProcess(
				process.execPath,
				[PRE_COMMIT_PATH],
				{
					cwd: gitRoot,
					env: cleanEnv({
						AGENT_HUB_URL: url,
						AGENT_HUB_ID: "commit-agent",
					}),
				},
			);
			const advisoryDuration = Date.now() - advisoryStarted;
			expect(advisory.status).toBe(0);
			expect(advisoryDuration).toBeLessThan(15_000);
			expect(advisory.stderr).toBe("");
			const advisoryRequests = captured.slice(advisoryStart);
			expect(
				advisoryRequests.filter((r) => r.pathname === "/api/hub/check"),
			).toHaveLength(220);
			const advisoryTelemetry = advisoryRequests.filter(
				(r) => r.pathname === "/api/hub/hook-telemetry",
			);
			expect(advisoryTelemetry).toHaveLength(1);
			const payload = JSON.parse(
				advisoryTelemetry[0]?.bodyText ?? "{}",
			) as { samples?: Array<Record<string, unknown>> };
			expect(payload.samples).toHaveLength(220);
			for (const sample of payload.samples ?? []) {
				expect(sample.event).toBe("pre-commit");
				expect(typeof sample.httpRttMs).toBe("number");
				expect(Number(sample.httpRttMs)).toBeGreaterThanOrEqual(0);
				expect(typeof sample.clientTotalMs).toBe("number");
				expect(Number(sample.clientTotalMs)).toBeGreaterThanOrEqual(0);
			}

			const holderPath = stagedPaths[137] ?? "src-07/file-137.ts";
			env.pathIndex.updateSpaceSettings(space.identifier, {
				mode: "enforce",
			});
			const holderClaim = env.occupancy.claim({
				space,
				paths: [holderPath],
				agentId: "holder-enforce",
				notice: "holding staged file",
			});
			expect(holderClaim.claims).toHaveLength(1);
			const enforceStarted = Date.now();
			const enforce = await runProcess(
				process.execPath,
				[PRE_COMMIT_PATH],
				{
					cwd: gitRoot,
					env: cleanEnv({
						AGENT_HUB_URL: url,
						AGENT_HUB_ID: "commit-agent",
					}),
				},
			);
			expect(Date.now() - enforceStarted).toBeLessThan(15_000);
			expect(enforce.status).toBe(1);
			expect(enforce.stderr).toContain(holderPath);
			expect(enforce.stderr).toContain("holder-enforce");
			expect(enforce.stderr).toContain("holding staged file");

			const offlineTemporary = await startFetchHttpServer({
				port: 0,
				hostname: "127.0.0.1",
				fetch: () => new Response("unused"),
			});
			const offlinePort = offlineTemporary.port;
			await offlineTemporary.stop();
			const offlineStarted = Date.now();
			const offline = await runProcess(
				process.execPath,
				[PRE_COMMIT_PATH],
				{
					cwd: gitRoot,
					env: cleanEnv({
						AGENT_HUB_URL: `http://127.0.0.1:${offlinePort}`,
						AGENT_HUB_ID: "commit-agent",
						AGENT_HUB_TIMEOUT_MS: "250",
					}),
				},
			);
			expect(Date.now() - offlineStarted).toBeLessThan(15_000);
			expect(offline.status).toBe(0);
			expect(offline.stderr).toMatch(
				/Agent Hub unavailable \(fail-open\)/i,
			);
			expect(offline.stderr).toContain("src-00/file-000.ts");
		},
		60_000,
	);
});

describe("R-03 pre-commit auth and malformed response handling", () => {
	it("denies HTTP 401/scoped denials, warns on array 200 responses, and fails open on 404 SPACE_NOT_FOUND", async () => {
		let mode: "unauthorized" | "array" | "scoped_denial" | "space_not_found" =
			"unauthorized";
		const { url, requests } = await startFaultServer((_request, url) => {
			if (url.pathname === "/api/hub/check") {
				if (mode === "unauthorized") {
					return jsonResponse(
						{
							success: false,
							error: "Authentication required",
							code: "authentication_required",
						},
						401,
					);
				}
				if (mode === "array") {
					return jsonResponse([]);
				}
				if (mode === "scoped_denial") {
					return jsonResponse(
						{ success: false, error: "Not found", code: "not_found" },
						404,
					);
				}
				return jsonResponse(
					{
						success: false,
						error: "Hub space not found: '/tmp/outside'",
						code: "SPACE_NOT_FOUND",
					},
					404,
				);
			}
			if (url.pathname === "/api/hub/hook-telemetry") {
				return jsonResponse({ success: true, data: { recorded: 1 } });
			}
			return jsonResponse({ success: false, error: "Not found" }, 404);
		});
		const gitRoot = await initGitRepo();
		write(gitRoot, "src/file.ts", "export const value = 1;\n");
		const add = await runProcess("git", ["add", "-A", "--", "."], {
			cwd: gitRoot,
			env: cleanEnv({}),
		});
		expect(add.status).toBe(0);
		const runPreCommit = () =>
			runProcess(process.execPath, [PRE_COMMIT_PATH], {
				cwd: gitRoot,
				env: cleanEnv({
					AGENT_HUB_URL: url,
					AGENT_HUB_ID: "commit-agent",
				}),
			});

		mode = "unauthorized";
		const unauthorized = await runPreCommit();
		expect(unauthorized.status).toBe(1);
		expect(unauthorized.stderr).toContain("DENY");
		expect(unauthorized.stderr).toContain("HTTP 401");
		expect(unauthorized.stderr).toContain("authentication_required");

		mode = "scoped_denial";
		const scopedDenial = await runPreCommit();
		expect(scopedDenial.status).toBe(1);
		expect(scopedDenial.stderr).toContain("DENY");
		expect(scopedDenial.stderr).toContain("HTTP 404");
		expect(scopedDenial.stderr).toContain("not_found");

		mode = "array";
		const arrayStart = requests.length;
		const arrayResponse = await runPreCommit();
		expect(arrayResponse.status).toBe(0);
		expect(arrayResponse.stderr).toContain(
			"Invalid Agent Hub check response",
		);
		expect(
			requests
				.slice(arrayStart)
				.filter((request) => request.pathname === "/api/hub/check"),
		).toHaveLength(1);

		mode = "space_not_found";
		const spaceNotFound = await runPreCommit();
		expect(spaceNotFound.status).toBe(0);
		expect(spaceNotFound.stderr).toContain("HTTP 404");
		expect(spaceNotFound.stderr).toContain("SPACE_NOT_FOUND");
	});
});
