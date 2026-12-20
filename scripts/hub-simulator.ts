/**
 * Simulated agents working in one agent-hub space, to watch the live tree at
 * `/studio/hub?space=<space>`.
 *
 * Creates a real temporary directory tree (unless `--root` points at an
 * existing directory), registers it as a hub space if missing, then spawns
 * virtual agents. Each agent loops: plan -> claim -> check -> real file write
 * + report-write -> heartbeat -> complete with a handoff summary. Agents
 * deliberately meet on shared hot paths and attempt guarded writes into peer
 * claims to produce advisory warnings and enforce denials, and occasionally
 * edit a file directly without report-write so the mirror emits a real
 * `untracked` event.
 *
 * Usage:
 *   pnpm run demo:hub -- --base http://127.0.0.1:4141 --space hub-demo \
 *     --files 200 --agents 6 --mode advisory
 *
 * Options (defaults in brackets):
 *   --base <url>        server base URL [http://127.0.0.1:4141]
 *   --space <name>      space identifier; registered if missing [hub-demo]
 *   --root <dir>        existing root directory to use instead of a temp tree
 *   --files <n>         files to create across a realistic tree [200]
 *   --agents <n>        concurrent agents [6]
 *   --mode <mode>       advisory | enforce [advisory]
 *   --duration <s>      seconds to run; 0 runs until Ctrl-C [0]
 *   --interval <ms>     base delay between an agent's steps [400]
 *   --token <token>     optional Bearer token for authenticated servers
 *   --help              show this help
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const AGENT_NAMES = [
	"alice",
	"bob",
	"carol",
	"dan",
	"eve",
	"frank",
	"grace",
	"heidi",
	"ivan",
	"judy",
	"mallory",
	"niaj",
	"olivia",
	"peggy",
	"rupert",
	"sybil",
] as const;

const AREA_DIRS = [
	"src/auth",
	"src/api",
	"src/ui/components",
	"src/domain",
	"src/infrastructure",
	"tests/unit",
	"docs/guides",
	"scripts",
	"packages/core",
	"packages/cli",
] as const;

const AREA_VERBS = [
	"정리",
	"리팩터링",
	"검증",
	"문서화",
	"성능 개선",
	"버그 수정",
	"테스트 보강",
] as const;

interface Options {
	base: string;
	space: string;
	root: string | null;
	files: number;
	agents: number;
	mode: "advisory" | "enforce";
	durationSec: number;
	intervalMs: number;
	token: string | null;
}

function usage(): string {
	return `사용법: pnpm run demo:hub -- [옵션]

  --base <url>      서버 주소 [http://127.0.0.1:4141]
  --space <name>    공간 식별자; 없으면 등록 [hub-demo]
  --root <dir>      임시 트리 대신 사용할 기존 디렉터리
  --files <n>       임시 트리에 만들 파일 수 [200]
  --agents <n>      동시 에이전트 수 [6]
  --mode <mode>     advisory | enforce [advisory]
  --duration <s>    실행 시간(초); 0이면 Ctrl-C까지 [0]
  --interval <ms>   에이전트 단계 간 기본 지연 [400]
  --token <token>   인증 서버용 Bearer 토큰
  --help            이 도움말`;
}

function parseOptions(argv: readonly string[]): Options | null {
	const values = new Map<string, string>();
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index] ?? "";
		if (arg === "--") continue;
		if (arg === "--help" || arg === "-h") {
			values.set("help", "true");
			continue;
		}
		if (!arg.startsWith("--")) continue;
		const [key, inline] = arg.slice(2).split("=", 2);
		const value = inline ?? argv[index + 1];
		if (inline === undefined) index += 1;
		if (key && value !== undefined) values.set(key, value);
	}
	if (values.has("help")) return null;
	const rawMode = values.get("mode") ?? "advisory";
	if (rawMode !== "advisory" && rawMode !== "enforce") {
		throw new RangeError("--mode must be 'advisory' or 'enforce'");
	}
	const num = (
		key: string,
		fallback: number,
		min: number,
		max: number,
	): number => {
		const raw = values.get(key);
		if (raw === undefined) return fallback;
		const value = Number(raw);
		if (!Number.isFinite(value) || value < min || value > max) {
			throw new RangeError(`--${key} must be a number in [${min}, ${max}]`);
		}
		return value;
	};
	const agents = Math.trunc(num("agents", 6, 1, AGENT_NAMES.length));
	const root = values.get("root");
	return {
		base: (values.get("base") ?? "http://127.0.0.1:4141").replace(/\/+$/, ""),
		space: (values.get("space") ?? "hub-demo").trim() || "hub-demo",
		root: root ? resolve(root) : null,
		files: Math.trunc(num("files", 200, 1, 200_000)),
		agents,
		mode: rawMode,
		durationSec: num("duration", 0, 0, 86_400),
		intervalMs: num("interval", 400, 50, 60_000),
		token: values.get("token")?.trim() || null,
	};
}

let options: Options;
let running = true;
let tempRoot: string | null = null;
let space: HubRecord | null = null;
let untrackedTriggered = false;

const nodeIdByPath = new Map<string, string>();
const activeClaimsByAgent = new Map<string, Map<string, ActiveClaim>>();
/** Paths that just received an unreported edit; avoid touching them briefly. */
const recentlyDirectEdited = new Map<string, number>();

