/**
 * @packageDocumentation
 * Portable occupancy protocol v1 scope core entry point.
 */

export {
	covers,
	createTableCellScope,
	createTableLockScope,
	createTableRootScope,
	createTableRowLockScope,
	createTableRowScope,
	intersectsFacets,
	isPrefix,
	normalizeFacets,
	normalizeScope,
	overlappingFacets,
	overlaps,
	ScopeValidationError,
	TABLE_ROWS_FACET,
	WILDCARD_FACET,
} from "./Scope.js";
export type {
	Scope,
	ScopeDepth,
	ScopeFacets,
	ScopeInput,
} from "./Scope.js";
