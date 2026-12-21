/**
 * QA-10: Agent Hub security, containment, boundary, and authorization suite.
 * Exercises real filesystem paths/symlinks, real HTTP routes, AccessControl,
 * and real hook subprocesses without mocking judgment logic.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	ftruncateSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	normalizeRelativePath,
	PathOutsideSpaceError,
	relativeFromRoot,
} from "@/application/hub/PathNormalization.js";
import type {
	HubSpaceRecord,
	PathIndexService,
} from "@/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "@/application/hub/PathOccupancyService.js";
import {
	resolveCanonicalRoot,
	resolveContainedPath,
	SpaceMirror,
} from "@/application/hub/SpaceMirror.js";
import { WriteReportService } from "@/application/hub/WriteReportService.js";
import {
	AccessControl,
	authorizeExternalRequest,
} from "@/application/security/AccessControl.js";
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
import { handleOpsOrStudioRoute } from "@/presentation/http/observability/OpsRoutes.js";
import {
	type HubRouteDependencies,
	handleHubRoute,
} from "@/presentation/http/routes/HubRoutes.js";

const HOOK_PATH = join(process.cwd(), "bin/agent-hub-hook");
const DEFAULT_HASH_LIMIT = 16 * 1024 * 1024;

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

interface JsonResult {
	status: number;
	body: Record<string, unknown>;
}

interface ProcessResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

function makeTempDir(prefix = "agent-hub-security-"): string {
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

function createSparseFile(root: string, rel: string, size: number): string {
	const abs = join(root, rel);
	mkdirSync(join(abs, ".."), { recursive: true });
	const fd = openSync(abs, "w");
	try {
		ftruncateSync(fd, size);
	} finally {
		closeSync(fd);
	}
	return abs;
}

function sha256Buffer(buffer: Buffer): string {
	return createHash("sha256").update(buffer).digest("hex");
}

function sha256Text(content: string): string {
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
		env?: NodeJS.ProcessEnv;
	} = {},
): Promise<ProcessResult> {
	return new Promise((resolveResult, rejectResult) => {
		const child = spawn(command, [...args], {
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
): Promise<ProcessResult> {
	return await runProcess(process.execPath, [HOOK_PATH], {
		input: JSON.stringify(payload),
		env: cleanEnv({ AGENT_HUB_TIMEOUT_MS: "2500", ...env }),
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

function registerSpace(
	env: TestEnv,
	root: string,
	identifier = "security-space",
): HubSpaceRecord {
	return env.mirror.registerAndScanSpace({
		identifier,
		rootPath: root,
		autoWatch: false,
	}).space;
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

async function startHubServer(options: {
	deps: HubRouteDependencies;
	accessControl?: AccessControl;
	metrics?: MetricsRegistry;
	captured?: CapturedRequest[];
}): Promise<{ url: string; server: FetchHttpServer; captured: CapturedRequest[] }> {
	const captured = options.captured ?? [];
	const metrics = options.metrics ?? new MetricsRegistry();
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
			if (options.accessControl) {
				const decision = await authorizeExternalRequest(
					options.accessControl,
					request,
				);
				if (!decision.allowed) {
					return options.accessControl.responseFor(decision);
				}
			}
			const studioResponse = handleOpsOrStudioRoute(
				request,
				url,
				metrics,
				options.accessControl,
			);
			if (studioResponse) return studioResponse;
			const hubResponse = await handleHubRoute(request, url, options.deps);
			if (hubResponse) return hubResponse;
			return new Response(
				JSON.stringify({ success: false, error: "Not found" }),
				{
					status: 404,
					headers: { "Content-Type": "application/json" },
				},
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

async function apiRequest(
	baseUrl: string,
	method: string,
	path: string,
	options: { token?: string; body?: unknown } = {},
): Promise<JsonResult> {
	const headers: Record<string, string> = {};
	if (options.token) headers.Authorization = `Bearer ${options.token}`;
	if (options.body !== undefined) {
		headers["Content-Type"] = "application/json";
	}
	const response = await fetch(`${baseUrl}${path}`, {
		method,
		headers,
		...(options.body !== undefined
			? { body: JSON.stringify(options.body) }
			: {}),
	});
	const text = await response.text();
	let parsed: Record<string, unknown> = {};
	try {
		const value = text ? (JSON.parse(text) as unknown) : {};
		if (value !== null && typeof value === "object" && !Array.isArray(value)) {
			parsed = value as Record<string, unknown>;
		}
	} catch {
		parsed = {};
	}
	return { status: response.status, body: parsed };
}

function expectDenied(result: JsonResult, exactStatus?: number): void {
	if (exactStatus !== undefined) {
		expect(result.status).toBe(exactStatus);
	} else {
		// Table-scoped resources are concealed as 404 by AccessControl while
		// role/global-scope denials return 403.
		expect([403, 404]).toContain(result.status);
	}
	expect(result.body.success).not.toBe(true);
	expect(result.body.data).toBeUndefined();
	expect(String(result.body.error ?? "").toLowerCase()).toMatch(
		/forbidden|not[ _]found|authentication_required|invalid_credentials/,
	);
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

describe("QA-10 path traversal and containment", () => {
	it("normalizes safe paths and rejects escapes, absolutes, null bytes, and whitespace-wrapped escapes", () => {
		expect(normalizeRelativePath("")).toBe("");
		expect(normalizeRelativePath(".")).toBe("");
		expect(normalizeRelativePath("src\\auth\\login.ts")).toBe(
			"src/auth/login.ts",
		);
		expect(normalizeRelativePath("src/./auth/../index.ts")).toBe(
			"src/index.ts",
		);
		expect(normalizeRelativePath("한글/파일 이름.txt")).toBe(
			"한글/파일 이름.txt",
		);
		expect(normalizeRelativePath("caf\u00e9.txt")).toBe("caf\u00e9.txt");
		expect(normalizeRelativePath("cafe\u0301.txt")).toBe("cafe\u0301.txt");

		for (const raw of [
			"../outside",
			"a/../../outside",
			"/etc/passwd",
			"C:\\Windows\\system32",
			"C:/foo",
			"..\\..\\etc",
			"\\\\server\\share\\x",
			" /etc/passwd ",
			" ../outside ",
			"  C:\\foo  ",
		]) {
			expect(
				() => normalizeRelativePath(raw),
				JSON.stringify(raw),
			).toThrowError(PathOutsideSpaceError);
		}
		expect(() => normalizeRelativePath("a\u0000b")).toThrowError();
		// A literal percent-encoded segment is not decoded by the normalizer.
		expect(normalizeRelativePath("%2e%2e%2fetc")).toBe("%2e%2e%2fetc");
		expect(normalizeRelativePath("%252e%252e%252fetc")).toBe(
			"%252e%252e%252fetc",
		);
		// Outer whitespace on an otherwise literal relative name stays literal.
		expect(normalizeRelativePath(" spaced name.txt ")).toBe(
			" spaced name.txt ",
		);

		const root = makeTempDir();
		const canonicalRoot = resolveCanonicalRoot(root);
		const sibling = `${canonicalRoot}-sibling`;
		expect(relativeFromRoot(canonicalRoot, join(canonicalRoot, "a/b.ts"))).toBe(
			"a/b.ts",
		);
		expect(() => relativeFromRoot(canonicalRoot, join(sibling, "a.ts"))).toThrowError(
			PathOutsideSpaceError,
		);
		expect(() => resolveContainedPath(canonicalRoot, "../escape")).toThrowError(
			PathOutsideSpaceError,
		);
		expect(() =>
			resolveContainedPath(canonicalRoot, "/etc/passwd"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			resolveContainedPath(canonicalRoot, join(sibling, "a.ts")),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			resolveContainedPath(canonicalRoot, " /etc/passwd "),
		).toThrowError(PathOutsideSpaceError);
		const literal = resolveContainedPath(
			canonicalRoot,
			"%2e%2e%2fetc/passwd",
		);
		expect(literal.startsWith(`${canonicalRoot}${sep}`)).toBe(true);
	});

	it("rejects traversal variants across HubRoutes with 400 and never escapes the space root", async () => {
		const env = await makeEnv();
		const base = makeTempDir();
		const rootA = join(base, "space-a");
		const rootB = join(base, "space-ab");
		mkdirSync(rootA, { recursive: true });
		mkdirSync(rootB, { recursive: true });
		write(rootA, "inside.txt", "inside-a");
		write(rootA, "src/app.ts", "app");
		const outsideFile = write(rootB, "secret.txt", "sibling-secret");
		const space = registerSpace(env, rootA, "space-a");
		const canonicalRootA = resolveCanonicalRoot(rootA);
		const { url } = await startHubServer({ deps: depsFor(env) });

		const queryVariants: Array<{
			name: string;
			query: string;
			code: "PATH_OUTSIDE_SPACE" | "VALIDATION_ERROR";
		}> = [
			{
				name: "raw dot-dot",
				query: "..%2Fspace-ab%2Fsecret.txt",
				code: "PATH_OUTSIDE_SPACE",
			},
			{
				name: "URL-encoded slash",
				query: "%2e%2e%2fspace-ab%2fsecret.txt",
				code: "PATH_OUTSIDE_SPACE",
			},
			{
				name: "URL-encoded backslash",
				query: "%2E%2E%5Cspace-ab%5Csecret.txt",
				code: "PATH_OUTSIDE_SPACE",
			},
			{
				name: "mixed separators",
				query: encodeURIComponent("..\\space-ab/secret.txt"),
				code: "PATH_OUTSIDE_SPACE",
			},
			{
				name: "NUL byte",
				query: "inside%00.txt",
				code: "VALIDATION_ERROR",
			},
			{
				name: "absolute POSIX",
				query: encodeURIComponent("/etc/passwd"),
				code: "PATH_OUTSIDE_SPACE",
			},
			{
				name: "absolute Windows drive",
				query: encodeURIComponent("C:\\foo\\bar"),
				code: "PATH_OUTSIDE_SPACE",
			},
			{
				name: "whitespace-wrapped absolute",
				query: encodeURIComponent(" /etc/passwd "),
				code: "PATH_OUTSIDE_SPACE",
			},
			{
				name: "whitespace-wrapped traversal",
				query: encodeURIComponent(" ../space-ab/secret.txt "),
				code: "PATH_OUTSIDE_SPACE",
			},
			{
				name: "sibling absolute prefix trap",
				query: encodeURIComponent(outsideFile),
				code: "PATH_OUTSIDE_SPACE",
			},
		];

		for (const variant of queryVariants) {
			const tree = await fetch(
				`${url}/api/hub/tree?space=space-a&path=${variant.query}`,
			);
			const treeBody = (await tree.json()) as Record<string, unknown>;
			expect(tree.status, variant.name).toBe(400);
			expect(treeBody.code, variant.name).toBe(variant.code);
			expect(JSON.stringify(treeBody), variant.name).not.toContain(
				"sibling-secret",
			);
			const check = await apiRequest(url, "POST", "/api/hub/check", {
				body: {
					space: "space-a",
					path: decodeVariantPath(variant.query),
					agentId: "agent-security",
					op: "write",
				},
			});
			expect(check.status, `check ${variant.name}`).toBe(400);
			expect(check.body.code, `check ${variant.name}`).toBe(variant.code);
		}

		// Double-encoded traversal is not decoded twice: it remains a literal
		// path inside the space and never resolves to the sibling secret.
		const doubleEncoded = await fetch(
			`${url}/api/hub/tree?space=space-a&path=%252e%252e%252fspace-ab%252fsecret.txt`,
		);
		const doubleBody = (await doubleEncoded.json()) as Record<string, unknown>;
		expect([400, 404]).toContain(doubleEncoded.status);
		expect(JSON.stringify(doubleBody)).not.toContain("sibling-secret");
		const doubleContained = resolveContainedPath(
			canonicalRootA,
			"%2e%2e%2fspace-ab%2fsecret.txt",
		);
		expect(doubleContained.startsWith(`${canonicalRootA}${sep}`)).toBe(true);

		for (const rawPath of [
			"../space-ab/secret.txt",
			"/etc/passwd",
			"C:\\foo\\bar",
			"..\\space-ab\\secret",
			"a\u0000b",
			" ../space-ab/secret.txt ",
			" /etc/passwd ",
		]) {
			const claimed = await apiRequest(url, "POST", "/api/hub/claim", {
				body: {
					space: "space-a",
					paths: [rawPath],
					agentId: "agent-security",
				},
			});
			expect(claimed.status, JSON.stringify(rawPath)).toBe(400);
			expect(
				["PATH_OUTSIDE_SPACE", "VALIDATION_ERROR"],
				JSON.stringify(rawPath),
			).toContain(claimed.body.code);
			const context = await apiRequest(
				url,
				"GET",
				`/api/hub/context?space=space-a&path=${encodeURIComponent(rawPath)}`,
			);
			expect(context.status, `context ${JSON.stringify(rawPath)}`).toBe(400);
			const anchors = await apiRequest(
				url,
				"GET",
				`/api/hub/anchors?space=space-a&path=${encodeURIComponent(rawPath)}`,
			);
			expect(anchors.status, `anchors ${JSON.stringify(rawPath)}`).toBe(400);
		}

		const siblingCheck = await apiRequest(url, "POST", "/api/hub/check", {
			body: {
				space: "space-a",
				absPath: outsideFile,
				agentId: "agent-security",
				op: "write",
			},
		});
		expect(siblingCheck.status).toBe(400);
		expect(siblingCheck.body.code).toBe("PATH_OUTSIDE_SPACE");
		const siblingNoSpace = await apiRequest(url, "POST", "/api/hub/check", {
			body: {
				absPath: outsideFile,
				agentId: "agent-security",
				op: "write",
			},
		});
		expect(siblingNoSpace.status).toBe(404);
		expect(siblingNoSpace.body.code).toBe("SPACE_NOT_FOUND");

		const indexedPaths = env.pathIndex
			.listIndexedPaths(space.tableId)
			.map((node) => node.path);
		expect(indexedPaths).toContain("inside.txt");
		expect(indexedPaths.some((path) => path.includes("secret"))).toBe(false);
		expect(indexedPaths.some((path) => path.includes("passwd"))).toBe(false);
		expect(readFileSync(outsideFile, "utf8")).toBe("sibling-secret");
	});

	it("keeps NFC/NFD Unicode names, non-ASCII directories, and combining marks consistent", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const nfcName = "caf\u00e9.txt";
		const nfdName = "cafe\u0301.txt";
		write(root, nfcName, "nfc-content");
		write(root, nfdName, "nfd-content");
		const nfdDir = "re\u0301sume\u0301";
		const nfdFileName = "note\u0301.md";
		write(root, `${nfdDir}/${nfdFileName}`, "# nested unicode\n");
		write(root, "한글/파일 이름.txt", "unicode path");

		const rootEntries = readdirSync(root);
		const cafeEntries = rootEntries.filter(
			(entry) => entry === nfcName || entry === nfdName,
		);
		expect(cafeEntries.length).toBeGreaterThanOrEqual(1);
		expect(cafeEntries.length).toBeLessThanOrEqual(2);
		const cafeHashes = new Map<string, string>();
		for (const entry of cafeEntries) {
			cafeHashes.set(entry, sha256Text(readFileSync(join(root, entry), "utf8")));
		}
		const actualNfdDir = readdirSync(root).find(
			(entry) => entry === nfdDir || entry === "r\u00e9sum\u00e9",
		);
		expect(actualNfdDir).toBeDefined();
		const nestedDirEntries = readdirSync(join(root, actualNfdDir ?? ""));
		const actualNestedFileName = nestedDirEntries.find(
			(entry) => entry === nfdFileName || entry === "not\u00e9.md",
		);
		expect(actualNestedFileName).toBeDefined();

		const space = registerSpace(env, root, "unicode-space");
		const canonicalRoot = resolveCanonicalRoot(root);
		const indexed = env.pathIndex.listIndexedPaths(space.tableId);
		expect(indexed.some((node) => node.path === "한글/파일 이름.txt")).toBe(true);
		expect(
			indexed.filter((node) => node.kind === "file"),
		).toHaveLength(cafeEntries.length + 2);
		expect(
			indexed.every((node) => normalizeRelativePath(node.path) === node.path),
		).toBe(true);
		expect(normalizeRelativePath(nfcName)).not.toBe(
			normalizeRelativePath(nfdName),
		);

		const { url } = await startHubServer({ deps: depsFor(env) });
		const expectedPaths = new Map<string, string>([
			...cafeEntries.map(
				(entry) => [entry, cafeHashes.get(entry) ?? ""] as const,
			),
			[
				`${actualNfdDir ?? nfdDir}/${actualNestedFileName ?? nfdFileName}`,
				sha256Text("# nested unicode\n"),
			],
			["한글/파일 이름.txt", sha256Text("unicode path")],
		]);
		for (const [relPath, expectedHash] of expectedPaths) {
			const node = env.pathIndex.getNodeByPath(space.tableId, relPath);
			expect(node, relPath).toMatchObject({
				path: relPath,
				contentHash: expectedHash,
			});
			expect(
				env.mirror.resolveValidatedTreePath(space.identifier, relPath),
			).toBe(join(canonicalRoot, ...relPath.split("/")));
			const tree = await apiRequest(
				url,
				"GET",
				`/api/hub/tree?space=${encodeURIComponent(space.identifier)}&path=${encodeURIComponent(relPath)}`,
			);
			expect(tree.status, relPath).toBe(200);
			const data = tree.body.data as {
				root: { path: string; contentHash: string };
			};
			expect(data.root).toMatchObject({
				path: relPath,
				contentHash: expectedHash,
			});
		}

		if (cafeEntries.length === 1 && (nfcName !== nfdName)) {
			const alternateName = cafeEntries[0] === nfcName ? nfdName : nfcName;
			const alternate = await apiRequest(
				url,
				"GET",
				`/api/hub/tree?space=${encodeURIComponent(space.identifier)}&path=${encodeURIComponent(alternateName)}`,
			);
			expect([200, 404]).toContain(alternate.status);
		}
		expect(() =>
			resolveContainedPath(canonicalRoot, `../${nfcName}`),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			resolveContainedPath(canonicalRoot, `../${nfdDir}/${nfdFileName}`),
		).toThrowError(PathOutsideSpaceError);
		const unicodeEscape = await apiRequest(
			url,
			"GET",
			`/api/hub/tree?space=${encodeURIComponent(space.identifier)}&path=${encodeURIComponent(`../한글/파일 이름.txt`)}`,
		);
		expect(unicodeEscape.status).toBe(400);
		expect(unicodeEscape.body.code).toBe("PATH_OUTSIDE_SPACE");
	});

	it("skips escaping, chained, circular, and broken symlinks during scan and rejects them with PATH_OUTSIDE_SPACE", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const outside = makeTempDir();
		const outsideFile = write(outside, "secret.txt", "outside-secret");
		write(root, "inside.txt", "inside");
		write(root, "real-dir/inner.txt", "inner");
		symlinkSync(outsideFile, join(root, "escape-file.txt"));
		symlinkSync(outside, join(root, "escape-dir"));
		symlinkSync(join(root, "chain-b"), join(root, "chain-a"));
		symlinkSync(outside, join(root, "chain-b"));
		symlinkSync(join(root, "loop-b"), join(root, "loop-a"));
		symlinkSync(join(root, "loop-a"), join(root, "loop-b"));
		symlinkSync(join(root, "missing-target.txt"), join(root, "broken-link"));
		symlinkSync(join(root, "escape-dir"), join(root, "nested-link"));

		const startedAt = Date.now();
		const space = registerSpace(env, root, "symlink-space");
		expect(Date.now() - startedAt).toBeLessThan(5_000);

		const indexedPaths = env.pathIndex
			.listIndexedPaths(space.tableId)
			.map((node) => node.path);
		expect(indexedPaths).toEqual(
			expect.arrayContaining(["", "inside.txt", "real-dir", "real-dir/inner.txt"]),
		);
		for (const forbidden of [
			"escape-file.txt",
			"escape-dir",
			"escape-dir/secret.txt",
			"chain-a",
			"chain-a/secret.txt",
			"loop-a",
			"loop-b",
			"broken-link",
			"nested-link",
			"nested-link/secret.txt",
		]) {
			expect(indexedPaths, forbidden).not.toContain(forbidden);
		}

		const validationPaths = [
			"escape-file.txt",
			"escape-dir/secret.txt",
			"chain-a/secret.txt",
			"nested-link/secret.txt",
			"loop-a",
			"loop-b",
			"broken-link",
		];
		for (const relPath of validationPaths) {
			expect(
				() => env.mirror.resolveValidatedTreePath(space.identifier, relPath),
				relPath,
			).toThrowError(PathOutsideSpaceError);
		}

		const { url } = await startHubServer({ deps: depsFor(env) });
		for (const relPath of validationPaths) {
			const tree = await apiRequest(
				url,
				"GET",
				`/api/hub/tree?space=${encodeURIComponent(space.identifier)}&path=${encodeURIComponent(relPath)}`,
			);
			expect(tree.status, `tree ${relPath}`).toBe(400);
			expect(tree.body.code, `tree ${relPath}`).toBe("PATH_OUTSIDE_SPACE");
			expect(JSON.stringify(tree.body)).not.toContain("outside-secret");
			const check = await apiRequest(url, "POST", "/api/hub/check", {
				body: {
					space: space.identifier,
					path: relPath,
					agentId: "agent-escape",
					op: "write",
				},
			});
			expect(check.status, `check ${relPath}`).toBe(400);
			expect(check.body.code, `check ${relPath}`).toBe("PATH_OUTSIDE_SPACE");
		}
		expect(readFileSync(outsideFile, "utf8")).toBe("outside-secret");
	});

	it("rejects in-root symlink report-write and path queries with PATH_OUTSIDE_SPACE (N-15)", async () => {
		const env = await makeEnv();
		const root = makeTempDir("agent-hub-n15-");
		write(root, "real.md", "# Real\n\nbody");
		mkdirSync(join(root, "real-dir"));
		write(root, "real-dir/inside.md", "# Inside\n\nbody");
		symlinkSync(join(root, "real.md"), join(root, "alias.md"));
		symlinkSync(join(root, "real-dir"), join(root, "alias-dir"));
		const space = registerSpace(env, root, "n15-space");
		const { url } = await startHubServer({ deps: depsFor(env) });

		expect(env.mirror.isSymlinkPath(space, "alias.md")).toBe(true);
		expect(env.mirror.isSymlinkPath(space, "alias-dir/inside.md")).toBe(true);
		expect(env.mirror.isSymlinkPath(space, "real.md")).toBe(false);
		expect(env.mirror.isSymlinkPath(space, "real-dir/inside.md")).toBe(false);

		const byPath = await apiRequest(url, "POST", "/api/hub/report-write", {
			body: {
				space: space.identifier,
				path: "alias.md",
				agentId: "writer-a",
				contentHash: sha256Text("# Real\n\nbody"),
			},
		});
		expect(byPath.status).toBe(400);
		expect(byPath.body.code).toBe("PATH_OUTSIDE_SPACE");
		const byAbsPath = await apiRequest(url, "POST", "/api/hub/report-write", {
			body: {
				absPath: join(root, "alias.md"),
				agentId: "writer-a",
			},
		});
		expect(byAbsPath.status).toBe(400);
		expect(byAbsPath.body.code).toBe("PATH_OUTSIDE_SPACE");
		const nested = await apiRequest(url, "POST", "/api/hub/report-write", {
			body: {
				space: space.identifier,
				path: "alias-dir/inside.md",
				agentId: "writer-a",
			},
		});
		expect(nested.status).toBe(400);
		expect(nested.body.code).toBe("PATH_OUTSIDE_SPACE");
		expect(env.pathIndex.getNodeByPath(space.tableId, "alias.md")).toBeNull();
		expect(
			env.pathIndex.getNodeByPath(space.tableId, "alias-dir/inside.md"),
		).toBeNull();

		const tree = await apiRequest(
			url,
			"GET",
			`/api/hub/tree?space=${encodeURIComponent(space.identifier)}&path=alias.md`,
		);
		expect(tree.status).toBe(400);
		expect(tree.body.code).toBe("PATH_OUTSIDE_SPACE");
	});

	it("rejects escaping paths through the real hook while allowing fail-open and fail-closed modes", async () => {
		const env = await makeEnv();
		const base = makeTempDir();
		const rootA = join(base, "space-a");
		const rootB = join(base, "space-ab");
		mkdirSync(rootA, { recursive: true });
		mkdirSync(rootB, { recursive: true });
		write(rootA, "inside.txt", "inside");
		const outsideFile = write(rootB, "secret.txt", "secret");
		registerSpace(env, rootA, "hook-space");
		const { url } = await startHubServer({ deps: depsFor(env) });

		const open = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "hook-agent",
				tool_name: "Edit",
				tool_input: { file_path: outsideFile },
			},
			{ AGENT_HUB_URL: url },
		);
		expect(open.status).toBe(0);
		expect(open.stdout.trim()).toBe("");
		expect(open.stderr).toMatch(/fail-open|PATH_OUTSIDE_SPACE/i);

		const closed = await runHook(
			{
				hook_event_name: "PreToolUse",
				session_id: "hook-agent",
				tool_name: "Edit",
				tool_input: { file_path: outsideFile },
			},
			{ AGENT_HUB_URL: url, AGENT_HUB_FAIL_CLOSED: "true" },
		);
		expect(closed.status).toBe(0);
		const output = JSON.parse(closed.stdout.trim()) as {
			hookSpecificOutput?: { permissionDecision?: string };
		};
		expect(output.hookSpecificOutput?.permissionDecision).toBe("deny");
	});
});

describe("QA-10 maxHashBytes boundaries", () => {
	it("hashes files at the SpaceMirror boundary and omits hashes above it", async () => {
		const env = await makeEnv();
		const smallRoot = makeTempDir();
		const smallLimit = 8;
		const smallContents = new Map<string, Buffer>([
			["under.bin", Buffer.alloc(smallLimit - 1, 1)],
			["at.bin", Buffer.alloc(smallLimit, 2)],
			["over.bin", Buffer.alloc(smallLimit + 1, 3)],
		]);
		for (const [relPath, buffer] of smallContents) {
			writeFileSync(join(smallRoot, relPath), buffer);
		}
		const smallMirror = new SpaceMirror(env.pathIndex, {
			debounceMs: 10,
			maxHashBytes: smallLimit,
		});
		mirrors.push(smallMirror);
		const smallSpace = smallMirror.registerAndScanSpace({
			identifier: "small-hash-space",
			rootPath: smallRoot,
			autoWatch: false,
		}).space;
		expect(
			env.pathIndex.getNodeByPath(smallSpace.tableId, "under.bin")?.contentHash,
		).toBe(sha256Buffer(smallContents.get("under.bin") ?? Buffer.alloc(0)));
		expect(
			env.pathIndex.getNodeByPath(smallSpace.tableId, "at.bin")?.contentHash,
		).toBe(sha256Buffer(smallContents.get("at.bin") ?? Buffer.alloc(0)));
		expect(
			env.pathIndex.getNodeByPath(smallSpace.tableId, "over.bin")?.contentHash,
		).toBe("");

		const defaultRoot = makeTempDir();
		for (const [name, size] of [
			["under-16m.bin", DEFAULT_HASH_LIMIT - 1],
			["at-16m.bin", DEFAULT_HASH_LIMIT],
			["over-16m.bin", DEFAULT_HASH_LIMIT + 1],
		] as const) {
			createSparseFile(defaultRoot, name, size);
		}
		const defaultMirror = new SpaceMirror(env.pathIndex, { debounceMs: 10 });
		mirrors.push(defaultMirror);
		const defaultSpace = defaultMirror.registerAndScanSpace({
			identifier: "default-hash-space",
			rootPath: defaultRoot,
			autoWatch: false,
		}).space;
		const zeroLimit = sha256Buffer(Buffer.alloc(DEFAULT_HASH_LIMIT));
		const zeroUnder = sha256Buffer(Buffer.alloc(DEFAULT_HASH_LIMIT - 1));
		const underNode = env.pathIndex.getNodeByPath(
			defaultSpace.tableId,
			"under-16m.bin",
		);
		const atNode = env.pathIndex.getNodeByPath(
			defaultSpace.tableId,
			"at-16m.bin",
		);
		const overNode = env.pathIndex.getNodeByPath(
			defaultSpace.tableId,
			"over-16m.bin",
		);
		expect(underNode).toMatchObject({
			size: DEFAULT_HASH_LIMIT - 1,
			contentHash: zeroUnder,
		});
		expect(atNode).toMatchObject({
			size: DEFAULT_HASH_LIMIT,
			contentHash: zeroLimit,
		});
		expect(overNode).toMatchObject({
			size: DEFAULT_HASH_LIMIT + 1,
			contentHash: "",
		});
	});

	it("hashes files up to the hook's 16 MiB limit and omits contentHash above it", async () => {
		const env = await makeEnv();
		const root = makeTempDir();
		const underPath = createSparseFile(
			root,
			"under-16m.bin",
			DEFAULT_HASH_LIMIT - 1,
		);
		const atPath = createSparseFile(root, "at-16m.bin", DEFAULT_HASH_LIMIT);
		const overPath = createSparseFile(
			root,
			"over-16m.bin",
			DEFAULT_HASH_LIMIT + 1,
		);
		const space = registerSpace(env, root, "hook-hash-space");
		const captured: CapturedRequest[] = [];
		const { url } = await startHubServer({
			deps: depsFor(env),
			captured,
		});
		const zeroUnder = sha256Buffer(Buffer.alloc(DEFAULT_HASH_LIMIT - 1));
		const zeroAt = sha256Buffer(Buffer.alloc(DEFAULT_HASH_LIMIT));
		const cases: Array<{
			absPath: string;
			relPath: string;
			expectedHash: string | undefined;
		}> = [
			{ absPath: underPath, relPath: "under-16m.bin", expectedHash: zeroUnder },
			{ absPath: atPath, relPath: "at-16m.bin", expectedHash: zeroAt },
			{ absPath: overPath, relPath: "over-16m.bin", expectedHash: undefined },
		];
		for (const entry of cases) {
			const result = await runHook(
				{
					hook_event_name: "PostToolUse",
					session_id: "hook-hash-agent",
					tool_name: "Write",
					tool_input: { file_path: entry.absPath },
				},
				{ AGENT_HUB_URL: url, AGENT_HUB_TIMEOUT_MS: "5000" },
			);
			expect(result.status, entry.relPath).toBe(0);
			expect(result.stdout.trim(), entry.relPath).toBe("");
			const reportReqs = captured.filter(
				(request) => request.pathname === "/api/hub/report-write",
			);
			const reportReq = reportReqs.at(-1);
			expect(reportReq, entry.relPath).toBeDefined();
			const reportBody = JSON.parse(reportReq?.bodyText ?? "{}") as Record<
				string,
				unknown
			>;
			expect(typeof reportBody.hashMs, entry.relPath).toBe("number");
			const node = env.pathIndex.getNodeByPath(space.tableId, entry.relPath);
			if (entry.expectedHash === undefined) {
				expect(reportBody.contentHash, entry.relPath).toBeUndefined();
				expect(node?.contentHash, entry.relPath).toBe("");
			} else {
				expect(reportBody.contentHash, entry.relPath).toBe(entry.expectedHash);
				expect(node?.contentHash, entry.relPath).toBe(entry.expectedHash);
			}
			expect(node?.lastWriter, entry.relPath).toBe("hook-hash-agent");
		}
	});
});

describe("QA-10 cross-space authorization matrix", () => {
	it("enforces reader/writer/admin scopes, rejects unauthenticated hub calls with 401, and keeps studio anonymous", async () => {
		const env = await makeEnv();
		const rootA = makeTempDir();
		const rootB = makeTempDir();
		const rootC = makeTempDir();
		write(rootA, "a.ts", "space-a-content");
		write(rootB, "b.ts", "space-b-content");
		const control = AccessControl.fromEnvironment({
			NODE_ENV: "production",
			BUN_GRAPH_DB_AUTH_REQUIRED: "true",
			BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
				"admin-token": { id: "admin", role: "admin", tableIds: ["*"] },
				"reader-token": { id: "reader-a", role: "reader", tableIds: ["space-a"] },
				"writer-token": { id: "writer-a", role: "writer", tableIds: ["space-a"] },
			}),
		});
		const captured: CapturedRequest[] = [];
		const { url } = await startHubServer({
			deps: depsFor(env),
			accessControl: control,
			captured,
		});

		const registerA = await apiRequest(url, "POST", "/api/hub/spaces", {
			token: "admin-token",
			body: {
				identifier: "space-a",
				rootPath: rootA,
				autoWatch: false,
			},
		});
		expect(registerA.status).toBe(201);
		const registerB = await apiRequest(url, "POST", "/api/hub/spaces", {
			token: "admin-token",
			body: {
				identifier: "space-b",
				rootPath: rootB,
				autoWatch: false,
			},
		});
		expect(registerB.status).toBe(201);
		const spaceAId = (registerA.body.data as { space?: HubSpaceRecord }).space
			?.tableId;
		expect(spaceAId).toBeTruthy();

		// reader scoped to space-a
		const readerTree = await apiRequest(
			url,
			"GET",
			"/api/hub/tree?space=space-a",
			{ token: "reader-token" },
		);
		expect(readerTree.status).toBe(200);
		expect(readerTree.body.success).toBe(true);
		const readerCheck = await apiRequest(url, "POST", "/api/hub/check", {
			token: "reader-token",
			body: {
				space: "space-a",
				path: "a.ts",
				agentId: "reader-a",
				op: "write",
			},
		});
		expect(readerCheck.status).toBe(200);
		expect((readerCheck.body.data as { decision?: string }).decision).toBe(
			"allow",
		);
		const readerTelemetry = await apiRequest(
			url,
			"POST",
			"/api/hub/hook-telemetry",
			{
				token: "reader-token",
				body: {
					event: "PreToolUse",
					hookLatencyMs: 1,
					httpRttMs: 1,
					clientTotalMs: 2,
				},
			},
		);
		expect(readerTelemetry.status).toBe(200);
		expect(readerTelemetry.body.success).toBe(true);

		expectDenied(
			await apiRequest(url, "GET", "/api/hub/tree?space=space-b", {
				token: "reader-token",
			}),
		);
		expectDenied(
			await apiRequest(url, "POST", "/api/hub/check", {
				token: "reader-token",
				body: {
					space: "space-b",
					path: "b.ts",
					agentId: "reader-a",
					op: "write",
				},
			}),
		);
		expectDenied(
			await apiRequest(url, "POST", "/api/hub/plan", {
				token: "reader-token",
				body: {
					space: "space-b",
					paths: ["b.ts"],
					agentId: "reader-a",
				},
			}),
			403,
		);
		expectDenied(
			await apiRequest(url, "POST", "/api/hub/claim", {
				token: "reader-token",
				body: {
					space: "space-a",
					paths: ["a.ts"],
					agentId: "reader-a",
				},
			}),
			403,
		);
		expectDenied(
			await apiRequest(url, "POST", "/api/hub/spaces", {
				token: "reader-token",
				body: { identifier: "forbidden-space", rootPath: rootC },
			}),
			403,
		);
		expectDenied(
			await apiRequest(url, "PATCH", "/api/hub/spaces/space-a", {
				token: "reader-token",
				body: { requireLease: true },
			}),
			403,
		);

		// writer scoped to space-a
		const writerPlan = await apiRequest(url, "POST", "/api/hub/plan", {
			token: "writer-token",
			body: {
				space: "space-a",
				paths: ["a.ts"],
				agentId: "writer-a",
			},
		});
		expect(writerPlan.status).toBe(200);
		expect(writerPlan.body.success).toBe(true);
		const writerClaim = await apiRequest(url, "POST", "/api/hub/claim", {
			token: "writer-token",
			body: {
				space: "space-a",
				paths: ["a.ts"],
				agentId: "writer-a",
			},
		});
		expect(writerClaim.status).toBe(200);
		expect(
			(writerClaim.body.data as { claims?: unknown[] }).claims?.length,
		).toBe(1);
		const writerReport = await apiRequest(
			url,
			"POST",
			"/api/hub/report-write",
			{
				token: "writer-token",
				body: {
					space: "space-a",
					path: "a.ts",
					agentId: "writer-a",
					contentHash: sha256Text("space-a-content"),
				},
			},
		);
		expect(writerReport.status).toBe(200);
		expect(writerReport.body.success).toBe(true);
		expectDenied(
			await apiRequest(url, "GET", "/api/hub/tree?space=space-b", {
				token: "writer-token",
			}),
		);
		expectDenied(
			await apiRequest(url, "POST", "/api/hub/plan", {
				token: "writer-token",
				body: {
					space: "space-b",
					paths: ["b.ts"],
					agentId: "writer-a",
				},
			}),
		);
		expectDenied(
			await apiRequest(url, "POST", "/api/hub/claim", {
				token: "writer-token",
				body: {
					space: "space-b",
					paths: ["b.ts"],
					agentId: "writer-a",
				},
			}),
		);
		expectDenied(
			await apiRequest(url, "POST", "/api/hub/report-write", {
				token: "writer-token",
				body: {
					space: "space-b",
					path: "b.ts",
					agentId: "writer-a",
				},
			}),
		);
		expectDenied(
			await apiRequest(url, "POST", "/api/hub/spaces", {
				token: "writer-token",
				body: { identifier: "writer-space", rootPath: rootC },
			}),
			403,
		);
		expectDenied(
			await apiRequest(url, "PATCH", "/api/hub/spaces/space-a", {
				token: "writer-token",
				body: { requireLease: true },
			}),
			403,
		);

		// admin can register spaces and update settings
		const adminRegister = await apiRequest(url, "POST", "/api/hub/spaces", {
			token: "admin-token",
			body: { identifier: "space-c", rootPath: rootC, autoWatch: false },
		});
		expect(adminRegister.status).toBe(201);
		const adminPatch = await apiRequest(
			url,
			"PATCH",
			"/api/hub/spaces/space-a",
			{
				token: "admin-token",
				body: { requireLease: true },
			},
		);
		expect(adminPatch.status).toBe(200);
		expect((adminPatch.body.data as HubSpaceRecord).requireLease).toBe(true);

		// Unauthenticated and invalid bearer tokens receive 401 on every hub route.
		const protectedRoutes: Array<{
			name: string;
			method: string;
			path: string;
			body?: unknown;
		}> = [
			{ name: "GET spaces", method: "GET", path: "/api/hub/spaces" },
			{
				name: "POST spaces",
				method: "POST",
				path: "/api/hub/spaces",
				body: { identifier: "unauth-space", rootPath: rootC },
			},
			{
				name: "PATCH space",
				method: "PATCH",
				path: "/api/hub/spaces/space-a",
				body: { requireLease: false },
			},
			{
				name: "GET tree",
				method: "GET",
				path: "/api/hub/tree?space=space-a",
			},
			{
				name: "GET board",
				method: "GET",
				path: "/api/hub/board?space=space-a",
			},
			{
				name: "GET anchors",
				method: "GET",
				path: "/api/hub/anchors?space=space-a&path=a.ts",
			},
			{
				name: "GET context",
				method: "GET",
				path: "/api/hub/context?space=space-a",
			},
			{
				name: "GET events",
				method: "GET",
				path: "/api/hub/events?space=space-a",
			},
			{
				name: "POST plan",
				method: "POST",
				path: "/api/hub/plan",
				body: { space: "space-a", paths: ["a.ts"], agentId: "x" },
			},
			{
				name: "POST claim",
				method: "POST",
				path: "/api/hub/claim",
				body: { space: "space-a", paths: ["a.ts"], agentId: "x" },
			},
			{
				name: "POST heartbeat",
				method: "POST",
				path: "/api/hub/heartbeat",
				body: { agentId: "x", claimIds: ["clm-missing"] },
			},
			{
				name: "POST complete",
				method: "POST",
				path: "/api/hub/complete",
				body: {
					agentId: "x",
					claimIds: ["clm-missing"],
					handoffSummary: "x",
				},
			},
			{
				name: "POST abort",
				method: "POST",
				path: "/api/hub/abort",
				body: { agentId: "x", all: true },
			},
			{
				name: "POST check",
				method: "POST",
				path: "/api/hub/check",
				body: {
					space: "space-a",
					path: "a.ts",
					agentId: "x",
					op: "write",
				},
			},
			{
				name: "POST report-write",
				method: "POST",
				path: "/api/hub/report-write",
				body: { space: "space-a", path: "a.ts", agentId: "x" },
			},
			{
				name: "POST hook-telemetry",
				method: "POST",
				path: "/api/hub/hook-telemetry",
				body: { event: "PreToolUse", clientTotalMs: 1 },
			},
		];
		for (const route of protectedRoutes) {
			for (const token of [undefined, "not-a-valid-token"] as const) {
				const result = await apiRequest(url, route.method, route.path, {
					...(token ? { token } : {}),
					...(route.body !== undefined ? { body: route.body } : {}),
				});
				expect(result.status, `${route.name} token=${String(token)}`).toBe(
					401,
				);
				expect(result.body.success).not.toBe(true);
				expect(result.body.error).toBe(
					token ? "invalid_credentials" : "authentication_required",
				);
			}
		}

		for (const path of ["/studio/hub", "/studio/hub.css", "/studio/hub.js"]) {
			const anonymous = await fetch(`${url}${path}`);
			expect(anonymous.status, path).toBe(200);
			const contentType = anonymous.headers.get("content-type") ?? "";
			if (path.endsWith(".css")) expect(contentType).toContain("text/css");
			else if (path.endsWith(".js")) expect(contentType).toContain("javascript");
			else expect(contentType).toContain("text/html");
			expect((await anonymous.text()).length).toBeGreaterThan(0);
			const invalidBearer = await fetch(`${url}${path}`, {
				headers: { Authorization: "Bearer invalid-token" },
			});
			expect(invalidBearer.status, `${path} invalid bearer`).toBe(200);
			await invalidBearer.text();
		}
		expect(
			captured.some(
				(request) => request.pathname === "/api/hub/hook-telemetry",
			),
		).toBe(true);
	});
});

function decodeVariantPath(encoded: string): string {
	try {
		return decodeURIComponent(encoded);
	} catch {
		return encoded;
	}
}