const stats = {
	plans: 0,
	claims: 0,
	claimConflicts: 0,
	heartbeats: 0,
	completed: 0,
	checkAllows: 0,
	checkWarns: 0,
	checkDenies: 0,
	writes: 0,
	reports: 0,
	guardedWarnedWrites: 0,
	guardedBlockedWrites: 0,
	untrackedEdits: 0,
	errors: 0,
};

interface HubRecord {
	tableId: string;
	identifier: string;
	rootPath: string;
	mode: string;
}

interface ActiveClaim {
	agentId: string;
	path: string;
	nodeId: string | null;
	claimId: string;
	planId: string;
}

interface HttpResult<T> {
	status: number;
	body: T;
	headers: Headers;
}

interface ApiEnvelope<T> {
	success?: boolean;
	data?: T;
	error?: string;
	code?: string;
}

const sleep = (ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms));
const pick = <T>(items: readonly T[]): T => items[Math.floor(Math.random() * items.length)] as T;
const jitter = (ms: number) => ms * (0.5 + Math.random());

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
	return {
		Accept: "application/json",
		...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
		...extra,
	};
}

async function http<T>(
	method: string,
	path: string,
	body?: unknown,
	extraHeaders: Record<string, string> = {},
): Promise<HttpResult<T>> {
	const response = await fetch(`${options.base}${path}`, {
		method,
		headers: authHeaders({
			...(body === undefined ? {} : { "Content-Type": "application/json" }),
			...extraHeaders,
		}),
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const text = await response.text();
	let parsed: unknown = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = text;
	}
	return { status: response.status, body: parsed as T, headers: response.headers };
}

function formatHttpError(result: HttpResult<ApiEnvelope<unknown>>, fallback: string): string {
	const code = result.body?.code ? ` (${result.body.code})` : "";
	const message = result.body?.error ?? fallback;
	return `${result.status} ${message}${code}`;
}

async function listSpaces(): Promise<HubRecord[]> {
	const result = await http<ApiEnvelope<HubRecord[]>>("GET", "/api/hub/spaces");
	if (!result.body?.success || !Array.isArray(result.body.data)) {
		throw new Error(`공간 목록 조회 실패: ${formatHttpError(result, "GET /api/hub/spaces")}`);
	}
	return result.body.data;
}

function createTempTree(fileCount: number): string {
	const root = mkdtempSync(join(tmpdir(), "agent-hub-demo-"));
	tempRoot = root;
	const createdDirs = new Set<string>();
	const filesPerBucket = 8;
	for (let index = 0; index < fileCount; index += 1) {
		const area = AREA_DIRS[index % AREA_DIRS.length] ?? "src";
		const bucket = Math.floor(index / (AREA_DIRS.length * filesPerBucket));
		const dir = bucket === 0 ? area : `${area}/part-${String(bucket).padStart(2, "0")}`;
		const extension =
			area.startsWith("docs")
				? ".md"
				: area.startsWith("tests")
					? ".test.ts"
					: index % 5 === 0
						? ".tsx"
						: index % 7 === 0
							? ".json"
							: ".ts";
		const rel = `${dir}/file-${String(index).padStart(4, "0")}${extension}`;
		const abs = join(root, ...rel.split("/"));
		const absDir = dirname(abs);
		if (!createdDirs.has(absDir)) {
			mkdirSync(absDir, { recursive: true });
			createdDirs.add(absDir);
		}
		writeFileSync(abs, `// simulated file ${rel}\n`, "utf8");
		if (index > 0 && index % 2_000 === 0) {
			process.stdout.write(`  임시 파일 ${index}/${fileCount}\r`);
		}
	}
	if (fileCount >= 2_000) process.stdout.write("\n");
	return root;
}

function collectFiles(root: string): string[] {
	const files: string[] = [];
	const walk = (dirAbs: string, relPrefix: string): void => {
		for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
			if (entry.name === ".git" || entry.name === "node_modules") continue;
			const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				walk(join(dirAbs, entry.name), rel);
			} else if (entry.isFile()) {
				files.push(rel);
			}
		}
	};
	walk(root, "");
	return files.sort();
}

