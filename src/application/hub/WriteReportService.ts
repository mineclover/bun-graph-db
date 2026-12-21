/**
 * Portable write-report and untracked-change correlation for the agent hub
 * (M3). It records hook/hub writes into the path index, publishes `write`
 * events with their source, and turns unmatched filesystem mirror writes into
 * `untracked` events after a configurable grace window. No Node built-ins are
 * used so embedded and worker bundles can carry this module.
 */

import {
	SILENT_WORKSPACE_EVENTS,
	type WorkspaceEventSink,
	type WorkspaceUntrackedEvent,
	type WorkspaceUntrackedHolder,
	type WorkspaceWriteEvent,
} from "@/application/services/WorkspaceEvents.js";
import {
	HubValidationError,
	isAbsolutePathString,
	normalizeRelativePath,
	PathOutsideSpaceError,
} from "./PathNormalization.js";
import {
	type HubSpaceRecord,
	type PathIndexService,
	SpaceNotFoundError,
} from "./PathIndexService.js";
import type { PathOccupancyService } from "./PathOccupancyService.js";

export type HubWriteReportSource = "hook" | "hub";

export const DEFAULT_UNTRACKED_DELAY_MS = 5_000;
export const DEFAULT_MAX_RECENT_REPORTS = 10_000;

export interface HubHookLatencySplit {
	hashMs?: number;
	httpRttMs?: number;
	clientTotalMs?: number;
}

export interface WriteReportMetricsSink {
	onUntracked?: () => void;
	onHookLatency?: (ms: number) => void;
	onHookSplitLatency?: (split: HubHookLatencySplit) => void;
	/** Structural aliases so a MetricsRegistry can be passed directly. */
	recordHubUntracked?: () => void;
	recordHubHookLatency?: (ms: number) => void;
	recordHubHookSplitLatency?: (split: HubHookLatencySplit) => void;
}

export interface WriteReportServiceOptions {
	/** Grace window before an unmatched watcher write becomes `untracked`. */
	untrackedDelayMs?: number;
	/** Upper bound on distinct remembered report paths. */
	maxRecentReports?: number;
	/** Optional observability callbacks. */
	metrics?: WriteReportMetricsSink;
	/** Shorthand for `metrics.onUntracked`. */
	onUntracked?: () => void;
	/** Event sink used when the third constructor argument is options. */
	events?: WorkspaceEventSink;
}

export interface HubWriteReportInput {
	space?: HubSpaceRecord | string;
	absPath?: string;
	path?: string;
	agentId: string;
	contentHash?: string;
	source?: HubWriteReportSource;
	hookLatencyMs?: number;
	hashMs?: number;
	httpRttMs?: number;
	clientTotalMs?: number;
	nowIso?: string;
}

export interface HubWriteReportResult {
	space: HubSpaceRecord;
	path: string;
	nodeId: string;
	agentId: string;
	source: HubWriteReportSource;
	contentHash: string;
	lastWriteAt: string;
}

interface RecentWriteReport {
	contentHash: string;
	recordedAtMs: number;
}

interface PendingUntracked {
	timer: ReturnType<typeof setTimeout>;
	space: HubSpaceRecord;
	relPath: string;
}

function timerKey(tableId: string, relPath: string): string {
	return `${tableId}\0${relPath}`;
}

function requireNonEmptyString(value: unknown, field: string): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new HubValidationError(`${field} must be a non-empty string`);
	}
	return value.trim();
}

function resolveNow(nowIso?: string): { nowIso: string } {
	if (nowIso === undefined) {
		return { nowIso: new Date().toISOString() };
	}
	if (typeof nowIso !== "string") {
		throw new HubValidationError("nowIso must be a timestamp string");
	}
	const nowMs = Date.parse(nowIso);
	if (Number.isNaN(nowMs)) {
		throw new HubValidationError(`Invalid nowIso timestamp: ${nowIso}`);
	}
	return { nowIso: new Date(nowMs).toISOString() };
}

function isEventSink(
	value: WorkspaceEventSink | WriteReportServiceOptions | undefined,
): value is WorkspaceEventSink {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as WorkspaceEventSink).publish === "function" &&
		typeof (value as WorkspaceEventSink).atomically === "function"
	);
}

export class WriteReportService {
	private readonly pathIndex: PathIndexService;
	private readonly occupancy: PathOccupancyService;
	private readonly events: WorkspaceEventSink;
	private readonly untrackedDelayMs: number;
	private readonly maxRecentReports: number;
	private readonly onUntrackedCallback: (() => void) | undefined;
	private metricsSink: WriteReportMetricsSink | undefined;
	private readonly pendingTimers = new Map<string, PendingUntracked>();
	private readonly recentReports = new Map<string, RecentWriteReport[]>();
	private lastRecentSweepMs = Number.NEGATIVE_INFINITY;
	private closed = false;

