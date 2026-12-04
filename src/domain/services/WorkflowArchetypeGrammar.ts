import type { ArtifactCategory } from '@/application/services/SequenceLedgerTypes.js'
import type { JsonSchema } from '@/core/schema/TableSchemaProjection.js'

export const WORKFLOW_ARCHETYPES = [
  'REFERENCE_MASTER',
  'UPSTREAM_ARRANGEMENT',
  'ATOMIC',
  'DOWNSTREAM_ARRANGEMENT',
  'LEDGER',
] as const

export type WorkflowArchetype = (typeof WORKFLOW_ARCHETYPES)[number]

export type DerivationOperation =
  | 'REFERENCE_BINDING'
  | 'MATERIALIZE_TO_ATOMIC'
  | 'TOPOLOGICAL_ASSEMBLY'
  | 'INTEGRATE_AND_SEAL'
  | 'DELTA_FEEDBACK'

export type ForbiddenReferenceCode =
  | 'FORBIDDEN_ATOMIC_TO_DOWNSTREAM'
  | 'FORBIDDEN_MASTER_TO_EVENT'
  | 'FORBIDDEN_LEDGER_TO_MUTABLE'

export const FORBIDDEN_ATOMIC_POSITION_KEYS = [
  'order_index',
  'slot_id',
  'workspace_id',
  'rank_key',
  'resolved_start_ms',
  'resolved_end_ms',
  'sequence_no',
  'track_code',
] as const

const FORBIDDEN_ATOMIC_KEY_SET = new Set<string>(FORBIDDEN_ATOMIC_POSITION_KEYS)

export interface TriageDeliverableInput {
  name: string
  q1ReferencedOutsideWorkflows: boolean
  q2ImmutableHistoricalRecord: boolean
  q3HoldsSubstantiveContent: boolean
  arrangementPhase?: 'pre-materialization' | 'post-materialization'
  containsSequenceOrdering?: boolean
}

export interface RecommendedSplit {
  suggestedName: string
  archetype: WorkflowArchetype
  reason: string
}

export interface TriageDeliverableResult {
  name: string
  primaryArchetype: WorkflowArchetype
  isComposite: boolean
  detectedRoles: WorkflowArchetype[]
  recommendedSplits: RecommendedSplit[]
  rationale: string
}

export interface DerivationCheckResult {
  allowed: boolean
  fromArchetype: WorkflowArchetype
  toArchetype: WorkflowArchetype
  derivationOperation?: DerivationOperation
  violationCode?: ForbiddenReferenceCode
  reason: string
}

export interface WorkflowArchetypeSpecInput {
  specCode: string
  domainProfile: string
  artifactTypeName: string
  archetype: WorkflowArchetype
  numberingBoundary: string
  idPattern: string
  upstreamRefSpecs: string[]
  isolationPolicy: string
  linkedTypeCode?: string | null
  payloadSchema?: JsonSchema
}

export interface WorksheetValidationIssue {
  severity: 'error' | 'warning'
  code: string
  specCode?: string
  message: string
}

export interface WorksheetValidationReport {
  valid: boolean
  coreVerificationPassed: boolean
  checkedSpecs: number
  issues: WorksheetValidationIssue[]
}

export interface DomainTier0TypeTemplate {
  typeCode: string
  category: ArtifactCategory
  isTemporal: boolean
  payloadSchema: JsonSchema
}

export interface DomainWorkflowTemplate {
  profile: 'video-production' | 'erp-procurement'
  title: string
  specs: WorkflowArchetypeSpecInput[]
  tier0Types: DomainTier0TypeTemplate[]
}

/**
 * Stage 1: 3-Question Archetype Triage Tree with composite document detection.
 */