function removeTempTree(): void {
	if (!tempRoot) return;
	const root = tempRoot;
	tempRoot = null;
	rmSync(root, { recursive: true, force: true });
}

async function ensureSpace(rootPath: string): Promise<{ space: HubRecord; reused: boolean }> {
	const spaces = await listSpaces();
	const existing = spaces.find(
		(candidate) =>
			candidate.identifier === options.space || candidate.tableId === options.space,
	);
	if (existing) return { space: existing, reused: true };
	const created = await http<ApiEnvelope<{ space: HubRecord }>>("POST", "/api/hub/spaces", {
		identifier: options.space,
		rootPath,
		mode: options.mode,
	});
	if (created.status === 409) {
		const refreshed = await listSpaces();
		const raced = refreshed.find(
			(candidate) =>
				candidate.identifier === options.space || candidate.tableId === options.space,
		);
		if (!raced) {
			throw new Error(`공간 '${options.space}' 등록 충돌 후 조회 실패`);
		}
		return { space: raced, reused: true };
	}
	const registered = created.body?.data?.space;
	if (created.status !== 201 || !registered) {
		throw new Error(`공간 등록 실패: ${formatHttpError(created, "POST /api/hub/spaces")}`);
	}
	return { space: registered, reused: false };
}

async function refreshBoardIndex(): Promise<number> {
	const result = await http<
		ApiEnvelope<{
			nodes?: Array<{ id: string; path: string }>;
		}>
	>("GET", `/api/hub/board?space=${encodeURIComponent(options.space)}`);
	if (!result.body?.success || !result.body.data?.nodes) {
		return 0;
	}
	let indexed = 0;
	for (const node of result.body.data.nodes) {
		if (!nodeIdByPath.has(node.path)) {
			nodeIdByPath.set(node.path, node.id);
			indexed += 1;
		}
	}
	return indexed;
}

function registerActiveClaim(claim: ActiveClaim): void {
	let map = activeClaimsByAgent.get(claim.agentId);
	if (!map) {
		map = new Map();
		activeClaimsByAgent.set(claim.agentId, map);
	}
	map.set(claim.claimId, claim);
}

function removeActiveClaim(agentId: string, claimId: string): void {
	activeClaimsByAgent.get(agentId)?.delete(claimId);
}

function updateActiveClaimNodeId(path: string, nodeId: string): void {
	nodeIdByPath.set(path, nodeId);
	for (const claims of activeClaimsByAgent.values()) {
		for (const claim of claims.values()) {
			if (claim.path === path) claim.nodeId = nodeId;
		}
	}
}

function pickForeignClaim(agent: string): ActiveClaim | null {
	const candidates: ActiveClaim[] = [];
	const nowMs = Date.now();
	for (const [agentId, claims] of activeClaimsByAgent) {
		if (agentId === agent) continue;
		for (const claim of claims.values()) {
			if ((recentlyDirectEdited.get(claim.path) ?? 0) > nowMs) continue;
			candidates.push(claim);
		}
	}
	return candidates.length === 0 ? null : pick(candidates);
}

function pickWorkPath(
	workerFiles: readonly string[],
	hotPaths: readonly string[],
): string {
	const nowMs = Date.now();
	const useHot = hotPaths.length > 0 && Math.random() < 0.4;
	for (let attempt = 0; attempt < 8; attempt += 1) {
		const candidate = useHot ? pick(hotPaths) : pick(workerFiles);
		if ((recentlyDirectEdited.get(candidate) ?? 0) <= nowMs) return candidate;
	}
	return pick(workerFiles);
}

function contentFor(agent: string, relPath: string, version: number): string {
	return `// ${agent} edited ${relPath} (v${version}) at ${new Date().toISOString()}\n`;
}

function writeRealFile(root: string, relPath: string, content: string): void {
	const abs = join(root, ...relPath.split("/"));
	mkdirSync(dirname(abs), { recursive: true });
	writeFileSync(abs, content, "utf8");
}

