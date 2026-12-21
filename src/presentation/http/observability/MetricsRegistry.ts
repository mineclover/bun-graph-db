import type { PerformanceMonitor } from "@/core/utils/PerformanceMonitor.js";

export type HttpSurfaceKind =
	| "rest"
	| "graphql"
	| "mcp"
	| "studio"
	| "health"
	| "metrics"
	| "other";

export interface HttpMetricTelemetry {
	method: string;
	surface: HttpSurfaceKind;
	status: number;
	durationMs: number;
	isMutation?: boolean;
	route?: string;
}

export type HubCheckDecision = "allow" | "warn" | "deny";

export type HubCheckBreakdownOp = "write" | "delete" | "move";
export type HubCheckBreakdownMode = "advisory" | "enforce";
export type HubCheckBreakdownReason =
	| "NONE"
	| "OCCUPANCY_CONFLICT"
	| "LEASE_REQUIRED";
export type HubCheckBreakdownSurface = "rest" | "mcp" | "service";

export interface HubCheckBreakdownLabels {
	op?: HubCheckBreakdownOp;
	mode?: HubCheckBreakdownMode;
	reason?: HubCheckBreakdownReason;
	surface?: HubCheckBreakdownSurface;
}

export interface HubCheckBreakdownEntry {
	decision: HubCheckDecision;
	op: HubCheckBreakdownOp;
	mode: HubCheckBreakdownMode;
	reason: HubCheckBreakdownReason;
	surface: HubCheckBreakdownSurface;
	count: number;
}

export type HubHookLatencyStage =
	| "hashMs"
	| "httpRttMs"
	| "clientTotalMs"
	| "hash"
	| "http_rtt"
	| "client_total";

export interface HubHookLatencySplit {
	hashMs?: number;
	httpRttMs?: number;
	clientTotalMs?: number;
}

export type HubHookFailureMode = "fail_open" | "fail_closed";
export type HubHookFailureReason =
	| "timeout"
	| "network"
	| "invalid_json"
	| "invalid_response"
	| "aborted"
	| "parse_error"
	| "http_4xx"
	| "http_5xx"
	| "http_other"
	| "http_error"
	| "unknown"
	| "other";
export type HubWatchReconcileMode = "incremental" | "full";
export type HubWatchSkippedReason = "ignored" | "symlink" | "error";
export type HubScanPathKind = "file" | "dir" | "skipped";
export type SseDropReason = "slow_consumer" | "abort";

export interface HubScanMetricsInput {
	durationMs: number;
	files: number;
	dirs: number;
	skipped: number;
}

export interface HubDurationHistogram {
	count: number;
	sum: number;
	buckets: Record<string, number>;
}

export interface SlowOperationEntry {
	operation: string;
	durationMs: number;
	success: boolean;
	endedAt: number;
}

export interface SlowOperationsSnapshot {
	totalCount: number;
	slowThresholdMs: number;
	recent: SlowOperationEntry[];
}

export interface RuntimeMetricsSnapshot {
	processResidentMemoryBytes?: number;
	eventLoopLagMs?: number;
	sqliteWalSizeBytes?: number;
	sqliteWalCheckpointDurationMs?: number;
}

export interface HubMetricsJsonSnapshot {
	checkDecisions: Record<HubCheckDecision, number>;
	hookLatencyMs: HubDurationHistogram;
	untrackedTotal: number;
	checkBreakdowns: HubCheckBreakdownEntry[];
	hookSplitLatencyMs: {
		hashMs: HubDurationHistogram;
		httpRttMs: HubDurationHistogram;
		clientTotalMs: HubDurationHistogram;
	};
	hookFailures: Record<string, number>;
	scanDurationMs: HubDurationHistogram;
	scanPathsTotal: Record<string, number>;
	watchReconcileDurationMs: {
		incremental: HubDurationHistogram;
		full: HubDurationHistogram;
	};
	watchPendingPaths: number;
	watchSkippedTotal: Record<string, number>;
	anchorReconcileTotal: Record<string, number>;
	mcpToolCallsTotal: Record<string, number>;
	mcpToolDurationMs: Record<string, HubDurationHistogram>;
	activeSpaces?: number;
	activeClaims?: number;
	activePlans?: number;
	activeLocks?: number;
	watchedSpaces?: number;
	osWatchers?: number;
	reusedWatchers?: number;
	pendingUntrackedTimers?: number;
}

export interface SseMetricsJsonSnapshot {
	activeClients: number;
	droppedClientsTotal: Record<string, number>;
	eventsSentTotal: Record<string, number>;
}

export interface MetricsJsonSnapshot {
	uptimeSeconds: number;
	httpRequestsTotal: number;
	httpErrorsTotal: number;
	httpMutationsTotal: number;
	httpBySurface: Record<string, number>;
	httpByStatus: Record<string, number>;
	authDecisions: Record<string, number>;
	httpRouteDurationMs: Record<string, HubDurationHistogram>;
	durationMs: {
		count: number;
		sum: number;
		buckets: Record<string, number>;
	};
	hub: HubMetricsJsonSnapshot;
	sse: SseMetricsJsonSnapshot;
	activeTokens?: number;
	slowOperations?: SlowOperationsSnapshot;
	runtime?: RuntimeMetricsSnapshot;
}

export interface MetricsExtraGauges {
	activeTokens?: number;
	hubActiveSpaces?: number;
	hubActiveClaims?: number;
	hubActivePlans?: number;
	hubActiveLocks?: number;
	hubWatchedSpaces?: number;
	hubOsWatchers?: number;
	hubReusedWatchers?: number;
	hubPendingUntrackedTimers?: number;
	processResidentMemoryBytes?: number;
	eventLoopLagMs?: number;
	sqliteWalSizeBytes?: number;
	sqliteWalCheckpointDurationMs?: number;
}

const DURATION_BUCKETS = [5, 10, 25, 50, 100, 250, 500, 1000, 5000] as const;
const SLOW_OPERATION_RECENT_LIMIT = 20;
const EXACT_HTTP_ROUTE_TEMPLATES: ReadonlySet<string> = new Set([
	"/api/hub/spaces",
	"/api/hub/board",
	"/api/hub/tree",
	"/api/hub/events",
	"/api/hub/plan",
	"/api/hub/claim",
	"/api/hub/heartbeat",
	"/api/hub/complete",
	"/api/hub/abort",
	"/api/hub/check",
	"/api/hub/context",
	"/api/hub/report-write",
	"/api/hub/hook-telemetry",
	"/api/hub/anchors",
	"/api/workspace/events",
	"/api/workspace/board",
	"/api/workspace/board/rows",
	"/graphql",
	"/mcp",
	"/studio/hub",
	"/studio/occupancy",
	"/studio",
	"/studio/asset",
	"/health",
	"/api/health",
	"/metrics",
	"/api/audit-log",
]);
const STATIC_STUDIO_ASSET_ROUTES: ReadonlySet<string> = new Set([
	"/studio.css",
	"/studio.js",
	"/studio/hub.css",
	"/studio/hub.js",
	"/studio/occupancy.css",
	"/studio/occupancy.js",
]);

