/**
 * Node-only filesystem mirror for hub spaces: canonical root validation,
 * contained-path checks, initial scans, and recursive fs.watch reconciliation.
 * This is the only hub module that uses Node built-ins.
 */

import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants as fsConstants,
	type Dirent,
	type FSWatcher,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
	type Stats,
	statSync,
	watch,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import {
	type ExtractedAnchor,
	extractAnchorsFromContent,
	isAnchorExtractableFile,
} from "./AnchorExtractor.js";
import { IgnoreMatcher } from "./IgnoreMatcher.js";
import {
	HubValidationError,
	isAbsolutePathString,
	baseNameOf,
	normalizeAbsolutePathForComparison,
	normalizeRelativePath,
	parentRelativePath,
	pathDepth,
	PathOutsideSpaceError,
	relativeFromRoot,
} from "./PathNormalization.js";
import type {
	HubScanSummary,
	HubSpaceRecord,
	MirrorChange,
	PathIndexService,
	PathIndexNode,
	RegisterAndScanSpaceResult,
	RegisterHubSpaceInput,
} from "./PathIndexService.js";
import type { WriteReportService } from "./WriteReportService.js";

export interface SpaceMirrorOptions {
	/** Quiet period after the last fs.watch event before reconciling. */
	debounceMs?: number;
	/** Files larger than this are indexed without a SHA-256 content hash. */
	maxHashBytes?: number;
	/** Receives watcher-detected file writes for untracked correlation. */
	writeReports?: Pick<
		WriteReportService,
		"onWatcherWrite" | "clearPendingTimers"
	>;
	/** Optional anchor reconciliation target for changed Markdown/TS/JS files. */
	occupancy?: SpaceMirrorAnchorOccupancy;
	/** Optional observability callbacks for scan, watcher, and skip telemetry. */
	telemetry?: SpaceMirrorTelemetry;
}

export interface SpaceMirrorAnchorOccupancy {
	hasActiveAnchorClaims?(
		space: HubSpaceRecord,
		relPath: string,
		options?: { nowIso?: string },
	): boolean;
	reconcileAnchors(
		space: HubSpaceRecord,
		relPath: string,
		anchors: readonly ExtractedAnchor[],
		options?: { nowIso?: string },
	): unknown;
	setReportedWriteAnchorReconciler?(
		handler:
			| ((
					space: HubSpaceRecord,
					relPath: string,
					options?: { nowIso?: string },
			  ) => void)
			| undefined,
	): () => void;
}

export interface WatcherStats {
	watchedSpaces: number;
	activeOsWatchers: number;
	reusedWatchers: number;
	/** Total OS watcher `error` events observed. */
	watcherErrors: number;
	/** Successful OS watcher recreations after an error. */
	watcherRecoveries: number;
	/** Watchers currently closed while a bounded recovery timer is pending. */
	deadOsWatchers: number;
}

export type SpaceMirrorSkippedReason = "ignored" | "symlink" | "error";
export type SpaceMirrorReconcileMode = "incremental" | "full";

export interface SpaceMirrorScanTelemetry {
	durationMs: number;
	files: number;
	dirs: number;
	skipped: number;
	skippedByReason: Record<SpaceMirrorSkippedReason, number>;
}

export interface SpaceMirrorReconcileTelemetry {
	mode: SpaceMirrorReconcileMode;
	durationMs: number;
	pendingPaths: number;
}

export interface SpaceMirrorTelemetry {
	onScan?: (event: SpaceMirrorScanTelemetry) => void;
	onReconcile?: (event: SpaceMirrorReconcileTelemetry) => void;
	onPendingPaths?: (count: number) => void;
	onSkipped?: (reason: SpaceMirrorSkippedReason, count: number) => void;
	onWatcherError?: (error: unknown, info: { rootRealPath: string }) => void;
	onWatcherRecovery?: (event: {
		rootRealPath: string;
		attempt: number;
		success: boolean;
		error?: unknown;
	}) => void;
}

interface DiskEntry {
	path: string;
	kind: "dir" | "file";
	size: number;
	mtime: number;
	contentHash: string;
}

interface TreeSnapshot {
	entries: Map<string, DiskEntry>;
	files: number;
	dirs: number;
	skipped: number;
	skippedByReason: Record<SpaceMirrorSkippedReason, number>;
}

interface WatchedSpace {
	space: HubSpaceRecord;
	rootRealPath: string;
	osRoot: string;
	timer: ReturnType<typeof setTimeout> | undefined;
	pendingPaths: Set<string>;
	needsFullReconcile: boolean;
}

interface SharedOsWatcher {
	rootRealPath: string;
	watcher: FSWatcher;
	spaces: Set<string>;
	dead: boolean;
	recoveryAttempt: number;
	recoveryTimer: ReturnType<typeof setTimeout> | undefined;
}