export function triageDeliverable(
  input: TriageDeliverableInput,
): TriageDeliverableResult {
  const arrangementArchetype: WorkflowArchetype =
    input.arrangementPhase === 'pre-materialization'
      ? 'UPSTREAM_ARRANGEMENT'
      : 'DOWNSTREAM_ARRANGEMENT'

  const detectedRoles: WorkflowArchetype[] = []
  if (input.q1ReferencedOutsideWorkflows) {
    detectedRoles.push('REFERENCE_MASTER')
  }
  if (input.q2ImmutableHistoricalRecord) {
    detectedRoles.push('LEDGER')
  }
  if (input.q3HoldsSubstantiveContent) {
    detectedRoles.push('ATOMIC')
  }
  if (
    (!input.q1ReferencedOutsideWorkflows &&
      !input.q2ImmutableHistoricalRecord &&
      !input.q3HoldsSubstantiveContent) ||
    input.containsSequenceOrdering === true
  ) {
    detectedRoles.push(arrangementArchetype)
  }

  let primaryArchetype: WorkflowArchetype
  let rationale: string

  if (input.q1ReferencedOutsideWorkflows) {
    primaryArchetype = 'REFERENCE_MASTER'
    rationale =
      'Q1=Yes: Referenced outside individual episodes/orders as an invariant Single Source of Truth.'
  } else if (input.q2ImmutableHistoricalRecord) {
    primaryArchetype = 'LEDGER'
    rationale =
      'Q1=No, Q2=Yes: Seals immutable historical facts or phase handoff commitments.'
  } else if (input.q3HoldsSubstantiveContent) {
    primaryArchetype = 'ATOMIC'
    rationale =
      'Q1=No, Q2=No, Q3=Substantive: Carries self-contained payload and intrinsic duration independent of placement.'
  } else {
    primaryArchetype = arrangementArchetype
    rationale =
      arrangementArchetype === 'UPSTREAM_ARRANGEMENT'
        ? 'Q1=No, Q2=No, Q3=Structure (pre-materialization): Arranges conceptual beats/budgets prior to atomic split.'
        : 'Q1=No, Q2=No, Q3=Structure (post-materialization): Assembles atomic IDs with topological order and relative offsets.'
  }

  const isComposite = detectedRoles.length > 1
  const recommendedSplits: RecommendedSplit[] = isComposite
    ? detectedRoles.map((role) => ({
        suggestedName: `${input.name} [${role}]`,
        archetype: role,
        reason: splitReasonForRole(role),
      }))
    : []

  return {
    name: input.name,
    primaryArchetype,
    isComposite,
    detectedRoles,
    recommendedSplits,
    rationale,
  }
}

function splitReasonForRole(role: WorkflowArchetype): string {
  switch (role) {
    case 'REFERENCE_MASTER':
      return 'Extract cross-workflow master definitions into an independent Reference Master.'
    case 'UPSTREAM_ARRANGEMENT':
      return 'Isolate pre-materialization planning flow and budget allocation into Upstream Arrangement.'
    case 'ATOMIC':
      return 'Extract self-contained execution content into position-free Atomic Artifacts.'
    case 'DOWNSTREAM_ARRANGEMENT':
      return 'Isolate topological ordering and relative timing into Downstream Arrangement slots.'
    case 'LEDGER':
      return 'Isolate sealed handoff commitments and resolved timestamps into an append-only Ledger.'
  }
}

/**
 * Stage 3: Evaluates whether a reference `fromArchetype -> toArchetype` obeys the
 * 5 allowed forward derivations or violates one of the 3 forbidden reverse references.
 */
