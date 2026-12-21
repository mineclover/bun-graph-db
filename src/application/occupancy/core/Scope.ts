/**
 * @packageDocumentation
 * Portable occupancy protocol v1 resource scopes and the single overlap and
 * coverage engine. This module is pure data and pure functions so the same
 * rules run in Node, browsers, and embedded workers; adapters normalize their
 * resource addresses at the boundary and store only canonical scopes.
 */

export type ScopeDepth = "self" | "subtree";
export type ScopeFacets = readonly string[] | "*";

/** Facet wildcard meaning every facet of the resource. */
export const WILDCARD_FACET = "*" as const;
/** Table-root membership facet covering row creation and deletion. */
export const TABLE_ROWS_FACET = "rows" as const;

export interface Scope {
	readonly space: string;
	readonly path: readonly string[];
	readonly depth: ScopeDepth;
	readonly facets: ScopeFacets;
}

export interface ScopeInput {
	readonly space: string;
	readonly path?: readonly string[];
	readonly depth?: ScopeDepth;
	readonly facets?: ScopeFacets;
}

/** Rejected scope input; `code` carries the protocol `VALIDATION_ERROR` code. */
export class ScopeValidationError extends RangeError {
	readonly code = "VALIDATION_ERROR" as const;

	constructor(message: string) {
		super(message);
		this.name = "ScopeValidationError";
	}
}

function isWildcardFacets(facets: ScopeFacets): boolean {
	if (facets === WILDCARD_FACET) {
		return true;
	}
	return (
		Array.isArray(facets) &&
		(facets as readonly string[]).includes(WILDCARD_FACET)
	);
}

function facetList(facets: ScopeFacets): readonly string[] {
	return facets === WILDCARD_FACET ? [] : facets;
}

function uniqueSorted(facets: readonly string[]): string[] {
	return [...new Set(facets)].sort();
}

function validateSpace(space: unknown): string {
	if (typeof space !== "string" || space.trim().length === 0) {
		throw new ScopeValidationError(
			"Scope space must be a non-empty string",
		);
	}
	return space;
}

function normalizePath(path: unknown): readonly string[] {
	if (path === undefined) {
		return [];
	}
	if (!Array.isArray(path)) {
		throw new ScopeValidationError(
			"Scope path must be an array of path segments",
		);
	}
	const normalized: string[] = [];
	for (const raw of path as readonly unknown[]) {
		if (typeof raw !== "string") {
			throw new ScopeValidationError(
				"Scope path segments must be strings",
			);
		}
		if (raw.length === 0) {
			throw new ScopeValidationError(
				"Scope path segments must not be empty",
			);
		}
		if (raw === "." || raw === "..") {
			throw new ScopeValidationError(
				`Scope path segment must not be '${raw}'`,
			);
		}
		if (raw.includes("/")) {
			throw new ScopeValidationError(
				`Scope path segment must not contain '/': ${JSON.stringify(raw)}`,
			);
		}
		if (raw.includes("\0")) {
			throw new ScopeValidationError(
				"Scope path segment must not contain NUL",
			);
		}
		normalized.push(raw);
	}
	return normalized;
}

/**
 * Canonicalizes a facet list: trims each name, rejects empty names and an
 * empty list, removes duplicates, sorts, and collapses any list containing the
 * wildcard facet to the scalar `"*"`. Omitting facets means the wildcard.
 */
export function normalizeFacets(facets?: ScopeFacets): ScopeFacets {
	if (facets === undefined) {
		return WILDCARD_FACET;
	}
	if (facets === WILDCARD_FACET) {
		return WILDCARD_FACET;
	}
	if (!Array.isArray(facets)) {
		throw new ScopeValidationError(
			"Scope facets must be a facet list or '*'",
		);
	}
	const cleaned = new Set<string>();
	let wildcard = false;
	for (const raw of facets as readonly unknown[]) {
		if (typeof raw !== "string") {
			throw new ScopeValidationError(
				"Scope facets must be strings",
			);
		}
		const trimmed = raw.trim();
		if (trimmed.length === 0) {
			throw new ScopeValidationError(
				"Scope facet names must not be empty",
			);
		}
		if (trimmed === WILDCARD_FACET) {
			wildcard = true;
		} else {
			cleaned.add(trimmed);
		}
	}
	if (cleaned.size === 0 && !wildcard) {
		throw new ScopeValidationError(
			"Scope facets must not be empty",
		);
	}
	if (wildcard) {
		return WILDCARD_FACET;
	}
	return [...cleaned].sort();
}

/**
 * Validates and canonicalizes a scope according to protocol v1 invariants.
 * Path segments are exact and must not be empty, `.`, `..`, contain `/`, or
 * contain NUL. `depth` defaults to `self`; facets default to the wildcard.
 * A `subtree` scope accepts only the scalar `"*"` (or omitted) facets: an
 * explicit facet list is rejected with `VALIDATION_ERROR`.
 */
export function normalizeScope(input: ScopeInput): Scope {
	if (input === null || typeof input !== "object") {
		throw new ScopeValidationError("Scope must be an object");
	}
	const space = validateSpace(input.space);
	const path = normalizePath(input.path);
	const depth = input.depth === undefined ? "self" : input.depth;
	if (depth !== "self" && depth !== "subtree") {
		throw new ScopeValidationError(
			"Scope depth must be 'self' or 'subtree'",
		);
	}
	let facets: ScopeFacets;
	if (depth === "subtree") {
		if (input.facets === undefined || input.facets === WILDCARD_FACET) {
			facets = WILDCARD_FACET;
		} else if (Array.isArray(input.facets)) {
			throw new ScopeValidationError(
				"Scope facets must be '*' when depth is 'subtree'; explicit facet lists are not allowed",
			);
		} else {
			throw new ScopeValidationError(
				"Scope facets must be a facet list or '*'",
			);
		}
	} else {
		facets = normalizeFacets(input.facets);
	}
	return { space, path, depth, facets };
}

