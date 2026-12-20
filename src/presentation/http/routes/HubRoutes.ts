/**
 * Portable HTTP routes for the agent hub (`/api/hub/*`, M1 + M2):
 * space registration/listing, tree queries, SSE event stream, and path
 * occupancy (plan/claim/heartbeat/complete/abort/check/context). Filesystem
 * scanning/watching is injected through {@link HubMirrorPort}.
 */

import {
	HubValidationError,
	isAbsolutePathString,
	normalizeRelativePath,
	PathOutsideSpaceError,
} from "@/application/hub/PathNormalization.js";
import {
	type ExtractedAnchor,
	normalizeAnchorName,
} from "@/application/hub/AnchorExtractor.js";
import {
	type HubSpaceRecord,
	PathNotFoundError,
	SpaceAlreadyExistsError,
	SpaceNotFoundError,
	type PathIndexService,
	type RegisterHubSpaceInput,
	type RegisterAndScanSpaceResult,
	type UpdateHubSpaceSettingsInput,
} from "@/application/hub/PathIndexService.js";
import {
	type HubCheckDecision,
	type HubCheckInput,
	type PathOccupancyService,
	PathClaimConflictError,
} from "@/application/hub/PathOccupancyService.js";
import type {
	HubWriteReportSource,
	WriteReportService,
} from "@/application/hub/WriteReportService.js";
import {
	WorkspaceClaimConflictError,
	WorkspaceClaimNotFoundError,
	WorkspaceClaimNotOwnedError,
} from "@/application/services/AgentWorkspaceCrdtService.js";
import {
	RowLockConflictError,
	RowLockNotOwnedError,
} from "@/application/services/RowConcurrencyService.js";
import type { WorkspaceEventBus } from "@/application/services/WorkspaceEvents.js";
import { streamWorkspaceEvents } from "@/presentation/http/routes/WorkspaceEventStream.js";

export interface ResolvedHubSpacePath {
	space: HubSpaceRecord;
	path: string;
}

export interface HubMirrorPort {
	registerAndScanSpace(
		input: RegisterHubSpaceInput,
	): RegisterAndScanSpaceResult | Promise<RegisterAndScanSpaceResult>;
	resolveValidatedTreePath(
		spaceKeyOrSpace: string | HubSpaceRecord,
		rawPath: string,
	): string | Promise<string>;
	resolveSpaceForValidatedPath?(
		absPath: string,
	): ResolvedHubSpacePath | null | Promise<ResolvedHubSpacePath | null>;
	extractAnchors?(
		space: HubSpaceRecord | string,
		path: string,
	): ExtractedAnchor[] | Promise<ExtractedAnchor[]>;
}

export interface HubRouteDependencies {
	pathIndex: PathIndexService;
	mirror: HubMirrorPort;
	events: WorkspaceEventBus;
	occupancy?: PathOccupancyService;
	writeReports?: WriteReportService;
	metrics?: HubRouteMetrics;
}

export interface HubRouteMetrics {
	recordHubCheckDecision(decision: HubCheckDecision): void;
	recordHubHookLatency(ms: number): void;
}

function jsonResponse(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		},
	});
}

function validationError(message: string): Response {
	return jsonResponse(
		{ success: false, error: message, code: "VALIDATION_ERROR" },
		400,
	);
}

function methodNotAllowed(): Response {
	return jsonResponse({ success: false, error: "Method not allowed" }, 405);
}

