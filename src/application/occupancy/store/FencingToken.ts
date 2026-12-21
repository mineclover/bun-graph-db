/**
 * @packageDocumentation
 * Portable lease fencing token helpers: syntax, canonical wire formatting,
 * identity parsing, and record verification. This module has zero `node:*`
 * imports so the same rules run in Node, browsers, embedded web runtimes, and
 * Cloudflare Durable Objects.
 */

import type { Scope } from "@/application/occupancy/core/index.js";

/** Parsed lease fencing token: the claim identifier and its grant epoch. */
export interface LeaseToken {
	readonly claimId: string;
	readonly epoch: number;
}

/** Wire string (`"<claimId>:<epoch>"`) or structured token object. */
export type LeaseTokenInput = LeaseToken | string;

/** Why a presented lease token failed verification. */
export type LeaseTokenInvalidReason =
	| "unknown"
	| "expired"
	| "inactive"
	| "superseded"
	| "owner_mismatch";

/** Rejected token syntax; routes map `code` to HTTP 400 VALIDATION_ERROR. */
export class LeaseTokenSyntaxError extends RangeError {
	readonly code = "VALIDATION_ERROR" as const;

	constructor(message: string) {
		super(message);
		this.name = "LeaseTokenSyntaxError";
	}
}

/** Claim ids are token-safe and never contain the wire separator `:`. */
export const LEASE_TOKEN_CLAIM_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const EPOCH_PATTERN = /^[1-9][0-9]*$/;

export function isValidClaimId(value: unknown): value is string {
	return typeof value === "string" && LEASE_TOKEN_CLAIM_ID_PATTERN.test(value);
}

export function isValidLeaseEpoch(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Parses a wire token `"<claimId>:<epoch>"`. */
export function parseLeaseToken(
	raw: unknown,
	field = "leaseToken",
): LeaseToken {
	if (typeof raw !== "string") {
		throw new LeaseTokenSyntaxError(
			`${field} must be a lease token string '<claimId>:<epoch>'`,
		);
	}
	const text = raw.trim();
	if (text.length === 0) {
		throw new LeaseTokenSyntaxError(`${field} must not be empty`);
	}
	const parts = text.split(":");
	if (parts.length !== 2) {
		throw new LeaseTokenSyntaxError(
			`${field} must have the form '<claimId>:<epoch>'`,
		);
	}
	const [claimId, epochRaw] = parts;
	if (claimId === undefined || !isValidClaimId(claimId)) {
		throw new LeaseTokenSyntaxError(
			`${field} claimId must match ${LEASE_TOKEN_CLAIM_ID_PATTERN.source}`,
		);
	}
	if (epochRaw === undefined || !EPOCH_PATTERN.test(epochRaw)) {
		throw new LeaseTokenSyntaxError(
			`${field} epoch must be a positive safe integer`,
		);
	}
	const epoch = Number(epochRaw);
	if (!isValidLeaseEpoch(epoch)) {
		throw new LeaseTokenSyntaxError(
			`${field} epoch must be a positive safe integer`,
		);
	}
	return { claimId, epoch };
}

/** Parses a structured `{ claimId, epoch }` token or a wire string. */
export function parseLeaseTokenValue(
	raw: unknown,
	field = "leaseToken",
): LeaseToken {
	if (typeof raw === "string") {
		return parseLeaseToken(raw, field);
	}
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new LeaseTokenSyntaxError(
			`${field} must be an object with claimId and epoch or a wire token string`,
		);
	}
	const record = raw as Record<string, unknown>;
	const claimId = record.claimId;
	if (!isValidClaimId(claimId)) {
		throw new LeaseTokenSyntaxError(
			`${field}.claimId must match ${LEASE_TOKEN_CLAIM_ID_PATTERN.source}`,
		);
	}
	const epoch = record.epoch;
	if (!isValidLeaseEpoch(epoch)) {
		throw new LeaseTokenSyntaxError(
			`${field}.epoch must be a positive safe integer`,
		);
	}
	return { claimId, epoch };
}

