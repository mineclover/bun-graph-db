import type {
  TypeSpecDiagnostic,
} from '@/core/schema/TypeSpecBidirectionalCodec.js'
import type {
  AtomicArtifactRecord,
  InsertSlotInput,
  PlacementSlotRecord,
} from '@/application/services/SequenceLedgerTypes.js'
import type { JsonSchema } from '@/core/schema/TableSchemaProjection.js'
import type {
  WorkflowArchetype,
  WorkflowArchetypeSpecInput,
  WorksheetValidationIssue,
} from '@/domain/services/WorkflowArchetypeGrammar.js'

export type MasterStatus = 'DRAFT' | 'APPROVED' | 'DEPRECATED'
export type PlanStatus = 'PLANNING' | 'APPROVED' | 'ARCHIVED'
export type PlanItemStatus = 'CONCEPT' | 'READY' | 'MATERIALIZED' | 'DROPPED'

export interface WorkflowArchetypeSpecRecord extends WorkflowArchetypeSpecInput {
  nodeId: string
  createdAt: string
  updatedAt: string
}

export interface CreateReferenceMasterInput {
  masterId?: string
  masterCode?: string
  keyRuleCode?: string
  domainKey?: string
  idempotencyKey?: string
  typeCode: string
  revisionNo?: number
  status?: MasterStatus
  contentSha256?: string
  payload: Record<string, unknown>
}

export interface ReviseReferenceMasterInput {
  masterId?: string
  status?: MasterStatus
  contentSha256?: string
  payload: Record<string, unknown>
}

export interface ReferenceMasterRecord {
  nodeId: string
  masterId: string
  masterCode: string
  typeCode: string
  typeDefNodeId: string
  revisionNo: number
  status: MasterStatus
  contentSha256: string
  payload: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export interface CreateUpstreamPlanInput {
  planId?: string
  planCode?: string
  keyRuleCode?: string
  domainKey?: string
  idempotencyKey?: string
  title: string
  status?: PlanStatus
  totalBudgetMs: number
  boundMasterIds?: string[]
}

export interface UpstreamPlanRecord {
  nodeId: string
  planId: string
  planCode: string
  title: string
  status: PlanStatus
  totalBudgetMs: number
  boundMasterIds: string[]
  createdAt: string
  updatedAt: string
}

export interface AddPlanItemInput {
  itemId?: string
  planIdOrCode: string
  rankKey?: string
  beforeItemId?: string | null
  afterItemId?: string | null
  title: string
  budgetMs: number
  targetTypeCode: string
  draftSpec: Record<string, unknown>
  boundMasterIds?: string[]
  status?: PlanItemStatus
}

export interface ReorderPlanItemInput {
  itemId: string
  beforeItemId?: string | null
  afterItemId?: string | null
  rankKey?: string
}

export interface UpstreamPlanItemRecord {
  nodeId: string
  itemId: string
  planId: string
  planNodeId: string
  rankKey: string
  title: string
  budgetMs: number
  targetTypeCode: string
  draftSpec: Record<string, unknown>
  boundMasterIds: string[]
  status: PlanItemStatus
  materializedArtifactId: string | null
  materializedLineageId: string | null
  createdAt: string
  updatedAt: string
}

export interface PlanBudgetSummary {
  plan: UpstreamPlanRecord
  items: UpstreamPlanItemRecord[]
  totalBudgetMs: number
  allocatedBudgetMs: number
  remainingBudgetMs: number
  overBudget: boolean
}

export interface MaterializePlanItemInput {
  itemId: string
  lineageId?: string
  keyRuleCode?: string
  domainKey?: string
  idempotencyKey?: string
  intrinsicDurationMs?: number | null
  storageUri?: string | null
  payloadOverride?: Record<string, unknown>
  sealImmediately?: boolean
}

export interface MaterializePlanItemResult {
  planItem: UpstreamPlanItemRecord
  artifact: AtomicArtifactRecord
  inheritedMasterIds: string[]
}

export interface ApplyDomainTemplateResult {
  profile: 'video-production' | 'erp-procurement'
  title: string
  registeredTypes: string[]
  registeredSpecs: WorkflowArchetypeSpecRecord[]
}

export interface WorkflowDesignAuditReport {
  valid: boolean
  coreVerificationPassed: boolean
  checkedSpecs: number
  checkedAtomicArtifacts: number
  issues: WorksheetValidationIssue[]
}

export interface AtomicPortabilityVerificationResult {
  portable: boolean
  slot: PlacementSlotRecord
  artifactBefore: AtomicArtifactRecord
  artifactAfter: AtomicArtifactRecord
}

export interface VerifyAtomicPortabilityOptions {
  trackCode?: string
  rankKey?: string
  preGapMs?: number
  trimInMs?: number
  effectiveDurationMs?: number
  pinPolicy?: InsertSlotInput['pinPolicy']
}

export interface ImportTypeSpecOptions {
  dryRun?: boolean
  overwriteExisting?: boolean
  applyBlueprint?: boolean
  validateDesign?: boolean
}

export interface ImportTypeSpecResult {
  ok: boolean
  dryRun: boolean
  namespace: string
  diagnostics: TypeSpecDiagnostic[]
  registeredTypes: string[]
  updatedTypes: string[]
  registeredSpecs: string[]
  updatedSpecs: string[]
  registeredKeyRules?: string[]
  appliedTables: string[]
  designAudit?: WorkflowDesignAuditReport
}

export interface ExportTypeSpecOptions {
  namespace?: string
  domainProfile?: string
  includeEavTables?: boolean
  includeSystemTables?: boolean
  tableIdentifiers?: string[]
  headerDoc?: string
}

export interface ExportTypeSpecResult {
  namespace: string
  tsp: string
  counts: {
    tier0Types: number
    workflowSpecs: number
    keyRules?: number
    eavTables: number
  }
}

export type { JsonSchema, TypeSpecDiagnostic, WorkflowArchetype }