export function checkReferenceDirection(
  fromArchetype: WorkflowArchetype,
  toArchetype: WorkflowArchetype,
  options: { targetIsMutableOrUnsealed?: boolean; relationType?: string } = {},
): DerivationCheckResult {
  // Forbidden #1: ATOMIC -> DOWNSTREAM_ARRANGEMENT
  if (fromArchetype === 'ATOMIC' && toArchetype === 'DOWNSTREAM_ARRANGEMENT') {
    return {
      allowed: false,
      fromArchetype,
      toArchetype,
      violationCode: 'FORBIDDEN_ATOMIC_TO_DOWNSTREAM',
      reason:
        'Atomic artifacts must never store or reference downstream placement slots/workspaces; doing so breaks multi-sequence portability.',
    }
  }

  // Forbidden #2: REFERENCE_MASTER -> UPSTREAM_ARRANGEMENT | DOWNSTREAM_ARRANGEMENT | LEDGER
  if (
    fromArchetype === 'REFERENCE_MASTER' &&
    (toArchetype === 'UPSTREAM_ARRANGEMENT' ||
      toArchetype === 'DOWNSTREAM_ARRANGEMENT' ||
      toArchetype === 'LEDGER')
  ) {
    return {
      allowed: false,
      fromArchetype,
      toArchetype,
      violationCode: 'FORBIDDEN_MASTER_TO_EVENT',
      reason:
        'Reference masters must remain independent of individual episodes, orders, or ledger events.',
    }
  }

  // Forbidden #3: LEDGER -> mutable/unsealed targets
  if (fromArchetype === 'LEDGER') {
    if (toArchetype === 'UPSTREAM_ARRANGEMENT') {
      return {
        allowed: false,
        fromArchetype,
        toArchetype,
        violationCode: 'FORBIDDEN_LEDGER_TO_MUTABLE',
        reason:
          'Committed ledgers must not reference mutable upstream arrangement plans directly.',
      }
    }
    if (
      toArchetype === 'DOWNSTREAM_ARRANGEMENT' &&
      options.relationType !== 'committedFromWorkspace'
    ) {
      return {
        allowed: false,
        fromArchetype,
        toArchetype,
        violationCode: 'FORBIDDEN_LEDGER_TO_MUTABLE',
        reason:
          'Committed ledgers may only reference a downstream workspace via provenance (committedFromWorkspace), never mutable slot states.',
      }
    }
    if (options.targetIsMutableOrUnsealed) {
      return {
        allowed: false,
        fromArchetype,
        toArchetype,
        violationCode: 'FORBIDDEN_LEDGER_TO_MUTABLE',
        reason:
          'Committed ledgers must only freeze sealed atomic artifacts or approved reference masters.',
      }
    }
  }

  // Allowed Derivation #1: Reference Binding (Arrangement/Atomic -> Reference Master)
  if (
    toArchetype === 'REFERENCE_MASTER' &&
    (fromArchetype === 'UPSTREAM_ARRANGEMENT' ||
      fromArchetype === 'ATOMIC' ||
      fromArchetype === 'DOWNSTREAM_ARRANGEMENT')
  ) {
    return {
      allowed: true,
      fromArchetype,
      toArchetype,
      derivationOperation: 'REFERENCE_BINDING',
      reason: 'Read-only binding from workflow deliverable to approved Reference Master.',
    }
  }

  // Allowed Derivation #2: Materialization (Atomic -> Upstream Arrangement)
  if (fromArchetype === 'ATOMIC' && toArchetype === 'UPSTREAM_ARRANGEMENT') {
    return {
      allowed: true,
      fromArchetype,
      toArchetype,
      derivationOperation: 'MATERIALIZE_TO_ATOMIC',
      reason: 'Atomic artifact materialized from an upstream arrangement plan item.',
    }
  }

  // Allowed Derivation #3: Topological Assembly (Downstream Arrangement -> Atomic)
  if (fromArchetype === 'DOWNSTREAM_ARRANGEMENT' && toArchetype === 'ATOMIC') {
    return {
      allowed: true,
      fromArchetype,
      toArchetype,
      derivationOperation: 'TOPOLOGICAL_ASSEMBLY',
      reason: 'Downstream arrangement slot pins or tracks an atomic artifact.',
    }
  }

  // Allowed Derivation #4: Integrate & Seal (Ledger -> Atomic | Workspace | Preceding Ledger | Approved Master)
  if (
    fromArchetype === 'LEDGER' &&
    (toArchetype === 'ATOMIC' ||
      toArchetype === 'DOWNSTREAM_ARRANGEMENT' ||
      toArchetype === 'LEDGER' ||
      toArchetype === 'REFERENCE_MASTER')
  ) {
    return {
      allowed: true,
      fromArchetype,
      toArchetype,
      derivationOperation: 'INTEGRATE_AND_SEAL',
      reason: 'Ledger integrates and freezes sealed artifacts or workspace provenance.',
    }
  }

  // Allowed Derivation #5: Delta Feedback (Downstream Arrangement / Atomic -> Ledger)
  if (
    toArchetype === 'LEDGER' &&
    (fromArchetype === 'DOWNSTREAM_ARRANGEMENT' || fromArchetype === 'ATOMIC')
  ) {
    return {
      allowed: true,
      fromArchetype,
      toArchetype,
      derivationOperation: 'DELTA_FEEDBACK',
      reason: 'Branches next-iteration arrangement or follow-up revision from an immutable ledger.',
    }
  }

  // Self-lineage / internal containment (e.g. ATOMIC revises ATOMIC, UPSTREAM item -> UPSTREAM plan)
  if (fromArchetype === toArchetype) {
    const op: DerivationOperation =
      fromArchetype === 'ATOMIC'
        ? 'DELTA_FEEDBACK'
        : fromArchetype === 'LEDGER'
          ? 'INTEGRATE_AND_SEAL'
          : 'TOPOLOGICAL_ASSEMBLY'
    return {
      allowed: true,
      fromArchetype,
      toArchetype,
      derivationOperation: op,
      reason: `Intra-archetype lineage or containment within ${fromArchetype}.`,
    }
  }

  return {
    allowed: false,
    fromArchetype,
    toArchetype,
    reason: `Reference from ${fromArchetype} to ${toArchetype} is not a sanctioned Stage 3 forward derivation.`,
  }
}