function comparePaths(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function realPathNative(targetPath: string): string {
	return typeof realpathSync.native === "function"
		? realpathSync.native(targetPath)
		: realpathSync(targetPath);
}

function isWithin(root: string, candidate: string): boolean {
	if (candidate === root) return true;
	if (isAbsolutePathString(root) && isAbsolutePathString(candidate)) {
		try {
			const normalizedRoot = normalizeAbsolutePathForComparison(root);
			const normalizedCandidate =
				normalizeAbsolutePathForComparison(candidate);
			if (normalizedCandidate === normalizedRoot) return true;
			const normalizedPrefix = normalizedRoot.endsWith("/")
				? normalizedRoot
				: `${normalizedRoot}/`;
			return normalizedCandidate.startsWith(normalizedPrefix);
		} catch {
			// Fall back to the raw separator-boundary check below.
		}
	}
	const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
	return candidate.startsWith(prefix);
}

function stripTrailingSeparators(absPath: string): string {
	let end = absPath.length;
	while (end > 1) {
		const char = absPath[end - 1];
		if (char !== "/" && char !== "\\") break;
		if (end === 3 && /^[A-Za-z]:/.test(absPath)) break;
		end -= 1;
	}
	return end === 0 ? absPath : absPath.slice(0, end);
}

function absolutePathForRelative(rootRealPath: string, relPath: string): string {
	if (relPath === "") return rootRealPath;
	return join(rootRealPath, ...relPath.split("/"));
}

function isMissingPathError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const code = (error as { code?: unknown }).code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Resolves a space root to its canonical real path and verifies it is a
 * directory; anything else is a validation error.
 */
export function resolveCanonicalRoot(rootPath: string): string {
	if (typeof rootPath !== "string" || rootPath.trim().length === 0) {
		throw new HubValidationError("rootPath must be a non-empty string");
	}
	if (rootPath.includes("\0")) {
		throw new HubValidationError("rootPath must not contain null bytes");
	}
	if (!isAbsolutePathString(rootPath)) {
		throw new HubValidationError("rootPath must be an absolute path");
	}
	let canonical: string;
	try {
		canonical = realPathNative(rootPath);
	} catch {
		throw new HubValidationError(`Space root does not exist: '${rootPath}'`);
	}
	try {
		if (!statSync(canonical).isDirectory()) {
			throw new HubValidationError(
				`Space root is not a directory: '${rootPath}'`,
			);
		}
	} catch (error) {
		if (error instanceof HubValidationError) throw error;
		throw new HubValidationError(`Space root is not accessible: '${rootPath}'`);
	}
	return canonical;
}

/**
 * Rejects a registered space root if it was replaced with a symlink or if its
 * canonical real path no longer matches the registered absolute path.
 */
export function assertCanonicalSpaceRoot(registeredRootPath: string): string {
	if (
		typeof registeredRootPath !== "string" ||
		registeredRootPath.trim().length === 0
	) {
		throw new HubValidationError("rootPath must be a non-empty string");
	}
	if (registeredRootPath.includes("\0")) {
		throw new HubValidationError("rootPath must not contain null bytes");
	}
	if (!isAbsolutePathString(registeredRootPath)) {
		throw new HubValidationError("rootPath must be an absolute path");
	}
	const lexicalRoot = normalizeAbsolutePathForComparison(registeredRootPath);
	let rootStat: Stats;
	try {
		rootStat = lstatSync(lexicalRoot);
	} catch {
		throw new HubValidationError(
			`Space root does not exist: '${registeredRootPath}'`,
		);
	}
	if (rootStat.isSymbolicLink()) {
		throw new PathOutsideSpaceError(
			`Space root must not be a symlink: '${registeredRootPath}'`,
		);
	}
	if (!rootStat.isDirectory()) {
		throw new HubValidationError(
			`Space root is not a directory: '${registeredRootPath}'`,
		);
	}
	let canonical: string;
	try {
		canonical = realPathNative(lexicalRoot);
	} catch {
		throw new HubValidationError(
			`Space root is not accessible: '${registeredRootPath}'`,
		);
	}
	const normalizedCanonical = normalizeAbsolutePathForComparison(canonical);
	if (normalizedCanonical !== lexicalRoot) {
		throw new PathOutsideSpaceError(
			`Space root no longer matches its registered canonical path: '${registeredRootPath}'`,
		);
	}
	return canonical;
}

/**
 * Resolves a relative or absolute path to a lexical absolute path contained in
 * the canonical root. Rejects null bytes, `..` escapes, sibling prefixes, and
 * symlinks (including a symlinked root or directory components) that resolve
 * outside the root.
 */
export function resolveContainedPath(
	rootRealPath: string,
	inputPath: string,
): string {
	if (typeof rootRealPath !== "string" || rootRealPath.trim().length === 0) {
		throw new HubValidationError("rootRealPath must be a non-empty string");
	}
	if (rootRealPath.includes("\0")) {
		throw new HubValidationError("rootRealPath must not contain null bytes");
	}
	if (!isAbsolutePathString(rootRealPath)) {
		throw new HubValidationError("rootRealPath must be an absolute path");
	}
	if (typeof inputPath !== "string") {
		throw new HubValidationError("path must be a string");
	}
	if (inputPath.includes("\0")) {
		throw new HubValidationError("path must not contain null bytes");
	}
	const lexicalRoot = stripTrailingSeparators(rootRealPath);
	try {
		if (lstatSync(lexicalRoot).isSymbolicLink()) {
			throw new PathOutsideSpaceError(
				`Space root must not be a symlink: '${rootRealPath}'`,
			);
		}
	} catch (error) {
		if (error instanceof PathOutsideSpaceError) throw error;
		throw new HubValidationError(`Space root does not exist: '${rootRealPath}'`);
	}
	let canonicalRoot: string;
	try {
		canonicalRoot = realPathNative(lexicalRoot);
	} catch {
		throw new HubValidationError(`Space root does not exist: '${rootRealPath}'`);
	}
	let candidateAbs: string;
	if (isAbsolutePathString(inputPath)) {
		let relative: string | null = null;
		const rootSpellings = [canonicalRoot];
		try {
			const normalizedRoot = normalizeAbsolutePathForComparison(rootRealPath);
			if (normalizedRoot !== canonicalRoot) rootSpellings.push(normalizedRoot);
		} catch {
			// Keep the canonical spelling only.
		}
		for (const rootSpelling of rootSpellings) {
			try {
				relative = relativeFromRoot(rootSpelling, inputPath);
				break;
			} catch (error) {
				if (!(error instanceof PathOutsideSpaceError)) throw error;
			}
		}
		if (relative === null) {
			throw new PathOutsideSpaceError(
				`Path '${inputPath}' is outside space root '${canonicalRoot}'`,
			);
		}
		candidateAbs =
			relative === ""
				? canonicalRoot
				: join(canonicalRoot, ...relative.split("/"));
	} else {
		const normalized = normalizeRelativePath(inputPath);
		candidateAbs =
			normalized === ""
				? canonicalRoot
				: join(canonicalRoot, ...normalized.split("/"));
	}

	let current = candidateAbs;
	for (;;) {
		try {
			const real = realPathNative(current);
			if (!isWithin(canonicalRoot, real)) {
				throw new PathOutsideSpaceError(
					`Path resolves outside the space root: '${inputPath}'`,
				);
			}
			break;
		} catch (error) {
			if (error instanceof PathOutsideSpaceError) throw error;
			try {
				const stat = lstatSync(current);
				if (stat.isSymbolicLink()) {
					throw new PathOutsideSpaceError(
						`Symlink escapes the space root or is broken: '${inputPath}'`,
					);
				}
			} catch (lstatError) {
				if (lstatError instanceof PathOutsideSpaceError) throw lstatError;
			}
			const parent = dirname(current);
			if (parent === current) {
				throw new PathOutsideSpaceError(
					`Path resolves outside the space root: '${inputPath}'`,
				);
			}
			current = parent;
		}
	}
	return candidateAbs;
}

export type RegularFileReadResult =
	| { ok: true; size: number; mtime: number; content: Buffer | null }
	| { ok: false; reason: "missing" | "symlink" | "not-regular" | "error" };

function errorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

function hashBytes(content: Buffer): string {
	return createHash("sha256").update(content).digest("hex");
}

const GROWTH_CHUNK_BYTES = 64 * 1024;
const growthProbeBuffer = Buffer.allocUnsafe(1);

function readFdUpTo(fd: number, size: number, maxBytes: number): Buffer | null {
	if (size > maxBytes) return null;

	let initial: Buffer;
	if (size === 0) {
		// fstat reported an empty file; probe one byte in case it grew before read.
		const probed = readSync(fd, growthProbeBuffer, 0, 1, null);
		if (probed <= 0) return Buffer.alloc(0);
		if (probed > maxBytes) return null;
		initial = Buffer.from(growthProbeBuffer.subarray(0, probed));
	} else {
		initial = Buffer.allocUnsafe(size);
		let offset = 0;
		while (offset < size) {
			const bytesRead = readSync(fd, initial, offset, size - offset, null);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		if (offset < size) {
			return initial.subarray(0, offset);
		}
	}

	const probed = readSync(fd, growthProbeBuffer, 0, 1, null);
	if (probed <= 0) return initial;
	let total = initial.length + probed;
	if (total > maxBytes) return null;

	const chunks: Buffer[] = [
		initial,
		Buffer.from(growthProbeBuffer.subarray(0, probed)),
	];
	const buffer = Buffer.allocUnsafe(GROWTH_CHUNK_BYTES);
	for (;;) {
		const bytesRead = readSync(fd, buffer, 0, buffer.length, null);
		if (bytesRead <= 0) break;
		total += bytesRead;
		if (total > maxBytes) return null;
		chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
	}
	return Buffer.concat(chunks, total);
}

function readRegularFileWithLstatGuard(
	absPath: string,
	maxBytes: number,
): RegularFileReadResult {
	let before: Stats;
	try {
		before = lstatSync(absPath);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { ok: false, reason: "missing" };
		}
		return { ok: false, reason: "error" };
	}
	if (before.isSymbolicLink()) return { ok: false, reason: "symlink" };
	if (!before.isFile()) return { ok: false, reason: "not-regular" };
	let fd: number;
	try {
		fd = openSync(absPath, fsConstants.O_RDONLY);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { ok: false, reason: "missing" };
		}
		if (code === "ELOOP") return { ok: false, reason: "symlink" };
		return { ok: false, reason: "error" };
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) {
			return { ok: false, reason: "not-regular" };
		}
		let after: Stats;
		try {
			after = lstatSync(absPath);
		} catch {
			return { ok: false, reason: "error" };
		}
		if (after.isSymbolicLink()) return { ok: false, reason: "symlink" };
		if (!after.isFile()) return { ok: false, reason: "not-regular" };
		if (after.dev !== stat.dev || after.ino !== stat.ino) {
			return { ok: false, reason: "error" };
		}
		const size = stat.size;
		const mtime = Math.trunc(stat.mtimeMs);
		const content =
			size > maxBytes ? null : readFdUpTo(fd, size, maxBytes);
		return { ok: true, size, mtime, content };
	} catch {
		return { ok: false, reason: "error" };
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Ignore close errors on an already-closed descriptor.
		}
	}
}

/**
 * Opens a path with `O_NOFOLLOW` (when the platform provides it), verifies the
 * opened descriptor is a regular file via `fstat`, and reads from that same
 * descriptor. Symlinks and non-regular files are never followed.
 */
export function readRegularFileNoFollow(
	absPath: string,
	maxBytes: number,
): RegularFileReadResult {
	if (typeof fsConstants.O_NOFOLLOW !== "number") {
		return readRegularFileWithLstatGuard(absPath, maxBytes);
	}
	const noFollow = fsConstants.O_NOFOLLOW;
	let fd: number;
	try {
		fd = openSync(absPath, fsConstants.O_RDONLY | noFollow);
	} catch (error) {
		const code = errorCode(error);
		if (code === "ELOOP") return { ok: false, reason: "symlink" };
		if (code === "ENOENT" || code === "ENOTDIR") {
			return { ok: false, reason: "missing" };
		}
		return { ok: false, reason: "error" };
	}
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile()) {
			return { ok: false, reason: "not-regular" };
		}
		const size = stat.size;
		const mtime = Math.trunc(stat.mtimeMs);
		const content =
			size > maxBytes ? null : readFdUpTo(fd, size, maxBytes);
		return { ok: true, size, mtime, content };
	} catch {
		return { ok: false, reason: "error" };
	} finally {
		try {
			closeSync(fd);
		} catch {
			// Ignore close errors on an already-closed descriptor.
		}
	}
}

/** SHA-256 of a file read through the no-follow descriptor helper. */
export function hashFile(
	absPath: string,
	maxBytes = Number.POSITIVE_INFINITY,
): string {
	const opened = readRegularFileNoFollow(absPath, maxBytes);
	if (!opened.ok || opened.content === null) return "";
	return hashBytes(opened.content);
}

const GITIGNORE_MAX_BYTES = 1024 * 1024;
const MAX_WATCHER_RECOVERY_ATTEMPTS = 5;
const WATCHER_RECOVERY_BASE_MS = 50;
const WATCHER_RECOVERY_MAX_MS = 1_000;

function loadGitignore(
	dirAbs: string,
	baseRelDir: string,
	matcher: IgnoreMatcher,
): void {
	const ignorePath = join(dirAbs, ".gitignore");
	try {
		const opened = readRegularFileNoFollow(ignorePath, GITIGNORE_MAX_BYTES);
		if (!opened.ok || opened.content === null) return;
		const lines = opened.content.toString("utf8").split(/\r?\n/);
		matcher.addRules(baseRelDir, lines);
	} catch {
		// Missing, symlinked, oversized (>1 MiB), or unreadable .gitignore is ignored.
	}
}