	constructor(
		pathIndex: PathIndexService,
		occupancy: PathOccupancyService,
		eventsOrOptions?: WorkspaceEventSink | WriteReportServiceOptions,
		maybeOptions?: WriteReportServiceOptions,
	) {
		this.pathIndex = pathIndex;
		this.occupancy = occupancy;
		const options: WriteReportServiceOptions = isEventSink(eventsOrOptions)
			? (maybeOptions ?? {})
			: (eventsOrOptions ?? {});
		this.events = isEventSink(eventsOrOptions)
			? eventsOrOptions
			: (options.events ??
				(typeof occupancy.getEventSink === "function"
					? occupancy.getEventSink()
					: SILENT_WORKSPACE_EVENTS));
		const delay = options.untrackedDelayMs ?? DEFAULT_UNTRACKED_DELAY_MS;
		if (
			typeof delay !== "number" ||
			!Number.isFinite(delay) ||
			delay < 0
		) {
			throw new RangeError(
				"untrackedDelayMs must be a non-negative finite number",
			);
		}
		this.untrackedDelayMs = delay;
		const maxRecentReports =
			options.maxRecentReports ?? DEFAULT_MAX_RECENT_REPORTS;
		if (
			typeof maxRecentReports !== "number" ||
			!Number.isSafeInteger(maxRecentReports) ||
			maxRecentReports <= 0
		) {
			throw new RangeError(
				"maxRecentReports must be a positive safe integer",
			);
		}
		this.maxRecentReports = maxRecentReports;
		this.onUntrackedCallback = options.onUntracked;
		this.metricsSink = options.metrics;
	}

	/** Installs or replaces the metrics sink (for example after standalone wiring). */
	setMetrics(metrics: WriteReportMetricsSink | undefined): void {
		this.metricsSink = metrics;
	}

	/** Whether a hook-latency sink is installed (prevents route double-counting). */
	hasHookTelemetry(): boolean {
		return (
			typeof this.metricsSink?.onHookLatency === "function" ||
			typeof this.metricsSink?.recordHubHookLatency === "function"
		);
	}

	/** Whether a split hook-latency sink is installed. */
	hasHookSplitTelemetry(): boolean {
		return (
			typeof this.metricsSink?.onHookSplitLatency === "function" ||
			typeof this.metricsSink?.recordHubHookSplitLatency === "function"
		);
	}

	/** Number of pending unmatched watcher writes awaiting untracked timeout. */
	getPendingUntrackedCount(): number {
		return this.pendingTimers.size;
	}

	private resolveSpace(space: HubSpaceRecord | string): HubSpaceRecord {
		if (typeof space === "string") {
			const key = space.trim();
			if (key.length === 0) {
				throw new HubValidationError("space must be a non-empty string");
			}
			return this.pathIndex.requireSpace(key);
		}
		if (
			typeof space === "object" &&
			space !== null &&
			typeof space.tableId === "string" &&
			typeof space.identifier === "string"
		) {
			return this.pathIndex.requireSpace(space.tableId);
		}
		throw new HubValidationError("space must be a space key or record");
	}

	private resolveWriteTarget(
		input: HubWriteReportInput,
	): { space: HubSpaceRecord; relPath: string } {
		let space: HubSpaceRecord | null =
			input.space !== undefined ? this.resolveSpace(input.space) : null;
		let relPath: string;
		if (input.absPath !== undefined) {
			if (typeof input.absPath !== "string") {
				throw new HubValidationError("absPath must be a string");
			}
			if (input.absPath.includes("\0")) {
				throw new HubValidationError("absPath must not contain null bytes");
			}
			if (!isAbsolutePathString(input.absPath)) {
				throw new HubValidationError("absPath must be an absolute path");
			}
			if (!space) {
				space = this.pathIndex.resolveSpaceForPath(input.absPath);
				if (!space) throw new SpaceNotFoundError(input.absPath);
			}
			const relative = this.pathIndex.resolveRelativePath(space, input.absPath);
			if (relative === null) {
				throw new PathOutsideSpaceError(
					`Path '${input.absPath}' is outside space root '${space.rootPath}'`,
				);
			}
			relPath = normalizeRelativePath(relative);
		} else if (input.path !== undefined) {
			if (!space) {
				throw new HubValidationError("space is required when path is provided");
			}
			relPath = normalizeRelativePath(input.path);
		} else {
			throw new HubValidationError("absPath or path is required");
		}
		if (!space) {
			throw new HubValidationError("space is required");
		}
		return { space, relPath };
	}

