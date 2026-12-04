import { GovernanceExecutionAspect } from '@/application/aspects/GovernanceExecutionAspect.js'
import {
  createWorkflowFrameworkBlueprint,
  ensureWorkflowFrameworkAttributeTypes,
} from '@/application/blueprints/WorkflowFrameworkBlueprint.js'
import {
  ATOMIC_ARTIFACTS_TABLE,
  KEY_ISSUANCE_TABLES,
  KEY_RULES_TABLE,
  PLACEMENT_SLOTS_TABLE,
  REFERENCE_MASTERS_TABLE,
  SEQUENCE_WORKSPACES_TABLE,
  UPSTREAM_PLAN_ITEMS_TABLE,
  UPSTREAM_PLANS_TABLE,
  WORKFLOW_ARCHETYPE_SPECS_TABLE,
  WORKFLOW_FRAMEWORK_TABLES,
} from '@/application/services/EavGovernanceGuard.js'
import { InformationArchitectureService } from '@/application/services/InformationArchitectureService.js'
import type {
  AppliedBlueprintResult,
  InformationArchitectureBlueprint,
  InformationArchitectureDeps,
} from '@/application/services/InformationArchitectureTypes.js'
import type { KeyIssuanceService } from '@/application/services/KeyIssuanceService.js'
import { SequenceLedgerService } from '@/application/services/SequenceLedgerService.js'
import { validateValueAgainstJsonSchema } from '@/core/schema/TableSchemaProjection.js'
import {
  emitTypeSpecFromSchema,
  parseTypeSpecToSchema,
} from '@/core/schema/TypeSpecBidirectionalCodec.js'
import type { NodeId, RelationTypeId, TableId } from '@/core/types/CommonTypes.js'
import type { Attribute } from '@/domain/entities/Attribute.js'
import type { Node } from '@/domain/entities/Node.js'
import { NodeRelation } from '@/domain/entities/NodeRelation.js'
import { RelationType } from '@/domain/entities/RelationType.js'
import {
  compareRankKeys,
  generateRankBetween,
  isValidRankKey,
} from '@/domain/services/LexoRank.js'
import {
  detectAtomicPositionPollution,
  getDomainWorkflowTemplate,
  type TriageDeliverableInput,
  type TriageDeliverableResult,
  triageDeliverable as runDeliverableTriage,
  validateWorkflowWorksheet,
  type WorkflowArchetype,
  type WorkflowArchetypeSpecInput,
  type WorksheetValidationIssue,
} from '@/domain/services/WorkflowArchetypeGrammar.js'
import {
  ConflictException,
  NotFoundException,
  ValidationException,
} from '@/shared/exceptions/DomainException.js'
import { sha256Hex } from '@/shared/utils/portableHash.js'
import type { SafeJsonValue } from '@/shared/utils/safeJson.js'
import type {
  AddPlanItemInput,
  ApplyDomainTemplateResult,
  AtomicPortabilityVerificationResult,
  CreateReferenceMasterInput,
  CreateUpstreamPlanInput,
  ExportTypeSpecOptions,
  ExportTypeSpecResult,
  ImportTypeSpecOptions,
  ImportTypeSpecResult,
  MasterStatus,
  MaterializePlanItemInput,
  MaterializePlanItemResult,
  PlanBudgetSummary,
  PlanItemStatus,
  PlanStatus,
  ReferenceMasterRecord,
  ReorderPlanItemInput,
  ReviseReferenceMasterInput,
  UpstreamPlanItemRecord,
  UpstreamPlanRecord,
  VerifyAtomicPortabilityOptions,
  WorkflowArchetypeSpecRecord,
  WorkflowDesignAuditReport,
} from './WorkflowFrameworkTypes.js'

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sortJson(item))
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJson(record[key])
    }
    return sorted
  }
  return value
}

function canonicalJsonString(value: unknown): string {
  return JSON.stringify(sortJson(value))
}

function generateUuidV4(): string {
  const cryptoObj = globalThis.crypto
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    cryptoObj.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) => String(item))
}

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return String(value)
}

interface HydratedRow {
  node: Node
  attributes: Record<string, unknown>
}

/**
 * Operational service for the 4-Stage Workflow Architecture Framework:
 * 1. Stage 1: 3-question archetype triage & composite decomposition
 * 2. Stage 2 & 4: 5-archetype specification worksheet & domain templates
 * 3. Stage 3: 5 allowed forward derivations (`REFERENCE_BINDING`, `MATERIALIZE_TO_ATOMIC`,
 *    `TOPOLOGICAL_ASSEMBLY`, `INTEGRATE_AND_SEAL`, `DELTA_FEEDBACK`) + 3 forbidden reverse-ref guards
 * 4. Reference Master (`기준 원형`), Upstream Arrangement (`전단 편성 원형`), and live portability audit
 *
 * Strictly zero-dep and zero `node:*` imports so it runs across Node 26, Cloudflare DO, and Browser WASM.
 */
export class WorkflowFrameworkService {
  readonly ledger: SequenceLedgerService
  readonly aspect: GovernanceExecutionAspect
  readonly keyIssuance?: KeyIssuanceService
  private readonly ia: InformationArchitectureService
  private schemaReadyPromise: Promise<AppliedBlueprintResult> | null = null

  constructor(
    private readonly deps: InformationArchitectureDeps,
    ledger?: SequenceLedgerService,
    aspect?: GovernanceExecutionAspect,
    keyIssuance?: KeyIssuanceService,
  ) {
    this.ia = new InformationArchitectureService(deps)
    this.aspect = aspect ?? ledger?.aspect ?? new GovernanceExecutionAspect()
    this.ledger = ledger ?? new SequenceLedgerService(deps, this.aspect)
    this.keyIssuance = keyIssuance
  }