/**
 * Inspects a payload or JSON Schema object for forbidden positional/timeline fields
 * that must never live inside an `ATOMIC` artifact.
 */
export function detectAtomicPositionPollution(
  schemaOrPayload: Record<string, unknown>,
): string[] {
  const hits = new Set<string>()

  const inspectObject = (obj: unknown, path: string): void => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return
    const record = obj as Record<string, unknown>

    for (const [key, value] of Object.entries(record)) {
      if (FORBIDDEN_ATOMIC_KEY_SET.has(key)) {
        hits.add(path ? `${path}.${key}` : key)
      }
      if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [propKey, propVal] of Object.entries(value as Record<string, unknown>)) {
          if (FORBIDDEN_ATOMIC_KEY_SET.has(propKey)) {
            hits.add(path ? `${path}.properties.${propKey}` : propKey)
          }
          inspectObject(propVal, path ? `${path}.properties.${propKey}` : propKey)
        }
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        inspectObject(value, path ? `${path}.${key}` : key)
      }
    }
  }

  inspectObject(schemaOrPayload, '')
  return [...hits].sort()
}

/**
 * Stage 4: Validates a 5-column workflow specification worksheet for causal completeness,
 * forbidden reverse references, non-feedback cycles, and atomic portability.
 */
export function validateWorkflowWorksheet(
  specs: readonly WorkflowArchetypeSpecInput[],
): WorksheetValidationReport {
  const issues: WorksheetValidationIssue[] = []
  const byCode = new Map<string, WorkflowArchetypeSpecInput>()
  let coreVerificationPassed = true

  for (const spec of specs) {
    if (byCode.has(spec.specCode)) {
      issues.push({
        severity: 'error',
        code: 'DUPLICATE_SPEC_CODE',
        specCode: spec.specCode,
        message: `Duplicate workflow archetype specCode '${spec.specCode}'`,
      })
      continue
    }
    byCode.set(spec.specCode, spec)

    if (spec.archetype === 'ATOMIC' && spec.payloadSchema) {
      const polluted = detectAtomicPositionPollution(
        spec.payloadSchema as unknown as Record<string, unknown>,
      )
      if (polluted.length > 0) {
        coreVerificationPassed = false
        issues.push({
          severity: 'error',
          code: 'ATOMIC_POSITION_POLLUTION',
          specCode: spec.specCode,
          message: `Atomic spec '${spec.specCode}' payloadSchema contains positional fields: ${polluted.join(', ')}`,
        })
      }
    }
  }

  const forwardEdges = new Map<string, string[]>()

  for (const spec of specs) {
    const deps: string[] = []
    for (const refCode of spec.upstreamRefSpecs) {
      const target = byCode.get(refCode)
      if (!target) {
        issues.push({
          severity: 'error',
          code: 'MISSING_UPSTREAM_SPEC',
          specCode: spec.specCode,
          message: `Spec '${spec.specCode}' references missing upstream spec '${refCode}'`,
        })
        continue
      }

      const direction = checkReferenceDirection(spec.archetype, target.archetype, {
        relationType:
          spec.archetype === 'LEDGER' && target.archetype === 'DOWNSTREAM_ARRANGEMENT'
            ? 'committedFromWorkspace'
            : undefined,
      })

      if (!direction.allowed) {
        if (spec.archetype === 'ATOMIC' && target.archetype === 'DOWNSTREAM_ARRANGEMENT') {
          coreVerificationPassed = false
        }
        issues.push({
          severity: 'error',
          code: direction.violationCode ?? 'FORBIDDEN_DERIVATION',
          specCode: spec.specCode,
          message: `Spec '${spec.specCode}' (${spec.archetype}) -> '${target.specCode}' (${target.archetype}): ${direction.reason}`,
        })
        continue
      }

      if (direction.derivationOperation !== 'DELTA_FEEDBACK') {
        deps.push(target.specCode)
      }
    }
    forwardEdges.set(spec.specCode, deps)
  }

  // Detect non-feedback cycles
  const visitState = new Map<string, 'visiting' | 'visited'>()
  const hasCycle = (code: string): boolean => {
    const state = visitState.get(code)
    if (state === 'visiting') return true
    if (state === 'visited') return false
    visitState.set(code, 'visiting')
    for (const next of forwardEdges.get(code) ?? []) {
      if (hasCycle(next)) {
        issues.push({
          severity: 'error',
          code: 'WORKFLOW_CAUSAL_CYCLE',
          specCode: code,
          message: `Non-feedback causal cycle detected involving '${code}' -> '${next}'`,
        })
        return true
      }
    }
    visitState.set(code, 'visited')
    return false
  }

  for (const spec of specs) {
    if (!visitState.has(spec.specCode)) {
      hasCycle(spec.specCode)
    }
  }

  return {
    valid: issues.every((issue) => issue.severity !== 'error'),
    coreVerificationPassed,
    checkedSpecs: specs.length,
    issues,
  }
}

