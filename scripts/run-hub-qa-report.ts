#!/usr/bin/env node

/**
 * QA-14 integrated Agent Hub QA report generator.
 *
 * Aggregates G1-G6 gates, versioned baselines, benchmark/browser artifacts,
 * metrics snapshots, and DEF/QA rows from docs/qa/feature-list.md into
 * hub-qa-report.json and hub-qa-report.md.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
	HUB_BENCHMARK_BASELINE_SCHEMA,
	type HubBaselineComparison,
	type HubBenchmarkBaseline,
	compareHubBaseline,
	loadBaseline,
} from "./hub-benchmark-baseline.js";

export const HUB_QA_REPORT_SCHEMA = "hub-qa-report/v1" as const;
export type ReportMode = "fast" | "full";
export type GateId = "G1" | "G2" | "G3" | "G4" | "G5" | "G6";
export type GateStatus = "pass" | "fail" | "skipped";
export type Verdict = "Go" | "Conditional Go" | "No-Go";
export type Severity = "S0" | "S1" | "S2" | "S3";
export type DefectItem = { id: string; severity: string; status: string; summary: string };
export type QaFeatureItem = { id: string; name: string; status: string; priority: string; location: string };
export type DefectCounts = { total: number; resolved: number; partial: number; open: number; unresolved: number; bySeverity: Record<Severity, number>; unresolvedBySeverity: Record<Severity, number>; byStatus: Record<string, number> };
export type QaFeatureCounts = { total: number; implemented: number; partial: number; planned: number; byStatus: Record<string, number> };
export type GateCheck = { name: string; command: string; status: GateStatus; exitCode?: number | null; durationMs?: number; reason?: string; detail?: string };
export type GateReport = { id: GateId; name: string; status: GateStatus; required: boolean; checks: GateCheck[]; reason?: string };
export type GateMap = Record<GateId, GateReport>;
export type BenchmarkKind = "scan" | "board" | "watch";
export type BenchmarkRun = { status: GateStatus; source: "executed" | "artifact" | "skipped"; artifactPath?: string; metrics: Record<string, number> | null; comparison: HubBaselineComparison | null; exitCode?: number | null; durationMs?: number; reason?: string };
export type HotpathsBaselineSummary = { benchmark: "hotpaths"; schemaVersion: string | null; generatedAt: string | null; profile: string | null; benchmarkCount: number; invariantsPassed: boolean | null; metrics: Record<string, { medianMs: number | null; p95Ms: number | null }> };
export type Baselines = { scan: HubBenchmarkBaseline; board: HubBenchmarkBaseline; watch: HubBenchmarkBaseline; hotpaths: HotpathsBaselineSummary };
export type BrowserQaSummary = { status: "pass" | "fail"; browser: string | null; nodes: number | null; maxDomRows: number | null; sseLiveReflected: boolean | null; consoleErrors: number | null; pageErrors: number | null; rafDropRate: number | null; p95FrameDeltaMs: number | null; longTaskCount: number | null; maxLongTaskMs: number | null; checksPassed: number; checksTotal: number; failures: string[] };
export type BrowserQaResult = { status: GateStatus; source: "executed" | "artifact" | "skipped"; artifactPath?: string; reason?: string; exitCode?: number | null; durationMs?: number; summary: BrowserQaSummary | null };
export type MetricsSnapshotResult = { status: GateStatus; source: "file" | "url" | "skipped"; reason?: string; path?: string; url?: string; capturedAt?: string; snapshot: Record<string, unknown> | null };
export type HubQaReport = { schemaVersion: typeof HUB_QA_REPORT_SCHEMA; generatedAt: string; gitCommit: string | null; gitDirty: boolean | null; mode: ReportMode; verdict: Verdict; gates: GateMap; benchmarks: { baselines: Baselines; runs: Record<BenchmarkKind, BenchmarkRun> }; browserQa: BrowserQaResult; metricsSnapshot: MetricsSnapshotResult; defects: { counts: DefectCounts; items: DefectItem[] }; qaFeatures: { counts: QaFeatureCounts; items: QaFeatureItem[] } };
export type GenerateReportOptions = { mode: ReportMode; dryRun: boolean; skipBrowser: boolean; skipBenchmarks: boolean; scanJson?: string | null; boardJson?: string | null; watchJson?: string | null; browserJson?: string | null; metricsJson?: string | null; metricsUrl?: string | null; root?: string };
type CliOptions = { mode: ReportMode; dryRun: boolean; skipBrowser: boolean; skipBenchmarks: boolean; outDir: string | null; scanJson: string | null; boardJson: string | null; watchJson: string | null; browserJson: string | null; metricsJson: string | null; metricsUrl: string | null; json: boolean; markdown: boolean; enforce: boolean; help: boolean };
type CommandSpec = { name: string; display: string; command: string; args: string[] };
type ProcessResult = { status: GateStatus; exitCode: number | null; durationMs: number; stdout: string; stderr: string; detail?: string };
const REPO_ROOT = resolve(import.meta.dirname, "..");
const GATE_IDS: readonly GateId[] = ["G1", "G2", "G3", "G4", "G5", "G6"];
const BENCHMARK_KINDS: readonly BenchmarkKind[] = ["scan", "board", "watch"];
const GATE_NAMES: Record<GateId, string> = { G1: "Static, docs, build, portability", G2: "Test lane integrity", G3: "Security, boundary, authorization", G4: "Atomicity, lifecycle, recovery", G5: "MCP, hook, Git conventions", G6: "UI virtualization and performance baselines" };
const BASELINE_FILES: Record<BenchmarkKind, string> = { scan: "hub-scan.baseline.json", board: "hub-tree-10k.baseline.json", watch: "hub-watch.baseline.json" };
const BENCHMARK_SCRIPTS: Record<BenchmarkKind, string> = { scan: "scripts/benchmark-hub-scan.ts", board: "scripts/benchmark-hub-board.ts", watch: "scripts/benchmark-hub-watch.ts" };
const BENCHMARK_NAMES: Record<BenchmarkKind, string> = { scan: "hub-scan", board: "hub-board", watch: "hub-watch" };
const BENCHMARK_FLAGS: Record<BenchmarkKind, string> = { scan: "--scan-json", board: "--board-json", watch: "--watch-json" };
const BENCHMARK_METRIC_KEYS: Record<BenchmarkKind, readonly string[]> = {
	scan: ["scanMs", "rssMb"], board: ["boardRequestMs", "jsonParseMs", "loadSnapshotMs", "expandAllVisibleRowsMs", "collapseAllMs", "searchMs", "p50UpdateCycleMs", "p95UpdateCycleMs", "avgUpdateCycleMs", "rssMb"], watch: ["p50Ms", "p95Ms", "maxMs", "rssMb"],
};
const MD_METRIC_KEYS: Record<BenchmarkKind, readonly string[]> = { scan: ["scanMs", "rssMb"], board: ["loadSnapshotMs", "expandAllVisibleRowsMs", "searchMs", "p95UpdateCycleMs", "rssMb"], watch: ["p50Ms", "p95Ms", "maxMs", "rssMb"] };
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const numberOrNull = (value: unknown): number | null => (isFiniteNumber(value) ? value : null);
const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const stripCell = (value: string): string => value.trim().replace(/^`+/, "").replace(/`+$/, "").trim();
const cleanText = (value: string): string => value.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replace(/\s+/g, " ").trim();
function splitTableRow(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	const cells: string[] = [];
	let current = "";
	let inCode = false;
	for (let i = 0; i < trimmed.length; i += 1) {
		const char = trimmed[i] ?? "";
		if (char === "`") { inCode = !inCode; current += char; }
		else if (char === "|" && !inCode) { cells.push(current.trim()); current = ""; }
		else if (char === "\\" && trimmed[i + 1] === "|") { current += "|"; i += 1; }
		else current += char;
	}
	cells.push(current.trim());
	return cells;
}
const columnIndex = (header: readonly string[], matchers: readonly RegExp[], fallback: number): number => {
	const found = header.findIndex((cell) => matchers.some((matcher) => matcher.test(cell)));
	return found >= 0 ? found : fallback;
};
export function parseFeatureList(markdown: string): { defects: DefectItem[]; qaFeatures: QaFeatureItem[] } {
	const defects: DefectItem[] = [];
	const qaFeatures: QaFeatureItem[] = [];
	let header: string[] | null = null;
	for (const line of markdown.split(/\r?\n/)) {
		if (!line.trim().startsWith("|")) { header = null; continue; }
		const cells = splitTableRow(line);
		const first = stripCell(cells[0] ?? "");
		if (first.toLowerCase() === "id") { header = cells.map(stripCell); continue; }
		if (cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()))) continue;
		const at = (matchers: readonly RegExp[], fallback: number, upper = false): string => {
			const raw = cells[header ? columnIndex(header, matchers, fallback) : fallback] ?? "";
			return upper ? stripCell(raw).toUpperCase() : cleanText(raw);
		};
		if (first.startsWith("DEF-")) {
			defects.push({ id: first, severity: at([/severity|심각도/i], 1, true), status: at([/status|상태/i], 2, true), summary: at([/summary|현상|설명/i], 3) });
		} else if (first.startsWith("QA-")) {
			qaFeatures.push({ id: first, name: at([/name|기능명|제목/i], 1), status: at([/status|상태/i], 2, true), priority: at([/priority|우선순위/i], 3, true), location: at([/location|현재 위치|위치/i], 4) });
		}
	}
	return { defects, qaFeatures };
}
export function countDefects(items: readonly DefectItem[]): DefectCounts {
	const bySeverity: Record<Severity, number> = { S0: 0, S1: 0, S2: 0, S3: 0 };
	const unresolvedBySeverity: Record<Severity, number> = { S0: 0, S1: 0, S2: 0, S3: 0 };
	const byStatus: Record<string, number> = { OPEN: 0, PARTIAL: 0, RESOLVED: 0 };
	let resolved = 0, partial = 0, open = 0;
	for (const item of items) {
		const severity = item.severity as Severity;
		const isResolved = item.status === "RESOLVED";
		if (severity in bySeverity) { bySeverity[severity] += 1; if (!isResolved) unresolvedBySeverity[severity] += 1; }
		byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
		if (isResolved) resolved += 1;
		else if (item.status === "PARTIAL") partial += 1;
		else if (item.status === "OPEN") open += 1;
	}
	return { total: items.length, resolved, partial, open, unresolved: items.length - resolved, bySeverity, unresolvedBySeverity, byStatus };
}
export function countQaFeatures(items: readonly QaFeatureItem[]): QaFeatureCounts {
	const byStatus: Record<string, number> = { IMPLEMENTED: 0, PARTIAL: 0, PLANNED: 0 };
	let implemented = 0, partial = 0, planned = 0;
	for (const item of items) {
		byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
		if (item.status === "IMPLEMENTED") implemented += 1;
		else if (item.status === "PARTIAL") partial += 1;
		else if (item.status === "PLANNED") planned += 1;
	}
	return { total: items.length, implemented, partial, planned, byStatus };
}
export function computeVerdict(gates: GateMap, defects: DefectCounts): { verdict: Verdict; rationale: string[] } {
	const rationale: string[] = [];
	const failed = GATE_IDS.filter((id) => gates[id]?.status === "fail");
	if (failed.length > 0) rationale.push(`Failed gate(s): ${failed.join(", ")}`);
	const s0 = defects.unresolvedBySeverity.S0 ?? 0;
	const s1 = defects.unresolvedBySeverity.S1 ?? 0;
	if (s0 > 0 || s1 > 0) rationale.push(`Unresolved blocking defects: S0=${s0}, S1=${s1}`);
	if (rationale.length > 0) return { verdict: "No-Go", rationale };
	const skipped = GATE_IDS.filter((id) => gates[id]?.status === "skipped" && gates[id]?.required !== false);
	if (skipped.length > 0) rationale.push(`Skipped required gate(s): ${skipped.join(", ")}`);
	const s2 = defects.unresolvedBySeverity.S2 ?? 0;
	if (s2 > 0) rationale.push(`Unresolved S2 defects: ${s2}`);
	if (rationale.length > 0) return { verdict: "Conditional Go", rationale };
	return { verdict: "Go", rationale: ["All G1-G6 gates passed, S0=0, S1=0, S2=0"] };
}
function readGitCommitFromFs(root: string): string | null {
	try {
		const dotGit = join(root, ".git");
		let gitDir = dotGit;
		try {
			const pointer = readFileSync(dotGit, "utf8").trim();
			if (pointer.startsWith("gitdir:")) {
				gitDir = resolve(root, pointer.slice("gitdir:".length).trim());
			}
		} catch {
			// A regular repository stores a directory at .git.
		}
		let commonDir = gitDir;
		try {
			const common = readFileSync(join(gitDir, "commondir"), "utf8").trim();
			if (common.length > 0) commonDir = resolve(gitDir, common);
		} catch {
			// Non-worktree repositories share the same git directory.
		}
		const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
		if (!head.startsWith("ref:")) return /^[0-9a-f]{7,}$/i.test(head) ? head : null;
		const ref = head.slice(4).trim();
		for (const directory of [gitDir, commonDir]) {
			const refPath = join(directory, ref);
			if (existsSync(refPath)) return readFileSync(refPath, "utf8").trim() || null;
		}
		for (const directory of [gitDir, commonDir]) {
			try {
				const line = readFileSync(join(directory, "packed-refs"), "utf8")
					.split(/\r?\n/)
					.find((entry) => entry.endsWith(` ${ref}`));
				if (line) return line.split(" ")[0] ?? null;
			} catch {
				// Try the next directory.
			}
		}
		return null;
	} catch {
		return null;
	}
}
function readGitState(root: string, allowSubprocess: boolean): { gitCommit: string | null; gitDirty: boolean | null } {
	if (!allowSubprocess) return { gitCommit: readGitCommitFromFs(root), gitDirty: null };
	try {
		const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8", timeout: 3_000 });
		const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8", timeout: 3_000 });
		return { gitCommit: String(commit).trim(), gitDirty: String(status).trim().length > 0 };
	} catch {
		return { gitCommit: readGitCommitFromFs(root), gitDirty: null };
	}
}
const pnpmSpec = (name: string, script: string): CommandSpec => ({ name, display: `pnpm run ${script}`, command: process.platform === "win32" ? "pnpm.cmd" : "pnpm", args: ["run", script] });
const vitestSpec = (name: string, files: readonly string[]): CommandSpec => ({ name, display: `pnpm exec vitest run ${files.join(" ")}`, command: process.platform === "win32" ? "pnpm.cmd" : "pnpm", args: ["exec", "vitest", "run", ...files] });
const nodeSpec = (name: string, script: string, args: readonly string[]): CommandSpec => ({ name, display: `node --import tsx ${script}${args.length > 0 ? ` ${args.join(" ")}` : ""}`, command: process.execPath, args: ["--import", "tsx", script, ...args] });
const benchmarkSpec = (kind: BenchmarkKind): CommandSpec => nodeSpec(`benchmark-${BENCHMARK_NAMES[kind]}`, BENCHMARK_SCRIPTS[kind], ["--baseline", `docs/qa/baselines/${BASELINE_FILES[kind]}`, "--enforce"]);
const browserSpec = (): CommandSpec => nodeSpec("qa-hub-browser", "scripts/qa-hub-browser.ts", ["--enforce"]);
function tailText(value: string): string {
	const lines = value.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
	const tail = lines.slice(-1)[0] ?? "command failed";
	return tail.length > 300 ? `${tail.slice(0, 297)}...` : tail;
}
function runProcess(spec: CommandSpec, root: string): ProcessResult {
	const startedAt = Date.now();
	const result = spawnSync(spec.command, spec.args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
	const exitCode = typeof result.status === "number" ? result.status : null;
	const stdout = typeof result.stdout === "string" ? result.stdout : "";
	const stderr = typeof result.stderr === "string" ? result.stderr : "";
	const failed = result.error !== undefined || exitCode !== 0;
	const detail = failed ? tailText(result.error ? result.error.message : stderr || stdout) : undefined;
	return { status: failed ? "fail" : "pass", exitCode, durationMs: Date.now() - startedAt, stdout, stderr, detail };
}
function parseJsonOutput(stdout: string): unknown {
	const trimmed = stdout.trim();
	if (trimmed.length === 0) return null;
	for (const candidate of [trimmed, ...trimmed.split(/\r?\n/).reverse()]) {
		if (candidate !== trimmed && !candidate.trim().startsWith("{")) continue;
		try {
			return JSON.parse(candidate) as unknown;
		} catch {
			// Try the next candidate line.
		}
	}
	return null;
}
function loadHotpathsBaseline(path: string): HotpathsBaselineSummary {
	const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (!isRecord(raw) || !Array.isArray(raw.benchmarks)) throw new Error(`Invalid hotpaths baseline '${path}': benchmarks array is required`);
	const metrics: HotpathsBaselineSummary["metrics"] = {};
	for (const entry of raw.benchmarks) {
		if (!isRecord(entry) || typeof entry.id !== "string") continue;
		const timings = isRecord(entry.timings) ? entry.timings : {};
		metrics[entry.id] = { medianMs: numberOrNull(timings.medianMs), p95Ms: numberOrNull(timings.p95Ms) };
	}
	const config = isRecord(raw.configuration) ? raw.configuration : {};
	const invariants = isRecord(raw.invariants) ? raw.invariants : {};
	return {
		benchmark: "hotpaths", schemaVersion: typeof raw.schemaVersion === "string" ? raw.schemaVersion : null,
		generatedAt: typeof raw.generatedAt === "string" ? raw.generatedAt : null, profile: typeof config.profile === "string" ? config.profile : null,
		benchmarkCount: raw.benchmarks.length, invariantsPassed: typeof invariants.passed === "boolean" ? invariants.passed : null, metrics,
	};
}
function loadBaselines(root: string): Baselines {
	const dir = join(root, "docs/qa/baselines");
	return { scan: loadBaseline(join(dir, BASELINE_FILES.scan)), board: loadBaseline(join(dir, BASELINE_FILES.board)), watch: loadBaseline(join(dir, BASELINE_FILES.watch)), hotpaths: loadHotpathsBaseline(join(dir, "hotpaths.baseline.json")) };
}
function extractBenchmarkMetrics(kind: BenchmarkKind, raw: unknown): Record<string, number> | null {
	if (!isRecord(raw)) return null;
	const source = isRecord(raw.metrics) ? raw.metrics : raw;
	const metrics: Record<string, number> = {};
	for (const key of BENCHMARK_METRIC_KEYS[kind]) if (isFiniteNumber(source[key])) metrics[key] = source[key];
	if (Object.keys(metrics).length === 0 && isRecord(raw.metrics)) for (const [key, value] of Object.entries(raw.metrics)) if (isFiniteNumber(value)) metrics[key] = value;
	return Object.keys(metrics).length > 0 ? metrics : null;
}
const comparisonDetail = (comparison: HubBaselineComparison): string => [...comparison.failures, ...comparison.warnings].map((violation) => violation.message).slice(0, 2).join("; ");
const compareBenchmark = (kind: BenchmarkKind, baseline: HubBenchmarkBaseline, metrics: Record<string, number>): HubBaselineComparison => compareHubBaseline({ schemaVersion: HUB_BENCHMARK_BASELINE_SCHEMA, benchmark: BENCHMARK_NAMES[kind], metrics }, baseline);
function loadBenchmarkArtifact(kind: BenchmarkKind, baseline: HubBenchmarkBaseline, artifactPath: string): BenchmarkRun {
	try {
		const metrics = extractBenchmarkMetrics(kind, JSON.parse(readFileSync(resolve(process.cwd(), artifactPath), "utf8")) as unknown);
		if (!metrics) return { status: "fail", source: "artifact", artifactPath, metrics: null, comparison: null, reason: "artifact does not contain benchmark metrics" };
		const comparison = compareBenchmark(kind, baseline, metrics);
		return { status: comparison.passed ? "pass" : "fail", source: "artifact", artifactPath, metrics, comparison };
	} catch (error) {
		return { status: "fail", source: "artifact", artifactPath, metrics: null, comparison: null, reason: errorMessage(error) };
	}
}
const skippedBenchmark = (reason: string): BenchmarkRun => ({ status: "skipped", source: "skipped", metrics: null, comparison: null, reason });
function runBenchmarkExecuted(kind: BenchmarkKind, baseline: HubBenchmarkBaseline, root: string): BenchmarkRun {
	const proc = runProcess(benchmarkSpec(kind), root);
	const parsed = parseJsonOutput(proc.stdout);
	const metrics = parsed === null ? null : extractBenchmarkMetrics(kind, parsed);
	let comparison: HubBaselineComparison | null = null;
	let reason = proc.detail;
	if (metrics) {
		try {
			comparison = compareBenchmark(kind, baseline, metrics);
		} catch (error) {
			reason = errorMessage(error);
		}
	} else if (!reason) reason = proc.status === "pass" ? "failed to parse benchmark JSON output" : "benchmark command failed";
	if (comparison && !comparison.passed) reason = reason ?? comparisonDetail(comparison);
	return { status: proc.status === "pass" && comparison !== null && comparison.passed ? "pass" : "fail", source: "executed", metrics, comparison, exitCode: proc.exitCode, durationMs: proc.durationMs, reason };
}
function benchmarkGateCheck(kind: BenchmarkKind, run: BenchmarkRun): GateCheck {
	const spec = benchmarkSpec(kind);
	const name = `benchmark-hub-${kind}`;
	if (run.source === "artifact") return { name, command: `${BENCHMARK_FLAGS[kind]} ${run.artifactPath ?? ""}`.trim(), status: run.status, detail: run.reason ?? (run.comparison ? comparisonDetail(run.comparison) : undefined) };
	if (run.source === "executed") return { name, command: spec.display, status: run.status, exitCode: run.exitCode, durationMs: run.durationMs, detail: run.reason };
	return { name, command: spec.display, status: "skipped", reason: run.reason };
}
function summarizeBrowserPayload(raw: unknown): BrowserQaSummary | null {
	if (!isRecord(raw)) return null;
	const rawChecks = Array.isArray(raw.checks) ? raw.checks.filter(isRecord) : [];
	const passed = rawChecks.filter((check) => check.passed === true).length;
	const failures = Array.isArray(raw.failures) ? raw.failures.filter((failure): failure is string => typeof failure === "string") : [];
	const rawStatus = raw.status === "pass" || raw.status === "fail" ? raw.status : null;
	const status: "pass" | "fail" = rawStatus === "fail" || failures.length > 0 ? "fail" : rawStatus === "pass" || (rawChecks.length > 0 && passed === rawChecks.length) ? "pass" : "fail";
	const scroll = isRecord(raw.scroll) ? raw.scroll : {};
	const longTasks = isRecord(raw.longTasks) ? raw.longTasks : {};
	return {
		status, browser: typeof raw.browser === "string" ? raw.browser : null, nodes: numberOrNull(raw.nodes), maxDomRows: numberOrNull(raw.maxDomRows),
		sseLiveReflected: typeof raw.sseLiveReflected === "boolean" ? raw.sseLiveReflected : null, consoleErrors: numberOrNull(raw.consoleErrors), pageErrors: numberOrNull(raw.pageErrors),
		rafDropRate: numberOrNull(scroll.rafDropRate), p95FrameDeltaMs: numberOrNull(scroll.p95FrameDeltaMs),
		longTaskCount: numberOrNull(longTasks.count ?? scroll.longTaskCount), maxLongTaskMs: numberOrNull(longTasks.maxMs ?? scroll.maxLongTaskMs),
		checksPassed: passed, checksTotal: rawChecks.length, failures: failures.slice(0, 20),
	};
}
function loadBrowserArtifact(artifactPath: string): BrowserQaResult {
	try {
		const summary = summarizeBrowserPayload(JSON.parse(readFileSync(resolve(process.cwd(), artifactPath), "utf8")) as unknown);
		if (!summary) return { status: "fail", source: "artifact", artifactPath, reason: "artifact is not a browser QA summary object", summary: null };
		return { status: summary.status, source: "artifact", artifactPath, summary };
	} catch (error) {
		return { status: "fail", source: "artifact", artifactPath, reason: errorMessage(error), summary: null };
	}
}
const skippedBrowser = (reason: string): BrowserQaResult => ({ status: "skipped", source: "skipped", reason, summary: null });
function runBrowserExecuted(root: string): BrowserQaResult {
	const proc = runProcess(browserSpec(), root);
	const parsed = parseJsonOutput(proc.stdout);
	const summary = parsed === null ? null : summarizeBrowserPayload(parsed);
	const status: GateStatus = proc.status === "pass" && summary !== null && summary.status === "pass" ? "pass" : "fail";
	const reason = status === "pass" ? undefined : proc.detail ?? (summary === null ? "failed to parse qa-hub-browser JSON output" : summary.failures[0] ?? `browser QA status ${summary.status}`);
	return { status, source: "executed", summary, exitCode: proc.exitCode, durationMs: proc.durationMs, reason };
}
function browserGateCheck(run: BrowserQaResult): GateCheck {
	const name = "qa-hub-browser";
	if (run.source === "artifact") return { name, command: `--browser-json ${run.artifactPath ?? ""}`.trim(), status: run.status, detail: run.reason };
	if (run.source === "executed") return { name, command: browserSpec().display, status: run.status, exitCode: run.exitCode, durationMs: run.durationMs, detail: run.reason };
	return { name, command: browserSpec().display, status: "skipped", reason: run.reason };
}
function evaluateG6(p: { mode: ReportMode; dryRun: boolean; skipBenchmarks: boolean; skipBrowser: boolean; root: string; baselines: Baselines; scanJson: string | null; boardJson: string | null; watchJson: string | null; browserJson: string | null }): { gate: GateReport; runs: Record<BenchmarkKind, BenchmarkRun>; browserQa: BrowserQaResult } {
	const artifacts: Record<BenchmarkKind, string | null> = { scan: p.scanJson, board: p.boardJson, watch: p.watchJson };
	const runs = {} as Record<BenchmarkKind, BenchmarkRun>;
	const checks: GateCheck[] = [];
	for (const kind of BENCHMARK_KINDS) {
		const path = artifacts[kind];
		let run: BenchmarkRun;
		if (path) run = loadBenchmarkArtifact(kind, p.baselines[kind], path);
		else if (p.dryRun) run = skippedBenchmark("dry-run");
		else if (p.skipBenchmarks) run = skippedBenchmark("--skip-benchmarks");
		else if (p.mode === "fast") run = skippedBenchmark(`fast mode: pass ${BENCHMARK_FLAGS[kind]} <path> or use --mode full`);
		else run = runBenchmarkExecuted(kind, p.baselines[kind], p.root);
		runs[kind] = run;
		checks.push(benchmarkGateCheck(kind, run));
	}
	let browserQa: BrowserQaResult;
	if (p.browserJson) browserQa = loadBrowserArtifact(p.browserJson);
	else if (p.dryRun) browserQa = skippedBrowser("dry-run");
	else if (p.skipBrowser) browserQa = skippedBrowser("--skip-browser");
	else if (p.mode === "fast") browserQa = skippedBrowser("fast mode: pass --browser-json <path> or use --mode full");
	else browserQa = runBrowserExecuted(p.root);
	checks.push(browserGateCheck(browserQa));
	const status = aggregateGateStatus(checks);
	return { gate: { id: "G6", name: GATE_NAMES.G6, status, required: true, checks, reason: status === "skipped" ? skippedReason(checks) : undefined }, runs, browserQa };
}
async function buildMetricsSnapshot(options: GenerateReportOptions): Promise<MetricsSnapshotResult> {
	const metricsJson = options.metricsJson ?? null;
	const metricsUrl = options.metricsUrl ?? null;
	if (metricsJson) {
		const path = resolve(process.cwd(), metricsJson);
		try {
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (!isRecord(parsed)) return { status: "fail", source: "file", path, reason: "metrics JSON must be an object", snapshot: null };
			return { status: "pass", source: "file", path, capturedAt: new Date().toISOString(), snapshot: parsed };
		} catch (error) {
			return { status: "fail", source: "file", path, reason: errorMessage(error), snapshot: null };
		}
	}
	if (metricsUrl && !options.dryRun) {
		let url: string;
		try {
			const parsed = new URL(metricsUrl);
			if (!parsed.searchParams.has("format") && parsed.pathname.endsWith("/metrics")) parsed.searchParams.set("format", "json");
			url = parsed.toString();
		} catch (error) {
			return { status: "fail", source: "url", url: metricsUrl, reason: errorMessage(error), snapshot: null };
		}
		try {
			const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
			if (!response.ok) return { status: "fail", source: "url", url, reason: `HTTP ${response.status}`, snapshot: null };
			const parsed: unknown = await response.json();
			if (!isRecord(parsed)) return { status: "fail", source: "url", url, reason: "metrics response must be a JSON object", snapshot: null };
			return { status: "pass", source: "url", url, capturedAt: new Date().toISOString(), snapshot: parsed };
		} catch (error) {
			return { status: "fail", source: "url", url, reason: errorMessage(error), snapshot: null };
		}
	}
	return { status: "skipped", source: "skipped", reason: options.dryRun ? "dry-run" : "no --metrics-url or --metrics-json provided", snapshot: null };
}
const aggregateGateStatus = (checks: readonly GateCheck[]): GateStatus => (checks.some((check) => check.status === "fail") ? "fail" : checks.length > 0 && checks.every((check) => check.status === "pass") ? "pass" : "skipped");
const skippedReason = (checks: readonly GateCheck[]): string => [...new Set(checks.map((check) => check.reason ?? "skipped"))].join("; ");
function gateCommandSpecs(mode: ReportMode): Record<"G1" | "G2" | "G5", CommandSpec[]> {
	if (mode === "fast") {
		return {
			G1: [pnpmSpec("check:docs", "check:docs"), pnpmSpec("release:check", "release:check")],
			G2: [pnpmSpec("test:lanes:audit", "test:lanes:audit")],
			G5: [pnpmSpec("check:mcp-spec", "check:mcp-spec")],
		};
	}
	return {
		G1: [pnpmSpec("check:static", "check:static"), pnpmSpec("release:check", "release:check")],
		G2: [pnpmSpec("test:lanes:audit", "test:lanes:audit"), pnpmSpec("test:parallel-safe", "test:parallel-safe"), pnpmSpec("test:serial-only", "test:serial-only"), pnpmSpec("test:e2e", "test:e2e")],
		G5: [
			pnpmSpec("check:mcp-spec", "check:mcp-spec"),
			vitestSpec("agent-hub-hook-faults.test.ts", ["tests/unit/agent-hub-hook-faults.test.ts"]),
			vitestSpec("agent-hub-m3.test.ts", ["tests/unit/agent-hub-m3.test.ts"]),
		],
	};
}
const checkFromProcess = (spec: CommandSpec, proc: ProcessResult): GateCheck => ({ name: spec.name, command: spec.display, status: proc.status, exitCode: proc.exitCode, durationMs: proc.durationMs, detail: proc.detail });
function gateFromChecks(id: GateId, checks: GateCheck[]): GateReport {
	const status = aggregateGateStatus(checks);
	return { id, name: GATE_NAMES[id], status, required: true, checks, reason: status === "skipped" ? skippedReason(checks) : undefined };
}
function buildCheckGate(id: "G1" | "G2" | "G5", specs: readonly CommandSpec[], dryRun: boolean, root: string): GateReport {
	const checks = dryRun ? specs.map((spec): GateCheck => ({ name: spec.name, command: spec.display, status: "skipped", reason: "dry-run" })) : specs.map((spec) => checkFromProcess(spec, runProcess(spec, root)));
	return gateFromChecks(id, checks);
}
function deriveCoverageGate(id: "G3" | "G4", g2: GateReport, requiredChecks: readonly string[]): GateReport {
	const checks = requiredChecks.map((name): GateCheck => {
		const source = g2.checks.find((check) => check.name === name);
		if (!source) return { name, command: pnpmSpec(name, name).display, status: "skipped", reason: "requires --mode full (covered by G2 test lanes)" };
		return { name: source.name, command: source.command, status: source.status, exitCode: source.exitCode, durationMs: source.durationMs, reason: source.reason, detail: source.detail };
	});
	return gateFromChecks(id, checks);
}
export async function generateHubQaReport(options: GenerateReportOptions): Promise<HubQaReport> {
	const root = options.root ?? REPO_ROOT;
	const parsed = parseFeatureList(readFileSync(join(root, "docs/qa/feature-list.md"), "utf8"));
	const defects = { counts: countDefects(parsed.defects), items: parsed.defects };
	const qaFeatures = { counts: countQaFeatures(parsed.qaFeatures), items: parsed.qaFeatures };
	const baselines = loadBaselines(root);
	const specs = gateCommandSpecs(options.mode);
	const g1 = buildCheckGate("G1", specs.G1, options.dryRun, root);
	const g2 = buildCheckGate("G2", specs.G2, options.dryRun, root);
	const g3 = deriveCoverageGate("G3", g2, ["test:parallel-safe"]);
	const g4 = deriveCoverageGate("G4", g2, ["test:parallel-safe", "test:e2e"]);
	const g5 = buildCheckGate("G5", specs.G5, options.dryRun, root);
	const g6 = evaluateG6({ mode: options.mode, dryRun: options.dryRun, skipBenchmarks: options.skipBenchmarks, skipBrowser: options.skipBrowser, root, baselines, scanJson: options.scanJson ?? null, boardJson: options.boardJson ?? null, watchJson: options.watchJson ?? null, browserJson: options.browserJson ?? null });
	const gates: GateMap = { G1: g1, G2: g2, G3: g3, G4: g4, G5: g5, G6: g6.gate };
	const metricsSnapshot = await buildMetricsSnapshot(options);
	const git = readGitState(root, !options.dryRun);
	return {
		schemaVersion: HUB_QA_REPORT_SCHEMA, generatedAt: new Date().toISOString(), gitCommit: git.gitCommit, gitDirty: git.gitDirty,
		mode: options.mode, verdict: computeVerdict(gates, defects.counts).verdict, gates,
		benchmarks: { baselines, runs: g6.runs }, browserQa: g6.browserQa, metricsSnapshot, defects, qaFeatures,
	};
}
function formatMetricMap(kind: BenchmarkKind, metrics: Record<string, number> | null): string {
	if (!metrics) return "n/a";
	const parts: string[] = [];
	for (const key of MD_METRIC_KEYS[kind]) if (isFiniteNumber(metrics[key])) parts.push(`${key}=${metrics[key]}`);
	if (parts.length === 0) for (const [key, value] of Object.entries(metrics).slice(0, 4)) parts.push(`${key}=${value}`);
	return parts.join(", ") || "n/a";
}
const tableCell = (value: string): string => value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const checksSummary = (checks: readonly GateCheck[]): string => (checks.length === 0 ? "-" : checks.map((check) => `${check.name}=${check.status}`).join(", "));
const comparisonSummary = (run: BenchmarkRun): string => (run.status === "skipped" ? "skipped" : run.comparison ? `${run.comparison.status} (failures=${run.comparison.failures.length}, warnings=${run.comparison.warnings.length})` : run.reason ? `fail (${run.reason})` : run.status);

export function renderMarkdownReport(report: HubQaReport): string {
	const lines: string[] = [];
	const verdict = computeVerdict(report.gates, report.defects.counts);
	const dirty = report.gitDirty === null ? "unknown" : String(report.gitDirty);
	lines.push("# Agent Hub QA Report", "", `- Schema: \`${report.schemaVersion}\``, `- Generated: \`${report.generatedAt}\``, `- Git: \`${report.gitCommit ?? "unknown"}\` (dirty: \`${dirty}\`)`, `- Mode: \`${report.mode}\``, `- Verdict: **${report.verdict}**`, "- Rationale:");
	for (const reason of verdict.rationale) lines.push(`  - ${reason}`);
	lines.push("", "## Gates (G1-G6)", "", "| Gate | Name | Status | Required | Checks |", "| --- | --- | --- | --- | --- |");
	for (const id of GATE_IDS) {
		const gate = report.gates[id];
		lines.push(`| \`${id}\` | ${tableCell(gate.name)} | \`${gate.status}\` | ${gate.required ? "yes" : "no"} | ${tableCell(checksSummary(gate.checks))} |`);
	}
	lines.push("", "- `G3` and `G4` derive from `G2` test lanes (`test:parallel-safe`, `test:e2e`).");
	lines.push("", "## Benchmarks", "", "| Benchmark | Baseline | Current | Comparison |", "| --- | --- | --- | --- |");
	for (const kind of BENCHMARK_KINDS) {
		const baseline = report.benchmarks.baselines[kind];
		const run = report.benchmarks.runs[kind];
		const current = run.status === "skipped" ? `skipped (${run.reason ?? "no run"})` : formatMetricMap(kind, run.metrics);
		lines.push(`| \`${baseline.benchmark}\` | ${tableCell(formatMetricMap(kind, baseline.metrics))} | ${tableCell(current)} | ${tableCell(comparisonSummary(run))} |`);
	}
	const hot = report.benchmarks.baselines.hotpaths;
	lines.push("", `Hotpaths baseline: \`${hot.benchmarkCount}\` benchmarks (profile: \`${hot.profile ?? "unknown"}\`), metrics: ${Object.keys(hot.metrics).map((id) => `\`${id}\``).join(", ") || "none"}.`);
	lines.push("", "## Browser QA", "", `- Status: \`${report.browserQa.status}\``, `- Source: \`${report.browserQa.source}\``);
	if (report.browserQa.reason) lines.push(`- Reason: ${report.browserQa.reason}`);
	if (report.browserQa.artifactPath) lines.push(`- Artifact: \`${report.browserQa.artifactPath}\``);
	const summary = report.browserQa.summary;
	if (summary) {
		lines.push(`- Nodes: \`${summary.nodes ?? "unknown"}\`, max DOM rows: \`${summary.maxDomRows ?? "unknown"}\`, console errors: \`${summary.consoleErrors ?? "unknown"}\`, page errors: \`${summary.pageErrors ?? "unknown"}\``);
		lines.push(`- Scroll: rAF drop rate \`${summary.rafDropRate ?? "unknown"}\`, p95 frame \`${summary.p95FrameDeltaMs ?? "unknown"}ms\`, long tasks \`${summary.longTaskCount ?? "unknown"}\` (max \`${summary.maxLongTaskMs ?? "unknown"}ms\`)`);
		lines.push(`- Checks: \`${summary.checksPassed}/${summary.checksTotal}\` passed, SSE live reflected: \`${summary.sseLiveReflected === null ? "unknown" : String(summary.sseLiveReflected)}\``);
		if (summary.failures.length > 0) lines.push(`- Failures: ${summary.failures.slice(0, 5).map((failure) => `\`${tableCell(failure)}\``).join(", ")}`);
	}
	lines.push("", "## Metrics Snapshot", "", `- Status: \`${report.metricsSnapshot.status}\``, `- Source: \`${report.metricsSnapshot.source}\``);
	if (report.metricsSnapshot.reason) lines.push(`- Reason: ${report.metricsSnapshot.reason}`);
	if (report.metricsSnapshot.path) lines.push(`- Path: \`${report.metricsSnapshot.path}\``);
	if (report.metricsSnapshot.url) lines.push(`- URL: \`${report.metricsSnapshot.url}\``);
	if (report.metricsSnapshot.snapshot) {
		const stats: string[] = [];
		for (const key of ["uptimeSeconds", "httpRequestsTotal", "httpErrorsTotal", "httpMutationsTotal"]) {
			const value = report.metricsSnapshot.snapshot[key];
			if (isFiniteNumber(value)) stats.push(`${key}=${value}`);
		}
		if (stats.length > 0) lines.push(`- Snapshot: ${stats.join(", ")}`);
	}
	const counts = report.defects.counts;
	lines.push(
		"", "## Defects (DEF-*)", "",
		`- Counts: total \`${counts.total}\`, resolved \`${counts.resolved}\`, partial \`${counts.partial}\`, open \`${counts.open}\`, unresolved \`${counts.unresolved}\``,
		`- Severity (all): S0 \`${counts.bySeverity.S0}\`, S1 \`${counts.bySeverity.S1}\`, S2 \`${counts.bySeverity.S2}\`, S3 \`${counts.bySeverity.S3}\``,
		`- Unresolved severity: S0 \`${counts.unresolvedBySeverity.S0}\`, S1 \`${counts.unresolvedBySeverity.S1}\`, S2 \`${counts.unresolvedBySeverity.S2}\`, S3 \`${counts.unresolvedBySeverity.S3}\``,
	);
	const unresolved = report.defects.items.filter((item) => item.status !== "RESOLVED");
	if (unresolved.length === 0) lines.push("- Open/partial items: none");
	else {
		lines.push("- Open/partial items:");
		for (const item of unresolved) lines.push(`  - \`${item.id}\` (\`${item.severity}\`, \`${item.status}\`): ${item.summary}`);
	}
	lines.push("", "## QA Features (QA-*)", "", `- Counts: total \`${report.qaFeatures.counts.total}\`, implemented \`${report.qaFeatures.counts.implemented}\`, partial \`${report.qaFeatures.counts.partial}\`, planned \`${report.qaFeatures.counts.planned}\``);
	for (const status of Object.keys(report.qaFeatures.counts.byStatus)) {
		const ids = report.qaFeatures.items.filter((item) => item.status === status).map((item) => `\`${item.id}\``);
		lines.push(`- \`${status}\`: ${ids.length > 0 ? ids.join(", ") : "none"}`);
	}
	return `${lines.join("\n")}\n`;
}

const usage = (): string => [
	"Usage: pnpm run qa:hub:report -- [options]", "",
	"  --mode fast|full          fast (default) runs check:docs, test:lanes:audit, release:check, check:mcp-spec; full runs G1/G2/G5/G6 commands",
	"  --dry-run                 Parse defects/baselines and build the report without running commands",
	"  --skip-browser            Skip qa-hub-browser execution in full mode",
	"  --skip-benchmarks         Skip hub benchmark execution in full mode",
	"  --scan-json <path>        Load a pre-existing benchmark-hub-scan JSON artifact",
	"  --board-json <path>       Load a pre-existing benchmark-hub-board JSON artifact",
	"  --watch-json <path>       Load a pre-existing benchmark-hub-watch JSON artifact",
	"  --browser-json <path>     Load a pre-existing qa-hub-browser JSON artifact",
	"  --metrics-json <path>     Load a pre-existing /metrics?format=json artifact",
	"  --metrics-url <url>       Fetch a live /metrics?format=json snapshot",
	"  --out-dir <dir>           Write hub-qa-report.json and hub-qa-report.md into <dir>",
	"  --json                    Print the JSON report to stdout",
	"  --markdown                Print the Markdown report to stdout (default)",
	"  --enforce                 Exit 1 when verdict is No-Go or any executed gate fails",
	"  --help                    Show this help",
].join("\n");

const BOOL_FLAGS = { "--dry-run": "dryRun", "--skip-browser": "skipBrowser", "--skip-benchmarks": "skipBenchmarks", "--json": "json", "--markdown": "markdown", "--enforce": "enforce" } as const;
const PATH_FLAGS = { "--out-dir": "outDir", "--scan-json": "scanJson", "--board-json": "boardJson", "--watch-json": "watchJson", "--browser-json": "browserJson", "--metrics-json": "metricsJson", "--metrics-url": "metricsUrl" } as const;
type BoolFlag = keyof typeof BOOL_FLAGS;
type PathFlag = keyof typeof PATH_FLAGS;

function readOptionValue(argv: readonly string[], index: number, arg: string): { name: string; value: string; nextIndex: number } {
	const equals = arg.indexOf("=");
	if (equals >= 0) {
		const name = arg.slice(0, equals);
		const value = arg.slice(equals + 1);
		if (!value) throw new Error(`${name} requires a value`);
		return { name, value, nextIndex: index };
	}
	const value = argv[index + 1];
	if (!value || value.startsWith("--")) throw new Error(`${arg} requires a value`);
	return { name: arg, value, nextIndex: index + 1 };
}

export function parseCliOptions(argv: readonly string[]): CliOptions {
	const options: CliOptions = { mode: "fast", dryRun: false, skipBrowser: false, skipBenchmarks: false, outDir: null, scanJson: null, boardJson: null, watchJson: null, browserJson: null, metricsJson: null, metricsUrl: null, json: false, markdown: false, enforce: false, help: false };
	if (argv.includes("--help") || argv.includes("-h")) {
		options.help = true;
		return options;
	}
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === undefined || arg === "--") continue;
		if (arg in BOOL_FLAGS) {
			options[BOOL_FLAGS[arg as BoolFlag]] = true;
			continue;
		}
		const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
		if (name === "--mode") {
			const parsed = readOptionValue(argv, index, arg);
			index = parsed.nextIndex;
			if (parsed.value !== "fast" && parsed.value !== "full") throw new Error("--mode must be 'fast' or 'full'");
			options.mode = parsed.value;
		} else if (name in PATH_FLAGS) {
			const parsed = readOptionValue(argv, index, arg);
			index = parsed.nextIndex;
			options[PATH_FLAGS[name as PathFlag]] = parsed.value;
		} else {
			throw new Error(`Unknown option: ${arg}`);
		}
	}
	return options;
}

export async function runHubQaReportCli(argv: readonly string[]): Promise<number> {
	const options = parseCliOptions(argv);
	if (options.help) {
		process.stdout.write(`${usage()}\n`);
		return 0;
	}
	const report = await generateHubQaReport({ mode: options.mode, dryRun: options.dryRun, skipBrowser: options.skipBrowser, skipBenchmarks: options.skipBenchmarks, scanJson: options.scanJson, boardJson: options.boardJson, watchJson: options.watchJson, browserJson: options.browserJson, metricsJson: options.metricsJson, metricsUrl: options.metricsUrl });
	const markdown = renderMarkdownReport(report);
	const json = `${JSON.stringify(report, null, 2)}\n`;
	if (options.outDir) {
		const outDir = resolve(process.cwd(), options.outDir);
		mkdirSync(outDir, { recursive: true });
		writeFileSync(join(outDir, "hub-qa-report.json"), json, "utf8");
		writeFileSync(join(outDir, "hub-qa-report.md"), markdown, "utf8");
	}
	if (options.json) process.stdout.write(json);
	if (options.markdown || (!options.json && !options.markdown)) process.stdout.write(markdown);
	if (options.enforce && (report.verdict === "No-Go" || GATE_IDS.some((id) => report.gates[id].status === "fail"))) return 1;
	return 0;
}

if (import.meta.main) {
	runHubQaReportCli(process.argv.slice(2))
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error: unknown) => {
			process.stderr.write(`${errorMessage(error)}\n`);
			process.exitCode = 1;
		});
}