async function recordCheck(
	agent: string,
	path: string,
	mode?: "advisory" | "enforce",
): Promise<"allow" | "warn" | "deny" | null> {
	const result = await http<ApiEnvelope<{ decision?: string }>>("POST", "/api/hub/check", {
		space: options.space,
		path,
		agentId: agent,
		op: "write",
		...(mode ? { mode } : {}),
	});
	const decision = result.body?.data?.decision;
	if (decision === "allow") stats.checkAllows += 1;
	else if (decision === "warn") stats.checkWarns += 1;
	else if (decision === "deny") stats.checkDenies += 1;
	else if (result.status >= 400) stats.errors += 1;
	return decision === "allow" || decision === "warn" || decision === "deny"
		? decision
		: null;
}

/**
 * Attempts a guarded node deletion of another agent's path node. The
 * occupancy guard publishes a real `write` event (`warned` in advisory mode,
 * `blocked` in enforce mode) that the tree viewer flashes on the row.
 */
async function guardedDelete(
	agent: string,
	target: ActiveClaim,
	modeHeader?: "advisory" | "enforce",
): Promise<"warned" | "blocked" | "allowed" | "failed"> {
	if (!target.nodeId) return "failed";
	const headers: Record<string, string> = { "X-Agent-Id": agent };
	if (modeHeader) headers["X-Occupancy-Mode"] = modeHeader;
	const result = await http<ApiEnvelope<unknown>>(
		"DELETE",
		`/api/nodes/${encodeURIComponent(target.nodeId)}`,
		undefined,
		headers,
	);
	if (result.status === 409) {
		stats.guardedBlockedWrites += 1;
		return "blocked";
	}
	if (result.status < 300) {
		if (result.headers.get("x-occupancy-report")) {
			stats.guardedWarnedWrites += 1;
			return "warned";
		}
		return "allowed";
	}
	stats.errors += 1;
	return "failed";
}

async function reportWrite(
	agent: string,
	path: string,
	content: string,
): Promise<{ ok: boolean; nodeId: string | null }> {
	const result = await http<ApiEnvelope<{ nodeId?: string }>>(
		"POST",
		"/api/hub/report-write",
		{
			space: options.space,
			path,
			agentId: agent,
			contentHash: sha256(content),
			source: "hub",
		},
	);
	if (result.status >= 300 || result.body?.success === false) {
		stats.errors += 1;
		return { ok: false, nodeId: null };
	}
	stats.reports += 1;
	const nodeId =
		typeof result.body?.data?.nodeId === "string" && result.body.data.nodeId.length > 0
			? result.body.data.nodeId
			: null;
	return { ok: true, nodeId };
}

async function restoreIntrudedPath(
	agent: string,
	target: ActiveClaim,
	root: string,
): Promise<void> {
	const content = contentFor(agent, target.path, Date.now());
	writeRealFile(root, target.path, content);
	stats.writes += 1;
	const report = await reportWrite(agent, target.path, content);
	if (report.nodeId) {
		target.nodeId = report.nodeId;
		updateActiveClaimNodeId(target.path, report.nodeId);
	}
}

async function runIntrusion(agent: string, root: string): Promise<boolean> {
	const target = pickForeignClaim(agent);
	if (!target) return false;
	const checkDecision = await recordCheck(agent, target.path);
	if (options.mode === "advisory" && checkDecision === "warn") {
		// Also prove the enforce denial path without changing the space's mode.
		await recordCheck(agent, target.path, "enforce");
	}
	if (checkDecision !== "warn" && checkDecision !== "deny") {
		removeActiveClaim(target.agentId, target.claimId);
		return false;
	}
	// Enforce first: blocked in every space mode while the peer claim still
	// points at this node id.
	const enforceAttempt = await guardedDelete(agent, target, "enforce");
	if (enforceAttempt === "allowed") {
		// The node id drifted (for example after a previous restore); recreate
		// it through report-write so the tree keeps the path.
		await restoreIntrudedPath(agent, target, root);
		removeActiveClaim(target.agentId, target.claimId);
		return true;
	}
	const advisoryAttempt = await guardedDelete(agent, target);
	if (advisoryAttempt === "warned" || advisoryAttempt === "allowed") {
		// Advisory let the guarded write land (a `warned` write event): restore
		// the path through report-write so the viewer settles on a coherent ok
		// write and the simulated space keeps every file.
		await restoreIntrudedPath(agent, target, root);
	}
	removeActiveClaim(target.agentId, target.claimId);
	return true;
}