/**
 * Built-in Stage 2 & Stage 4 domain templates matching the 4-stage framework matrices.
 */
export function getDomainWorkflowTemplate(
  profile: 'video-production' | 'erp-procurement',
): DomainWorkflowTemplate {
  if (profile === 'video-production') {
    return {
      profile,
      title: 'Video / Animation Production Workflow (5-Archetype Blueprint)',
      tier0Types: [
        {
          typeCode: 'CHAR_MASTER',
          category: 'REFERENCE',
          isTemporal: false,
          payloadSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['character_name', 'style_bible'],
            properties: {
              character_name: { type: 'string', minLength: 1 },
              style_bible: { type: 'string', minLength: 1 },
              palette_hex: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        {
          typeCode: 'STORY_OUTLINE',
          category: 'ASSEMBLY',
          isTemporal: true,
          payloadSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['beat_summary'],
            properties: {
              beat_summary: { type: 'string', minLength: 1 },
              mood: { type: 'string' },
            },
          },
        },
        {
          typeCode: 'SHOT_CUT',
          category: 'PRIMARY',
          isTemporal: true,
          payloadSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['prompt'],
            properties: {
              prompt: { type: 'string', minLength: 1 },
              dialogue: { type: 'string' },
              camera_rig: { type: 'string' },
            },
          },
        },
      ],
      specs: [
        {
          specCode: 'CHARACTER_SPACE_MASTER',
          domainProfile: profile,
          artifactTypeName: '캐릭터·공간 마스터',
          archetype: 'REFERENCE_MASTER',
          numberingBoundary: '표준 에셋 승인 시점',
          idPattern: '^CHAR-[0-9]{4,8}$',
          upstreamRefSpecs: [],
          isolationPolicy: '하위 참조 존재 시 삭제 불가, 외형 개정은 별도 판본 분리',
          linkedTypeCode: 'CHAR_MASTER',
        },
        {
          specCode: 'EPISODE_STORY_OUTLINE',
          domainProfile: profile,
          artifactTypeName: '회차 줄거리 구성안',
          archetype: 'UPSTREAM_ARRANGEMENT',
          numberingBoundary: '회차 기획 착수 시점',
          idPattern: '^PLAN-[A-Z0-9-]+$',
          upstreamRefSpecs: ['CHARACTER_SPACE_MASTER'],
          isolationPolicy: '내부 장면 순서·시간 예산 조율은 채번 변경 없이 자유 수행',
          linkedTypeCode: 'STORY_OUTLINE',
        },
        {
          specCode: 'UNIT_CUT_RENDER',
          domainProfile: profile,
          artifactTypeName: '단위 컷 명세·렌더 본',
          archetype: 'ATOMIC',
          numberingBoundary: '장면의 제작 단위 확정 시점',
          idPattern: '^SHOT-[0-9]{4,8}$',
          upstreamRefSpecs: ['EPISODE_STORY_OUTLINE', 'CHARACTER_SPACE_MASTER'],
          isolationPolicy: '시퀀스 위치 이동 시 불변 유지, 대사·연출 수정 시만 판본 승격',
          linkedTypeCode: 'SHOT_CUT',
          payloadSchema: {
            type: 'object',
            additionalProperties: false,
            required: ['prompt'],
            properties: {
              prompt: { type: 'string', minLength: 1 },
              dialogue: { type: 'string' },
              camera_rig: { type: 'string' },
            },
          },
        },
        {
          specCode: 'SEQUENCE_TIMELINE_ALT',
          domainProfile: profile,
          artifactTypeName: '시퀀스 타임라인 대안',
          archetype: 'DOWNSTREAM_ARRANGEMENT',
          numberingBoundary: '편집 대안 브랜치 개설 시점',
          idPattern: '^WS-[A-Z0-9-]+$',
          upstreamRefSpecs: ['UNIT_CUT_RENDER', 'CHARACTER_SPACE_MASTER', 'PHASE_SEQUENCE_LEDGER'],
          isolationPolicy: '선후 순서와 앞뒤 여백만 변경, 개별 컷 원본은 건드리지 않음',
          linkedTypeCode: null,
        },
        {
          specCode: 'PHASE_SEQUENCE_LEDGER',
          domainProfile: profile,
          artifactTypeName: '단계 확정 시퀀스 원장',
          archetype: 'LEDGER',
          numberingBoundary: '검수 통과 및 핸드오프 시점',
          idPattern: '^SEQ-[0-9]{4}-[0-9]{4,8}$',
          upstreamRefSpecs: ['SEQUENCE_TIMELINE_ALT', 'UNIT_CUT_RENDER'],
          isolationPolicy: '절대 시각 동결 후 수정 금지, 재편집 시 신규 원장 채번 발행',
          linkedTypeCode: null,
        },
      ],
    }
  }

  return {
    profile,
    title: 'Enterprise ERP / Procurement Workflow (5-Archetype Blueprint)',
    tier0Types: [
      {
        typeCode: 'ITEM_MASTER',
        category: 'REFERENCE',
        isTemporal: false,
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['sku_name', 'unit_price'],
          properties: {
            sku_name: { type: 'string', minLength: 1 },
            unit_price: { type: 'number', minimum: 0 },
            vendor_code: { type: 'string' },
          },
        },
      },
      {
        typeCode: 'PLAN_BUDGET_LINE',
        category: 'ASSEMBLY',
        isTemporal: true,
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['line_summary'],
          properties: {
            line_summary: { type: 'string', minLength: 1 },
            cost_center: { type: 'string' },
          },
        },
      },
      {
        typeCode: 'PURCHASE_SPEC',
        category: 'PRIMARY',
        isTemporal: true,
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['item_description', 'quantity'],
          properties: {
            item_description: { type: 'string', minLength: 1 },
            quantity: { type: 'integer', minimum: 1 },
            unit_price: { type: 'number', minimum: 0 },
          },
        },
      },
    ],
    specs: [
      {
        specCode: 'ITEM_VENDOR_MASTER',
        domainProfile: profile,
        artifactTypeName: '품목·거래처·표준 단가 마스터',
        archetype: 'REFERENCE_MASTER',
        numberingBoundary: '표준 등록 및 승인 시점',
        idPattern: '^ITEM-[0-9]{4,8}$',
        upstreamRefSpecs: [],
        isolationPolicy: '하위 전표/발주 존재 시 삭제 불가, 단가 개정은 신규 판본 분리',
        linkedTypeCode: 'ITEM_MASTER',
      },
      {
        specCode: 'ANNUAL_PROCUREMENT_PLAN',
        domainProfile: profile,
        artifactTypeName: '연간 구매·사업 계획서',
        archetype: 'UPSTREAM_ARRANGEMENT',
        numberingBoundary: '예산·기획 수립 개설 시점',
        idPattern: '^PLAN-[A-Z0-9-]+$',
        upstreamRefSpecs: ['ITEM_VENDOR_MASTER'],
        isolationPolicy: '미분화 구매 항목의 우선순위·예산 배분은 자유 조율',
        linkedTypeCode: 'PLAN_BUDGET_LINE',
      },
      {
        specCode: 'PURCHASE_ITEM_SPEC',
        domainProfile: profile,
        artifactTypeName: '개별 구매품목 명세·티켓',
        archetype: 'ATOMIC',
        numberingBoundary: '구상 항목의 발주 단위 확정 시점',
        idPattern: '^POITEM-[0-9]{4,8}$',
        upstreamRefSpecs: ['ANNUAL_PROCUREMENT_PLAN', 'ITEM_VENDOR_MASTER'],
        isolationPolicy: '공정/배차 라우팅 변경 시 불변 유지, 규격 변경 시만 판본 승격',
        linkedTypeCode: 'PURCHASE_SPEC',
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['item_description', 'quantity'],
          properties: {
            item_description: { type: 'string', minLength: 1 },
            quantity: { type: 'integer', minimum: 1 },
            unit_price: { type: 'number', minimum: 0 },
          },
        },
      },
      {
        specCode: 'PRODUCTION_ROUTING_SCHEDULE',
        domainProfile: profile,
        artifactTypeName: '자재명세·공정 라우팅·배차 스케줄',
        archetype: 'DOWNSTREAM_ARRANGEMENT',
        numberingBoundary: '공정·배차 시뮬레이션 작업공간 개설 시점',
        idPattern: '^WS-[A-Z0-9-]+$',
        upstreamRefSpecs: ['PURCHASE_ITEM_SPEC', 'ITEM_VENDOR_MASTER', 'COMMITTED_PO_LEDGER'],
        isolationPolicy: '투입 순서와 리드타임 여백만 조정, 개별 품목 명세 원본 미변경',
        linkedTypeCode: null,
      },
      {
        specCode: 'COMMITTED_PO_LEDGER',
        domainProfile: profile,
        artifactTypeName: '확정 발주서·입고·분개 원장',
        archetype: 'LEDGER',
        numberingBoundary: '승인 및 대외 확정 발행 시점',
        idPattern: '^SEQ-[0-9]{4}-[0-9]{4,8}$',
        upstreamRefSpecs: ['PRODUCTION_ROUTING_SCHEDULE', 'PURCHASE_ITEM_SPEC'],
        isolationPolicy: '확정 후 수정 금지, 정정/취소 시 신규 원장 채번으로 발행',
        linkedTypeCode: null,
      },
    ],
  }
}
