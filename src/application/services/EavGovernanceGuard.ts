import type { NodeId, TableId } from '@/core/types/CommonTypes.js'
import type { Attribute } from '@/domain/entities/Attribute.js'
import type { Node } from '@/domain/entities/Node.js'
import type { IAttributeRepository } from '@/domain/repositories/IAttributeRepository.js'
import type { INodeAttributeRepository } from '@/domain/repositories/INodeAttributeRepository.js'
import type { INodeRelationRepository } from '@/domain/repositories/INodeRelationRepository.js'
import type { INodeRepository } from '@/domain/repositories/INodeRepository.js'
import type { ITableRepository } from '@/domain/repositories/ITableRepository.js'
import {
  checkReferenceDirection,
  type WorkflowArchetype,
} from '@/domain/services/WorkflowArchetypeGrammar.js'
import { ValidationException } from '@/shared/exceptions/DomainException.js'

export const ARTIFACT_TYPE_DEFS_TABLE = 'artifact_type_defs'
export const ATOMIC_ARTIFACTS_TABLE = 'atomic_artifacts'
export const SEQUENCE_WORKSPACES_TABLE = 'sequence_workspaces'
export const PLACEMENT_SLOTS_TABLE = 'placement_slots'
export const SLOT_ATTACHMENTS_TABLE = 'slot_attachments'
export const ASSEMBLY_SNAPSHOTS_TABLE = 'assembly_snapshots'
export const WORKFLOW_ARCHETYPE_SPECS_TABLE = 'workflow_archetype_specs'
export const REFERENCE_MASTERS_TABLE = 'reference_masters'
export const UPSTREAM_PLANS_TABLE = 'upstream_plans'
export const UPSTREAM_PLAN_ITEMS_TABLE = 'upstream_plan_items'
export const KEY_RULES_TABLE = 'key_rules'
export const KEY_COUNTERS_TABLE = 'key_counters'
export const KEY_ISSUANCE_LEDGER_TABLE = 'key_issuance_ledger'

export const KEY_ISSUANCE_TABLES = {
  KEY_RULES: KEY_RULES_TABLE,
  KEY_COUNTERS: KEY_COUNTERS_TABLE,
  KEY_ISSUANCE_LEDGER: KEY_ISSUANCE_LEDGER_TABLE,
} as const

export const SEQUENCE_LEDGER_TABLES = {
  ARTIFACT_TYPE_DEFS: ARTIFACT_TYPE_DEFS_TABLE,
  ATOMIC_ARTIFACTS: ATOMIC_ARTIFACTS_TABLE,
  SEQUENCE_WORKSPACES: SEQUENCE_WORKSPACES_TABLE,
  PLACEMENT_SLOTS: PLACEMENT_SLOTS_TABLE,
  SLOT_ATTACHMENTS: SLOT_ATTACHMENTS_TABLE,
  ASSEMBLY_SNAPSHOTS: ASSEMBLY_SNAPSHOTS_TABLE,
} as const

export const WORKFLOW_FRAMEWORK_TABLES = {
  ...SEQUENCE_LEDGER_TABLES,
  WORKFLOW_ARCHETYPE_SPECS: WORKFLOW_ARCHETYPE_SPECS_TABLE,
  REFERENCE_MASTERS: REFERENCE_MASTERS_TABLE,
  UPSTREAM_PLANS: UPSTREAM_PLANS_TABLE,
  UPSTREAM_PLAN_ITEMS: UPSTREAM_PLAN_ITEMS_TABLE,
} as const

export interface EavGovernanceGuardDeps {
  tableRepository: ITableRepository
  attributeRepository: IAttributeRepository
  nodeRepository: INodeRepository
  nodeAttributeRepository: INodeAttributeRepository
  nodeRelationRepository?: INodeRelationRepository
}