function hasSymlinkComponent(canonicalRoot: string, relative: string): boolean {
	if (relative === "") return false;
	let current = canonicalRoot;
	for (const segment of relative.split("/")) {
		current = join(current, segment);
		try {
			if (lstatSync(current).isSymbolicLink()) return true;
		} catch {
			return false;
		}
	}
	return false;
}

function buildTreeSnapshot(
	space: HubSpaceRecord,
	rootRealPath: string,
	maxHashBytes: number,
): TreeSnapshot {
	const matcher = new IgnoreMatcher({ ignoreGlobs: space.ignoreGlobs });
	const entries = new Map<string, DiskEntry>();
	let files = 0;
	let dirs = 0;
	let skipped = 0;
	const skippedByReason: Record<SpaceMirrorSkippedReason, number> = {
		ignored: 0,
		symlink: 0,
		error: 0,
	};

	const stack: Array<{ abs: string; rel: string }> = [
		{ abs: rootRealPath, rel: "" },
	];

	while (stack.length > 0) {
		const current = stack.pop();
		if (!current) break;
		loadGitignore(current.abs, current.rel, matcher);

		let dirents: Dirent[];
		try {
			dirents = readdirSync(current.abs, { withFileTypes: true });
		} catch {
			skipped += 1;
			skippedByReason.error += 1;
			continue;
		}
		dirents.sort((a, b) => comparePaths(a.name, b.name));
		const childDirs: Array<{ abs: string; rel: string }> = [];
		for (const dirent of dirents) {
			const rel = current.rel === "" ? dirent.name : `${current.rel}/${dirent.name}`;
			const abs = join(current.abs, dirent.name);
			const isSymlink = dirent.isSymbolicLink();
			const isDirectory = !isSymlink && dirent.isDirectory();
			if (matcher.isIgnored(rel, isDirectory)) {
				skipped += 1;
				skippedByReason.ignored += 1;
				continue;
			}
			if (isSymlink) {
				skipped += 1;
				skippedByReason.symlink += 1;
				continue;
			}
			if (isDirectory) {
				let mtime = 0;
				try {
					mtime = Math.trunc(lstatSync(abs).mtimeMs);
				} catch {
					skipped += 1;
					skippedByReason.error += 1;
					continue;
				}
				entries.set(rel, {
					path: rel,
					kind: "dir",
					size: 0,
					mtime,
					contentHash: "",
				});
				dirs += 1;
				childDirs.push({ abs, rel });
				continue;
			}
			if (dirent.isFile()) {
				const opened = readRegularFileNoFollow(abs, maxHashBytes);
				if (!opened.ok) {
					skipped += 1;
					if (opened.reason === "symlink") {
						skippedByReason.symlink += 1;
					} else {
						skippedByReason.error += 1;
					}
					continue;
				}
				entries.set(rel, {
					path: rel,
					kind: "file",
					size: opened.size,
					mtime: opened.mtime,
					contentHash:
						opened.content !== null ? hashBytes(opened.content) : "",
				});
				files += 1;
				continue;
			}
			skipped += 1;
			skippedByReason.error += 1;
		}
		// LIFO stack: push in reverse so directories are visited in sorted order.
		for (let index = childDirs.length - 1; index >= 0; index -= 1) {
			const child = childDirs[index];
			if (child) stack.push(child);
		}
	}
	return { entries, files, dirs, skipped, skippedByReason };
}

function pairMovedFileChanges(
	deleted: readonly MirrorChange[],
	created: readonly MirrorChange[],
): {
	moved: MirrorChange[];
	deleted: MirrorChange[];
	created: MirrorChange[];
} {
	const usedDeleted = new Set<number>();
	const usedCreated = new Set<number>();
	const movedFiles: MirrorChange[] = [];
	const createdOrdered = created
		.map((change, index) => ({ change, index }))
		.sort((a, b) => comparePaths(a.change.path, b.change.path));
	for (const { change: createdChange, index: createdIndex } of createdOrdered) {
		if (
			createdChange.kind !== "file" ||
			(createdChange.size ?? 0) <= 0 ||
			!createdChange.contentHash
		) {
			continue;
		}
		const matchIndex = deleted.findIndex((deletedChange, deletedIndex) => {
			if (usedDeleted.has(deletedIndex)) return false;
			if (deletedChange.kind !== "file") return false;
			if ((deletedChange.size ?? 0) <= 0) return false;
			if (deletedChange.contentHash !== createdChange.contentHash) return false;
			if (
				deletedChange.size !== undefined &&
				createdChange.size !== undefined &&
				deletedChange.size !== createdChange.size
			) {
				return false;
			}
			return true;
		});
		if (matchIndex < 0) continue;
		const deletedChange = deleted[matchIndex];
		if (!deletedChange) continue;
		usedDeleted.add(matchIndex);
		usedCreated.add(createdIndex);
		movedFiles.push({
			op: "moved",
			fromPath: deletedChange.path,
			path: createdChange.path,
			kind: "file",
			size: createdChange.size,
			mtime: createdChange.mtime,
			contentHash: createdChange.contentHash,
		});
	}
	const remainingDeleted = deleted.filter((_, index) => !usedDeleted.has(index));
	const remainingCreated = created.filter((_, index) => !usedCreated.has(index));
	const isStrictChild = (parent: string, candidate: string): boolean =>
		candidate.startsWith(`${parent}/`);
	const deletedDirPaths = new Set(
		remainingDeleted
			.filter((change) => change.kind === "dir")
			.map((change) => change.path),
	);
	const createdDirPaths = new Set(
		remainingCreated
			.filter((change) => change.kind === "dir")
			.map((change) => change.path),
	);
	const deletedDirCandidates = [...deletedDirPaths].sort(comparePaths);
	const createdDirCandidates = [...createdDirPaths].sort(comparePaths);
	const dirMoveCandidates: Array<{ fromDir: string; toDir: string }> = [];

	for (const fromDir of deletedDirCandidates) {
		if (fromDir === "") continue;
		for (const toDir of createdDirCandidates) {
			if (toDir === "" || fromDir === toDir) continue;
			let movedUnderFrom = 0;
			let movedUnderTo = 0;
			let matches = true;
			for (const movedChange of movedFiles) {
				const fromPath = movedChange.fromPath;
				if (typeof fromPath !== "string") continue;
				if (isStrictChild(fromDir, fromPath)) {
					movedUnderFrom += 1;
					const suffix = fromPath.slice(fromDir.length);
					if (movedChange.path !== `${toDir}${suffix}`) {
						matches = false;
						break;
					}
				}
				if (isStrictChild(toDir, movedChange.path)) {
					movedUnderTo += 1;
					const suffix = movedChange.path.slice(toDir.length);
					if (fromPath !== `${fromDir}${suffix}`) {
						matches = false;
						break;
					}
				}
			}
			if (
				!matches ||
				movedUnderFrom === 0 ||
				movedUnderTo !== movedUnderFrom
			) {
				continue;
			}
			if (
				remainingDeleted.some(
					(change) =>
						change.kind === "file" &&
						isStrictChild(fromDir, change.path),
				) ||
				remainingCreated.some(
					(change) =>
						change.kind === "file" &&
						isStrictChild(toDir, change.path),
				)
			) {
				continue;
			}
			let dirsMatch = true;
			for (const deletedDir of deletedDirPaths) {
				if (!isStrictChild(fromDir, deletedDir)) continue;
				const mapped = `${toDir}${deletedDir.slice(fromDir.length)}`;
				if (!createdDirPaths.has(mapped)) {
					dirsMatch = false;
					break;
				}
			}
			if (!dirsMatch) continue;
			for (const createdDir of createdDirPaths) {
				if (!isStrictChild(toDir, createdDir)) continue;
				const mapped = `${fromDir}${createdDir.slice(toDir.length)}`;
				if (!deletedDirPaths.has(mapped)) {
					dirsMatch = false;
					break;
				}
			}
			if (!dirsMatch) continue;
			dirMoveCandidates.push({ fromDir, toDir });
		}
	}

	const acceptedDirMoves: Array<{ fromDir: string; toDir: string }> = [];
	dirMoveCandidates.sort((a, b) => {
		const depthDiff =
			pathDepth(a.fromDir) - pathDepth(b.fromDir);
		return depthDiff !== 0
			? depthDiff
			: comparePaths(a.fromDir, b.fromDir) ||
					comparePaths(a.toDir, b.toDir);
	});
	for (const candidate of dirMoveCandidates) {
		const coveredByAncestor = acceptedDirMoves.some(
			(accepted) =>
				isStrictChild(accepted.fromDir, candidate.fromDir) &&
				candidate.toDir ===
					`${accepted.toDir}${candidate.fromDir.slice(accepted.fromDir.length)}`,
		);
		if (!coveredByAncestor) acceptedDirMoves.push(candidate);
	}
	const isCoveredByDirMove = (
		path: string,
		dirMoves: readonly { fromDir: string; toDir: string }[],
		side: "from" | "to",
	): boolean =>
		dirMoves.some((move) => {
			const dir = side === "from" ? move.fromDir : move.toDir;
			return path === dir || isStrictChild(dir, path);
		});
	const moved: MirrorChange[] = [
		...acceptedDirMoves.map(({ fromDir, toDir }) => ({
			op: "moved" as const,
			fromPath: fromDir,
			path: toDir,
			kind: "dir" as const,
		})),
		...movedFiles,
	];
	return {
		moved,
		deleted: remainingDeleted.filter(
			(change) =>
				!isCoveredByDirMove(change.path, acceptedDirMoves, "from"),
		),
		created: remainingCreated.filter(
			(change) =>
				!isCoveredByDirMove(change.path, acceptedDirMoves, "to"),
		),
	};
}