interface MutableHistogram {
	count: number;
	sum: number;
	buckets: Map<number, number>;
}

function createHistogram(): MutableHistogram {
	return {
		count: 0,
		sum: 0,
		buckets: new Map(DURATION_BUCKETS.map((bound) => [bound, 0])),
	};
}

function observeHistogram(histogram: MutableHistogram, ms: number): void {
	if (!Number.isFinite(ms) || ms < 0) return;
	histogram.count += 1;
	histogram.sum += ms;
	for (const bound of DURATION_BUCKETS) {
		if (ms <= bound) {
			histogram.buckets.set(
				bound,
				(histogram.buckets.get(bound) ?? 0) + 1,
			);
		}
	}
}

function histogramToJson(histogram: MutableHistogram): HubDurationHistogram {
	const buckets: Record<string, number> = {};
	for (const bound of DURATION_BUCKETS) {
		buckets[String(bound)] = histogram.buckets.get(bound) ?? 0;
	}
	buckets["+Inf"] = histogram.count;
	return {
		count: histogram.count,
		sum: histogram.sum,
		buckets,
	};
}

function normalizeHubCheckLabels(
	details: HubCheckBreakdownLabels | undefined,
): Required<HubCheckBreakdownLabels> {
	const op = details?.op;
	const mode = details?.mode;
	const reason = details?.reason;
	const surface = details?.surface;
	return {
		op: op === "write" || op === "delete" || op === "move" ? op : "write",
		mode: mode === "advisory" || mode === "enforce" ? mode : "advisory",
		reason:
			reason === "OCCUPANCY_CONFLICT" || reason === "LEASE_REQUIRED"
				? reason
				: "NONE",
		surface:
			surface === "rest" || surface === "mcp" || surface === "service"
				? surface
				: "service",
	};
}

function normalizeStage(
	stage: HubHookLatencyStage,
): "hashMs" | "httpRttMs" | "clientTotalMs" {
	if (stage === "hash" || stage === "hashMs") return "hashMs";
	if (stage === "http_rtt" || stage === "httpRttMs") return "httpRttMs";
	return "clientTotalMs";
}

const HUB_HOOK_FAILURE_REASONS: ReadonlySet<string> = new Set<
	HubHookFailureReason
>([
	"timeout",
	"network",
	"invalid_json",
	"invalid_response",
	"aborted",
	"parse_error",
	"http_4xx",
	"http_5xx",
	"http_other",
	"http_error",
	"unknown",
	"other",
]);

/**
 * Collapses arbitrary client-supplied hook failure reasons onto a bounded
 * allowlist so Prometheus label cardinality stays bounded. HTTP status codes
 * become status classes (`http_4xx`, `http_5xx`, `http_other`) and anything
 * unrecognized becomes `other`.
 */
export function normalizeHubHookFailureReason(
	rawReason: unknown,
): HubHookFailureReason {
	if (typeof rawReason !== "string") return "unknown";
	const trimmed = rawReason.trim();
	if (trimmed.length === 0) return "unknown";
	const normalized = trimmed.toLowerCase();
	const httpStatus = /^http_(\d{3})$/.exec(normalized);
	if (httpStatus) {
		const status = Number(httpStatus[1]);
		if (status >= 400 && status <= 499) return "http_4xx";
		if (status >= 500 && status <= 599) return "http_5xx";
		return "http_other";
	}
	if (HUB_HOOK_FAILURE_REASONS.has(normalized)) {
		return normalized as HubHookFailureReason;
	}
	return "other";
}

function escapePrometheusLabel(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/"/g, '\\"')
		.replace(/\n/g, "\\n");
}

function renderPrometheusLabels(
	labels: Record<string, string | number> | undefined,
): string {
	if (!labels) return "";
	const entries = Object.entries(labels);
	if (entries.length === 0) return "";
	return `{${entries
		.map(
			([key, value]) =>
				`${key}="${escapePrometheusLabel(String(value))}"`,
		)
		.join(",")}}`;
}

function pushHistogram(
	lines: string[],
	name: string,
	help: string,
	histogram: MutableHistogram,
	labels: Record<string, string | number> = {},
	includeHeader = true,
): void {
	if (includeHeader) {
		lines.push(`# HELP ${name} ${help}`);
		lines.push(`# TYPE ${name} histogram`);
	}
	for (const bound of DURATION_BUCKETS) {
		lines.push(
			`${name}_bucket${renderPrometheusLabels({ ...labels, le: String(bound) })} ${histogram.buckets.get(bound) ?? 0}`,
		);
	}
	lines.push(
		`${name}_bucket${renderPrometheusLabels({ ...labels, le: "+Inf" })} ${histogram.count}`,
	);
	lines.push(
		`${name}_sum${renderPrometheusLabels(labels)} ${histogram.sum}`,
	);
	lines.push(
		`${name}_count${renderPrometheusLabels(labels)} ${histogram.count}`,
	);
}

export function classifyHttpSurface(pathname: string): HttpSurfaceKind {
	if (pathname === "/health" || pathname === "/api/health") return "health";
	if (pathname === "/metrics") return "metrics";
	if (
		pathname === "/studio" ||
		pathname === "/studio/user" ||
		pathname === "/studio/dev" ||
		pathname === "/studio/author" ||
		pathname === "/studio.css" ||
		pathname === "/studio.js" ||
		pathname.startsWith("/studio/hub") ||
		pathname === "/studio/author.css" ||
		pathname === "/studio/author.js" ||
		pathname === "/"
	)
		return "studio";
	if (pathname === "/mcp" || /^\/sub\/[^/]+\/mcp\/?$/.test(pathname))
		return "mcp";
	if (pathname === "/graphql") return "graphql";
	if (pathname.startsWith("/api/")) return "rest";
	return "other";
}

/**
 * Maps any request pathname onto a bounded route template so route labels
 * never carry raw dynamic identifiers or attacker-controlled paths. Known
 * endpoints keep exact templates, static studio assets collapse to
 * `/studio/asset`, and everything else becomes `/other`. The function is
 * idempotent over its own output.
 */