const SEALED_IMMUTABLE_ATTRS = [
  'artifact_id',
  'type_code',
  'type_def_node_id',
  'lineage_id',
  'revision_no',
  'intrinsic_duration_ms',
  'content_sha256',
  'storage_uri',
  'payload',
] as const

const TYPE_DEF_BREAKING_ATTRS = [
  'type_code',
  'category',
  'is_temporal',
  'payload_schema',
] as const

const MASTER_IMMUTABLE_ATTRS = [
  'master_id',
  'master_code',
  'type_code',
  'type_def_node_id',
  'revision_no',
  'content_sha256',
  'payload',
] as const

function tableIdentifierToArchetype(
  tableIdentifier: string,
): WorkflowArchetype | null {
  switch (tableIdentifier) {
    case REFERENCE_MASTERS_TABLE:
      return 'REFERENCE_MASTER'
    case UPSTREAM_PLANS_TABLE:
    case UPSTREAM_PLAN_ITEMS_TABLE:
      return 'UPSTREAM_ARRANGEMENT'
    case ATOMIC_ARTIFACTS_TABLE:
      return 'ATOMIC'
    case SEQUENCE_WORKSPACES_TABLE:
    case PLACEMENT_SLOTS_TABLE:
    case SLOT_ATTACHMENTS_TABLE:
      return 'DOWNSTREAM_ARRANGEMENT'
    case ASSEMBLY_SNAPSHOTS_TABLE:
      return 'LEDGER'
    default:
      return null
  }
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item))
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) {
      sorted[key] = sortJsonValue(record[key])
    }
    return sorted
  }
  return value
}

function canonicalEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  return JSON.stringify(sortJsonValue(a)) === JSON.stringify(sortJsonValue(b))
}

/**
 * Enforces Tier 0 (constitutional type lock), Tier 1 (SEALED artifact immutability),
 * Tier 2/3 reference integrity, and Tier 3 (append-only snapshot ledger) across
 * both `SequenceLedgerService` and raw `UpdateNodeUseCase` / `deleteNode` calls.
 */
export class EavGovernanceGuard {
  constructor(private readonly deps: EavGovernanceGuardDeps) {}