function errorResponse(error: unknown): Response {
	if (error instanceof PathOutsideSpaceError) {
		return jsonResponse(
			{ success: false, error: error.message, code: error.code },
			400,
		);
	}
	if (error instanceof HubValidationError) {
		return jsonResponse(
			{ success: false, error: error.message, code: error.code },
			400,
		);
	}
	if (error instanceof SpaceNotFoundError) {
		return jsonResponse(
			{ success: false, error: error.message, code: error.code },
			404,
		);
	}
	if (error instanceof PathNotFoundError) {
		return jsonResponse(
			{ success: false, error: error.message, code: error.code },
			404,
		);
	}
	if (error instanceof SpaceAlreadyExistsError) {
		return jsonResponse(
			{ success: false, error: error.message, code: error.code },
			409,
		);
	}
	if (error instanceof PathClaimConflictError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				conflicts: error.conflicts,
				details: { conflicts: error.conflicts },
			},
			409,
		);
	}
	if (error instanceof WorkspaceClaimConflictError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: {
					nodeId: error.nodeId,
					holderClaimId: error.holderClaimId,
					holderAgentId: error.holderAgentId,
					holderPlanId: error.holderPlanId,
					overlappingProperties: error.overlappingProperties,
					holderNotice: error.holderNotice,
					expiresAt: error.expiresAt,
				},
			},
			409,
		);
	}
	if (error instanceof WorkspaceClaimNotOwnedError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: { claimId: error.claimId, agentId: error.agentId },
			},
			409,
		);
	}
	if (error instanceof WorkspaceClaimNotFoundError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: { claimId: error.claimId },
			},
			404,
		);
	}
	if (error instanceof RowLockConflictError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: {
					nodeId: error.nodeId,
					holderOwnerId: error.holderOwnerId,
					expiresAt: error.expiresAt,
				},
			},
			409,
		);
	}
	if (error instanceof RowLockNotOwnedError) {
		return jsonResponse(
			{
				success: false,
				error: error.message,
				code: error.code,
				details: { nodeId: error.nodeId, ownerId: error.ownerId },
			},
			409,
		);
	}
	if (error instanceof RangeError) {
		return validationError(error.message);
	}
	return jsonResponse(
		{
			success: false,
			error: error instanceof Error ? error.message : String(error),
			code: "INTERNAL_ERROR",
		},
		500,
	);
}

async function parseJsonObject(
	request: Request,
): Promise<Record<string, unknown> | null> {
	try {
		const raw = (await request.json()) as unknown;
		if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
			return raw as Record<string, unknown>;
		}
		return null;
	} catch {
		return null;
	}
}

function readOptionalDepth(url: URL): number | undefined {
	const raw = url.searchParams.get("depth");
	if (raw === null || raw.trim() === "") return undefined;
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) {
		throw new HubValidationError("depth must be a non-negative integer");
	}
	const parsed = Number(trimmed);
	if (!Number.isSafeInteger(parsed)) {
		throw new HubValidationError("depth must be a non-negative integer");
	}
	return parsed;
}

function readOptionalHandoffLimit(url: URL): number | undefined {
	const raw = url.searchParams.get("handoffLimit");
	if (raw === null || raw.trim() === "") return undefined;
	const trimmed = raw.trim();
	if (!/^\d+$/.test(trimmed)) {
		throw new HubValidationError(
			"handoffLimit must be a non-negative integer",
		);
	}
	const parsed = Number(trimmed);
	if (!Number.isSafeInteger(parsed)) {
		throw new HubValidationError(
			"handoffLimit must be a non-negative integer",
		);
	}
	return parsed;
}

function optionalNowIso(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function parseHubHookLatency(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new HubValidationError(
			`${field} must be a non-negative finite number`,
		);
	}
	return value;
}

