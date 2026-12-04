import {
  WORKFLOW_ARCHETYPES,
  type WorkflowArchetype,
} from '@/domain/services/WorkflowArchetypeGrammar.js'
import { ValidationException } from '@/shared/exceptions/DomainException.js'

export const KEY_SCOPES = ['GLOBAL', 'YEARLY', 'MONTHLY', 'DOMAIN'] as const
export type KeyScope = (typeof KEY_SCOPES)[number]

export const KEY_RESET_POLICIES = ['NEVER', 'YEARLY', 'MONTHLY'] as const
export type KeyResetPolicy = (typeof KEY_RESET_POLICIES)[number]

export const KEY_GAP_POLICIES = ['GAP_ALLOWED', 'GAPLESS_STRICT'] as const
export type KeyGapPolicy = (typeof KEY_GAP_POLICIES)[number]

export const KEY_ISSUANCE_STATUSES = ['RESERVED', 'COMMITTED', 'VOIDED'] as const
export type KeyIssuanceStatus = (typeof KEY_ISSUANCE_STATUSES)[number]

export const KEY_CHECK_DIGIT_MODES = ['NONE', 'MOD36'] as const
export type KeyCheckDigitMode = (typeof KEY_CHECK_DIGIT_MODES)[number]

export const FORBIDDEN_ATOMIC_KEY_TOKENS = [
  'EP',
  'SCENE',
  'SLOT',
  'SEQ',
  'ORD',
  'POS',
  'TRACK',
  'RANK',
  'TIME',
  'TS',
] as const

export interface KeyRuleDefinition {
  ruleCode: string
  archetype: WorkflowArchetype
  prefix: string
  scope: KeyScope
  paddingWidth: number
  resetPolicy: KeyResetPolicy
  gapPolicy: KeyGapPolicy
  checkDigit?: KeyCheckDigitMode
  separator?: '-' | '_'
  targetTable?: string | null
  targetColumn?: string | null
  linkedSpecCode?: string | null
  description?: string
}

export interface KeyDesignIssue {
  severity: 'error' | 'warning'
  code: string
  message: string
  field?: string
}

const RULE_CODE_REGEX = /^[A-Z][A-Z0-9_]{1,47}$/
const PREFIX_REGEX = /^[A-Z][A-Z0-9]{0,15}$/
const DOMAIN_KEY_REGEX = /^[A-Z0-9]{1,16}$/
const ATOMIC_POSITIONAL_SEGMENT_REGEX =
  /^(EP|SCENE|SLOT|SEQ|ORD|POS|TRACK|RANK|TIME|TS)[0-9]*$/i
const MOD36_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ'

const VALID_ARCHETYPE_SET = new Set<string>(WORKFLOW_ARCHETYPES)
const VALID_SCOPE_SET = new Set<string>(KEY_SCOPES)
const VALID_RESET_SET = new Set<string>(KEY_RESET_POLICIES)
const VALID_GAP_SET = new Set<string>(KEY_GAP_POLICIES)
const VALID_CHECK_DIGIT_SET = new Set<string>(KEY_CHECK_DIGIT_MODES)
const FORBIDDEN_ATOMIC_TOKEN_SET = new Set<string>(FORBIDDEN_ATOMIC_KEY_TOKENS)

function escapeRegexLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function formatUtcYear(now: Date): string {
  return String(now.getUTCFullYear()).padStart(4, '0')
}

function formatUtcYearMonth(now: Date): string {
  const year = formatUtcYear(now)
  const month = String(now.getUTCMonth() + 1).padStart(2, '0')
  return `${year}${month}`
}

/**
 * Computes a deterministic weighted Mod-36 check character over `[0-9A-Z]` characters
 * in `payload` (ignoring separators).
 */