  async assertNodeUpdateAllowed(
    tableIdentifier: string,
    node: Node,
    incomingFields: { content?: string; metadata?: unknown },
    incomingAttributes?: Record<string, unknown>,
  ): Promise<void> {
    if (tableIdentifier === ASSEMBLY_SNAPSHOTS_TABLE) {
      throw new ValidationException(
        'Committed assembly snapshots are append-only and cannot be mutated',
        { tableIdentifier, nodeId: String(node.getId()) },
      )
    }

    if (tableIdentifier === ATOMIC_ARTIFACTS_TABLE) {
      const existingAttrs = await this.loadNodeAttributesByIdentifier(
        String(node.getTableId()) as TableId,
        node.getId() as NodeId,
      )
      const currentStatus = existingAttrs.status
      if (currentStatus === 'SEALED') {
        const lineageId = String(existingAttrs.lineage_id ?? node.getContent())
        const revisionNo = Number(existingAttrs.revision_no ?? 1)

        if (
          incomingFields.content !== undefined &&
          incomingFields.content !== node.getContent()
        ) {
          throw new ValidationException(
            `Sealed atomic artifact (${lineageId} rev ${revisionNo}) cannot be mutated; insert revision ${revisionNo + 1} instead.`,
            { lineageId, revisionNo, field: 'content' },
          )
        }

        if (incomingAttributes) {
          const nextStatus = incomingAttributes.status
          if (
            nextStatus !== undefined &&
            nextStatus !== 'SEALED' &&
            nextStatus !== 'DEPRECATED'
          ) {
            throw new ValidationException(
              `Sealed atomic artifact (${lineageId} rev ${revisionNo}) cannot revert to '${String(nextStatus)}'; insert revision ${revisionNo + 1} instead.`,
              { lineageId, revisionNo, field: 'status' },
            )
          }

          for (const attr of SEALED_IMMUTABLE_ATTRS) {
            if (!Object.hasOwn(incomingAttributes, attr)) continue
            const nextVal = incomingAttributes[attr]
            if (nextVal === undefined) continue
            const prevVal = Object.hasOwn(existingAttrs, attr) ? existingAttrs[attr] : null
            if (!canonicalEquals(prevVal, nextVal)) {
              throw new ValidationException(
                `Sealed atomic artifact (${lineageId} rev ${revisionNo}) cannot be mutated; insert revision ${revisionNo + 1} instead.`,
                { lineageId, revisionNo, field: `attributes.${attr}` },
              )
            }
          }
        }
      }
      return
    }

    if (tableIdentifier === ARTIFACT_TYPE_DEFS_TABLE) {
      const existingAttrs = await this.loadNodeAttributesByIdentifier(
        String(node.getTableId()) as TableId,
        node.getId() as NodeId,
      )
      const typeCode = String(existingAttrs.type_code ?? node.getContent())
      const contentChanged =
        incomingFields.content !== undefined &&
        incomingFields.content !== node.getContent()
      let schemaBreakingChange = contentChanged

      if (!schemaBreakingChange && incomingAttributes) {
        for (const attr of TYPE_DEF_BREAKING_ATTRS) {
          if (!Object.hasOwn(incomingAttributes, attr)) continue
          const nextVal = incomingAttributes[attr]
          if (nextVal === undefined) continue
          if (!canonicalEquals(existingAttrs[attr], nextVal)) {
            schemaBreakingChange = true
            break
          }
        }
      }

      if (schemaBreakingChange) {
        const hasArtifacts = await this.hasMatchingTableRecord(
          ATOMIC_ARTIFACTS_TABLE,
          (attrs) =>
            attrs.type_code === typeCode ||
            attrs.type_def_node_id === String(node.getId()),
        )
        const hasMasters = await this.hasMatchingTableRecord(
          REFERENCE_MASTERS_TABLE,
          (attrs) =>
            attrs.type_code === typeCode ||
            attrs.type_def_node_id === String(node.getId()),
        )
        if (hasArtifacts || hasMasters) {
          throw new ValidationException(
            `Artifact type '${typeCode}' has existing instances; breaking schema mutation is blocked.`,
            { typeCode },
          )
        }
      }
      return
    }

    if (tableIdentifier === REFERENCE_MASTERS_TABLE) {
      const existingAttrs = await this.loadNodeAttributesByIdentifier(
        String(node.getTableId()) as TableId,
        node.getId() as NodeId,
      )
      if (existingAttrs.status === 'APPROVED') {
        const masterCode = String(existingAttrs.master_code ?? node.getContent())
        const revisionNo = Number(existingAttrs.revision_no ?? 1)

        if (
          incomingFields.content !== undefined &&
          incomingFields.content !== node.getContent()
        ) {
          throw new ValidationException(
            `Approved reference master (${masterCode} rev ${revisionNo}) cannot be mutated; insert revision ${revisionNo + 1} instead.`,
            { masterCode, revisionNo, field: 'content' },
          )
        }

        if (incomingAttributes) {
          const nextStatus = incomingAttributes.status
          if (
            nextStatus !== undefined &&
            nextStatus !== 'APPROVED' &&
            nextStatus !== 'DEPRECATED'
          ) {
            throw new ValidationException(
              `Approved reference master (${masterCode} rev ${revisionNo}) cannot revert to '${String(nextStatus)}'; insert revision ${revisionNo + 1} instead.`,
              { masterCode, revisionNo, field: 'status' },
            )
          }

          for (const attr of MASTER_IMMUTABLE_ATTRS) {
            if (!Object.hasOwn(incomingAttributes, attr)) continue
            const nextVal = incomingAttributes[attr]
            if (nextVal === undefined) continue
            const prevVal = Object.hasOwn(existingAttrs, attr) ? existingAttrs[attr] : null
            if (!canonicalEquals(prevVal, nextVal)) {
              throw new ValidationException(
                `Approved reference master (${masterCode} rev ${revisionNo}) cannot be mutated; insert revision ${revisionNo + 1} instead.`,
                { masterCode, revisionNo, field: `attributes.${attr}` },
              )
            }
          }
        }
      }
      return
    }

    if (tableIdentifier === KEY_ISSUANCE_LEDGER_TABLE) {
      const existingAttrs = await this.loadNodeAttributesByIdentifier(
        String(node.getTableId()) as TableId,
        node.getId() as NodeId,
      )
      const currentStatus = String(existingAttrs.status ?? 'RESERVED')
      const issuedKey = String(existingAttrs.issued_key ?? node.getContent())

      if (
        incomingFields.content !== undefined &&
        incomingFields.content !== node.getContent()
      ) {
        throw new ValidationException(
          `Key issuance ledger entry '${issuedKey}' cannot change content`,
          { tableIdentifier, issuedKey, field: 'content' },
        )
      }

      if (incomingAttributes) {
        for (const attr of [
          'issuance_id',
          'issued_key',
          'rule_code',
          'archetype',
          'scope_bucket',
          'sequence_no',
        ] as const) {
          if (!Object.hasOwn(incomingAttributes, attr)) continue
          const nextVal = incomingAttributes[attr]
          if (nextVal === undefined) continue
          const prevVal = Object.hasOwn(existingAttrs, attr) ? existingAttrs[attr] : null
          if (!canonicalEquals(prevVal, nextVal)) {
            throw new ValidationException(
              `Key issuance ledger entry '${issuedKey}' field '${attr}' is immutable`,
              { issuedKey, field: `attributes.${attr}` },
            )
          }
        }

        if (Object.hasOwn(incomingAttributes, 'status')) {
          const nextStatus = String(incomingAttributes.status ?? '')
          if (currentStatus === 'COMMITTED' || currentStatus === 'VOIDED') {
            if (nextStatus !== currentStatus) {
              throw new ValidationException(
                `Key issuance ledger entry '${issuedKey}' is ${currentStatus} and cannot transition to '${nextStatus}'`,
                { issuedKey, currentStatus, nextStatus },
              )
            }
          } else if (
            nextStatus !== 'RESERVED' &&
            nextStatus !== 'COMMITTED' &&
            nextStatus !== 'VOIDED'
          ) {
            throw new ValidationException(
              `Invalid key issuance status transition '${currentStatus}' -> '${nextStatus}'`,
              { issuedKey, currentStatus, nextStatus },
            )
          }
        }
      }
      return
    }

    if (tableIdentifier === KEY_COUNTERS_TABLE) {
      if (incomingAttributes && Object.hasOwn(incomingAttributes, 'next_value')) {
        const existingAttrs = await this.loadNodeAttributesByIdentifier(
          String(node.getTableId()) as TableId,
          node.getId() as NodeId,
        )
        const currentVal = Number(existingAttrs.next_value ?? 0)
        const nextVal = Number(incomingAttributes.next_value)
        if (!Number.isInteger(nextVal) || nextVal < currentVal) {
          throw new ValidationException(
            `Key counter '${String(existingAttrs.counter_key ?? node.getContent())}' must be monotonically non-decreasing (${currentVal} -> ${String(incomingAttributes.next_value)})`,
            {
              counterKey: existingAttrs.counter_key,
              currentVal,
              nextVal: incomingAttributes.next_value,
            },
          )
        }
      }
    }
  }