export async function handleHubRoute(
	request: Request,
	url: URL,
	deps: HubRouteDependencies,
): Promise<Response | null>;
export async function handleHubRoute(
	request: Request,
	url: URL,
	pathIndex: PathIndexService,
	mirror: HubMirrorPort,
	events?: WorkspaceEventBus,
): Promise<Response | null>;
export async function handleHubRoute(
	request: Request,
	url: URL,
	pathIndexOrDeps: PathIndexService | HubRouteDependencies,
	maybeMirror?: HubMirrorPort,
	maybeEvents?: WorkspaceEventBus,
): Promise<Response | null> {
	const { pathname } = url;
	const isHubSpaces = pathname === "/api/hub/spaces";
	const isHubBoard = pathname === "/api/hub/board";
	const isHubTree = pathname === "/api/hub/tree";
	const isHubEvents = pathname === "/api/hub/events";
	const isHubPlan = pathname === "/api/hub/plan";
	const isHubClaim = pathname === "/api/hub/claim";
	const isHubHeartbeat = pathname === "/api/hub/heartbeat";
	const isHubComplete = pathname === "/api/hub/complete";
	const isHubAbort = pathname === "/api/hub/abort";
	const isHubCheck = pathname === "/api/hub/check";
	const isHubContext = pathname === "/api/hub/context";
	const isHubReportWrite = pathname === "/api/hub/report-write";
	const isHubAnchors = pathname === "/api/hub/anchors";
	const spaceSettingsMatch = /^\/api\/hub\/spaces\/([^/]+)$/.exec(pathname);
	const isHubSpaceSettings = spaceSettingsMatch !== null;
	const isM2Route =
		isHubPlan ||
		isHubClaim ||
		isHubHeartbeat ||
		isHubComplete ||
		isHubAbort ||
		isHubCheck ||
		isHubContext ||
		isHubReportWrite;
	if (
		!isHubSpaces &&
		!isHubBoard &&
		!isHubTree &&
		!isHubEvents &&
		!isHubAnchors &&
		!isHubSpaceSettings &&
		!isM2Route
	) {
		return null;
	}

	let pathIndex: PathIndexService;
	let mirror: HubMirrorPort;
	let events: WorkspaceEventBus;
	let occupancy: PathOccupancyService | undefined;
	let writeReports: WriteReportService | undefined;
	let metrics: HubRouteMetrics | undefined;
	if (
		typeof pathIndexOrDeps === "object" &&
		pathIndexOrDeps !== null &&
		"pathIndex" in pathIndexOrDeps &&
		"mirror" in pathIndexOrDeps
	) {
		pathIndex = pathIndexOrDeps.pathIndex;
		mirror = pathIndexOrDeps.mirror;
		events = pathIndexOrDeps.events;
		occupancy = pathIndexOrDeps.occupancy;
		writeReports = pathIndexOrDeps.writeReports;
		metrics = pathIndexOrDeps.metrics;
	} else {
		pathIndex = pathIndexOrDeps as PathIndexService;
		if (!maybeMirror) throw new Error("Hub route requires a mirror port");
		mirror = maybeMirror;
		if (!maybeEvents) throw new Error("Hub route requires an event bus");
		events = maybeEvents;
	}
	const method = request.method.toUpperCase();

	try {
		pathIndex.ensureSchema();

		if (isHubSpaces) {
			if (method === "GET") {
				return jsonResponse({ success: true, data: pathIndex.listSpaces() });
			}
			if (method === "POST") {
				const body = await parseJsonObject(request);
				if (!body) {
					return validationError("Request body must be a valid JSON object.");
				}
				const input: RegisterHubSpaceInput = {
					identifier: body.identifier as string,
					rootPath: body.rootPath as string,
				};
				if (body.mode !== undefined) {
					input.mode = body.mode as RegisterHubSpaceInput["mode"];
				}
				if (body.ignoreGlobs !== undefined) {
					input.ignoreGlobs = body.ignoreGlobs as readonly string[];
				}
				if (body.requireLease !== undefined) {
					input.requireLease = body.requireLease as boolean;
				}
				if (typeof body.autoWatch === "boolean") {
					input.autoWatch = body.autoWatch;
				}
				const data = await mirror.registerAndScanSpace(input);
				return jsonResponse({ success: true, data }, 201);
			}
			return methodNotAllowed();
		}

		if (isHubSpaceSettings && spaceSettingsMatch) {
			if (method !== "PATCH") return methodNotAllowed();
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be a valid JSON object.");
			}
			const rawSpaceKey = spaceSettingsMatch[1] ?? "";
			let spaceKey = rawSpaceKey;
			try {
				spaceKey = decodeURIComponent(rawSpaceKey);
			} catch {
				spaceKey = rawSpaceKey;
			}
			const settings: UpdateHubSpaceSettingsInput = {};
			if (body.mode !== undefined) {
				settings.mode =
					body.mode as UpdateHubSpaceSettingsInput["mode"];
			}
			if (body.requireLease !== undefined) {
				settings.requireLease = body.requireLease as boolean;
			}
			if (body.ignoreGlobs !== undefined) {
				settings.ignoreGlobs = body.ignoreGlobs as readonly string[];
			}
			const data = pathIndex.updateSpaceSettings(spaceKey, settings);
			return jsonResponse({ success: true, data });
		}

		if (isHubAnchors) {
			if (method !== "GET") return methodNotAllowed();
			const spaceKey = url.searchParams.get("space")?.trim() ?? "";
			if (spaceKey.length === 0) {
				throw new HubValidationError("space query parameter is required");
			}
			const space = pathIndex.requireSpace(spaceKey);
			const rawPath = url.searchParams.get("path") ?? "";
			await mirror.resolveValidatedTreePath(space, rawPath);
			const path = normalizeRelativePath(rawPath);
			if (!mirror.extractAnchors) {
				return jsonResponse(
					{
						success: false,
						error: "Anchor extraction is not configured",
						code: "NOT_IMPLEMENTED",
					},
					501,
				);
			}
			const anchors = await mirror.extractAnchors(space, path);
			return jsonResponse({
				success: true,
				data: { space, path, anchors },
			});
		}

		if (isHubBoard) {
			if (method !== "GET") {
				return methodNotAllowed();
			}
			const spaceKey = url.searchParams.get("space")?.trim() ?? "";
			if (spaceKey.length === 0) {
				throw new HubValidationError("space query parameter is required");
			}
			// Read before the snapshot queries; they run synchronously, so no
			// event slips between this cursor and the data it covers.
			const eventCursor = events.lastEventId();
			const space = pathIndex.requireSpace(spaceKey);
			const serverTime = new Date().toISOString();
			const nodes = pathIndex.listIndexedPaths(space.tableId);
			const context = occupancy
				? occupancy.context({
						space,
						path: "",
						handoffLimit: 0,
						nowIso: serverTime,
					})
				: null;
			return jsonResponse({
				success: true,
				data: {
					space,
					serverTime,
					eventCursor,
					nodes,
					claims: context?.activeClaims ?? [],
					plans: context?.plannedIntents ?? [],
					locks: context?.activeLocks ?? [],
				},
			});
		}

		if (isHubTree) {
			if (method !== "GET") {
				return methodNotAllowed();
			}
			const spaceKey = url.searchParams.get("space")?.trim() ?? "";
			if (spaceKey.length === 0) {
				throw new HubValidationError("space query parameter is required");
			}
			const space = pathIndex.requireSpace(spaceKey);
			const rawPath = url.searchParams.get("path") ?? "";
			await mirror.resolveValidatedTreePath(space, rawPath);
			const path = normalizeRelativePath(rawPath);
			const depth = readOptionalDepth(url);
			const data = pathIndex.listTree({
				space,
				path,
				...(depth !== undefined ? { depth } : {}),
			});
			return jsonResponse({ success: true, data });
		}

		if (isHubEvents) {
			if (method !== "GET") {
				return methodNotAllowed();
			}
			const spaceKey = url.searchParams.get("space")?.trim() ?? "";
			if (spaceKey.length > 0) {
				const space = pathIndex.requireSpace(spaceKey);
				return streamWorkspaceEvents(request, events, [
					space.tableId,
					space.identifier,
				]);
			}
			return streamWorkspaceEvents(request, events, null);
		}

		if (isHubReportWrite) {
			if (method !== "POST") return methodNotAllowed();
			if (!writeReports) {
				return jsonResponse(
					{
						success: false,
						error: "Write report service is not configured",
						code: "NOT_IMPLEMENTED",
					},
					501,
				);
			}
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be a valid JSON object.");
			}
			const rawSpace = body.space;
			if (rawSpace !== undefined && typeof rawSpace !== "string") {
				throw new HubValidationError("space must be a string");
			}
			const rawAbsPath = body.absPath;
			if (rawAbsPath !== undefined && typeof rawAbsPath !== "string") {
				throw new HubValidationError("absPath must be a string");
			}
			const rawPath = body.path;
			if (rawPath !== undefined && typeof rawPath !== "string") {
				throw new HubValidationError("path must be a string");
			}
			if (
				body.contentHash !== undefined &&
				typeof body.contentHash !== "string"
			) {
				throw new HubValidationError("contentHash must be a string");
			}
			const spaceKey =
				typeof rawSpace === "string" ? rawSpace.trim() : undefined;
			if (rawSpace !== undefined && !spaceKey) {
				throw new HubValidationError("space must be a non-empty string");
			}

			let hookLatencyMs: number | undefined;
			if (body.hookLatencyMs !== undefined) {
				hookLatencyMs = parseHubHookLatency(
					body.hookLatencyMs,
					"hookLatencyMs",
				);
			} else {
				const headerLatency = request.headers.get("X-Hub-Hook-Latency-Ms");
				if (headerLatency !== null && headerLatency.trim() !== "") {
					hookLatencyMs = parseHubHookLatency(
						Number(headerLatency),
						"X-Hub-Hook-Latency-Ms",
					);
				}
			}

			let resolvedSpace: HubSpaceRecord | undefined;
			let resolvedPath: string | undefined;
			let passAbsPath: string | undefined;
			if (typeof rawAbsPath === "string" && rawAbsPath.length > 0) {
				const absPath = rawAbsPath;
				if (spaceKey) {
					const space = pathIndex.requireSpace(spaceKey);
					resolvedSpace = space;
					if (isAbsolutePathString(absPath)) {
						const relative = pathIndex.resolveRelativePath(space, absPath);
						if (relative === null) {
							throw new PathOutsideSpaceError(
								`Path '${absPath}' is outside space root '${space.rootPath}'`,
							);
						}
						await mirror.resolveValidatedTreePath(space, relative);
						resolvedPath = normalizeRelativePath(relative);
					} else {
						await mirror.resolveValidatedTreePath(space, absPath);
						resolvedPath = normalizeRelativePath(absPath);
					}
				} else if (
					mirror.resolveSpaceForValidatedPath &&
					isAbsolutePathString(absPath)
				) {
					const validated = await mirror.resolveSpaceForValidatedPath(absPath);
					if (validated) {
						resolvedSpace = validated.space;
						resolvedPath = validated.path;
					} else {
						passAbsPath = absPath;
					}
				} else {
					passAbsPath = absPath;
				}
			} else if (typeof rawPath === "string" && rawPath.length > 0) {
				if (!spaceKey) {
					throw new HubValidationError(
						"space is required when path is provided",
					);
				}
				const space = pathIndex.requireSpace(spaceKey);
				await mirror.resolveValidatedTreePath(space, rawPath);
				resolvedSpace = space;
				resolvedPath = normalizeRelativePath(rawPath);
			} else if (typeof rawAbsPath === "string") {
				passAbsPath = rawAbsPath;
			}

			const data = writeReports.reportWrite({
				agentId: body.agentId as string,
				...(resolvedSpace ? { space: resolvedSpace } : {}),
				...(resolvedPath !== undefined ? { path: resolvedPath } : {}),
				...(passAbsPath !== undefined ? { absPath: passAbsPath } : {}),
				...(body.contentHash !== undefined
					? { contentHash: body.contentHash as string }
					: {}),
				...(body.source !== undefined
					? { source: body.source as HubWriteReportSource }
					: {}),
				...(hookLatencyMs !== undefined ? { hookLatencyMs } : {}),
				nowIso: optionalNowIso(body.nowIso),
			});
			if (hookLatencyMs !== undefined) {
				metrics?.recordHubHookLatency(hookLatencyMs);
			}
			return jsonResponse({ success: true, data });
		}

		if (!occupancy) {
			return jsonResponse(
				{
					success: false,
					error: "Path occupancy service is not configured",
					code: "NOT_IMPLEMENTED",
				},
				501,
			);
		}

		if (isHubPlan) {
			if (method !== "POST") return methodNotAllowed();
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be a valid JSON object.");
			}
			const data = occupancy.plan({
				space: body.space as string,
				paths: body.paths as string[],
				agentId: body.agentId as string,
				planId: body.planId as string | undefined,
				notice: body.notice as string | undefined,
				ttlMs: body.ttlMs as number | undefined,
				properties: body.properties as string[] | undefined,
				anchors: body.anchors as string[] | undefined,
				scope: body.scope as Parameters<PathOccupancyService["plan"]>[0]["scope"],
				nowIso: optionalNowIso(body.nowIso),
			});
			return jsonResponse({ success: true, data });
		}

		if (isHubClaim) {
			if (method !== "POST") return methodNotAllowed();
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be a valid JSON object.");
			}
			let anchorSnapshots = body.anchorSnapshots as
				| Record<string, string>
				| undefined;
			if (
				anchorSnapshots === undefined &&
				Array.isArray(body.anchors) &&
				mirror.extractAnchors &&
				typeof body.space === "string" &&
				body.space.trim().length > 0 &&
				Array.isArray(body.paths)
			) {
				try {
					const space = pathIndex.requireSpace(body.space.trim());
					const wanted = new Set(
						body.anchors
							.filter(
								(anchor): anchor is string =>
									typeof anchor === "string",
							)
							.map(normalizeAnchorName)
							.filter((anchor) => anchor.length > 0),
					);
					const captured: Record<string, string> = {};
					for (const rawPath of body.paths) {
						if (typeof rawPath !== "string") continue;
						let relPath: string;
						try {
							relPath = normalizeRelativePath(rawPath);
						} catch {
							continue;
						}
						const anchors = await mirror.extractAnchors(
							space,
							relPath,
						);
						for (const anchor of anchors) {
							if (
								wanted.size === 0 ||
								wanted.has(anchor.name)
							) {
								captured[anchor.name] = anchor.contentHash;
							}
						}
					}
					if (Object.keys(captured).length > 0) {
						anchorSnapshots = captured;
					}
				} catch {
					// Leave snapshots unset; claim validation still runs below.
				}
			}
			const data = occupancy.claim({
				space: body.space as string,
				paths: body.paths as string[],
                agentId: body.agentId as string,
				scope: body.scope as Parameters<PathOccupancyService["claim"]>[0]["scope"],
				properties: body.properties as string[] | undefined,
				anchors: body.anchors as string[] | undefined,
				anchorSnapshots,
				ttlMs: body.ttlMs as number | undefined,
				notice: body.notice as string | undefined,
				planId: body.planId as string | undefined,
				nowIso: optionalNowIso(body.nowIso),
			});
			return jsonResponse({ success: true, data });
		}

		if (isHubHeartbeat) {
			if (method !== "POST") return methodNotAllowed();
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be a valid JSON object.");
			}
			const data = occupancy.heartbeat({
				agentId: body.agentId as string,
				claimIds: body.claimIds as string[],
				ttlMs: body.ttlMs as number | undefined,
				nowIso: optionalNowIso(body.nowIso),
			});
			return jsonResponse({ success: true, data });
		}

		if (isHubComplete) {
			if (method !== "POST") return methodNotAllowed();
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be a valid JSON object.");
			}
			const data = occupancy.complete({
				agentId: body.agentId as string,
				claimIds: body.claimIds as string[],
				handoffSummary: body.handoffSummary as string,
				changedPaths: body.changedPaths as string[] | undefined,
				nowIso: optionalNowIso(body.nowIso),
			});
			return jsonResponse({ success: true, data });
		}

		if (isHubAbort) {
			if (method !== "POST") return methodNotAllowed();
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be a valid JSON object.");
			}
			const data = occupancy.abort({
				agentId: body.agentId as string,
				claimIds: body.claimIds as string[] | undefined,
				all: body.all as boolean | undefined,
				space: body.space as string | undefined,
				reason: body.reason as string | undefined,
				nowIso: optionalNowIso(body.nowIso),
			});
			return jsonResponse({ success: true, data });
		}

		if (isHubCheck) {
			if (method !== "POST") return methodNotAllowed();
			const body = await parseJsonObject(request);
			if (!body) {
				return validationError("Request body must be a valid JSON object.");
			}
			const rawSpace = body.space;
			if (rawSpace !== undefined && typeof rawSpace !== "string") {
				throw new HubValidationError("space must be a string");
			}
			const rawAbsPath = body.absPath;
			if (rawAbsPath !== undefined && typeof rawAbsPath !== "string") {
				throw new HubValidationError("absPath must be a string");
			}
			const rawPath = body.path;
			if (rawPath !== undefined && typeof rawPath !== "string") {
				throw new HubValidationError("path must be a string");
			}
			const spaceKey =
				typeof rawSpace === "string" ? rawSpace.trim() : undefined;
			if (rawSpace !== undefined && !spaceKey) {
				throw new HubValidationError("space must be a non-empty string");
			}

			let resolvedSpace: HubSpaceRecord | undefined;
			let resolvedPath: string | undefined;
			let passAbsPath: string | undefined;
			if (typeof rawAbsPath === "string" && rawAbsPath.length > 0) {
				const absPath = rawAbsPath;
				if (spaceKey) {
					const space = pathIndex.requireSpace(spaceKey);
					resolvedSpace = space;
					if (isAbsolutePathString(absPath)) {
						const relative = pathIndex.resolveRelativePath(space, absPath);
						if (relative === null) {
							throw new PathOutsideSpaceError(
								`Path '${absPath}' is outside space root '${space.rootPath}'`,
							);
						}
						await mirror.resolveValidatedTreePath(space, relative);
						resolvedPath = normalizeRelativePath(relative);
					} else {
						await mirror.resolveValidatedTreePath(space, absPath);
						resolvedPath = normalizeRelativePath(absPath);
					}
				} else if (
					mirror.resolveSpaceForValidatedPath &&
					isAbsolutePathString(absPath)
				) {
					const validated = await mirror.resolveSpaceForValidatedPath(absPath);
					if (validated) {
						resolvedSpace = validated.space;
						resolvedPath = validated.path;
					} else {
						passAbsPath = absPath;
					}
				} else {
					passAbsPath = absPath;
				}
			} else if (typeof rawPath === "string") {
				if (spaceKey) {
					const space = pathIndex.requireSpace(spaceKey);
					await mirror.resolveValidatedTreePath(space, rawPath);
					resolvedSpace = space;
					resolvedPath = normalizeRelativePath(rawPath);
				} else {
					resolvedPath = rawPath;
				}
			} else if (typeof rawAbsPath === "string") {
				passAbsPath = rawAbsPath;
			}

			const checkInput: HubCheckInput = {
				agentId: body.agentId as string,
				op: body.op as HubCheckInput["op"],
				nowIso: optionalNowIso(body.nowIso),
				...(body.mode !== undefined
					? { mode: body.mode as HubCheckInput["mode"] }
					: {}),
				...(body.properties !== undefined
					? { properties: body.properties as string[] }
					: {}),
				...(body.anchors !== undefined
					? { anchors: body.anchors as string[] }
					: {}),
				...(resolvedSpace ? { space: resolvedSpace } : {}),
				...(resolvedPath !== undefined ? { path: resolvedPath } : {}),
				...(passAbsPath !== undefined ? { absPath: passAbsPath } : {}),
			};
			const data = occupancy.check(checkInput);
			metrics?.recordHubCheckDecision(data.decision);
			return jsonResponse({ success: true, data });
		}

		if (isHubContext) {
			if (method !== "GET") return methodNotAllowed();
			const spaceKey = url.searchParams.get("space")?.trim() ?? "";
			if (spaceKey.length === 0) {
				throw new HubValidationError("space query parameter is required");
			}
			const space = pathIndex.requireSpace(spaceKey);
			const rawPath = url.searchParams.get("path") ?? "";
			await mirror.resolveValidatedTreePath(space, rawPath);
			const path = normalizeRelativePath(rawPath);
			const handoffLimit = readOptionalHandoffLimit(url);
			const nowIso = optionalNowIso(url.searchParams.get("nowIso"));
			const data = occupancy.context({
				space,
				path,
				...(handoffLimit !== undefined ? { handoffLimit } : {}),
				...(nowIso !== undefined ? { nowIso } : {}),
			});
			return jsonResponse({ success: true, data });
		}

		return null;
	} catch (error) {
		return errorResponse(error);
	}
}
