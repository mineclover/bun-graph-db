/**
 * Portable path normalization helpers for the agent hub. Paths are relative to
 * a registered space root, use `/` separators, contain no `.` or `..`
 * segments, and represent the root as `""`. No Node built-ins are used so
 * embedded and worker bundles can carry this module.
 */

/** A path would resolve outside the space root. */
export class PathOutsideSpaceError extends Error {
	readonly code = "PATH_OUTSIDE_SPACE" as const;
	readonly statusCode = 400;

	constructor(message = "Path is outside the space") {
		super(message);
		this.name = "PathOutsideSpaceError";
	}
}

/** Invalid hub input that is rejected before any state changes. */
export class HubValidationError extends Error {
	readonly code = "VALIDATION_ERROR" as const;
	readonly statusCode = 400;

	constructor(message: string) {
		super(message);
		this.name = "HubValidationError";
	}
}

function requireString(value: unknown, field: string): string {
	if (typeof value !== "string") {
		throw new HubValidationError(`${field} must be a string`);
	}
	return value;
}

function assertNoNullBytes(value: string, field: string): void {
	if (value.includes("\0")) {
		throw new HubValidationError(`${field} must not contain null bytes`);
	}
}

function isAbsoluteUnified(unified: string): boolean {
	return unified.startsWith("/") || /^[A-Za-z]:\//.test(unified);
}

function hasWindowsDrivePrefix(unified: string): boolean {
	return /^[A-Za-z]:/.test(unified);
}

/**
 * Rejects leading/trailing whitespace when trimming it would reveal an
 * absolute path or an escape past the space root. Literal relative names keep
 * their outer spaces so indexed files remain addressable.
 */
function assertNoWhitespaceWrappedEscape(raw: string): void {
	const trimmed = raw.trim();
	if (trimmed === raw || trimmed.length === 0) return;
	const trimmedUnified = trimmed.replace(/\\/g, "/");
	if (
		isAbsoluteUnified(trimmedUnified) ||
		hasWindowsDrivePrefix(trimmedUnified)
	) {
		throw new PathOutsideSpaceError(
			`Path must be relative to the space: '${raw}'`,
		);
	}
	let depth = 0;
	for (const part of trimmedUnified.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (depth === 0) {
				throw new PathOutsideSpaceError(
					`Path escapes the space root: '${raw}'`,
				);
			}
			depth -= 1;
			continue;
		}
		depth += 1;
	}
}

/**
 * Normalizes a space-relative path. Backslashes become `/`, repeated and
 * trailing separators collapse, `.` and `..` are resolved, and escapes past
 * the space root are rejected.
 */
export function normalizeRelativePath(raw: string): string {
	const value = requireString(raw, "path");
	assertNoNullBytes(value, "path");
	assertNoWhitespaceWrappedEscape(value);
	const unified = value.replace(/\\/g, "/");
	if (isAbsoluteUnified(unified) || hasWindowsDrivePrefix(unified)) {
		throw new PathOutsideSpaceError(`Path must be relative to the space: '${raw}'`);
	}
	const segments: string[] = [];
	for (const part of unified.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			if (segments.length === 0) {
				throw new PathOutsideSpaceError(`Path escapes the space root: '${raw}'`);
			}
			segments.pop();
			continue;
		}
		segments.push(part);
	}
	return segments.join("/");
}

/** Joins a relative base directory and child, rejecting escapes and absolutes. */
export function joinRelativePath(base: string, child: string): string {
	const normalizedBase = normalizeRelativePath(base);
	const childValue = requireString(child, "path");
	assertNoNullBytes(childValue, "path");
	assertNoWhitespaceWrappedEscape(childValue);
	const unified = childValue.replace(/\\/g, "/");
	if (isAbsoluteUnified(unified) || hasWindowsDrivePrefix(unified)) {
		throw new PathOutsideSpaceError(`Path must be relative to the space: '${child}'`);
	}
	if (normalizedBase === "") return normalizeRelativePath(unified);
	if (unified === "") return normalizedBase;
	return normalizeRelativePath(`${normalizedBase}/${unified}`);
}

/** Parent directory of a normalized relative path; `null` for the root. */
export function parentRelativePath(relPath: string): string | null {
	const normalized = normalizeRelativePath(relPath);
	if (normalized === "") return null;
	const slash = normalized.lastIndexOf("/");
	return slash < 0 ? "" : normalized.slice(0, slash);
}

/** Last path segment; `""` for the root. */
export function baseNameOf(relPath: string): string {
	const normalized = normalizeRelativePath(relPath);
	if (normalized === "") return "";
	const slash = normalized.lastIndexOf("/");
	return slash < 0 ? normalized : normalized.slice(slash + 1);
}

/** Number of segments; the root has depth zero. */
export function pathDepth(relPath: string): number {
	const normalized = normalizeRelativePath(relPath);
	if (normalized === "") return 0;
	return normalized.split("/").length;
}

/** Whether `target` is `ancestor` itself or below it on a separator boundary. */
export function isDescendantOrSelf(ancestor: string, target: string): boolean {
	const normalizedAncestor = normalizeRelativePath(ancestor);
	const normalizedTarget = normalizeRelativePath(target);
	if (normalizedAncestor === "") return true;
	if (normalizedTarget === normalizedAncestor) return true;
	return normalizedTarget.startsWith(`${normalizedAncestor}/`);
}