export class SpaceMirror {
	private readonly pathIndex: PathIndexService;
	private readonly debounceMs: number;
	private readonly maxHashBytes: number;
	private readonly writeReports:
		| Pick<WriteReportService, "onWatcherWrite" | "clearPendingTimers">
		| undefined;
	private readonly occupancy: SpaceMirrorAnchorOccupancy | undefined;
	private telemetry: SpaceMirrorTelemetry | undefined;
	private readonly watchers = new Map<string, WatchedSpace>();
	private readonly osWatchers = new Map<string, SharedOsWatcher>();
	private detachAnchorReconciler: (() => void) | undefined;
	private watcherErrorCount = 0;
	private watcherRecoveryCount = 0;

	constructor(pathIndex: PathIndexService, options: SpaceMirrorOptions = {}) {
		this.pathIndex = pathIndex;
		const debounceMs = options.debounceMs ?? 80;
		const maxHashBytes = options.maxHashBytes ?? 16 * 1024 * 1024;
		if (
			typeof debounceMs !== "number" ||
			!Number.isFinite(debounceMs) ||
			debounceMs < 0
		) {
			throw new RangeError("debounceMs must be a non-negative finite number");
		}
		if (
			typeof maxHashBytes !== "number" ||
			!Number.isFinite(maxHashBytes) ||
			maxHashBytes < 0
		) {
			throw new RangeError("maxHashBytes must be a non-negative finite number");
		}
		this.debounceMs = debounceMs;
		this.maxHashBytes = maxHashBytes;
		this.writeReports = options.writeReports;
		this.occupancy = options.occupancy;
		this.telemetry = options.telemetry;
		if (
			this.occupancy &&
			typeof this.occupancy.setReportedWriteAnchorReconciler === "function"
		) {
			this.detachAnchorReconciler =
				this.occupancy.setReportedWriteAnchorReconciler((space, relPath, options) => {
					this.reconcileReportedAnchorPath(space, relPath, options);
				});
		}
	}

	/** Installs or replaces optional scan/watch telemetry callbacks. */
	setTelemetry(telemetry: SpaceMirrorTelemetry | undefined): void {
		this.telemetry = telemetry;
		if (telemetry) this.emitPendingPaths();
	}

	private totalPendingPaths(): number {
		let total = 0;
		for (const state of this.watchers.values()) {
			total += state.pendingPaths.size;
		}
		return total;
	}

	private emitPendingPaths(): void {
		this.telemetry?.onPendingPaths?.(this.totalPendingPaths());
	}

	private emitSkipped(
		reason: SpaceMirrorSkippedReason,
		count: number,
	): void {
		if (!Number.isFinite(count) || count <= 0) return;
		this.telemetry?.onSkipped?.(reason, count);
	}

	static resolveCanonicalRoot(rootPath: string): string {
		return resolveCanonicalRoot(rootPath);
	}

	static resolveContainedPath(rootRealPath: string, inputPath: string): string {
		return resolveContainedPath(rootRealPath, inputPath);
	}

	resolveCanonicalRoot(rootPath: string): string {
		return resolveCanonicalRoot(rootPath);
	}

	resolveContainedPath(rootRealPath: string, inputPath: string): string {
		return resolveContainedPath(rootRealPath, inputPath);
	}

	/** Extracts anchors from a tracked file without modifying the index. */
	extractAnchors(
		spaceKeyOrSpace: string | HubSpaceRecord,
		relPath: string,
	): ExtractedAnchor[] {
		const space =
			typeof spaceKeyOrSpace === "string"
				? this.pathIndex.requireSpace(spaceKeyOrSpace)
				: spaceKeyOrSpace;
		const normalized = normalizeRelativePath(relPath);
		const rootRealPath = assertCanonicalSpaceRoot(space.rootPath);
		const absPath = resolveContainedPath(rootRealPath, normalized);
		try {
			const opened = readRegularFileNoFollow(absPath, this.maxHashBytes);
			if (!opened.ok || opened.content === null) return [];
			return extractAnchorsFromContent(
				normalized,
				opened.content.toString("utf8"),
			);
		} catch {
			return [];
		}
	}

	registerAndScanSpace(input: RegisterHubSpaceInput): RegisterAndScanSpaceResult {
		const canonicalRoot = resolveCanonicalRoot(input.rootPath);
		const space = this.pathIndex.createSpace({
			identifier: input.identifier,
			rootPath: canonicalRoot,
			sourceRootPath: input.rootPath.trim(),
			mode: input.mode,
			ignoreGlobs: input.ignoreGlobs,
			requireLease: input.requireLease,
		});
		const shouldWatch = input.autoWatch !== false;
		// Attach the watcher before the initial scan so changes that land while
		// the scan is running are queued and reconciled instead of missed.
		if (shouldWatch) {
			this.startWatching(space.identifier);
		}
		let scan: HubScanSummary;
		try {
			scan = this.runScan(space);
		} catch (error) {
			if (shouldWatch) this.stopWatching(space.identifier);
			throw error;
		}
		return {
			space,
			scanJobId: scan.id,
			scan,
		};
	}

	initialScan(spaceKey: string): HubScanSummary {
		const space = this.pathIndex.requireSpace(spaceKey);
		return this.runScan(space);
	}

	resolveValidatedTreePath(
		spaceKeyOrSpace: string | HubSpaceRecord,
		rawPath: string,
	): string {
		const space =
			typeof spaceKeyOrSpace === "string"
				? this.pathIndex.requireSpace(spaceKeyOrSpace)
				: spaceKeyOrSpace;
		const canonicalRoot = assertCanonicalSpaceRoot(space.rootPath);
		const resolved = resolveContainedPath(canonicalRoot, rawPath ?? "");
		if (
			hasSymlinkComponent(
				canonicalRoot,
				relativeFromRoot(canonicalRoot, resolved),
			)
		) {
			throw new PathOutsideSpaceError(
				`Symlink path is not allowed in hub spaces: '${rawPath ?? ""}'`,
			);
		}
		return resolved;
	}

	/**
	 * Whether any path component below the canonical space root is a symlink
	 * (including links that target another location inside the same root).
	 */
	isSymlinkPath(
		spaceKeyOrSpace: string | HubSpaceRecord,
		rawPath: string,
	): boolean {
		const space =
			typeof spaceKeyOrSpace === "string"
				? this.pathIndex.requireSpace(spaceKeyOrSpace)
				: spaceKeyOrSpace;
		const canonicalRoot = assertCanonicalSpaceRoot(space.rootPath);
		const relative = isAbsolutePathString(rawPath)
			? relativeFromRoot(canonicalRoot, rawPath)
			: normalizeRelativePath(rawPath);
		return hasSymlinkComponent(canonicalRoot, relative);
	}

	/**
	 * Finds the longest registered space root containing an absolute path,
	 * converts it to a space-relative path, and verifies that real paths and
	 * symlink components stay inside that root.
	 */
	resolveSpaceForValidatedPath(
		absPath: string,
	): { space: HubSpaceRecord; path: string } | null {
		if (typeof absPath !== "string" || absPath.trim().length === 0) {
			throw new HubValidationError("absPath must be a non-empty string");
		}
		if (absPath.includes("\0")) {
			throw new HubValidationError("absPath must not contain null bytes");
		}
		if (!isAbsolutePathString(absPath)) {
			throw new HubValidationError("absPath must be an absolute path");
		}
		let space = this.pathIndex.resolveSpaceForPath(absPath);
		let relative = space
			? this.pathIndex.resolveRelativePath(space, absPath)
			: null;
		if (!space || relative === null) {
			const fallback = this.resolveViaExistingAncestor(absPath);
			if (fallback) {
				space = fallback.space;
				relative = fallback.path;
			}
		}
		if (!space || relative === null) {
			return null;
		}
		const canonicalRoot = assertCanonicalSpaceRoot(space.rootPath);
		const resolved = resolveContainedPath(canonicalRoot, relative);
		if (
			hasSymlinkComponent(
				canonicalRoot,
				relativeFromRoot(canonicalRoot, resolved),
			)
		) {
			throw new PathOutsideSpaceError(
				`Symlink path is not allowed in hub spaces: '${absPath}'`,
			);
		}
		return { space, path: normalizeRelativePath(relative) };
	}