/** Canonical wire form of a token. */
export function formatLeaseToken(token: {
	readonly claimId: string;
	readonly epoch: number;
}): string {
	if (token === null || typeof token !== "object") {
		throw new LeaseTokenSyntaxError("lease token must be an object");
	}
	if (!isValidClaimId(token.claimId)) {
		throw new LeaseTokenSyntaxError(
			`claimId must match ${LEASE_TOKEN_CLAIM_ID_PATTERN.source}`,
		);
	}
	if (!isValidLeaseEpoch(token.epoch)) {
		throw new LeaseTokenSyntaxError("epoch must be a positive safe integer");
	}
	return `${token.claimId}:${token.epoch}`;
}

/** Formats a token when possible, or returns `null` for legacy/invalid ids. */
export function tryFormatLeaseToken(token: {
	readonly claimId: string;
	readonly epoch: number;
}): string | null {
	try {
		return formatLeaseToken(token);
	} catch {
		return null;
	}
}

/** Stable identity key for de-duplicating presented tokens. */
export function leaseTokenKey(token: {
	readonly claimId: string;
	readonly epoch: number;
}): string {
	return `${token.claimId}:${token.epoch}`;
}

/** Validates and de-duplicates a list of wire/structured tokens. */
export function normalizeLeaseTokenList(
	tokens: readonly unknown[] | null | undefined,
): LeaseToken[] {
	if (tokens === null || tokens === undefined) return [];
	const seen = new Set<string>();
	const normalized: LeaseToken[] = [];
	for (const raw of tokens) {
		const token = parseLeaseTokenValue(raw);
		const key = leaseTokenKey(token);
		if (seen.has(key)) continue;
		seen.add(key);
		normalized.push(token);
	}
	return normalized;
}

/** Alias for {@link normalizeLeaseTokenList}. */
export function parseLeaseTokenList(
	tokens: readonly unknown[] | null | undefined,
): LeaseToken[] {
	return normalizeLeaseTokenList(tokens);
}

/** Merges optional singular/plural token inputs in order, as a union. */
export function mergeLeaseTokenInputs(
	leaseToken: unknown,
	leaseTokens: readonly unknown[] | null | undefined,
): LeaseToken[] {
	const combined: unknown[] = [];
	if (leaseToken !== undefined && leaseToken !== null) {
		combined.push(leaseToken);
	}
	if (leaseTokens !== null && leaseTokens !== undefined) {
		if (!Array.isArray(leaseTokens)) {
			throw new LeaseTokenSyntaxError("leaseTokens must be an array");
		}
		combined.push(...leaseTokens);
	}
	return normalizeLeaseTokenList(combined);
}

/** Minimal lease shape the pure verification helper needs. */
export interface VerifiableLease {
	readonly leaseId: string;
	readonly epoch: number;
	readonly status: string;
	readonly expiresAt: string;
	readonly holderSubjectId: string | null;
	readonly holderAgentId: string;
	readonly metadata: Record<string, unknown> | null;
	readonly scope: Scope;
}

export interface LeaseTokenRecordCheckOptions {
	nowIso?: string;
	nowMs?: number;
	/** Persistent authority high-water mark; a larger token epoch is forged. */
	highWaterMark?: number;
	/**
	 * Expected request owner (`agentId`/`ownerId`). When this key is present,
	 * even `null` is compared and mismatches are `owner_mismatch`.
	 */
	holderAgentId?: string | null;
	/** Expected authenticated subject id, when the lease carries one. */
	holderSubjectId?: string | null;
}

export interface LeaseTokenVerificationFailure<
	T extends VerifiableLease = VerifiableLease,
> {
	valid: false;
	reason: LeaseTokenInvalidReason | "coverage";
	message: string;
	token: LeaseToken;
	lease?: T;
	uncoveredScopes?: Scope[];
}

export interface LeaseTokenVerificationSuccess<
	T extends VerifiableLease = VerifiableLease,
> {
	valid: true;
	token: LeaseToken;
	lease: T;
}

export type LeaseTokenVerification<
	T extends VerifiableLease = VerifiableLease,
> = LeaseTokenVerificationSuccess<T> | LeaseTokenVerificationFailure<T>;

function resolveNowMs(options: LeaseTokenRecordCheckOptions): number {
	if (options.nowMs !== undefined) return options.nowMs;
	if (options.nowIso !== undefined) {
		const parsed = Date.parse(options.nowIso);
		if (!Number.isNaN(parsed)) return parsed;
	}
	return Date.now();
}