  async ensureSchema(): Promise<AppliedBlueprintResult> {
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = (async () => {
        await ensureWorkflowFrameworkAttributeTypes(this.deps.attributeTypeRepository)
        const result = await this.ia.applyBlueprint(createWorkflowFrameworkBlueprint())
        await this.ledger.ensureSchema()
        return result
      })().catch((error) => {
        this.schemaReadyPromise = null
        throw error
      })
    }
    return await this.schemaReadyPromise
  }

  // =====================================================================
  // Stage 1: 3-Question Deliverable Triage
  // =====================================================================

  triageDeliverable(input: TriageDeliverableInput): TriageDeliverableResult {
    return runDeliverableTriage(input)
  }

  // =====================================================================
  // Stage 2 & 4: Specification Worksheet & Live Design Audit
  // =====================================================================

  async registerArchetypeSpec(
    input: WorkflowArchetypeSpecInput,
  ): Promise<WorkflowArchetypeSpecRecord> {
    return this.aspect.execute(
      'workflow',
      'registerArchetypeSpec',
      async () => {
        const specCode = input.specCode?.trim()
        if (!specCode) {
          throw new ValidationException('specCode is required', { field: 'specCode' })
        }

        const existing = await this.getArchetypeSpec(specCode)
        if (existing) {
          throw new ConflictException(`Workflow archetype spec '${specCode}' already exists`)
        }

        const tableId = await this.requireTableId(WORKFLOW_ARCHETYPE_SPECS_TABLE)
        const created = await this.deps.createNodeUseCase.execute({
          tableId,
          content: specCode,
          title: input.artifactTypeName,
          attributes: {
            spec_code: specCode,
            domain_profile: input.domainProfile,
            artifact_type_name: input.artifactTypeName,
            archetype: input.archetype,
            numbering_boundary: input.numberingBoundary,
            id_pattern: input.idPattern,
            upstream_ref_specs: input.upstreamRefSpecs ?? [],
            isolation_policy: input.isolationPolicy,
            linked_type_code: input.linkedTypeCode ?? null,
          },
        })

        return this.toSpecRecord(created.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { specCode: input.specCode, archetype: input.archetype },
      },
    )
  }

  async getArchetypeSpec(specCode: string): Promise<WorkflowArchetypeSpecRecord | null> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(WORKFLOW_ARCHETYPE_SPECS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) => row.attributes.spec_code === specCode || row.node.getContent() === specCode,
    )
    return match ? this.toSpecRecordFromHydrated(match) : null
  }

  async listArchetypeSpecs(domainProfile?: string): Promise<WorkflowArchetypeSpecRecord[]> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(WORKFLOW_ARCHETYPE_SPECS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .map((row) => this.toSpecRecordFromHydrated(row))
      .filter((spec) => !domainProfile || spec.domainProfile === domainProfile)
      .sort((a, b) => a.specCode.localeCompare(b.specCode))
  }

  async applyDomainTemplate(
    profile: 'video-production' | 'erp-procurement',
  ): Promise<ApplyDomainTemplateResult> {
    return this.aspect.execute(
      'workflow',
      'applyDomainTemplate',
      async () => {
        const template = getDomainWorkflowTemplate(profile)
        const registeredTypes: string[] = []
        const registeredSpecs: WorkflowArchetypeSpecRecord[] = []

        for (const typeDef of template.tier0Types) {
          const existingType = await this.ledger.getArtifactType(typeDef.typeCode)
          if (!existingType) {
            await this.ledger.defineArtifactType(typeDef)
          }
          registeredTypes.push(typeDef.typeCode)
        }

        for (const spec of template.specs) {
          const existingSpec = await this.getArchetypeSpec(spec.specCode)
          if (existingSpec) {
            registeredSpecs.push(existingSpec)
          } else {
            registeredSpecs.push(await this.registerArchetypeSpec(spec))
          }
        }

        return {
          profile,
          title: template.title,
          registeredTypes,
          registeredSpecs,
        }
      },
      {
        before: () => this.ensureSchema(),
        metadata: { profile },
      },
    )
  }

  async validateWorkflowDesign(
    domainProfile?: string,
  ): Promise<WorkflowDesignAuditReport> {
    await this.ensureSchema()
    const specs = await this.listArchetypeSpecs(domainProfile)
    const typeDefs = await this.ledger.listArtifactTypes()
    const typeDefByCode = new Map(typeDefs.map((td) => [td.typeCode, td]))

    const enrichedSpecs: WorkflowArchetypeSpecInput[] = specs.map((spec) => ({
      ...spec,
      payloadSchema: spec.linkedTypeCode
        ? typeDefByCode.get(spec.linkedTypeCode)?.payloadSchema
        : undefined,
    }))

    const worksheetReport = validateWorkflowWorksheet(enrichedSpecs)
    const issues: WorksheetValidationIssue[] = [...worksheetReport.issues]
    let coreVerificationPassed = worksheetReport.coreVerificationPassed

    // Audit live atomic_artifacts nodes for positional pollution or forbidden reverse edges
    const artifactsTableId = await this.requireTableId(ATOMIC_ARTIFACTS_TABLE)
    const artifactRows = await this.loadHydratedRows(artifactsTableId)
    const workspacesTableId = await this.requireTableId(SEQUENCE_WORKSPACES_TABLE)
    const slotsTableId = await this.requireTableId(PLACEMENT_SLOTS_TABLE)
    const downstreamNodeIds = new Set<string>([
      ...(await this.loadAllTableNodes(workspacesTableId as TableId)).map((n) =>
        String(n.getId()),
      ),
      ...(await this.loadAllTableNodes(slotsTableId as TableId)).map((n) =>
        String(n.getId()),
      ),
    ])

    for (const row of artifactRows) {
      const payload = asRecord(row.attributes.payload)
      const polluted = detectAtomicPositionPollution(payload)
      if (polluted.length > 0) {
        coreVerificationPassed = false
        issues.push({
          severity: 'error',
          code: 'ATOMIC_POSITION_POLLUTION',
          message: `Atomic artifact '${String(row.attributes.lineage_id ?? row.node.getContent())}' payload contains positional fields: ${polluted.join(', ')}`,
        })
      }

      const outgoing = await this.deps.nodeRelationRepository.findBySourceNodeId(
        row.node.getId() as NodeId,
      )
      for (const rel of outgoing) {
        const targetId = String(rel.getTargetNodeId() ?? '')
        if (downstreamNodeIds.has(targetId)) {
          coreVerificationPassed = false
          issues.push({
            severity: 'error',
            code: 'FORBIDDEN_ATOMIC_TO_DOWNSTREAM',
            message: `Atomic artifact '${String(row.attributes.lineage_id ?? row.node.getContent())}' has a forbidden relation to downstream node '${targetId}'`,
          })
        }
      }
    }

    return {
      valid: issues.every((issue) => issue.severity !== 'error'),
      coreVerificationPassed,
      checkedSpecs: specs.length,
      checkedAtomicArtifacts: artifactRows.length,
      issues,
    }
  }

  // =====================================================================
  // Reference Master (기준 원형)
  // =====================================================================

  private async resolveOrAllocateCode(
    explicitCode: string | undefined,
    fieldName: string,
    ruleCode: string | undefined,
    options: {
      targetTable: string
      targetColumn: string
      domainKey?: string
      idempotencyKey?: string
    },
  ): Promise<string> {
    const trimmed = explicitCode?.trim()
    if (trimmed) return trimmed
    const normalizedRule = ruleCode?.trim()
    if (!normalizedRule) {
      throw new ValidationException(`${fieldName} (or keyRuleCode) is required`, {
        field: fieldName,
      })
    }
    if (!this.keyIssuance) {
      throw new ValidationException(
        `keyRuleCode '${normalizedRule}' cannot be used because KeyIssuanceService is not configured`,
        { field: 'keyRuleCode' },
      )
    }
    const issued = await this.keyIssuance.allocateKey({
      ruleCode: normalizedRule,
      domainKey: options.domainKey,
      idempotencyKey: options.idempotencyKey,
      targetTable: options.targetTable,
      targetColumn: options.targetColumn,
    })
    return issued.record.issuedKey
  }

  async createReferenceMaster(
    input: CreateReferenceMasterInput,
  ): Promise<ReferenceMasterRecord> {
    return this.aspect.execute(
      'workflow',
      'createReferenceMaster',
      async () => {
        const masterCode = await this.resolveOrAllocateCode(
          input.masterCode,
          'masterCode',
          input.keyRuleCode,
          {
            targetTable: REFERENCE_MASTERS_TABLE,
            targetColumn: 'master_code',
            domainKey: input.domainKey,
            idempotencyKey: input.idempotencyKey,
          },
        )
        const typeCode = input.typeCode?.trim()
        const revisionNo = input.revisionNo ?? 1
        const status: MasterStatus = input.status ?? 'DRAFT'

        if (!typeCode) throw new ValidationException('typeCode is required', { field: 'typeCode' })

        const typeDef = await this.ledger.getArtifactType(typeCode)
        if (!typeDef) {
          throw new NotFoundException(`Artifact type '${typeCode}' is not defined in Tier 0`)
        }

        const validation = validateValueAgainstJsonSchema(
          input.payload,
          typeDef.payloadSchema,
          '#/payload',
        )
        if (!validation.valid) {
          throw new ValidationException(
            `Reference master payload failed Tier 0 '${typeCode}' validation: ${validation.errors[0]?.message ?? 'invalid payload'}`,
            { validationErrors: validation.errors, typeCode },
          )
        }

        const masterId = input.masterId?.trim() || generateUuidV4()
        const contentSha256 =
          input.contentSha256?.trim() ||
          sha256Hex(
            canonicalJsonString({
              type_code: typeCode,
              master_code: masterCode,
              revision_no: revisionNo,
              payload: input.payload,
            }),
          )

        const tableId = await this.requireTableId(REFERENCE_MASTERS_TABLE)
        const existingRows = await this.loadHydratedRows(tableId)
        for (const row of existingRows) {
          if (row.attributes.master_id === masterId) {
            throw new ConflictException(`Reference master with master_id '${masterId}' already exists`)
          }
          if (
            row.attributes.master_code === masterCode &&
            Number(row.attributes.revision_no) === revisionNo
          ) {
            throw new ConflictException(
              `Reference master '${masterCode}' revision ${revisionNo} already exists`,
            )
          }
        }

        const created = await this.deps.createNodeUseCase.execute({
          tableId,
          content: `${masterCode}#r${revisionNo}`,
          title: `${masterCode} rev ${revisionNo}`,
          attributes: {
            master_id: masterId,
            master_code: masterCode,
            type_code: typeCode,
            type_def_node_id: typeDef.nodeId,
            revision_no: revisionNo,
            status,
            content_sha256: contentSha256,
            payload: input.payload,
          },
        })

        return this.toMasterRecord(created.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { masterCode: input.masterCode, typeCode: input.typeCode },
      },
    )
  }

  async approveReferenceMaster(
    masterIdOrCode: string,
  ): Promise<ReferenceMasterRecord> {
    return this.aspect.execute(
      'workflow',
      'approveReferenceMaster',
      async () => {
        const existing = await this.requireMaster(masterIdOrCode)
        if (existing.status === 'APPROVED') return existing
        if (existing.status === 'DEPRECATED') {
          throw new ValidationException(
            `Deprecated reference master '${existing.masterCode}' rev ${existing.revisionNo} cannot be approved`,
          )
        }
        const updated = await this.requireUpdateNodeUseCase().execute(existing.nodeId, {
          attributes: { status: 'APPROVED' },
        })
        return this.toMasterRecord(updated.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { masterIdOrCode },
      },
    )
  }

  async deprecateReferenceMaster(
    masterIdOrCode: string,
  ): Promise<ReferenceMasterRecord> {
    await this.ensureSchema()
    const existing = await this.requireMaster(masterIdOrCode)
    if (existing.status === 'DEPRECATED') return existing
    const updated = await this.requireUpdateNodeUseCase().execute(existing.nodeId, {
      attributes: { status: 'DEPRECATED' },
    })
    return this.toMasterRecord(updated.node)
  }

  async reviseReferenceMaster(
    masterCode: string,
    input: ReviseReferenceMasterInput,
  ): Promise<ReferenceMasterRecord> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(REFERENCE_MASTERS_TABLE)
    const rows = (await this.loadHydratedRows(tableId))
      .filter((row) => row.attributes.master_code === masterCode)
      .map((row) => this.toMasterRecordFromHydrated(row))
      .sort((a, b) => a.revisionNo - b.revisionNo)

    if (rows.length === 0) {
      throw new NotFoundException(`No reference_masters found for code '${masterCode}'`)
    }
    const latest = rows[rows.length - 1] as ReferenceMasterRecord
    const created = await this.createReferenceMaster({
      masterId: input.masterId,
      masterCode,
      typeCode: latest.typeCode,
      revisionNo: latest.revisionNo + 1,
      status: input.status ?? 'APPROVED',
      contentSha256: input.contentSha256,
      payload: input.payload,
    })

    await this.createGraphRelation(
      tableId as TableId,
      created.nodeId as NodeId,
      latest.nodeId as NodeId,
      'revises',
      {
        masterCode,
        fromRevision: created.revisionNo,
        toRevision: latest.revisionNo,
      },
    )

    return created
  }

  async getReferenceMaster(
    masterIdOrCode: string,
  ): Promise<ReferenceMasterRecord | null> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(REFERENCE_MASTERS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const exactMatch = rows.find(
      (row) =>
        row.attributes.master_id === masterIdOrCode ||
        String(row.node.getId()) === masterIdOrCode ||
        row.node.getContent() === masterIdOrCode,
    )
    if (exactMatch) {
      return this.toMasterRecordFromHydrated(exactMatch)
    }

    // Match by master_code (prefer highest APPROVED revision, else highest revision)
    const codeMatches = rows
      .filter((row) => row.attributes.master_code === masterIdOrCode)
      .map((row) => this.toMasterRecordFromHydrated(row))
      .sort((a, b) => b.revisionNo - a.revisionNo)
    if (codeMatches.length === 0) return null
    return (
      codeMatches.find((m) => m.status === 'APPROVED') ?? codeMatches[0] ?? null
    )
  }

  async listReferenceMasters(): Promise<ReferenceMasterRecord[]> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(REFERENCE_MASTERS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .map((row) => this.toMasterRecordFromHydrated(row))
      .sort(
        (a, b) =>
          a.masterCode.localeCompare(b.masterCode) || a.revisionNo - b.revisionNo,
      )
  }

  // =====================================================================
  // Upstream Arrangement (전단 편성 원형) & Derivations #1-#2
  // =====================================================================

  async createUpstreamPlan(
    input: CreateUpstreamPlanInput,
  ): Promise<UpstreamPlanRecord> {
    return this.aspect.execute(
      'workflow',
      'createUpstreamPlan',
      async () => {
        const planCode = await this.resolveOrAllocateCode(
          input.planCode,
          'planCode',
          input.keyRuleCode,
          {
            targetTable: UPSTREAM_PLANS_TABLE,
            targetColumn: 'plan_code',
            domainKey: input.domainKey,
            idempotencyKey: input.idempotencyKey,
          },
        )

        const existing = await this.getUpstreamPlan(planCode)
        if (existing) {
          throw new ConflictException(`Upstream plan '${planCode}' already exists`)
        }

        const boundMasters = await this.resolveApprovedMasters(input.boundMasterIds ?? [])
        const boundMasterIds = boundMasters.map((m) => m.masterId)

        const planId = input.planId?.trim() || generateUuidV4()
        const tableId = await this.requireTableId(UPSTREAM_PLANS_TABLE)
        const created = await this.deps.createNodeUseCase.execute({
          tableId,
          content: planCode,
          title: input.title,
          attributes: {
            plan_id: planId,
            plan_code: planCode,
            title: input.title,
            status: input.status ?? 'PLANNING',
            total_budget_ms: input.totalBudgetMs,
            bound_master_ids: boundMasterIds,
          },
        })

        for (const master of boundMasters) {
          await this.createGraphRelation(
            tableId as TableId,
            String(created.node.id) as NodeId,
            master.nodeId as NodeId,
            'bindsReference',
            { planCode, masterCode: master.masterCode, masterId: master.masterId },
          )
        }

        return this.toUpstreamPlanRecord(created.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { planCode: input.planCode },
      },
    )
  }

  async getUpstreamPlan(planIdOrCode: string): Promise<UpstreamPlanRecord | null> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(UPSTREAM_PLANS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) =>
        row.attributes.plan_id === planIdOrCode ||
        row.attributes.plan_code === planIdOrCode ||
        String(row.node.getId()) === planIdOrCode,
    )
    return match ? this.toUpstreamPlanRecordFromHydrated(match) : null
  }

  async addPlanItem(input: AddPlanItemInput): Promise<UpstreamPlanItemRecord> {
    await this.ensureSchema()
    const plan = await this.requireUpstreamPlan(input.planIdOrCode)
    const typeDef = await this.ledger.getArtifactType(input.targetTypeCode)
    if (!typeDef) {
      throw new NotFoundException(
        `Target Tier 0 type '${input.targetTypeCode}' does not exist`,
      )
    }

    const boundMasters = await this.resolveApprovedMasters(input.boundMasterIds ?? [])
    const boundMasterIds = boundMasters.map((m) => m.masterId)

    const existingItems = await this.loadPlanItems(plan.planId)
    const rankKey = this.resolveTargetPlanRankKey(
      existingItems,
      undefined,
      input.rankKey,
      input.beforeItemId,
      input.afterItemId,
    )

    const itemId = input.itemId?.trim() || generateUuidV4()
    const tableId = await this.requireTableId(UPSTREAM_PLAN_ITEMS_TABLE)
    const created = await this.deps.createNodeUseCase.execute({
      tableId,
      content: `${plan.planId}::${rankKey}`,
      title: input.title,
      attributes: {
        item_id: itemId,
        plan_id: plan.planId,
        plan_node_id: plan.nodeId,
        rank_key: rankKey,
        title: input.title,
        budget_ms: input.budgetMs,
        target_type_code: input.targetTypeCode,
        draft_spec: input.draftSpec,
        bound_master_ids: boundMasterIds,
        status: input.status ?? 'CONCEPT',
        materialized_artifact_id: null,
        materialized_lineage_id: null,
      },
    })

    for (const master of boundMasters) {
      await this.createGraphRelation(
        tableId as TableId,
        String(created.node.id) as NodeId,
        master.nodeId as NodeId,
        'bindsReference',
        { itemId, masterCode: master.masterCode, masterId: master.masterId },
      )
    }

    return this.toPlanItemRecord(created.node)
  }

  async reorderPlanItem(
    input: ReorderPlanItemInput,
  ): Promise<UpstreamPlanItemRecord> {
    await this.ensureSchema()
    const item = await this.requirePlanItem(input.itemId)
    const otherItems = (await this.loadPlanItems(item.planId)).filter(
      (candidate) => candidate.itemId !== item.itemId,
    )
    const nextRankKey = this.resolveTargetPlanRankKey(
      otherItems,
      item.rankKey,
      input.rankKey,
      input.beforeItemId,
      input.afterItemId,
    )
    if (nextRankKey === item.rankKey) return item

    const updated = await this.requireUpdateNodeUseCase().execute(item.nodeId, {
      content: `${item.planId}::${nextRankKey}`,
      attributes: { rank_key: nextRankKey },
    })
    return this.toPlanItemRecord(updated.node)
  }

  async getPlanBudgetSummary(planIdOrCode: string): Promise<PlanBudgetSummary> {
    await this.ensureSchema()
    const plan = await this.requireUpstreamPlan(planIdOrCode)
    const items = await this.loadPlanItems(plan.planId)
    const allocatedBudgetMs = items
      .filter((item) => item.status !== 'DROPPED')
      .reduce((sum, item) => sum + item.budgetMs, 0)
    const remainingBudgetMs = plan.totalBudgetMs - allocatedBudgetMs
    return {
      plan,
      items,
      totalBudgetMs: plan.totalBudgetMs,
      allocatedBudgetMs,
      remainingBudgetMs,
      overBudget: remainingBudgetMs < 0,
    }
  }

  /**
   * Derivation #2 (`전단 편성 -> 원자`): Materializes an upstream arrangement item into
   * a position-agnostic Tier 1 `atomic_artifacts` record, inheriting approved `bindsReference`
   * bindings and recording a `materializedFrom` lineage edge.
   */
  async materializePlanItem(
    input: MaterializePlanItemInput,
  ): Promise<MaterializePlanItemResult> {
    return this.aspect.execute(
      'workflow',
      'materializePlanItem',
      async () => {
        const item = await this.requirePlanItem(input.itemId)
        if (item.status === 'MATERIALIZED') {
          throw new ConflictException(
            `Plan item '${item.itemId}' is already materialized as '${item.materializedLineageId ?? item.materializedArtifactId ?? 'unknown'}'`,
          )
        }
        if (item.status === 'DROPPED') {
          throw new ValidationException(
            `Dropped plan item '${item.itemId}' cannot be materialized`,
          )
        }

        const mergedPayload: Record<string, unknown> = {
          ...item.draftSpec,
          ...(input.payloadOverride ?? {}),
        }
        const pollutedKeys = detectAtomicPositionPollution(mergedPayload)
        if (pollutedKeys.length > 0) {
          throw new ValidationException(
            `Materialized atomic payload must not contain positional/timeline fields: ${pollutedKeys.join(', ')}`,
            { code: 'ATOMIC_POSITION_POLLUTION', pollutedKeys },
          )
        }

        const plan = await this.requireUpstreamPlan(item.planId)
        const inheritedMasterIds = Array.from(
          new Set([...plan.boundMasterIds, ...item.boundMasterIds]),
        )
        const inheritedMasters = await this.resolveApprovedMasters(inheritedMasterIds)

        const resolvedLineageId = await this.resolveOrAllocateCode(
          input.lineageId,
          'lineageId',
          input.keyRuleCode,
          {
            targetTable: ATOMIC_ARTIFACTS_TABLE,
            targetColumn: 'lineage_id',
            domainKey: input.domainKey,
            idempotencyKey: input.idempotencyKey ?? `materialize:${item.itemId}`,
          },
        )

        const artifact = await this.ledger.createArtifact({
          typeCode: item.targetTypeCode,
          lineageId: resolvedLineageId,
          status: input.sealImmediately ? 'SEALED' : 'DRAFT',
          intrinsicDurationMs:
            input.intrinsicDurationMs !== undefined
              ? input.intrinsicDurationMs
              : item.budgetMs,
          storageUri: input.storageUri ?? null,
          payload: mergedPayload,
        })

        const artifactsTableId = await this.requireTableId(ATOMIC_ARTIFACTS_TABLE)
        await this.createGraphRelation(
          artifactsTableId as TableId,
          artifact.nodeId as NodeId,
          item.nodeId as NodeId,
          'materializedFrom',
          {
            itemId: item.itemId,
            planId: item.planId,
            lineageId: artifact.contract.lineage_id,
          },
        )

        for (const master of inheritedMasters) {
          await this.createGraphRelation(
            artifactsTableId as TableId,
            artifact.nodeId as NodeId,
            master.nodeId as NodeId,
            'bindsReference',
            {
              lineageId: artifact.contract.lineage_id,
              masterCode: master.masterCode,
              masterId: master.masterId,
            },
          )
        }

        const updatedItemNode = await this.requireUpdateNodeUseCase().execute(item.nodeId, {
          attributes: {
            status: 'MATERIALIZED',
            materialized_artifact_id: artifact.contract.artifact_id,
            materialized_lineage_id: artifact.contract.lineage_id,
          },
        })

        return {
          planItem: this.toPlanItemRecord(updatedItemNode.node),
          artifact,
          inheritedMasterIds: inheritedMasters.map((m) => m.masterId),
        }
      },
      {
        before: () => this.ensureSchema(),
        metadata: { itemId: input.itemId, lineageId: input.lineageId },
      },
    )
  }

  // =====================================================================
  // Derivation #1 Direct Bindings & Atomic Portability Verification
  // =====================================================================

  async bindReferenceToArtifact(
    artifactIdOrNodeId: string,
    masterIdOrCode: string,
  ): Promise<void> {
    await this.ensureSchema()
    const artifact = await this.ledger.getArtifact(artifactIdOrNodeId)
    if (!artifact) {
      throw new NotFoundException(`Atomic artifact '${artifactIdOrNodeId}' not found`)
    }
    const [master] = await this.resolveApprovedMasters([masterIdOrCode])
    if (!master) return
    const artifactsTableId = await this.requireTableId(ATOMIC_ARTIFACTS_TABLE)
    await this.createGraphRelation(
      artifactsTableId as TableId,
      artifact.nodeId as NodeId,
      master.nodeId as NodeId,
      'bindsReference',
      {
        lineageId: artifact.contract.lineage_id,
        masterCode: master.masterCode,
        masterId: master.masterId,
      },
    )
  }

  async bindReferenceToWorkspace(
    workspaceIdOrCode: string,
    masterIdOrCode: string,
  ): Promise<void> {
    await this.ensureSchema()
    const workspace = await this.ledger.getWorkspace(workspaceIdOrCode)
    if (!workspace) {
      throw new NotFoundException(`Sequence workspace '${workspaceIdOrCode}' not found`)
    }
    const [master] = await this.resolveApprovedMasters([masterIdOrCode])
    if (!master) return
    const workspacesTableId = await this.requireTableId(SEQUENCE_WORKSPACES_TABLE)
    await this.createGraphRelation(
      workspacesTableId as TableId,
      workspace.nodeId as NodeId,
      master.nodeId as NodeId,
      'bindsReference',
      {
        workspaceCode: workspace.workspaceCode,
        masterCode: master.masterCode,
        masterId: master.masterId,
      },
    )
  }

  /**
   * Core Framework Verification Gate: places an existing `SEALED` atomic artifact
   * into an alternative workspace and confirms its `lineage_id`, `revision_no`,
   * `content_sha256`, `payload`, and `updatedAt` remain byte-for-byte unchanged.
   */
  async verifyAtomicPortability(
    artifactIdOrNodeId: string,
    workspaceIdOrCode: string,
    options: VerifyAtomicPortabilityOptions = {},
  ): Promise<AtomicPortabilityVerificationResult> {
    await this.ensureSchema()
    const artifactBefore = await this.ledger.getArtifact(artifactIdOrNodeId)
    if (!artifactBefore) {
      throw new NotFoundException(`Atomic artifact '${artifactIdOrNodeId}' not found`)
    }

    const effectiveDurationMs =
      options.effectiveDurationMs ??
      artifactBefore.contract.intrinsic_duration_ms ??
      1000

    const slot = await this.ledger.insertSlot({
      workspaceIdOrCode,
      trackCode: options.trackCode,
      rankKey: options.rankKey,
      lineageId: artifactBefore.contract.lineage_id,
      pinnedArtifactId: artifactBefore.contract.artifact_id,
      pinPolicy: options.pinPolicy ?? 'PINNED',
      preGapMs: options.preGapMs ?? 0,
      trimInMs: options.trimInMs ?? 0,
      effectiveDurationMs,
    })

    const artifactAfter = await this.ledger.getArtifact(
      artifactBefore.contract.artifact_id,
    )
    if (!artifactAfter) {
      throw new NotFoundException('Atomic artifact disappeared after slot placement')
    }

    const portable =
      artifactBefore.updatedAt === artifactAfter.updatedAt &&
      canonicalJsonString(artifactBefore.contract) ===
        canonicalJsonString(artifactAfter.contract)

    return {
      portable,
      slot,
      artifactBefore,
      artifactAfter,
    }
  }

  // =====================================================================
  // Bidirectional TypeSpec (.tsp) Schema Build & Export
  // =====================================================================

  async importTypeSpec(
    tspSource: string,
    options: ImportTypeSpecOptions = {},
  ): Promise<ImportTypeSpecResult> {
    return this.aspect.execute(
      'workflow',
      'importTypeSpec',
      async () => {
        return await this.executeImportTypeSpec(tspSource, options)
      },
      {
        metadata: { dryRun: Boolean(options.dryRun) },
      },
    )
  }

  private async executeImportTypeSpec(
    tspSource: string,
    options: ImportTypeSpecOptions = {},
  ): Promise<ImportTypeSpecResult> {
    const dryRun = Boolean(options.dryRun)
    const parsed = parseTypeSpecToSchema(tspSource)

    if (!parsed.ok) {
      if (dryRun) {
        return {
          ok: false,
          dryRun: true,
          namespace: parsed.bundle.namespace,
          diagnostics: parsed.diagnostics,
          registeredTypes: [],
          updatedTypes: [],
          registeredSpecs: [],
          updatedSpecs: [],
          appliedTables: [],
        }
      }
      const firstErr = parsed.diagnostics.find((d) => d.severity === 'error')
      throw new ValidationException(
        `Invalid TypeSpec schema${firstErr?.line ? ` at line ${firstErr.line}:${firstErr.column ?? 1}` : ''}: ${firstErr?.message ?? 'parse error'}`,
        { diagnostics: parsed.diagnostics },
      )
    }

    const { bundle } = parsed
    const validateDesign = options.validateDesign !== false
    const worksheetPreview =
      validateDesign && bundle.workflowSpecs.length > 0
        ? validateWorkflowWorksheet(bundle.workflowSpecs)
        : undefined

    if (worksheetPreview && !worksheetPreview.valid && !dryRun) {
      throw new ValidationException(
        `Workflow worksheet validation failed for TypeSpec '${bundle.namespace}': ${worksheetPreview.issues[0]?.message ?? 'invalid design'}`,
        { issues: worksheetPreview.issues },
      )
    }

    const appliedTablesList =
      options.applyBlueprint !== false && bundle.blueprint
        ? bundle.blueprint.tables.map((t) => t.identifier)
        : []

    if (dryRun) {
      return {
        ok: worksheetPreview ? worksheetPreview.valid : true,
        dryRun: true,
        namespace: bundle.namespace,
        diagnostics: parsed.diagnostics,
        registeredTypes: bundle.tier0Types.map((td) => td.typeCode),
        updatedTypes: [],
        registeredSpecs: bundle.workflowSpecs.map((spec) => spec.specCode),
        updatedSpecs: [],
        ...(bundle.keyRules && bundle.keyRules.length > 0
          ? { registeredKeyRules: bundle.keyRules.map((rule) => rule.ruleCode) }
          : {}),
        appliedTables: appliedTablesList,
        ...(worksheetPreview
          ? {
              designAudit: {
                valid: worksheetPreview.valid,
                coreVerificationPassed: worksheetPreview.coreVerificationPassed,
                checkedSpecs: worksheetPreview.checkedSpecs,
                checkedAtomicArtifacts: 0,
                issues: worksheetPreview.issues,
              },
            }
          : {}),
      }
    }

    await this.ensureSchema()

    const appliedTables: string[] = []
    if (
      options.applyBlueprint !== false &&
      bundle.blueprint &&
      bundle.blueprint.tables.length > 0
    ) {
      const applied = await this.ia.applyBlueprint(bundle.blueprint, {
        updateExistingColumns: Boolean(options.overwriteExisting),
      })
      appliedTables.push(...Object.keys(applied.tables))
    }

    const registeredTypes: string[] = []
    const updatedTypes: string[] = []
    for (const typeDef of bundle.tier0Types) {
      const existing = await this.ledger.getArtifactType(typeDef.typeCode)
      if (!existing) {
        await this.ledger.defineArtifactType(typeDef)
        registeredTypes.push(typeDef.typeCode)
      } else if (options.overwriteExisting) {
        await this.ledger.updateArtifactType(typeDef.typeCode, {
          category: typeDef.category,
          isTemporal: typeDef.isTemporal,
          payloadSchema: typeDef.payloadSchema,
        })
        updatedTypes.push(typeDef.typeCode)
      }
    }

    const registeredSpecs: string[] = []
    const updatedSpecs: string[] = []
    for (const spec of bundle.workflowSpecs) {
      const existing = await this.getArchetypeSpec(spec.specCode)
      if (!existing) {
        await this.registerArchetypeSpec(spec)
        registeredSpecs.push(spec.specCode)
      } else if (options.overwriteExisting) {
        await this.requireUpdateNodeUseCase().execute(existing.nodeId, {
          content: spec.specCode,
          title: spec.artifactTypeName,
          attributes: {
            spec_code: spec.specCode,
            domain_profile: spec.domainProfile,
            artifact_type_name: spec.artifactTypeName,
            archetype: spec.archetype,
            numbering_boundary: spec.numberingBoundary,
            id_pattern: spec.idPattern,
            upstream_ref_specs: spec.upstreamRefSpecs ?? [],
            isolation_policy: spec.isolationPolicy,
            linked_type_code: spec.linkedTypeCode ?? null,
          },
        })
        updatedSpecs.push(spec.specCode)
      }
    }

    const registeredKeyRules: string[] = []
    if (this.keyIssuance && bundle.keyRules && bundle.keyRules.length > 0) {
      for (const rule of bundle.keyRules) {
        const existingRule = await this.keyIssuance.getRule(rule.ruleCode)
        if (!existingRule || options.overwriteExisting) {
          await this.keyIssuance.registerRule(rule)
          if (!existingRule) {
            registeredKeyRules.push(rule.ruleCode)
          }
        }
      }
    }

    let designAudit: WorkflowDesignAuditReport | undefined
    if (validateDesign && bundle.workflowSpecs.length > 0) {
      const profileSet = new Set(bundle.workflowSpecs.map((s) => s.domainProfile))
      const singleProfile =
        profileSet.size === 1 ? Array.from(profileSet)[0] : undefined
      designAudit = await this.validateWorkflowDesign(singleProfile)
    }

    return {
      ok: designAudit ? designAudit.valid : true,
      dryRun: false,
      namespace: bundle.namespace,
      diagnostics: parsed.diagnostics,
      registeredTypes,
      updatedTypes,
      registeredSpecs,
      updatedSpecs,
      ...(registeredKeyRules.length > 0 ? { registeredKeyRules } : {}),
      appliedTables,
      ...(designAudit ? { designAudit } : {}),
    }
  }

  async exportTypeSpec(
    options: ExportTypeSpecOptions = {},
  ): Promise<ExportTypeSpecResult> {
    return this.aspect.execute(
      'workflow',
      'exportTypeSpec',
      async () => {
        return await this.executeExportTypeSpec(options)
      },
      {
        before: () => this.ensureSchema(),
        metadata: {
          domainProfile: options.domainProfile,
          namespace: options.namespace,
        },
      },
    )
  }

  private async executeExportTypeSpec(
    options: ExportTypeSpecOptions = {},
  ): Promise<ExportTypeSpecResult> {
    const specs = await this.listArchetypeSpecs(options.domainProfile)
    const allTier0 = await this.ledger.listArtifactTypes()
    const linkedCodes = new Set(
      specs
        .map((spec) => spec.linkedTypeCode)
        .filter((code): code is string => typeof code === 'string' && code.length > 0),
    )

    const filteredTier0 =
      options.domainProfile && specs.length > 0
        ? allTier0.filter((td) => linkedCodes.has(td.typeCode))
        : allTier0

    const tier0Templates = filteredTier0.map((td) => ({
      typeCode: td.typeCode,
      category: td.category,
      isTemporal: td.isTemporal,
      payloadSchema: td.payloadSchema,
    }))

    const specInputs: WorkflowArchetypeSpecInput[] = specs.map((spec) => ({
      specCode: spec.specCode,
      domainProfile: spec.domainProfile,
      artifactTypeName: spec.artifactTypeName,
      archetype: spec.archetype,
      numberingBoundary: spec.numberingBoundary,
      idPattern: spec.idPattern,
      upstreamRefSpecs: spec.upstreamRefSpecs,
      isolationPolicy: spec.isolationPolicy,
      linkedTypeCode: spec.linkedTypeCode,
    }))

    let blueprint: InformationArchitectureBlueprint | undefined
    if (options.includeEavTables !== false) {
      const exported = await this.ia.exportBlueprint({
        includeDocs: false,
        tableIdentifiers: options.tableIdentifiers,
      })

      const systemTables = new Set<string>([
        ...Object.values(WORKFLOW_FRAMEWORK_TABLES),
        ...Object.values(KEY_ISSUANCE_TABLES),
        'ai_memories',
        'ai_memory_topics',
        'ui_views',
      ])
      const explicitFilter =
        options.tableIdentifiers && options.tableIdentifiers.length > 0
          ? new Set(options.tableIdentifiers)
          : null

      const tables = exported.tables
        .filter((table) => {
          if (options.includeSystemTables) return true
          if (explicitFilter) return explicitFilter.has(table.identifier)
          return !systemTables.has(table.identifier)
        })
        .map((table) => ({
          identifier: table.identifier,
          ...(table.description ? { description: table.description } : {}),
          ...(table.attributes ? { attributes: table.attributes } : {}),
        }))

      if (tables.length > 0) {
        blueprint = {
          name: exported.name,
          tables,
        }
      }
    }

    let exportedKeyRules:
      | Awaited<ReturnType<KeyIssuanceService['listRules']>>
      | undefined
    if (this.keyIssuance) {
      const keyRulesTable =
        await this.deps.tableRepository.findByIdentifier(KEY_RULES_TABLE)
      if (keyRulesTable) {
        const rules = await this.keyIssuance.listRules()
        if (rules.length > 0) {
          exportedKeyRules = rules
        }
      }
    }

    const namespace = options.namespace?.trim() || 'BunGraphDb.Schema'
    const tsp = emitTypeSpecFromSchema(
      {
        codecVersion: '1.0.0',
        namespace,
        ...(options.headerDoc ? { doc: options.headerDoc } : {}),
        enums: [],
        tier0Types: tier0Templates,
        workflowSpecs: specInputs,
        ...(exportedKeyRules ? { keyRules: exportedKeyRules } : {}),
        ...(blueprint ? { blueprint } : {}),
      },
      {
        namespace,
        ...(options.headerDoc ? { headerDoc: options.headerDoc } : {}),
      },
    )

    return {
      namespace,
      tsp,
      counts: {
        tier0Types: tier0Templates.length,
        workflowSpecs: specInputs.length,
        ...(exportedKeyRules ? { keyRules: exportedKeyRules.length } : {}),
        eavTables: blueprint?.tables.length ?? 0,
      },
    }
  }

  // =====================================================================
  // Internal Helpers
  // =====================================================================

  private async resolveApprovedMasters(
    masterIdsOrCodes: readonly string[],
  ): Promise<ReferenceMasterRecord[]> {
    const resolved: ReferenceMasterRecord[] = []
    for (const ref of masterIdsOrCodes) {
      const master = await this.getReferenceMaster(ref)
      if (!master) {
        throw new NotFoundException(`Reference master '${ref}' not found`)
      }
      if (master.status !== 'APPROVED') {
        throw new ValidationException(
          `Reference master '${master.masterCode}' rev ${master.revisionNo} has status '${master.status}' (must be APPROVED for Derivation #1 binding)`,
          { masterId: master.masterId, status: master.status },
        )
      }
      resolved.push(master)
    }
    return resolved
  }

  private resolveTargetPlanRankKey(
    otherItems: UpstreamPlanItemRecord[],
    currentRankKey: string | undefined,
    explicitRankKey?: string,
    beforeItemId?: string | null,
    afterItemId?: string | null,
  ): string {
    if (explicitRankKey !== undefined) {
      const trimmed = explicitRankKey.trim()
      if (!isValidRankKey(trimmed)) {
        throw new ValidationException(`Invalid rank_key '${trimmed}'`, {
          field: 'rank_key',
        })
      }
      return trimmed
    }

    const sorted = [...otherItems].sort((a, b) =>
      compareRankKeys(a.rankKey, b.rankKey),
    )

    if (beforeItemId) {
      const idx = sorted.findIndex((i) => i.itemId === beforeItemId)
      if (idx === -1) {
        throw new NotFoundException(`Target beforeItemId '${beforeItemId}' not found`)
      }
      return generateRankBetween(
        idx > 0 ? sorted[idx - 1]?.rankKey : undefined,
        sorted[idx]?.rankKey,
      )
    }

    if (afterItemId) {
      const idx = sorted.findIndex((i) => i.itemId === afterItemId)
      if (idx === -1) {
        throw new NotFoundException(`Target afterItemId '${afterItemId}' not found`)
      }
      return generateRankBetween(
        sorted[idx]?.rankKey,
        idx + 1 < sorted.length ? sorted[idx + 1]?.rankKey : undefined,
      )
    }

    if (currentRankKey !== undefined && sorted.length === 0) {
      return currentRankKey
    }

    const last = sorted.length > 0 ? sorted[sorted.length - 1]?.rankKey : undefined
    return generateRankBetween(last, undefined)
  }

  private requireUpdateNodeUseCase() {
    const useCase = this.deps.updateNodeUseCase
    if (!useCase) {
      throw new ValidationException(
        'updateNodeUseCase is required for WorkflowFrameworkService mutations',
      )
    }
    return useCase
  }

  private async requireTableId(identifier: string): Promise<string> {
    const table = await this.deps.tableRepository.findByIdentifier(identifier)
    if (!table) {
      throw new NotFoundException(`Workflow framework table '${identifier}' does not exist`)
    }
    return String(table.id)
  }

  private async requireMaster(masterIdOrCode: string): Promise<ReferenceMasterRecord> {
    const found = await this.getReferenceMaster(masterIdOrCode)
    if (!found) {
      throw new NotFoundException(`Reference master '${masterIdOrCode}' not found`)
    }
    return found
  }

  private async requireUpstreamPlan(planIdOrCode: string): Promise<UpstreamPlanRecord> {
    const found = await this.getUpstreamPlan(planIdOrCode)
    if (!found) {
      throw new NotFoundException(`Upstream plan '${planIdOrCode}' not found`)
    }
    return found
  }

  private async requirePlanItem(itemIdOrNodeId: string): Promise<UpstreamPlanItemRecord> {
    const tableId = await this.requireTableId(UPSTREAM_PLAN_ITEMS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) =>
        row.attributes.item_id === itemIdOrNodeId ||
        String(row.node.getId()) === itemIdOrNodeId,
    )
    if (!match) {
      throw new NotFoundException(`Upstream plan item '${itemIdOrNodeId}' not found`)
    }
    return this.toPlanItemRecordFromHydrated(match)
  }

  private async loadPlanItems(planId: string): Promise<UpstreamPlanItemRecord[]> {
    const tableId = await this.requireTableId(UPSTREAM_PLAN_ITEMS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .filter((row) => row.attributes.plan_id === planId)
      .map((row) => this.toPlanItemRecordFromHydrated(row))
      .sort((a, b) => compareRankKeys(a.rankKey, b.rankKey))
  }

  private async loadHydratedRows(tableId: string): Promise<HydratedRow[]> {
    const tid = tableId as TableId
    const [attrs, nodes] = await Promise.all([
      this.loadAllTableAttributes(tid),
      this.loadAllTableNodes(tid),
    ])
    const identifierByAttrId = new Map<string, string>()
    for (const attr of attrs) {
      if (attr.getId()) {
        identifierByAttrId.set(String(attr.getId()), attr.getIdentifier())
      }
    }

    const attrsByNodeId = new Map<string, Record<string, unknown>>()
    const chunkSize = 500
    for (let i = 0; i < nodes.length; i += chunkSize) {
      const batchIds = nodes
        .slice(i, i + chunkSize)
        .map((n) => n.getId())
        .filter((id): id is NodeId => Boolean(id))
      if (batchIds.length === 0) continue
      const rows = await this.deps.nodeAttributeRepository.findByNodeIds(batchIds)
      for (const row of rows) {
        const nid = String(row.getNodeId())
        let record = attrsByNodeId.get(nid)
        if (!record) {
          record = {}
          attrsByNodeId.set(nid, record)
        }
        const ident = identifierByAttrId.get(String(row.getAttributeId()))
        if (ident) {
          record[ident] = row.getParsedValue()
        }
      }
    }

    return nodes.map((node) => ({
      node,
      attributes: attrsByNodeId.get(String(node.getId())) ?? {},
    }))
  }

  private async loadAllTableAttributes(tableId: TableId): Promise<Attribute[]> {
    const attributes: Attribute[] = []
    const limit = 500
    let offset = 0
    while (true) {
      const result = await this.deps.attributeRepository.findByTableId(tableId, {
        limit,
        offset,
      })
      const page = result.data ?? result.nodes ?? result.items ?? []
      attributes.push(...page)
      offset += page.length
      const total = result.total ?? result.totalCount ?? attributes.length
      if (page.length === 0 || offset >= total) return attributes
    }
  }

  private async loadAllTableNodes(tableId: TableId): Promise<Node[]> {
    const nodes: Node[] = []
    const limit = 500
    let offset = 0
    while (true) {
      const result = await this.deps.nodeRepository.findByTableId(tableId, {
        limit,
        offset,
      })
      const page = result.data ?? result.nodes ?? result.items ?? []
      nodes.push(...page)
      offset += page.length
      const total = result.total ?? result.totalCount ?? nodes.length
      if (page.length === 0 || offset >= total) return nodes
    }
  }

  private async createGraphRelation(
    tableId: TableId,
    sourceNodeId: NodeId,
    targetNodeId: NodeId,
    relationTypeIdentifier: string,
    properties: Record<string, SafeJsonValue>,
  ): Promise<void> {
    let relType =
      await this.deps.relationTypeRepository.findByIdentifier(relationTypeIdentifier)
    if (!relType) {
      const created = RelationType.create(
        relationTypeIdentifier,
        `Workflow framework relation: ${relationTypeIdentifier}`,
        'structural',
      )
      await this.deps.relationTypeRepository.save(created)
      relType =
        await this.deps.relationTypeRepository.findByIdentifier(relationTypeIdentifier)
    }
    const relationTypeId = (relType?.getId() ?? relationTypeIdentifier) as RelationTypeId
    const relation = NodeRelation.create(
      tableId,
      sourceNodeId,
      'internal',
      targetNodeId,
      'internal',
      relationTypeId,
      properties,
      4,
      4,
    )
    await this.deps.nodeRelationRepository.save(relation)
  }

  private toSpecRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): WorkflowArchetypeSpecRecord {
    const attrs = nodeDto.attributes ?? {}
    return {
      nodeId: String(nodeDto.id),
      specCode: String(attrs.spec_code ?? ''),
      domainProfile: String(attrs.domain_profile ?? ''),
      artifactTypeName: String(attrs.artifact_type_name ?? ''),
      archetype: String(attrs.archetype ?? 'ATOMIC') as WorkflowArchetype,
      numberingBoundary: String(attrs.numbering_boundary ?? ''),
      idPattern: String(attrs.id_pattern ?? ''),
      upstreamRefSpecs: asStringArray(attrs.upstream_ref_specs),
      isolationPolicy: String(attrs.isolation_policy ?? ''),
      linkedTypeCode: asNullableString(attrs.linked_type_code),
      createdAt:
        nodeDto.createdAt instanceof Date
          ? nodeDto.createdAt.toISOString()
          : String(nodeDto.createdAt),
      updatedAt:
        nodeDto.updatedAt instanceof Date
          ? nodeDto.updatedAt.toISOString()
          : String(nodeDto.updatedAt),
    }
  }

  private toSpecRecordFromHydrated(row: HydratedRow): WorkflowArchetypeSpecRecord {
    return this.toSpecRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }

  private toMasterRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): ReferenceMasterRecord {
    const attrs = nodeDto.attributes ?? {}
    return {
      nodeId: String(nodeDto.id),
      masterId: String(attrs.master_id ?? ''),
      masterCode: String(attrs.master_code ?? ''),
      typeCode: String(attrs.type_code ?? ''),
      typeDefNodeId: String(attrs.type_def_node_id ?? ''),
      revisionNo: Number(attrs.revision_no ?? 1),
      status: String(attrs.status ?? 'DRAFT') as MasterStatus,
      contentSha256: String(attrs.content_sha256 ?? ''),
      payload: asRecord(attrs.payload),
      createdAt:
        nodeDto.createdAt instanceof Date
          ? nodeDto.createdAt.toISOString()
          : String(nodeDto.createdAt),
      updatedAt:
        nodeDto.updatedAt instanceof Date
          ? nodeDto.updatedAt.toISOString()
          : String(nodeDto.updatedAt),
    }
  }

  private toMasterRecordFromHydrated(row: HydratedRow): ReferenceMasterRecord {
    return this.toMasterRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }

  private toUpstreamPlanRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): UpstreamPlanRecord {
    const attrs = nodeDto.attributes ?? {}
    return {
      nodeId: String(nodeDto.id),
      planId: String(attrs.plan_id ?? ''),
      planCode: String(attrs.plan_code ?? ''),
      title: String(attrs.title ?? ''),
      status: String(attrs.status ?? 'PLANNING') as PlanStatus,
      totalBudgetMs: Number(attrs.total_budget_ms ?? 0),
      boundMasterIds: asStringArray(attrs.bound_master_ids),
      createdAt:
        nodeDto.createdAt instanceof Date
          ? nodeDto.createdAt.toISOString()
          : String(nodeDto.createdAt),
      updatedAt:
        nodeDto.updatedAt instanceof Date
          ? nodeDto.updatedAt.toISOString()
          : String(nodeDto.updatedAt),
    }
  }

  private toUpstreamPlanRecordFromHydrated(row: HydratedRow): UpstreamPlanRecord {
    return this.toUpstreamPlanRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }

  private toPlanItemRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): UpstreamPlanItemRecord {
    const attrs = nodeDto.attributes ?? {}
    return {
      nodeId: String(nodeDto.id),
      itemId: String(attrs.item_id ?? ''),
      planId: String(attrs.plan_id ?? ''),
      planNodeId: String(attrs.plan_node_id ?? ''),
      rankKey: String(attrs.rank_key ?? ''),
      title: String(attrs.title ?? ''),
      budgetMs: Number(attrs.budget_ms ?? 0),
      targetTypeCode: String(attrs.target_type_code ?? ''),
      draftSpec: asRecord(attrs.draft_spec),
      boundMasterIds: asStringArray(attrs.bound_master_ids),
      status: String(attrs.status ?? 'CONCEPT') as PlanItemStatus,
      materializedArtifactId: asNullableString(attrs.materialized_artifact_id),
      materializedLineageId: asNullableString(attrs.materialized_lineage_id),
      createdAt:
        nodeDto.createdAt instanceof Date
          ? nodeDto.createdAt.toISOString()
          : String(nodeDto.createdAt),
      updatedAt:
        nodeDto.updatedAt instanceof Date
          ? nodeDto.updatedAt.toISOString()
          : String(nodeDto.updatedAt),
    }
  }

  private toPlanItemRecordFromHydrated(row: HydratedRow): UpstreamPlanItemRecord {
    return this.toPlanItemRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }
}
