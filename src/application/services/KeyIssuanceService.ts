import { GovernanceExecutionAspect } from '@/application/aspects/GovernanceExecutionAspect.js'
import {
  createKeyIssuanceBlueprint,
  ensureKeyIssuanceAttributeTypes,
} from '@/application/blueprints/KeyIssuanceBlueprint.js'
import {
  KEY_COUNTERS_TABLE,
  KEY_ISSUANCE_LEDGER_TABLE,
  KEY_RULES_TABLE,
} from '@/application/services/EavGovernanceGuard.js'
import { InformationArchitectureService } from '@/application/services/InformationArchitectureService.js'
import type {
  AppliedBlueprintResult,
  InformationArchitectureDeps,
} from '@/application/services/InformationArchitectureTypes.js'
import type { NodeId, RelationTypeId, TableId } from '@/core/types/CommonTypes.js'
import type { Attribute } from '@/domain/entities/Attribute.js'
import type { Node } from '@/domain/entities/Node.js'
import { NodeRelation } from '@/domain/entities/NodeRelation.js'
import { RelationType } from '@/domain/entities/RelationType.js'
import {
  auditKeyFormatAgainstArchetype,
  deriveKeyPatternRegex,
  deriveScopeBucket,
  formatIssuedKey,
  type KeyCheckDigitMode,
  type KeyGapPolicy,
  type KeyIssuanceStatus,
  type KeyResetPolicy,
  type KeyRuleDefinition,
  type KeyScope,
  validateKeyRuleDefinition,
} from '@/domain/services/KeyDesignGovernance.js'
import type { WorkflowArchetype } from '@/domain/services/WorkflowArchetypeGrammar.js'
import {
  ConflictException,
  NotFoundException,
  ValidationException,
} from '@/shared/exceptions/DomainException.js'
import type { SafeJsonValue } from '@/shared/utils/safeJson.js'
import type {
  AllocateKeyInput,
  CommitKeyReservationInput,
  KeyCounterSummary,
  KeyIssuanceRecord,
  KeyIssuanceResult,
  KeyIssuanceStats,
  KeyRuleRecord,
  KeyVerificationResult,
  ListKeyIssuancesFilter,
  RegisterKeyRuleInput,
  ReserveKeyInput,
  VerifyKeyInput,
  VoidKeyInput,
} from './KeyIssuanceTypes.js'

const DEFAULT_RESERVATION_TTL_SECONDS = 900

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

function asNullableString(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  return String(value)
}

interface HydratedRow {
  node: Node
  attributes: Record<string, unknown>
}

/**
 * Governed Key Design & Monotonic Key Issuance Service built natively on Typed EAV.
 * Provides SSOT key rule registry, atomic per-bucket monotonic allocation, idempotency,
 * 2-stage reservation/commit/void lifecycle, format/archetype verification, and audit stats.
 */
export class KeyIssuanceService {
  readonly aspect: GovernanceExecutionAspect
  private readonly ia: InformationArchitectureService
  private readonly counterLocks = new Map<string, Promise<void>>()
  private schemaReadyPromise: Promise<AppliedBlueprintResult> | null = null

  constructor(
    private readonly deps: InformationArchitectureDeps,
    aspect?: GovernanceExecutionAspect,
  ) {
    this.ia = new InformationArchitectureService(deps)
    this.aspect = aspect ?? new GovernanceExecutionAspect()
  }

