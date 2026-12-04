import type {
  KeyCheckDigitMode,
  KeyDesignIssue,
  KeyGapPolicy,
  KeyIssuanceStatus,
  KeyResetPolicy,
  KeyRuleDefinition,
  KeyScope,
} from '@/domain/services/KeyDesignGovernance.js'
import type { WorkflowArchetype } from '@/domain/services/WorkflowArchetypeGrammar.js'

export interface RegisterKeyRuleInput {
  ruleCode: string
  archetype: WorkflowArchetype
  prefix: string
  scope?: KeyScope
  paddingWidth?: number
  resetPolicy?: KeyResetPolicy
  gapPolicy?: KeyGapPolicy
  checkDigit?: KeyCheckDigitMode
  separator?: '-' | '_'
  targetTable?: string | null
  targetColumn?: string | null
  linkedSpecCode?: string | null
  description?: string
}

export interface KeyRuleRecord extends KeyRuleDefinition {
  nodeId: string
  checkDigit: KeyCheckDigitMode
  separator: '-' | '_'
  idPattern: string
  createdAt: string
  updatedAt: string
}

export interface AllocateKeyInput {
  ruleCode: string
  domainKey?: string
  idempotencyKey?: string
  targetTable?: string | null
  targetColumn?: string | null
  targetNodeId?: string | null
  issuedBy?: string | null
  now?: Date
}

export interface ReserveKeyInput extends AllocateKeyInput {
  ttlSeconds?: number
}

export interface CommitKeyReservationInput {
  issuedKey?: string
  issuanceId?: string
  targetTable?: string | null
  targetColumn?: string | null
  targetNodeId?: string | null
  now?: Date
}

export interface VoidKeyInput {
  issuedKey?: string
  issuanceId?: string
  reason?: string
  now?: Date
}

export interface VerifyKeyInput {
  key: string
  ruleCode?: string
  archetype?: WorkflowArchetype
}

export interface KeyIssuanceRecord {
  nodeId: string
  issuanceId: string
  ruleCode: string
  archetype: WorkflowArchetype
  scopeBucket: string
  sequenceNo: number
  issuedKey: string
  status: KeyIssuanceStatus
  idempotencyKey: string | null
  targetTable: string | null
  targetColumn: string | null
  targetNodeId: string | null
  issuedBy: string | null
  expiresAt: string | null
  committedAt: string | null
  voidedAt: string | null
  voidReason: string | null
  createdAt: string
  updatedAt: string
}

export interface KeyIssuanceResult {
  record: KeyIssuanceRecord
  idempotentReplay: boolean
}

export interface KeyVerificationResult {
  valid: boolean
  key: string
  ruleCode: string | null
  archetype: WorkflowArchetype
  registeredInLedger: boolean
  status: KeyIssuanceStatus | null
  issues: KeyDesignIssue[]
}

export interface ListKeyIssuancesFilter {
  ruleCode?: string
  status?: KeyIssuanceStatus
  targetTable?: string
  limit?: number
}

export interface KeyCounterSummary {
  counterKey: string
  ruleCode: string
  scopeBucket: string
  nextValue: number
  lastIssuedKey: string | null
  updatedAtIso: string
}

export interface KeyIssuanceStats {
  totalIssued: number
  reservedCount: number
  committedCount: number
  voidedCount: number
  gapRate: number
  counters: KeyCounterSummary[]
}
