import { describe, expect, test } from 'vitest'
import {
  checkReferenceDirection,
  createHeadlessGraphDb,
  triageDeliverable,
  validateWorkflowWorksheet,
  WORKFLOW_FRAMEWORK_TABLES,
} from '@/core-sdk.js'
import { createPortableGraphNode } from '@/infrastructure/container/PortableBootstrap.js'
import { Database as SqliteDatabase } from '@/infrastructure/database/sqlite/SqliteAdapter.js'
import { MODERN_MCP_PROTOCOL_VERSION } from '@/mcp/http-server/modern-protocol.js'

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
}

describe('4-Stage Workflow Architecture Framework on bun-graph-db EAV', () => {
  test('Stage 1: 3-question triage classifies all 5 archetypes and detects composite legacy documents', () => {
    const master = triageDeliverable({
      name: '캐릭터 설정 시트',
      q1ReferencedOutsideWorkflows: true,
      q2ImmutableHistoricalRecord: false,
      q3HoldsSubstantiveContent: true,
    })
    expect(master.primaryArchetype).toBe('REFERENCE_MASTER')
    expect(master.isComposite).toBe(true)
    expect(master.detectedRoles).toEqual(['REFERENCE_MASTER', 'ATOMIC'])

    const pureMaster = triageDeliverable({
      name: '품목 마스터',
      q1ReferencedOutsideWorkflows: true,
      q2ImmutableHistoricalRecord: false,
      q3HoldsSubstantiveContent: false,
      containsSequenceOrdering: false,
    })
    expect(pureMaster.primaryArchetype).toBe('REFERENCE_MASTER')
    expect(pureMaster.isComposite).toBe(false)

    const ledger = triageDeliverable({
      name: '확정 발주서',
      q1ReferencedOutsideWorkflows: false,
      q2ImmutableHistoricalRecord: true,
      q3HoldsSubstantiveContent: false,
    })
    expect(ledger.primaryArchetype).toBe('LEDGER')

    const atomic = triageDeliverable({
      name: '단위 컷 명세',
      q1ReferencedOutsideWorkflows: false,
      q2ImmutableHistoricalRecord: false,
      q3HoldsSubstantiveContent: true,
    })
    expect(atomic.primaryArchetype).toBe('ATOMIC')
    expect(atomic.isComposite).toBe(false)

    const upstream = triageDeliverable({
      name: '회차 줄거리 구성안',
      q1ReferencedOutsideWorkflows: false,
      q2ImmutableHistoricalRecord: false,
      q3HoldsSubstantiveContent: false,
      arrangementPhase: 'pre-materialization',
    })
    expect(upstream.primaryArchetype).toBe('UPSTREAM_ARRANGEMENT')

    const downstream = triageDeliverable({
      name: '프리비즈 타임라인',
      q1ReferencedOutsideWorkflows: false,
      q2ImmutableHistoricalRecord: false,
      q3HoldsSubstantiveContent: false,
      arrangementPhase: 'post-materialization',
    })
    expect(downstream.primaryArchetype).toBe('DOWNSTREAM_ARRANGEMENT')

    // Composite document mixing substantive content + sequence ordering
    const compositeDoc = triageDeliverable({
      name: '레거시 1화 통합 시나리오 엑셀',
      q1ReferencedOutsideWorkflows: false,
      q2ImmutableHistoricalRecord: false,
      q3HoldsSubstantiveContent: true,
      arrangementPhase: 'post-materialization',
      containsSequenceOrdering: true,
    })
    expect(compositeDoc.isComposite).toBe(true)
    expect(compositeDoc.detectedRoles).toEqual(['ATOMIC', 'DOWNSTREAM_ARRANGEMENT'])
    expect(compositeDoc.recommendedSplits).toHaveLength(2)
  })

  test('Stage 2 & 4: Domain templates validate cleanly while broken worksheets and positional atomic schemas fail', async () => {
    const db = await createHeadlessGraphDb({
      database: new SqliteDatabase(':memory:'),
      logger: silentLogger,
    })

    try {
      const videoRes = await db.workflowFramework.applyDomainTemplate('video-production')
      expect(videoRes.registeredSpecs).toHaveLength(5)
      const videoAudit = await db.workflowFramework.validateWorkflowDesign('video-production')
      expect(videoAudit.valid).toBe(true)
      expect(videoAudit.coreVerificationPassed).toBe(true)
      expect(videoAudit.issues).toHaveLength(0)

      const erpRes = await db.workflowFramework.applyDomainTemplate('erp-procurement')
      expect(erpRes.registeredSpecs).toHaveLength(5)
      const erpAudit = await db.workflowFramework.validateWorkflowDesign('erp-procurement')
      expect(erpAudit.valid).toBe(true)
      expect(erpAudit.coreVerificationPassed).toBe(true)

      // Invalid worksheet checks
      const invalidReport = validateWorkflowWorksheet([
        {
          specCode: 'BAD_ATOMIC',
          domainProfile: 'bad',
          artifactTypeName: 'Bad Atomic',
          archetype: 'ATOMIC',
          numberingBoundary: 'create',
          idPattern: '^BAD-[0-9]+$',
          upstreamRefSpecs: ['BAD_DOWNSTREAM', 'MISSING_SPEC'],
          isolationPolicy: 'none',
          payloadSchema: {
            type: 'object',
            properties: {
              order_index: { type: 'integer' },
              prompt: { type: 'string' },
            },
          },
        },
        {
          specCode: 'BAD_DOWNSTREAM',
          domainProfile: 'bad',
          artifactTypeName: 'Bad Downstream',
          archetype: 'DOWNSTREAM_ARRANGEMENT',
          numberingBoundary: 'create',
          idPattern: '^WS-[0-9]+$',
          upstreamRefSpecs: ['BAD_ATOMIC'],
          isolationPolicy: 'none',
        },
      ])
      expect(invalidReport.valid).toBe(false)
      expect(invalidReport.coreVerificationPassed).toBe(false)
      const codes = invalidReport.issues.map((i) => i.code)
      expect(codes).toContain('ATOMIC_POSITION_POLLUTION')
      expect(codes).toContain('FORBIDDEN_ATOMIC_TO_DOWNSTREAM')
      expect(codes).toContain('MISSING_UPSTREAM_SPEC')

      expect(checkReferenceDirection('REFERENCE_MASTER', 'LEDGER').violationCode).toBe(
        'FORBIDDEN_MASTER_TO_EVENT',
      )
      expect(
        checkReferenceDirection('LEDGER', 'ATOMIC', { targetIsMutableOrUnsealed: true })
          .violationCode,
      ).toBe('FORBIDDEN_LEDGER_TO_MUTABLE')
    } finally {
      await db.dispose()
    }
  })

  test('Stage 3 End-to-End: 5 Forward Derivations from Reference Master -> Upstream Plan -> Materialized Atomic -> Multi-Alt Cuts -> Ledger -> Delta Feedback', async () => {
    const db = await createHeadlessGraphDb({
      database: new SqliteDatabase(':memory:'),
      logger: silentLogger,
    })

    try {
      await db.workflowFramework.applyDomainTemplate('video-production')

      // 1. Reference Master (기준 원형) + approval
      const charDraft = await db.workflowFramework.createReferenceMaster({
        masterCode: 'CHAR-0001',
        typeCode: 'CHAR_MASTER',
        payload: { character_name: 'Aria', style_bible: 'Cel-shaded neo-noir' },
      })
      const charMaster = await db.workflowFramework.approveReferenceMaster(charDraft.masterId)
      expect(charMaster.status).toBe('APPROVED')

      // 2. Derivation #1: Upstream Arrangement Plan bound to approved master
      const plan = await db.workflowFramework.createUpstreamPlan({
        planCode: 'PLAN-EP01',
        title: 'Episode 1 Story Outline',
        totalBudgetMs: 10000,
        boundMasterIds: [charMaster.masterId],
      })

      const beat1 = await db.workflowFramework.addPlanItem({
        planIdOrCode: 'PLAN-EP01',
        title: 'Opening Alley',
        budgetMs: 4000,
        targetTypeCode: 'SHOT_CUT',
        draftSpec: { prompt: 'Wide alley rain', camera_rig: '24mm' },
      })
      const beat2 = await db.workflowFramework.addPlanItem({
        planIdOrCode: 'PLAN-EP01',
        title: 'Aria Close-up',
        budgetMs: 3500,
        targetTypeCode: 'SHOT_CUT',
        draftSpec: { prompt: 'Aria turns under neon', dialogue: 'Ready.' },
      })

      // Reorder upstream beats freely before materialization
      await db.workflowFramework.reorderPlanItem({
        itemId: beat2.itemId,
        beforeItemId: beat1.itemId,
      })
      const summary = await db.workflowFramework.getPlanBudgetSummary(plan.planId)
      expect(summary.items.map((i) => i.itemId)).toEqual([beat2.itemId, beat1.itemId])
      expect(summary.allocatedBudgetMs).toBe(7500)
      expect(summary.remainingBudgetMs).toBe(2500)
      expect(summary.overBudget).toBe(false)

      // 3. Derivation #2: Materialize beats into independent Atomic Artifacts
      const mat1 = await db.workflowFramework.materializePlanItem({
        itemId: beat1.itemId,
        lineageId: 'SHOT-0001',
        sealImmediately: true,
      })
      const mat2 = await db.workflowFramework.materializePlanItem({
        itemId: beat2.itemId,
        lineageId: 'SHOT-0002',
        sealImmediately: true,
      })
      expect(mat1.planItem.status).toBe('MATERIALIZED')
      expect(mat1.inheritedMasterIds).toEqual([charMaster.masterId])

      // Double materialization is blocked
      await expect(
        db.workflowFramework.materializePlanItem({
          itemId: beat1.itemId,
          lineageId: 'SHOT-0099',
        }),
      ).rejects.toThrow(/already materialized/i)

      // 4. Derivation #3: Reuse exact same ATOMIC SHOT-0001 across two alternative downstream sequences
      await db.workflowFramework.ledger.createWorkspace({
        workspaceCode: 'WS-CUT-A',
        title: 'Director Cut A',
      })
      await db.workflowFramework.ledger.createWorkspace({
        workspaceCode: 'WS-CUT-B',
        title: 'Alternate Cut B',
      })

      const portA = await db.workflowFramework.verifyAtomicPortability(
        mat1.artifact.contract.artifact_id,
        'WS-CUT-A',
        { effectiveDurationMs: 4000 },
      )
      const portB = await db.workflowFramework.verifyAtomicPortability(
        mat1.artifact.contract.artifact_id,
        'WS-CUT-B',
        { effectiveDurationMs: 3200, preGapMs: 250 },
      )
      expect(portA.portable).toBe(true)
      expect(portB.portable).toBe(true)
      expect(portA.artifactAfter.contract.content_sha256).toBe(
        portB.artifactAfter.contract.content_sha256,
      )

      // Add SHOT-0002 to WS-CUT-A and commit Derivation #4 (Ledger)
      await db.workflowFramework.ledger.insertSlot({
        workspaceIdOrCode: 'WS-CUT-A',
        lineageId: 'SHOT-0002',
        pinnedArtifactId: mat2.artifact.contract.artifact_id,
        pinPolicy: 'TRACK_LATEST',
        effectiveDurationMs: 3500,
      })
      const snap1 = await db.workflowFramework.ledger.commitSnapshot({
        workspaceIdOrCode: 'WS-CUT-A',
        committedBy: 'director-1',
      })
      expect(snap1.contract.total_duration_ms).toBe(7500)

      // 5. Derivation #5: Delta feedback -> revise SHOT-0002 + branch new workspace from snap1 -> snap2
      await db.workflowFramework.ledger.createArtifactRevision('SHOT-0002', {
        payload: { prompt: 'Aria turns under brighter neon', dialogue: 'Let us go.' },
      })
      const restored = await db.workflowFramework.ledger.restoreSnapshotToWorkspace({
        snapshotIdOrNo: snap1.contract.assembly_no,
        workspaceCode: 'WS-CUT-A-V2',
        title: 'Cut A Revision 2',
      })
      // Switch second slot to TRACK_LATEST or pin rev 2 to observe delta
      const v2Timeline = await db.workflowFramework.ledger.resolveTimeline(
        restored.workspace.workspaceId,
      )
      const secondSlotId = v2Timeline.items[1]?.slot_id as string
      await db.workflowFramework.ledger.updateSlot(secondSlotId, {
        pinPolicy: 'TRACK_LATEST',
      })
      const snap2 = await db.workflowFramework.ledger.commitSnapshot({
        workspaceIdOrCode: restored.workspace.workspaceId,
        committedBy: 'director-1',
      })
      const diff = await db.workflowFramework.ledger.diffSnapshotBoundaries(
        snap1.contract.assembly_no,
        snap2.contract.assembly_no,
      )
      expect(diff.addedOrChangedEdges).toHaveLength(1)

      const auditAfter = await db.workflowFramework.validateWorkflowDesign('video-production')
      expect(auditAfter.valid).toBe(true)
      expect(auditAfter.coreVerificationPassed).toBe(true)
    } finally {
      await db.dispose()
    }
  })

  test('Stage 3: Blocks all 3 forbidden reverse references and master immutability violations at EAV layer', async () => {
    const db = await createHeadlessGraphDb({
      database: new SqliteDatabase(':memory:'),
      logger: silentLogger,
    })

    try {
      await db.workflowFramework.applyDomainTemplate('video-production')

      const charDraft = await db.workflowFramework.createReferenceMaster({
        masterCode: 'CHAR-0002',
        typeCode: 'CHAR_MASTER',
        payload: { character_name: 'Kael', style_bible: 'Ink wash' },
      })
      const charMaster = await db.workflowFramework.approveReferenceMaster(charDraft.masterId)

      // Approved Reference Master cannot be mutated or deleted directly
      await expect(
        db.updateNode(charMaster.nodeId, { attributes: { status: 'DRAFT' } }),
      ).rejects.toThrow(/cannot revert to 'DRAFT'/i)
      await expect(db.deleteNode(charMaster.nodeId)).rejects.toThrow(/cannot be deleted/i)

      const plan = await db.workflowFramework.createUpstreamPlan({
        planCode: 'PLAN-FORBIDDEN',
        title: 'Forbidden Checks',
        totalBudgetMs: 5000,
        boundMasterIds: [charMaster.masterId],
      })
      const badBeat = await db.workflowFramework.addPlanItem({
        planIdOrCode: 'PLAN-FORBIDDEN',
        title: 'Polluted Beat',
        budgetMs: 2000,
        targetTypeCode: 'SHOT_CUT',
        draftSpec: { prompt: 'Beat', order_index: 1 },
      })
      await expect(
        db.workflowFramework.materializePlanItem({
          itemId: badBeat.itemId,
          lineageId: 'SHOT-0090',
        }),
      ).rejects.toThrow(/positional\/timeline fields/i)

      const draftShot = await db.workflowFramework.ledger.createArtifact({
        typeCode: 'SHOT_CUT',
        lineageId: 'SHOT-0010',
        status: 'DRAFT',
        payload: { prompt: 'Unsealed draft' },
      })
      const sealedShot = await db.workflowFramework.ledger.createArtifact({
        typeCode: 'SHOT_CUT',
        lineageId: 'SHOT-0011',
        status: 'SEALED',
        payload: { prompt: 'Sealed shot' },
      })
      const ws = await db.workflowFramework.ledger.createWorkspace({
        workspaceCode: 'WS-GUARD',
        title: 'Guard WS',
      })
      const slot = await db.workflowFramework.ledger.insertSlot({
        workspaceIdOrCode: ws.workspaceId,
        lineageId: 'SHOT-0011',
        pinnedArtifactId: sealedShot.contract.artifact_id,
        effectiveDurationMs: 2000,
      })
      const snap = await db.workflowFramework.ledger.commitSnapshot({
        workspaceIdOrCode: ws.workspaceId,
        committedBy: 'auditor',
      })

      const linkedRelType = await db.repositories.relationTypes.findByIdentifier('linkedTo')
      const relTypeId = linkedRelType?.getId() as string
      const artifactsTable = await db.getTable(WORKFLOW_FRAMEWORK_TABLES.ATOMIC_ARTIFACTS)
      const mastersTable = await db.getTable(WORKFLOW_FRAMEWORK_TABLES.REFERENCE_MASTERS)
      const snapshotsTable = await db.getTable(WORKFLOW_FRAMEWORK_TABLES.ASSEMBLY_SNAPSHOTS)

      // Forbidden #1: ATOMIC -> DOWNSTREAM_ARRANGEMENT
      await expect(
        db.createRelation({
          tableId: artifactsTable?.id as string,
          sourceNodeId: sealedShot.nodeId,
          targetNodeId: slot.nodeId,
          relationTypeId: relTypeId,
        }),
      ).rejects.toThrow(/downstream placement slots\/workspaces/i)

      // Forbidden #2: REFERENCE_MASTER -> UPSTREAM_ARRANGEMENT / LEDGER
      await expect(
        db.createRelation({
          tableId: mastersTable?.id as string,
          sourceNodeId: charMaster.nodeId,
          targetNodeId: plan.nodeId,
          relationTypeId: relTypeId,
        }),
      ).rejects.toThrow(/independent of individual episodes, orders, or ledger events/i)

      await expect(
        db.createRelation({
          tableId: mastersTable?.id as string,
          sourceNodeId: charMaster.nodeId,
          targetNodeId: snap.nodeId,
          relationTypeId: relTypeId,
        }),
      ).rejects.toThrow(/independent of individual episodes, orders, or ledger events/i)

      // Forbidden #3: LEDGER -> mutable/unsealed targets
      await expect(
        db.createRelation({
          tableId: snapshotsTable?.id as string,
          sourceNodeId: snap.nodeId,
          targetNodeId: draftShot.nodeId,
          relationTypeId: relTypeId,
        }),
      ).rejects.toThrow(/sealed atomic artifacts or approved reference masters/i)

      await expect(
        db.createRelation({
          tableId: snapshotsTable?.id as string,
          sourceNodeId: snap.nodeId,
          targetNodeId: plan.nodeId,
          relationTypeId: relTypeId,
        }),
      ).rejects.toThrow(/mutable upstream arrangement/i)

      await expect(
        db.createRelation({
          tableId: snapshotsTable?.id as string,
          sourceNodeId: snap.nodeId,
          targetNodeId: slot.nodeId,
          relationTypeId: relTypeId,
        }),
      ).rejects.toThrow(/committedFromWorkspace/i)
    } finally {
      await db.dispose()
    }
  })

  test('Exposes workflow-* MCP tools over PortableGraphNode and exports 10-table ERD via Graphology', async () => {
    const node = await createPortableGraphNode(new SqliteDatabase(':memory:'), {
      logger: silentLogger,
    })

    const mcpPost = async (name: string, args: Record<string, unknown>, id: string) => {
      const res = await node.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: {
              name,
              arguments: args,
              _meta: {
                protocolVersion: MODERN_MCP_PROTOCOL_VERSION,
                clientCapabilities: {},
              },
            },
          }),
        }),
      )
      expect(res.status).toBe(200)
      const body = (await res.json()) as {
        result?: { content?: Array<{ text: string }>; isError?: boolean }
        error?: { message: string }
      }
      expect(body.error).toBeUndefined()
      expect(body.result?.isError).not.toBe(true)
      return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
    }

    try {
      const triage = await mcpPost(
        'workflow-triage-deliverable',
        {
          name: '표준 단가표',
          q1ReferencedOutsideWorkflows: true,
          q2ImmutableHistoricalRecord: false,
          q3HoldsSubstantiveContent: false,
        },
        '1',
      )
      expect(triage.primaryArchetype).toBe('REFERENCE_MASTER')

      await mcpPost('workflow-apply-template', { profile: 'erp-procurement' }, '2')

      const master = await mcpPost(
        'workflow-create-master',
        {
          masterCode: 'ITEM-0100',
          typeCode: 'ITEM_MASTER',
          payload: { sku_name: 'Titanium Bolt M6', unit_price: 12.5 },
        },
        '3',
      )
      await mcpPost(
        'workflow-approve-master',
        { masterIdOrCode: String(master.masterId) },
        '4',
      )

      await mcpPost(
        'workflow-create-plan',
        {
          planCode: 'PLAN-Q1',
          title: 'Q1 Hardware Procurement',
          totalBudgetMs: 50000,
          boundMasterIds: ['ITEM-0100'],
        },
        '5',
      )
      const item = await mcpPost(
        'workflow-add-plan-item',
        {
          planIdOrCode: 'PLAN-Q1',
          title: 'Bolt Batch #1',
          budgetMs: 10000,
          targetTypeCode: 'PURCHASE_SPEC',
          draftSpec: { item_description: 'M6 Bolts 1000ea', quantity: 1000, unit_price: 12.5 },
        },
        '6',
      )
      const materialized = await mcpPost(
        'workflow-materialize-item',
        {
          itemId: String(item.itemId),
          lineageId: 'POITEM-0001',
          sealImmediately: true,
        },
        '7',
      )
      expect(
        (materialized.artifact as { contract: { lineage_id: string } }).contract.lineage_id,
      ).toBe('POITEM-0001')

      const audit = await mcpPost(
        'workflow-validate-design',
        { domainProfile: 'erp-procurement' },
        '8',
      )
      expect(audit.valid).toBe(true)
      expect(audit.coreVerificationPassed).toBe(true)

      const erd = await node.ia.exportGraphology({ mode: 'schema' })
      const tableKeys = erd.nodes.map((n) => n.key)
      for (const expectedTable of Object.values(WORKFLOW_FRAMEWORK_TABLES)) {
        expect(tableKeys).toContain(expectedTable)
      }
    } finally {
      await node.dispose()
    }
  })
})
