#!/usr/bin/env node

/**
 * Shared versioned baseline schema and dual-threshold regression comparison
 * for agent hub benchmarks, mirroring docs/qa/evaluation-criteria.md §2.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const HUB_BENCHMARK_BASELINE_SCHEMA =
	"bun-graph-db.hub-benchmark-baseline.v1" as const;

export type HubBenchmarkMetricMode =
	| "median"
	| "p95"
	| "single-shot"
	| "memory";

export interface BaselineMetricSpec {
	/** Regression rule applied to this metric. */
	mode: HubBenchmarkMetricMode;
	/** Percent regression threshold override. */
	regressionPercent?: number;
	/** Absolute delta floor in milliseconds; smaller deltas are noise. */
	minDeltaMs?: number;
	/** Hard absolute failure limit in milliseconds. */
	maxAbsoluteMs?: number;
	/** Hard absolute failure limit in MiB. */
	maxAbsoluteMiB?: number;
}

export interface HubBenchmarkRuntime {
	node: string;
	platform: string;
	arch: string;
	sqlite?: string;
	dbMode?: string;
	[key: string]: unknown;
}

export interface HubBenchmarkLimits {
	medianRegressionPercent: number;
	p95RegressionPercent: number;
	singleShotRegressionPercent: number;
	absoluteFloorMs: number;
	rssWarningPercent: number;
	rssWarningDeltaMiB: number;
	rssMaxMiB: number;
	maxAbsoluteMs?: Record<string, number>;
	metricSpecs?: Record<string, BaselineMetricSpec>;
}

export interface HubBenchmarkBaseline {
	schemaVersion: string;
	benchmark: string;
	generatedAt: string;
	runtime: HubBenchmarkRuntime;
	metrics: Record<string, number>;
	limits: HubBenchmarkLimits;
}

export interface HubBaselineViolation {
	metric: string;
	mode: HubBenchmarkMetricMode;
	severity: "failure" | "warning";
	baseline: number;
	current: number;
	delta: number;
	deltaMs: number;
	regressionPercent: number | null;
	percentThreshold?: number;
	absoluteFloorMs?: number;
	absoluteLimit?: number;
	message: string;
}

export interface HubBaselineComparison {
	status: "pass" | "warning" | "fail";
	benchmark: string;
	passed: boolean;
	thresholds: HubBenchmarkLimits;
	comparedMetrics: string[];
	failures: HubBaselineViolation[];
	warnings: HubBaselineViolation[];
}

export interface BaselineCliFlags {
	baselinePath?: string;
	writeBaselinePath?: string;
	enforce: boolean;
}

export type HubBenchmarkComparisonInput =
	| HubBenchmarkBaseline
	| {
			benchmark?: string;
			schemaVersion?: string;
			metrics: Record<string, number>;
			limits?: Partial<HubBenchmarkLimits>;
	  }
	| Record<string, number>;

export const DEFAULT_HUB_BENCHMARK_LIMITS: Readonly<HubBenchmarkLimits> = {
	medianRegressionPercent: 15,
	p95RegressionPercent: 20,
	singleShotRegressionPercent: 15,
	absoluteFloorMs: 5,
	rssWarningPercent: 20,
	rssWarningDeltaMiB: 32,
	rssMaxMiB: 768,
	maxAbsoluteMs: {},
	metricSpecs: {},
};

export function createDefaultHubBenchmarkLimits(
	overrides: Partial<HubBenchmarkLimits> = {},
): HubBenchmarkLimits {
	const merged: HubBenchmarkLimits = {
		...DEFAULT_HUB_BENCHMARK_LIMITS,
		...overrides,
		maxAbsoluteMs: {
			...(DEFAULT_HUB_BENCHMARK_LIMITS.maxAbsoluteMs ?? {}),
			...(overrides.maxAbsoluteMs ?? {}),
		},
		metricSpecs: {
			...(DEFAULT_HUB_BENCHMARK_LIMITS.metricSpecs ?? {}),
			...(overrides.metricSpecs ?? {}),
		},
	};
	return merged;
}