  async assertNodeDeleteAllowed(nodeId: NodeId): Promise<void> {
    const node = await this.deps.nodeRepository.findById(nodeId)
    if (!node) return
    const table = await this.deps.tableRepository.findById(
      String(node.getTableId()) as TableId,
    )
    if (!table) return

    const tableIdentifier = table.identifier
    const nodeIdStr = String(node.getId())

    if (tableIdentifier === ASSEMBLY_SNAPSHOTS_TABLE) {
      throw new ValidationException(
        'Committed assembly snapshots are append-only and cannot be deleted',
        { tableIdentifier, nodeId: nodeIdStr },
      )
    }

    if (tableIdentifier === ATOMIC_ARTIFACTS_TABLE) {
      const attrs = await this.loadNodeAttributesByIdentifier(
        String(table.id) as TableId,
        nodeId,
      )
      const artifactId = String(attrs.artifact_id ?? '')
      if (attrs.status === 'SEALED') {
        throw new ValidationException(
          `Sealed atomic artifact '${String(attrs.lineage_id ?? node.getContent())}' rev ${String(attrs.revision_no ?? '')} cannot be deleted`,
          { nodeId: nodeIdStr, artifactId },
        )
      }
      const usedInSlots = await this.hasMatchingTableRecord(
        PLACEMENT_SLOTS_TABLE,
        (slotAttrs) =>
          (artifactId.length > 0 && slotAttrs.pinned_artifact_id === artifactId) ||
          slotAttrs.pinned_artifact_node_id === nodeIdStr,
      )
      if (usedInSlots) {
        throw new ValidationException(
          `Atomic artifact '${artifactId || nodeIdStr}' is referenced by placement_slots and cannot be deleted`,
          { nodeId: nodeIdStr, artifactId },
        )
      }
      const usedInAttachments = await this.hasMatchingTableRecord(
        SLOT_ATTACHMENTS_TABLE,
        (attAttrs) =>
          (artifactId.length > 0 && attAttrs.artifact_id === artifactId) ||
          attAttrs.artifact_node_id === nodeIdStr,
      )
      if (usedInAttachments) {
        throw new ValidationException(
          `Atomic artifact '${artifactId || nodeIdStr}' is referenced by slot_attachments and cannot be deleted`,
          { nodeId: nodeIdStr, artifactId },
        )
      }
      return
    }

    if (tableIdentifier === ARTIFACT_TYPE_DEFS_TABLE) {
      const attrs = await this.loadNodeAttributesByIdentifier(
        String(table.id) as TableId,
        nodeId,
      )
      const typeCode = String(attrs.type_code ?? node.getContent())
      const hasArtifacts = await this.hasMatchingTableRecord(
        ATOMIC_ARTIFACTS_TABLE,
        (artAttrs) =>
          artAttrs.type_code === typeCode ||
          artAttrs.type_def_node_id === nodeIdStr,
      )
      const hasMasters = await this.hasMatchingTableRecord(
        REFERENCE_MASTERS_TABLE,
        (masterAttrs) =>
          masterAttrs.type_code === typeCode ||
          masterAttrs.type_def_node_id === nodeIdStr,
      )
      if (hasArtifacts || hasMasters) {
        throw new ValidationException(
          `Artifact type '${typeCode}' has existing instances and cannot be deleted`,
          { typeCode, nodeId: nodeIdStr },
        )
      }
      return
    }

    if (tableIdentifier === REFERENCE_MASTERS_TABLE) {
      const attrs = await this.loadNodeAttributesByIdentifier(
        String(table.id) as TableId,
        nodeId,
      )
      const masterId = String(attrs.master_id ?? '')
      const masterCode = String(attrs.master_code ?? node.getContent())
      if (attrs.status === 'APPROVED') {
        throw new ValidationException(
          `Approved reference master '${masterCode}' cannot be deleted`,
          { masterId, masterCode, nodeId: nodeIdStr },
        )
      }

      const usedInPlans = await this.hasMatchingTableRecord(
        UPSTREAM_PLANS_TABLE,
        (planAttrs) =>
          Array.isArray(planAttrs.bound_master_ids) &&
          masterId.length > 0 &&
          planAttrs.bound_master_ids.includes(masterId),
      )
      if (usedInPlans) {
        throw new ValidationException(
          `Reference master '${masterCode}' is referenced by upstream_plans and cannot be deleted`,
          { masterId, masterCode, nodeId: nodeIdStr },
        )
      }

      const usedInPlanItems = await this.hasMatchingTableRecord(
        UPSTREAM_PLAN_ITEMS_TABLE,
        (itemAttrs) =>
          Array.isArray(itemAttrs.bound_master_ids) &&
          masterId.length > 0 &&
          itemAttrs.bound_master_ids.includes(masterId),
      )
      if (usedInPlanItems) {
        throw new ValidationException(
          `Reference master '${masterCode}' is referenced by upstream_plan_items and cannot be deleted`,
          { masterId, masterCode, nodeId: nodeIdStr },
        )
      }

      if (this.deps.nodeRelationRepository) {
        const incoming = await this.deps.nodeRelationRepository.findByTargetNodeId(nodeId)
        if (incoming.length > 0) {
          throw new ValidationException(
            `Reference master '${masterCode}' has incoming graph bindings and cannot be deleted`,
            { masterId, masterCode, nodeId: nodeIdStr },
          )
        }
      }
      return
    }

    if (tableIdentifier === SEQUENCE_WORKSPACES_TABLE) {
      const attrs = await this.loadNodeAttributesByIdentifier(
        String(table.id) as TableId,
        nodeId,
      )
      const workspaceId = String(attrs.workspace_id ?? '')
      const hasSnapshots = await this.hasMatchingTableRecord(
        ASSEMBLY_SNAPSHOTS_TABLE,
        (snapAttrs) =>
          (workspaceId.length > 0 && snapAttrs.workspace_id === workspaceId) ||
          snapAttrs.workspace_node_id === nodeIdStr,
      )
      if (hasSnapshots) {
        throw new ValidationException(
          'Workspace referenced by committed assembly_snapshots cannot be deleted',
          { workspaceId, nodeId: nodeIdStr },
        )
      }
      return
    }

    if (tableIdentifier === KEY_ISSUANCE_LEDGER_TABLE) {
      throw new ValidationException(
        'Key issuance ledger is append-only and entries cannot be deleted (numbers must never be reused)',
        { tableIdentifier, nodeId: nodeIdStr },
      )
    }

    if (tableIdentifier === KEY_COUNTERS_TABLE) {
      const attrs = await this.loadNodeAttributesByIdentifier(
        String(table.id) as TableId,
        nodeId,
      )
      const nextVal = Number(attrs.next_value ?? 0)
      if (nextVal > 0) {
        throw new ValidationException(
          `Key counter '${String(attrs.counter_key ?? node.getContent())}' has allocated sequence (${nextVal}) and cannot be deleted`,
          { tableIdentifier, counterKey: attrs.counter_key, nextVal, nodeId: nodeIdStr },
        )
      }
    }
  }