export function normalizeHttpRouteTemplate(pathname: string): string {
	if (typeof pathname !== "string") return "/other";
	const raw = pathname.trim();
	if (raw.length === 0 || raw.includes("\0")) return "/other";
	const path = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
	if (path.length === 0) return "/other";
	if (STATIC_STUDIO_ASSET_ROUTES.has(path)) return "/studio/asset";
	if (EXACT_HTTP_ROUTE_TEMPLATES.has(path)) return path;
	if (/^\/api\/hub\/spaces\/[^/]+$/.test(path)) {
		return "/api/hub/spaces/:space";
	}
	if (/^\/api\/workspace\/[^/]+$/.test(path)) {
		return "/api/workspace/:action";
	}
	if (/^\/api\/concurrency\/[^/]+$/.test(path)) {
		return "/api/concurrency/:action";
	}
	if (/^\/api\/nodes\/[^/]+$/.test(path)) return "/api/nodes/:id";
	if (/^\/api\/tables\/[^/]+$/.test(path)) return "/api/tables/:id";
	if (/^\/api\/attributes\/tables\/[^/]+$/.test(path)) {
		return "/api/attributes/tables/:tableId";
	}
	if (/^\/api\/relations\/[^/]+$/.test(path)) {
		return "/api/relations/:id";
	}
	if (/^\/sub\/[^/]+\/mcp$/.test(path)) return "/sub/:tableId/mcp";
	return "/other";
}

/**
 * Zero-dependency Prometheus + JSON observability registry portable across Node, Web, and Workers.
 */
export class MetricsRegistry {
	private readonly startedAtMs = Date.now();
	private httpRequestsTotal = 0;
	private httpErrorsTotal = 0;
	private httpMutationsTotal = 0;
	private readonly httpBySurface = new Map<string, number>();
	private readonly httpByStatus = new Map<string, number>();
	private readonly httpRouteDuration = new Map<string, MutableHistogram>();
	private readonly authDecisions = new Map<string, number>();
	private durationCount = 0;
	private durationSum = 0;
	private readonly durationBuckets = new Map<number, number>(
		DURATION_BUCKETS.map((le) => [le, 0]),
	);
	private readonly hubCheckDecisions: Record<HubCheckDecision, number> = {
		allow: 0,
		warn: 0,
		deny: 0,
	};
	private readonly hubCheckBreakdowns = new Map<
		string,
		HubCheckBreakdownEntry
	>();
	private readonly hubHookLatency = createHistogram();
	private readonly hubHookStageLatencies: Record<
		"hashMs" | "httpRttMs" | "clientTotalMs",
		MutableHistogram
	> = {
		hashMs: createHistogram(),
		httpRttMs: createHistogram(),
		clientTotalMs: createHistogram(),
	};
	private readonly hubHookFailures = new Map<string, number>();
	private hubUntrackedTotal = 0;
	private readonly hubScanDurationMs = createHistogram();
	private readonly hubScanPathsTotal = new Map<string, number>([
		["file", 0],
		["dir", 0],
		["skipped", 0],
	]);
	private readonly hubWatchReconcileDurationMs = {
		incremental: createHistogram(),
		full: createHistogram(),
	};
	private hubWatchPendingPaths = 0;
	private readonly hubWatchSkippedTotal = new Map<string, number>([
		["ignored", 0],
		["symlink", 0],
		["error", 0],
	]);
	private readonly hubAnchorReconcileTotal = new Map<string, number>([
		["kept", 0],
		["renamed", 0],
		["missing", 0],
	]);
	private readonly hubMcpToolCallsTotal = new Map<string, number>();
	private readonly hubMcpToolDurationMs = new Map<string, MutableHistogram>();
	private sseActiveClients = 0;
	private readonly sseDroppedClientsTotal = new Map<string, number>([
		["slow_consumer", 0],
		["abort", 0],
	]);
	private readonly sseEventsSentTotal = new Map<string, number>();
	private performanceMonitor: PerformanceMonitor | null = null;
	private slowThresholdMs: number | undefined;
	private slowOperationsTotal = 0;
	private readonly slowOperationRecent: SlowOperationEntry[] = [];
	private lastSqliteWalCheckpointDurationMs: number | undefined;

	recordHttpRequest(telemetry: HttpMetricTelemetry): void {
		this.httpRequestsTotal += 1;
		if (telemetry.status >= 400) {
			this.httpErrorsTotal += 1;
		}
		if (telemetry.isMutation) {
			this.httpMutationsTotal += 1;
		}

		const surfaceKey = `${telemetry.surface}:${telemetry.method.toUpperCase()}`;
		this.httpBySurface.set(
			surfaceKey,
			(this.httpBySurface.get(surfaceKey) ?? 0) + 1,
		);

		const statusKey = String(telemetry.status);
		this.httpByStatus.set(
			statusKey,
			(this.httpByStatus.get(statusKey) ?? 0) + 1,
		);

		const ms = Math.max(0, telemetry.durationMs);
		this.durationCount += 1;
		this.durationSum += ms;
		for (const bound of DURATION_BUCKETS) {
			if (ms <= bound) {
				this.durationBuckets.set(
					bound,
					(this.durationBuckets.get(bound) ?? 0) + 1,
				);
			}
		}

		const route = normalizeHttpRouteTemplate(telemetry.route ?? "/other");
		let routeHistogram = this.httpRouteDuration.get(route);
		if (!routeHistogram) {
			routeHistogram = createHistogram();
			this.httpRouteDuration.set(route, routeHistogram);
		}
		observeHistogram(routeHistogram, ms);
	}

	recordAuthDecision(outcome: "allowed" | "denied", code?: string): void {
		const key =
			outcome === "allowed" ? "allowed:ok" : `denied:${code ?? "unknown"}`;
		this.authDecisions.set(key, (this.authDecisions.get(key) ?? 0) + 1);
	}

	recordHubCheckDecision(
		decision: HubCheckDecision,
		details?: HubCheckBreakdownLabels,
	): void {
		if (decision !== "allow" && decision !== "warn" && decision !== "deny") {
			return;
		}
		this.hubCheckDecisions[decision] += 1;
		const labels = normalizeHubCheckLabels(details);
		const key = [
			decision,
			labels.op,
			labels.mode,
			labels.reason,
			labels.surface,
		].join("\u0000");
		const existing = this.hubCheckBreakdowns.get(key);
		if (existing) {
			existing.count += 1;
		} else {
			this.hubCheckBreakdowns.set(key, {
				decision,
				...labels,
				count: 1,
			});
		}
	}

	recordHubHookLatency(ms: number): void {
		observeHistogram(this.hubHookLatency, ms);
	}