export function computeMod36CheckChar(payload: string): string {
  const normalized = payload.toUpperCase().replace(/[^0-9A-Z]/g, '')
  let sum = 0
  let weight = 1
  for (let i = normalized.length - 1; i >= 0; i -= 1) {
    const ch = normalized[i]
    if (!ch) continue
    const code = MOD36_ALPHABET.indexOf(ch)
    if (code < 0) continue
    sum += code * weight
    weight = (weight % 7) + 1
  }
  const index = (36 - (sum % 36)) % 36
  return MOD36_ALPHABET[index] ?? '0'
}

/**
 * Verifies a full issued key containing a trailing Mod-36 check character.
 */
export function verifyMod36CheckChar(
  fullKey: string,
  separator: '-' | '_' = '-',
): boolean {
  const trimmed = fullKey.trim().toUpperCase()
  const idx = trimmed.lastIndexOf(separator)
  if (idx <= 0 || idx >= trimmed.length - 1) return false
  const body = trimmed.slice(0, idx)
  const check = trimmed.slice(idx + 1)
  if (check.length !== 1) return false
  return computeMod36CheckChar(body) === check
}

/**
 * Derives the deterministic counter scope bucket for a rule and point in time.
 */
export function deriveScopeBucket(
  rule: Pick<KeyRuleDefinition, 'scope' | 'resetPolicy'>,
  now: Date = new Date(),
  domainKey?: string,
): string {
  if (rule.scope === 'DOMAIN') {
    const normalizedDomain = (domainKey ?? '').trim().toUpperCase()
    if (!DOMAIN_KEY_REGEX.test(normalizedDomain)) {
      throw new ValidationException(
        `Key rule with DOMAIN scope requires domainKey matching ^[A-Z0-9]{1,16}$`,
        { scope: rule.scope, domainKey },
      )
    }
    if (rule.resetPolicy === 'YEARLY') {
      return `${normalizedDomain}-${formatUtcYear(now)}`
    }
    if (rule.resetPolicy === 'MONTHLY') {
      return `${normalizedDomain}-${formatUtcYearMonth(now)}`
    }
    return normalizedDomain
  }

  if (rule.scope === 'YEARLY') {
    return formatUtcYear(now)
  }

  if (rule.scope === 'MONTHLY') {
    return formatUtcYearMonth(now)
  }

  // GLOBAL scope with optional calendar reset suffix
  if (rule.resetPolicy === 'YEARLY') {
    return formatUtcYear(now)
  }
  if (rule.resetPolicy === 'MONTHLY') {
    return formatUtcYearMonth(now)
  }
  return 'GLOBAL'
}

/**
 * Formats a monotonic sequence number according to the key rule specification.
 */
export function formatIssuedKey(
  rule: KeyRuleDefinition,
  sequenceNo: number,
  scopeBucket: string,
): string {
  if (!Number.isInteger(sequenceNo) || sequenceNo < 1) {
    throw new ValidationException(
      `sequenceNo must be a positive integer (got ${String(sequenceNo)})`,
      { ruleCode: rule.ruleCode, sequenceNo },
    )
  }
  const sep = rule.separator ?? '-'
  const width = rule.paddingWidth ?? 4
  const padded = String(sequenceNo).padStart(width, '0')
  const normalizedBucket =
    sep === '_' ? scopeBucket.replace(/-/g, '_') : scopeBucket
  const base =
    scopeBucket === 'GLOBAL'
      ? `${rule.prefix}${sep}${padded}`
      : `${rule.prefix}${sep}${normalizedBucket}${sep}${padded}`

  if (rule.checkDigit === 'MOD36') {
    return `${base}${sep}${computeMod36CheckChar(base)}`
  }
  return base
}

/**
 * Produces an anchored regex matching every key formatted by `formatIssuedKey` for this rule.
 */