export function parseBaselineCliFlags(
	argv: readonly string[],
): BaselineCliFlags {
	let baselinePath: string | undefined;
	let writeBaselinePath: string | undefined;
	let enforce = false;

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index];
		if (arg === undefined) continue;
		if (arg === "--enforce") {
			enforce = true;
			continue;
		}
		if (arg === "--baseline") {
			const value = argv[index + 1];
			if (!value || value.startsWith("--")) {
				throw new Error("--baseline requires a path");
			}
			baselinePath = value;
			index += 1;
			continue;
		}
		if (arg.startsWith("--baseline=")) {
			const value = arg.slice("--baseline=".length);
			if (!value) throw new Error("--baseline requires a path");
			baselinePath = value;
			continue;
		}
		if (arg === "--write-baseline") {
			const value = argv[index + 1];
			if (!value || value.startsWith("--")) {
				throw new Error("--write-baseline requires a path");
			}
			writeBaselinePath = value;
			index += 1;
			continue;
		}
		if (arg.startsWith("--write-baseline=")) {
			const value = arg.slice("--write-baseline=".length);
			if (!value) throw new Error("--write-baseline requires a path");
			writeBaselinePath = value;
		}
	}

	if (enforce && !baselinePath) {
		throw new Error("--enforce requires --baseline");
	}

	return {
		...(baselinePath !== undefined ? { baselinePath } : {}),
		...(writeBaselinePath !== undefined ? { writeBaselinePath } : {}),
		enforce,
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertHubBenchmarkBaseline(
	value: unknown,
	source: string,
): asserts value is HubBenchmarkBaseline {
	if (!isRecord(value)) {
		throw new Error(`Invalid hub benchmark baseline '${source}': expected object`);
	}
	if (typeof value.schemaVersion !== "string" || value.schemaVersion.trim() === "") {
		throw new Error(
			`Invalid hub benchmark baseline '${source}': schemaVersion is required`,
		);
	}
	if (typeof value.benchmark !== "string" || value.benchmark.trim() === "") {
		throw new Error(
			`Invalid hub benchmark baseline '${source}': benchmark is required`,
		);
	}
	if (typeof value.generatedAt !== "string" || value.generatedAt.trim() === "") {
		throw new Error(
			`Invalid hub benchmark baseline '${source}': generatedAt is required`,
		);
	}
	if (!isRecord(value.runtime)) {
		throw new Error(
			`Invalid hub benchmark baseline '${source}': runtime must be an object`,
		);
	}
	if (!isRecord(value.metrics)) {
		throw new Error(
			`Invalid hub benchmark baseline '${source}': metrics must be an object`,
		);
	}
	for (const [metric, raw] of Object.entries(value.metrics)) {
		if (typeof raw !== "number" || !Number.isFinite(raw)) {
			throw new Error(
				`Invalid hub benchmark baseline '${source}': metric '${metric}' must be a finite number`,
			);
		}
	}
	if (!isRecord(value.limits)) {
		throw new Error(
			`Invalid hub benchmark baseline '${source}': limits must be an object`,
		);
	}
}

export function loadBaseline(path: string): HubBenchmarkBaseline {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`Failed to load hub benchmark baseline '${path}'`, {
			cause: error,
		});
	}
	assertHubBenchmarkBaseline(parsed, path);
	return parsed;
}