/** Segment-wise prefix check; equality counts as a prefix. */
export function isPrefix(
	prefix: readonly string[],
	path: readonly string[],
): boolean {
	if (prefix.length > path.length) {
		return false;
	}
	for (let index = 0; index < prefix.length; index += 1) {
		if (prefix[index] !== path[index]) {
			return false;
		}
	}
	return true;
}

/** Whether two facet sets share at least one facet; `"*"` intersects all. */
export function intersectsFacets(a: ScopeFacets, b: ScopeFacets): boolean {
	if (isWildcardFacets(a) || isWildcardFacets(b)) {
		return true;
	}
	const aList = facetList(a);
	const bList = facetList(b);
	if (aList.length === 0 || bList.length === 0) {
		return false;
	}
	const bSet = new Set(bList);
	return aList.some((facet) => bSet.has(facet));
}

/**
 * Facets shared by two facet sets, deduplicated and sorted. Both wildcards
 * report `["*"]`; a wildcard against a list reports that list's facets. The
 * result is symmetric in its two arguments.
 */
export function overlappingFacets(
	a: ScopeFacets,
	b: ScopeFacets,
): string[] {
	const aWild = isWildcardFacets(a);
	const bWild = isWildcardFacets(b);
	if (aWild && bWild) {
		return [WILDCARD_FACET];
	}
	if (aWild) {
		return uniqueSorted(facetList(b));
	}
	if (bWild) {
		return uniqueSorted(facetList(a));
	}
	const bSet = new Set(facetList(b));
	return uniqueSorted(
		facetList(a).filter((facet) => bSet.has(facet)),
	);
}

function samePath(
	a: readonly string[],
	b: readonly string[],
): boolean {
	return a.length === b.length && isPrefix(a, b);
}

/**
 * Protocol v1 overlap predicate: same `space`, and either the same path with
 * intersecting facets or a `subtree` on either side whose path is a segment
 * prefix of the other. Symmetric in its arguments.
 */
export function overlaps(a: Scope, b: Scope): boolean {
	if (a.space !== b.space) {
		return false;
	}
	if (
		samePath(a.path, b.path) &&
		intersectsFacets(a.facets, b.facets)
	) {
		return true;
	}
	if (a.depth === "subtree" && isPrefix(a.path, b.path)) {
		return true;
	}
	if (b.depth === "subtree" && isPrefix(b.path, a.path)) {
		return true;
	}
	return false;
}

/**
 * Whether a lease scope covers a write target scope in the same space.
 * A `subtree` target needs a `subtree` lease on a prefix path with `"*"`
 * facets. A `self` target is covered by any `subtree` lease on a prefix path,
 * or by a same-path lease with `"*"` or a facet superset of the target.
 */
export function covers(lease: Scope, target: Scope): boolean {
	if (lease.space !== target.space) {
		return false;
	}
	if (target.depth === "subtree") {
		return (
			lease.depth === "subtree" &&
			isPrefix(lease.path, target.path) &&
			isWildcardFacets(lease.facets)
		);
	}
	if (lease.depth === "subtree" && isPrefix(lease.path, target.path)) {
		return true;
	}
	if (!samePath(lease.path, target.path)) {
		return false;
	}
	if (isWildcardFacets(lease.facets)) {
		return true;
	}
	if (isWildcardFacets(target.facets)) {
		return false;
	}
	const leaseFacets = new Set(facetList(lease.facets));
	return facetList(target.facets).every((facet) =>
		leaseFacets.has(facet),
	);
}

/** Table-root membership scope: `path: []`, `self`, `["rows"]`. */
export function createTableRootScope(tableKey: string): Scope {
	return normalizeScope({
		space: tableKey,
		path: [],
		depth: "self",
		facets: [TABLE_ROWS_FACET],
	});
}

/**
 * Table row scope: `path: [rowId]`, `self`, wildcard or an explicit facet
 * list (for example the columns a write changes).
 */
export function createTableRowScope(
	tableKey: string,
	rowId: string,
	facets: ScopeFacets = WILDCARD_FACET,
): Scope {
	return normalizeScope({
		space: tableKey,
		path: [rowId],
		depth: "self",
		facets,
	});
}

/** Table cell scope: a row `self` scope narrowed to one column facet. */
export function createTableCellScope(
	tableKey: string,
	rowId: string,
	columnId: string,
): Scope {
	return normalizeScope({
		space: tableKey,
		path: [rowId],
		depth: "self",
		facets: [columnId],
	});
}

/**
 * Lock scope: always `subtree` + `"*"`. The default empty path is the table
 * lock covering every row and cell; a `[rowId]` path is a row lock.
 */
export function createTableLockScope(
	tableKey: string,
	path: readonly string[] = [],
): Scope {
	return normalizeScope({
		space: tableKey,
		path,
		depth: "subtree",
		facets: WILDCARD_FACET,
	});
}

/** Row lock scope: `path: [rowId]`, `subtree`, `"*"`. */
export function createTableRowLockScope(
	tableKey: string,
	rowId: string,
): Scope {
	return createTableLockScope(tableKey, [rowId]);
}