async function runAgent(agent: string, root: string, workerFiles: readonly string[]): Promise<void> {
	const hotPaths = workerFiles.slice(0, Math.min(8, workerFiles.length));
	let planSeq = 0;
	await sleep(Math.random() * options.intervalMs * 2);
	while (running) {
		try {
			if (Math.random() < 0.28) {
				const intruded = await runIntrusion(agent, root);
				if (intruded) {
					await sleep(jitter(options.intervalMs));
					continue;
				}
			}
			const relPath = pickWorkPath(workerFiles, hotPaths);
			const nodeId = nodeIdByPath.get(relPath) ?? null;
			const verb = pick(AREA_VERBS);
			const planId = `${agent}-plan-${++planSeq}`;

			const planned = await http<ApiEnvelope<{ plans?: Array<{ planId: string }> }>>(
				"POST",
				"/api/hub/plan",
				{
					space: options.space,
					paths: [relPath],
					agentId: agent,
					planId,
					notice: `${verb} 계획`,
					ttlMs: 15_000,
				},
			);
			if (planned.status < 300) stats.plans += 1;
			else stats.errors += 1;
			await sleep(jitter(options.intervalMs));
			if (!running) break;

			const claimed = await http<
				ApiEnvelope<{ claims?: Array<{ claimId: string }> }>
			>("POST", "/api/hub/claim", {
				space: options.space,
				paths: [relPath],
				agentId: agent,
				planId,
				notice: `${verb} 작업`,
				ttlMs: 20_000,
			});
			if (claimed.status === 409) {
				stats.claimConflicts += 1;
				// Someone holds this path: exercise check and guarded intrusion.
				await runIntrusion(agent, root);
				await sleep(jitter(options.intervalMs));
				continue;
			}
			const claimId = claimed.body?.data?.claims?.[0]?.claimId;
			if (claimed.status >= 300 || !claimId) {
				stats.errors += 1;
				await sleep(options.intervalMs);
				continue;
			}
			stats.claims += 1;
			const active: ActiveClaim = { agentId: agent, path: relPath, nodeId, claimId, planId };
			registerActiveClaim(active);

			const checkDecision = await recordCheck(agent, relPath);
			if (checkDecision === "deny") {
				await http("POST", "/api/hub/abort", {
					agentId: agent,
					claimIds: [claimId],
					reason: "own check denied",
				});
				removeActiveClaim(agent, claimId);
				await sleep(jitter(options.intervalMs));
				continue;
			}

			const content = contentFor(agent, relPath, planSeq);
			writeRealFile(root, relPath, content);
			stats.writes += 1;
			const report = await reportWrite(agent, relPath, content);
			if (report.nodeId) updateActiveClaimNodeId(relPath, report.nodeId);
			await sleep(jitter(options.intervalMs));
			if (!running) {
				await http("POST", "/api/hub/abort", {
					agentId: agent,
					claimIds: [claimId],
					reason: "simulator stopped",
				});
				removeActiveClaim(agent, claimId);
				break;
			}

			const heartbeat = await http("POST", "/api/hub/heartbeat", {
				agentId: agent,
				claimIds: [claimId],
				ttlMs: 20_000,
			});
			if (heartbeat.status < 300) stats.heartbeats += 1;
			else stats.errors += 1;

			// Occasionally edit the file directly (no report-write) so the
			// watcher detects a real untracked change after its grace window.
			if (
				(!untrackedTriggered && agent === AGENT_NAMES[0] && planSeq === 1) ||
				Math.random() < 0.12
			) {
				untrackedTriggered = true;
				recentlyDirectEdited.set(relPath, Date.now() + 8_000);
				const directContent = `${content}// direct unreported edit by ${agent}\n`;
				writeRealFile(root, relPath, directContent);
				stats.untrackedEdits += 1;
			}

			const completed = await http("POST", "/api/hub/complete", {
				agentId: agent,
				claimIds: [claimId],
				handoffSummary: `${relPath} ${verb} 완료`,
				changedPaths: [relPath],
			});
			if (completed.status < 300) stats.completed += 1;
			else stats.errors += 1;
			removeActiveClaim(agent, claimId);
			await sleep(jitter(options.intervalMs));
		} catch (error) {
			stats.errors += 1;
			if (stats.errors % 20 === 1) {
				console.error(
					`[${agent}]`,
					error instanceof Error ? error.message : error,
				);
			}
			await sleep(options.intervalMs * 2);
		}
	}
}