export function writeBaseline(
	path: string,
	data: HubBenchmarkBaseline,
): void {
	assertHubBenchmarkBaseline(data, path);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function isLimitOverride(value: unknown): value is Partial<HubBenchmarkLimits> {
	if (!isRecord(value)) return false;
	return [
		"medianRegressionPercent",
		"p95RegressionPercent",
		"singleShotRegressionPercent",
		"absoluteFloorMs",
		"rssWarningPercent",
		"rssWarningDeltaMiB",
		"rssMaxMiB",
		"maxAbsoluteMs",
		"metricSpecs",
	].some((key) => key in value);
}

function inferMetricSpec(metric: string): BaselineMetricSpec | undefined {
	const lower = metric.toLowerCase();
	if (lower.includes("rss") || lower.includes("memory")) {
		return { mode: "memory" };
	}
	if (lower.includes("p95")) return { mode: "p95" };
	if (lower.includes("median") || lower.includes("p50")) {
		return { mode: "median" };
	}
	if (lower.endsWith("ms")) return { mode: "single-shot" };
	return undefined;
}

function metricsOf(source: HubBenchmarkComparisonInput): Record<string, number> {
	if (
		isRecord(source) &&
		isRecord(source.metrics) &&
		!Object.values(source.metrics).some((value) => typeof value !== "number")
	) {
		return source.metrics as Record<string, number>;
	}
	if (isRecord(source) && "metrics" in source && isRecord(source.metrics)) {
		return source.metrics as Record<string, number>;
	}
	return source as Record<string, number>;
}

function benchmarkOf(source: HubBenchmarkComparisonInput): string | undefined {
	if (isRecord(source) && typeof source.benchmark === "string") {
		return source.benchmark;
	}
	return undefined;
}

function schemaOf(source: HubBenchmarkComparisonInput): string | undefined {
	if (isRecord(source) && typeof source.schemaVersion === "string") {
		return source.schemaVersion;
	}
	return undefined;
}

function limitsOf(source: HubBenchmarkComparisonInput): Partial<HubBenchmarkLimits> {
	if (isRecord(source) && isRecord(source.limits)) {
		return source.limits as Partial<HubBenchmarkLimits>;
	}
	return {};
}

function round(value: number): number {
	return Math.round(value * 1_000_000) / 1_000_000;
}

export function compareHubBaseline(
	current: HubBenchmarkComparisonInput,
	baseline: HubBenchmarkComparisonInput,
	limits?: Partial<HubBenchmarkLimits> | Record<string, BaselineMetricSpec>,
): HubBaselineComparison {
	const currentMetrics = metricsOf(current);
	const baselineMetrics = metricsOf(baseline);
	const currentBenchmark = benchmarkOf(current);
	const baselineBenchmark = benchmarkOf(baseline);
	if (
		currentBenchmark !== undefined &&
		baselineBenchmark !== undefined &&
		currentBenchmark !== baselineBenchmark
	) {
		throw new Error(
			`Baseline benchmark mismatch: current '${currentBenchmark}' != baseline '${baselineBenchmark}'`,
		);
	}
	const currentSchema = schemaOf(current);
	const baselineSchema = schemaOf(baseline);
	if (
		currentSchema !== undefined &&
		baselineSchema !== undefined &&
		currentSchema !== baselineSchema
	) {
		throw new Error(
			`Baseline schema mismatch: current '${currentSchema}' != baseline '${baselineSchema}'`,
		);
	}

	const baselineLimits = limitsOf(baseline);
	const thirdArgLimits = isLimitOverride(limits) ? (limits ?? {}) : {};
	const thirdArgSpecs = isLimitOverride(limits)
		? undefined
		: (limits as Record<string, BaselineMetricSpec> | undefined);
	const thresholds = createDefaultHubBenchmarkLimits({
		...baselineLimits,
		...thirdArgLimits,
		maxAbsoluteMs: {
			...(baselineLimits.maxAbsoluteMs ?? {}),
			...(thirdArgLimits.maxAbsoluteMs ?? {}),
		},
		metricSpecs: {
			...(baselineLimits.metricSpecs ?? {}),
			...(thirdArgLimits.metricSpecs ?? {}),
			...(thirdArgSpecs ?? {}),
		},
	});

	let specs: Record<string, BaselineMetricSpec>;
	if (Object.keys(thresholds.metricSpecs ?? {}).length > 0) {
		specs = { ...(thresholds.metricSpecs ?? {}) };
	} else {
		specs = {};
		const keys = new Set([
			...Object.keys(baselineMetrics),
			...Object.keys(currentMetrics),
		]);
		for (const metric of keys) {
			if (
				!(metric in baselineMetrics) ||
				!(metric in currentMetrics)
			) {
				continue;
			}
			const spec = inferMetricSpec(metric);
			if (spec) specs[metric] = spec;
		}
	}

	const failures: HubBaselineViolation[] = [];
	const warnings: HubBaselineViolation[] = [];
	const comparedMetrics: string[] = [];

	for (const [metric, spec] of Object.entries(specs)) {
		if (
			!(metric in baselineMetrics) ||
			!(metric in currentMetrics)
		) {
			continue;
		}
		const baselineValue = baselineMetrics[metric] ?? 0;
		const currentValue = currentMetrics[metric] ?? 0;
		if (
			!Number.isFinite(baselineValue) ||
			!Number.isFinite(currentValue)
		) {
			continue;
		}
		comparedMetrics.push(metric);
		const delta = currentValue - baselineValue;
		const regressionPercent =
			baselineValue === 0
				? currentValue > 0
					? Number.POSITIVE_INFINITY
					: 0
				: (delta / baselineValue) * 100;
		const reportedPercent = Number.isFinite(regressionPercent)
			? round(regressionPercent)
			: null;

		if (spec.mode === "memory") {
			const absoluteLimit =
				spec.maxAbsoluteMiB ?? thresholds.rssMaxMiB;
			const percentThreshold =
				spec.regressionPercent ?? thresholds.rssWarningPercent;
			if (absoluteLimit !== undefined && currentValue > absoluteLimit) {
				failures.push({
					metric,
					mode: "memory",
					severity: "failure",
					baseline: baselineValue,
					current: currentValue,
					delta: round(delta),
					deltaMs: round(delta),
					regressionPercent: reportedPercent,
					absoluteLimit,
					message: `${metric} ${round(currentValue)} exceeds absolute limit ${absoluteLimit}`,
				});
				continue;
			}
			const deltaFloor = spec.minDeltaMs ?? thresholds.rssWarningDeltaMiB;
			const exceedsPercent =
				baselineValue === 0
					? currentValue > 0
					: regressionPercent > percentThreshold;
			if (delta >= deltaFloor && exceedsPercent) {
				warnings.push({
					metric,
					mode: "memory",
					severity: "warning",
					baseline: baselineValue,
					current: currentValue,
					delta: round(delta),
					deltaMs: round(delta),
					regressionPercent: reportedPercent,
					percentThreshold,
					absoluteFloorMs: deltaFloor,
					message: `${metric} regressed ${reportedPercent ?? "inf"}% (+${round(delta)} MiB) over threshold ${percentThreshold}% and +${deltaFloor} MiB`,
				});
			}
			continue;
		}

		const percentThreshold =
			spec.regressionPercent ??
			(spec.mode === "median"
				? thresholds.medianRegressionPercent
				: spec.mode === "p95"
					? thresholds.p95RegressionPercent
					: thresholds.singleShotRegressionPercent);
		const deltaFloor = spec.minDeltaMs ?? thresholds.absoluteFloorMs;
		const absoluteLimit =
			spec.maxAbsoluteMs ?? thresholds.maxAbsoluteMs?.[metric];
		const baseViolation = {
			metric,
			mode: spec.mode,
			severity: "failure" as const,
			baseline: baselineValue,
			current: currentValue,
			delta: round(delta),
			deltaMs: round(delta),
			regressionPercent: reportedPercent,
			percentThreshold,
			absoluteFloorMs: deltaFloor,
		};

		if (absoluteLimit !== undefined && currentValue > absoluteLimit) {
			failures.push({
				...baseViolation,
				absoluteLimit,
				message: `${metric} ${round(currentValue)} exceeds absolute limit ${absoluteLimit}`,
			});
			continue;
		}
		const exceedsPercent =
			baselineValue === 0
				? currentValue > 0
				: regressionPercent > percentThreshold;
		if (delta >= deltaFloor && exceedsPercent) {
			failures.push({
				...baseViolation,
				message: `${metric} regressed ${reportedPercent ?? "inf"}% (+${round(delta)}ms) over threshold ${percentThreshold}% and +${deltaFloor}ms`,
			});
		}
	}

	const status: HubBaselineComparison["status"] =
		failures.length > 0
			? "fail"
			: warnings.length > 0
				? "warning"
				: "pass";
	return {
		status,
		benchmark: currentBenchmark ?? baselineBenchmark ?? "unknown",
		passed: failures.length === 0,
		thresholds,
		comparedMetrics,
		failures,
		warnings,
	};
}