export function deriveKeyPatternRegex(rule: KeyRuleDefinition): string {
  const sep = escapeRegexLiteral(rule.separator ?? '-')
  const prefix = escapeRegexLiteral(rule.prefix)
  const width = Math.max(2, Math.min(10, Math.floor(rule.paddingWidth || 4)))
  const seqPart = `[0-9]{${width},}`
  const checkPart = rule.checkDigit === 'MOD36' ? `${sep}[0-9A-Z]` : ''

  let middle = ''
  if (rule.scope === 'DOMAIN') {
    const resetSuffix =
      rule.resetPolicy === 'YEARLY'
        ? `${sep}[0-9]{4}`
        : rule.resetPolicy === 'MONTHLY'
          ? `${sep}[0-9]{6}`
          : ''
    middle = `${sep}[A-Z0-9]{1,16}${resetSuffix}`
  } else if (rule.scope === 'YEARLY' || (rule.scope === 'GLOBAL' && rule.resetPolicy === 'YEARLY')) {
    middle = `${sep}[0-9]{4}`
  } else if (rule.scope === 'MONTHLY' || (rule.scope === 'GLOBAL' && rule.resetPolicy === 'MONTHLY')) {
    middle = `${sep}[0-9]{6}`
  }

  return `^${prefix}${middle}${sep}${seqPart}${checkPart}$`
}

/**
 * Validates a key rule definition for syntactic soundness and 4-stage archetype governance.
 */
export function validateKeyRuleDefinition(
  rule: KeyRuleDefinition,
): KeyDesignIssue[] {
  const issues: KeyDesignIssue[] = []

  if (!RULE_CODE_REGEX.test(rule.ruleCode)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_RULE_CODE',
      field: 'ruleCode',
      message: `ruleCode '${rule.ruleCode}' must match ^[A-Z][A-Z0-9_]{1,47}$`,
    })
  }

  if (!VALID_ARCHETYPE_SET.has(rule.archetype)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_ARCHETYPE',
      field: 'archetype',
      message: `Invalid archetype '${String(rule.archetype)}'`,
    })
  }

  if (!PREFIX_REGEX.test(rule.prefix)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_KEY_PREFIX',
      field: 'prefix',
      message: `Key prefix '${rule.prefix}' must match ^[A-Z][A-Z0-9]{0,15}$`,
    })
  }

  if (
    !Number.isInteger(rule.paddingWidth) ||
    rule.paddingWidth < 2 ||
    rule.paddingWidth > 10
  ) {
    issues.push({
      severity: 'error',
      code: 'INVALID_PADDING_WIDTH',
      field: 'paddingWidth',
      message: `paddingWidth must be an integer between 2 and 10 (got ${String(rule.paddingWidth)})`,
    })
  }

  if (!VALID_SCOPE_SET.has(rule.scope)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_KEY_SCOPE',
      field: 'scope',
      message: `Invalid key scope '${String(rule.scope)}'`,
    })
  }

  if (!VALID_RESET_SET.has(rule.resetPolicy)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_RESET_POLICY',
      field: 'resetPolicy',
      message: `Invalid resetPolicy '${String(rule.resetPolicy)}'`,
    })
  }

  if (!VALID_GAP_SET.has(rule.gapPolicy)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_GAP_POLICY',
      field: 'gapPolicy',
      message: `Invalid gapPolicy '${String(rule.gapPolicy)}'`,
    })
  }

  const checkDigit = rule.checkDigit ?? 'NONE'
  if (!VALID_CHECK_DIGIT_SET.has(checkDigit)) {
    issues.push({
      severity: 'error',
      code: 'INVALID_CHECK_DIGIT_MODE',
      field: 'checkDigit',
      message: `Invalid checkDigit '${String(checkDigit)}'`,
    })
  }

  const sep = rule.separator ?? '-'
  if (sep !== '-' && sep !== '_') {
    issues.push({
      severity: 'error',
      code: 'INVALID_SEPARATOR',
      field: 'separator',
      message: `Separator must be '-' or '_' (got '${String(sep)}')`,
    })
  }

  // Archetype Governance #1: ATOMIC keys must remain position-free and time-axis-free
  if (
    rule.archetype === 'ATOMIC' &&
    FORBIDDEN_ATOMIC_TOKEN_SET.has(rule.prefix.toUpperCase())
  ) {
    issues.push({
      severity: 'error',
      code: 'ATOMIC_POSITIONAL_KEY_POLLUTION',
      field: 'prefix',
      message: `ATOMIC key prefix '${rule.prefix}' encodes positional/sequence identity and violates atomic portability.`,
    })
  }

  // Archetype Governance #2: REFERENCE_MASTER keys exist outside time/project cycles
  if (
    rule.archetype === 'REFERENCE_MASTER' &&
    (rule.scope === 'YEARLY' ||
      rule.scope === 'MONTHLY' ||
      rule.resetPolicy === 'YEARLY' ||
      rule.resetPolicy === 'MONTHLY')
  ) {
    issues.push({
      severity: 'error',
      code: 'MASTER_TEMPORAL_KEY_POLLUTION',
      field: 'scope',
      message:
        'REFERENCE_MASTER keys exist outside workflow time axes and must not use YEARLY/MONTHLY scope or resetPolicy.',
    })
  }

  // Advisory warnings
  if (
    (rule.scope === 'YEARLY' && rule.resetPolicy === 'MONTHLY') ||
    (rule.scope === 'MONTHLY' && rule.resetPolicy === 'YEARLY')
  ) {
    issues.push({
      severity: 'warning',
      code: 'INCONSISTENT_SCOPE_RESET',
      field: 'resetPolicy',
      message: `Key scope '${rule.scope}' and resetPolicy '${rule.resetPolicy}' have mismatched calendar granularity.`,
    })
  }

  if (
    rule.gapPolicy === 'GAPLESS_STRICT' &&
    rule.archetype !== 'LEDGER'
  ) {
    issues.push({
      severity: 'warning',
      code: 'GAPLESS_ON_NON_LEDGER',
      field: 'gapPolicy',
      message: `GAPLESS_STRICT creates serialization contention and is recommended only for LEDGER finality (current archetype: ${rule.archetype}).`,
    })
  }

  return issues
}