	/**
	 * Fallback for roots spelled differently from the incoming path (for
	 * example an OS symlink such as `/var` versus `/private/var`): canonicalize
	 * lexical ancestors, reconstruct every space-relative mapping, and reject
	 * any symlink component below the matched root instead of collapsing it to
	 * its target path.
	 */
	private resolveViaExistingAncestor(
		absPath: string,
	): { space: HubSpaceRecord; path: string } | null {
		const normalizedAbsPath = normalizeAbsolutePathForComparison(absPath);
		const entries: Array<{ space: HubSpaceRecord; root: string }> = [];
		for (const space of this.pathIndex.listSpaces()) {
			try {
				entries.push({
					space,
					root: normalizeAbsolutePathForComparison(space.rootPath),
				});
			} catch {
				// Ignore malformed stored roots while resolving aliases.
			}
		}
		if (entries.length === 0) return null;
		let best: {
			space: HubSpaceRecord;
			path: string;
			rootLength: number;
		} | null = null;
		let current = normalizedAbsPath;
		for (;;) {
			let real: string | null = null;
			try {
				real = normalizeAbsolutePathForComparison(
					realPathNative(current),
				);
			} catch {
				real = null;
			}
			if (real !== null) {
				let suffix: string;
				try {
					suffix = relativeFromRoot(current, normalizedAbsPath);
				} catch {
					suffix = "";
				}
				for (const entry of entries) {
					let realRelative: string;
					try {
						realRelative = relativeFromRoot(entry.root, real);
					} catch {
						continue;
					}
					const combined =
						suffix.length === 0
							? realRelative
							: realRelative.length === 0
								? suffix
								: `${realRelative}/${suffix}`;
					const canonicalRoot = assertCanonicalSpaceRoot(
						entry.space.rootPath,
					);
					if (hasSymlinkComponent(canonicalRoot, combined)) {
						throw new PathOutsideSpaceError(
							`Symlink path is not allowed in hub spaces: '${absPath}'`,
						);
					}
					if (
						!best ||
						entry.root.length > best.rootLength ||
						(entry.root.length === best.rootLength &&
							entry.space.tableId === best.space.tableId)
					) {
						best = {
							space: entry.space,
							path: combined,
							rootLength: entry.root.length,
						};
					}
				}
			}
			const parent = dirname(current);
			if (parent === current) break;
			current = parent;
		}
		return best ? { space: best.space, path: best.path } : null;
	}

	private runScan(space: HubSpaceRecord): HubScanSummary {
		const startedMs = Date.now();
		const startedAtDate = new Date(startedMs);
		const rootRealPath = assertCanonicalSpaceRoot(space.rootPath);
		const rootMtime = Math.trunc(lstatSync(rootRealPath).mtimeMs);
		const snapshot = buildTreeSnapshot(space, rootRealPath, this.maxHashBytes);
		const existingNodes = this.pathIndex.listIndexedPaths(space.tableId);
		const changes = this.diffSnapshot(space, snapshot, existingNodes, {
			includeRoot: true,
			rootMtime,
		});
		const keep = new Set<string>([""]);
		for (const path of snapshot.entries.keys()) keep.add(path);
		this.pathIndex.applyMirrorChanges(space.tableId, changes, {
			emitEvents: false,
			pruneMissingExcept: keep,
		});
		const finishedMs = Date.now();
		const durationMs = Math.max(0, finishedMs - startedMs);
		this.telemetry?.onScan?.({
			durationMs,
			files: snapshot.files,
			dirs: snapshot.dirs,
			skipped: snapshot.skipped,
			skippedByReason: snapshot.skippedByReason,
		});
		return {
			id: `scan-${randomUUID()}`,
			space: space.identifier,
			status: "completed",
			files: snapshot.files,
			dirs: snapshot.dirs,
			skipped: snapshot.skipped,
			durationMs,
			startedAt: startedAtDate.toISOString(),
			finishedAt: new Date(finishedMs).toISOString(),
		};
	}

	private reconcileSpace(space: HubSpaceRecord, emitEvents: boolean): void {
		const startedMs = Date.now();
		let snapshot: TreeSnapshot | null = null;
		try {
			const rootRealPath = assertCanonicalSpaceRoot(space.rootPath);
			snapshot = buildTreeSnapshot(space, rootRealPath, this.maxHashBytes);
			const existingNodes = this.pathIndex.listIndexedPaths(space.tableId);
			const changes = this.diffSnapshot(space, snapshot, existingNodes, {
				includeRoot: false,
				rootMtime: 0,
				markWatcherEdits: emitEvents,
			});
			if (changes.length === 0) return;
			this.applyWatcherChanges(space, changes, emitEvents);
			this.reconcileChangedAnchors(space, rootRealPath, changes);
		} finally {
			this.telemetry?.onReconcile?.({
				mode: "full",
				durationMs: Math.max(0, Date.now() - startedMs),
				pendingPaths: this.totalPendingPaths(),
			});
			if (snapshot) {
				for (const reason of ["ignored", "symlink", "error"] as const) {
					this.emitSkipped(reason, snapshot.skippedByReason[reason]);
				}
			}
		}
	}

	private applyWatcherChanges(
		space: HubSpaceRecord,
		changes: MirrorChange[],
		emitEvents: boolean,
	): void {
		const writeReports = this.writeReports;
		const prepared =
			emitEvents && writeReports
				? changes.map((change) => {
						if (
							change.kind !== "file" ||
							(change.op !== "created" && change.op !== "modified")
						) {
							return change;
						}
						const matched = writeReports.onWatcherWrite(
							space,
							change.path,
							change.contentHash ?? "",
						);
						if (!matched) return change;
						const { lastWriter: _ignoredLastWriter, ...reported } = change;
						return reported;
					})
				: changes;
		this.pathIndex.applyMirrorChanges(space.tableId, prepared, {
			emitEvents,
		});
	}

