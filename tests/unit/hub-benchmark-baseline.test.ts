import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	HUB_BENCHMARK_BASELINE_SCHEMA,
	type HubBenchmarkBaseline,
	compareHubBaseline,
	createDefaultHubBenchmarkLimits,
	loadBaseline,
	parseBaselineCliFlags,
	writeBaseline,
} from "../../scripts/hub-benchmark-baseline";

const tempDirectories: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "hub-benchmark-baseline-"));
	tempDirectories.push(dir);
	return dir;
}

function makeBaseline(
	metrics: Record<string, number>,
	specOverrides: Parameters<typeof createDefaultHubBenchmarkLimits>[0] = {},
): HubBenchmarkBaseline {
	return {
		schemaVersion: HUB_BENCHMARK_BASELINE_SCHEMA,
		benchmark: "hub-scan",
		generatedAt: "2026-12-20T00:00:00.000Z",
		runtime: {
			node: process.version,
			platform: process.platform,
			arch: process.arch,
			dbMode: "memory",
		},
		metrics,
		limits: createDefaultHubBenchmarkLimits({
			metricSpecs: {
				medianMs: { mode: "median" },
				p95Ms: { mode: "p95" },
				scanMs: { mode: "single-shot", maxAbsoluteMs: 25_000 },
				rssMb: { mode: "memory" },
			},
			...specOverrides,
		}),
	};
}