function printStats(): void {
	console.log(
		`계획 ${stats.plans} · 점유 ${stats.claims} (충돌 ${stats.claimConflicts}) · ` +
			`판정 allow/warn/deny ${stats.checkAllows}/${stats.checkWarns}/${stats.checkDenies} · ` +
			`쓰기 ${stats.writes} · 보고 ${stats.reports} · 경고쓰기 ${stats.guardedWarnedWrites} · ` +
			`차단쓰기 ${stats.guardedBlockedWrites} · 완료 ${stats.completed} · ` +
			`미보고 편집 ${stats.untrackedEdits} · 오류 ${stats.errors}`,
	);
}

async function abortRemainingClaims(): Promise<void> {
	for (const agent of AGENT_NAMES.slice(0, options.agents)) {
		try {
			await http("POST", "/api/hub/abort", {
				agentId: agent,
				all: true,
				space: options.space,
				reason: "simulator stopped",
			});
		} catch {
			// Best effort cleanup.
		}
	}
	activeClaimsByAgent.clear();
}

async function main(): Promise<void> {
	let rootPath: string;

	const spaces = await listSpaces();
	const existing = spaces.find(
		(candidate) =>
			candidate.identifier === options.space || candidate.tableId === options.space,
	);

	if (existing) {
		if (!existsSync(existing.rootPath) || !statSync(existing.rootPath).isDirectory()) {
			throw new Error(
				`기존 공간 '${existing.identifier}'의 루트가 없습니다: ${existing.rootPath}. 다른 --space를 쓰세요.`,
			);
		}
		rootPath = existing.rootPath;
		if (options.root && options.root !== existing.rootPath) {
			console.log(
				`참고: 기존 공간 '${existing.identifier}'의 루트(${existing.rootPath})를 사용합니다.`,
			);
		}
	} else if (options.root) {
		if (!existsSync(options.root) || !statSync(options.root).isDirectory()) {
			throw new Error(`--root 디렉터리가 없습니다: ${options.root}`);
		}
		rootPath = options.root;
	} else {
		rootPath = createTempTree(options.files);
	}

	const files = collectFiles(rootPath);
	if (files.length === 0) {
		throw new Error(`공간 루트에 파일이 없습니다: ${rootPath}`);
	}
	const ensured = await ensureSpace(rootPath);
	space = ensured.space;
	if (space.mode !== options.mode) {
		console.log(
			`참고: 기존 공간 '${space.identifier}'의 모드는 '${space.mode}'입니다 (--mode ${options.mode}).`,
		);
	}

	await refreshBoardIndex();

	const viewer = `${options.base}/studio/hub?space=${encodeURIComponent(space.identifier)}`;
	console.log(
		`공간 '${space.identifier}' (${space.mode}) · 루트 ${rootPath}${tempRoot ? " (임시, 종료 시 삭제)" : ""}`,
	);
	console.log(`파일 ${files.length}개 · 에이전트 ${options.agents}명 · 간격 ${options.intervalMs}ms`);
	console.log(`보기: ${viewer}`);
	if (options.token) console.log("인증: --token 사용 (보기 화면에서도 Bearer 토큰 입력 필요)");

	const stop = () => {
		if (!running) {
			removeTempTree();
			process.exit(1);
		}
		running = false;
		console.log("\n정리 중... (한 번 더 누르면 바로 종료)");
	};
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);

	const report = setInterval(printStats, 5_000);
	let durationTimer: ReturnType<typeof setTimeout> | null = null;
	if (options.durationSec > 0) {
		durationTimer = setTimeout(() => {
			running = false;
		}, options.durationSec * 1000);
	}

	try {
		const workers = AGENT_NAMES.slice(0, options.agents).map((agent) =>
			runAgent(agent, rootPath, files),
		);
		await Promise.all(workers);
	} finally {
		clearInterval(report);
		if (durationTimer !== null) clearTimeout(durationTimer);
		await abortRemainingClaims();
		removeTempTree();
	}
	console.log("종료.");
}

async function start(): Promise<void> {
	const parsed = parseOptions(process.argv.slice(2));
	if (!parsed) {
		console.log(usage());
		return;
	}
	options = parsed;
	await main();
}

start().catch((error) => {
	removeTempTree();
	console.error(error instanceof Error ? error.message : error);
	process.exit(1);
});