	private pruneRecentReports(key: string, nowMs: number): RecentWriteReport[] {
		const entries = this.recentReports.get(key);
		if (!entries) return [];
		const fresh = entries.filter(
			(entry) => nowMs - entry.recordedAtMs <= this.untrackedDelayMs,
		);
		if (fresh.length === 0) {
			this.recentReports.delete(key);
		} else if (fresh.length !== entries.length) {
			this.recentReports.set(key, fresh);
		}
		return fresh;
	}

	private recordRecentReport(
		tableId: string,
		relPath: string,
		contentHash: string,
	): void {
		if (this.closed) return;
		const key = timerKey(tableId, relPath);
		const nowMs = Date.now();
		if (nowMs - this.lastRecentSweepMs > this.untrackedDelayMs) {
			this.sweepExpiredRecentReports(nowMs);
		}
		const entries = this.pruneRecentReports(key, nowMs);
		entries.push({ contentHash, recordedAtMs: nowMs });
		this.recentReports.set(key, entries);
		this.enforceRecentReportLimit();
	}

	private sweepExpiredRecentReports(nowMs: number): void {
		for (const key of [...this.recentReports.keys()]) {
			this.pruneRecentReports(key, nowMs);
		}
		this.lastRecentSweepMs = nowMs;
	}

	private enforceRecentReportLimit(): void {
		while (this.recentReports.size > this.maxRecentReports) {
			const oldest = this.recentReports.keys().next().value;
			if (oldest === undefined) return;
			this.recentReports.delete(oldest);
		}
	}

	private consumeMatchingReport(
		tableId: string,
		relPath: string,
		watcherHash: string,
		nowMs: number,
	): boolean {
		const key = timerKey(tableId, relPath);
		const entries = this.pruneRecentReports(key, nowMs);
		const index = entries.findIndex((entry) => {
			if (entry.contentHash.length === 0 || watcherHash.length === 0) {
				return true;
			}
			return entry.contentHash === watcherHash;
		});
		if (index < 0) return false;
		entries.splice(index, 1);
		if (entries.length === 0) this.recentReports.delete(key);
		else this.recentReports.set(key, entries);
		return true;
	}

	private cancelPending(tableId: string, relPath: string): void {
		const key = timerKey(tableId, relPath);
		const pending = this.pendingTimers.get(key);
		if (!pending) return;
		clearTimeout(pending.timer);
		this.pendingTimers.delete(key);
	}

	private notifyUntracked(): void {
		this.onUntrackedCallback?.();
		this.metricsSink?.onUntracked?.();
		this.metricsSink?.recordHubUntracked?.();
	}

	reportWrite(input: HubWriteReportInput): HubWriteReportResult {
		const agentId = requireNonEmptyString(input.agentId, "agentId");
		if (input.contentHash !== undefined && typeof input.contentHash !== "string") {
			throw new HubValidationError("contentHash must be a string");
		}
		const source = input.source ?? "hook";
		if (source !== "hook" && source !== "hub") {
			throw new HubValidationError("source must be one of: hook, hub");
		}
		const hookLatencyMs = input.hookLatencyMs;
		if (
			hookLatencyMs !== undefined &&
			(typeof hookLatencyMs !== "number" ||
				!Number.isFinite(hookLatencyMs) ||
				hookLatencyMs < 0)
		) {
			throw new HubValidationError(
				"hookLatencyMs must be a non-negative finite number",
			);
		}
		const split: HubHookLatencySplit = {};
		for (const field of ["hashMs", "httpRttMs", "clientTotalMs"] as const) {
			const value = input[field];
			if (value === undefined) continue;
			if (
				typeof value !== "number" ||
				!Number.isFinite(value) ||
				value < 0
			) {
				throw new HubValidationError(
					`${field} must be a non-negative finite number`,
				);
			}
			split[field] = value;
		}
		const { nowIso } = resolveNow(input.nowIso);
		const { space, relPath } = this.resolveWriteTarget(input);

		const change = {
			op: "modified" as const,
			path: relPath,
			kind: "file" as const,
			...(input.contentHash !== undefined
				? { contentHash: input.contentHash }
				: {}),
			lastWriter: agentId,
			lastWriteAt: nowIso,
		};
		this.pathIndex.applyMirrorChanges(space.tableId, [change], {
			emitEvents: false,
		});
		const node = this.pathIndex.getNodeByPath(space.tableId, relPath);
		const nodeId = node?.id ?? "";
		const contentHash = input.contentHash ?? node?.contentHash ?? "";

		this.cancelPending(space.tableId, relPath);
		this.recordRecentReport(space.tableId, relPath, input.contentHash ?? "");

		const event: WorkspaceWriteEvent = {
			type: "write",
			tableId: space.tableId,
			tableIdentifier: space.identifier,
			nodeId,
			actorId: agentId,
			properties: ["*"],
			outcome: "ok",
			mode: null,
			holders: [],
			source,
			path: relPath,
		};
		this.events.publish(event);
		this.occupancy.reconcileReportedWriteAnchors?.(space, relPath, { nowIso });

		const effectiveHookLatencyMs = hookLatencyMs ?? split.clientTotalMs;
		if (effectiveHookLatencyMs !== undefined) {
			this.metricsSink?.onHookLatency?.(effectiveHookLatencyMs);
			this.metricsSink?.recordHubHookLatency?.(effectiveHookLatencyMs);
		}
		if (
			split.hashMs !== undefined ||
			split.httpRttMs !== undefined ||
			split.clientTotalMs !== undefined
		) {
			this.metricsSink?.onHookSplitLatency?.(split);
			this.metricsSink?.recordHubHookSplitLatency?.(split);
		}

		return {
			space,
			path: relPath,
			nodeId,
			agentId,
			source,
			contentHash,
			lastWriteAt: nowIso,
		};
	}