function isLeaseRecordSuperseded(
	lease: Pick<VerifiableLease, "metadata">,
): boolean {
	const metadata = lease.metadata;
	if (!metadata) return false;
	return (
		metadata.superseded === true ||
		typeof metadata.supersededByClaimId === "string" ||
		typeof metadata.supersededBy === "string"
	);
}

function isExpiredAt(expiresAt: string, nowMs: number): boolean {
	const expiresMs = Date.parse(expiresAt);
	return Number.isNaN(expiresMs) || expiresMs <= nowMs;
}

/**
 * Pure token verification against one lease record: existence/identity, epoch
 * and forgery bounds, supersede marker, active status, server-clock expiry, and
 * holder identity. Scope coverage is checked separately with the core `covers`
 * predicate because a write may be covered by a union of tokens.
 */
export function verifyLeaseTokenRecord<T extends VerifiableLease>(
	tokenInput: LeaseTokenInput,
	lease: T,
	options: LeaseTokenRecordCheckOptions = {},
): LeaseTokenVerification<T> {
	const token = parseLeaseTokenValue(tokenInput);
	const fail = (
		reason: LeaseTokenInvalidReason,
		message: string,
	): LeaseTokenVerificationFailure<T> => ({
		valid: false,
		reason,
		message,
		token,
		lease,
	});

	if (lease.leaseId !== token.claimId) {
		return fail(
			"unknown",
			`Lease token '${token.claimId}:${token.epoch}' does not match a known lease`,
		);
	}
	if (
		options.highWaterMark !== undefined &&
		token.epoch > options.highWaterMark
	) {
		return fail(
			"unknown",
			`Lease token epoch ${token.epoch} exceeds the authority high-water mark`,
		);
	}
	if (token.epoch > lease.epoch) {
		return fail(
			"unknown",
			`Lease token epoch ${token.epoch} exceeds grant epoch ${lease.epoch}`,
		);
	}
	if (token.epoch < lease.epoch) {
		return fail(
			"superseded",
			`Lease token epoch ${token.epoch} was superseded by epoch ${lease.epoch}`,
		);
	}
	if (isLeaseRecordSuperseded(lease)) {
		return fail(
			"superseded",
			`Lease '${lease.leaseId}' was superseded by a newer grant`,
		);
	}
	if (lease.status === "expired") {
		return fail("expired", `Lease '${lease.leaseId}' has expired`);
	}
	if (
		lease.status === "completed" ||
		lease.status === "aborted" ||
		lease.status === "released"
	) {
		return fail(
			"inactive",
			`Lease '${lease.leaseId}' is ${lease.status} and no longer active`,
		);
	}
	if (lease.status !== "claimed" && lease.status !== "updating") {
		return fail(
			"inactive",
			`Lease '${lease.leaseId}' is not in an active state`,
		);
	}
	if (isExpiredAt(lease.expiresAt, resolveNowMs(options))) {
		return fail("expired", `Lease '${lease.leaseId}' has expired`);
	}
	if (options.holderAgentId !== undefined) {
		if (
			options.holderAgentId === null ||
			lease.holderAgentId !== options.holderAgentId
		) {
			return fail(
				"owner_mismatch",
				`Lease '${lease.leaseId}' is owned by '${lease.holderAgentId}', not '${options.holderAgentId ?? "anonymous"}'`,
			);
		}
	}
	if (options.holderSubjectId !== undefined) {
		if (
			options.holderSubjectId === null
				? lease.holderSubjectId !== null
				: lease.holderSubjectId !== null &&
					lease.holderSubjectId !== options.holderSubjectId
		) {
			return fail(
				"owner_mismatch",
				`Lease '${lease.leaseId}' belongs to a different subject`,
			);
		}
	}
	return { valid: true, token, lease };
}

/** Alias for {@link verifyLeaseTokenRecord}. */
export const verifyLeaseToken = verifyLeaseTokenRecord;

/** Generates an unguessable, wire-safe claim identifier. */
export function generateClaimId(): string {
	const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } })
		.crypto;
	if (webCrypto?.randomUUID) {
		return `clm-${webCrypto.randomUUID()}`;
	}
	const rand = () =>
		Math.floor(Math.random() * 0x100000000)
			.toString(16)
			.padStart(8, "0");
	return `clm-${rand()}${rand()}-${rand()}${rand()}`;
}