  /**
   * Stage 3: Blocks the 3 forbidden reverse references (`ATOMIC -> DOWNSTREAM_ARRANGEMENT`,
   * `REFERENCE_MASTER -> UPSTREAM_ARRANGEMENT | DOWNSTREAM_ARRANGEMENT | LEDGER`,
   * and `LEDGER -> mutable/unsealed targets`) on graph relations.
   */
  async assertRelationAllowed(
    sourceNodeId: NodeId | null,
    targetNodeId: NodeId | null,
    relationTypeIdentifier: string,
  ): Promise<void> {
    if (!sourceNodeId || !targetNodeId) return

    const [sourceNode, targetNode] = await Promise.all([
      this.deps.nodeRepository.findById(sourceNodeId),
      this.deps.nodeRepository.findById(targetNodeId),
    ])
    if (!sourceNode || !targetNode) return

    const [sourceTable, targetTable] = await Promise.all([
      this.deps.tableRepository.findById(String(sourceNode.getTableId()) as TableId),
      this.deps.tableRepository.findById(String(targetNode.getTableId()) as TableId),
    ])
    if (!sourceTable || !targetTable) return

    const fromArchetype = tableIdentifierToArchetype(sourceTable.identifier)
    const toArchetype = tableIdentifierToArchetype(targetTable.identifier)
    if (!fromArchetype || !toArchetype) return

    let targetIsMutableOrUnsealed = false
    if (fromArchetype === 'LEDGER') {
      if (targetTable.identifier === ATOMIC_ARTIFACTS_TABLE) {
        const targetAttrs = await this.loadNodeAttributesByIdentifier(
          String(targetTable.id) as TableId,
          targetNodeId,
        )
        if (targetAttrs.status !== 'SEALED') {
          targetIsMutableOrUnsealed = true
        }
      } else if (targetTable.identifier === REFERENCE_MASTERS_TABLE) {
        const targetAttrs = await this.loadNodeAttributesByIdentifier(
          String(targetTable.id) as TableId,
          targetNodeId,
        )
        if (targetAttrs.status !== 'APPROVED') {
          targetIsMutableOrUnsealed = true
        }
      } else if (
        targetTable.identifier === PLACEMENT_SLOTS_TABLE ||
        targetTable.identifier === SLOT_ATTACHMENTS_TABLE
      ) {
        targetIsMutableOrUnsealed = true
      }
    }

    const direction = checkReferenceDirection(fromArchetype, toArchetype, {
      targetIsMutableOrUnsealed,
      relationType: relationTypeIdentifier,
    })

    if (!direction.allowed) {
      throw new ValidationException(direction.reason, {
        code: direction.violationCode ?? 'FORBIDDEN_DERIVATION',
        fromArchetype,
        toArchetype,
        relationType: relationTypeIdentifier,
        sourceTable: sourceTable.identifier,
        targetTable: targetTable.identifier,
      })
    }
  }