	private reconcilePaths(
		space: HubSpaceRecord,
		rootRealPath: string,
		rawCandidatePaths: readonly string[],
		emitEvents: boolean,
	): void {
		const startedMs = Date.now();
		const skippedByReason: Record<SpaceMirrorSkippedReason, number> = {
			ignored: 0,
			symlink: 0,
			error: 0,
		};
		try {
		const candidates = new Set<string>();
		for (const rawPath of rawCandidatePaths) {
			if (typeof rawPath !== "string") continue;
			let normalized: string;
			try {
				normalized = normalizeRelativePath(rawPath);
			} catch {
				skippedByReason.error += 1;
				continue;
			}
			if (normalized === "") continue;
			if (normalized.split("/").includes(".git")) {
				skippedByReason.ignored += 1;
				continue;
			}
			candidates.add(normalized);
		}
		if (candidates.size === 0) return;

		const matcher = new IgnoreMatcher({ ignoreGlobs: space.ignoreGlobs });
		const ancestorDirs = new Set<string>([""]);
		for (const relPath of candidates) {
			let parent = parentRelativePath(relPath);
			while (parent !== null) {
				ancestorDirs.add(parent);
				parent = parentRelativePath(parent);
			}
		}
		const orderedAncestors = [...ancestorDirs].sort((a, b) => {
			const depthDiff = pathDepth(a) - pathDepth(b);
			return depthDiff !== 0 ? depthDiff : comparePaths(a, b);
		});
		const created = new Map<string, MirrorChange>();
		const modified = new Map<string, MirrorChange>();
		const deleted = new Map<string, MirrorChange>();

		const queueDeletedNode = (node: PathIndexNode): void => {
			if (node.path === "" || node.kind === "pending") return;
			deleted.set(node.path, {
				op: "deleted",
				path: node.path,
				kind: node.kind,
				size: node.size,
				mtime: node.mtime,
				contentHash: node.contentHash,
			});
		};
		const queueDeletedWithDescendants = (node: PathIndexNode): void => {
			queueDeletedNode(node);
			if (node.kind !== "dir") return;
			for (const descendant of this.pathIndex.getDescendants(
				space.tableId,
				node.path,
			)) {
				if (descendant.path === node.path || descendant.path === "") continue;
				queueDeletedNode(descendant);
			}
		};
		const queueIndexedDeletion = (
			existing: PathIndexNode | null | undefined,
		): void => {
			if (existing && existing.kind !== "pending") {
				queueDeletedWithDescendants(existing);
			}
		};
		const queueFileState = (relPath: string, absPath: string): void => {
			const existing = this.pathIndex.getNodeByPath(space.tableId, relPath);
			const opened = readRegularFileNoFollow(absPath, this.maxHashBytes);
			if (!opened.ok) {
				if (existing && existing.kind !== "pending") {
					if (existing.kind === "dir") {
						queueDeletedWithDescendants(existing);
					} else {
						queueDeletedNode(existing);
					}
				}
				return;
			}
			const size = opened.size;
			const mtime = opened.mtime;
			const contentHash =
				opened.content !== null ? hashBytes(opened.content) : "";
			if (!existing || existing.kind === "pending" || existing.kind !== "file") {
				created.set(relPath, {
					op: "created",
					path: relPath,
					kind: "file",
					size,
					mtime,
					contentHash,
				});
				return;
			}
			const changed =
				existing.size !== size ||
				existing.contentHash !== contentHash ||
				(contentHash === "" &&
					existing.contentHash === "" &&
					existing.mtime !== mtime) ||
				(isAnchorExtractableFile(relPath) && existing.mtime !== mtime);
			if (changed) {
				modified.set(relPath, {
					op: "modified",
					path: relPath,
					kind: "file",
					size,
					mtime,
					contentHash,
					lastWriter: "unknown",
				});
			}
		};

		const blockedAncestors = new Set<string>();
		const isUnderBlockedAncestor = (relPath: string): boolean => {
			let parent = parentRelativePath(relPath);
			while (parent !== null && parent !== "") {
				if (blockedAncestors.has(parent)) return true;
				parent = parentRelativePath(parent);
			}
			return false;
		};
		for (const dirRelPath of orderedAncestors) {
			if (dirRelPath === "") {
				loadGitignore(rootRealPath, "", matcher);
				continue;
			}
			if (isUnderBlockedAncestor(dirRelPath)) continue;
			const absDir = absolutePathForRelative(rootRealPath, dirRelPath);
			let stat: Stats;
			try {
				stat = lstatSync(absDir);
			} catch (error) {
				if (isMissingPathError(error)) {
					blockedAncestors.add(dirRelPath);
					queueIndexedDeletion(
						this.pathIndex.getNodeByPath(space.tableId, dirRelPath),
					);
				} else {
					skippedByReason.error += 1;
					blockedAncestors.add(dirRelPath);
				}
				continue;
			}
			if (stat.isSymbolicLink()) {
				skippedByReason.symlink += 1;
				blockedAncestors.add(dirRelPath);
				queueIndexedDeletion(
					this.pathIndex.getNodeByPath(space.tableId, dirRelPath),
				);
				continue;
			}
			if (!stat.isDirectory()) {
				blockedAncestors.add(dirRelPath);
				const existing = this.pathIndex.getNodeByPath(
					space.tableId,
					dirRelPath,
				);
				if (existing?.kind === "dir") {
					queueDeletedWithDescendants(existing);
				}
				if (stat.isFile()) {
					if (matcher.isIgnored(dirRelPath, false)) {
						skippedByReason.ignored += 1;
						if (existing && existing.kind === "file") {
							queueDeletedNode(existing);
						}
					} else {
						queueFileState(dirRelPath, absDir);
					}
				}
				continue;
			}
			if (matcher.isIgnored(dirRelPath, true)) {
				skippedByReason.ignored += 1;
				blockedAncestors.add(dirRelPath);
				queueIndexedDeletion(
					this.pathIndex.getNodeByPath(space.tableId, dirRelPath),
				);
				continue;
			}
			loadGitignore(absDir, dirRelPath, matcher);
		}

		const visitedDirs = new Set<string>();
		const walkDirectory = (startRelPath: string, startAbsPath: string): void => {
			const stack: Array<{ abs: string; rel: string }> = [
				{ abs: startAbsPath, rel: startRelPath },
			];
			while (stack.length > 0) {
				const current = stack.pop();
				if (!current) break;
				if (visitedDirs.has(current.rel)) continue;
				visitedDirs.add(current.rel);
				loadGitignore(current.abs, current.rel, matcher);
				let dirents: Dirent[];
				try {
					dirents = readdirSync(current.abs, { withFileTypes: true });
				} catch {
					skippedByReason.error += 1;
					continue;
				}
				dirents.sort((a, b) => comparePaths(a.name, b.name));
				const childDirs: Array<{ abs: string; rel: string }> = [];
				for (const dirent of dirents) {
					const rel =
						current.rel === ""
							? dirent.name
							: `${current.rel}/${dirent.name}`;
					if (rel.split("/").includes(".git")) {
						skippedByReason.ignored += 1;
						continue;
					}
					const abs = join(current.abs, dirent.name);
					let stat: Stats;
					try {
						stat = lstatSync(abs);
					} catch {
						skippedByReason.error += 1;
						continue;
					}
					const isSymlink = stat.isSymbolicLink();
					const isDirectory = !isSymlink && stat.isDirectory();
					if (matcher.isIgnored(rel, isDirectory)) {
						skippedByReason.ignored += 1;
						const existing = this.pathIndex.getNodeByPath(space.tableId, rel);
						if (existing && existing.kind !== "pending") {
							if (existing.kind === "dir") {
								queueDeletedWithDescendants(existing);
							} else {
								queueDeletedNode(existing);
							}
						}
						continue;
					}
					if (isSymlink) {
						skippedByReason.symlink += 1;
						const existing = this.pathIndex.getNodeByPath(space.tableId, rel);
						if (existing && existing.kind !== "pending") {
							if (existing.kind === "dir") {
								queueDeletedWithDescendants(existing);
							} else {
								queueDeletedNode(existing);
							}
						}
						continue;
					}
					if (isDirectory) {
						const existing = this.pathIndex.getNodeByPath(space.tableId, rel);
						if (existing?.kind !== "dir") {
							created.set(rel, {
								op: "created",
								path: rel,
								kind: "dir",
								size: 0,
								mtime: Math.trunc(stat.mtimeMs),
								contentHash: "",
							});
						}
						childDirs.push({ abs, rel });
						continue;
					}
					if (stat.isFile()) {
						queueFileState(rel, abs);
					}
				}
				for (let index = childDirs.length - 1; index >= 0; index -= 1) {
					const child = childDirs[index];
					if (child) stack.push(child);
				}
			}
		};

		for (const relPath of [...candidates].sort(comparePaths)) {
			if (
				blockedAncestors.has(relPath) ||
				isUnderBlockedAncestor(relPath)
			) {
				continue;
			}
			const absPath = absolutePathForRelative(rootRealPath, relPath);
			let stat: Stats | null = null;
			let missing = false;
			try {
				stat = lstatSync(absPath);
			} catch (error) {
				if (isMissingPathError(error)) {
					missing = true;
				} else {
					skippedByReason.error += 1;
					continue;
				}
			}
			let indexed: PathIndexNode | null | undefined;
			const getIndexed = (): PathIndexNode | null => {
				if (indexed === undefined) {
					indexed = this.pathIndex.getNodeByPath(space.tableId, relPath);
				}
				return indexed;
			};
			const isDirectoryForIgnore = stat
				? !stat.isSymbolicLink() && stat.isDirectory()
				: getIndexed()?.kind === "dir";
			if (matcher.isIgnored(relPath, isDirectoryForIgnore)) {
				skippedByReason.ignored += 1;
				const existing = getIndexed();
				if (existing && existing.kind !== "pending") {
					if (existing.kind === "dir") {
						queueDeletedWithDescendants(existing);
					} else {
						queueDeletedNode(existing);
					}
				}
				continue;
			}
			if (missing) {
				const existing = getIndexed();
				if (!existing || existing.kind === "pending") continue;
				queueDeletedWithDescendants(existing);
				continue;
			}
			if (!stat) {
				skippedByReason.error += 1;
				continue;
			}
			if (stat.isSymbolicLink()) {
				skippedByReason.symlink += 1;
				const existing = getIndexed();
				if (existing && existing.kind !== "pending") {
					if (existing.kind === "dir") {
						queueDeletedWithDescendants(existing);
					} else {
						queueDeletedNode(existing);
					}
				}
				continue;
			}
			if (stat.isFile()) {
				queueFileState(relPath, absPath);
				continue;
			}
			if (stat.isDirectory()) {
				const existing = getIndexed();
				if (existing?.kind !== "dir") {
					created.set(relPath, {
						op: "created",
						path: relPath,
						kind: "dir",
						size: 0,
						mtime: Math.trunc(stat.mtimeMs),
						contentHash: "",
					});
					walkDirectory(relPath, absPath);
				}
			}
		}

		const paired = pairMovedFileChanges(
			[...deleted.values()],
			[...created.values()],
		);
		const deletedSorted = [...paired.deleted].sort((a, b) => {
			const depthDiff = pathDepth(b.path) - pathDepth(a.path);
			return depthDiff !== 0 ? depthDiff : comparePaths(a.path, b.path);
		});
		const createdSorted = [...paired.created].sort((a, b) => {
			const depthDiff = pathDepth(a.path) - pathDepth(b.path);
			return depthDiff !== 0 ? depthDiff : comparePaths(a.path, b.path);
		});
		const modifiedSorted = [...modified.values()].sort((a, b) =>
			comparePaths(a.path, b.path),
		);
		const changes: MirrorChange[] = [
			...paired.moved,
			...deletedSorted,
			...createdSorted,
			...modifiedSorted,
		];
		if (changes.length === 0) return;
		this.applyWatcherChanges(space, changes, emitEvents);
		this.reconcileChangedAnchors(space, rootRealPath, changes);
		} finally {
			this.telemetry?.onReconcile?.({
				mode: "incremental",
				durationMs: Math.max(0, Date.now() - startedMs),
				pendingPaths: this.totalPendingPaths(),
			});
			for (const reason of ["ignored", "symlink", "error"] as const) {
				this.emitSkipped(reason, skippedByReason[reason]);
			}
		}
	}

	private reconcileChangedAnchors(
		space: HubSpaceRecord,
		rootRealPath: string,
		changes: readonly MirrorChange[],
	): void {
		if (!this.occupancy) return;
		const seen = new Set<string>();
		for (const change of changes) {
			if (change.kind !== "file") continue;
			if (change.op !== "created" && change.op !== "modified") continue;
			if (seen.has(change.path)) continue;
			seen.add(change.path);
			this.reconcileAnchorFile(space, rootRealPath, change.path);
		}
	}