/**
 * Audits an issued or manually supplied key string against archetype hygiene
 * and an optional registered key rule.
 */
export function auditKeyFormatAgainstArchetype(
  key: string,
  archetype: WorkflowArchetype,
  rule?: KeyRuleDefinition,
): KeyDesignIssue[] {
  const issues: KeyDesignIssue[] = []
  const trimmed = key.trim()
  if (trimmed.length === 0) {
    issues.push({
      severity: 'error',
      code: 'EMPTY_KEY',
      message: 'Key must not be empty',
    })
    return issues
  }

  if (archetype === 'ATOMIC') {
    const segments = trimmed.split(/[-_]/).filter(Boolean)
    const pollutedSegments = segments.filter((seg) =>
      ATOMIC_POSITIONAL_SEGMENT_REGEX.test(seg),
    )
    if (pollutedSegments.length > 0) {
      issues.push({
        severity: 'error',
        code: 'ATOMIC_POSITIONAL_KEY_POLLUTION',
        message: `ATOMIC key '${trimmed}' embeds forbidden positional/time tokens: ${pollutedSegments.join(', ')}`,
      })
    }
  }

  if (rule) {
    const pattern = new RegExp(deriveKeyPatternRegex(rule))
    if (!pattern.test(trimmed)) {
      issues.push({
        severity: 'error',
        code: 'KEY_PATTERN_MISMATCH',
        message: `Key '${trimmed}' does not match rule '${rule.ruleCode}' pattern (${pattern.source})`,
      })
    }

    if (
      rule.checkDigit === 'MOD36' &&
      !verifyMod36CheckChar(trimmed, rule.separator ?? '-')
    ) {
      issues.push({
        severity: 'error',
        code: 'INVALID_CHECK_DIGIT',
        message: `Key '${trimmed}' failed Mod-36 check digit verification for rule '${rule.ruleCode}'`,
      })
    }
  }

  return issues
}
