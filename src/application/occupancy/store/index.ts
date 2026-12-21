/**
 * @packageDocumentation
 * Portable unified lease storage entry point.
 */

export {
	ACTIVE_LEASE_STATUSES,
	createLockLeaseId,
	isActiveLease,
	isActiveLeaseStatus,
	isLeaseExpired,
	LEASE_COLUMNS,
	LEASE_SCHEMA_STATEMENTS,
	LEASES_TABLE,
	LeaseConflictError,
	LeaseStore,
} from "./LeaseStore.js";
export type {
	AcquireLeaseOptions,
	LeaseInput,
	LeaseKind,
	LeaseQuery,
	LeaseRecord,
	LeaseStatus,
	OverlapQuery,
} from "./LeaseStore.js";