  async ensureSchema(): Promise<AppliedBlueprintResult> {
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = (async () => {
        await ensureKeyIssuanceAttributeTypes(this.deps.attributeTypeRepository)
        return await this.ia.applyBlueprint(createKeyIssuanceBlueprint())
      })().catch((error) => {
        this.schemaReadyPromise = null
        throw error
      })
    }
    return await this.schemaReadyPromise
  }

  private normalizeRuleInput(input: RegisterKeyRuleInput): KeyRuleDefinition {
    return {
      ruleCode: (input.ruleCode ?? '').trim().toUpperCase(),
      archetype: input.archetype,
      prefix: (input.prefix ?? '').trim().toUpperCase(),
      scope: input.scope ?? 'GLOBAL',
      paddingWidth: input.paddingWidth ?? 4,
      resetPolicy: input.resetPolicy ?? 'NEVER',
      gapPolicy: input.gapPolicy ?? 'GAP_ALLOWED',
      checkDigit: input.checkDigit ?? 'NONE',
      separator: input.separator ?? '-',
      targetTable: input.targetTable?.trim() || null,
      targetColumn: input.targetColumn?.trim() || null,
      linkedSpecCode: input.linkedSpecCode?.trim() || null,
      description: input.description?.trim() || undefined,
    }
  }

  async registerRule(input: RegisterKeyRuleInput): Promise<KeyRuleRecord> {
    return this.aspect.execute(
      'key-issuance',
      'registerRule',
      async () => {
        const normalized = this.normalizeRuleInput(input)
        const issues = validateKeyRuleDefinition(normalized)
        const errors = issues.filter((issue) => issue.severity === 'error')
        if (errors.length > 0) {
          throw new ValidationException(errors.map((e) => e.message).join('; '), {
            ruleCode: normalized.ruleCode,
            issues: errors,
          })
        }

        const idPattern = deriveKeyPatternRegex(normalized)
        const existing = await this.findRuleRow(normalized.ruleCode)
        if (existing) {
          const existingRecord = this.toRuleRecordFromHydrated(existing)
          const structuralChanged =
            existingRecord.archetype !== normalized.archetype ||
            existingRecord.prefix !== normalized.prefix ||
            existingRecord.scope !== normalized.scope ||
            existingRecord.paddingWidth !== normalized.paddingWidth ||
            existingRecord.resetPolicy !== normalized.resetPolicy ||
            existingRecord.checkDigit !== (normalized.checkDigit ?? 'NONE') ||
            existingRecord.separator !== (normalized.separator ?? '-')

          if (structuralChanged) {
            const counters = await this.listCounters(normalized.ruleCode)
            if (counters.some((counter) => counter.nextValue > 0)) {
              throw new ConflictException(
                `Key rule '${normalized.ruleCode}' already has allocated keys; structural formatting fields cannot be mutated`,
                { ruleCode: normalized.ruleCode },
              )
            }
          }

          await this.updateNodeAttributes(existing.node.getId() as NodeId, {
            rule_code: normalized.ruleCode,
            archetype: normalized.archetype,
            prefix: normalized.prefix,
            scope: normalized.scope,
            padding_width: normalized.paddingWidth,
            reset_policy: normalized.resetPolicy,
            gap_policy: normalized.gapPolicy,
            check_digit: normalized.checkDigit ?? 'NONE',
            separator: normalized.separator ?? '-',
            id_pattern: idPattern,
            target_table: normalized.targetTable ?? null,
            target_column: normalized.targetColumn ?? null,
            linked_spec_code: normalized.linkedSpecCode ?? null,
            description: normalized.description ?? null,
          })

          const reloaded = await this.getRule(normalized.ruleCode)
          if (!reloaded) {
            throw new NotFoundException(`Key rule '${normalized.ruleCode}' disappeared after update`)
          }
          return reloaded
        }

        const tableId = await this.requireTableId(KEY_RULES_TABLE)
        const created = await this.deps.createNodeUseCase.execute({
          tableId,
          content: normalized.ruleCode,
          title: normalized.description ?? `${normalized.ruleCode} (${normalized.prefix})`,
          attributes: {
            rule_code: normalized.ruleCode,
            archetype: normalized.archetype,
            prefix: normalized.prefix,
            scope: normalized.scope,
            padding_width: normalized.paddingWidth,
            reset_policy: normalized.resetPolicy,
            gap_policy: normalized.gapPolicy,
            check_digit: normalized.checkDigit ?? 'NONE',
            separator: normalized.separator ?? '-',
            id_pattern: idPattern,
            target_table: normalized.targetTable ?? null,
            target_column: normalized.targetColumn ?? null,
            linked_spec_code: normalized.linkedSpecCode ?? null,
            description: normalized.description ?? null,
          },
        })

        return this.toRuleRecord(created.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { ruleCode: input.ruleCode, archetype: input.archetype },
      },
    )
  }

  async getRule(ruleCode: string): Promise<KeyRuleRecord | null> {
    await this.ensureSchema()
    const row = await this.findRuleRow(ruleCode.trim().toUpperCase())
    return row ? this.toRuleRecordFromHydrated(row) : null
  }

  async listRules(filter?: {
    archetype?: WorkflowArchetype
    targetTable?: string
  }): Promise<KeyRuleRecord[]> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(KEY_RULES_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .map((row) => this.toRuleRecordFromHydrated(row))
      .filter((rule) => !filter?.archetype || rule.archetype === filter.archetype)
      .filter((rule) => !filter?.targetTable || rule.targetTable === filter.targetTable)
      .sort((a, b) => a.ruleCode.localeCompare(b.ruleCode))
  }

  async seedWorkflowDefaultRules(domainProfile = 'workflow-v1'): Promise<KeyRuleRecord[]> {
    const defaults: RegisterKeyRuleInput[] = [
      {
        ruleCode: 'REF_MASTER',
        archetype: 'REFERENCE_MASTER',
        prefix: 'REF',
        scope: 'GLOBAL',
        paddingWidth: 4,
        resetPolicy: 'NEVER',
        gapPolicy: 'GAP_ALLOWED',
        linkedSpecCode: null,
        description: `Reference Master default key rule (${domainProfile})`,
      },
      {
        ruleCode: 'UPSTREAM_PLAN',
        archetype: 'UPSTREAM_ARRANGEMENT',
        prefix: 'PLAN',
        scope: 'YEARLY',
        paddingWidth: 4,
        resetPolicy: 'YEARLY',
        gapPolicy: 'GAP_ALLOWED',
        linkedSpecCode: null,
        description: `Upstream Arrangement plan default key rule (${domainProfile})`,
      },
      {
        ruleCode: 'ATOMIC_ARTIFACT',
        archetype: 'ATOMIC',
        prefix: 'ART',
        scope: 'GLOBAL',
        paddingWidth: 4,
        resetPolicy: 'NEVER',
        gapPolicy: 'GAP_ALLOWED',
        linkedSpecCode: null,
        description: `Position-agnostic Atomic Artifact lineage key rule (${domainProfile})`,
      },
      {
        ruleCode: 'DOWNSTREAM_WS',
        archetype: 'DOWNSTREAM_ARRANGEMENT',
        prefix: 'WS',
        scope: 'YEARLY',
        paddingWidth: 4,
        resetPolicy: 'YEARLY',
        gapPolicy: 'GAP_ALLOWED',
        linkedSpecCode: null,
        description: `Downstream Arrangement workspace default key rule (${domainProfile})`,
      },
      {
        ruleCode: 'ASSEMBLY_LEDGER',
        archetype: 'LEDGER',
        prefix: 'SEQ',
        scope: 'YEARLY',
        paddingWidth: 4,
        resetPolicy: 'YEARLY',
        gapPolicy: 'GAPLESS_STRICT',
        linkedSpecCode: null,
        description: `Immutable Assembly Snapshot ledger key rule (${domainProfile})`,
      },
    ]

    const registered: KeyRuleRecord[] = []
    for (const def of defaults) {
      const existing = await this.getRule(def.ruleCode)
      if (existing) {
        registered.push(existing)
      } else {
        registered.push(await this.registerRule(def))
      }
    }
    return registered
  }

  async allocateKey(input: AllocateKeyInput): Promise<KeyIssuanceResult> {
    return this.aspect.execute(
      'key-issuance',
      'allocateKey',
      async () => await this.issueInternal(input, 'COMMITTED', 0),
      {
        before: () => this.ensureSchema(),
        metadata: { ruleCode: input.ruleCode, idempotencyKey: input.idempotencyKey },
      },
    )
  }

  async reserveKey(input: ReserveKeyInput): Promise<KeyIssuanceResult> {
    return this.aspect.execute(
      'key-issuance',
      'reserveKey',
      async () => {
        const ttl = input.ttlSeconds ?? DEFAULT_RESERVATION_TTL_SECONDS
        if (!Number.isFinite(ttl) || ttl <= 0) {
          throw new ValidationException('ttlSeconds must be a positive number', {
            ttlSeconds: input.ttlSeconds,
          })
        }
        return await this.issueInternal(input, 'RESERVED', ttl)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { ruleCode: input.ruleCode, ttlSeconds: input.ttlSeconds },
      },
    )
  }

  private async issueInternal(
    input: AllocateKeyInput,
    targetStatus: Extract<KeyIssuanceStatus, 'COMMITTED' | 'RESERVED'>,
    ttlSeconds: number,
  ): Promise<KeyIssuanceResult> {
    const ruleCode = (input.ruleCode ?? '').trim().toUpperCase()
    if (!ruleCode) {
      throw new ValidationException('ruleCode is required', { field: 'ruleCode' })
    }
    const rule = await this.requireRule(ruleCode)
    const now = input.now ?? new Date()
    const scopeBucket = deriveScopeBucket(rule, now, input.domainKey)
    const counterKey = `${rule.ruleCode}::${scopeBucket}`
    const idempotencyKey = input.idempotencyKey?.trim() || null

    return await this.withCounterLock(counterKey, async () => {
      if (idempotencyKey) {
        const prior = await this.findIssuanceByIdempotency(rule.ruleCode, idempotencyKey)
        if (prior) {
          if (prior.status === 'VOIDED') {
            throw new ConflictException(
              `Key previously issued under idempotencyKey '${idempotencyKey}' (${prior.issuedKey}) was VOIDED and cannot be resurrected`,
              { ruleCode: rule.ruleCode, idempotencyKey, issuedKey: prior.issuedKey },
            )
          }
          if (targetStatus === 'COMMITTED' && prior.status === 'RESERVED') {
            const committed = await this.commitReservationInternal({
              issuanceId: prior.issuanceId,
              targetTable: input.targetTable ?? prior.targetTable,
              targetColumn: input.targetColumn ?? prior.targetColumn,
              targetNodeId: input.targetNodeId ?? prior.targetNodeId,
              now,
            })
            return { record: committed, idempotentReplay: true }
          }
          return { record: prior, idempotentReplay: true }
        }
      }

      const nextSeq = await this.incrementCounter(rule, scopeBucket, now)
      const issuedKey = formatIssuedKey(rule, nextSeq, scopeBucket)
      await this.updateCounterLastIssuedKey(counterKey, issuedKey)

      const nowIso = now.toISOString()
      const expiresAt =
        targetStatus === 'RESERVED'
          ? new Date(now.getTime() + ttlSeconds * 1000).toISOString()
          : null
      const committedAt = targetStatus === 'COMMITTED' ? nowIso : null
      const issuanceId = generateUuidV4()

      const ledgerTableId = await this.requireTableId(KEY_ISSUANCE_LEDGER_TABLE)
      const created = await this.deps.createNodeUseCase.execute({
        tableId: ledgerTableId,
        content: issuedKey,
        title: `${issuedKey} (${rule.ruleCode})`,
        attributes: {
          issuance_id: issuanceId,
          rule_code: rule.ruleCode,
          archetype: rule.archetype,
          scope_bucket: scopeBucket,
          sequence_no: nextSeq,
          issued_key: issuedKey,
          status: targetStatus,
          idempotency_key: idempotencyKey,
          target_table: input.targetTable ?? rule.targetTable ?? null,
          target_column: input.targetColumn ?? rule.targetColumn ?? null,
          target_node_id: input.targetNodeId ?? null,
          issued_by: input.issuedBy?.trim() || null,
          expires_at: expiresAt,
          committed_at: committedAt,
          voided_at: null,
          void_reason: null,
        },
      })

      const ledgerNodeId = String(created.node.id) as NodeId
      await this.linkNodes(
        ledgerTableId,
        ledgerNodeId,
        rule.nodeId as NodeId,
        'allocatedByRule',
      )

      if (input.targetNodeId) {
        const targetNode = await this.deps.nodeRepository.findById(input.targetNodeId as NodeId)
        if (targetNode) {
          await this.linkNodes(
            ledgerTableId,
            ledgerNodeId,
            targetNode.getId() as NodeId,
            'boundToTarget',
          )
        }
      }

      return {
        record: this.toIssuanceRecord(created.node),
        idempotentReplay: false,
      }
    })
  }

  async commitReservation(input: CommitKeyReservationInput): Promise<KeyIssuanceRecord> {
    return this.aspect.execute(
      'key-issuance',
      'commitReservation',
      async () => await this.commitReservationInternal(input),
      {
        before: () => this.ensureSchema(),
        metadata: { issuedKey: input.issuedKey, issuanceId: input.issuanceId },
      },
    )
  }

  private async commitReservationInternal(
    input: CommitKeyReservationInput,
  ): Promise<KeyIssuanceRecord> {
    const row = await this.findIssuanceRow(input.issuedKey, input.issuanceId)
    const record = this.toIssuanceRecordFromHydrated(row)
    const now = input.now ?? new Date()

    if (record.status === 'COMMITTED') {
      return record
    }
    if (record.status === 'VOIDED') {
      throw new ConflictException(
        `Cannot commit VOIDED key reservation '${record.issuedKey}'`,
        { issuedKey: record.issuedKey, issuanceId: record.issuanceId },
      )
    }

    if (record.expiresAt && Date.parse(record.expiresAt) <= now.getTime()) {
      await this.updateNodeAttributes(row.node.getId() as NodeId, {
        status: 'VOIDED',
        voided_at: now.toISOString(),
        void_reason: 'RESERVATION_EXPIRED',
      })
      throw new ConflictException(
        `Key reservation '${record.issuedKey}' expired at ${record.expiresAt} and has been VOIDED`,
        { issuedKey: record.issuedKey, expiresAt: record.expiresAt },
      )
    }

    const patch: Record<string, SafeJsonValue> = {
      status: 'COMMITTED',
      committed_at: now.toISOString(),
    }
    if (input.targetTable !== undefined) patch.target_table = input.targetTable
    if (input.targetColumn !== undefined) patch.target_column = input.targetColumn
    if (input.targetNodeId !== undefined) patch.target_node_id = input.targetNodeId

    await this.updateNodeAttributes(row.node.getId() as NodeId, patch)

    if (input.targetNodeId) {
      const targetNode = await this.deps.nodeRepository.findById(input.targetNodeId as NodeId)
      if (targetNode) {
        const ledgerTableId = await this.requireTableId(KEY_ISSUANCE_LEDGER_TABLE)
        await this.linkNodes(
          ledgerTableId,
          row.node.getId() as NodeId,
          targetNode.getId() as NodeId,
          'boundToTarget',
        )
      }
    }

    const updated = await this.findIssuanceRow(record.issuedKey, record.issuanceId)
    return this.toIssuanceRecordFromHydrated(updated)
  }

  async voidKey(input: VoidKeyInput): Promise<KeyIssuanceRecord> {
    return this.aspect.execute(
      'key-issuance',
      'voidKey',
      async () => {
        const row = await this.findIssuanceRow(input.issuedKey, input.issuanceId)
        const record = this.toIssuanceRecordFromHydrated(row)
        const now = input.now ?? new Date()

        if (record.status === 'VOIDED') {
          return record
        }
        if (record.status === 'COMMITTED') {
          throw new ConflictException(
            `Committed key '${record.issuedKey}' cannot be voided; issue a new revision or compensating ledger record instead`,
            { issuedKey: record.issuedKey, status: record.status },
          )
        }

        await this.updateNodeAttributes(row.node.getId() as NodeId, {
          status: 'VOIDED',
          voided_at: now.toISOString(),
          void_reason: input.reason?.trim() || 'VOIDED_BY_CALLER',
        })

        const updated = await this.findIssuanceRow(record.issuedKey, record.issuanceId)
        return this.toIssuanceRecordFromHydrated(updated)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { issuedKey: input.issuedKey, issuanceId: input.issuanceId },
      },
    )
  }

  async expireStaleReservations(now: Date = new Date()): Promise<KeyIssuanceRecord[]> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(KEY_ISSUANCE_LEDGER_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const expired: KeyIssuanceRecord[] = []

    for (const row of rows) {
      const rec = this.toIssuanceRecordFromHydrated(row)
      if (rec.status !== 'RESERVED' || !rec.expiresAt) continue
      if (Date.parse(rec.expiresAt) > now.getTime()) continue

      await this.updateNodeAttributes(row.node.getId() as NodeId, {
        status: 'VOIDED',
        voided_at: now.toISOString(),
        void_reason: 'RESERVATION_EXPIRED',
      })
      const refreshed = await this.findIssuanceRow(rec.issuedKey, rec.issuanceId)
      expired.push(this.toIssuanceRecordFromHydrated(refreshed))
    }

    return expired
  }

  async verifyKey(input: VerifyKeyInput): Promise<KeyVerificationResult> {
    await this.ensureSchema()
    const key = (input.key ?? '').trim()
    const ledgerMatch = await this.findOptionalIssuanceByKey(key)

    let rule: KeyRuleRecord | null = null
    if (input.ruleCode) {
      rule = await this.getRule(input.ruleCode)
    } else if (ledgerMatch) {
      rule = await this.getRule(ledgerMatch.ruleCode)
    } else {
      const rules = await this.listRules()
      rule =
        rules.find((candidate) => new RegExp(candidate.idPattern).test(key)) ??
        null
    }

    const effectiveArchetype: WorkflowArchetype =
      input.archetype ??
      rule?.archetype ??
      ledgerMatch?.archetype ??
      'ATOMIC'

    const issues = auditKeyFormatAgainstArchetype(
      key,
      effectiveArchetype,
      rule ?? undefined,
    )

    if (ledgerMatch && ledgerMatch.status === 'VOIDED') {
      issues.push({
        severity: 'error',
        code: 'KEY_VOIDED',
        message: `Key '${key}' is marked VOIDED in key_issuance_ledger and must not be reused (${ledgerMatch.voidReason ?? 'voided'})`,
      })
    }

    return {
      valid: issues.every((issue) => issue.severity !== 'error'),
      key,
      ruleCode: rule?.ruleCode ?? ledgerMatch?.ruleCode ?? null,
      archetype: effectiveArchetype,
      registeredInLedger: ledgerMatch !== null,
      status: ledgerMatch?.status ?? null,
      issues,
    }
  }

  async listIssuances(filter?: ListKeyIssuancesFilter): Promise<KeyIssuanceRecord[]> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(KEY_ISSUANCE_LEDGER_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const filtered = rows
      .map((row) => this.toIssuanceRecordFromHydrated(row))
      .filter((rec) => !filter?.ruleCode || rec.ruleCode === filter.ruleCode.trim().toUpperCase())
      .filter((rec) => !filter?.status || rec.status === filter.status)
      .filter((rec) => !filter?.targetTable || rec.targetTable === filter.targetTable)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.sequenceNo - b.sequenceNo)

    if (filter?.limit && filter.limit > 0) {
      return filtered.slice(0, filter.limit)
    }
    return filtered
  }

  async getIssuanceStats(ruleCode?: string): Promise<KeyIssuanceStats> {
    await this.ensureSchema()
    const normalizedRule = ruleCode?.trim().toUpperCase() || undefined
    const [issuances, counters] = await Promise.all([
      this.listIssuances(normalizedRule ? { ruleCode: normalizedRule } : undefined),
      this.listCounters(normalizedRule),
    ])

    let reservedCount = 0
    let committedCount = 0
    let voidedCount = 0
    for (const rec of issuances) {
      if (rec.status === 'RESERVED') reservedCount += 1
      else if (rec.status === 'COMMITTED') committedCount += 1
      else if (rec.status === 'VOIDED') voidedCount += 1
    }
    const totalIssued = issuances.length
    const gapRate = totalIssued > 0 ? Number((voidedCount / totalIssued).toFixed(4)) : 0

    return {
      totalIssued,
      reservedCount,
      committedCount,
      voidedCount,
      gapRate,
      counters,
    }
  }

  // =====================================================================
  // Internal Monotonic Counter & EAV Helpers
  // =====================================================================

  private async withCounterLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.counterLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current, () => current)
    this.counterLocks.set(key, tail)

    await previous.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.counterLocks.get(key) === tail) {
        this.counterLocks.delete(key)
      }
    }
  }

  private async incrementCounter(
    rule: KeyRuleRecord,
    scopeBucket: string,
    now: Date,
  ): Promise<number> {
    const counterKey = `${rule.ruleCode}::${scopeBucket}`
    const tableId = await this.requireTableId(KEY_COUNTERS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const existing = rows.find(
      (row) =>
        row.attributes.counter_key === counterKey ||
        row.node.getContent() === counterKey,
    )

    if (!existing) {
      await this.deps.createNodeUseCase.execute({
        tableId,
        content: counterKey,
        title: `${rule.ruleCode} [${scopeBucket}]`,
        attributes: {
          counter_key: counterKey,
          rule_code: rule.ruleCode,
          scope_bucket: scopeBucket,
          next_value: 1,
          last_issued_key: null,
          updated_at_iso: now.toISOString(),
        },
      })
      return 1
    }

    const nextSeq = Number(existing.attributes.next_value ?? 0) + 1
    await this.updateNodeAttributes(existing.node.getId() as NodeId, {
      next_value: nextSeq,
      updated_at_iso: now.toISOString(),
    })
    return nextSeq
  }

  private async updateCounterLastIssuedKey(
    counterKey: string,
    issuedKey: string,
  ): Promise<void> {
    const tableId = await this.requireTableId(KEY_COUNTERS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const existing = rows.find(
      (row) =>
        row.attributes.counter_key === counterKey ||
        row.node.getContent() === counterKey,
    )
    if (!existing) return
    await this.updateNodeAttributes(existing.node.getId() as NodeId, {
      last_issued_key: issuedKey,
    })
  }

  private async listCounters(ruleCode?: string): Promise<KeyCounterSummary[]> {
    const tableId = await this.requireTableId(KEY_COUNTERS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .map((row) => ({
        counterKey: String(row.attributes.counter_key ?? row.node.getContent()),
        ruleCode: String(row.attributes.rule_code ?? ''),
        scopeBucket: String(row.attributes.scope_bucket ?? ''),
        nextValue: Number(row.attributes.next_value ?? 0),
        lastIssuedKey: asNullableString(row.attributes.last_issued_key),
        updatedAtIso: String(row.attributes.updated_at_iso ?? ''),
      }))
      .filter((counter) => !ruleCode || counter.ruleCode === ruleCode)
      .sort((a, b) => a.counterKey.localeCompare(b.counterKey))
  }

  private async requireRule(ruleCode: string): Promise<KeyRuleRecord> {
    const rule = await this.getRule(ruleCode)
    if (!rule) {
      throw new NotFoundException(`Key rule '${ruleCode}' was not found`, {
        ruleCode,
      })
    }
    return rule
  }

  private async findRuleRow(ruleCode: string): Promise<HydratedRow | null> {
    const tableId = await this.requireTableId(KEY_RULES_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return (
      rows.find(
        (row) =>
          row.attributes.rule_code === ruleCode ||
          row.node.getContent() === ruleCode,
      ) ?? null
    )
  }

  private async findIssuanceByIdempotency(
    ruleCode: string,
    idempotencyKey: string,
  ): Promise<KeyIssuanceRecord | null> {
    const tableId = await this.requireTableId(KEY_ISSUANCE_LEDGER_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) =>
        row.attributes.rule_code === ruleCode &&
        row.attributes.idempotency_key === idempotencyKey,
    )
    return match ? this.toIssuanceRecordFromHydrated(match) : null
  }

  private async findOptionalIssuanceByKey(key: string): Promise<KeyIssuanceRecord | null> {
    const tableId = await this.requireTableId(KEY_ISSUANCE_LEDGER_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) =>
        row.attributes.issued_key === key || row.node.getContent() === key,
    )
    return match ? this.toIssuanceRecordFromHydrated(match) : null
  }

  private async findIssuanceRow(
    issuedKey?: string,
    issuanceId?: string,
  ): Promise<HydratedRow> {
    const normalizedKey = issuedKey?.trim()
    const normalizedId = issuanceId?.trim()
    if (!normalizedKey && !normalizedId) {
      throw new ValidationException('Either issuedKey or issuanceId is required')
    }
    const tableId = await this.requireTableId(KEY_ISSUANCE_LEDGER_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find((row) => {
      if (normalizedId && row.attributes.issuance_id === normalizedId) return true
      if (
        normalizedKey &&
        (row.attributes.issued_key === normalizedKey ||
          row.node.getContent() === normalizedKey)
      ) {
        return true
      }
      return false
    })
    if (!match) {
      throw new NotFoundException(
        `Key issuance record not found (${normalizedKey ?? normalizedId ?? ''})`,
        { issuedKey: normalizedKey, issuanceId: normalizedId },
      )
    }
    return match
  }

  private async requireTableId(identifier: string): Promise<TableId> {
    const table = await this.deps.tableRepository.findByIdentifier(identifier)
    if (!table) {
      throw new NotFoundException(`Table '${identifier}' was not found`)
    }
    return String(table.id) as TableId
  }

  private async loadHydratedRows(tableId: TableId): Promise<HydratedRow[]> {
    const [attrs, nodes] = await Promise.all([
      this.loadAllTableAttributes(tableId),
      this.loadAllTableNodes(tableId),
    ])

    const identifierByAttrId = new Map<string, string>()
    for (const attr of attrs) {
      const id = attr.getId()
      if (id) identifierByAttrId.set(String(id), attr.getIdentifier())
    }

    const attrsByNodeId = new Map<string, Record<string, unknown>>()
    const chunkSize = 500
    for (let i = 0; i < nodes.length; i += chunkSize) {
      const batch = nodes.slice(i, i + chunkSize)
      const batchIds = batch
        .map((n) => n.getId())
        .filter((id): id is NodeId => Boolean(id))
      if (batchIds.length === 0) continue

      const rowAttrs = await this.deps.nodeAttributeRepository.findByNodeIds(batchIds)
      for (const row of rowAttrs) {
        const nid = String(row.getNodeId())
        let record = attrsByNodeId.get(nid)
        if (!record) {
          record = {}
          attrsByNodeId.set(nid, record)
        }
        const ident =
          identifierByAttrId.get(String(row.getAttributeId())) ??
          String(row.getAttributeId())
        record[ident] = row.getParsedValue()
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

  private async updateNodeAttributes(
    nodeId: NodeId,
    attributes: Record<string, SafeJsonValue>,
  ): Promise<void> {
    if (!this.deps.updateNodeUseCase) {
      throw new ValidationException('updateNodeUseCase is required')
    }
    await this.deps.updateNodeUseCase.execute(String(nodeId), {
      attributes,
    })
  }

  private async linkNodes(
    tableId: TableId,
    sourceNodeId: NodeId,
    targetNodeId: NodeId,
    relationIdentifier: string,
  ): Promise<void> {
    const existing = await this.deps.nodeRelationRepository.findBySourceNodeId(sourceNodeId)
    let relType = await this.deps.relationTypeRepository.findByIdentifier(relationIdentifier)
    if (!relType) {
      relType = RelationType.create(
        relationIdentifier,
        `Auto-registered ${relationIdentifier}`,
        'reference',
      )
      await this.deps.relationTypeRepository.save(relType)
      const reloaded = await this.deps.relationTypeRepository.findByIdentifier(relationIdentifier)
      if (reloaded) relType = reloaded
    }
    const relTypeId = String(relType.getId()) as RelationTypeId
    if (
      existing.some(
        (rel) =>
          rel.getTargetNodeId() === targetNodeId &&
          rel.getRelationTypeId() === relTypeId,
      )
    ) {
      return
    }
    const relation = NodeRelation.create(
      tableId,
      sourceNodeId,
      'internal',
      targetNodeId,
      'internal',
      relTypeId,
      null,
      4,
      4,
    )
    await this.deps.nodeRelationRepository.save(relation)
  }

  private toRuleRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): KeyRuleRecord {
    const attrs = nodeDto.attributes ?? {}
    const sepRaw = String(attrs.separator ?? '-')
    const separator: '-' | '_' = sepRaw === '_' ? '_' : '-'
    return {
      nodeId: String(nodeDto.id),
      ruleCode: String(attrs.rule_code ?? ''),
      archetype: String(attrs.archetype ?? 'ATOMIC') as WorkflowArchetype,
      prefix: String(attrs.prefix ?? ''),
      scope: String(attrs.scope ?? 'GLOBAL') as KeyScope,
      paddingWidth: Number(attrs.padding_width ?? 4),
      resetPolicy: String(attrs.reset_policy ?? 'NEVER') as KeyResetPolicy,
      gapPolicy: String(attrs.gap_policy ?? 'GAP_ALLOWED') as KeyGapPolicy,
      checkDigit: String(attrs.check_digit ?? 'NONE') as KeyCheckDigitMode,
      separator,
      idPattern: String(attrs.id_pattern ?? ''),
      targetTable: asNullableString(attrs.target_table),
      targetColumn: asNullableString(attrs.target_column),
      linkedSpecCode: asNullableString(attrs.linked_spec_code),
      description: asNullableString(attrs.description) ?? undefined,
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

  private toRuleRecordFromHydrated(row: HydratedRow): KeyRuleRecord {
    return this.toRuleRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }

  private toIssuanceRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): KeyIssuanceRecord {
    const attrs = nodeDto.attributes ?? {}
    return {
      nodeId: String(nodeDto.id),
      issuanceId: String(attrs.issuance_id ?? ''),
      ruleCode: String(attrs.rule_code ?? ''),
      archetype: String(attrs.archetype ?? 'ATOMIC') as WorkflowArchetype,
      scopeBucket: String(attrs.scope_bucket ?? 'GLOBAL'),
      sequenceNo: Number(attrs.sequence_no ?? 0),
      issuedKey: String(attrs.issued_key ?? ''),
      status: String(attrs.status ?? 'COMMITTED') as KeyIssuanceStatus,
      idempotencyKey: asNullableString(attrs.idempotency_key),
      targetTable: asNullableString(attrs.target_table),
      targetColumn: asNullableString(attrs.target_column),
      targetNodeId: asNullableString(attrs.target_node_id),
      issuedBy: asNullableString(attrs.issued_by),
      expiresAt: asNullableString(attrs.expires_at),
      committedAt: asNullableString(attrs.committed_at),
      voidedAt: asNullableString(attrs.voided_at),
      voidReason: asNullableString(attrs.void_reason),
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

  private toIssuanceRecordFromHydrated(row: HydratedRow): KeyIssuanceRecord {
    return this.toIssuanceRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }
}
