import { GovernanceExecutionAspect } from '@/application/aspects/GovernanceExecutionAspect.js'
import {
  createSequenceLedgerBlueprint,
  ensureSequenceLedgerAttributeTypes,
} from '@/application/blueprints/SequenceLedgerBlueprint.js'
import {
  ARTIFACT_TYPE_DEFS_TABLE,
  ASSEMBLY_SNAPSHOTS_TABLE,
  ATOMIC_ARTIFACTS_TABLE,
  PLACEMENT_SLOTS_TABLE,
  SEQUENCE_WORKSPACES_TABLE,
  SLOT_ATTACHMENTS_TABLE,
} from '@/application/services/EavGovernanceGuard.js'
import { InformationArchitectureService } from '@/application/services/InformationArchitectureService.js'
import type {
  AppliedBlueprintResult,
  InformationArchitectureDeps,
} from '@/application/services/InformationArchitectureTypes.js'
import {
  type JsonSchema,
  validateValueAgainstJsonSchema,
} from '@/core/schema/TableSchemaProjection.js'
import type { NodeId, RelationTypeId, TableId } from '@/core/types/CommonTypes.js'
import type { Attribute } from '@/domain/entities/Attribute.js'
import type { Node } from '@/domain/entities/Node.js'
import { NodeRelation } from '@/domain/entities/NodeRelation.js'
import { RelationType } from '@/domain/entities/RelationType.js'
import {
  compareRankKeys,
  generateBalancedRanks,
  generateRankBetween,
  isValidRankKey,
} from '@/domain/services/LexoRank.js'
import {
  ConflictException,
  NotFoundException,
  ValidationException,
} from '@/shared/exceptions/DomainException.js'
import { sha256Hex } from '@/shared/utils/portableHash.js'
import type { SafeJsonValue } from '@/shared/utils/safeJson.js'
import type {
  AnchorPoint,
  ArtifactCategory,
  ArtifactStatus,
  ArtifactTypeDefRecord,
  ArtifactUsageResult,
  AssemblySnapshotRecord,
  AtomicArtifactRecord,
  AttachToSlotInput,
  BoundaryDiffResult,
  BoundaryEdge,
  CommitSnapshotInput,
  CommittedAssemblySnapshotContract,
  CreateArtifactInput,
  CreateArtifactRevisionInput,
  CreateWorkspaceInput,
  DefineArtifactTypeInput,
  ImmutableAtomicArtifactContract,
  InsertSlotInput,
  MoveSlotInput,
  MutablePlacementSlotContract,
  PinPolicy,
  PlacementSlotRecord,
  ResolvedAttachmentItem,
  ResolvedTimelineItem,
  ResolvedTimelineResult,
  ResolvedTimelineSlotDetail,
  RestoreSnapshotToWorkspaceInput,
  RestoreSnapshotToWorkspaceResult,
  SequenceWorkspaceRecord,
  SlotAttachmentRecord,
  UpdateArtifactDraftInput,
  UpdateArtifactTypeInput,
  UpdateSlotInput,
} from './SequenceLedgerTypes.js'

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJson(item))
  }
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

function asNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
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
 * Operational EAV orchestration service for the 3-tier (+ Tier 0) architecture:
 * - Tier 0: `artifact_type_defs`
 * - Tier 1: `atomic_artifacts` (immutable once SEALED)
 * - Tier 2: `sequence_workspaces`, `placement_slots`, `slot_attachments` (LexoRank + relative timing)
 * - Tier 3: `assembly_snapshots` (append-only committed ledger + O(N) boundary edge diff)
 *
 * Built strictly with zero Node-specific or external dependencies so it runs
 * identically across Node 26, Cloudflare Durable Objects, and Browser WASM.
 */
