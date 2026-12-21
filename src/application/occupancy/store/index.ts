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
	LEASE_EPOCH_STATE_TABLE,
	LEASE_EPOCH_TABLE,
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
	LeaseTokenSetVerification,
	VerifyLeaseTokenOptions,
	VerifyLeaseTokensOptions,
} from "./LeaseStore.js";
export {
	formatLeaseToken,
	generateClaimId,
	isValidClaimId,
	isValidLeaseEpoch,
	LEASE_TOKEN_CLAIM_ID_PATTERN,
	leaseTokenKey,
	LeaseTokenSyntaxError,
	mergeLeaseTokenInputs,
	normalizeLeaseTokenList,
	parseLeaseToken,
	parseLeaseTokenList,
	parseLeaseTokenValue,
	tryFormatLeaseToken,
	verifyLeaseToken,
	verifyLeaseTokenRecord,
} from "./FencingToken.js";
export type {
	LeaseToken,
	LeaseTokenInput,
	LeaseTokenInvalidReason,
	LeaseTokenRecordCheckOptions,
	LeaseTokenVerification,
	LeaseTokenVerificationFailure,
	LeaseTokenVerificationSuccess,
	VerifiableLease,
} from "./FencingToken.js";