/**
 * Returns a half-open `[lower, upper)` UTF-8 / SQLite `BINARY` range matching
 * every strict descendant path under `relPath` on a `/` boundary. Because `'/'`
 * (`0x2f`) is immediately followed by `'0'` (`0x30`), the range is exact,
 * case-sensitive, wildcard-free, and B-tree indexable.
 */
export function subtreePathRange(relPath: string): {
	lower: string;
	upper: string;
} {
	const normalized = normalizeRelativePath(relPath);
	if (normalized === "") return { lower: "", upper: "" };
	return { lower: `${normalized}/`, upper: `${normalized}0` };
}

/** Escapes `LIKE` wildcards for SQLite `LIKE ? ESCAPE '\'`. */
export function escapeSqlLike(value: string): string {
	return value
		.replace(/\\/g, "\\\\")
		.replace(/%/g, "\\%")
		.replace(/_/g, "\\_");
}

/** Whether a raw path string is absolute on POSIX or Windows. */
export function isAbsolutePathString(raw: string): boolean {
	if (typeof raw !== "string" || raw.length === 0) return false;
	const unified = raw.replace(/\\/g, "/");
	return isAbsoluteUnified(unified);
}

interface ParsedAbsolutePath {
	prefix: string;
	segments: string[];
	caseInsensitive: boolean;
}

function parseAbsolutePath(raw: string, field: string): ParsedAbsolutePath {
	const value = requireString(raw, field);
	assertNoNullBytes(value, field);
	const unified = value.replace(/\\/g, "/");
	const driveMatch = /^([A-Za-z]):(\/.*)?$/.exec(unified);
	let prefix: string;
	let rest: string;
	let caseInsensitive = false;
	if (driveMatch) {
		if (driveMatch[2] === undefined) {
			throw new PathOutsideSpaceError(
				`${field} must be an absolute path: '${raw}'`,
			);
		}
		prefix = `${driveMatch[1]?.toUpperCase() ?? ""}:`;
		rest = unified.slice(2);
		caseInsensitive = true;
	} else if (unified.startsWith("//")) {
		const uncMatch = /^\/\/([^/]+)\/([^/]+)(\/.*)?$/.exec(unified);
		if (!uncMatch) {
			throw new PathOutsideSpaceError(
				`${field} must be an absolute path: '${raw}'`,
			);
		}
		prefix = `//${uncMatch[1] ?? ""}/${uncMatch[2] ?? ""}`;
		rest = uncMatch[3] ?? "";
		caseInsensitive = true;
	} else if (unified.startsWith("/")) {
		prefix = "/";
		rest = unified;
	} else {
		throw new PathOutsideSpaceError(`${field} must be an absolute path: '${raw}'`);
	}
	const segments: string[] = [];
	for (const part of rest.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") {
			segments.pop();
			continue;
		}
		segments.push(part);
	}
	return { prefix, segments, caseInsensitive };
}

function formatAbsolutePath(parsed: ParsedAbsolutePath): string {
	if (parsed.prefix === "/") {
		return `/${parsed.segments.join("/")}`;
	}
	if (parsed.prefix.startsWith("//")) {
		return parsed.segments.length === 0
			? parsed.prefix
			: `${parsed.prefix}/${parsed.segments.join("/")}`;
	}
	return `${parsed.prefix}/${parsed.segments.join("/")}`;
}

/**
 * Lexically checks that `candidateAbs` is inside `rootPath` and returns its
 * space-relative path. Sibling prefixes such as `/tmp/root2` do not match
 * `/tmp/root`; escapes throw {@link PathOutsideSpaceError}.
 */
export function relativeFromRoot(rootPath: string, candidateAbs: string): string {
	const root = parseAbsolutePath(rootPath, "rootPath");
	const candidate = parseAbsolutePath(candidateAbs, "path");
	const rootPrefixKey = root.prefix.startsWith("//")
		? root.prefix.toLowerCase()
		: root.prefix;
	const candidatePrefixKey = candidate.prefix.startsWith("//")
		? candidate.prefix.toLowerCase()
		: candidate.prefix;
	if (rootPrefixKey !== candidatePrefixKey) {
		throw new PathOutsideSpaceError(
			`Path '${candidateAbs}' is outside space root '${rootPath}'`,
		);
	}
	if (candidate.segments.length < root.segments.length) {
		throw new PathOutsideSpaceError(
			`Path '${candidateAbs}' is outside space root '${rootPath}'`,
		);
	}
	const caseInsensitive = root.caseInsensitive || candidate.caseInsensitive;
	for (let i = 0; i < root.segments.length; i += 1) {
		const rootSegment = root.segments[i] ?? "";
		const candidateSegment = candidate.segments[i] ?? "";
		if (
			(caseInsensitive
				? rootSegment.toLowerCase()
				: rootSegment) !==
			(caseInsensitive
				? candidateSegment.toLowerCase()
				: candidateSegment)
		) {
			throw new PathOutsideSpaceError(
				`Path '${candidateAbs}' is outside space root '${rootPath}'`,
			);
		}
	}
	return candidate.segments.slice(root.segments.length).join("/");
}

/** Lexically normalizes an absolute path for comparisons and equality checks. */
export function normalizeAbsolutePathForComparison(raw: string, field = "path"): string {
	const parsed = parseAbsolutePath(raw, field);
	if (!parsed.caseInsensitive) return formatAbsolutePath(parsed);
	const prefix = parsed.prefix.startsWith("//")
		? parsed.prefix.toLowerCase()
		: parsed.prefix;
	return formatAbsolutePath({
		...parsed,
		prefix,
		segments: parsed.segments.map((segment) => segment.toLowerCase()),
	});
}