	recordHubHookStageLatency(
		stage: HubHookLatencyStage,
		ms: number,
	): void {
		const normalized = normalizeStage(stage);
		observeHistogram(this.hubHookStageLatencies[normalized], ms);
	}

	recordHubHookSplitLatency(split: HubHookLatencySplit): void {
		if (!split || typeof split !== "object") return;
		if (split.hashMs !== undefined) {
			this.recordHubHookStageLatency("hashMs", split.hashMs);
		}
		if (split.httpRttMs !== undefined) {
			this.recordHubHookStageLatency("httpRttMs", split.httpRttMs);
		}
		if (split.clientTotalMs !== undefined) {
			this.recordHubHookStageLatency("clientTotalMs", split.clientTotalMs);
		}
	}

	recordHubHookFailure(
		mode: string | { mode?: string; reason?: string },
		reason = "unknown",
	): void {
		const rawMode =
			typeof mode === "string" ? mode : (mode?.mode ?? "fail_open");
		const rawReason =
			typeof mode === "string" ? reason : (mode?.reason ?? reason);
		const normalizedMode: HubHookFailureMode =
			rawMode === "fail_closed" || rawMode === "closed"
				? "fail_closed"
				: "fail_open";
		const normalizedReason = normalizeHubHookFailureReason(rawReason);
		const key = `${normalizedMode}:${normalizedReason}`;
		this.hubHookFailures.set(key, (this.hubHookFailures.get(key) ?? 0) + 1);
	}

	recordHubUntracked(): void {
		this.hubUntrackedTotal += 1;
	}

	recordHubScan(event: HubScanMetricsInput): void {
		if (!event || typeof event !== "object") return;
		this.recordHubScanDuration(event.durationMs);
		this.recordHubScanPaths("file", event.files);
		this.recordHubScanPaths("dir", event.dirs);
		this.recordHubScanPaths("skipped", event.skipped);
	}

	recordHubScanDuration(ms: number): void {
		observeHistogram(this.hubScanDurationMs, ms);
	}

	recordHubScanPaths(kind: HubScanPathKind | string, count = 1): void {
		if (!Number.isFinite(count) || count <= 0) return;
		this.hubScanPathsTotal.set(
			kind,
			(this.hubScanPathsTotal.get(kind) ?? 0) + count,
		);
	}

	recordHubWatchReconcile(
		modeOrEvent:
			| HubWatchReconcileMode
			| { mode: HubWatchReconcileMode; durationMs: number },
		durationMs?: number,
	): void {
		const mode =
			typeof modeOrEvent === "string" ? modeOrEvent : modeOrEvent.mode;
		const ms =
			typeof modeOrEvent === "string" ? durationMs : modeOrEvent.durationMs;
		if (ms === undefined) return;
		if (mode === "incremental") {
			observeHistogram(this.hubWatchReconcileDurationMs.incremental, ms);
		} else if (mode === "full") {
			observeHistogram(this.hubWatchReconcileDurationMs.full, ms);
		}
	}

	recordHubWatchPendingPaths(count: number): void {
		if (!Number.isFinite(count)) return;
		this.hubWatchPendingPaths = Math.max(0, count);
	}

	recordHubWatchSkipped(
		reason: HubWatchSkippedReason | string,
		count = 1,
	): void {
		if (!Number.isFinite(count) || count <= 0) return;
		this.hubWatchSkippedTotal.set(
			reason,
			(this.hubWatchSkippedTotal.get(reason) ?? 0) + count,
		);
	}

