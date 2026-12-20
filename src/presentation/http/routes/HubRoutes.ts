/**
 * Portable HTTP routes for the agent hub (`/api/hub/*`, M1):
 * space registration/listing, tree queries, and the SSE event stream.
 * Filesystem scanning/watching is injected through {@link HubMirrorPort}.
 */

import {
	HubValidationError,
	normalizeRelativePath,
	PathOutsideSpaceError,
} from "@/application/hub/PathNormalization.js";
import {
	type HubSpaceRecord,
	PathNotFoundError,
	SpaceAlreadyExistsError,
	SpaceNotFoundError,
	type PathIndexService,
	type RegisterHubSpaceInput,
	type RegisterAndScanSpaceResult,
} from "@/application/hub/PathIndexService.js";
import type { WorkspaceEventBus } from "@/application/services/WorkspaceEvents.js";
import { streamWorkspaceEvents } from "@/presentation/http/routes/WorkspaceEventStream.js";

export interface HubMirrorPort {
	registerAndScanSpace(
		input: RegisterHubSpaceInput,
	): RegisterAndScanSpaceResult | Promise<RegisterAndScanSpaceResult>;
	resolveValidatedTreePath(
		spaceKeyOrSpace: string | HubSpaceRecord,
		rawPath: string,
	): string | Promise<string>;
}

export interface HubRouteDependencies {
	pathIndex: PathIndexService;
	mirror: HubMirrorPort;
	events: WorkspaceEventBus;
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
	const isHubTree = pathname === "/api/hub/tree";
	const isHubEvents = pathname === "/api/hub/events";
	if (!isHubSpaces && !isHubTree && !isHubEvents) return null;

	let pathIndex: PathIndexService;
	let mirror: HubMirrorPort;
	let events: WorkspaceEventBus;
	if (
		typeof pathIndexOrDeps === "object" &&
		pathIndexOrDeps !== null &&
		"pathIndex" in pathIndexOrDeps &&
		"mirror" in pathIndexOrDeps
	) {
		pathIndex = pathIndexOrDeps.pathIndex;
		mirror = pathIndexOrDeps.mirror;
		events = pathIndexOrDeps.events;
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
				if (typeof body.autoWatch === "boolean") {
					input.autoWatch = body.autoWatch;
				}
				const data = await mirror.registerAndScanSpace(input);
				return jsonResponse({ success: true, data }, 201);
			}
			return jsonResponse(
				{ success: false, error: "Method not allowed" },
				405,
			);
		}

		if (isHubTree) {
			if (method !== "GET") {
				return jsonResponse(
					{ success: false, error: "Method not allowed" },
					405,
				);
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

		if (method !== "GET") {
			return jsonResponse(
				{ success: false, error: "Method not allowed" },
				405,
			);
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
	} catch (error) {
		return errorResponse(error);
	}
}
