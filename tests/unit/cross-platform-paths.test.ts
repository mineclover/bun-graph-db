import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	isAbsolutePathString,
	joinRelativePath,
	normalizeAbsolutePathForComparison,
	normalizeRelativePath,
	PathOutsideSpaceError,
	relativeFromRoot,
} from "@/application/hub/PathNormalization.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const HOOK_PATH = join(REPO_ROOT, "bin/agent-hub-hook");
const PRE_COMMIT_PATH = join(REPO_ROOT, "scripts/hub-pre-commit");

const tempDirectories: string[] = [];
const servers: Server[] = [];

function makeTempDir(prefix = "bgdb-cross-platform-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
}

function writeFile(root: string, relPath: string, content: string): string {
	const abs = join(root, relPath);
	mkdirSync(join(abs, ".."), { recursive: true });
	writeFileSync(abs, content, "utf8");
	return abs;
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

interface ProcessResult {
	status: number | null;
	stdout: string;
	stderr: string;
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
	return new Promise((resolvePromise, rejectPromise) => {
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
		child.once("error", rejectPromise);
		child.once("close", (code) => {
			resolvePromise({ status: code, stdout, stderr });
		});
		if (options.input !== undefined) child.stdin.end(options.input);
		else child.stdin.end();
	});
}

interface CapturedRequest {
	method: string;
	pathname: string;
	query: URLSearchParams;
	bodyText: string;
}

interface LocalHubServer {
	url: string;
	requests: CapturedRequest[];
}

async function startHubStub(
	routeHandler?: (
		request: CapturedRequest,
		response: ServerResponse,
	) => boolean,
): Promise<LocalHubServer> {
	const requests: CapturedRequest[] = [];
	const server = createServer(
		(request: IncomingMessage, response: ServerResponse) => {
			const url = new URL(request.url ?? "/", "http://127.0.0.1");
			let bodyText = "";
			request.setEncoding("utf8");
			request.on("data", (chunk: string) => {
				bodyText += chunk;
			});
			request.on("end", () => {
				const captured: CapturedRequest = {
					method: request.method ?? "GET",
					pathname: url.pathname,
					query: url.searchParams,
					bodyText,
				};
				requests.push(captured);
				if (routeHandler?.(captured, response)) return;
				const send = (status: number, payload: unknown): void => {
					response.writeHead(status, { "Content-Type": "application/json" });
					response.end(JSON.stringify(payload));
				};
				if (captured.pathname === "/api/hub/check") {
					const body = JSON.parse(bodyText) as { absPath?: string };
					send(200, {
						success: true,
						data: {
							decision: "allow",
							path: body.absPath ?? "",
							report: { violations: [] },
						},
					});
					return;
				}
				if (captured.pathname === "/api/hub/report-write") {
					send(200, { success: true, data: { recorded: true } });
					return;
				}
				if (captured.pathname === "/api/hub/hook-telemetry") {
					send(200, { success: true, data: { recorded: 1 } });
					return;
				}
				if (captured.pathname === "/api/hub/spaces") {
					send(200, { success: true, data: [] });
					return;
				}
				if (captured.pathname === "/api/hub/context") {
					send(200, {
						success: true,
						data: { activeClaims: [], recentHandoffs: [] },
					});
					return;
				}
				send(404, { success: false, error: "not found" });
			});
		},
	);
	servers.push(server);
	await new Promise<void>((resolvePromise) => {
		server.listen(0, "127.0.0.1", () => resolvePromise());
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Expected an ephemeral TCP address");
	}
	return { url: `http://127.0.0.1:${address.port}`, requests };
}

afterEach(async () => {
	for (const server of servers.splice(0)) {
		await new Promise<void>((resolvePromise) => {
			server.close(() => resolvePromise());
		});
	}
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("QA-13 cross-platform path normalization", () => {
	it("handles Windows drive letters, drive-relative rejection, and trailing backslashes", () => {
		expect(isAbsolutePathString("C:\\repo\\src\\a.ts")).toBe(true);
		expect(isAbsolutePathString("c:/repo/src/a.ts")).toBe(true);
		expect(isAbsolutePathString("C:relative")).toBe(false);
		expect(isAbsolutePathString("\\\\server\\share\\file")).toBe(true);
		expect(isAbsolutePathString("//server/share/file")).toBe(true);
		expect(isAbsolutePathString("src\\a.ts")).toBe(false);

		for (const raw of [
			"C:\\repo\\src\\a.ts",
			"c:/repo/src/a.ts",
			"C:relative",
			"C:",
			"\\\\server\\share\\file",
			"//server/share/file",
			"  C:\\etc\\passwd  ",
			"  C:relative  ",
		]) {
			expect(() => normalizeRelativePath(raw), raw).toThrowError(
				PathOutsideSpaceError,
			);
			expect(() => joinRelativePath("base", raw), raw).toThrowError(
				PathOutsideSpaceError,
			);
		}
		for (const raw of ["..\\escape", "src\\..\\..\\escape"]) {
			expect(() => normalizeRelativePath(raw), raw).toThrowError(
				PathOutsideSpaceError,
			);
		}
		expect(joinRelativePath("base", "..\\escape")).toBe("escape");
		expect(() => joinRelativePath("base", "..\\..\\escape")).toThrowError(
			PathOutsideSpaceError,
		);

		expect(normalizeRelativePath("src\\a/b\\c.ts")).toBe("src/a/b/c.ts");
		expect(normalizeRelativePath("src\\dir\\")).toBe("src/dir");
		expect(normalizeRelativePath("src/")).toBe("src");
		expect(normalizeRelativePath("src\\")).toBe("src");
		expect(normalizeAbsolutePathForComparison("c:\\Repo\\Src\\A.ts")).toBe(
			"C:/repo/src/a.ts",
		);
		expect(normalizeAbsolutePathForComparison("C:/Repo\\Src/a.ts")).toBe(
			"C:/repo/src/a.ts",
		);
		expect(normalizeAbsolutePathForComparison("C:\\Repo\\Src\\")).toBe(
			"C:/repo/src",
		);
		expect(() =>
			normalizeAbsolutePathForComparison("C:relative"),
		).toThrowError(PathOutsideSpaceError);
	});

	it("handles UNC paths, mixed separators, escapes, and case-insensitive roots", () => {
		expect(
			normalizeAbsolutePathForComparison("\\\\Server\\Share\\Dir\\File.ts"),
		).toBe("//server/share/dir/file.ts");
		expect(normalizeAbsolutePathForComparison("//Server/Share/Dir/")).toBe(
			"//server/share/dir",
		);

		expect(
			relativeFromRoot("C:\\Repo", "c:/repo/src/a.ts"),
		).toBe("src/a.ts");
		expect(
			relativeFromRoot("c:/REPO/", "C:\\Repo\\Src\\Nested\\B.ts"),
		).toBe("Src/Nested/B.ts");
		expect(relativeFromRoot("C:\\Repo", "C:\\Repo")).toBe("");
		expect(() =>
			relativeFromRoot("C:\\Repo", "C:\\Repo2\\a.ts"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			relativeFromRoot("C:\\Repo", "D:\\Repo\\a.ts"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			relativeFromRoot("C:\\Repo", "C:relative"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			relativeFromRoot("C:\\Repo", "C:\\Repo\\..\\Other\\a.ts"),
		).toThrowError(PathOutsideSpaceError);

		expect(
			relativeFromRoot(
				"\\\\Server\\Share\\Project",
				"//server/share/project/src/a.ts",
			),
		).toBe("src/a.ts");
		expect(relativeFromRoot("//server/share", "//SERVER/SHARE")).toBe("");
		expect(() =>
			relativeFromRoot("//server/share", "//server/other/file.ts"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			relativeFromRoot("//server/share/project", "//server/share2/a"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			relativeFromRoot("//server/share", "//server/shareish/a"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			relativeFromRoot("\\\\server\\share\\project", "relative/a.ts"),
		).toThrowError(PathOutsideSpaceError);
		expect(() =>
			relativeFromRoot("C:\\Repo", "  C:\\etc\\passwd  "),
		).toThrowError(PathOutsideSpaceError);

		expect(joinRelativePath("src\\nested", "a/b\\c.ts")).toBe(
			"src/nested/a/b/c.ts",
		);
		expect(joinRelativePath("src\\nested\\", "..\\c.ts")).toBe(
			"src/c.ts",
		);
		expect(() => joinRelativePath("src", "  C:\\etc\\passwd  ")).toThrowError(
			PathOutsideSpaceError,
		);
		expect(() => joinRelativePath("src", "  \\\\server\\share  ")).toThrowError(
			PathOutsideSpaceError,
		);
	});
});

describe("QA-13 hook and pre-commit path handling", () => {
	it("passes node --check for both hook scripts", async () => {
		const hook = await runProcess(process.execPath, ["--check", HOOK_PATH], {
			env: cleanEnv(),
		});
		expect(hook.status, hook.stderr).toBe(0);
		const preCommit = await runProcess(
			process.execPath,
			["--check", PRE_COMMIT_PATH],
			{ env: cleanEnv() },
		);
		expect(preCommit.status, preCommit.stderr).toBe(0);
	});

	it("resolves native and mixed-separator paths in the hook subprocess", async () => {
		const tempRoot = makeTempDir("bgdb-cross-hook-");
		const spaceRoot = join(tempRoot, "space root ü");
		mkdirSync(join(spaceRoot, "src"), { recursive: true });
		const sourceFile = writeFile(spaceRoot, "src/edit.ts", "export const a = 1;\n");

		const server = await startHubStub((request, response) => {
			if (request.pathname === "/api/hub/spaces") {
				const rootPath =
					process.platform === "win32"
						? spaceRoot.toUpperCase()
						: spaceRoot;
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(
					JSON.stringify({
						success: true,
						data: [
							{
								identifier: "cross-space",
								rootPath,
								tableId: "tbl-cross",
							},
						],
					}),
				);
				return true;
			}
			if (request.pathname === "/api/hub/context") {
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(
					JSON.stringify({
						success: true,
						data: {
							activeClaims: [
								{
									agentId: "holder",
									metadata: { path: "src/edit.ts" },
								},
							],
							recentHandoffs: [],
						},
					}),
				);
				return true;
			}
			return false;
		});
		const env = cleanEnv({
			AGENT_HUB_URL: server.url,
			AGENT_HUB_TIMEOUT_MS: "4000",
			AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
		});

		const preTool = await runProcess(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({
				hook_event_name: "PreToolUse",
				session_id: "cross-agent",
				cwd: spaceRoot,
				tool_name: "Edit",
				tool_input: { file_path: "src\\edit.ts" },
			}),
			env,
		});
		expect(preTool.status, preTool.stderr).toBe(0);
		const checkRequest = server.requests.find(
			(request) => request.pathname === "/api/hub/check",
		);
		expect(checkRequest).toBeDefined();
		const checkBody = JSON.parse(checkRequest?.bodyText ?? "{}") as {
			absPath?: string;
		};
		expect(checkBody.absPath).toBe(resolve(spaceRoot, "src\\edit.ts"));

		const postTool = await runProcess(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({
				hook_event_name: "PostToolUse",
				session_id: "cross-agent",
				cwd: spaceRoot,
				tool_name: "Edit",
				tool_input: { file_path: sourceFile },
			}),
			env,
		});
		expect(postTool.status, postTool.stderr).toBe(0);
		const reportRequest = server.requests.find(
			(request) => request.pathname === "/api/hub/report-write",
		);
		expect(reportRequest).toBeDefined();
		const reportBody = JSON.parse(reportRequest?.bodyText ?? "{}") as {
			absPath?: string;
			contentHash?: string;
		};
		expect(reportBody.absPath).toBe(resolve(sourceFile));
		expect(typeof reportBody.contentHash).toBe("string");

		const contextChild =
			process.platform === "win32" ? "missing-child" : "context-child";
		if (process.platform !== "win32") {
			mkdirSync(join(spaceRoot, contextChild), { recursive: true });
		}
		const contextCwd =
			process.platform === "win32"
				? `${spaceRoot.toLowerCase()}${sep}${contextChild}`
				: join(spaceRoot, contextChild);
		const sessionStart = await runProcess(process.execPath, [HOOK_PATH], {
			input: JSON.stringify({
				hook_event_name: "SessionStart",
				session_id: "cross-agent",
				cwd: contextCwd,
			}),
			env: cleanEnv({
				AGENT_HUB_URL: server.url,
				AGENT_HUB_TIMEOUT_MS: "4000",
				AGENT_HUB_INJECT_CONTEXT: "true",
				AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
			}),
		});
		expect(sessionStart.status, sessionStart.stderr).toBe(0);
		const contextRequest = server.requests.find(
			(request) => request.pathname === "/api/hub/context",
		);
		expect(contextRequest).toBeDefined();
		expect(contextRequest?.query.get("space")).toBe("cross-space");
		expect(contextRequest?.query.get("path")).toBe(contextChild);
		expect(sessionStart.stdout).toContain("active claim by holder");
	});

	it("checks staged paths including renames, spaces, and unicode through git diff -z", async () => {
		const repoRoot = makeTempDir("bgdb-cross-precommit-");
		const env = cleanEnv({});
		const init = await runProcess("git", ["init", "-q"], {
			cwd: repoRoot,
			env,
		});
		expect(init.status, init.stderr).toBe(0);
		expect(
			(
				await runProcess("git", ["config", "user.email", "cross@example.test"], {
					cwd: repoRoot,
					env,
				})
			).status,
		).toBe(0);
		expect(
			(
				await runProcess("git", ["config", "user.name", "Cross Test"], {
					cwd: repoRoot,
					env,
				})
			).status,
		).toBe(0);

		writeFile(repoRoot, "src/with space ü.ts", "export const renameMe = true;\n");
		expect(
			(
				await runProcess("git", ["add", "-A", "--", "."], {
					cwd: repoRoot,
					env,
				})
			).status,
		).toBe(0);
		expect(
			(
				await runProcess("git", ["commit", "-q", "-m", "initial"], {
					cwd: repoRoot,
					env,
				})
			).status,
		).toBe(0);

		const moved = await runProcess(
			"git",
			["mv", "src/with space ü.ts", "src/moved ü.ts"],
			{ cwd: repoRoot, env },
		);
		expect(moved.status, moved.stderr).toBe(0);
		writeFile(repoRoot, "src/new file.ts", "export const fresh = true;\n");
		expect(
			(
				await runProcess("git", ["add", "-A", "--", "."], {
					cwd: repoRoot,
					env,
				})
			).status,
		).toBe(0);

		const server = await startHubStub();
		const preCommit = await runProcess(
			process.execPath,
			[PRE_COMMIT_PATH],
			{
				cwd: repoRoot,
				env: cleanEnv({
					AGENT_HUB_URL: server.url,
					AGENT_HUB_ID: "cross-commit-agent",
					AGENT_HUB_TIMEOUT_MS: "4000",
					AGENT_HUB_DISABLE_HOOK_TELEMETRY: "1",
				}),
			},
		);
		expect(preCommit.status, preCommit.stderr).toBe(0);

		const topLevel = await runProcess(
			"git",
			["rev-parse", "--show-toplevel"],
			{ cwd: repoRoot, env },
		);
		expect(topLevel.status, topLevel.stderr).toBe(0);
		const gitRoot = topLevel.stdout.trim();
		expect(gitRoot.length).toBeGreaterThan(0);

		const checkedPaths = server.requests
			.filter((request) => request.pathname === "/api/hub/check")
			.map((request) => {
				const body = JSON.parse(request.bodyText) as { absPath?: string };
				if (!body.absPath) return "";
				return relative(gitRoot, body.absPath).split(sep).join("/");
			});
		expect(checkedPaths).toContain("src/moved ü.ts");
		expect(checkedPaths).toContain("src/new file.ts");
		expect(checkedPaths).toContain("src/with space ü.ts");
	});
});