afterEach(() => {
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("hub benchmark baseline helper", () => {
	it("passes when all metrics stay within dual thresholds", () => {
		const baseline = makeBaseline({
			medianMs: 100,
			p95Ms: 200,
			scanMs: 1_000,
			rssMb: 300,
		});
		const current = makeBaseline({
			medianMs: 110,
			p95Ms: 220,
			scanMs: 1_100,
			rssMb: 310,
		});

		const comparison = compareHubBaseline(current, baseline);
		expect(comparison.status).toBe("pass");
		expect(comparison.passed).toBe(true);
		expect(comparison.failures).toEqual([]);
		expect(comparison.warnings).toEqual([]);
	});

	it("suppresses regressions whose absolute delta is below 5ms", () => {
		const baseline = makeBaseline({
			medianMs: 10,
			p95Ms: 10,
			scanMs: 10,
			rssMb: 300,
		});
		const current = makeBaseline({
			medianMs: 14.5,
			p95Ms: 14.8,
			scanMs: 14.9,
			rssMb: 300,
		});

		const comparison = compareHubBaseline(current, baseline);
		expect(comparison.status).toBe("pass");
		expect(comparison.failures).toEqual([]);
		expect(comparison.warnings).toEqual([]);
	});

	it("fails a median regression above 15% with at least 5ms delta", () => {
		const baseline = makeBaseline({
			medianMs: 100,
			p95Ms: 100,
			scanMs: 1_000,
			rssMb: 300,
		});
		const current = makeBaseline({
			medianMs: 116,
			p95Ms: 100,
			scanMs: 1_000,
			rssMb: 300,
		});

		const comparison = compareHubBaseline(current, baseline);
		expect(comparison.status).toBe("fail");
		expect(comparison.passed).toBe(false);
		expect(comparison.failures).toHaveLength(1);
		expect(comparison.failures[0]).toMatchObject({
			metric: "medianMs",
			mode: "median",
			severity: "failure",
			baseline: 100,
			current: 116,
			delta: 16,
			regressionPercent: 16,
			percentThreshold: 15,
			absoluteFloorMs: 5,
		});
	});

	it("fails a p95 regression above 20% with at least 5ms delta", () => {
		const baseline = makeBaseline({
			medianMs: 100,
			p95Ms: 100,
			scanMs: 1_000,
			rssMb: 300,
		});
		const current = makeBaseline({
			medianMs: 100,
			p95Ms: 121,
			scanMs: 1_000,
			rssMb: 300,
		});

		const comparison = compareHubBaseline(current, baseline);
		expect(comparison.status).toBe("fail");
		expect(comparison.failures).toHaveLength(1);
		expect(comparison.failures[0]).toMatchObject({
			metric: "p95Ms",
			mode: "p95",
			baseline: 100,
			current: 121,
			delta: 21,
			regressionPercent: 21,
			percentThreshold: 20,
		});
	});

	it("fails single-shot scan regressions and explicit maxAbsoluteMs limits", () => {
		const baseline = makeBaseline({
			scanMs: 1_000,
			rssMb: 300,
		});
		const regressed = makeBaseline({
			scanMs: 1_200,
			rssMb: 300,
		});
		const regressionComparison = compareHubBaseline(regressed, baseline);
		expect(regressionComparison.status).toBe("fail");
		expect(regressionComparison.failures[0]).toMatchObject({
			metric: "scanMs",
			mode: "single-shot",
			percentThreshold: 15,
		});

		const overLimit = makeBaseline({
			scanMs: 25_001,
			rssMb: 300,
		});
		const absoluteComparison = compareHubBaseline(overLimit, baseline);
		expect(absoluteComparison.status).toBe("fail");
		expect(absoluteComparison.failures[0]).toMatchObject({
			metric: "scanMs",
			absoluteLimit: 25_000,
		});
	});

	it("warns on relative RSS growth and hard-fails above the SLI-02 limit", () => {
		const baseline = makeBaseline({
			medianMs: 100,
			p95Ms: 100,
			scanMs: 1_000,
			rssMb: 300,
		});
		const warning = compareHubBaseline(
			makeBaseline({
				medianMs: 100,
				p95Ms: 100,
				scanMs: 1_000,
				rssMb: 380,
			}),
			baseline,
		);
		expect(warning.status).toBe("warning");
		expect(warning.passed).toBe(true);
		expect(warning.failures).toEqual([]);
		expect(warning.warnings).toHaveLength(1);
		expect(warning.warnings[0]).toMatchObject({
			metric: "rssMb",
			mode: "memory",
			severity: "warning",
			baseline: 300,
			current: 380,
			delta: 80,
			percentThreshold: 20,
			absoluteFloorMs: 32,
		});

		const hardFail = compareHubBaseline(
			makeBaseline({
				medianMs: 100,
				p95Ms: 100,
				scanMs: 1_000,
				rssMb: 780,
			}),
			baseline,
		);
		expect(hardFail.status).toBe("fail");
		expect(hardFail.warnings).toEqual([]);
		expect(hardFail.failures).toHaveLength(1);
		expect(hardFail.failures[0]).toMatchObject({
			metric: "rssMb",
			mode: "memory",
			severity: "failure",
			absoluteLimit: 768,
		});
	});

	it("round-trips baseline JSON through writeBaseline and loadBaseline", () => {
		const directory = makeTempDir();
		const path = join(directory, "nested", "baseline.json");
		const baseline = makeBaseline({
			medianMs: 12.5,
			p95Ms: 25.25,
			scanMs: 1_234.5,
			rssMb: 321.4,
		});

		writeBaseline(path, baseline);
		const raw = readFileSync(path, "utf8");
		expect(raw.endsWith("\n")).toBe(true);
		expect(JSON.parse(raw)).toEqual(baseline);
		expect(loadBaseline(path)).toEqual(baseline);
	});

	it("parses baseline CLI flags and rejects enforce without a baseline", () => {
		expect(
			parseBaselineCliFlags([
				"--db-mode",
				"memory",
				"--baseline",
				"baseline.json",
				"--enforce",
				"--write-baseline=next.json",
			]),
		).toEqual({
			baselinePath: "baseline.json",
			writeBaselinePath: "next.json",
			enforce: true,
		});
		expect(() => parseBaselineCliFlags(["--enforce"])).toThrow(
			"--enforce requires --baseline",
		);
		expect(() => parseBaselineCliFlags(["--baseline"])).toThrow(
			"--baseline requires a path",
		);
	});
});