	private reconcileAnchorFile(
		space: HubSpaceRecord,
		rootRealPath: string,
		relPath: string,
		options?: { nowIso?: string },
	): void {
		const occupancy = this.occupancy;
		if (!occupancy) return;
		if (!isAnchorExtractableFile(relPath)) return;
		const claimOptions =
			options?.nowIso !== undefined ? { nowIso: options.nowIso } : undefined;
		if (
			occupancy.hasActiveAnchorClaims &&
			!occupancy.hasActiveAnchorClaims(space, relPath, claimOptions)
		) {
			return;
		}
		const absPath = absolutePathForRelative(rootRealPath, relPath);
		try {
			const opened = readRegularFileNoFollow(absPath, this.maxHashBytes);
			if (!opened.ok || opened.content === null) return;
			const anchors = extractAnchorsFromContent(
				relPath,
				opened.content.toString("utf8"),
			);
			if (claimOptions) {
				occupancy.reconcileAnchors(space, relPath, anchors, claimOptions);
			} else {
				occupancy.reconcileAnchors(space, relPath, anchors);
			}
		} catch {
			// A transient missing/unreadable file is retried on the next event.
		}
	}

	private reconcileReportedAnchorPath(
		space: HubSpaceRecord,
		rawRelPath: string,
		options?: { nowIso?: string },
	): void {
		if (!this.occupancy) return;
		let relPath: string;
		try {
			relPath = normalizeRelativePath(rawRelPath);
			if (relPath === "") return;
			const rootRealPath = assertCanonicalSpaceRoot(space.rootPath);
			this.reconcileAnchorFile(space, rootRealPath, relPath, options);
		} catch {
			// Hook-reported anchor reconciliation is best effort.
		}
	}

	private diffSnapshot(
		_space: HubSpaceRecord,
		snapshot: TreeSnapshot,
		existingNodes: readonly {
			path: string;
			kind: "dir" | "file" | "pending";
			size: number;
			mtime: number;
			contentHash: string;
		}[],
		options: {
			includeRoot: boolean;
			rootMtime: number;
			markWatcherEdits?: boolean;
		},
	): MirrorChange[] {
		const existingByPath = new Map(existingNodes.map((node) => [node.path, node]));
		const created: MirrorChange[] = [];
		const modified: MirrorChange[] = [];
		const deleted: MirrorChange[] = [];

		for (const entry of snapshot.entries.values()) {
			const existing = existingByPath.get(entry.path);
			if (!existing || existing.kind === "pending") {
				created.push({
					op: "created",
					path: entry.path,
					kind: entry.kind,
					size: entry.size,
					mtime: entry.mtime,
					contentHash: entry.contentHash,
				});
				continue;
			}
			if (existing.kind !== entry.kind) {
				created.push({
					op: "created",
					path: entry.path,
					kind: entry.kind,
					size: entry.size,
					mtime: entry.mtime,
					contentHash: entry.contentHash,
				});
				continue;
			}
			if (entry.kind === "file") {
				const changed =
					existing.size !== entry.size ||
					existing.contentHash !== entry.contentHash ||
					(entry.contentHash === "" &&
						existing.contentHash === "" &&
						existing.mtime !== entry.mtime) ||
					(isAnchorExtractableFile(entry.path) &&
						existing.mtime !== entry.mtime);
				if (changed) {
					modified.push({
						op: "modified",
						path: entry.path,
						kind: entry.kind,
						size: entry.size,
						mtime: entry.mtime,
						contentHash: entry.contentHash,
						...(options.markWatcherEdits
							? { lastWriter: "unknown" }
							: {}),
					});
				}
			}
		}

		for (const existing of existingNodes) {
			if (existing.path === "") continue;
			if (existing.kind === "pending") continue;
			if (snapshot.entries.has(existing.path)) continue;
			deleted.push({
				op: "deleted",
				path: existing.path,
				kind: existing.kind,
				size: existing.size,
				mtime: existing.mtime,
				contentHash: existing.contentHash,
			});
		}

		const paired = pairMovedFileChanges(deleted, created);
		const deletedSorted = [...paired.deleted].sort((a, b) => {
			const depthDiff = pathDepth(b.path) - pathDepth(a.path);
			return depthDiff !== 0 ? depthDiff : comparePaths(a.path, b.path);
		});
		const createdSorted = [...paired.created].sort((a, b) => {
			const depthDiff = pathDepth(a.path) - pathDepth(b.path);
			return depthDiff !== 0 ? depthDiff : comparePaths(a.path, b.path);
		});
		const modifiedSorted = [...modified].sort((a, b) =>
			comparePaths(a.path, b.path),
		);
		const changes: MirrorChange[] = [
			...paired.moved,
			...deletedSorted,
			...createdSorted,
			...modifiedSorted,
		];
		if (options.includeRoot) {
			changes.unshift({
				op: "modified",
				path: "",
				kind: "dir",
				size: 0,
				mtime: options.rootMtime,
				contentHash: "",
			});
		}
		return changes;
	}

	private findWatcher(spaceKey: string): WatchedSpace | null {
		const direct = this.watchers.get(spaceKey);
		if (direct) return direct;
		for (const state of this.watchers.values()) {
			if (
				state.space.identifier === spaceKey ||
				state.space.tableId === spaceKey
			) {
				return state;
			}
		}
		return null;
	}

	private createSharedOsWatcher(rootRealPath: string): SharedOsWatcher {
		const shared: SharedOsWatcher = {
			rootRealPath,
			watcher: null as unknown as FSWatcher,
			spaces: new Set<string>(),
			dead: false,
			recoveryAttempt: 0,
			recoveryTimer: undefined,
		};
		this.attachSharedWatcher(shared);
		this.osWatchers.set(rootRealPath, shared);
		return shared;
	}

	private attachSharedWatcher(shared: SharedOsWatcher): void {
		const watcher = watch(
			shared.rootRealPath,
			{ recursive: true },
			(_eventType, filename) => {
				this.handleSharedWatcherEvent(shared, filename);
			},
		);
		shared.watcher = watcher;
		watcher.on("error", (error) => {
			if (shared.watcher !== watcher) return;
			this.handleSharedWatcherError(shared, error);
		});
		shared.dead = false;
	}

	private handleSharedWatcherError(
		shared: SharedOsWatcher,
		error: unknown,
	): void {
		if (this.osWatchers.get(shared.rootRealPath) !== shared) return;
		this.watcherErrorCount += 1;
		this.telemetry?.onWatcherError?.(error, {
			rootRealPath: shared.rootRealPath,
		});
		if (shared.dead) return;
		shared.dead = true;
		try {
			shared.watcher.close();
		} catch {
			// The failed watcher may already be closed.
		}
		this.scheduleSharedWatcherRecovery(shared);
	}

	private scheduleSharedWatcherRecovery(shared: SharedOsWatcher): void {
		if (shared.recoveryTimer !== undefined) return;
		if (shared.recoveryAttempt >= MAX_WATCHER_RECOVERY_ATTEMPTS) return;
		const delayMs = Math.min(
			WATCHER_RECOVERY_MAX_MS,
			WATCHER_RECOVERY_BASE_MS * 2 ** shared.recoveryAttempt,
		);
		shared.recoveryAttempt += 1;
		const attempt = shared.recoveryAttempt;
		shared.recoveryTimer = setTimeout(() => {
			shared.recoveryTimer = undefined;
			if (this.osWatchers.get(shared.rootRealPath) !== shared) return;
			try {
				this.attachSharedWatcher(shared);
				shared.recoveryAttempt = 0;
				this.watcherRecoveryCount += 1;
				this.telemetry?.onWatcherRecovery?.({
					rootRealPath: shared.rootRealPath,
					attempt,
					success: true,
				});
				// Recover edits missed while the OS watcher was dead.
				for (const spaceId of shared.spaces) {
					const state = this.watchers.get(spaceId);
					if (!state || state.osRoot !== shared.rootRealPath) continue;
					state.needsFullReconcile = true;
					this.scheduleWatchedFlush(state);
				}
			} catch (recoveryError) {
				shared.dead = true;
				this.telemetry?.onWatcherRecovery?.({
					rootRealPath: shared.rootRealPath,
					attempt,
					success: false,
					error: recoveryError,
				});
				if (shared.recoveryAttempt < MAX_WATCHER_RECOVERY_ATTEMPTS) {
					this.scheduleSharedWatcherRecovery(shared);
				}
			}
		}, delayMs);
	}

	private closeSharedOsWatcher(shared: SharedOsWatcher): void {
		if (shared.recoveryTimer !== undefined) {
			clearTimeout(shared.recoveryTimer);
			shared.recoveryTimer = undefined;
		}
		shared.dead = true;
		try {
			shared.watcher.close();
		} catch {
			// Already closed.
		}
	}