	onWatcherWrite(
		space: HubSpaceRecord,
		rawRelPath: string,
		rawContentHash: string,
	): boolean {
		if (this.closed) return false;
		let relPath: string;
		try {
			relPath = normalizeRelativePath(rawRelPath);
		} catch {
			return false;
		}
		const contentHash =
			typeof rawContentHash === "string" ? rawContentHash : "";
		const nowMs = Date.now();
		if (
			this.consumeMatchingReport(
				space.tableId,
				relPath,
				contentHash,
				nowMs,
			)
		) {
			return true;
		}
		const key = timerKey(space.tableId, relPath);
		const existing = this.pendingTimers.get(key);
		if (existing) {
			clearTimeout(existing.timer);
			this.pendingTimers.delete(key);
		}
		const timer = setTimeout(() => {
			this.handleUntrackedTimer(key);
		}, this.untrackedDelayMs);
		this.pendingTimers.set(key, { timer, space, relPath });
		return false;
	}

	private handleUntrackedTimer(key: string): void {
		const pending = this.pendingTimers.get(key);
		if (!pending) return;
		this.pendingTimers.delete(key);
		if (this.closed) return;
		const { space, relPath } = pending;
		if (
			this.consumeMatchingReport(space.tableId, relPath, "", Date.now())
		) {
			return;
		}
		const holders: WorkspaceUntrackedHolder[] = [];
		try {
			const result = this.occupancy.check({
				space,
				path: relPath,
				agentId: "__watcher_untracked__",
				op: "write",
				recordTelemetry: false,
			});
			const seen = new Set<string>();
			for (const violation of result.report.violations) {
				const holderKey = `${violation.kind}\0${violation.holderId}\0${violation.holderClaimId ?? ""}\0${violation.holderPlanId ?? ""}`;
				if (seen.has(holderKey)) continue;
				seen.add(holderKey);
				holders.push({
					holderId: violation.holderId,
					kind: violation.kind,
					claimId: violation.holderClaimId,
					planId: violation.holderPlanId,
				});
			}
		} catch {
			return;
		}
		const event: WorkspaceUntrackedEvent = {
			type: "untracked",
			tableId: space.tableId,
			tableIdentifier: space.identifier,
			path: relPath,
			holders,
		};
		this.events.publish(event);
		this.notifyUntracked();
	}

	/** Permanently closes the service and clears pending timers. Idempotent. */
	close(): void {
		if (this.closed) return;
		this.closed = true;
		this.clearPendingTimers();
	}

	/**
	 * Clears pending untracked timers and recent report correlation without
	 * permanently closing the service, so a shared instance stays usable after
	 * a mirror stops or restarts.
	 */
	clearPendingTimers(): void {
		for (const pending of this.pendingTimers.values()) {
			clearTimeout(pending.timer);
		}
		this.pendingTimers.clear();
		this.recentReports.clear();
		this.lastRecentSweepMs = Number.NEGATIVE_INFINITY;
	}

	dispose(): void {
		this.close();
	}
}