export class SequenceLedgerService {
  private readonly ia: InformationArchitectureService
  readonly aspect: GovernanceExecutionAspect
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
        await ensureSequenceLedgerAttributeTypes(this.deps.attributeTypeRepository)
        return await this.ia.applyBlueprint(createSequenceLedgerBlueprint())
      })().catch((error) => {
        this.schemaReadyPromise = null
        throw error
      })
    }
    return await this.schemaReadyPromise
  }

  // =====================================================================
  // Tier 0: Artifact Type Definitions (Constitution)
  // =====================================================================

  async defineArtifactType(input: DefineArtifactTypeInput): Promise<ArtifactTypeDefRecord> {
    return this.aspect.execute(
      'sequence',
      'defineArtifactType',
      async () => {
        const typeCode = input.typeCode?.trim()
        if (!typeCode) {
          throw new ValidationException('typeCode is required', { field: 'typeCode' })
        }
        const existing = await this.getArtifactType(typeCode)
        if (existing) {
          throw new ConflictException(`Artifact type '${typeCode}' already exists`)
        }

        const tableId = await this.requireTableId(ARTIFACT_TYPE_DEFS_TABLE)
        const created = await this.deps.createNodeUseCase.execute({
          tableId,
          content: typeCode,
          title: typeCode,
          attributes: {
            type_code: typeCode,
            category: input.category,
            is_temporal: input.isTemporal ?? true,
            payload_schema: input.payloadSchema as SafeJsonValue,
          },
        })

        return this.toArtifactTypeDefRecord(created.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { typeCode: input.typeCode, category: input.category },
      },
    )
  }

  async updateArtifactType(
    typeCode: string,
    patch: UpdateArtifactTypeInput,
  ): Promise<ArtifactTypeDefRecord> {
    await this.ensureSchema()
    const existing = await this.getArtifactType(typeCode)
    if (!existing) {
      throw new NotFoundException(`Artifact type '${typeCode}' not found`)
    }

    const attrPatch: Record<string, unknown> = {}
    if (patch.category !== undefined) attrPatch.category = patch.category
    if (patch.isTemporal !== undefined) attrPatch.is_temporal = patch.isTemporal
    if (patch.payloadSchema !== undefined) attrPatch.payload_schema = patch.payloadSchema

    if (Object.keys(attrPatch).length === 0) {
      return existing
    }

    const updated = await this.requireUpdateNodeUseCase().execute(existing.nodeId, {
      attributes: attrPatch,
    })
    return this.toArtifactTypeDefRecord(updated.node)
  }

  async getArtifactType(typeCode: string): Promise<ArtifactTypeDefRecord | null> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(ARTIFACT_TYPE_DEFS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) => row.attributes.type_code === typeCode || row.node.getContent() === typeCode,
    )
    return match ? this.toArtifactTypeDefRecordFromHydrated(match) : null
  }

  async listArtifactTypes(): Promise<ArtifactTypeDefRecord[]> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(ARTIFACT_TYPE_DEFS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .map((row) => this.toArtifactTypeDefRecordFromHydrated(row))
      .sort((a, b) => a.typeCode.localeCompare(b.typeCode))
  }

  // =====================================================================
  // Tier 1: Immutable Atomic Artifacts
  // =====================================================================

  async createArtifact(input: CreateArtifactInput): Promise<AtomicArtifactRecord> {
    return this.aspect.execute(
      'sequence',
      'createArtifact',
      async () => {
        const typeCode = input.typeCode?.trim()
        const lineageId = input.lineageId?.trim()
        const revisionNo = input.revisionNo ?? 1
        const status: ArtifactStatus = input.status ?? 'DRAFT'

        if (!typeCode) throw new ValidationException('typeCode is required', { field: 'typeCode' })
        if (!lineageId) throw new ValidationException('lineageId is required', { field: 'lineageId' })

        const typeDef = await this.getArtifactType(typeCode)
        if (!typeDef) {
          throw new NotFoundException(`Artifact type '${typeCode}' is not defined in Tier 0`)
        }

        const payloadValidation = validateValueAgainstJsonSchema(
          input.payload,
          typeDef.payloadSchema,
          '#/payload',
        )
        if (!payloadValidation.valid) {
          throw new ValidationException(
            `Artifact payload failed Tier 0 '${typeCode}' schema validation: ${payloadValidation.errors[0]?.message ?? 'invalid payload'}`,
            { validationErrors: payloadValidation.errors, typeCode },
          )
        }

        const intrinsicDurationMs =
          input.intrinsicDurationMs === undefined ? null : input.intrinsicDurationMs
        if (typeDef.isTemporal && intrinsicDurationMs !== null && intrinsicDurationMs < 0) {
          throw new ValidationException('intrinsicDurationMs must be >= 0', {
            field: 'intrinsicDurationMs',
          })
        }

        const storageUri = input.storageUri === undefined ? null : input.storageUri
        const artifactId = input.artifactId?.trim() || generateUuidV4()
        const contentSha256 =
          input.contentSha256?.trim() ||
          sha256Hex(
            canonicalJsonString({
              type_code: typeCode,
              lineage_id: lineageId,
              revision_no: revisionNo,
              intrinsic_duration_ms: intrinsicDurationMs,
              storage_uri: storageUri,
              payload: input.payload,
            }),
          )

        const artifactsTableId = await this.requireTableId(ATOMIC_ARTIFACTS_TABLE)
        const existingRows = await this.loadHydratedRows(artifactsTableId)
        for (const row of existingRows) {
          if (row.attributes.artifact_id === artifactId) {
            throw new ConflictException(`Atomic artifact with artifact_id '${artifactId}' already exists`)
          }
          if (
            row.attributes.lineage_id === lineageId &&
            Number(row.attributes.revision_no) === revisionNo
          ) {
            throw new ConflictException(
              `Atomic artifact '${lineageId}' revision ${revisionNo} already exists`,
            )
          }
        }

        const created = await this.deps.createNodeUseCase.execute({
          tableId: artifactsTableId,
          content: `${lineageId}#r${revisionNo}`,
          title: `${lineageId} rev ${revisionNo}`,
          attributes: {
            artifact_id: artifactId,
            type_code: typeCode,
            type_def_node_id: typeDef.nodeId,
            lineage_id: lineageId,
            revision_no: revisionNo,
            status,
            intrinsic_duration_ms: intrinsicDurationMs,
            content_sha256: contentSha256,
            storage_uri: storageUri,
            payload: input.payload,
          },
        })

        return this.toAtomicArtifactRecord(created.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { typeCode: input.typeCode, lineageId: input.lineageId },
      },
    )
  }

  async updateArtifactDraft(
    artifactIdOrNodeId: string,
    patch: UpdateArtifactDraftInput,
  ): Promise<AtomicArtifactRecord> {
    await this.ensureSchema()
    const existing = await this.requireArtifact(artifactIdOrNodeId)
    const typeDef = await this.getArtifactType(existing.contract.type_code)
    if (!typeDef) {
      throw new NotFoundException(`Artifact type '${existing.contract.type_code}' not found`)
    }

    if (patch.payload !== undefined) {
      const payloadValidation = validateValueAgainstJsonSchema(
        patch.payload,
        typeDef.payloadSchema,
        '#/payload',
      )
      if (!payloadValidation.valid) {
        throw new ValidationException(
          `Artifact payload failed Tier 0 '${typeDef.typeCode}' schema validation: ${payloadValidation.errors[0]?.message ?? 'invalid payload'}`,
          { validationErrors: payloadValidation.errors, typeCode: typeDef.typeCode },
        )
      }
    }

    const nextDuration =
      patch.intrinsicDurationMs !== undefined
        ? patch.intrinsicDurationMs
        : existing.contract.intrinsic_duration_ms
    const nextStorageUri =
      patch.storageUri !== undefined ? patch.storageUri : existing.contract.storage_uri
    const nextPayload = patch.payload !== undefined ? patch.payload : existing.contract.payload
    const nextSha =
      patch.contentSha256 ??
      sha256Hex(
        canonicalJsonString({
          type_code: existing.contract.type_code,
          lineage_id: existing.contract.lineage_id,
          revision_no: existing.contract.revision_no,
          intrinsic_duration_ms: nextDuration,
          storage_uri: nextStorageUri,
          payload: nextPayload,
        }),
      )

    const attrPatch: Record<string, unknown> = {
      content_sha256: nextSha,
    }
    if (patch.intrinsicDurationMs !== undefined) attrPatch.intrinsic_duration_ms = nextDuration
    if (patch.storageUri !== undefined) attrPatch.storage_uri = nextStorageUri
    if (patch.payload !== undefined) attrPatch.payload = nextPayload

    const updated = await this.requireUpdateNodeUseCase().execute(existing.nodeId, {
      attributes: attrPatch,
    })
    return this.toAtomicArtifactRecord(updated.node)
  }

  async sealArtifact(artifactIdOrNodeId: string): Promise<AtomicArtifactRecord> {
    return this.aspect.execute(
      'sequence',
      'sealArtifact',
      async () => {
        const existing = await this.requireArtifact(artifactIdOrNodeId)
        if (existing.contract.status === 'SEALED') {
          return existing
        }
        if (existing.contract.status === 'DEPRECATED') {
          throw new ValidationException(
            `Deprecated artifact '${existing.contract.lineage_id}' rev ${existing.contract.revision_no} cannot be sealed`,
          )
        }
        const updated = await this.requireUpdateNodeUseCase().execute(existing.nodeId, {
          attributes: { status: 'SEALED' },
        })
        return this.toAtomicArtifactRecord(updated.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { artifactIdOrNodeId },
      },
    )
  }

  async deprecateArtifact(artifactIdOrNodeId: string): Promise<AtomicArtifactRecord> {
    await this.ensureSchema()
    const existing = await this.requireArtifact(artifactIdOrNodeId)
    if (existing.contract.status === 'DEPRECATED') {
      return existing
    }
    const updated = await this.requireUpdateNodeUseCase().execute(existing.nodeId, {
      attributes: { status: 'DEPRECATED' },
    })
    return this.toAtomicArtifactRecord(updated.node)
  }

  async createArtifactRevision(
    lineageId: string,
    input: CreateArtifactRevisionInput,
  ): Promise<AtomicArtifactRecord> {
    return this.aspect.execute(
      'sequence',
      'createArtifactRevision',
      async () => {
        const lineage = await this.listArtifactLineage(lineageId)
        if (lineage.length === 0) {
          throw new NotFoundException(`No existing atomic_artifacts found for lineage '${lineageId}'`)
        }
        const latest = lineage[lineage.length - 1] as AtomicArtifactRecord
        const nextRevision = latest.contract.revision_no + 1

        const created = await this.createArtifact({
          artifactId: input.artifactId,
          typeCode: latest.contract.type_code,
          lineageId,
          revisionNo: nextRevision,
          status: input.status ?? 'SEALED',
          intrinsicDurationMs:
            input.intrinsicDurationMs !== undefined
              ? input.intrinsicDurationMs
              : latest.contract.intrinsic_duration_ms,
          contentSha256: input.contentSha256,
          storageUri:
            input.storageUri !== undefined ? input.storageUri : latest.contract.storage_uri,
          payload: input.payload,
        })

        const artifactsTableId = await this.requireTableId(ATOMIC_ARTIFACTS_TABLE)
        await this.createGraphRelation(
          artifactsTableId as TableId,
          created.nodeId as NodeId,
          latest.nodeId as NodeId,
          'revises',
          { lineageId, fromRevision: nextRevision, toRevision: latest.contract.revision_no },
        )

        return created
      },
      {
        before: () => this.ensureSchema(),
        metadata: { lineageId },
      },
    )
  }

  async getArtifact(artifactIdOrNodeId: string): Promise<AtomicArtifactRecord | null> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(ATOMIC_ARTIFACTS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) =>
        row.attributes.artifact_id === artifactIdOrNodeId ||
        String(row.node.getId()) === artifactIdOrNodeId ||
        row.node.getContent() === artifactIdOrNodeId,
    )
    return match ? this.toAtomicArtifactRecordFromHydrated(match) : null
  }

  async listArtifactLineage(lineageId: string): Promise<AtomicArtifactRecord[]> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(ATOMIC_ARTIFACTS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .filter((row) => row.attributes.lineage_id === lineageId)
      .map((row) => this.toAtomicArtifactRecordFromHydrated(row))
      .sort((a, b) => a.contract.revision_no - b.contract.revision_no)
  }

  async exportArtifactContract(
    artifactIdOrNodeId: string,
  ): Promise<ImmutableAtomicArtifactContract> {
    const artifact = await this.requireArtifact(artifactIdOrNodeId)
    return artifact.contract
  }

  // =====================================================================
  // Tier 2: Workspaces, Mutable Placement Slots & Slot Attachments
  // =====================================================================

  async createWorkspace(input: CreateWorkspaceInput): Promise<SequenceWorkspaceRecord> {
    await this.ensureSchema()
    const workspaceCode = input.workspaceCode?.trim()
    if (!workspaceCode) {
      throw new ValidationException('workspaceCode is required', { field: 'workspaceCode' })
    }
    const existing = await this.getWorkspace(workspaceCode)
    if (existing) {
      throw new ConflictException(`Workspace '${workspaceCode}' already exists`)
    }

    let baseSnapshotId: string | null = input.baseSnapshotId ?? null
    let baseSnapshotNodeId: string | null = null
    if (baseSnapshotId) {
      const snap = await this.getSnapshot(baseSnapshotId)
      if (!snap) {
        throw new NotFoundException(`Base snapshot '${baseSnapshotId}' not found`)
      }
      baseSnapshotId = snap.contract.snapshot_id
      baseSnapshotNodeId = snap.nodeId
    }

    const tableId = await this.requireTableId(SEQUENCE_WORKSPACES_TABLE)
    const workspaceId = input.workspaceId?.trim() || generateUuidV4()
    const attrs: Record<string, unknown> = {
      workspace_id: workspaceId,
      workspace_code: workspaceCode,
      base_snapshot_id: baseSnapshotId,
      title: input.title,
    }
    if (baseSnapshotNodeId) {
      attrs.base_snapshot_node_id = baseSnapshotNodeId
    }

    const created = await this.deps.createNodeUseCase.execute({
      tableId,
      content: workspaceCode,
      title: input.title,
      attributes: attrs,
    })

    return this.toWorkspaceRecord(created.node)
  }

  async getWorkspace(workspaceIdOrCode: string): Promise<SequenceWorkspaceRecord | null> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(SEQUENCE_WORKSPACES_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) =>
        row.attributes.workspace_id === workspaceIdOrCode ||
        row.attributes.workspace_code === workspaceIdOrCode ||
        String(row.node.getId()) === workspaceIdOrCode,
    )
    return match ? this.toWorkspaceRecordFromHydrated(match) : null
  }

  async listWorkspaces(): Promise<SequenceWorkspaceRecord[]> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(SEQUENCE_WORKSPACES_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .map((row) => this.toWorkspaceRecordFromHydrated(row))
      .sort((a, b) => a.workspaceCode.localeCompare(b.workspaceCode))
  }

  async insertSlot(input: InsertSlotInput): Promise<PlacementSlotRecord> {
    return this.aspect.execute(
      'sequence',
      'insertSlot',
      async () => {
        const workspace = await this.requireWorkspace(input.workspaceIdOrCode)
        const artifact = await this.requireArtifact(input.pinnedArtifactId)

        if (artifact.contract.lineage_id !== input.lineageId) {
          throw new ValidationException(
            `Slot lineageId '${input.lineageId}' does not match pinned artifact lineage '${artifact.contract.lineage_id}'`,
            { field: 'lineageId' },
          )
        }

        const trackCode = input.trackCode?.trim() || 'MAIN'
        const trackSlots = await this.loadTrackSlots(workspace.workspaceId, trackCode)
        const rankKey = this.resolveTargetRankKey(
          trackSlots,
          undefined,
          input.rankKey,
          input.beforeSlotId,
          input.afterSlotId,
        )

        if (trackSlots.some((slot) => slot.contract.rank_key === rankKey)) {
          throw new ConflictException(
            `Rank key '${rankKey}' already exists on track '${trackCode}' in workspace '${workspace.workspaceCode}'`,
          )
        }

        const slotId = input.slotId?.trim() || generateUuidV4()
        const slotsTableId = await this.requireTableId(PLACEMENT_SLOTS_TABLE)
        const created = await this.deps.createNodeUseCase.execute({
          tableId: slotsTableId,
          content: `${workspace.workspaceId}::${trackCode}::${rankKey}`,
          title: `${trackCode}:${rankKey} (${input.lineageId})`,
          attributes: {
            slot_id: slotId,
            workspace_id: workspace.workspaceId,
            workspace_node_id: workspace.nodeId,
            track_code: trackCode,
            rank_key: rankKey,
            lineage_id: input.lineageId,
            pinned_artifact_id: artifact.contract.artifact_id,
            pinned_artifact_node_id: artifact.nodeId,
            pin_policy: input.pinPolicy ?? 'PINNED',
            pre_gap_ms: input.preGapMs ?? 0,
            trim_in_ms: input.trimInMs ?? 0,
            effective_duration_ms: input.effectiveDurationMs,
            slot_overrides: input.slotOverrides ?? {},
          },
        })

        return this.toPlacementSlotRecord(created.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: {
          workspaceIdOrCode: input.workspaceIdOrCode,
          lineageId: input.lineageId,
          trackCode: input.trackCode ?? 'MAIN',
        },
      },
    )
  }

  /**
   * Reorders a single slot by updating ONLY that slot's `rank_key` (and content key).
   * Performs zero writes to `atomic_artifacts` or `slot_attachments`.
   */
  async moveSlot(input: MoveSlotInput): Promise<PlacementSlotRecord> {
    return this.aspect.execute(
      'sequence',
      'moveSlot',
      async () => {
        const slot = await this.requireSlot(input.slotId)
        const trackSlots = (
          await this.loadTrackSlots(slot.workspaceId, slot.contract.track_code)
        ).filter((candidate) => candidate.contract.slot_id !== slot.contract.slot_id)

        const nextRankKey = this.resolveTargetRankKey(
          trackSlots,
          slot.contract.rank_key,
          input.rankKey,
          input.beforeSlotId,
          input.afterSlotId,
        )

        if (nextRankKey === slot.contract.rank_key) {
          return slot
        }
        if (trackSlots.some((candidate) => candidate.contract.rank_key === nextRankKey)) {
          throw new ConflictException(
            `Target rank_key '${nextRankKey}' already exists in track '${slot.contract.track_code}'`,
          )
        }

        const updated = await this.requireUpdateNodeUseCase().execute(slot.nodeId, {
          content: `${slot.workspaceId}::${slot.contract.track_code}::${nextRankKey}`,
          title: `${slot.contract.track_code}:${nextRankKey} (${slot.contract.lineage_id})`,
          attributes: {
            rank_key: nextRankKey,
          },
        })
        return this.toPlacementSlotRecord(updated.node)
      },
      {
        before: () => this.ensureSchema(),
        metadata: { slotId: input.slotId },
      },
    )
  }

  async updateSlot(slotId: string, patch: UpdateSlotInput): Promise<PlacementSlotRecord> {
    await this.ensureSchema()
    const slot = await this.requireSlot(slotId)
    const attrPatch: Record<string, unknown> = {}

    if (patch.pinnedArtifactId !== undefined) {
      const artifact = await this.requireArtifact(patch.pinnedArtifactId)
      if (artifact.contract.lineage_id !== slot.contract.lineage_id) {
        throw new ValidationException(
          `Pinned artifact lineage '${artifact.contract.lineage_id}' must match slot lineage '${slot.contract.lineage_id}'`,
          { field: 'pinnedArtifactId' },
        )
      }
      attrPatch.pinned_artifact_id = artifact.contract.artifact_id
      attrPatch.pinned_artifact_node_id = artifact.nodeId
    }
    if (patch.pinPolicy !== undefined) attrPatch.pin_policy = patch.pinPolicy
    if (patch.preGapMs !== undefined) attrPatch.pre_gap_ms = patch.preGapMs
    if (patch.trimInMs !== undefined) attrPatch.trim_in_ms = patch.trimInMs
    if (patch.effectiveDurationMs !== undefined) {
      attrPatch.effective_duration_ms = patch.effectiveDurationMs
    }
    if (patch.slotOverrides !== undefined) attrPatch.slot_overrides = patch.slotOverrides

    if (Object.keys(attrPatch).length === 0) {
      return slot
    }

    const updated = await this.requireUpdateNodeUseCase().execute(slot.nodeId, {
      attributes: attrPatch,
    })
    return this.toPlacementSlotRecord(updated.node)
  }

  async deleteSlot(slotId: string): Promise<void> {
    await this.ensureSchema()
    const slot = await this.requireSlot(slotId)
    const attachments = await this.loadSlotAttachments(slot.contract.slot_id)
    for (const att of attachments) {
      await this.deps.nodeRepository.delete(att.nodeId as NodeId)
    }
    await this.deps.nodeRepository.delete(slot.nodeId as NodeId)
  }

  /**
   * Rebalances all `rank_key` values on a track into compact evenly spaced ASCII LexoRank keys
   * without touching `atomic_artifacts` or `slot_attachments`.
   */
  async rebalanceTrackRanks(
    workspaceIdOrCode: string,
    trackCode = 'MAIN',
  ): Promise<PlacementSlotRecord[]> {
    await this.ensureSchema()
    const workspace = await this.requireWorkspace(workspaceIdOrCode)
    const trackSlots = await this.loadTrackSlots(workspace.workspaceId, trackCode)
    if (trackSlots.length === 0) return []

    const balanced = generateBalancedRanks(trackSlots.length)
    // Pass 1: move node.content to unique temporary keys to prevent transient UNIQUE(table_id, content) collisions
    for (const slot of trackSlots) {
      await this.requireUpdateNodeUseCase().execute(slot.nodeId, {
        content: `${workspace.workspaceId}::${trackCode}::rebal-${slot.contract.slot_id}`,
      })
    }

    // Pass 2: assign balanced rank_keys and canonical content
    const updatedSlots: PlacementSlotRecord[] = []
    for (let i = 0; i < trackSlots.length; i += 1) {
      const slot = trackSlots[i] as PlacementSlotRecord
      const rankKey = balanced[i] as string
      const updated = await this.requireUpdateNodeUseCase().execute(slot.nodeId, {
        content: `${workspace.workspaceId}::${trackCode}::${rankKey}`,
        title: `${trackCode}:${rankKey} (${slot.contract.lineage_id})`,
        attributes: { rank_key: rankKey },
      })
      updatedSlots.push(this.toPlacementSlotRecord(updated.node))
    }

    return updatedSlots
  }

  async attachToSlot(input: AttachToSlotInput): Promise<SlotAttachmentRecord> {
    await this.ensureSchema()
    const slot = await this.requireSlot(input.parentSlotId)
    const artifact = await this.requireArtifact(input.artifactId)
    const attachmentId = input.attachmentId?.trim() || generateUuidV4()
    const durationMs = input.durationMs === undefined ? null : input.durationMs
    const tableId = await this.requireTableId(SLOT_ATTACHMENTS_TABLE)

    const created = await this.deps.createNodeUseCase.execute({
      tableId,
      content: attachmentId,
      title: `${input.roleCode} -> ${slot.contract.slot_id}`,
      attributes: {
        attachment_id: attachmentId,
        parent_slot_id: slot.contract.slot_id,
        parent_slot_node_id: slot.nodeId,
        artifact_id: artifact.contract.artifact_id,
        artifact_node_id: artifact.nodeId,
        role_code: input.roleCode,
        anchor_point: input.anchorPoint ?? 'START',
        offset_ms: input.offsetMs ?? 0,
        duration_ms: durationMs,
      },
    })

    return this.toSlotAttachmentRecord(created.node)
  }

  async detachFromSlot(attachmentId: string): Promise<void> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(SLOT_ATTACHMENTS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) =>
        row.attributes.attachment_id === attachmentId ||
        String(row.node.getId()) === attachmentId,
    )
    if (!match) {
      throw new NotFoundException(`Slot attachment '${attachmentId}' not found`)
    }
    await this.deps.nodeRepository.delete(match.node.getId() as NodeId)
  }

  async exportSlotContract(slotId: string): Promise<MutablePlacementSlotContract> {
    await this.ensureSchema()
    const slot = await this.requireSlot(slotId)
    const attachments = await this.loadSlotAttachments(slot.contract.slot_id)
    return {
      ...slot.contract,
      attachments: attachments.map((att) => att.contract),
    }
  }

  // =====================================================================
  // Derived Timeline Integration (`v_resolved_timeline` equivalent)
  // =====================================================================

  async resolveTimeline(
    workspaceIdOrCode: string,
    trackCode = 'MAIN',
  ): Promise<ResolvedTimelineResult> {
    await this.ensureSchema()
    const workspace = await this.requireWorkspace(workspaceIdOrCode)
    const trackSlots = await this.loadTrackSlots(workspace.workspaceId, trackCode)

    const artifactsTableId = await this.requireTableId(ATOMIC_ARTIFACTS_TABLE)
    const artifactRows = await this.loadHydratedRows(artifactsTableId)
    const artifacts = artifactRows.map((row) =>
      this.toAtomicArtifactRecordFromHydrated(row),
    )
    const artifactById = new Map<string, AtomicArtifactRecord>(
      artifacts.map((art) => [art.contract.artifact_id, art]),
    )
    const latestSealedByLineage = new Map<string, AtomicArtifactRecord>()
    for (const art of artifacts) {
      if (art.contract.status !== 'SEALED') continue
      const existing = latestSealedByLineage.get(art.contract.lineage_id)
      if (!existing || art.contract.revision_no > existing.contract.revision_no) {
        latestSealedByLineage.set(art.contract.lineage_id, art)
      }
    }

    const attachmentsTableId = await this.requireTableId(SLOT_ATTACHMENTS_TABLE)
    const allAttachments = (await this.loadHydratedRows(attachmentsTableId)).map(
      (row) => this.toSlotAttachmentRecordFromHydrated(row),
    )
    const attachmentsBySlotId = new Map<string, SlotAttachmentRecord[]>()
    for (const att of allAttachments) {
      const list = attachmentsBySlotId.get(att.parentSlotId) ?? []
      list.push(att)
      attachmentsBySlotId.set(att.parentSlotId, list)
    }

    const warnings: string[] = []
    const items: ResolvedTimelineSlotDetail[] = []
    const boundaryEdges: BoundaryEdge[] = []
    let accumulatedMs = 0

    for (let index = 0; index < trackSlots.length; index += 1) {
      const slot = trackSlots[index] as PlacementSlotRecord
      let resolvedArtifact = artifactById.get(slot.contract.pinned_artifact_id)
      if (slot.contract.pin_policy === 'TRACK_LATEST') {
        const latestSealed = latestSealedByLineage.get(slot.contract.lineage_id)
        if (latestSealed) {
          resolvedArtifact = latestSealed
        } else {
          warnings.push(
            `Slot '${slot.contract.slot_id}' uses TRACK_LATEST for '${slot.contract.lineage_id}' but no SEALED revision exists; falling back to pinned artifact`,
          )
        }
      }

      if (!resolvedArtifact) {
        throw new NotFoundException(
          `Pinned artifact '${slot.contract.pinned_artifact_id}' not found for slot '${slot.contract.slot_id}'`,
        )
      }

      const resolvedStartMs = accumulatedMs + slot.contract.pre_gap_ms
      const resolvedEndMs = resolvedStartMs + slot.contract.effective_duration_ms
      accumulatedMs += slot.contract.pre_gap_ms + slot.contract.effective_duration_ms

      const slotAtts = attachmentsBySlotId.get(slot.contract.slot_id) ?? []
      const resolvedAttachments: ResolvedAttachmentItem[] = slotAtts
        .map((att) => {
          const attArtifact = artifactById.get(att.contract.artifact_id)
          if (!attArtifact) {
            throw new NotFoundException(
              `Attachment artifact '${att.contract.artifact_id}' not found for attachment '${att.contract.attachment_id}'`,
            )
          }
          const anchorBase =
            att.contract.anchor_point === 'START' ? resolvedStartMs : resolvedEndMs
          const attStartMs = anchorBase + att.contract.offset_ms
          const attEndMs =
            att.contract.duration_ms !== null
              ? attStartMs + att.contract.duration_ms
              : null
          return {
            attachment_id: att.contract.attachment_id,
            artifact_id: attArtifact.contract.artifact_id,
            content_sha256: attArtifact.contract.content_sha256,
            resolved_start_ms: attStartMs,
            resolved_end_ms: attEndMs,
          }
        })
        .sort(
          (a, b) =>
            a.resolved_start_ms - b.resolved_start_ms ||
            a.attachment_id.localeCompare(b.attachment_id),
        )

      const prevItem = index > 0 ? items[index - 1] : undefined
      if (prevItem) {
        boundaryEdges.push({
          from_slot_id: prevItem.slot_id,
          to_slot_id: slot.contract.slot_id,
          gap_ms: slot.contract.pre_gap_ms,
          edge_digest_sha256: sha256Hex(
            `${prevItem.content_sha256}:${resolvedArtifact.contract.content_sha256}:${slot.contract.pre_gap_ms}`,
          ),
        })
      }

      items.push({
        order_index: index,
        slot_id: slot.contract.slot_id,
        artifact_id: resolvedArtifact.contract.artifact_id,
        lineage_id: resolvedArtifact.contract.lineage_id,
        revision_no: resolvedArtifact.contract.revision_no,
        content_sha256: resolvedArtifact.contract.content_sha256,
        resolved_start_ms: resolvedStartMs,
        resolved_end_ms: resolvedEndMs,
        trim_in_ms: slot.contract.trim_in_ms,
        resolved_attachments: resolvedAttachments,
        rank_key: slot.contract.rank_key,
        track_code: slot.contract.track_code,
        pin_policy: slot.contract.pin_policy,
        pre_gap_ms: slot.contract.pre_gap_ms,
        effective_duration_ms: slot.contract.effective_duration_ms,
        artifact_status: resolvedArtifact.contract.status,
        prev_artifact_sha256: prevItem ? prevItem.content_sha256 : null,
      })
    }

    const totalDurationMs =
      items.length === 0 ? 0 : Math.max(0, ...items.map((item) => item.resolved_end_ms))

    return {
      workspaceId: workspace.workspaceId,
      workspaceCode: workspace.workspaceCode,
      trackCode,
      totalDurationMs,
      items,
      boundaryEdges,
      warnings,
    }
  }

  // =====================================================================
  // Tier 3: Append-Only Assembly Snapshot Ledger, Boundary Diff & Rollback
  // =====================================================================

  async commitSnapshot(input: CommitSnapshotInput): Promise<AssemblySnapshotRecord> {
    return this.aspect.execute(
      'sequence',
      'commitSnapshot',
      async () => {
        return await this.executeCommitSnapshot(input)
      },
      {
        before: () => this.ensureSchema(),
        metadata: {
          workspaceIdOrCode: input.workspaceIdOrCode,
          trackCode: input.trackCode ?? 'MAIN',
        },
      },
    )
  }

  private async executeCommitSnapshot(
    input: CommitSnapshotInput,
  ): Promise<AssemblySnapshotRecord> {
    const committedBy = input.committedBy?.trim()
    if (!committedBy) {
      throw new ValidationException('committedBy is required', { field: 'committedBy' })
    }

    const workspace = await this.requireWorkspace(input.workspaceIdOrCode)
    const trackCode = input.trackCode?.trim() || 'MAIN'
    const timeline = await this.resolveTimeline(workspace.workspaceId, trackCode)

    for (const item of timeline.items) {
      if (item.artifact_status !== 'SEALED') {
        throw new ValidationException(
          `Cannot commit snapshot: slot '${item.slot_id}' resolved artifact '${item.lineage_id}' rev ${item.revision_no} has status '${item.artifact_status}' (must be SEALED)`,
          { slotId: item.slot_id, artifactId: item.artifact_id },
        )
      }
      if (item.resolved_start_ms < 0 || item.resolved_end_ms < 0) {
        throw new ValidationException(
          `Cannot commit snapshot: slot '${item.slot_id}' has negative resolved timestamp (${item.resolved_start_ms}..${item.resolved_end_ms} ms)`,
          { slotId: item.slot_id },
        )
      }
    }

    const snapshotsTableId = await this.requireTableId(ASSEMBLY_SNAPSHOTS_TABLE)
    const existingSnapshots = (await this.loadHydratedRows(snapshotsTableId)).map(
      (row) => this.toSnapshotRecordFromHydrated(row),
    )

    const assemblyNo =
      input.assemblyNo?.trim() || this.nextAssemblyNumber(existingSnapshots)
    if (
      existingSnapshots.some((snap) => snap.contract.assembly_no === assemblyNo)
    ) {
      throw new ConflictException(`Assembly snapshot '${assemblyNo}' already exists`)
    }

    const snapshotId = generateUuidV4()
    let parentSnapshotId: string | null = input.parentSnapshotId ?? workspace.baseSnapshotId
    let parentSnapshotNodeId: string | null = null
    if (parentSnapshotId) {
      const parentSnap = existingSnapshots.find(
        (snap) =>
          snap.contract.snapshot_id === parentSnapshotId ||
          snap.contract.assembly_no === parentSnapshotId ||
          snap.nodeId === parentSnapshotId,
      )
      if (!parentSnap) {
        throw new NotFoundException(`Parent snapshot '${parentSnapshotId}' not found`)
      }
      parentSnapshotId = parentSnap.contract.snapshot_id
      parentSnapshotNodeId = parentSnap.nodeId
    }

    const resolvedItems: ResolvedTimelineItem[] = timeline.items.map((item) => ({
      order_index: item.order_index,
      slot_id: item.slot_id,
      artifact_id: item.artifact_id,
      lineage_id: item.lineage_id,
      revision_no: item.revision_no,
      content_sha256: item.content_sha256,
      resolved_start_ms: item.resolved_start_ms,
      resolved_end_ms: item.resolved_end_ms,
      trim_in_ms: item.trim_in_ms,
      resolved_attachments: item.resolved_attachments,
    }))

    const resolvedManifest = {
      resolved_items: resolvedItems,
      boundary_edges: timeline.boundaryEdges,
    }
    const snapshotSha256 = sha256Hex(
      canonicalJsonString({
        total_duration_ms: timeline.totalDurationMs,
        resolved_items: resolvedItems,
        boundary_edges: timeline.boundaryEdges,
      }),
    )
    const committedAt = new Date().toISOString()

    const attrs: Record<string, unknown> = {
      snapshot_id: snapshotId,
      assembly_no: assemblyNo,
      workspace_id: workspace.workspaceId,
      workspace_node_id: workspace.nodeId,
      parent_snapshot_id: parentSnapshotId,
      total_duration_ms: timeline.totalDurationMs,
      snapshot_sha256: snapshotSha256,
      resolved_manifest: resolvedManifest,
      committed_by: committedBy,
      committed_at: committedAt,
    }
    if (parentSnapshotNodeId) {
      attrs.parent_snapshot_node_id = parentSnapshotNodeId
    }

    const created = await this.deps.createNodeUseCase.execute({
      tableId: snapshotsTableId,
      content: assemblyNo,
      title: `${assemblyNo} (${workspace.workspaceCode})`,
      attributes: attrs,
    })

    // Record freezesArtifact graph edges to every distinct resolved Tier 1 artifact
    const artifactsTableId = await this.requireTableId(ATOMIC_ARTIFACTS_TABLE)
    const artifactRows = await this.loadHydratedRows(artifactsTableId)
    const artifactNodeByUuid = new Map<string, string>(
      artifactRows.map((row) => [
        String(row.attributes.artifact_id),
        String(row.node.getId()),
      ]),
    )
    const frozenIds = new Set<string>()
    for (const item of resolvedItems) {
      frozenIds.add(item.artifact_id)
      for (const att of item.resolved_attachments) {
        frozenIds.add(att.artifact_id)
      }
    }
    for (const artId of frozenIds) {
      const targetNodeId = artifactNodeByUuid.get(artId)
      if (!targetNodeId) continue
      await this.createGraphRelation(
        snapshotsTableId as TableId,
        String(created.node.id) as NodeId,
        targetNodeId as NodeId,
        'freezesArtifact',
        { assemblyNo, artifactId: artId },
      )
    }

    return this.toSnapshotRecord(created.node)
  }

  async getSnapshot(snapshotIdOrNo: string): Promise<AssemblySnapshotRecord | null> {
    await this.ensureSchema()
    const tableId = await this.requireTableId(ASSEMBLY_SNAPSHOTS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) =>
        row.attributes.snapshot_id === snapshotIdOrNo ||
        row.attributes.assembly_no === snapshotIdOrNo ||
        String(row.node.getId()) === snapshotIdOrNo,
    )
    return match ? this.toSnapshotRecordFromHydrated(match) : null
  }

  async listSnapshots(workspaceIdOrCode?: string): Promise<AssemblySnapshotRecord[]> {
    await this.ensureSchema()
    let filterWorkspaceId: string | undefined
    if (workspaceIdOrCode) {
      const ws = await this.getWorkspace(workspaceIdOrCode)
      if (!ws) {
        throw new NotFoundException(`Workspace '${workspaceIdOrCode}' not found`)
      }
      filterWorkspaceId = ws.workspaceId
    }

    const tableId = await this.requireTableId(ASSEMBLY_SNAPSHOTS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .map((row) => this.toSnapshotRecordFromHydrated(row))
      .filter((snap) => !filterWorkspaceId || snap.contract.workspace_id === filterWorkspaceId)
      .sort((a, b) => a.contract.assembly_no.localeCompare(b.contract.assembly_no))
  }

  async exportSnapshotContract(
    snapshotIdOrNo: string,
  ): Promise<CommittedAssemblySnapshotContract> {
    const snapshot = await this.requireSnapshot(snapshotIdOrNo)
    return snapshot.contract
  }

  /**
   * O(N) boundary edge digest comparison between two committed snapshots.
   */
  async diffSnapshotBoundaries(
    fromSnapshotIdOrNo: string,
    toSnapshotIdOrNo: string,
  ): Promise<BoundaryDiffResult> {
    const [fromSnap, toSnap] = await Promise.all([
      this.requireSnapshot(fromSnapshotIdOrNo),
      this.requireSnapshot(toSnapshotIdOrNo),
    ])

    const fromByDigest = new Map<string, BoundaryEdge>(
      fromSnap.contract.boundary_edges.map((edge) => [edge.edge_digest_sha256, edge]),
    )
    const toByDigest = new Map<string, BoundaryEdge>(
      toSnap.contract.boundary_edges.map((edge) => [edge.edge_digest_sha256, edge]),
    )

    const unchangedEdges: BoundaryEdge[] = []
    const addedOrChangedEdges: BoundaryEdge[] = []
    for (const edge of toSnap.contract.boundary_edges) {
      if (fromByDigest.has(edge.edge_digest_sha256)) {
        unchangedEdges.push(edge)
      } else {
        addedOrChangedEdges.push(edge)
      }
    }

    const removedEdges: BoundaryEdge[] = []
    for (const edge of fromSnap.contract.boundary_edges) {
      if (!toByDigest.has(edge.edge_digest_sha256)) {
        removedEdges.push(edge)
      }
    }

    return {
      fromSnapshotId: fromSnap.contract.snapshot_id,
      fromAssemblyNo: fromSnap.contract.assembly_no,
      toSnapshotId: toSnap.contract.snapshot_id,
      toAssemblyNo: toSnap.contract.assembly_no,
      unchangedEdges,
      addedOrChangedEdges,
      removedEdges,
    }
  }

  /**
   * Rollback helper: restores a historical Tier 3 snapshot's frozen items into
   * a fresh Tier 2 workspace so it can be re-edited or re-committed as a new monotonic SEQ number.
   */
  async restoreSnapshotToWorkspace(
    input: RestoreSnapshotToWorkspaceInput,
  ): Promise<RestoreSnapshotToWorkspaceResult> {
    return this.aspect.execute(
      'sequence',
      'restoreSnapshotToWorkspace',
      async () => {
        const snapshot = await this.requireSnapshot(input.snapshotIdOrNo)
        const trackCode = input.trackCode?.trim() || 'MAIN'
        const workspace = await this.createWorkspace({
          workspaceCode: input.workspaceCode,
          title: input.title,
          baseSnapshotId: snapshot.contract.snapshot_id,
        })

        const items = snapshot.contract.resolved_items
        const ranks = generateBalancedRanks(items.length)
        let prevEndMs = 0
        let restoredAttachmentCount = 0

        for (let i = 0; i < items.length; i += 1) {
          const item = items[i] as ResolvedTimelineItem
          const rankKey = ranks[i] as string
          const preGapMs = item.resolved_start_ms - prevEndMs
          const effectiveDurationMs = item.resolved_end_ms - item.resolved_start_ms
          prevEndMs = item.resolved_end_ms

          const restoredSlot = await this.insertSlot({
            workspaceIdOrCode: workspace.workspaceId,
            trackCode,
            rankKey,
            lineageId: item.lineage_id,
            pinnedArtifactId: item.artifact_id,
            pinPolicy: 'PINNED',
            preGapMs,
            trimInMs: item.trim_in_ms,
            effectiveDurationMs,
          })

          for (const att of item.resolved_attachments ?? []) {
            const durationMs =
              att.resolved_end_ms !== null && att.resolved_end_ms !== undefined
                ? Math.max(0, att.resolved_end_ms - att.resolved_start_ms)
                : null
            await this.attachToSlot({
              parentSlotId: restoredSlot.contract.slot_id,
              artifactId: att.artifact_id,
              roleCode: 'RESTORED_ATTACHMENT',
              anchorPoint: 'START',
              offsetMs: att.resolved_start_ms - item.resolved_start_ms,
              durationMs,
            })
            restoredAttachmentCount += 1
          }
        }

        return {
          workspace,
          restoredSlotCount: items.length,
          restoredAttachmentCount,
        }
      },
      {
        before: () => this.ensureSchema(),
        metadata: {
          snapshotIdOrNo: input.snapshotIdOrNo,
          workspaceCode: input.workspaceCode,
        },
      },
    )
  }

  async getArtifactUsage(artifactIdOrNodeId: string): Promise<ArtifactUsageResult> {
    await this.ensureSchema()
    const artifact = await this.requireArtifact(artifactIdOrNodeId)
    const targetId = artifact.contract.artifact_id

    const [slotsTableId, attachmentsTableId, workspacesTableId, snapshotsTableId] =
      await Promise.all([
        this.requireTableId(PLACEMENT_SLOTS_TABLE),
        this.requireTableId(SLOT_ATTACHMENTS_TABLE),
        this.requireTableId(SEQUENCE_WORKSPACES_TABLE),
        this.requireTableId(ASSEMBLY_SNAPSHOTS_TABLE),
      ])

    const [slotRows, attachmentRows, workspaceRows, snapshotRows] = await Promise.all([
      this.loadHydratedRows(slotsTableId),
      this.loadHydratedRows(attachmentsTableId),
      this.loadHydratedRows(workspacesTableId),
      this.loadHydratedRows(snapshotsTableId),
    ])

    const referencingSlots = slotRows
      .map((row) => this.toPlacementSlotRecordFromHydrated(row))
      .filter((slot) => slot.contract.pinned_artifact_id === targetId)

    const referencingAttachments = attachmentRows
      .map((row) => this.toSlotAttachmentRecordFromHydrated(row))
      .filter((att) => att.contract.artifact_id === targetId)

    const referencedWorkspaceIds = new Set(
      referencingSlots.map((slot) => slot.workspaceId),
    )
    if (referencingAttachments.length > 0) {
      const slotWorkspaceById = new Map<string, string>(
        slotRows.map((row) => [
          String(row.attributes.slot_id),
          String(row.attributes.workspace_id),
        ]),
      )
      for (const att of referencingAttachments) {
        const wsId = slotWorkspaceById.get(att.parentSlotId)
        if (wsId) referencedWorkspaceIds.add(wsId)
      }
    }

    const referencingWorkspaces = workspaceRows
      .map((row) => this.toWorkspaceRecordFromHydrated(row))
      .filter((ws) => referencedWorkspaceIds.has(ws.workspaceId))

    const freezingSnapshots = snapshotRows
      .map((row) => this.toSnapshotRecordFromHydrated(row))
      .filter((snap) =>
        snap.contract.resolved_items.some(
          (item) =>
            item.artifact_id === targetId ||
            item.resolved_attachments.some((att) => att.artifact_id === targetId),
        ),
      )

    return {
      artifact,
      referencingSlots,
      referencingAttachments,
      referencingWorkspaces,
      freezingSnapshots,
    }
  }

  // =====================================================================
  // Internal Lookup, Rank Resolution & Hydration Helpers
  // =====================================================================

  private resolveTargetRankKey(
    otherSlots: PlacementSlotRecord[],
    currentRankKey: string | undefined,
    explicitRankKey?: string,
    beforeSlotId?: string | null,
    afterSlotId?: string | null,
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

    const sorted = [...otherSlots].sort((a, b) =>
      compareRankKeys(a.contract.rank_key, b.contract.rank_key),
    )

    if (beforeSlotId) {
      const targetIndex = sorted.findIndex((s) => s.contract.slot_id === beforeSlotId)
      if (targetIndex === -1) {
        throw new NotFoundException(`Target beforeSlotId '${beforeSlotId}' not found in track`)
      }
      const next = sorted[targetIndex]?.contract.rank_key
      const prev = targetIndex > 0 ? sorted[targetIndex - 1]?.contract.rank_key : undefined
      return generateRankBetween(prev, next)
    }

    if (afterSlotId) {
      const targetIndex = sorted.findIndex((s) => s.contract.slot_id === afterSlotId)
      if (targetIndex === -1) {
        throw new NotFoundException(`Target afterSlotId '${afterSlotId}' not found in track`)
      }
      const prev = sorted[targetIndex]?.contract.rank_key
      const next =
        targetIndex + 1 < sorted.length ? sorted[targetIndex + 1]?.contract.rank_key : undefined
      return generateRankBetween(prev, next)
    }

    if (currentRankKey !== undefined && sorted.length === 0) {
      return currentRankKey
    }

    const last = sorted.length > 0 ? sorted[sorted.length - 1]?.contract.rank_key : undefined
    return generateRankBetween(last, undefined)
  }

  private nextAssemblyNumber(existingSnapshots: AssemblySnapshotRecord[]): string {
    const year = new Date().getUTCFullYear()
    const prefix = `SEQ-${year}-`
    let maxSeq = 0
    for (const snap of existingSnapshots) {
      if (!snap.contract.assembly_no.startsWith(prefix)) continue
      const suffix = snap.contract.assembly_no.slice(prefix.length)
      const parsed = Number.parseInt(suffix, 10)
      if (Number.isSafeInteger(parsed) && parsed > maxSeq) {
        maxSeq = parsed
      }
    }
    return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`
  }

  private requireUpdateNodeUseCase() {
    const useCase = this.deps.updateNodeUseCase
    if (!useCase) {
      throw new ValidationException(
        'updateNodeUseCase is required for SequenceLedgerService mutations',
      )
    }
    return useCase
  }

  private async requireTableId(identifier: string): Promise<string> {
    const table = await this.deps.tableRepository.findByIdentifier(identifier)
    if (!table) {
      throw new NotFoundException(`Sequence ledger table '${identifier}' does not exist`)
    }
    return String(table.id)
  }

  private async requireArtifact(artifactIdOrNodeId: string): Promise<AtomicArtifactRecord> {
    const found = await this.getArtifact(artifactIdOrNodeId)
    if (!found) {
      throw new NotFoundException(`Atomic artifact '${artifactIdOrNodeId}' not found`)
    }
    return found
  }

  private async requireWorkspace(workspaceIdOrCode: string): Promise<SequenceWorkspaceRecord> {
    const found = await this.getWorkspace(workspaceIdOrCode)
    if (!found) {
      throw new NotFoundException(`Sequence workspace '${workspaceIdOrCode}' not found`)
    }
    return found
  }

  private async requireSlot(slotIdOrNodeId: string): Promise<PlacementSlotRecord> {
    const tableId = await this.requireTableId(PLACEMENT_SLOTS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    const match = rows.find(
      (row) =>
        row.attributes.slot_id === slotIdOrNodeId ||
        String(row.node.getId()) === slotIdOrNodeId,
    )
    if (!match) {
      throw new NotFoundException(`Placement slot '${slotIdOrNodeId}' not found`)
    }
    return this.toPlacementSlotRecordFromHydrated(match)
  }

  private async requireSnapshot(snapshotIdOrNo: string): Promise<AssemblySnapshotRecord> {
    const found = await this.getSnapshot(snapshotIdOrNo)
    if (!found) {
      throw new NotFoundException(`Assembly snapshot '${snapshotIdOrNo}' not found`)
    }
    return found
  }

  private async loadTrackSlots(
    workspaceId: string,
    trackCode: string,
  ): Promise<PlacementSlotRecord[]> {
    const tableId = await this.requireTableId(PLACEMENT_SLOTS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .filter(
        (row) =>
          row.attributes.workspace_id === workspaceId &&
          row.attributes.track_code === trackCode,
      )
      .map((row) => this.toPlacementSlotRecordFromHydrated(row))
      .sort((a, b) => compareRankKeys(a.contract.rank_key, b.contract.rank_key))
  }

  private async loadSlotAttachments(slotId: string): Promise<SlotAttachmentRecord[]> {
    const tableId = await this.requireTableId(SLOT_ATTACHMENTS_TABLE)
    const rows = await this.loadHydratedRows(tableId)
    return rows
      .filter((row) => row.attributes.parent_slot_id === slotId)
      .map((row) => this.toSlotAttachmentRecordFromHydrated(row))
      .sort((a, b) => a.contract.attachment_id.localeCompare(b.contract.attachment_id))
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
        `Sequence ledger relation: ${relationTypeIdentifier}`,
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

  private toArtifactTypeDefRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): ArtifactTypeDefRecord {
    const attrs = nodeDto.attributes ?? {}
    return {
      nodeId: String(nodeDto.id),
      typeCode: String(attrs.type_code ?? ''),
      category: String(attrs.category ?? 'PRIMARY') as ArtifactCategory,
      isTemporal: Boolean(attrs.is_temporal),
      payloadSchema: asRecord(attrs.payload_schema) as JsonSchema,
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

  private toArtifactTypeDefRecordFromHydrated(row: HydratedRow): ArtifactTypeDefRecord {
    return this.toArtifactTypeDefRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }

  private toAtomicArtifactRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): AtomicArtifactRecord {
    const attrs = nodeDto.attributes ?? {}
    const contract: ImmutableAtomicArtifactContract = {
      artifact_id: String(attrs.artifact_id ?? ''),
      type_code: String(attrs.type_code ?? ''),
      lineage_id: String(attrs.lineage_id ?? ''),
      revision_no: Number(attrs.revision_no ?? 1),
      status: String(attrs.status ?? 'DRAFT') as ArtifactStatus,
      intrinsic_duration_ms: asNullableNumber(attrs.intrinsic_duration_ms),
      content_sha256: String(attrs.content_sha256 ?? ''),
      storage_uri: asNullableString(attrs.storage_uri),
      payload: asRecord(attrs.payload),
    }
    return {
      nodeId: String(nodeDto.id),
      typeDefNodeId: String(attrs.type_def_node_id ?? ''),
      contract,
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

  private toAtomicArtifactRecordFromHydrated(row: HydratedRow): AtomicArtifactRecord {
    return this.toAtomicArtifactRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }

  private toWorkspaceRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): SequenceWorkspaceRecord {
    const attrs = nodeDto.attributes ?? {}
    return {
      nodeId: String(nodeDto.id),
      workspaceId: String(attrs.workspace_id ?? ''),
      workspaceCode: String(attrs.workspace_code ?? ''),
      baseSnapshotId: asNullableString(attrs.base_snapshot_id),
      baseSnapshotNodeId: asNullableString(attrs.base_snapshot_node_id),
      title: String(attrs.title ?? ''),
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

  private toWorkspaceRecordFromHydrated(row: HydratedRow): SequenceWorkspaceRecord {
    return this.toWorkspaceRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }

  private toPlacementSlotRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): PlacementSlotRecord {
    const attrs = nodeDto.attributes ?? {}
    return {
      nodeId: String(nodeDto.id),
      workspaceId: String(attrs.workspace_id ?? ''),
      workspaceNodeId: String(attrs.workspace_node_id ?? ''),
      pinnedArtifactNodeId: String(attrs.pinned_artifact_node_id ?? ''),
      contract: {
        slot_id: String(attrs.slot_id ?? ''),
        track_code: String(attrs.track_code ?? 'MAIN'),
        rank_key: String(attrs.rank_key ?? ''),
        lineage_id: String(attrs.lineage_id ?? ''),
        pinned_artifact_id: String(attrs.pinned_artifact_id ?? ''),
        pin_policy: String(attrs.pin_policy ?? 'PINNED') as PinPolicy,
        pre_gap_ms: Number(attrs.pre_gap_ms ?? 0),
        trim_in_ms: Number(attrs.trim_in_ms ?? 0),
        effective_duration_ms: Number(attrs.effective_duration_ms ?? 1),
        slot_overrides: asRecord(attrs.slot_overrides),
      },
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

  private toPlacementSlotRecordFromHydrated(row: HydratedRow): PlacementSlotRecord {
    return this.toPlacementSlotRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }

  private toSlotAttachmentRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): SlotAttachmentRecord {
    const attrs = nodeDto.attributes ?? {}
    return {
      nodeId: String(nodeDto.id),
      parentSlotId: String(attrs.parent_slot_id ?? ''),
      parentSlotNodeId: String(attrs.parent_slot_node_id ?? ''),
      artifactNodeId: String(attrs.artifact_node_id ?? ''),
      contract: {
        attachment_id: String(attrs.attachment_id ?? ''),
        artifact_id: String(attrs.artifact_id ?? ''),
        role_code: String(attrs.role_code ?? ''),
        anchor_point: String(attrs.anchor_point ?? 'START') as AnchorPoint,
        offset_ms: Number(attrs.offset_ms ?? 0),
        duration_ms: asNullableNumber(attrs.duration_ms),
      },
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

  private toSlotAttachmentRecordFromHydrated(row: HydratedRow): SlotAttachmentRecord {
    return this.toSlotAttachmentRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }

  private toSnapshotRecord(nodeDto: {
    id: string
    createdAt: Date | string
    updatedAt: Date | string
    attributes?: Record<string, unknown>
  }): AssemblySnapshotRecord {
    const attrs = nodeDto.attributes ?? {}
    const manifest = asRecord(attrs.resolved_manifest)
    const resolvedItems = Array.isArray(manifest.resolved_items)
      ? (manifest.resolved_items as ResolvedTimelineItem[])
      : []
    const boundaryEdges = Array.isArray(manifest.boundary_edges)
      ? (manifest.boundary_edges as BoundaryEdge[])
      : []

    return {
      nodeId: String(nodeDto.id),
      workspaceNodeId: String(attrs.workspace_node_id ?? ''),
      parentSnapshotNodeId: asNullableString(attrs.parent_snapshot_node_id),
      committedBy: String(attrs.committed_by ?? ''),
      contract: {
        snapshot_id: String(attrs.snapshot_id ?? ''),
        assembly_no: String(attrs.assembly_no ?? ''),
        workspace_id: String(attrs.workspace_id ?? ''),
        parent_snapshot_id: asNullableString(attrs.parent_snapshot_id),
        total_duration_ms: Number(attrs.total_duration_ms ?? 0),
        snapshot_sha256: String(attrs.snapshot_sha256 ?? ''),
        committed_at: String(attrs.committed_at ?? ''),
        resolved_items: resolvedItems,
        boundary_edges: boundaryEdges,
      },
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

  private toSnapshotRecordFromHydrated(row: HydratedRow): AssemblySnapshotRecord {
    return this.toSnapshotRecord({
      id: String(row.node.getId()),
      createdAt: row.node.getCreatedAt(),
      updatedAt: row.node.getUpdatedAt(),
      attributes: row.attributes,
    })
  }
}