	private handleSharedWatcherEvent(
		shared: SharedOsWatcher,
		filename: string | Buffer | null,
	): void {
		if (this.osWatchers.get(shared.rootRealPath) !== shared) return;
		if (shared.dead) return;
		const attachedIds = [...shared.spaces];
		if (attachedIds.length === 0) return;
		if (!filename) {
			for (const spaceId of attachedIds) {
				const state = this.watchers.get(spaceId);
				if (
					!state ||
					state.osRoot !== shared.rootRealPath ||
					!shared.spaces.has(spaceId)
				) {
					continue;
				}
				state.needsFullReconcile = true;
				this.scheduleWatchedFlush(state);
				this.emitPendingPaths();
			}
			return;
		}
		const rawFilename =
			typeof filename === "string"
				? filename
				: filename.toString("utf8");
		const absPath = isAbsolutePathString(rawFilename)
			? rawFilename
			: join(shared.rootRealPath, rawFilename);
		for (const spaceId of attachedIds) {
			const state = this.watchers.get(spaceId);
			if (
				!state ||
				state.osRoot !== shared.rootRealPath ||
				!shared.spaces.has(spaceId)
			) {
				continue;
			}
			if (!isWithin(state.rootRealPath, absPath)) continue;
			let relPath: string;
			try {
				relPath = normalizeRelativePath(
					relativeFromRoot(state.rootRealPath, absPath),
				);
			} catch {
				continue;
			}
			if (relPath === "") {
				state.needsFullReconcile = true;
				this.scheduleWatchedFlush(state);
				this.emitPendingPaths();
				continue;
			}
			if (relPath.split("/").includes(".git")) continue;
			if (baseNameOf(relPath) === ".gitignore") {
				state.needsFullReconcile = true;
			} else {
				state.pendingPaths.add(relPath);
			}
			this.scheduleWatchedFlush(state);
			this.emitPendingPaths();
		}
	}

	private absorbChildWatchers(
		targetShared: SharedOsWatcher,
		rootRealPath: string,
	): void {
		for (const [childRoot, childShared] of [...this.osWatchers.entries()]) {
			if (childShared === targetShared) continue;
			if (!isWithin(rootRealPath, childRoot) || childRoot === rootRealPath) {
				continue;
			}
			for (const childSpaceId of childShared.spaces) {
				targetShared.spaces.add(childSpaceId);
				const childState = this.watchers.get(childSpaceId);
				if (childState) childState.osRoot = targetShared.rootRealPath;
			}
			this.closeSharedOsWatcher(childShared);
			this.osWatchers.delete(childRoot);
		}
	}

	startWatching(
		spaceKey: string,
		options: { reconcile?: boolean } = {},
	): void {
		const space = this.pathIndex.requireSpace(spaceKey);
		const existing = this.findWatcher(space.identifier);
		if (existing) {
			this.stopWatching(existing.space.identifier);
		}
		const rootRealPath = assertCanonicalSpaceRoot(space.rootPath);
		const state: WatchedSpace = {
			space,
			rootRealPath,
			osRoot: "",
			timer: undefined,
			pendingPaths: new Set<string>(),
			needsFullReconcile: false,
		};
		let shared = this.osWatchers.get(rootRealPath) ?? null;
		if (!shared) {
			for (const candidate of this.osWatchers.values()) {
				if (!isWithin(candidate.rootRealPath, rootRealPath)) continue;
				if (
					!shared ||
					candidate.rootRealPath.length >
						shared.rootRealPath.length
				) {
					shared = candidate;
				}
			}
		}
		if (shared) {
			shared.spaces.add(space.identifier);
			state.osRoot = shared.rootRealPath;
			this.absorbChildWatchers(shared, rootRealPath);
		} else {
			shared = this.createSharedOsWatcher(rootRealPath);
			shared.spaces.add(space.identifier);
			state.osRoot = rootRealPath;
			this.absorbChildWatchers(shared, rootRealPath);
		}
		this.watchers.set(space.identifier, state);
		this.emitPendingPaths();
		if (options.reconcile === true) {
			try {
				this.reconcileSpace(space, true);
			} catch (error) {
				this.stopWatching(space.identifier);
				throw error;
			}
		}
	}

	/**
	 * Refreshes the settings snapshot of an actively watched space and runs a
	 * full reconcile so changed `ignoreGlobs`, `mode`, or `requireLease` take
	 * effect immediately. No-op when the space is not watched.
	 */
	updateWatchedSpace(spaceKey: string): void {
		const state = this.findWatcher(spaceKey);
		if (!state) return;
		const space = this.pathIndex.requireSpace(spaceKey);
		state.space = space;
		if (state.timer !== undefined) {
			clearTimeout(state.timer);
			state.timer = undefined;
		}
		state.pendingPaths.clear();
		state.needsFullReconcile = false;
		this.emitPendingPaths();
		this.reconcileSpace(space, true);
	}

	private scheduleWatchedFlush(state: WatchedSpace): void {
		if (state.timer !== undefined) clearTimeout(state.timer);
		state.timer = setTimeout(() => {
			state.timer = undefined;
			if (this.watchers.get(state.space.identifier) !== state) return;
			const pendingPaths = [...state.pendingPaths];
			const needsFullReconcile = state.needsFullReconcile;
			state.pendingPaths.clear();
			state.needsFullReconcile = false;
			this.emitPendingPaths();
			try {
				if (needsFullReconcile) {
					this.reconcileSpace(state.space, true);
				} else if (pendingPaths.length > 0) {
					const verifiedRoot = assertCanonicalSpaceRoot(state.space.rootPath);
					this.reconcilePaths(
						state.space,
						verifiedRoot,
						pendingPaths,
						true,
					);
				}
			} catch {
				// A transient filesystem change during reconciliation is left for
				// the next event; direct calls still surface errors.
			}
		}, this.debounceMs);
	}

	stopWatching(spaceKey: string): void {
		const state = this.findWatcher(spaceKey);
		if (!state) return;
		if (state.timer !== undefined) {
			clearTimeout(state.timer);
			state.timer = undefined;
		}
		const shared = this.osWatchers.get(state.osRoot);
		this.watchers.delete(state.space.identifier);
		this.emitPendingPaths();
		if (!shared) return;
		const wasOwnerRoot = shared.rootRealPath === state.rootRealPath;
		shared.spaces.delete(state.space.identifier);
		if (!wasOwnerRoot) return;
		this.closeSharedOsWatcher(shared);
		this.osWatchers.delete(shared.rootRealPath);
		if (shared.spaces.size === 0) return;

		const remainingStates: WatchedSpace[] = [];
		for (const spaceId of shared.spaces) {
			const remaining = this.watchers.get(spaceId);
			if (remaining) remainingStates.push(remaining);
		}
		shared.spaces.clear();
		for (const remaining of remainingStates) remaining.osRoot = "";
		remainingStates.sort((left, right) => {
			const lengthDiff =
				left.rootRealPath.length - right.rootRealPath.length;
			return lengthDiff !== 0
				? lengthDiff
				: comparePaths(left.rootRealPath, right.rootRealPath);
		});
		const rebuiltWatchers = new Set<SharedOsWatcher>();
		for (const remaining of remainingStates) {
			let covering: SharedOsWatcher | null = null;
			for (const candidate of rebuiltWatchers) {
				if (!isWithin(candidate.rootRealPath, remaining.rootRealPath)) {
					continue;
				}
				if (
					!covering ||
					candidate.rootRealPath.length >
						covering.rootRealPath.length
				) {
					covering = candidate;
				}
			}
			if (covering) {
				covering.spaces.add(remaining.space.identifier);
				remaining.osRoot = covering.rootRealPath;
				continue;
			}
			const created = this.createSharedOsWatcher(remaining.rootRealPath);
			created.spaces.add(remaining.space.identifier);
			remaining.osRoot = remaining.rootRealPath;
			rebuiltWatchers.add(created);
		}
	}

	getWatcherStats(): WatcherStats {
		const watchedSpaces = this.watchers.size;
		const activeOsWatchers = this.osWatchers.size;
		let deadOsWatchers = 0;
		for (const shared of this.osWatchers.values()) {
			if (shared.dead) deadOsWatchers += 1;
		}
		return {
			watchedSpaces,
			activeOsWatchers,
			reusedWatchers: Math.max(0, watchedSpaces - activeOsWatchers),
			watcherErrors: this.watcherErrorCount,
			watcherRecoveries: this.watcherRecoveryCount,
			deadOsWatchers,
		};
	}

	flush(spaceKey: string): void {
		const state = this.findWatcher(spaceKey);
		if (state) {
			if (state.timer !== undefined) {
				clearTimeout(state.timer);
				state.timer = undefined;
			}
			const pendingPaths = [...state.pendingPaths];
			const needsFullReconcile = state.needsFullReconcile;
			state.pendingPaths.clear();
			state.needsFullReconcile = false;
			this.emitPendingPaths();
			if (needsFullReconcile || pendingPaths.length === 0) {
				this.reconcileSpace(state.space, true);
			} else {
				this.reconcilePaths(
					state.space,
					state.rootRealPath,
					pendingPaths,
					true,
				);
			}
			return;
		}
		const space = this.pathIndex.requireSpace(spaceKey);
		this.reconcileSpace(space, true);
	}

	close(): void {
		for (const state of this.watchers.values()) {
			if (state.timer !== undefined) {
				clearTimeout(state.timer);
				state.timer = undefined;
			}
			state.pendingPaths.clear();
			state.needsFullReconcile = false;
		}
		this.watchers.clear();
		for (const shared of this.osWatchers.values()) {
			this.closeSharedOsWatcher(shared);
			shared.spaces.clear();
		}
		this.osWatchers.clear();
		this.telemetry?.onPendingPaths?.(0);
		this.writeReports?.clearPendingTimers();
		this.detachAnchorReconciler?.();
		this.detachAnchorReconciler = undefined;
	}

	dispose(): void {
		this.close();
	}
}