  private async hasMatchingTableRecord(
    tableIdentifier: string,
    predicate: (attributes: Record<string, unknown>, node: Node) => boolean,
  ): Promise<boolean> {
    const table = await this.deps.tableRepository.findByIdentifier(tableIdentifier)
    if (!table) return false

    const tableId = String(table.id) as TableId
    const attrs = await this.loadAllTableAttributes(tableId)
    const identifierByAttrId = new Map<string, string>()
    for (const attr of attrs) {
      if (attr.getId()) {
        identifierByAttrId.set(String(attr.getId()), attr.getIdentifier())
      }
    }

    const nodes = await this.loadAllTableNodes(tableId)
    if (nodes.length === 0) return false

    const chunkSize = 500
    for (let i = 0; i < nodes.length; i += chunkSize) {
      const batch = nodes.slice(i, i + chunkSize)
      const batchIds = batch
        .map((n) => n.getId())
        .filter((id): id is NodeId => Boolean(id))
      const rows =
        batchIds.length > 0
          ? await this.deps.nodeAttributeRepository.findByNodeIds(batchIds)
          : []
      const attrsByNodeId = new Map<string, Record<string, unknown>>()
      for (const row of rows) {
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
      for (const node of batch) {
        const record = attrsByNodeId.get(String(node.getId())) ?? {}
        if (predicate(record, node)) {
          return true
        }
      }
    }

    return false
  }

  private async loadNodeAttributesByIdentifier(
    tableId: TableId,
    nodeId: NodeId,
  ): Promise<Record<string, unknown>> {
    const [attrs, nodeAttrs] = await Promise.all([
      this.loadAllTableAttributes(tableId),
      this.deps.nodeAttributeRepository.findByNodeId(nodeId),
    ])
    const identifierByAttrId = new Map<string, string>()
    for (const attr of attrs) {
      if (attr.getId()) {
        identifierByAttrId.set(String(attr.getId()), attr.getIdentifier())
      }
    }
    const result: Record<string, unknown> = {}
    for (const row of nodeAttrs) {
      const ident = identifierByAttrId.get(String(row.getAttributeId()))
      if (ident) {
        result[ident] = row.getParsedValue()
      }
    }
    return result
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
}