	recordHubAnchorReconcile(
		stats:
			| {
					kept?: number;
					renamed?: number;
					missing?: number;
			  }
			| "kept"
			| "renamed"
			| "missing",
	): void {
		if (typeof stats === "string") {
			if (stats === "kept" || stats === "renamed" || stats === "missing") {
				this.hubAnchorReconcileTotal.set(
					stats,
					(this.hubAnchorReconcileTotal.get(stats) ?? 0) + 1,
				);
			}
			return;
		}
		if (!stats || typeof stats !== "object") return;
		for (const outcome of ["kept", "renamed", "missing"] as const) {
			const value = stats[outcome];
			if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
				continue;
			}
			this.hubAnchorReconcileTotal.set(
				outcome,
				(this.hubAnchorReconcileTotal.get(outcome) ?? 0) + value,
			);
		}
	}

	recordHubMcpToolCall(tool: string, outcome: "ok" | "error" | string): void {
		const normalizedTool =
			typeof tool === "string" && tool.trim().length > 0
				? tool.trim()
				: "unknown";
		const normalizedOutcome = outcome === "ok" ? "ok" : "error";
		const key = `${normalizedTool}:${normalizedOutcome}`;
		this.hubMcpToolCallsTotal.set(
			key,
			(this.hubMcpToolCallsTotal.get(key) ?? 0) + 1,
		);
	}

	recordHubMcpToolDuration(tool: string, ms: number): void {
		if (!Number.isFinite(ms) || ms < 0) return;
		const normalizedTool =
			typeof tool === "string" && tool.trim().length > 0
				? tool.trim()
				: "unknown";
		let histogram = this.hubMcpToolDurationMs.get(normalizedTool);
		if (!histogram) {
			histogram = createHistogram();
			this.hubMcpToolDurationMs.set(normalizedTool, histogram);
		}
		observeHistogram(histogram, ms);
	}

	recordHubMcpToolInvocation(
		tool: string,
		outcome: "ok" | "error" | string,
		durationMs: number,
	): void {
		const normalizedTool =
			typeof tool === "string" && tool.trim().length > 0
				? tool.trim()
				: "unknown";
		this.recordHubMcpToolCall(tool, outcome);
		this.recordHubMcpToolDuration(tool, durationMs);
		if (this.performanceMonitor) {
			this.recordOperationTiming(
				`mcp.tool.${normalizedTool}`,
				durationMs,
				outcome === "ok",
				{ tool: normalizedTool, outcome },
			);
		}
	}

	recordSseClientConnected(): void {
		this.sseActiveClients += 1;
	}

	recordSseClientDisconnected(): void {
		this.sseActiveClients = Math.max(0, this.sseActiveClients - 1);
	}

	recordSseDroppedClient(reason: SseDropReason | string): void {
		const normalizedReason = reason === "slow_consumer" ? "slow_consumer" : "abort";
		this.sseDroppedClientsTotal.set(
			normalizedReason,
			(this.sseDroppedClientsTotal.get(normalizedReason) ?? 0) + 1,
		);
	}

	recordSseEventSent(type: string): void {
		const normalizedType =
			typeof type === "string" && type.length > 0 ? type : "unknown";
		this.sseEventsSentTotal.set(
			normalizedType,
			(this.sseEventsSentTotal.get(normalizedType) ?? 0) + 1,
		);
	}

	/**
	 * Opt-in adapter attaching a bounded in-memory `PerformanceMonitor` for
	 * detailed operation timings and slow-operation capture. Passing `null`
	 * detaches the monitor and clears captured slow-operation state so the
	 * registry returns to its low-overhead aggregate-only mode.
	 */
	attachPerformanceMonitor(
		monitor: PerformanceMonitor | null,
		options?: { slowThresholdMs?: number },
	): void {
		this.slowOperationsTotal = 0;
		this.slowOperationRecent.length = 0;
		if (!monitor) {
			this.performanceMonitor = null;
			this.slowThresholdMs = undefined;
			return;
		}
		const optionThreshold = options?.slowThresholdMs;
		const monitorThreshold = monitor.getConfig().slowThresholdMs;
		const threshold =
			typeof optionThreshold === "number" &&
			Number.isFinite(optionThreshold) &&
			optionThreshold >= 0
				? optionThreshold
				: Number.isFinite(monitorThreshold) && monitorThreshold >= 0
					? monitorThreshold
					: 1000;
		if (
			typeof optionThreshold === "number" &&
			Number.isFinite(optionThreshold) &&
			optionThreshold >= 0 &&
			monitorThreshold !== optionThreshold
		) {
			monitor.updateConfig({ slowThresholdMs: optionThreshold });
		} else if (
			!Number.isFinite(monitorThreshold) ||
			monitorThreshold < 0
		) {
			monitor.updateConfig({ slowThresholdMs: threshold });
		}
		this.performanceMonitor = monitor;
		this.slowThresholdMs = threshold;
	}

	/**
	 * Records one operation timing in the attached `PerformanceMonitor` and
	 * counts/captures it as slow when it exceeds the configured threshold.
	 * No work is done while no monitor is attached.
	 */
	recordOperationTiming(
		operation: string,
		durationMs: number,
		success = true,
		metadata?: Record<string, unknown>,
	): void {
		const monitor = this.performanceMonitor;
		const threshold = this.slowThresholdMs;
		if (!monitor || threshold === undefined) return;
		if (!Number.isFinite(durationMs) || durationMs < 0) return;
		const normalizedOperation =
			typeof operation === "string" && operation.trim().length > 0
				? operation.trim().slice(0, 120)
				: "unknown";
		const metric = monitor.record(normalizedOperation, durationMs, {
			success,
			metadata,
		});
		if (durationMs <= threshold) return;
		this.slowOperationsTotal += 1;
		this.slowOperationRecent.push({
			operation: normalizedOperation,
			durationMs,
			success,
			endedAt: metric.endedAt,
		});
		while (this.slowOperationRecent.length > SLOW_OPERATION_RECENT_LIMIT) {
			this.slowOperationRecent.shift();
		}
	}

	/** Snapshot of captured slow operations, or `null` while detached. */
	getSlowOperationSnapshot(): SlowOperationsSnapshot | null {
		if (!this.performanceMonitor || this.slowThresholdMs === undefined) {
			return null;
		}
		return {
			totalCount: this.slowOperationsTotal,
			slowThresholdMs: this.slowThresholdMs,
			recent: this.slowOperationRecent.map((entry) => ({ ...entry })),
		};
	}

	/**
	 * Records the most recent SQLite WAL checkpoint duration for gauge
	 * exposition. This never triggers a checkpoint during metric scrapes.
	 */
	recordSqliteWalCheckpoint(durationMs: number): void {
		if (!Number.isFinite(durationMs)) return;
		this.lastSqliteWalCheckpointDurationMs = Math.max(0, durationMs);
	}

	toJsonSnapshot(extraGauges?: MetricsExtraGauges): MetricsJsonSnapshot {
		const buckets: Record<string, number> = {};
		for (const bound of DURATION_BUCKETS) {
			buckets[String(bound)] = this.durationBuckets.get(bound) ?? 0;
		}
		buckets["+Inf"] = this.durationCount;

		const checkBreakdowns = [...this.hubCheckBreakdowns.values()]
			.map((entry) => ({ ...entry }))
			.sort(
				(left, right) =>
					left.decision.localeCompare(right.decision) ||
					left.op.localeCompare(right.op) ||
					left.mode.localeCompare(right.mode) ||
					left.reason.localeCompare(right.reason) ||
					left.surface.localeCompare(right.surface),
			);

		const mcpToolDurationMs: Record<string, HubDurationHistogram> = {};
		for (const [tool, histogram] of this.hubMcpToolDurationMs) {
			mcpToolDurationMs[tool] = histogramToJson(histogram);
		}

		const httpRouteDurationMs: Record<string, HubDurationHistogram> = {};
		for (const route of [...this.httpRouteDuration.keys()].sort()) {
			const histogram = this.httpRouteDuration.get(route);
			if (histogram) {
				httpRouteDurationMs[route] = histogramToJson(histogram);
			}
		}

		const runtime: RuntimeMetricsSnapshot = {};
		if (extraGauges?.processResidentMemoryBytes !== undefined) {
			runtime.processResidentMemoryBytes =
				extraGauges.processResidentMemoryBytes;
		}
		if (extraGauges?.eventLoopLagMs !== undefined) {
			runtime.eventLoopLagMs = extraGauges.eventLoopLagMs;
		}
		if (extraGauges?.sqliteWalSizeBytes !== undefined) {
			runtime.sqliteWalSizeBytes = extraGauges.sqliteWalSizeBytes;
		}
		const sqliteWalCheckpointDurationMs =
			extraGauges?.sqliteWalCheckpointDurationMs ??
			this.lastSqliteWalCheckpointDurationMs;
		if (sqliteWalCheckpointDurationMs !== undefined) {
			runtime.sqliteWalCheckpointDurationMs =
				sqliteWalCheckpointDurationMs;
		}
		const slowOperations = this.getSlowOperationSnapshot();

		return {
			uptimeSeconds: Math.floor((Date.now() - this.startedAtMs) / 1000),
			httpRequestsTotal: this.httpRequestsTotal,
			httpErrorsTotal: this.httpErrorsTotal,
			httpMutationsTotal: this.httpMutationsTotal,
			httpBySurface: Object.fromEntries(this.httpBySurface.entries()),
			httpByStatus: Object.fromEntries(this.httpByStatus.entries()),
			authDecisions: Object.fromEntries(this.authDecisions.entries()),
			httpRouteDurationMs,
			durationMs: {
				count: this.durationCount,
				sum: this.durationSum,
				buckets,
			},
			hub: {
				checkDecisions: { ...this.hubCheckDecisions },
				hookLatencyMs: histogramToJson(this.hubHookLatency),
				untrackedTotal: this.hubUntrackedTotal,
				checkBreakdowns,
				hookSplitLatencyMs: {
					hashMs: histogramToJson(this.hubHookStageLatencies.hashMs),
					httpRttMs: histogramToJson(this.hubHookStageLatencies.httpRttMs),
					clientTotalMs: histogramToJson(
						this.hubHookStageLatencies.clientTotalMs,
					),
				},
				hookFailures: Object.fromEntries(this.hubHookFailures.entries()),
				scanDurationMs: histogramToJson(this.hubScanDurationMs),
				scanPathsTotal: Object.fromEntries(
					this.hubScanPathsTotal.entries(),
				),
				watchReconcileDurationMs: {
					incremental: histogramToJson(
						this.hubWatchReconcileDurationMs.incremental,
					),
					full: histogramToJson(this.hubWatchReconcileDurationMs.full),
				},
				watchPendingPaths: this.hubWatchPendingPaths,
				watchSkippedTotal: Object.fromEntries(
					this.hubWatchSkippedTotal.entries(),
				),
				anchorReconcileTotal: Object.fromEntries(
					this.hubAnchorReconcileTotal.entries(),
				),
				mcpToolCallsTotal: Object.fromEntries(
					this.hubMcpToolCallsTotal.entries(),
				),
				mcpToolDurationMs,
				...(extraGauges?.hubActiveSpaces !== undefined
					? { activeSpaces: extraGauges.hubActiveSpaces }
					: {}),
				...(extraGauges?.hubActiveClaims !== undefined
					? { activeClaims: extraGauges.hubActiveClaims }
					: {}),
				...(extraGauges?.hubActivePlans !== undefined
					? { activePlans: extraGauges.hubActivePlans }
					: {}),
				...(extraGauges?.hubActiveLocks !== undefined
					? { activeLocks: extraGauges.hubActiveLocks }
					: {}),
				...(extraGauges?.hubWatchedSpaces !== undefined
					? { watchedSpaces: extraGauges.hubWatchedSpaces }
					: {}),
				...(extraGauges?.hubOsWatchers !== undefined
					? { osWatchers: extraGauges.hubOsWatchers }
					: {}),
				...(extraGauges?.hubReusedWatchers !== undefined
					? { reusedWatchers: extraGauges.hubReusedWatchers }
					: {}),
				...(extraGauges?.hubPendingUntrackedTimers !== undefined
					? {
							pendingUntrackedTimers:
								extraGauges.hubPendingUntrackedTimers,
						}
					: {}),
			},
			sse: {
				activeClients: this.sseActiveClients,
				droppedClientsTotal: Object.fromEntries(
					this.sseDroppedClientsTotal.entries(),
				),
				eventsSentTotal: Object.fromEntries(
					this.sseEventsSentTotal.entries(),
				),
			},
			activeTokens: extraGauges?.activeTokens,
			...(slowOperations ? { slowOperations } : {}),
			...(Object.keys(runtime).length > 0 ? { runtime } : {}),
		};
	}

	renderPrometheus(extraGauges?: MetricsExtraGauges): string {
		const snap = this.toJsonSnapshot(extraGauges);
		const lines: string[] = [
			"# HELP bun_graph_db_uptime_seconds Process uptime in seconds",
			"# TYPE bun_graph_db_uptime_seconds gauge",
			`bun_graph_db_uptime_seconds ${snap.uptimeSeconds}`,
			"# HELP bun_graph_db_http_requests_total Total HTTP requests handled",
			"# TYPE bun_graph_db_http_requests_total counter",
			`bun_graph_db_http_requests_total ${snap.httpRequestsTotal}`,
			"# HELP bun_graph_db_http_errors_total Total HTTP requests returning status >= 400",
			"# TYPE bun_graph_db_http_errors_total counter",
			`bun_graph_db_http_errors_total ${snap.httpErrorsTotal}`,
			"# HELP bun_graph_db_http_mutations_total Total REST mutation requests processed",
			"# TYPE bun_graph_db_http_mutations_total counter",
			`bun_graph_db_http_mutations_total ${snap.httpMutationsTotal}`,
		];

		if (Object.keys(snap.httpBySurface).length > 0) {
			lines.push(
				"# HELP bun_graph_db_http_surface_requests_total HTTP requests partitioned by surface and method",
				"# TYPE bun_graph_db_http_surface_requests_total counter",
			);
			for (const [key, count] of Object.entries(snap.httpBySurface)) {
				const [surface, method] = key.split(":");
				lines.push(
					`bun_graph_db_http_surface_requests_total{surface="${surface}",method="${method}"} ${count}`,
				);
			}
		}

		if (Object.keys(snap.authDecisions).length > 0) {
			lines.push(
				"# HELP bun_graph_db_auth_decisions_total Access control decisions partitioned by outcome and code",
				"# TYPE bun_graph_db_auth_decisions_total counter",
			);
			for (const [key, count] of Object.entries(snap.authDecisions)) {
				const [outcome, code] = key.split(":");
				lines.push(
					`bun_graph_db_auth_decisions_total{outcome="${outcome}",code="${code}"} ${count}`,
				);
			}
		}

		lines.push(
			"# HELP bun_graph_db_http_request_duration_ms HTTP request duration histogram in milliseconds",
			"# TYPE bun_graph_db_http_request_duration_ms histogram",
		);
		for (const bound of DURATION_BUCKETS) {
			lines.push(
				`bun_graph_db_http_request_duration_ms_bucket{le="${bound}"} ${snap.durationMs.buckets[String(bound)] ?? 0}`,
			);
		}
		lines.push(
			`bun_graph_db_http_request_duration_ms_bucket{le="+Inf"} ${snap.durationMs.count}`,
		);
		lines.push(
			`bun_graph_db_http_request_duration_ms_sum ${snap.durationMs.sum}`,
		);
		lines.push(
			`bun_graph_db_http_request_duration_ms_count ${snap.durationMs.count}`,
		);

		if (Object.keys(snap.httpByStatus).length > 0) {
			lines.push(
				"# HELP bun_graph_db_http_responses_total HTTP responses partitioned by status code",
				"# TYPE bun_graph_db_http_responses_total counter",
			);
			const statusEntries = Object.entries(snap.httpByStatus).sort(
				([leftStatus, leftCount], [rightStatus, rightCount]) => {
					const leftNumber = Number(leftStatus);
					const rightNumber = Number(rightStatus);
					if (
						Number.isFinite(leftNumber) &&
						Number.isFinite(rightNumber) &&
						leftNumber !== rightNumber
					) {
						return leftNumber - rightNumber;
					}
					return (
						leftStatus.localeCompare(rightStatus) ||
						leftCount - rightCount
					);
				},
			);
			for (const [status, count] of statusEntries) {
				lines.push(
					`bun_graph_db_http_responses_total${renderPrometheusLabels({ status })} ${count}`,
				);
			}
		}

		const routeEntries = Object.entries(snap.httpRouteDurationMs);
		for (const [routeIndex, [route, histogram]] of routeEntries.entries()) {
			pushHistogram(
				lines,
				"bun_graph_db_http_route_duration_ms",
				"HTTP response duration histogram in milliseconds partitioned by bounded route template",
				{
					count: histogram.count,
					sum: histogram.sum,
					buckets: new Map(
						DURATION_BUCKETS.map((bound) => [
							bound,
							histogram.buckets[String(bound)] ?? 0,
						]),
					),
				},
				{ route },
				routeIndex === 0,
			);
		}

		lines.push(
			"# HELP bun_graph_db_slow_operations_total Total slow operations captured by the attached PerformanceMonitor",
			"# TYPE bun_graph_db_slow_operations_total counter",
			`bun_graph_db_slow_operations_total ${snap.slowOperations?.totalCount ?? 0}`,
		);

		if (snap.activeTokens !== undefined) {
			lines.push(
				"# HELP bun_graph_db_active_access_tokens Number of registered AccessControl tokens",
				"# TYPE bun_graph_db_active_access_tokens gauge",
				`bun_graph_db_active_access_tokens ${snap.activeTokens}`,
			);
		}

		lines.push(
			"# HELP bun_graph_db_hub_check_decisions_total Hub check decisions partitioned by decision",
			"# TYPE bun_graph_db_hub_check_decisions_total counter",
		);
		for (const decision of ["allow", "warn", "deny"] as const) {
			lines.push(
				`bun_graph_db_hub_check_decisions_total{decision="${decision}"} ${snap.hub.checkDecisions[decision]}`,
			);
		}

		if (snap.hub.checkBreakdowns.length > 0) {
			lines.push(
				"# HELP bun_graph_db_hub_check_breakdown_total Hub check decisions partitioned by decision, op, mode, reason, and surface",
				"# TYPE bun_graph_db_hub_check_breakdown_total counter",
			);
			for (const entry of snap.hub.checkBreakdowns) {
				lines.push(
					`bun_graph_db_hub_check_breakdown_total${renderPrometheusLabels({
						decision: entry.decision,
						op: entry.op,
						mode: entry.mode,
						reason: entry.reason,
						surface: entry.surface,
					})} ${entry.count}`,
				);
			}
		}

		if (snap.hub.hookLatencyMs.count > 0) {
			lines.push(
				"# HELP bun_graph_db_hub_hook_latency_ms Hub hook latency histogram in milliseconds",
				"# TYPE bun_graph_db_hub_hook_latency_ms histogram",
			);
			for (const bound of DURATION_BUCKETS) {
				lines.push(
					`bun_graph_db_hub_hook_latency_ms_bucket{le="${bound}"} ${snap.hub.hookLatencyMs.buckets[String(bound)] ?? 0}`,
				);
			}
			lines.push(
				`bun_graph_db_hub_hook_latency_ms_bucket{le="+Inf"} ${snap.hub.hookLatencyMs.count}`,
			);
			lines.push(
				`bun_graph_db_hub_hook_latency_ms_sum ${snap.hub.hookLatencyMs.sum}`,
			);
			lines.push(
				`bun_graph_db_hub_hook_latency_ms_count ${snap.hub.hookLatencyMs.count}`,
			);
		}

		const hookStages = [
			["hash", snap.hub.hookSplitLatencyMs.hashMs],
			["http_rtt", snap.hub.hookSplitLatencyMs.httpRttMs],
			["client_total", snap.hub.hookSplitLatencyMs.clientTotalMs],
		] as const;
		for (const [stageIndex, stage] of hookStages.entries()) {
			pushHistogram(
				lines,
				"bun_graph_db_hub_hook_stage_latency_ms",
				"Hub hook latency histogram split by stage in milliseconds",
				{
					count: stage[1].count,
					sum: stage[1].sum,
					buckets: new Map(
						DURATION_BUCKETS.map((bound) => [
							bound,
							stage[1].buckets[String(bound)] ?? 0,
						]),
					),
				},
				{ stage: stage[0] },
				stageIndex === 0,
			);
		}

		if (Object.keys(snap.hub.hookFailures).length > 0) {
			lines.push(
				"# HELP bun_graph_db_hub_hook_failures_total Hub hook failures partitioned by fail mode and reason",
				"# TYPE bun_graph_db_hub_hook_failures_total counter",
			);
			for (const [key, count] of Object.entries(snap.hub.hookFailures)) {
				const separator = key.indexOf(":");
				const mode = separator < 0 ? key : key.slice(0, separator);
				const reason = separator < 0 ? "unknown" : key.slice(separator + 1);
				lines.push(
					`bun_graph_db_hub_hook_failures_total${renderPrometheusLabels({
						mode,
						reason,
					})} ${count}`,
				);
			}
		}

		lines.push(
			"# HELP bun_graph_db_hub_untracked_total Mirror changes without a matching write report",
			"# TYPE bun_graph_db_hub_untracked_total counter",
			`bun_graph_db_hub_untracked_total ${snap.hub.untrackedTotal}`,
		);

		pushHistogram(
			lines,
			"bun_graph_db_hub_scan_duration_ms",
			"Hub mirror initial scan duration histogram in milliseconds",
			{
				count: snap.hub.scanDurationMs.count,
				sum: snap.hub.scanDurationMs.sum,
				buckets: new Map(
					DURATION_BUCKETS.map((bound) => [
						bound,
						snap.hub.scanDurationMs.buckets[String(bound)] ?? 0,
					]),
				),
			},
		);

		lines.push(
			"# HELP bun_graph_db_hub_scan_paths_total Hub mirror scanned paths partitioned by kind",
			"# TYPE bun_graph_db_hub_scan_paths_total counter",
		);
		for (const kind of ["file", "dir", "skipped"] as const) {
			lines.push(
				`bun_graph_db_hub_scan_paths_total{kind="${kind}"} ${snap.hub.scanPathsTotal[kind] ?? 0}`,
			);
		}

		for (const [modeIndex, mode] of (
			["incremental", "full"] as const
		).entries()) {
			const histogram = snap.hub.watchReconcileDurationMs[mode];
			pushHistogram(
				lines,
				"bun_graph_db_hub_watch_reconcile_duration_ms",
				"Hub mirror watcher reconcile duration histogram in milliseconds",
				{
					count: histogram.count,
					sum: histogram.sum,
					buckets: new Map(
						DURATION_BUCKETS.map((bound) => [
							bound,
							histogram.buckets[String(bound)] ?? 0,
						]),
					),
				},
				{ mode },
				modeIndex === 0,
			);
		}

		lines.push(
			"# HELP bun_graph_db_hub_watch_pending_paths Pending filesystem paths awaiting watcher reconcile",
			"# TYPE bun_graph_db_hub_watch_pending_paths gauge",
			`bun_graph_db_hub_watch_pending_paths ${snap.hub.watchPendingPaths}`,
		);

		lines.push(
			"# HELP bun_graph_db_hub_watch_skipped_total Paths skipped by the hub watcher partitioned by reason",
			"# TYPE bun_graph_db_hub_watch_skipped_total counter",
		);
		for (const reason of ["ignored", "symlink", "error"] as const) {
			lines.push(
				`bun_graph_db_hub_watch_skipped_total{reason="${reason}"} ${snap.hub.watchSkippedTotal[reason] ?? 0}`,
			);
		}

		lines.push(
			"# HELP bun_graph_db_hub_anchor_reconcile_total Anchor reconcile outcomes partitioned by outcome",
			"# TYPE bun_graph_db_hub_anchor_reconcile_total counter",
		);
		for (const outcome of ["kept", "renamed", "missing"] as const) {
			lines.push(
				`bun_graph_db_hub_anchor_reconcile_total{outcome="${outcome}"} ${snap.hub.anchorReconcileTotal[outcome] ?? 0}`,
			);
		}

		if (Object.keys(snap.hub.mcpToolCallsTotal).length > 0) {
			lines.push(
				"# HELP bun_graph_db_hub_mcp_tool_calls_total Hub MCP tool invocations partitioned by tool and outcome",
				"# TYPE bun_graph_db_hub_mcp_tool_calls_total counter",
			);
			for (const [key, count] of Object.entries(
				snap.hub.mcpToolCallsTotal,
			)) {
				const separator = key.lastIndexOf(":");
				const tool =
					separator < 0 ? key : key.slice(0, separator);
				const outcome =
					separator < 0 ? "error" : key.slice(separator + 1);
				lines.push(
					`bun_graph_db_hub_mcp_tool_calls_total${renderPrometheusLabels({
						tool,
						outcome,
					})} ${count}`,
				);
			}
		}

		for (const [toolIndex, [tool, histogram]] of Object.entries(
			snap.hub.mcpToolDurationMs,
		).entries()) {
			pushHistogram(
				lines,
				"bun_graph_db_hub_mcp_tool_duration_ms",
				"Hub MCP tool invocation duration histogram in milliseconds",
				{
					count: histogram.count,
					sum: histogram.sum,
					buckets: new Map(
						DURATION_BUCKETS.map((bound) => [
							bound,
							histogram.buckets[String(bound)] ?? 0,
						]),
					),
				},
				{ tool },
				toolIndex === 0,
			);
		}

		lines.push(
			"# HELP bun_graph_db_sse_active_clients Active SSE event stream clients",
			"# TYPE bun_graph_db_sse_active_clients gauge",
			`bun_graph_db_sse_active_clients ${snap.sse.activeClients}`,
			"# HELP bun_graph_db_sse_dropped_clients_total SSE clients dropped partitioned by reason",
			"# TYPE bun_graph_db_sse_dropped_clients_total counter",
		);
		for (const reason of ["slow_consumer", "abort"] as const) {
			lines.push(
				`bun_graph_db_sse_dropped_clients_total{reason="${reason}"} ${snap.sse.droppedClientsTotal[reason] ?? 0}`,
			);
		}
		if (Object.keys(snap.sse.eventsSentTotal).length > 0) {
			lines.push(
				"# HELP bun_graph_db_sse_events_sent_total SSE events sent partitioned by type",
				"# TYPE bun_graph_db_sse_events_sent_total counter",
			);
			for (const [type, count] of Object.entries(snap.sse.eventsSentTotal)) {
				lines.push(
					`bun_graph_db_sse_events_sent_total{type="${escapePrometheusLabel(type)}"} ${count}`,
				);
			}
		}

		const hubGauges: Array<[string, number | undefined]> = [
			["bun_graph_db_hub_active_spaces", snap.hub.activeSpaces],
			["bun_graph_db_hub_active_claims", snap.hub.activeClaims],
			["bun_graph_db_hub_active_plans", snap.hub.activePlans],
			["bun_graph_db_hub_active_locks", snap.hub.activeLocks],
			["bun_graph_db_hub_watched_spaces", snap.hub.watchedSpaces],
			["bun_graph_db_hub_os_watchers", snap.hub.osWatchers],
			["bun_graph_db_hub_reused_watchers", snap.hub.reusedWatchers],
		];
		for (const [name, value] of hubGauges) {
			if (value === undefined) continue;
			lines.push(
				`# HELP ${name} Live hub ${name.replace("bun_graph_db_hub_", "").replace(/_/g, " ")} gauge`,
				`# TYPE ${name} gauge`,
				`${name} ${value}`,
			);
		}

		if (snap.hub.pendingUntrackedTimers !== undefined) {
			lines.push(
				"# HELP bun_graph_db_hub_pending_untracked_timers Pending untracked-change timers tracked by WriteReportService",
				"# TYPE bun_graph_db_hub_pending_untracked_timers gauge",
				`bun_graph_db_hub_pending_untracked_timers ${snap.hub.pendingUntrackedTimers}`,
			);
		}

		const runtimeGauges: Array<[string, string, number | undefined]> = [
			[
				"bun_graph_db_process_resident_memory_bytes",
				"Process resident set size in bytes",
				snap.runtime?.processResidentMemoryBytes,
			],
			[
				"bun_graph_db_nodejs_eventloop_lag_ms",
				"Node.js event loop delay histogram mean in milliseconds",
				snap.runtime?.eventLoopLagMs,
			],
			[
				"bun_graph_db_sqlite_wal_size_bytes",
				"SQLite WAL file size in bytes",
				snap.runtime?.sqliteWalSizeBytes,
			],
			[
				"bun_graph_db_sqlite_wal_checkpoint_duration_ms",
				"Last observed SQLite WAL checkpoint duration in milliseconds",
				snap.runtime?.sqliteWalCheckpointDurationMs,
			],
		];
		for (const [name, help, value] of runtimeGauges) {
			if (value === undefined) continue;
			lines.push(
				`# HELP ${name} ${help}`,
				`# TYPE ${name} gauge`,
				`${name} ${value}`,
			);
		}

		return `${lines.join("\n")}\n`;
	}
}
