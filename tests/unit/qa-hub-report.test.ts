import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	computeVerdict,
	countDefects,
	countQaFeatures,
	generateHubQaReport,
	parseFeatureList,
	type DefectCounts,
	type GateId,
	type GateMap,
	type GateReport,
	type GateStatus,
	type HubQaReport,
} from "../../scripts/run-hub-qa-report";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const tempDirectories: string[] = [];

afterEach(() => {
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

function makeGate(id: GateId, status: GateStatus = "pass"): GateReport {
	return { id, name: id, status, required: true, checks: [] };
}

function makeGates(overrides: Partial<Record<GateId, GateStatus>> = {}): GateMap {
	return {
		G1: makeGate("G1", overrides.G1 ?? "pass"),
		G2: makeGate("G2", overrides.G2 ?? "pass"),
		G3: makeGate("G3", overrides.G3 ?? "pass"),
		G4: makeGate("G4", overrides.G4 ?? "pass"),
		G5: makeGate("G5", overrides.G5 ?? "pass"),
		G6: makeGate("G6", overrides.G6 ?? "pass"),
	};
}

function makeDefects(counts: Partial<Record<"S0" | "S1" | "S2" | "S3", number>> = {}): DefectCounts {
	const unresolvedBySeverity = {
		S0: counts.S0 ?? 0,
		S1: counts.S1 ?? 0,
		S2: counts.S2 ?? 0,
		S3: counts.S3 ?? 0,
	};
	const total =
		unresolvedBySeverity.S0 + unresolvedBySeverity.S1 + unresolvedBySeverity.S2 + unresolvedBySeverity.S3;
	return {
		total,
		resolved: 0,
		partial: 0,
		open: 0,
		unresolved: total,
		bySeverity: { ...unresolvedBySeverity },
		unresolvedBySeverity,
		byStatus: { OPEN: 0, PARTIAL: 0, RESOLVED: 0 },
	};
}

describe("hub QA report", () => {
	it("parses DEF-* and QA-* rows from the real feature list", () => {
		const markdown = readFileSync(resolve(REPO_ROOT, "docs/qa/feature-list.md"), "utf8");
		const parsed = parseFeatureList(markdown);

		expect(parsed.defects).toHaveLength(12);
		expect(parsed.qaFeatures).toHaveLength(14);
		expect(parsed.defects.find((item) => item.id === "DEF-01")).toMatchObject({
			severity: "S1",
			status: "RESOLVED",
		});
		expect(parsed.defects.find((item) => item.id === "DEF-06")).toMatchObject({
			severity: "S2",
			status: "RESOLVED",
		});
		expect(parsed.qaFeatures.find((item) => item.id === "QA-08")).toMatchObject({
			status: "IMPLEMENTED",
			priority: "P1",
		});
		expect(parsed.qaFeatures.find((item) => item.id === "QA-14")).toMatchObject({
			status: "IMPLEMENTED",
			priority: "P2",
		});

		const defectCounts = countDefects(parsed.defects);
		expect(defectCounts).toMatchObject({
			total: 12,
			resolved: 12,
			partial: 0,
			open: 0,
			unresolved: 0,
		});
		expect(defectCounts.bySeverity).toEqual({ S0: 0, S1: 1, S2: 7, S3: 4 });
		expect(defectCounts.unresolvedBySeverity).toEqual({ S0: 0, S1: 0, S2: 0, S3: 0 });
		expect(countQaFeatures(parsed.qaFeatures)).toEqual({
			total: 14,
			implemented: 14,
			partial: 0,
			planned: 0,
			byStatus: { IMPLEMENTED: 14, PARTIAL: 0, PLANNED: 0 },
		});
	});

	it("parses synthetic S0/S1/S2 fixtures and counts unresolved severities", () => {
		const synthetic = [
			"| ID | 심각도 | 상태 | 현상 및 근거 위치 | 영향 | 해결 / 권고 조치 |",
			"| --- | --- | --- | --- | --- | --- |",
			"| `DEF-90` | `S0` | `OPEN` | Blocker path escape | data loss | fix now |",
			"| `DEF-91` | `S1` | `PARTIAL` | Major API failure | broken API | follow-up |",
			"| `DEF-92` | `S2` | `RESOLVED` | Minor UI duplicate | cosmetic | fixed |",
			"| `DEF-93` | `S2` | `OPEN` | Minor browser gap | backlog | link issue |",
			"",
			"| ID | 기능명 | 상태 | 우선순위 | 현재 위치 / 제안 위치 | 상세 명세 |",
			"| --- | --- | --- | --- | --- | --- |",
			"| `QA-90` | Synthetic feature | `PARTIAL` | P1 | `scripts/synthetic.ts` | sample detail |",
		].join("\n");
		const parsed = parseFeatureList(synthetic);

		expect(parsed.defects.map((item) => item.id)).toEqual(["DEF-90", "DEF-91", "DEF-92", "DEF-93"]);
		expect(parsed.defects[0]).toMatchObject({
			severity: "S0",
			status: "OPEN",
			summary: "Blocker path escape",
		});
		expect(parsed.defects[1]).toMatchObject({ severity: "S1", status: "PARTIAL" });
		expect(parsed.defects[2]).toMatchObject({ severity: "S2", status: "RESOLVED" });
		expect(parsed.qaFeatures).toEqual([
			{
				id: "QA-90",
				name: "Synthetic feature",
				status: "PARTIAL",
				priority: "P1",
				location: "`scripts/synthetic.ts`",
			},
		]);
		expect(countDefects(parsed.defects)).toMatchObject({
			total: 4,
			resolved: 1,
			partial: 1,
			open: 2,
			unresolved: 3,
		});
		expect(countDefects(parsed.defects).unresolvedBySeverity).toEqual({
			S0: 1,
			S1: 1,
			S2: 1,
			S3: 0,
		});
		expect(countQaFeatures(parsed.qaFeatures)).toMatchObject({ total: 1, partial: 1 });
	});

	it("computes Go, Conditional Go, and No-Go verdicts with skipped-gate honesty", () => {
		const cleanDefects = makeDefects();
		expect(computeVerdict(makeGates(), cleanDefects).verdict).toBe("Go");

		const skipped = computeVerdict(makeGates({ G6: "skipped" }), cleanDefects);
		expect(skipped.verdict).toBe("Conditional Go");
		expect(skipped.rationale.join(" ")).toContain("G6");

		expect(computeVerdict(makeGates(), makeDefects({ S2: 1 })).verdict).toBe("Conditional Go");

		const s1Blocked = computeVerdict(makeGates(), makeDefects({ S1: 1 }));
		expect(s1Blocked.verdict).toBe("No-Go");
		expect(s1Blocked.rationale.join(" ")).toContain("S1=1");

		const s0Blocked = computeVerdict(makeGates(), makeDefects({ S0: 1 }));
		expect(s0Blocked.verdict).toBe("No-Go");
		expect(s0Blocked.rationale.join(" ")).toContain("S0=1");

		const failedGate = computeVerdict(makeGates({ G2: "fail" }), cleanDefects);
		expect(failedGate.verdict).toBe("No-Go");
		expect(failedGate.rationale.join(" ")).toContain("G2");
	});

	it("writes valid JSON and Markdown reports with --dry-run --out-dir without repo pollution", () => {
		const outDir = mkdtempSync(join(tmpdir(), "hub-qa-report-test-"));
		tempDirectories.push(outDir);
		const before = readdirSync(REPO_ROOT).sort();

		const stdout = execFileSync(
			process.execPath,
			[
				"--import",
				"tsx",
				"scripts/run-hub-qa-report.ts",
				"--mode",
				"fast",
				"--dry-run",
				"--out-dir",
				outDir,
				"--json",
			],
			{ cwd: REPO_ROOT, encoding: "utf8" },
		);

		expect(readdirSync(REPO_ROOT).sort()).toEqual(before);
		expect(readdirSync(outDir).sort()).toEqual(["hub-qa-report.json", "hub-qa-report.md"]);

		const report = JSON.parse(
			readFileSync(join(outDir, "hub-qa-report.json"), "utf8"),
		) as HubQaReport;
		expect(JSON.parse(stdout)).toEqual(report);
		expect(report.schemaVersion).toBe("hub-qa-report/v1");
		expect(report.mode).toBe("fast");
		expect(report.verdict).toBe("Conditional Go");
		expect(report.gitCommit).toMatch(/^[0-9a-f]{40}$/);
		for (const id of ["G1", "G2", "G3", "G4", "G5", "G6"] as const) {
			expect(report.gates[id].status).toBe("skipped");
		}
		expect(report.benchmarks.baselines.scan.metrics.scanMs).toBe(17475);
		expect(report.benchmarks.baselines.hotpaths.benchmarkCount).toBe(6);
		expect(report.browserQa.status).toBe("skipped");
		expect(report.metricsSnapshot.status).toBe("skipped");
		expect(report.metricsSnapshot.reason).toBe("dry-run");
		expect(report.defects.counts.total).toBe(12);
		expect(report.qaFeatures.counts.total).toBe(14);

		const markdown = readFileSync(join(outDir, "hub-qa-report.md"), "utf8");
		expect(markdown).toContain("# Agent Hub QA Report");
		expect(markdown).toContain("**Conditional Go**");
		expect(markdown).toContain("| `G1` |");
		expect(markdown).toContain("Open/partial items: none");
		expect(markdown).toContain("`QA-13`");
		expect(markdown).not.toContain("\u2026");
	});

	it("runs hook and pre-commit suites in full-mode G5 while keeping fast mode lean", async () => {
		const fast = await generateHubQaReport({
			mode: "fast",
			dryRun: true,
			skipBrowser: false,
			skipBenchmarks: false,
		});
		const full = await generateHubQaReport({
			mode: "full",
			dryRun: true,
			skipBrowser: false,
			skipBenchmarks: false,
		});

		expect(fast.gates.G5.checks.map((check) => check.name)).toEqual([
			"check:mcp-spec",
		]);
		expect(full.gates.G5.checks.map((check) => check.name)).toEqual([
			"check:mcp-spec",
			"agent-hub-hook-faults.test.ts",
			"agent-hub-m3.test.ts",
		]);
		const fullCommands = full.gates.G5.checks.map((check) => check.command);
		expect(fullCommands).toEqual(
			expect.arrayContaining([
				expect.stringContaining("agent-hub-hook-faults.test.ts"),
				expect.stringContaining("agent-hub-m3.test.ts"),
			]),
		);
	});
});
