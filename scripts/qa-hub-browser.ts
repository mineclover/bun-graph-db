#!/usr/bin/env node

/**
 * QA-08 automated real-browser visual/virtualization/frame-drop QA runner for
 * `/studio/hub` at 10,000 paths.
 *
 * The runner creates a temporary workspace tree and a temporary SQLite database
 * in WAL mode, starts a real StandaloneServer on an ephemeral loopback port,
 * indexes 100 directories × 100 files through `PathIndexService.applyMirrorChanges`
 * in one fast batch, seeds active claims/plans/row locks on top-level and nested
 * paths (including contested and untracked entries), and drives a real
 * Chrome/Chromium instance through raw CDP over HTTP + the existing `ws`
 * dependency (zero new npm dependencies).
 *
 * It verifies snapshot readiness, expand-all DOM row virtualization, collapsed
 * rollup badges, path search filtering, continuous scroll frame timing, and
 * live SSE updates. A single structured JSON summary line is printed to stdout.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
	HubSpaceRecord,
	MirrorChange,
	PathIndexNode,
	PathIndexService,
} from "../src/application/hub/PathIndexService.js";
import type { PathOccupancyService } from "../src/application/hub/PathOccupancyService.js";
import type { WriteReportService } from "../src/application/hub/WriteReportService.js";
import type { RowConcurrencyService } from "../src/application/services/RowConcurrencyService.js";
import { getContainer } from "../src/infrastructure/container/ContainerBootstrap.js";
import { CommonTokens } from "../src/infrastructure/container/tokens/CommonTokens.js";
import { DatabaseTokens } from "../src/infrastructure/container/tokens/DatabaseTokens.js";
import type { ISqliteDatabase } from "../src/infrastructure/database/sqlite/SqlitePort.js";
import {
	type StandaloneServerHandle,
	startStandaloneServer,
} from "../src/presentation/http/StandaloneServer.js";

const DEFAULT_DIRS = 100;
const DEFAULT_FILES_PER_DIR = 100;
const DEFAULT_MAX_DOM_ROWS = 80;
const DEFAULT_MAX_DROP_RATE = 0.25;
const SPACE_IDENTIFIER = "qa-hub-browser";
const WAIT_READY_TIMEOUT_MS = 45_000;
const WAIT_DOM_TIMEOUT_MS = 15_000;
const WAIT_UNTACKED_TIMEOUT_MS = 15_000;
const DROP_FRAME_THRESHOLD_MS = 33.4;
const SEVERE_FRAME_THRESHOLD_MS = 50;
const LONG_TASK_THRESHOLD_MS = 50;

interface CliOptions {
	dirs: number;
	filesPerDir: number;
	maxDomRows: number;
	maxDropRate: number;
	headed: boolean;
	outPath: string | null;
	enforce: boolean;
	help: boolean;
}

interface CheckResult {
	id: string;
	passed: boolean;
	detail: string;
}

interface DomLogEntry {
	tone: string;
	path: string;
	text: string;
}

interface DomStatus {
	state: string;
	text: string;
}

interface DomSnapshot {
	rowCount: number;
	visibleRowCount: number;
	stats: Record<string, number>;
	statuses: DomStatus[];
	searchValue: string | null;
	logEntries: DomLogEntry[];
	rollups: Record<string, string>;
	rootClasses: string[];
	rootAriaExpanded: string | null;
	searchMatchPaths: string[];
	ancestorPaths: string[];
	searchMatchCount: number;
	hubPathCount: number;
	scrollTop: number;
	scrollHeight: number;
	clientHeight: number;
	marker: string | null;
	navigationEntries: number;
	buttons: { expand: boolean; collapse: boolean };
}

interface TelemetrySnapshot {
	rafFrameCount: number;
	rafDroppedFrames: number;
	rafSevereFrames: number;
	rafDropRate: number;
	maxFrameDeltaMs: number;
	p95FrameDeltaMs: number;
	maxDomRows: number;
	longTaskCount: number;
	maxLongTaskMs: number;
	longTaskError: string | null;
}

interface ScrollResult {
	ok: boolean;
	reason?: string;
	maxTop: number;
	scrollHeight: number;
	clientHeight: number;
	finalTop: number;
	maxRowsDuringScroll: number;
	renderedRows: number;
}

interface RowSnapshot {
	found: boolean;
	hidden: boolean;
	claimChips: number;
	planChips: number;
	writer: string;
	source: string | null;
	flashChips: number;
	text: string;
}

interface ScrollSummary {
	maxDomRows: number;
	rafFrameCount: number;
	rafDroppedFrames: number;
	rafSevereFrames: number;
	rafDropRate: number;
	maxFrameDeltaMs: number;
	p95FrameDeltaMs: number;
	longTaskCount: number;
	maxLongTaskMs: number;
}

interface QaSummary {
	status: "pass" | "fail";
	browser: string;
	nodes: number;
	maxDomRows: number;
	scroll: ScrollSummary;
	longTasks: { count: number; maxMs: number };
	sseLiveReflected: boolean;
	consoleErrors: number;
	pageErrors: number;
	checks: CheckResult[];
	failures: string[];
}

interface FixtureInfo {
	space: HubSpaceRecord;
	indexedNodes: number;
	fileCount: number;
	dirCount: number;
	expectedClaims: number;
	expectedPlans: number;
	expectedLocks: number;
	contestedPaths: string[];
	expectedRollupConflictAfterUntracked: number;
	untrackedPath: string;
	livePath: string;
	dirPaths: string[];
	filePaths: string[];
}

interface FixtureOccupancy {
	claims: number;
	plans: number;
	locks: number;
	contestedPaths: string[];
	untrackedPath: string;
	livePath: string;
}

interface ChromeLaunch {
	child: ChildProcess;
	wsUrl: string;
	logs: string[];
}

interface BrowserVersionInfo {
	product: string | null;
	protocolVersion: string | null;
}

type ConsoleMethod = "log" | "info" | "warn" | "error" | "debug";

interface ConsoleCapture {
	restore: () => void;
	lines: string[];
}

interface EvaluateOptions {
	awaitPromise?: boolean;
	timeoutMs?: number;
}

interface WsClient {
	readyState: number;
	on(event: "open", listener: () => void): void;
	on(event: "message", listener: (data: unknown) => void): void;
	on(event: "error", listener: (error: Error) => void): void;
	on(event: "close", listener: (code: number, reason: unknown) => void): void;
	send(data: string, callback?: (error?: Error) => void): void;
	close(): void;
}

type WsConstructor = new (
	url: string,
	options?: { perMessageDeflate?: boolean; maxPayload?: number },
) => WsClient;

interface CdpPendingCommand {
	method: string;
	resolve: (result: Record<string, unknown>) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

type CdpEventListener = (
	params: Record<string, unknown>,
	sessionId?: string,
) => void;

const DOM_SNAPSHOT_EXPRESSION = `(() => {
  const rows = Array.from(document.querySelectorAll(".hub-rows .hub-row"));
  const stats = {};
  for (const span of document.querySelectorAll(".hub-stats > span")) {
    const label = String((span.firstChild && span.firstChild.textContent) || "").trim();
    const valueElement = span.querySelector("b");
    const rawValue = valueElement ? String(valueElement.textContent || "") : "";
    const digits = rawValue.replace(/[^0-9-]/g, "");
    stats[label] = digits.length > 0 && Number.isFinite(Number(digits)) ? Number(digits) : -1;
  }
  const statuses = Array.from(document.querySelectorAll(".hub-status")).map((element) => ({
    state: element.dataset.state || "",
    text: String(element.textContent || "").trim(),
  }));
  const searchInput = document.querySelector(".hub-search");
  const rootRow = document.querySelector('.hub-row[data-path=""]');
  const rollups = {};
  if (rootRow) {
    for (const chip of rootRow.querySelectorAll(".hub-chip.rollup")) {
      const className = Array.from(chip.classList).find((name) => name.startsWith("rollup-"));
      if (className) rollups[className] = String(chip.textContent || "").trim();
    }
  }
  const logEntries = Array.from(document.querySelectorAll(".hub-log li")).map((item) => ({
    tone: item.dataset.tone || "",
    path: item.dataset.path || "",
    text: String(item.textContent || ""),
  }));
  const scroller = document.querySelector(".hub-scroll");
  const buttonLabels = Array.from(document.querySelectorAll("button")).map((button) =>
    String(button.textContent || "").trim(),
  );
  return {
    rowCount: rows.length,
    visibleRowCount: rows.filter((row) => !row.hidden).length,
    stats,
    statuses,
    searchValue: searchInput instanceof HTMLInputElement ? searchInput.value : null,
    logEntries,
    rollups,
    rootClasses: rootRow ? Array.from(rootRow.classList) : [],
    rootAriaExpanded: rootRow ? rootRow.getAttribute("aria-expanded") : null,
    searchMatchPaths: Array.from(document.querySelectorAll(".hub-row.is-search-match")).map(
      (row) => row.dataset.path || "",
    ),
    ancestorPaths: Array.from(document.querySelectorAll(".hub-row.is-ancestor-context")).map(
      (row) => row.dataset.path || "",
    ),
    searchMatchCount: document.querySelectorAll(".hub-row.is-search-match").length,
    hubPathCount: document.querySelectorAll(".hub-row .hub-path").length,
    scrollTop: scroller ? scroller.scrollTop : 0,
    scrollHeight: scroller ? scroller.scrollHeight : 0,
    clientHeight: scroller ? scroller.clientHeight : 0,
    marker: typeof window.__qaHubNoReloadMarker === "string" ? window.__qaHubNoReloadMarker : null,
    navigationEntries: performance.getEntriesByType("navigation").length,
    buttons: {
      expand: buttonLabels.includes("\uBAA8\uB450 \uD3BC\uCE58\uAE30"),
      collapse: buttonLabels.includes("\uBAA8\uB450 \uC811\uAE30"),
    },
  };
})()`;

const TELEMETRY_SCRIPT = `(() => {
  const state = {
    running: false,
    rafId: 0,
    lastTs: 0,
    frameCount: 0,
    deltas: [],
    longTasks: [],
    longTaskObserver: null,
    longTaskError: null,
    domRowMax: 0,
  };
  const sampleRows = () => {
    const count = document.querySelectorAll(".hub-rows .hub-row").length;
    if (count > state.domRowMax) state.domRowMax = count;
    return count;
  };
  const tick = (timestamp) => {
    if (!state.running) return;
    if (state.lastTs > 0) {
      state.deltas.push(timestamp - state.lastTs);
      state.frameCount += 1;
    }
    state.lastTs = timestamp;
    sampleRows();
    state.rafId = requestAnimationFrame(tick);
  };
  window.__qaHubTelemetry = {
    start() {
      if (state.running) return;
      state.running = true;
      state.lastTs = 0;
      state.frameCount = 0;
      state.deltas = [];
      state.longTasks = [];
      state.domRowMax = sampleRows();
      if (!state.longTaskObserver) {
        try {
          state.longTaskObserver = new PerformanceObserver((list) => {
            for (const entry of list.getEntries()) {
              if (entry.duration > ${LONG_TASK_THRESHOLD_MS}) state.longTasks.push(entry.duration);
            }
          });
          state.longTaskObserver.observe({ entryTypes: ["longtask"] });
        } catch (error) {
          state.longTaskError = String(error);
        }
      }
      state.rafId = requestAnimationFrame(tick);
    },
    reset() {
      state.frameCount = 0;
      state.deltas = [];
      state.lastTs = 0;
      state.domRowMax = sampleRows();
    },
    stop() {
      state.running = false;
      if (state.rafId) cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    },
    maxDomRows() {
      return state.domRowMax;
    },
    snapshot() {
      const sorted = [...state.deltas].sort((a, b) => a - b);
      const count = sorted.length;
      const p95Index = count === 0 ? 0 : Math.min(count - 1, Math.ceil(0.95 * count) - 1);
      const dropped = sorted.filter((delta) => delta > ${DROP_FRAME_THRESHOLD_MS}).length;
      const severe = sorted.filter((delta) => delta > ${SEVERE_FRAME_THRESHOLD_MS}).length;
      const maxDelta = count === 0 ? 0 : sorted[count - 1];
      const maxLongTask = state.longTasks.length === 0 ? 0 : Math.max(...state.longTasks);
      return {
        rafFrameCount: count,
        rafDroppedFrames: dropped,
        rafSevereFrames: severe,
        rafDropRate: count === 0 ? 0 : dropped / count,
        maxFrameDeltaMs: maxDelta,
        p95FrameDeltaMs: sorted[p95Index] || 0,
        maxDomRows: state.domRowMax,
        longTaskCount: state.longTasks.length,
        maxLongTaskMs: maxLongTask,
        longTaskError: state.longTaskError,
      };
    },
  };
})();`;

const SCROLL_SCRIPT = `(async () => {
  const scroller = document.querySelector(".hub-scroll");
  if (!scroller) return { ok: false, reason: "missing .hub-scroll" };
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
  const rows = () => document.querySelectorAll(".hub-rows .hub-row").length;
  const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  let maxRows = rows();
  const sample = () => {
    const count = rows();
    if (count > maxRows) maxRows = count;
  };
  const setTop = async (top) => {
    scroller.scrollTop = Math.max(0, Math.min(maxTop, Math.round(top)));
    await frame();
    sample();
  };
  scroller.scrollTop = 0;
  await frame();
  await frame();
  sample();
  const steps = 90;
  const jumps = [0.15, 0.4, 0.7, 0.9, 0.25, 0.55];
  for (let index = 1; index <= steps; index += 1) {
    if (index % 6 === 0) {
      const jump = jumps[(index / 6 - 1) % jumps.length];
      await setTop(maxTop * jump);
    } else {
      await setTop((index / steps) * maxTop);
    }
  }
  for (const fraction of [0, 1, 0.5, 0.25, 0.75, 1, 0]) {
    await setTop(maxTop * fraction);
  }
  await frame();
  sample();
  return {
    ok: true,
    maxTop: maxTop,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    finalTop: scroller.scrollTop,
    maxRowsDuringScroll: maxRows,
    renderedRows: rows(),
  };
})()`;

const ROW_SNAPSHOT_SCRIPT = (path: string): string => `(() => {
  const targetPath = ${JSON.stringify(path)};
  const row = Array.from(document.querySelectorAll(".hub-row")).find(
    (candidate) => candidate.dataset.path === targetPath,
  );
  if (!row) {
    return { found: false, hidden: true, claimChips: 0, planChips: 0, writer: "", source: null, flashChips: 0, text: "" };
  }
  const writer = row.querySelector(".hub-writer");
  const source = row.querySelector(".hub-source");
  return {
    found: true,
    hidden: row.hidden,
    claimChips: row.querySelectorAll(".hub-chip.claim").length,
    planChips: row.querySelectorAll(".hub-chip.plan").length,
    writer: writer ? String(writer.textContent || "").trim() : "",
    source: source ? source.getAttribute("data-source") : null,
    flashChips: row.querySelectorAll(".hub-chip.flash-ok").length,
    text: String(row.textContent || "").trim(),
  };
})()`;

function round(value: number, precision = 3): number {
	const factor = 10 ** precision;
	return Math.round(value * factor) / factor;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function sha256(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

function must<T>(value: T | null | undefined, message: string): T {
	if (value === null || value === undefined) {
		throw new Error(message);
	}
	return value;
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
	if (!arg.startsWith(prefix)) {
		throw new Error(`Unknown option: ${arg}`);
	}
	return { value: arg.slice(prefix.length), nextIndex: index };
}

function parsePositiveInteger(name: string, raw: string): number {
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`${name} must be a positive integer`);
	}
	return value;
}

function parseNonNegativeRate(name: string, raw: string): number {
	const value = Number(raw);
	if (!Number.isFinite(value) || value < 0 || value > 1) {
		throw new Error(`${name} must be a number in [0, 1]`);
	}
	return value;
}

function parseCliOptions(argv: readonly string[]): CliOptions {
	if (argv.includes("--help") || argv.includes("-h")) {
		return {
			dirs: DEFAULT_DIRS,
			filesPerDir: DEFAULT_FILES_PER_DIR,
			maxDomRows: DEFAULT_MAX_DOM_ROWS,
			maxDropRate: DEFAULT_MAX_DROP_RATE,
			headed: false,
			outPath: null,
			enforce: false,
			help: true,
		};
	}
	let dirs = DEFAULT_DIRS;
	let filesPerDir = DEFAULT_FILES_PER_DIR;
	let maxDomRows = DEFAULT_MAX_DOM_ROWS;
	let maxDropRate = DEFAULT_MAX_DROP_RATE;
	let headed = false;
	let outPath: string | null = null;
	let enforce = false;

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === undefined) continue;
		if (!arg.startsWith("--")) {
			throw new Error(`Unexpected argument: ${arg}`);
		}
		if (arg === "--") continue;
		if (arg === "--headed") {
			headed = true;
			continue;
		}
		if (arg === "--enforce") {
			enforce = true;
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
		if (arg === "--max-dom-rows" || arg.startsWith("--max-dom-rows=")) {
			const parsed = readOptionValue(argv, index, "--max-dom-rows");
			index = parsed.nextIndex;
			maxDomRows = parsePositiveInteger(
				"--max-dom-rows",
				parsed.value,
			);
			continue;
		}
		if (arg === "--max-drop-rate" || arg.startsWith("--max-drop-rate=")) {
			const parsed = readOptionValue(argv, index, "--max-drop-rate");
			index = parsed.nextIndex;
			maxDropRate = parseNonNegativeRate(
				"--max-drop-rate",
				parsed.value,
			);
			continue;
		}
		if (arg === "--out" || arg.startsWith("--out=")) {
			const parsed = readOptionValue(argv, index, "--out");
			index = parsed.nextIndex;
			if (parsed.value.trim().length === 0) {
				throw new Error("--out requires a path");
			}
			outPath = resolve(parsed.value);
			continue;
		}
		throw new Error(`Unknown option: ${arg}`);
	}

	return {
		dirs,
		filesPerDir,
		maxDomRows,
		maxDropRate,
		headed,
		outPath,
		enforce,
		help: false,
	};
}

function usage(): string {
	return [
		"Usage: pnpm run qa:hub:browser -- [options]",
		"",
		"Options:",
		`  --dirs <n>                Directory count (default: ${DEFAULT_DIRS})`,
		`  --files-per-dir <n>       Files per directory (default: ${DEFAULT_FILES_PER_DIR})`,
		`  --max-dom-rows <n>        Max .hub-rows row slots (default: ${DEFAULT_MAX_DOM_ROWS})`,
		`  --max-drop-rate <n>       Max rAF frame drop rate in [0,1] (default: ${DEFAULT_MAX_DROP_RATE})`,
		"  --headed                  Launch a visible, unthrottled Chrome window",
		"  --out <path>              Write the full JSON artifact to a path",
		"  --enforce                 Exit 1 when any assertion fails",
		"  --help                    Show this help",
		"",
		"Browser discovery order: CHROME_PATH, PUPPETEER_EXECUTABLE_PATH, then",
		"standard Chrome/Chromium paths on macOS, Linux (PATH), and Windows.",
	].join("\n");
}

function formatConsoleArg(value: unknown): string {
	if (typeof value === "string") return value;
	if (value instanceof Error) return value.message;
	try {
		const serialized = JSON.stringify(value);
		return serialized === undefined ? String(value) : serialized;
	} catch {
		return String(value);
	}
}

function captureConsole(): ConsoleCapture {
	const host = console as unknown as Record<
		ConsoleMethod,
		(...args: unknown[]) => void
	>;
	const original: Record<ConsoleMethod, (...args: unknown[]) => void> = {
		log: host.log,
		info: host.info,
		warn: host.warn,
		error: host.error,
		debug: host.debug,
	};
	const lines: string[] = [];
	const record = (...args: unknown[]) => {
		if (lines.length >= 4_000) return;
		lines.push(args.map(formatConsoleArg).join(" "));
	};
	host.log = record;
	host.info = record;
	host.warn = record;
	host.error = record;
	host.debug = record;
	return {
		restore: () => {
			host.log = original.log;
			host.info = original.info;
			host.warn = original.warn;
			host.error = original.error;
			host.debug = original.debug;
		},
		lines,
	};
}

function removeTempDir(path: string | null | undefined): void {
	if (!path) return;
	try {
		rmSync(path, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 100,
		});
	} catch {
		// Best effort cleanup; temp directories live outside the repository.
	}
}

function isExecutableFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function stripQuotes(value: string): string {
	const trimmed = value.trim();
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

function findOnPath(names: readonly string[]): string | null {
	const pathValue = process.env.PATH ?? "";
	const separators =
		process.platform === "win32" ? [";"] : [":", ";"];
	const directories = pathValue
		.split(new RegExp(`[${separators.join("")}]`))
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	const extensions =
		process.platform === "win32"
			? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")
			: [""];
	for (const name of names) {
		for (const directory of directories) {
			for (const extension of extensions) {
				const candidate = join(
					directory,
					process.platform === "win32" &&
						extension.length > 0 &&
						!name.toLowerCase().endsWith(extension.toLowerCase())
						? `${name}${extension}`
						: name,
				);
				if (isExecutableFile(candidate)) return candidate;
			}
		}
	}
	return null;
}

function resolveEnvExecutable(raw: string): string | null {
	const value = stripQuotes(raw);
	if (value.length === 0) return null;
	if (
		value.includes("/") ||
		value.includes("\\") ||
		/^[A-Za-z]:/.test(value)
	) {
		return isExecutableFile(value) ? value : null;
	}
	return findOnPath([value]);
}

function discoverBrowser(): { path: string; source: string } {
	for (const envName of ["CHROME_PATH", "PUPPETEER_EXECUTABLE_PATH"]) {
		const raw = process.env[envName];
		if (!raw || raw.trim().length === 0) continue;
		const found = resolveEnvExecutable(raw);
		if (found) return { path: found, source: envName };
	}

	if (process.platform === "darwin") {
		const candidates = [
			"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
			"/Applications/Chromium.app/Contents/MacOS/Chromium",
		];
		for (const candidate of candidates) {
			if (isExecutableFile(candidate)) {
				return { path: candidate, source: "macOS standard path" };
			}
		}
	} else if (process.platform === "linux") {
		const found = findOnPath(["google-chrome", "chromium", "chromium-browser"]);
		if (found) return { path: found, source: "PATH" };
	} else if (process.platform === "win32") {
		const bases = [
			process.env.ProgramFiles,
			process.env["ProgramFiles(x86)"],
			process.env.LOCALAPPDATA,
		].filter(
			(base): base is string =>
				typeof base === "string" && base.trim().length > 0,
		);
		for (const base of bases) {
			const candidate = join(
				base,
				"Google",
				"Chrome",
				"Application",
				"chrome.exe",
			);
			if (isExecutableFile(candidate)) {
				return { path: candidate, source: "Windows standard path" };
			}
		}
	}

	throw new Error(
		"Chrome/Chromium executable not found. Set CHROME_PATH or PUPPETEER_EXECUTABLE_PATH, or install Chrome/Chromium in a standard location.",
	);
}

function loadWebSocketConstructor(): WsConstructor {
	const require = createRequire(import.meta.url);
	const loaded = require("ws") as unknown;
	if (typeof loaded === "function") {
		return loaded as WsConstructor;
	}
	if (typeof loaded === "object" && loaded !== null) {
		const record = loaded as { WebSocket?: unknown; default?: unknown };
		const candidate = record.WebSocket ?? record.default;
		if (typeof candidate === "function") {
			return candidate as WsConstructor;
		}
	}
	throw new Error("The installed 'ws' package did not expose a WebSocket constructor");
}

function toUtf8(data: unknown): string {
	if (typeof data === "string") return data;
	if (Buffer.isBuffer(data)) return data.toString("utf8");
	if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
	if (Array.isArray(data) && data.every((part) => Buffer.isBuffer(part))) {
		return Buffer.concat(data as Buffer[]).toString("utf8");
	}
	return String(data);
}

class CdpClient {
	private readonly websocket: WsClient;
	private readonly pending = new Map<number, CdpPendingCommand>();
	private readonly listeners = new Map<string, Set<CdpEventListener>>();
	private nextId = 1;
	private closed = false;
	private closeReason = "CDP connection closed";

	private constructor(websocket: WsClient) {
		this.websocket = websocket;
		websocket.on("message", (data: unknown) => {
			this.handleMessage(toUtf8(data));
		});
		websocket.on("error", (error: Error) => {
			this.handleSocketFailure(`CDP socket error: ${error.message}`);
		});
		websocket.on("close", (code: number, reason: unknown) => {
			const reasonText = toUtf8(reason);
			this.handleSocketFailure(
				`CDP connection closed (code ${code}${reasonText ? `, ${reasonText}` : ""})`,
			);
		});
	}

	static connect(url: string, timeoutMs = 10_000): Promise<CdpClient> {
		const WebSocketConstructor = loadWebSocketConstructor();
		return new Promise<CdpClient>((resolvePromise, rejectPromise) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const finish = (error: Error | null, client?: CdpClient) => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) clearTimeout(timer);
				if (error) rejectPromise(error);
				else if (client) resolvePromise(client);
			};
			let websocket: WsClient;
			try {
				websocket = new WebSocketConstructor(url, {
					perMessageDeflate: false,
					maxPayload: 100 * 1024 * 1024,
				});
			} catch (error) {
				rejectPromise(
					new Error(
						`Failed to construct CDP WebSocket: ${
							error instanceof Error ? error.message : String(error)
						}`,
					),
				);
				return;
			}
			timer = setTimeout(() => {
				try {
					websocket.close();
				} catch {
					// Ignore close failures on timeout.
				}
				finish(new Error(`Timed out after ${timeoutMs}ms connecting to CDP at ${url}`));
			}, timeoutMs);
			websocket.on("open", () => {
				finish(null, new CdpClient(websocket));
			});
			websocket.on("error", (error: Error) => {
				finish(new Error(`CDP WebSocket error before open: ${error.message}`));
			});
			websocket.on("close", (code: number) => {
				finish(new Error(`CDP WebSocket closed before open (code ${code})`));
			});
		});
	}

	on(method: string, listener: CdpEventListener): () => void {
		let listeners = this.listeners.get(method);
		if (!listeners) {
			listeners = new Set();
			this.listeners.set(method, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners?.delete(listener);
		};
	}

	send(
		method: string,
		params: Record<string, unknown> = {},
		sessionId?: string,
		timeoutMs = 20_000,
	): Promise<Record<string, unknown>> {
		if (this.closed) {
			return Promise.reject(new Error(this.closeReason));
		}
		const id = this.nextId;
		this.nextId += 1;
		return new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				rejectPromise(
					new Error(`CDP command '${method}' timed out after ${timeoutMs}ms`),
				);
			}, timeoutMs);
			this.pending.set(id, {
				method,
				resolve: resolvePromise,
				reject: rejectPromise,
				timer,
			});
			const payload =
				sessionId === undefined
					? { id, method, params }
					: { id, method, params, sessionId };
			try {
				this.websocket.send(JSON.stringify(payload), (error?: Error) => {
					if (!error) return;
					const pending = this.pending.get(id);
					if (!pending) return;
					clearTimeout(pending.timer);
					this.pending.delete(id);
					pending.reject(
						new Error(
							`Failed to send CDP command '${method}': ${error.message}`,
						),
					);
				});
			} catch (error) {
				const pending = this.pending.get(id);
				if (pending) {
					clearTimeout(pending.timer);
					this.pending.delete(id);
				}
				rejectPromise(
					new Error(
						`Failed to send CDP command '${method}': ${
							error instanceof Error ? error.message : String(error)
						}`,
					),
				);
			}
		});
	}

	close(): void {
		if (this.closed) return;
		this.handleSocketFailure("CDP connection closed by client");
		try {
			this.websocket.close();
		} catch {
			// Ignore close failures.
		}
	}

	private handleMessage(text: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			return;
		}
		if (typeof parsed !== "object" || parsed === null) return;
		const message = parsed as {
			id?: number;
			method?: string;
			params?: Record<string, unknown>;
			sessionId?: string;
			result?: Record<string, unknown>;
			error?: { code?: number; message?: string; data?: unknown };
		};
		if (typeof message.id === "number") {
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			clearTimeout(pending.timer);
			if (message.error) {
				const code =
					typeof message.error.code === "number"
						? ` ${message.error.code}`
						: "";
				pending.reject(
					new Error(
						`CDP '${pending.method}' error${code}: ${
							message.error.message ?? "unknown error"
						}`,
					),
				);
				return;
			}
			pending.resolve(message.result ?? {});
			return;
		}
		if (typeof message.method !== "string") return;
		const listeners = this.listeners.get(message.method);
		if (!listeners) return;
		for (const listener of [...listeners]) {
			try {
				listener(message.params ?? {}, message.sessionId);
			} catch {
				// Listener errors must not break the CDP transport.
			}
		}
	}

	private handleSocketFailure(reason: string): void {
		if (this.closed) return;
		this.closed = true;
		this.closeReason = reason;
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(new Error(`${pending.method}: ${reason}`));
		}
		this.pending.clear();
	}
}

function formatRemoteObject(value: unknown): string {
	if (typeof value !== "object" || value === null) return String(value);
	const remote = value as {
		value?: unknown;
		description?: string;
		unserializableValue?: string;
		type?: string;
	};
	if (Object.hasOwn(remote, "value")) {
		return typeof remote.value === "string"
			? remote.value
			: formatConsoleArg(remote.value);
	}
	return remote.description ?? remote.unserializableValue ?? remote.type ?? "?";
}

function formatExceptionDetails(value: unknown): string {
	if (typeof value !== "object" || value === null) return String(value);
	const details = value as {
		text?: string;
		exception?: { description?: string; value?: unknown };
		url?: string;
		lineNumber?: number;
		columnNumber?: number;
	};
	const exception = details.exception;
	const description =
		typeof exception?.description === "string"
			? exception.description
			: exception?.value !== undefined
				? String(exception.value)
				: "";
	const message = [details.text, description].filter(Boolean).join(": ");
	const location =
		details.url !== undefined
			? ` (${details.url}:${String(details.lineNumber ?? 0)}:${String(
					details.columnNumber ?? 0,
				)})`
			: "";
	return `${message || "Uncaught exception"}${location}`;
}

function fetchBrowserVersion(wsUrl: string): Promise<BrowserVersionInfo> {
	return (async () => {
		try {
			const parsed = new URL(wsUrl);
			const response = await fetch(
				`http://${parsed.hostname}:${parsed.port}/json/version`,
				{ signal: AbortSignal.timeout(3_000) },
			);
			if (!response.ok) return { product: null, protocolVersion: null };
			const body = (await response.json()) as {
				Browser?: unknown;
				"Protocol-Version"?: unknown;
			};
			return {
				product:
					typeof body.Browser === "string" ? body.Browser : null,
				protocolVersion:
					typeof body["Protocol-Version"] === "string"
						? body["Protocol-Version"]
						: null,
			};
		} catch {
			return { product: null, protocolVersion: null };
		}
	})();
}

function launchChrome(
	browserPath: string,
	headed: boolean,
	userDataDir: string,
): Promise<ChromeLaunch> {
	return (async () => {
		const args = [
			`--user-data-dir=${userDataDir}`,
			"--remote-debugging-port=0",
			"--no-first-run",
			"--no-default-browser-check",
			"--disable-background-timer-throttling",
			"--disable-renderer-backgrounding",
			"--disable-backgrounding-occluded-windows",
			"--window-size=1440,900",
			...(headed ? [] : ["--headless=new"]),
			"--remote-allow-origins=*",
			// Restricted CI/container sandboxes can block Chrome's own sandbox
			// and GPU helper processes; software rendering keeps frames stable.
			"--no-sandbox",
			"--disable-gpu",
			"--disable-dev-shm-usage",
			"--disable-extensions",
			"--disable-default-apps",
			"--disable-sync",
			"--disable-component-update",
			"--metrics-recording-only",
			"--mute-audio",
			"about:blank",
		];
		const child = spawn(browserPath, args, {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const logs: string[] = [];
		const appendLogLine = (line: string) => {
			const trimmed = line.trim();
			if (trimmed.length === 0) return;
			logs.push(trimmed);
			if (logs.length > 400) logs.shift();
		};
		let stderrBuffer = "";
		let stderrRemainder = "";
		let stdoutRemainder = "";
		const onStdoutData = (chunk: Buffer | string) => {
			const text =
				typeof chunk === "string" ? chunk : chunk.toString("utf8");
			const combined = stdoutRemainder + text;
			const lines = combined.split(/\r?\n/);
			stdoutRemainder = lines.pop() ?? "";
			for (const line of lines) appendLogLine(line);
		};
		child.stdout?.on("data", onStdoutData);

		const wsUrl = await new Promise<string>((resolvePromise, rejectPromise) => {
			let settled = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			let portPoll: ReturnType<typeof setInterval> | undefined;
			const finish = (error: Error | null, url?: string) => {
				if (settled) return;
				settled = true;
				if (timer !== undefined) clearTimeout(timer);
				if (portPoll !== undefined) clearInterval(portPoll);
				if (error) {
					try {
						child.kill("SIGKILL");
					} catch {
						// The process may already have exited.
					}
					rejectPromise(error);
				} else if (url) {
					resolvePromise(url);
				}
			};
			const stderrMatcher = (chunk: Buffer | string) => {
				const text =
					typeof chunk === "string" ? chunk : chunk.toString("utf8");
				stderrBuffer += text;
				if (stderrBuffer.length > 262_144) {
					stderrBuffer = stderrBuffer.slice(-262_144);
				}
				const combined = stderrRemainder + text;
				const lines = combined.split(/\r?\n/);
				stderrRemainder = lines.pop() ?? "";
				for (const line of lines) appendLogLine(line);
				if (settled) return;
				const match = /DevTools listening on (ws:\/\/\S+)/.exec(stderrBuffer);
				if (match?.[1]) finish(null, match[1]);
			};
			child.stderr?.on("data", stderrMatcher);
			child.once("error", (error: Error) => {
				finish(new Error(`Failed to launch Chrome: ${error.message}`));
			});
			child.once("exit", (code: number | null, signal: string | null) => {
				if (settled) return;
				const tail = logs.slice(-8).join("\n");
				finish(
					new Error(
						`Chrome exited before DevTools was ready (code=${String(
							code,
						)}, signal=${String(signal)}): ${tail}`,
					),
				);
			});
			portPoll = setInterval(() => {
				if (settled) return;
				try {
					const activePortFile = join(userDataDir, "DevToolsActivePort");
					if (!existsSync(activePortFile)) return;
					const lines = readFileSync(activePortFile, "utf8").split(/\r?\n/);
					const port = Number(lines[0] ?? "");
					const pathLine = (lines[1] ?? "").trim();
					if (
						Number.isInteger(port) &&
						port > 0 &&
						pathLine.startsWith("/")
					) {
						finish(null, `ws://127.0.0.1:${port}${pathLine}`);
					}
				} catch {
					// Keep waiting until the bounded timeout.
				}
			}, 100);
			timer = setTimeout(() => {
				const tail = logs.slice(-8).join("\n");
				finish(
					new Error(
						`Timed out after 20000ms waiting for Chrome DevTools endpoint: ${tail}`,
					),
				);
			}, 20_000);
		});

		return { child, wsUrl, logs };
	})();
}

async function waitForProcessExit(
	child: ChildProcess,
	timeoutMs: number,
): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) return true;
	return new Promise<boolean>((resolvePromise) => {
		let settled = false;
		const finish = (exited: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			child.off("exit", onExit);
			resolvePromise(exited);
		};
		const onExit = () => finish(true);
		const timer = setTimeout(() => finish(false), timeoutMs);
		child.once("exit", onExit);
	});
}

async function evaluateValue<T>(
	client: CdpClient,
	sessionId: string,
	expression: string,
	options: EvaluateOptions = {},
): Promise<T> {
	const response = await client.send(
		"Runtime.evaluate",
		{
			expression,
			returnByValue: true,
			awaitPromise: options.awaitPromise === true,
			userGesture: true,
		},
		sessionId,
		options.timeoutMs,
	);
	const exceptionDetails = response.exceptionDetails as
		| {
				text?: string;
				exception?: { description?: string; value?: unknown };
				lineNumber?: number;
				columnNumber?: number;
		  }
		| undefined;
	if (exceptionDetails) {
		const message =
			exceptionDetails.exception?.description ??
			exceptionDetails.text ??
			"Runtime.evaluate threw";
		throw new Error(`Page evaluation failed: ${message}`);
	}
	const remote = response.result as
		| { value?: unknown; description?: string; type?: string }
		| undefined;
	if (!remote || !("value" in remote)) {
		return undefined as T;
	}
	return remote.value as T;
}

async function waitForValue<T>(
	probe: () => Promise<T>,
	predicate: (value: T) => boolean,
	timeoutMs: number,
	intervalMs: number,
	description: string,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let lastValue: T | undefined;
	let lastError: unknown;
	while (Date.now() < deadline) {
		try {
			lastValue = await probe();
			if (predicate(lastValue)) return lastValue;
		} catch (error) {
			lastError = error;
		}
		await sleep(intervalMs);
	}
	const errorSuffix =
		lastError instanceof Error ? ` lastError=${lastError.message}` : "";
	const valueSuffix =
		lastValue === undefined
			? ""
			: ` last=${JSON.stringify(lastValue).slice(0, 800)}`;
	throw new Error(
		`Timed out after ${timeoutMs}ms waiting for ${description}${errorSuffix}${valueSuffix}`,
	);
}

async function captureDom(
	client: CdpClient,
	sessionId: string,
): Promise<DomSnapshot> {
	return evaluateValue<DomSnapshot>(
		client,
		sessionId,
		DOM_SNAPSHOT_EXPRESSION,
	);
}

const EMPTY_TELEMETRY: TelemetrySnapshot = {
	rafFrameCount: 0,
	rafDroppedFrames: 0,
	rafSevereFrames: 0,
	rafDropRate: 0,
	maxFrameDeltaMs: 0,
	p95FrameDeltaMs: 0,
	maxDomRows: 0,
	longTaskCount: 0,
	maxLongTaskMs: 0,
	longTaskError: null,
};

async function captureTelemetry(
	client: CdpClient,
	sessionId: string,
): Promise<TelemetrySnapshot> {
	const value = await evaluateValue<Partial<TelemetrySnapshot> | null>(
		client,
		sessionId,
		"window.__qaHubTelemetry ? window.__qaHubTelemetry.snapshot() : null",
	);
	if (!value || typeof value !== "object") {
		return { ...EMPTY_TELEMETRY };
	}
	return {
		rafFrameCount:
			typeof value.rafFrameCount === "number" ? value.rafFrameCount : 0,
		rafDroppedFrames:
			typeof value.rafDroppedFrames === "number"
				? value.rafDroppedFrames
				: 0,
		rafSevereFrames:
			typeof value.rafSevereFrames === "number"
				? value.rafSevereFrames
				: 0,
		rafDropRate:
			typeof value.rafDropRate === "number" ? value.rafDropRate : 0,
		maxFrameDeltaMs:
			typeof value.maxFrameDeltaMs === "number"
				? value.maxFrameDeltaMs
				: 0,
		p95FrameDeltaMs:
			typeof value.p95FrameDeltaMs === "number"
				? value.p95FrameDeltaMs
				: 0,
		maxDomRows:
			typeof value.maxDomRows === "number" ? value.maxDomRows : 0,
		longTaskCount:
			typeof value.longTaskCount === "number" ? value.longTaskCount : 0,
		maxLongTaskMs:
			typeof value.maxLongTaskMs === "number" ? value.maxLongTaskMs : 0,
		longTaskError:
			typeof value.longTaskError === "string" ? value.longTaskError : null,
	};
}

async function waitForDom(
	client: CdpClient,
	sessionId: string,
	predicate: (snapshot: DomSnapshot) => boolean,
	description: string,
	timeoutMs = WAIT_DOM_TIMEOUT_MS,
): Promise<DomSnapshot> {
	return waitForValue(
		() => captureDom(client, sessionId),
		predicate,
		timeoutMs,
		60,
		description,
	);
}

async function clickButton(
	client: CdpClient,
	sessionId: string,
	label: string,
): Promise<void> {
	const result = await evaluateValue<{ ok: boolean }>(
		client,
		sessionId,
		`(() => {
  const targetLabel = ${JSON.stringify(label)};
  const button = Array.from(document.querySelectorAll("button")).find(
    (candidate) => String(candidate.textContent || "").trim() === targetLabel,
  );
  if (!button) return { ok: false };
  button.click();
  return { ok: true };
})()`,
	);
	if (!result?.ok) {
		throw new Error(`Button not found: ${label}`);
	}
}

async function waitForAnimationFrames(
	client: CdpClient,
	sessionId: string,
	frames = 2,
): Promise<void> {
	await evaluateValue<boolean>(
		client,
		sessionId,
		`new Promise((resolve) => {
  let remaining = ${frames};
  const step = () => {
    remaining -= 1;
    if (remaining <= 0) resolve(true);
    else requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
})`,
		{ awaitPromise: true, timeoutMs: 10_000 },
	);
}

async function setSearchValue(
	client: CdpClient,
	sessionId: string,
	value: string,
): Promise<void> {
	const result = await evaluateValue<{ ok: boolean }>(
		client,
		sessionId,
		`(() => {
  const input = document.querySelector(".hub-search");
  if (!(input instanceof HTMLInputElement)) return { ok: false };
  input.value = ${JSON.stringify(value)};
  input.dispatchEvent(new Event("input", { bubbles: true }));
  return { ok: true };
})()`,
	);
	if (!result?.ok) {
		throw new Error("Path search input (.hub-search) not found");
	}
}

function createWorkspaceFiles(
	root: string,
	dirs: number,
	filesPerDir: number,
): { dirPaths: string[]; filePaths: string[] } {
	const dirPaths: string[] = [];
	const filePaths: string[] = [];
	for (let directory = 0; directory < dirs; directory += 1) {
		const padDir = String(directory).padStart(3, "0");
		const dirName = `dir-${padDir}`;
		const dirPath = join(root, dirName);
		mkdirSync(dirPath, { recursive: true });
		dirPaths.push(dirName);
		for (let file = 0; file < filesPerDir; file += 1) {
			const padFile = String(file).padStart(3, "0");
			const fileName = `file-${padFile}.ts`;
			const relPath = `${dirName}/${fileName}`;
			const content = `export const qaHubPath_${directory}_${file} = ${
				directory * filesPerDir + file
			};\n`;
			writeFileSync(join(dirPath, fileName), content, "utf8");
			filePaths.push(relPath);
		}
	}
	return { dirPaths, filePaths };
}

function buildOccupancyFixture(params: {
	occupancy: PathOccupancyService;
	concurrency: RowConcurrencyService;
	space: HubSpaceRecord;
	dirPaths: string[];
	filePaths: string[];
	indexedNodes: PathIndexNode[];
}): FixtureOccupancy {
	const { occupancy, concurrency, space, dirPaths, filePaths, indexedNodes } =
		params;
	const nodesByPath = new Map(
		indexedNodes.map((node) => [node.path, node] as const),
	);
	const ttlMs = 3_600_000;
	const claimedPaths = new Set<string>();
	const plannedPaths = new Set<string>();
	const contestedPaths = new Set<string>();
	let claims = 0;
	let plans = 0;
	let locks = 0;

	const topDirPath = dirPaths[dirPaths.length - 1] ?? "";
	const topDirNode = nodesByPath.get(topDirPath);
	const filesOutsideTop =
		topDirPath.length > 0
			? filePaths.filter((path) => !path.startsWith(`${topDirPath}/`))
			: [];
	const operationFiles =
		filesOutsideTop.length > 0 ? filesOutsideTop : filePaths;
	const reservedLivePath =
		operationFiles.length > 1
			? operationFiles[operationFiles.length - 1]
			: undefined;

	if (topDirNode) {
		occupancy.plan({
			space: space.identifier,
			paths: [topDirPath],
			agentId: "qa-planner-top",
			planId: "qa-plan-top-dir",
			notice: "QA top-level directory plan",
			ttlMs,
		});
		plans += 1;
		plannedPaths.add(topDirPath);
		if (filesOutsideTop.length > 0) {
			occupancy.claim({
				space: space.identifier,
				paths: [topDirPath],
				agentId: "qa-claimer-top",
				notice: "QA top-level directory claim",
				ttlMs,
			});
			claims += 1;
			claimedPaths.add(topDirPath);
			contestedPaths.add(topDirPath);
		}
	}

	const nestedConflictPath = operationFiles[0];
	let untrackedPath = "";
	if (nestedConflictPath) {
		occupancy.claim({
			space: space.identifier,
			paths: [nestedConflictPath],
			agentId: "qa-nested-claimer",
			notice: "QA nested path claim",
			ttlMs,
		});
		claims += 1;
		claimedPaths.add(nestedConflictPath);
		occupancy.plan({
			space: space.identifier,
			paths: [nestedConflictPath],
			agentId: "qa-nested-planner",
			planId: "qa-plan-nested-conflict",
			notice: "QA nested path plan",
			ttlMs,
		});
		plans += 1;
		plannedPaths.add(nestedConflictPath);
		contestedPaths.add(nestedConflictPath);
		untrackedPath = nestedConflictPath;
	}

	const desiredClaims = Math.min(40, filePaths.length + (topDirNode ? 1 : 0));
	for (const path of operationFiles) {
		if (claims >= desiredClaims) break;
		if (
			path === reservedLivePath ||
			claimedPaths.has(path) ||
			plannedPaths.has(path)
		) {
			continue;
		}
		occupancy.claim({
			space: space.identifier,
			paths: [path],
			agentId: `qa-claimer-${claims % 6}`,
			notice: `QA claim ${claims}`,
			ttlMs,
		});
		claims += 1;
		claimedPaths.add(path);
	}

	const desiredPlans = Math.min(20, filePaths.length + (topDirNode ? 1 : 0));
	for (const path of operationFiles) {
		if (plans >= desiredPlans) break;
		if (
			path === reservedLivePath ||
			claimedPaths.has(path) ||
			plannedPaths.has(path)
		) {
			continue;
		}
		occupancy.plan({
			space: space.identifier,
			paths: [path],
			agentId: `qa-planner-${plans % 5}`,
			planId: `qa-plan-${plans}`,
			notice: `QA plan ${plans}`,
			ttlMs,
		});
		plans += 1;
		plannedPaths.add(path);
	}

	const livePath =
		reservedLivePath ??
		operationFiles.find(
			(path) =>
				!claimedPaths.has(path) &&
				!plannedPaths.has(path) &&
				path !== untrackedPath,
		) ??
		filePaths.find(
			(path) => !claimedPaths.has(path) && path !== untrackedPath,
		) ??
		filePaths[0] ??
		topDirPath;

	const desiredTotalLocks = Math.min(60, indexedNodes.length);
	let explicitLocks = 0;
	const lockedPaths = new Set<string>();
	const lockTopDirPath =
		dirPaths.find(
			(path) =>
				!claimedPaths.has(path) &&
				path !== livePath &&
				!livePath.startsWith(`${path}/`),
		) ?? null;
	if (lockTopDirPath) {
		const candidateTopDirNode = nodesByPath.get(lockTopDirPath);
		if (candidateTopDirNode && claims + explicitLocks < desiredTotalLocks) {
			concurrency.claimLock({
				tableId: space.tableId,
				nodeId: candidateTopDirNode.id,
				ownerId: "qa-lock-owner-top",
				ttlMs,
				note: "QA top-level directory lock",
			});
			explicitLocks += 1;
			lockedPaths.add(lockTopDirPath);
		}
	}
	const lockedNodeIds = new Set<string>();
	const lockTopDirNode = lockTopDirPath
		? nodesByPath.get(lockTopDirPath)
		: undefined;
	if (lockTopDirNode) lockedNodeIds.add(lockTopDirNode.id);
	for (const path of filePaths) {
		if (claims + explicitLocks >= desiredTotalLocks) break;
		if (
			claimedPaths.has(path) ||
			plannedPaths.has(path) ||
			path === livePath ||
			lockedPaths.has(path) ||
			(lockTopDirPath !== null && path.startsWith(`${lockTopDirPath}/`))
		) {
			continue;
		}
		const node = nodesByPath.get(path);
		if (!node || lockedNodeIds.has(node.id)) continue;
		concurrency.claimLock({
			tableId: space.tableId,
			nodeId: node.id,
			ownerId: `qa-lock-owner-${explicitLocks % 4}`,
			ttlMs,
			note: `QA nested file lock ${path}`,
		});
		lockedNodeIds.add(node.id);
		lockedPaths.add(path);
		explicitLocks += 1;
	}
	locks = claims + explicitLocks;

	return {
		claims,
		plans,
		locks,
		contestedPaths: [...contestedPaths],
		untrackedPath: untrackedPath || livePath,
		livePath,
	};
}

async function createFixture(params: {
	dirs: number;
	filesPerDir: number;
	workspaceRoot: string;
	spaceIdentifier: string;
}): Promise<FixtureInfo> {
	const { dirs, filesPerDir, workspaceRoot, spaceIdentifier } = params;
	const { dirPaths, filePaths } = createWorkspaceFiles(
		workspaceRoot,
		dirs,
		filesPerDir,
	);
	const canonicalRoot = realpathSync(workspaceRoot);
	const container = getContainer();
	const db = await container.resolve<ISqliteDatabase>(
		DatabaseTokens.DATABASE_CONNECTION,
	);
	const pathIndex = await container.resolve<PathIndexService>(
		CommonTokens.PATH_INDEX_SERVICE,
	);
	const occupancy = await container.resolve<PathOccupancyService>(
		CommonTokens.PATH_OCCUPANCY_SERVICE,
	);
	const concurrency = await container.resolve<RowConcurrencyService>(
		CommonTokens.ROW_CONCURRENCY_SERVICE,
	);
	const journalMode = db
		.query<{ journal_mode: string }, []>("PRAGMA journal_mode")
		.get()
		?.journal_mode?.toLowerCase();
	if (journalMode !== "wal") {
		throw new Error(
			`Expected temp SQLite database to be in WAL mode, got '${String(
				journalMode,
			)}'`,
		);
	}

	const space = pathIndex.createSpace({
		identifier: spaceIdentifier,
		rootPath: canonicalRoot,
		sourceRootPath: workspaceRoot,
		mode: "advisory",
	});
	const changes: MirrorChange[] = filePaths.map((path, index) => ({
		op: "created",
		path,
		kind: "file",
		size: 40,
		mtime: 1 + index,
		contentHash: sha256(`qa-hub-file:${path}`),
	}));
	pathIndex.applyMirrorChanges(space.tableId, changes, {
		emitEvents: false,
	});
	const indexed = pathIndex.listIndexedPaths(space.tableId);
	const files = indexed.filter((node) => node.kind === "file");
	const directories = indexed.filter(
		(node) => node.kind === "dir" && node.path !== "",
	);
	const expectedFiles = dirs * filesPerDir;
	if (files.length !== expectedFiles) {
		throw new Error(
			`Expected ${expectedFiles} indexed files, got ${files.length}`,
		);
	}
	if (indexed.length !== expectedFiles + dirs + 1) {
		throw new Error(
			`Expected ${expectedFiles + dirs + 1} indexed nodes, got ${indexed.length}`,
		);
	}
	if (directories.length !== dirs) {
		throw new Error(
			`Expected ${dirs} indexed directories, got ${directories.length}`,
		);
	}
	const occupancyFixture = buildOccupancyFixture({
		occupancy,
		concurrency,
		space,
		dirPaths,
		filePaths,
		indexedNodes: indexed,
	});
	const expectedRollupConflictAfterUntracked =
		occupancyFixture.contestedPaths.length + 1;
	return {
		space,
		indexedNodes: indexed.length,
		fileCount: files.length,
		dirCount: directories.length,
		expectedClaims: occupancyFixture.claims,
		expectedPlans: occupancyFixture.plans,
		expectedLocks: occupancyFixture.locks,
		contestedPaths: occupancyFixture.contestedPaths,
		expectedRollupConflictAfterUntracked,
		untrackedPath: occupancyFixture.untrackedPath,
		livePath: occupancyFixture.livePath,
		dirPaths,
		filePaths,
	};
}

async function fetchBoardSummary(
	serverUrl: string,
	spaceIdentifier: string,
): Promise<{
	nodes: number;
	files: number;
	claims: number;
	plans: number;
	locks: number;
}> {
	const response = await fetch(
		`${serverUrl}/api/hub/board?space=${encodeURIComponent(spaceIdentifier)}`,
		{ headers: { Accept: "application/json" } },
	);
	if (!response.ok) {
		throw new Error(`GET /api/hub/board failed with HTTP ${response.status}`);
	}
	const body = (await response.json()) as {
		success?: boolean;
		data?: {
			nodes?: Array<{ kind?: string }>;
			claims?: unknown[];
			plans?: unknown[];
			locks?: unknown[];
		};
	};
	if (!body.success || !body.data) {
		throw new Error("GET /api/hub/board returned an invalid payload");
	}
	const nodes = Array.isArray(body.data.nodes) ? body.data.nodes : [];
	return {
		nodes: nodes.length,
		files: nodes.filter((node) => node.kind === "file").length,
		claims: Array.isArray(body.data.claims) ? body.data.claims.length : 0,
		plans: Array.isArray(body.data.plans) ? body.data.plans.length : 0,
		locks: Array.isArray(body.data.locks) ? body.data.locks.length : 0,
	};
}

function ancestorPathsOf(path: string): string[] {
	const ancestors: string[] = [];
	let current = path;
	for (;;) {
		const slash = current.lastIndexOf("/");
		if (slash < 0) {
			ancestors.push("");
			break;
		}
		const parent = current.slice(0, slash);
		ancestors.push(parent);
		if (parent === "") break;
		current = parent;
	}
	return ancestors;
}

function chooseSearchQuery(
	dirPaths: readonly string[],
	filePaths: readonly string[],
): {
	query: string;
	matched: string[];
	ancestors: string[];
	visibleCount: number;
} {
	const middleDir = dirPaths[Math.floor(dirPaths.length / 2)] ?? dirPaths[0];
	const candidates: string[] = [];
	if (middleDir) {
		candidates.push(`${middleDir}/file-04`);
		candidates.push(`${middleDir}/file-0`);
		candidates.push(`${middleDir}/file-00`);
		candidates.push(middleDir);
	}
	for (const path of filePaths.slice(0, 5)) {
		candidates.push(path);
	}
	for (const query of candidates) {
		const lower = query.toLowerCase();
		const matched = filePaths.filter((path) =>
			path.toLowerCase().includes(lower),
		);
		if (matched.length >= 1 && matched.length <= 20) {
			const ancestorSet = new Set<string>();
			for (const path of matched) {
				for (const ancestor of ancestorPathsOf(path)) {
					ancestorSet.add(ancestor);
				}
			}
			const visibleSet = new Set<string>([...matched, ...ancestorSet]);
			return {
				query,
				matched: [...matched].sort(),
				ancestors: [...ancestorSet].sort(),
				visibleCount: visibleSet.size,
			};
		}
	}
	const fallback = filePaths[0] ?? "";
	const ancestorSet = new Set<string>(ancestorPathsOf(fallback));
	return {
		query: fallback,
		matched: fallback ? [fallback] : [],
		ancestors: [...ancestorSet].sort(),
		visibleCount: new Set([fallback, ...ancestorSet]).size,
	};
}

async function postHubJson(
	serverUrl: string,
	pathname: string,
	payload: Record<string, unknown>,
): Promise<{
	status: number;
	success: boolean;
	error: string | null;
}> {
	const response = await fetch(`${serverUrl}${pathname}`, {
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
		},
		body: JSON.stringify(payload),
	});
	const text = await response.text();
	let parsed: unknown = null;
	try {
		parsed = text ? JSON.parse(text) : null;
	} catch {
		parsed = null;
	}
	const body =
		typeof parsed === "object" && parsed !== null
			? (parsed as { success?: unknown; error?: unknown })
			: {};
	return {
		status: response.status,
		success: response.ok && body.success === true,
		error:
			typeof body.error === "string"
				? body.error
				: response.ok
					? null
					: `HTTP ${response.status}`,
	};
}

async function main(
	argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
	const options = parseCliOptions(argv);
	if (options.help) {
		process.stdout.write(`${usage()}\n`);
		return 0;
	}

	const startedAt = Date.now();
	const checks: CheckResult[] = [];
	const failures: string[] = [];
	const addCheck = (id: string, passed: boolean, detail: string) => {
		checks.push({ id, passed, detail });
		if (!passed) failures.push(`${id}: ${detail}`);
	};

	const consoleCapture = captureConsole();
	const tempDirectories: string[] = [];
	const consoleErrorDetails: string[] = [];
	const pageErrorDetails: string[] = [];
	let browserPath = "";
	let browserSource = "";
	let browserVersion: string | null = null;
	let serverHandle: StandaloneServerHandle | undefined;
	let viewerUrl: string | null = null;
	let fixture: FixtureInfo | null = null;
	let browserProcess: ChildProcess | undefined;
	let cdpClient: CdpClient | undefined;
	let chromeLogs: string[] = [];
	let consoleErrorsCount = 0;
	let pageErrorsCount = 0;
	let sseLiveReflected = false;
	let faviconRequestsIntercepted = 0;
	let maxDomRowsObserved = 0;
	let finalTelemetry: TelemetrySnapshot = {
		rafFrameCount: 0,
		rafDroppedFrames: 0,
		rafSevereFrames: 0,
		rafDropRate: 0,
		maxFrameDeltaMs: 0,
		p95FrameDeltaMs: 0,
		maxDomRows: 0,
		longTaskCount: 0,
		maxLongTaskMs: 0,
		longTaskError: null,
	};
	let scrollTelemetry: TelemetrySnapshot = { ...finalTelemetry };
	let collapseRollups: Record<string, string> | null = null;
	let fatalMessage: string | null = null;

	const originalEnv = {
		JSONL_AUTO_RESTORE: process.env.JSONL_AUTO_RESTORE,
		JSONL_AUTO_BACKUP_ON_SHUTDOWN: process.env.JSONL_AUTO_BACKUP_ON_SHUTDOWN,
		JSONL_AUTO_SAVE_ON_WRITE: process.env.JSONL_AUTO_SAVE_ON_WRITE,
	};
	const noteDomRows = (count: number) => {
		if (Number.isFinite(count) && count > maxDomRowsObserved) {
			maxDomRowsObserved = count;
		}
	};

	try {
		const discovered = discoverBrowser();
		browserPath = discovered.path;
		browserSource = discovered.source;
		addCheck(
			"browser.discovered",
			true,
			`${browserPath} (${browserSource})`,
		);

		const workspaceRoot = mkdtempSync(
			join(tmpdir(), "qa-hub-browser-workspace-"),
		);
		tempDirectories.push(workspaceRoot);
		const databaseDirectory = mkdtempSync(
			join(tmpdir(), "qa-hub-browser-db-"),
		);
		tempDirectories.push(databaseDirectory);
		const databasePath = join(databaseDirectory, "hub.sqlite");
		const chromeProfileDirectory = mkdtempSync(
			join(tmpdir(), "qa-hub-browser-chrome-"),
		);
		tempDirectories.push(chromeProfileDirectory);

		process.env.JSONL_AUTO_RESTORE = "false";
		process.env.JSONL_AUTO_BACKUP_ON_SHUTDOWN = "false";
		process.env.JSONL_AUTO_SAVE_ON_WRITE = "false";

		serverHandle = await startStandaloneServer([
			"--port",
			"0",
			"--host",
			"127.0.0.1",
			"--database-path",
			databasePath,
		]);
		const baseUrl = serverHandle.url;
		const db = await getContainer().resolve<ISqliteDatabase>(
			DatabaseTokens.DATABASE_CONNECTION,
		);
		const journalMode = db
			.query<{ journal_mode: string }, []>("PRAGMA journal_mode")
			.get()
			?.journal_mode?.toLowerCase();
		addCheck(
			"server.wal",
			journalMode === "wal",
			`journal_mode=${String(journalMode)}`,
		);

		fixture = await createFixture({
			dirs: options.dirs,
			filesPerDir: options.filesPerDir,
			workspaceRoot,
			spaceIdentifier: SPACE_IDENTIFIER,
		});
		addCheck(
			"fixture.nodes",
			fixture.fileCount === options.dirs * options.filesPerDir &&
				fixture.indexedNodes ===
					options.dirs * options.filesPerDir + options.dirs + 1,
			`files=${fixture.fileCount} dirs=${fixture.dirCount} indexedNodes=${fixture.indexedNodes}`,
		);
		const boardSummary = await fetchBoardSummary(
			baseUrl,
			fixture.space.identifier,
		);
		addCheck(
			"fixture.occupancy",
			boardSummary.nodes === fixture.indexedNodes &&
				boardSummary.files === fixture.fileCount &&
				boardSummary.claims === fixture.expectedClaims &&
				boardSummary.plans === fixture.expectedPlans &&
				boardSummary.locks === fixture.expectedLocks,
			`board nodes=${boardSummary.nodes} files=${boardSummary.files} claims=${boardSummary.claims} plans=${boardSummary.plans} locks=${boardSummary.locks}; expected claims=${fixture.expectedClaims} plans=${fixture.expectedPlans} locks=${fixture.expectedLocks}`,
		);

		viewerUrl = `${baseUrl}/studio/hub?space=${encodeURIComponent(
			fixture.space.identifier,
		)}`;
		const launch = await launchChrome(
			browserPath,
			options.headed,
			chromeProfileDirectory,
		);
		browserProcess = launch.child;
		chromeLogs = launch.logs;
		const versionInfo = await fetchBrowserVersion(launch.wsUrl);
		browserVersion = versionInfo.product;
		cdpClient = await CdpClient.connect(launch.wsUrl, 10_000);

		cdpClient.on("Runtime.consoleAPICalled", (params) => {
			if (params.type !== "error") return;
			const args = Array.isArray(params.args) ? params.args : [];
			consoleErrorDetails.push(
				`console.error: ${args.map(formatRemoteObject).join(" ")}`,
			);
		});
		cdpClient.on("Runtime.exceptionThrown", (params) => {
			pageErrorDetails.push(
				`exception: ${formatExceptionDetails(params.exceptionDetails)}`,
			);
		});
		cdpClient.on("Log.entryAdded", (params) => {
			const entry = params.entry as
				| {
						level?: string;
						source?: string;
						text?: string;
						url?: string;
				  }
				| undefined;
			if (entry?.level !== "error") return;
			consoleErrorDetails.push(
				`log.error (${entry.source ?? "unknown"}): ${
					entry.url ? `${entry.url} ` : ""
				}${entry.text ?? ""}`,
			);
		});
		cdpClient.on("Inspector.targetCrashed", () => {
			pageErrorDetails.push("Inspector.targetCrashed");
		});

		const targetResult = await cdpClient.send("Target.createTarget", {
			url: "about:blank",
		});
		const targetId = must(
			typeof targetResult.targetId === "string"
				? targetResult.targetId
				: null,
			"Chrome did not return a targetId",
		);
		const attachResult = await cdpClient.send("Target.attachToTarget", {
			targetId,
			flatten: true,
		});
		const sessionId = must(
			typeof attachResult.sessionId === "string"
				? attachResult.sessionId
				: null,
			"Chrome did not return a flattened sessionId",
		);

		// Chrome automatically requests /favicon.ico; /studio/hub declares no
		// icon and StandaloneServer has no favicon route, so the request would
		// produce a non-app 404 Log.entryAdded error in the console. Fulfill only
		// that automatic browser request with 204 so app console/page errors stay
		// attributable to the hub UI itself. The interception count is reported.
		const faviconClient = cdpClient;
		await faviconClient.send(
			"Fetch.enable",
			{
				patterns: [
					{ urlPattern: "*favicon.ico*", requestStage: "Request" },
				],
			},
			sessionId,
		);
		faviconClient.on("Fetch.requestPaused", (params) => {
			const requestId =
				typeof params.requestId === "string" ? params.requestId : null;
			if (!requestId) return;
			faviconRequestsIntercepted += 1;
			void faviconClient
				.send(
					"Fetch.fulfillRequest",
					{ requestId, responseCode: 204, responseHeaders: [] },
					sessionId,
					5_000,
				)
				.catch(() => {
					// The page may have closed while fulfilling the favicon.
				});
		});
		await cdpClient.send("Page.enable", {}, sessionId);
		await cdpClient.send("Runtime.enable", {}, sessionId);
		await cdpClient.send("Log.enable", {}, sessionId);
		await cdpClient.send(
			"Page.addScriptToEvaluateOnNewDocument",
			{ source: TELEMETRY_SCRIPT },
			sessionId,
		);
		const navigateResult = await cdpClient.send(
			"Page.navigate",
			{ url: viewerUrl },
			sessionId,
		);
		if (
			typeof navigateResult.errorText === "string" &&
			navigateResult.errorText.length > 0
		) {
			throw new Error(
				`Page.navigate failed: ${navigateResult.errorText}`,
			);
		}

		const initialReady = await waitForValue(
			() => captureDom(cdpClient as CdpClient, sessionId),
			(snapshot) => {
				const liveStatuses =
					snapshot.statuses.length >= 2 &&
					snapshot.statuses.every(
						(status) =>
							status.state === "live" && status.text === "실시간",
					);
				return (
					snapshot.rowCount > 0 &&
					liveStatuses &&
					snapshot.buttons.expand &&
					snapshot.buttons.collapse &&
					fixture !== null &&
					snapshot.stats.경로 === fixture.indexedNodes &&
					snapshot.stats.표시 === fixture.indexedNodes &&
					snapshot.stats.점유 === fixture.expectedClaims &&
					snapshot.stats.계획 === fixture.expectedPlans &&
					snapshot.stats.락 === fixture.expectedLocks
				);
			},
			WAIT_READY_TIMEOUT_MS,
			100,
			"hub snapshot ready (.hub-status live and stats rendered)",
		);
		noteDomRows(initialReady.rowCount);
		const readyPassed =
			initialReady.rowCount > 0 &&
			initialReady.statuses.length >= 2 &&
			initialReady.statuses.every(
				(status) =>
					status.state === "live" && status.text === "실시간",
			) &&
			fixture !== null &&
			initialReady.stats.경로 === fixture.indexedNodes &&
			initialReady.stats.표시 === fixture.indexedNodes &&
			initialReady.stats.점유 === fixture.expectedClaims &&
			initialReady.stats.계획 === fixture.expectedPlans &&
			initialReady.stats.락 === fixture.expectedLocks;
		addCheck(
			"load.ready",
			readyPassed,
			`rows=${initialReady.rowCount} statuses=${JSON.stringify(
				initialReady.statuses,
			)} stats=${JSON.stringify(initialReady.stats)}`,
		);

		const activeFixture = must(fixture, "Fixture is not initialized");
		const writeReports = await getContainer().resolve<WriteReportService>(
			CommonTokens.WRITE_REPORT_SERVICE,
		);
		const untrackedAbsolutePath = join(
			realpathSync(workspaceRoot),
			...activeFixture.untrackedPath.split("/"),
		);
		const untrackedContent = `// qa untracked edit ${Date.now()}\n`;
		writeFileSync(untrackedAbsolutePath, untrackedContent, "utf8");
		writeReports.onWatcherWrite(
			activeFixture.space,
			activeFixture.untrackedPath,
			sha256(`different-content:${untrackedContent}`),
		);
		const untrackedSnapshot = await waitForDom(
			cdpClient,
			sessionId,
			(snapshot) =>
				snapshot.logEntries.some(
					(entry) =>
						entry.tone === "untracked" &&
						entry.text.includes(activeFixture.untrackedPath),
				) &&
				snapshot.stats.미추적 === 1 &&
				snapshot.stats.충돌 === 1 &&
				(snapshot.stats.이벤트 ?? 0) >= 1,
			"untracked SSE event reflected in .hub-log and stats",
			WAIT_UNTACKED_TIMEOUT_MS,
		);
		noteDomRows(untrackedSnapshot.rowCount);
		addCheck(
			"fixture.untracked",
			untrackedSnapshot.logEntries.some(
				(entry) =>
					entry.tone === "untracked" &&
					entry.text.includes(activeFixture.untrackedPath),
			),
			`path=${activeFixture.untrackedPath} stats=${JSON.stringify(
				untrackedSnapshot.stats,
			)}`,
		);

		await evaluateValue<boolean>(
			cdpClient,
			sessionId,
			"window.__qaHubTelemetry ? (window.__qaHubTelemetry.start(), true) : false",
		);

		await clickButton(cdpClient, sessionId, "모두 펼치기");
		await waitForAnimationFrames(cdpClient, sessionId, 2);
		const expandSnapshot = await captureDom(cdpClient, sessionId);
		noteDomRows(expandSnapshot.rowCount);
		const expandTelemetry = await captureTelemetry(cdpClient, sessionId);
		noteDomRows(expandTelemetry.maxDomRows);
		const expandMaxDomRows = Math.max(
			expandSnapshot.rowCount,
			expandTelemetry.maxDomRows,
		);
		addCheck(
			"expand.all",
			expandSnapshot.stats.표시 === activeFixture.indexedNodes &&
				expandSnapshot.rowCount > 0,
			`visible=${String(
				expandSnapshot.stats.표시,
			)} expected=${activeFixture.indexedNodes} rows=${
				expandSnapshot.rowCount
			}`,
		);
		addCheck(
			"expand.maxDomRows",
			expandMaxDomRows <= options.maxDomRows,
			`maxDomRows=${expandMaxDomRows} limit=${options.maxDomRows}`,
		);

		await clickButton(cdpClient, sessionId, "모두 접기");
		const collapseSnapshot = await waitForDom(
			cdpClient,
			sessionId,
			(snapshot) =>
				snapshot.stats.표시 === 1 &&
				snapshot.rowCount >= 1 &&
				snapshot.rootClasses.includes("is-collapsed") &&
				Object.keys(snapshot.rollups).length > 0,
			"collapsed root row with directory rollup badges",
		);
		noteDomRows(collapseSnapshot.rowCount);
		const expectedRollups: Record<string, string> = {
			"rollup-claim": `점유 ${activeFixture.expectedClaims}`,
			"rollup-plan": `계획 ${activeFixture.expectedPlans}`,
			"rollup-conflict": `충돌 ${activeFixture.expectedRollupConflictAfterUntracked}`,
			"rollup-untracked": "미추적 1",
			"rollup-lock": `락 ${activeFixture.expectedLocks}`,
		};
		const rollupPassed = Object.entries(expectedRollups).every(
			([className, expectedText]) =>
				collapseSnapshot.rollups[className] === expectedText,
		);
		collapseRollups = collapseSnapshot.rollups;
		addCheck(
			"collapse.rollup",
			rollupPassed,
			`rollups=${JSON.stringify(
				collapseSnapshot.rollups,
			)} expected=${JSON.stringify(expectedRollups)}`,
		);

		const search = chooseSearchQuery(
			activeFixture.dirPaths,
			activeFixture.filePaths,
		);
		await setSearchValue(cdpClient, sessionId, search.query);
		const searchSnapshot = await waitForDom(
			cdpClient,
			sessionId,
			(snapshot) =>
				snapshot.searchValue === search.query &&
				snapshot.stats.표시 === search.visibleCount &&
				snapshot.searchMatchCount === search.matched.length,
			`path search filtered rows for query '${search.query}'`,
		);
		noteDomRows(searchSnapshot.rowCount);
		const sortedSearchMatches = [...searchSnapshot.searchMatchPaths].sort();
		const searchFilteredPassed =
			sortedSearchMatches.length === search.matched.length &&
			sortedSearchMatches.every(
				(path, index) => path === search.matched[index],
			) &&
			searchSnapshot.ancestorPaths
				.slice()
				.sort()
				.join("\u0000") === search.ancestors.join("\u0000") &&
			searchSnapshot.stats.표시 === search.visibleCount;
		addCheck(
			"search.filtered",
			searchFilteredPassed,
			`query='${search.query}' matches=${JSON.stringify(
				sortedSearchMatches,
			)} expected=${JSON.stringify(
				search.matched,
			)} ancestors=${JSON.stringify(
				[...searchSnapshot.ancestorPaths].sort(),
			)} visible=${String(searchSnapshot.stats.표시)}`,
		);

		await setSearchValue(cdpClient, sessionId, "");
		const clearedSnapshot = await waitForDom(
			cdpClient,
			sessionId,
			(snapshot) =>
				snapshot.searchValue === "" &&
				snapshot.stats.표시 === 1 &&
				snapshot.searchMatchCount === 0 &&
				snapshot.hubPathCount === 0 &&
				snapshot.rowCount === 1,
			"cleared to the collapsed root view",
		);
		noteDomRows(clearedSnapshot.rowCount);
		addCheck(
			"search.cleared",
			clearedSnapshot.searchValue === "" &&
				clearedSnapshot.stats.표시 === 1 &&
				clearedSnapshot.searchMatchCount === 0 &&
				clearedSnapshot.hubPathCount === 0,
			`value='${String(
				clearedSnapshot.searchValue,
			)}' visible=${String(
				clearedSnapshot.stats.표시,
			)} matches=${clearedSnapshot.searchMatchCount} paths=${
				clearedSnapshot.hubPathCount
			}`,
		);

		await clickButton(cdpClient, sessionId, "모두 펼치기");
		const expandedForScroll = await waitForDom(
			cdpClient,
			sessionId,
			(snapshot) =>
				snapshot.stats.표시 === activeFixture.indexedNodes &&
				snapshot.rowCount > 0,
			"10k-row expanded tree before scroll",
		);
		noteDomRows(expandedForScroll.rowCount);
		await waitForAnimationFrames(cdpClient, sessionId, 2);
		const preScrollTelemetry = await captureTelemetry(cdpClient, sessionId);
		noteDomRows(preScrollTelemetry.maxDomRows);
		await evaluateValue<boolean>(
			cdpClient,
			sessionId,
			"window.__qaHubTelemetry ? (window.__qaHubTelemetry.reset(), true) : false",
		);
		const scrollResult = await evaluateValue<ScrollResult>(
			cdpClient,
			sessionId,
			SCROLL_SCRIPT,
			{ awaitPromise: true, timeoutMs: 60_000 },
		);
		scrollTelemetry = await captureTelemetry(cdpClient, sessionId);
		noteDomRows(scrollResult.maxRowsDuringScroll);
		noteDomRows(scrollTelemetry.maxDomRows);
		addCheck(
			"scroll.completed",
			scrollResult.ok &&
				(scrollResult.maxTop > 0 ||
					activeFixture.indexedNodes * 28 <=
						scrollResult.clientHeight) &&
				scrollResult.scrollHeight >= scrollResult.clientHeight,
			`ok=${String(scrollResult.ok)} maxTop=${String(
				scrollResult.maxTop,
			)} scrollHeight=${String(
				scrollResult.scrollHeight,
			)} clientHeight=${String(
				scrollResult.clientHeight,
			)} maxRows=${String(scrollResult.maxRowsDuringScroll)}`,
		);

		const markerToken = `qa-live-${Date.now()}-${Math.random()
			.toString(36)
			.slice(2)}`;
		const liveSetupSnapshot = await evaluateValue<DomSnapshot>(
			cdpClient,
			sessionId,
			`(() => {
  window.__qaHubNoReloadMarker = ${JSON.stringify(markerToken)};
  return ${DOM_SNAPSHOT_EXPRESSION};
})()`,
		);
		noteDomRows(liveSetupSnapshot.rowCount);
		const livePlanAgent = "qa-live-planner";
		const liveClaimAgent = "qa-live-claimer";
		const liveWriterAgent = "qa-live-writer";
		const livePath = activeFixture.livePath;
		const liveIssues: string[] = [];
		const liveFileContent = `// qa live write ${Date.now()}\n`;
		const liveAbsolutePath = join(
			realpathSync(workspaceRoot),
			...livePath.split("/"),
		);
		writeFileSync(liveAbsolutePath, liveFileContent, "utf8");

		const planResponse = await postHubJson(baseUrl, "/api/hub/plan", {
			space: activeFixture.space.identifier,
			paths: [livePath],
			agentId: livePlanAgent,
			planId: "qa-live-plan-1",
			notice: "QA live plan",
			ttlMs: 120_000,
		});
		if (!planResponse.success) {
			liveIssues.push(
				`POST /api/hub/plan failed: status=${planResponse.status} error=${String(
					planResponse.error,
				)}`,
			);
		} else {
			try {
				await waitForDom(
					cdpClient,
					sessionId,
					(snapshot) =>
						snapshot.logEntries.some(
							(entry) =>
								entry.text.includes(
									`${livePlanAgent} 계획 ${livePath}`,
								),
						) &&
						snapshot.stats.계획 ===
							activeFixture.expectedPlans + 1,
					"live plan SSE reflected in .hub-log and stats",
					5_000,
				);
			} catch (error) {
				liveIssues.push(
					`plan DOM wait failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}

		const claimResponse = await postHubJson(baseUrl, "/api/hub/claim", {
			space: activeFixture.space.identifier,
			paths: [livePath],
			agentId: liveClaimAgent,
			planId: "qa-live-claim-plan-1",
			notice: "QA live claim",
			ttlMs: 120_000,
		});
		if (!claimResponse.success) {
			liveIssues.push(
				`POST /api/hub/claim failed: status=${claimResponse.status} error=${String(
					claimResponse.error,
				)}`,
			);
		} else {
			try {
				await waitForDom(
					cdpClient,
					sessionId,
					(snapshot) =>
						snapshot.logEntries.some(
							(entry) =>
								entry.text.includes(
									`${liveClaimAgent} 점유 ${livePath}`,
								),
						) &&
						snapshot.stats.점유 ===
							activeFixture.expectedClaims + 1,
					"live claim SSE reflected in .hub-log and stats",
					5_000,
				);
			} catch (error) {
				liveIssues.push(
					`claim DOM wait failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}

		const reportWriteResponse = await postHubJson(
			baseUrl,
			"/api/hub/report-write",
			{
				space: activeFixture.space.identifier,
				path: livePath,
				agentId: liveWriterAgent,
				contentHash: sha256(liveFileContent),
				source: "hub",
			},
		);
		if (!reportWriteResponse.success) {
			liveIssues.push(
				`POST /api/hub/report-write failed: status=${
					reportWriteResponse.status
				} error=${String(reportWriteResponse.error)}`,
			);
		} else {
			try {
				await waitForDom(
					cdpClient,
					sessionId,
					(snapshot) =>
						snapshot.logEntries.some(
							(entry) =>
								entry.text.includes(
									`${liveWriterAgent} 쓰기 ${livePath}`,
								),
						),
					"live report-write SSE reflected in .hub-log",
					5_000,
				);
			} catch (error) {
				liveIssues.push(
					`report-write DOM wait failed: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}

		let rowSnapshot: RowSnapshot | null = null;
		try {
			const clicked = await evaluateValue<boolean>(
				cdpClient,
				sessionId,
				`(() => {
  const targetPath = ${JSON.stringify(livePath)};
  const item = Array.from(document.querySelectorAll(".hub-log li")).find(
    (candidate) => candidate.dataset.path === targetPath,
  );
  if (!item) return false;
  item.click();
  return true;
})()`,
			);
			if (!clicked) {
				liveIssues.push(
					`No .hub-log item found for live path '${livePath}'`,
				);
			} else {
				rowSnapshot = await waitForValue(
					() =>
						evaluateValue<RowSnapshot>(
							cdpClient as CdpClient,
							sessionId,
							ROW_SNAPSHOT_SCRIPT(livePath),
						),
					(row) =>
						row.found &&
						!row.hidden &&
						row.claimChips >= 1 &&
						row.planChips >= 1 &&
						row.writer === liveWriterAgent &&
						row.source === "hub",
					5_000,
					50,
					`live row DOM snapshot for '${livePath}'`,
				);
			}
		} catch (error) {
			liveIssues.push(
				`row DOM verification failed: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}

		const livePostSnapshot = await captureDom(cdpClient, sessionId);
		noteDomRows(livePostSnapshot.rowCount);
		const logTexts = livePostSnapshot.logEntries.map(
			(entry) => entry.text,
		);
		const liveLogsReflected =
			logTexts.some((text) =>
				text.includes(`${livePlanAgent} 계획 ${livePath}`),
			) &&
			logTexts.some((text) =>
				text.includes(`${liveClaimAgent} 점유 ${livePath}`),
			) &&
			logTexts.some((text) =>
				text.includes(`${liveWriterAgent} 쓰기 ${livePath}`),
			);
		const liveStatsReflected =
			livePostSnapshot.stats.계획 === activeFixture.expectedPlans + 1 &&
			livePostSnapshot.stats.점유 === activeFixture.expectedClaims + 1;
		const noReload =
			livePostSnapshot.marker === markerToken &&
			livePostSnapshot.navigationEntries ===
				liveSetupSnapshot.navigationEntries;
		if (!liveLogsReflected) {
			liveIssues.push("Not all live SSE log entries were present");
		}
		if (!liveStatsReflected) {
			liveIssues.push(
				`Live stats mismatch: ${JSON.stringify(livePostSnapshot.stats)}`,
			);
		}
		if (!noReload) {
			liveIssues.push(
				`Page reloaded or marker lost: marker=${String(
					livePostSnapshot.marker,
				)} navEntries=${livePostSnapshot.navigationEntries}`,
			);
		}
		sseLiveReflected =
			liveIssues.length === 0 &&
			planResponse.success &&
			claimResponse.success &&
			reportWriteResponse.success &&
			liveLogsReflected &&
			liveStatsReflected &&
			noReload &&
			rowSnapshot !== null;
		addCheck(
			"sse.live",
			sseLiveReflected,
			liveIssues.length > 0
				? liveIssues.join("; ")
				: `plan/claim/report-write reflected without reload; row=${JSON.stringify(
						rowSnapshot,
					)} stats=${JSON.stringify(livePostSnapshot.stats)}`,
		);

		const stopResult = await evaluateValue<boolean>(
			cdpClient,
			sessionId,
			"window.__qaHubTelemetry ? (window.__qaHubTelemetry.stop(), true) : false",
		);
		if (stopResult) {
			finalTelemetry = await captureTelemetry(cdpClient, sessionId);
			noteDomRows(finalTelemetry.maxDomRows);
		}

		addCheck(
			"telemetry.observer",
			finalTelemetry.longTaskError === null,
			`longTaskObserverError=${String(finalTelemetry.longTaskError)}`,
		);

		const scrollDropRate =
			scrollTelemetry.rafFrameCount === 0
				? 0
				: scrollTelemetry.rafDroppedFrames /
					scrollTelemetry.rafFrameCount;
		addCheck(
			"scroll.rafFrames",
			scrollTelemetry.rafFrameCount > 0,
			`rafFrameCount=${scrollTelemetry.rafFrameCount}`,
		);
		addCheck(
			"scroll.dropRate",
			scrollTelemetry.rafFrameCount > 0 &&
				scrollDropRate <= options.maxDropRate,
			`dropRate=${round(
				scrollDropRate,
				4,
			)} dropped=${scrollTelemetry.rafDroppedFrames} severe=${
				scrollTelemetry.rafSevereFrames
			} frames=${scrollTelemetry.rafFrameCount} maxFrameDeltaMs=${round(
				scrollTelemetry.maxFrameDeltaMs,
				2,
			)} p95FrameDeltaMs=${round(
				scrollTelemetry.p95FrameDeltaMs,
				2,
			)} limit=${options.maxDropRate}`,
		);
		addCheck(
			"longTasks.observer",
			finalTelemetry.longTaskError === null,
			`longTaskObserverError=${String(finalTelemetry.longTaskError)}`,
		);
		addCheck(
			"longTasks.zero",
			finalTelemetry.longTaskCount === 0,
			`longTaskCount=${finalTelemetry.longTaskCount} maxLongTaskMs=${round(
				finalTelemetry.maxLongTaskMs,
				2,
			)}`,
		);
	} catch (error) {
		fatalMessage =
			error instanceof Error
				? error.message
				: String(error);
		addCheck("fatal.error", false, fatalMessage);
	} finally {
		if (cdpClient) {
			try {
				await cdpClient.send("Browser.close", {}, undefined, 1_500);
			} catch {
				// Browser.close closes the WebSocket before replying.
			}
			cdpClient.close();
		}
		if (browserProcess) {
			if (
				browserProcess.exitCode === null &&
				browserProcess.signalCode === null
			) {
				try {
					browserProcess.kill("SIGTERM");
				} catch {
					// Ignore already-exited processes.
				}
				const exited = await waitForProcessExit(browserProcess, 3_000);
				if (!exited) {
					try {
						browserProcess.kill("SIGKILL");
					} catch {
						// Ignore already-exited processes.
					}
					await waitForProcessExit(browserProcess, 1_000);
				}
			}
		}
		if (serverHandle) {
			try {
				await serverHandle.stop();
			} catch (error) {
				addCheck(
					"cleanup.serverStop",
					false,
					error instanceof Error ? error.message : String(error),
				);
			}
		}
		for (const directory of tempDirectories) {
			removeTempDir(directory);
		}
		if (originalEnv.JSONL_AUTO_RESTORE !== undefined) {
			process.env.JSONL_AUTO_RESTORE = originalEnv.JSONL_AUTO_RESTORE;
		} else {
			delete process.env.JSONL_AUTO_RESTORE;
		}
		if (originalEnv.JSONL_AUTO_BACKUP_ON_SHUTDOWN !== undefined) {
			process.env.JSONL_AUTO_BACKUP_ON_SHUTDOWN =
				originalEnv.JSONL_AUTO_BACKUP_ON_SHUTDOWN;
		} else {
			delete process.env.JSONL_AUTO_BACKUP_ON_SHUTDOWN;
		}
		if (originalEnv.JSONL_AUTO_SAVE_ON_WRITE !== undefined) {
			process.env.JSONL_AUTO_SAVE_ON_WRITE =
				originalEnv.JSONL_AUTO_SAVE_ON_WRITE;
		} else {
			delete process.env.JSONL_AUTO_SAVE_ON_WRITE;
		}
		consoleCapture.restore();
	}

	const maxDomRows = maxDomRowsObserved;
	consoleErrorsCount = consoleErrorDetails.length;
	pageErrorsCount = pageErrorDetails.length;
	if (!checks.some((check) => check.id === "console.zeroErrors")) {
		addCheck(
			"console.zeroErrors",
			consoleErrorsCount === 0,
			`consoleErrors=${consoleErrorsCount}${
				consoleErrorsCount > 0
					? ` details=${JSON.stringify(
							consoleErrorDetails.slice(0, 5),
						)}`
					: ""
			}`,
		);
	}
	if (!checks.some((check) => check.id === "page.zeroErrors")) {
		addCheck(
			"page.zeroErrors",
			pageErrorsCount === 0,
			`pageErrors=${pageErrorsCount}${
				pageErrorsCount > 0
					? ` details=${JSON.stringify(pageErrorDetails.slice(0, 5))}`
					: ""
			}`,
		);
	}
	if (!checks.some((check) => check.id === "virtualization.maxDomRows")) {
		addCheck(
			"virtualization.maxDomRows",
			maxDomRows > 0 && maxDomRows <= options.maxDomRows,
			`maxDomRows=${maxDomRows} limit=${options.maxDomRows}`,
		);
	}
	const scrollSummary: ScrollSummary = {
		maxDomRows: Math.max(
			scrollTelemetry.maxDomRows,
			finalTelemetry.maxDomRows,
		),
		rafFrameCount: scrollTelemetry.rafFrameCount,
		rafDroppedFrames: scrollTelemetry.rafDroppedFrames,
		rafSevereFrames: scrollTelemetry.rafSevereFrames,
		rafDropRate: round(
			scrollTelemetry.rafFrameCount === 0
				? 0
				: scrollTelemetry.rafDroppedFrames /
						scrollTelemetry.rafFrameCount,
			4,
		),
		maxFrameDeltaMs: round(scrollTelemetry.maxFrameDeltaMs, 2),
		p95FrameDeltaMs: round(scrollTelemetry.p95FrameDeltaMs, 2),
		longTaskCount: finalTelemetry.longTaskCount,
		maxLongTaskMs: round(finalTelemetry.maxLongTaskMs, 2),
	};
	const longTasksSummary = {
		count: finalTelemetry.longTaskCount,
		maxMs: round(finalTelemetry.maxLongTaskMs, 2),
	};
	const status: "pass" | "fail" =
		failures.length === 0 ? "pass" : "fail";
	const summary: QaSummary = {
		status,
		browser: browserPath,
		nodes: fixture?.fileCount ?? 0,
		maxDomRows,
		scroll: scrollSummary,
		longTasks: longTasksSummary,
		sseLiveReflected,
		consoleErrors: consoleErrorsCount,
		pageErrors: pageErrorsCount,
		checks,
		failures,
	};
	const elapsedMs = Date.now() - startedAt;
	const report = {
		...summary,
		generatedAt: new Date().toISOString(),
		elapsedMs,
		mode: options.headed ? "headed" : "headless",
		browserVersion,
		browserSource,
		url: viewerUrl,
		space: fixture?.space.identifier ?? null,
		dirs: options.dirs,
		filesPerDir: options.filesPerDir,
		indexedNodes: fixture?.indexedNodes ?? 0,
		config: {
			dirs: options.dirs,
			filesPerDir: options.filesPerDir,
			maxDomRows: options.maxDomRows,
			maxDropRate: options.maxDropRate,
		},
		fixture: fixture
			? {
					claims: fixture.expectedClaims,
					plans: fixture.expectedPlans,
					locks: fixture.expectedLocks,
					contestedPaths: fixture.contestedPaths,
					expectedRollupConflictAfterUntracked:
						fixture.expectedRollupConflictAfterUntracked,
					untrackedPath: fixture.untrackedPath,
					livePath: fixture.livePath,
				}
			: null,
		rollups: collapseRollups,
		errors: {
			console: consoleErrorDetails,
			page: pageErrorDetails,
		},
		faviconRequestsIntercepted,
		chromeLogs: chromeLogs.slice(-40),
		serverLogs: consoleCapture.lines.slice(-40),
		fatalError: fatalMessage,
	};

	if (options.outPath !== null) {
		try {
			mkdirSync(dirname(options.outPath), { recursive: true });
			writeFileSync(
				options.outPath,
				`${JSON.stringify(report, null, 2)}\n`,
				"utf8",
			);
		} catch (error) {
			const message =
				error instanceof Error ? error.message : String(error);
			const detail = `Failed to write --out artifact: ${message}`;
			addCheck("artifact.write", false, detail);
			summary.status = "fail";
			report.status = "fail";
			process.stderr.write(`${detail}\n`);
		}
	}
	process.stdout.write(`${JSON.stringify(summary)}\n`);
	if (fatalMessage !== null) {
		process.stderr.write(`${fatalMessage}\n`);
	}
	if (options.enforce && failures.length > 0) return 1;
	if (fatalMessage !== null) return 1;
	return 0;
}

if (import.meta.main) {
	try {
		process.exitCode = await main();
	} catch (error) {
		process.stderr.write(
			`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`,
		);
		process.exitCode = 1;
	}
}
