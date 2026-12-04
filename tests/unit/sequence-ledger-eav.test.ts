import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  compareRankKeys,
  createHeadlessGraphDb,
  generateBalancedRanks,
  generateRankBetween,
  isValidRankKey,
  SEQUENCE_LEDGER_TABLES,
  sha256Hex,
} from '@/core-sdk.js'
import {
  coerceValueForProjectedSchema,
  validateValueAgainstJsonSchema,
} from '@/core/schema/TableSchemaProjection.js'
import { JsonlBackupService } from '@/domain/services/JsonlBackupService.js'
import { createPortableGraphNode } from '@/infrastructure/container/PortableBootstrap.js'
import { RepositoryTokens } from '@/infrastructure/container/tokens/index.js'
import { Database as SqliteDatabase } from '@/infrastructure/database/sqlite/SqliteAdapter.js'
import { MODERN_MCP_PROTOCOL_VERSION } from '@/mcp/http-server/modern-protocol.js'

const tempDirs: string[] = []
const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('Sequence Ledger on bun-graph-db EAV', () => {
  test('TableSchemaProjection supports nullable union types, exclusiveMinimum, uri format, and null coercion', () => {
    const nullableIntSchema = { type: ['integer', 'null'], minimum: 0 }
    expect(validateValueAgainstJsonSchema(null, nullableIntSchema).valid).toBe(true)
    expect(validateValueAgainstJsonSchema(1200, nullableIntSchema).valid).toBe(true)
    expect(validateValueAgainstJsonSchema(-1, nullableIntSchema).valid).toBe(false)
    expect(coerceValueForProjectedSchema('null', nullableIntSchema)).toBeNull()

    const nullableUriSchema = { type: ['string', 'null'], format: 'uri' }
    expect(validateValueAgainstJsonSchema(null, nullableUriSchema).valid).toBe(true)
    expect(validateValueAgainstJsonSchema('r2://bucket/shot.mp4', nullableUriSchema).valid).toBe(true)
    expect(validateValueAgainstJsonSchema('not a uri', nullableUriSchema).valid).toBe(false)
    expect(coerceValueForProjectedSchema('null', nullableUriSchema)).toBeNull()

    const positiveIntSchema = { type: 'integer', exclusiveMinimum: 0 }
    expect(validateValueAgainstJsonSchema(0, positiveIntSchema).valid).toBe(false)
    expect(validateValueAgainstJsonSchema(1, positiveIntSchema).valid).toBe(true)
  })

  test('LexoRank preserves ASCII byte ordering and avoids trailing-0 boundary traps', () => {
    expect(compareRankKeys('9', 'A')).toBeLessThan(0)
    expect(compareRankKeys('Z', 'a')).toBeLessThan(0)

    let prev = 'b1'
    const next = 'b2'
    for (let i = 0; i < 40; i += 1) {
      const mid = generateRankBetween(prev, next)
      expect(isValidRankKey(mid)).toBe(true)
      expect(mid.endsWith('0')).toBe(false)
      expect(compareRankKeys(prev, mid)).toBeLessThan(0)
      expect(compareRankKeys(mid, next)).toBeLessThan(0)
      prev = mid
    }

    const beforeZeroPrefix = generateRankBetween('a', 'a1')
    expect(compareRankKeys('a', beforeZeroPrefix)).toBeLessThan(0)
    expect(compareRankKeys(beforeZeroPrefix, 'a1')).toBeLessThan(0)
    expect(beforeZeroPrefix.endsWith('0')).toBe(false)

    expect(() => generateRankBetween('a', 'a0')).toThrow(/rebalanceTrackRanks/i)
    expect(() => generateRankBetween('c', 'b')).toThrow(/strictly less/i)

    const balanced = generateBalancedRanks(25)
    expect(balanced).toHaveLength(25)
    for (let i = 1; i < balanced.length; i += 1) {
      expect(compareRankKeys(balanced[i - 1] ?? '', balanced[i] ?? '')).toBeLessThan(0)
    }
  })

  test('Tier 0 constitution validates Tier 1 payloads and blocks breaking updates/deletes once instances exist', async () => {
    const db = await createHeadlessGraphDb({
      database: new SqliteDatabase(':memory:'),
      logger: silentLogger,
    })

    try {
      const shotType = await db.sequenceLedger.defineArtifactType({
        typeCode: 'SHOT',
        category: 'PRIMARY',
        isTemporal: true,
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['prompt', 'fps'],
          properties: {
            prompt: { type: 'string', minLength: 1 },
            fps: { type: 'integer', minimum: 1 },
          },
        },
      })

      await expect(
        db.sequenceLedger.createArtifact({
          typeCode: 'SHOT',
          lineageId: 'SHOT-0001',
          payload: { prompt: 'hello' },
        }),
      ).rejects.toThrow(/payload failed Tier 0/i)

      const shot = await db.sequenceLedger.createArtifact({
        typeCode: 'SHOT',
        lineageId: 'SHOT-0001',
        intrinsicDurationMs: 2400,
        storageUri: null,
        payload: { prompt: 'Opening wide shot', fps: 24 },
      })
      expect(shot.contract.intrinsic_duration_ms).toBe(2400)
      expect(shot.contract.storage_uri).toBeNull()

      await expect(
        db.sequenceLedger.updateArtifactType('SHOT', { category: 'ATTACHMENT' }),
      ).rejects.toThrow(/breaking schema mutation is blocked/i)

      await expect(
        db.updateNode(shotType.nodeId, { attributes: { is_temporal: false } }),
      ).rejects.toThrow(/breaking schema mutation is blocked/i)

      await expect(db.deleteNode(shotType.nodeId)).rejects.toThrow(/cannot be deleted/i)
    } finally {
      await db.dispose()
    }
  })

  test('Tier 1 enforces SEALED immutability, allows DEPRECATED transition, and creates revisions with revises edge', async () => {
    const db = await createHeadlessGraphDb({
      database: new SqliteDatabase(':memory:'),
      logger: silentLogger,
    })

    try {
      await db.sequenceLedger.defineArtifactType({
        typeCode: 'SHOT',
        category: 'PRIMARY',
        isTemporal: true,
        payloadSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['prompt'],
          properties: { prompt: { type: 'string' } },
        },
      })

      const draft = await db.sequenceLedger.createArtifact({
        typeCode: 'SHOT',
        lineageId: 'SHOT-0014',
        intrinsicDurationMs: 3000,
        payload: { prompt: 'Draft v1' },
      })

      const updatedDraft = await db.sequenceLedger.updateArtifactDraft(
        draft.contract.artifact_id,
        {
          intrinsicDurationMs: 3200,
          storageUri: 'r2://renders/shot-0014-r1.mp4',
          payload: { prompt: 'Refined draft v1' },
        },
      )
      expect(updatedDraft.contract.intrinsic_duration_ms).toBe(3200)

      const sealed = await db.sequenceLedger.sealArtifact(draft.contract.artifact_id)
      expect(sealed.contract.status).toBe('SEALED')

      await expect(
        db.sequenceLedger.updateArtifactDraft(sealed.contract.artifact_id, {
          payload: { prompt: 'Illegal edit' },
        }),
      ).rejects.toThrow(/cannot be mutated; insert revision 2 instead/i)

      await expect(
        db.updateNode(sealed.nodeId, { attributes: { status: 'DRAFT' } }),
      ).rejects.toThrow(/cannot revert to 'DRAFT'/i)

      await expect(db.deleteNode(sealed.nodeId)).rejects.toThrow(/cannot be deleted/i)

      await expect(
        db.sequenceLedger.createArtifact({
          typeCode: 'SHOT',
          lineageId: 'SHOT-0014',
          revisionNo: 1,
          payload: { prompt: 'Duplicate rev 1' },
        }),
      ).rejects.toThrow(/already exists/i)

      const rev2 = await db.sequenceLedger.createArtifactRevision('SHOT-0014', {
        intrinsicDurationMs: 3500,
        payload: { prompt: 'Sealed rev 2' },
      })
      expect(rev2.contract.revision_no).toBe(2)
      expect(rev2.contract.status).toBe('SEALED')

      const revisesRelType = await db.repositories.relationTypes.findByIdentifier('revises')
      expect(revisesRelType).not.toBeNull()
      const rels = await db.repositories.nodeRelations.findBySourceNodeIdAndRelationType(
        rev2.nodeId,
        revisesRelType?.getId() as string,
      )
      expect(rels).toHaveLength(1)
      expect(String(rels[0]?.getTargetNodeId())).toBe(sealed.nodeId)

      const deprecated = await db.sequenceLedger.deprecateArtifact(sealed.contract.artifact_id)
      expect(deprecated.contract.status).toBe('DEPRECATED')

      const exported = await db.sequenceLedger.exportArtifactContract(rev2.contract.artifact_id)
      expect(Object.keys(exported).sort()).toEqual([
        'artifact_id',
        'content_sha256',
        'intrinsic_duration_ms',
        'lineage_id',
        'payload',
        'revision_no',
        'status',
        'storage_uri',
        'type_code',
      ])
    } finally {
      await db.dispose()
    }
  })

  test('Tier 2 edits slot rank_key in isolation, resolves negative pre_gap_ms + START/END attachments, and tracks TRACK_LATEST', async () => {
    const db = await createHeadlessGraphDb({
      database: new SqliteDatabase(':memory:'),
      logger: silentLogger,
    })

    try {
      await db.sequenceLedger.defineArtifactType({
        typeCode: 'SHOT',
        category: 'PRIMARY',
        isTemporal: true,
        payloadSchema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } },
      })
      await db.sequenceLedger.defineArtifactType({
        typeCode: 'SUBTITLE',
        category: 'ATTACHMENT',
        isTemporal: true,
        payloadSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
      })

      const s1 = await db.sequenceLedger.createArtifact({
        typeCode: 'SHOT',
        lineageId: 'SHOT-0001',
        status: 'SEALED',
        intrinsicDurationMs: 4000,
        payload: { prompt: 'Shot 1' },
      })
      const s2r1 = await db.sequenceLedger.createArtifact({
        typeCode: 'SHOT',
        lineageId: 'SHOT-0002',
        status: 'SEALED',
        intrinsicDurationMs: 3000,
        payload: { prompt: 'Shot 2 r1' },
      })
      const s3 = await db.sequenceLedger.createArtifact({
        typeCode: 'SHOT',
        lineageId: 'SHOT-0003',
        status: 'SEALED',
        intrinsicDurationMs: 2000,
        payload: { prompt: 'Shot 3' },
      })
      const sub = await db.sequenceLedger.createArtifact({
        typeCode: 'SUBTITLE',
        lineageId: 'SUB-0001',
        status: 'SEALED',
        intrinsicDurationMs: 1200,
        payload: { text: 'Hello world' },
      })

      const ws = await db.sequenceLedger.createWorkspace({
        workspaceCode: 'WS-EP01-MAIN',
        title: 'Episode 1 Main Cut',
      })

      const slot1 = await db.sequenceLedger.insertSlot({
        workspaceIdOrCode: 'WS-EP01-MAIN',
        lineageId: 'SHOT-0001',
        pinnedArtifactId: s1.contract.artifact_id,
        effectiveDurationMs: 4000,
      })
      const slot2 = await db.sequenceLedger.insertSlot({
        workspaceIdOrCode: ws.workspaceId,
        lineageId: 'SHOT-0002',
        pinnedArtifactId: s2r1.contract.artifact_id,
        pinPolicy: 'TRACK_LATEST',
        preGapMs: -500, // J/L-cut overlap
        effectiveDurationMs: 3000,
      })
      const slot3 = await db.sequenceLedger.insertSlot({
        workspaceIdOrCode: 'WS-EP01-MAIN',
        lineageId: 'SHOT-0003',
        pinnedArtifactId: s3.contract.artifact_id,
        preGapMs: 200,
        effectiveDurationMs: 2000,
      })

      const attStart = await db.sequenceLedger.attachToSlot({
        parentSlotId: slot2.contract.slot_id,
        artifactId: sub.contract.artifact_id,
        roleCode: 'SUBTITLE',
        anchorPoint: 'START',
        offsetMs: 250,
        durationMs: 1200,
      })
      const attEnd = await db.sequenceLedger.attachToSlot({
        parentSlotId: slot2.contract.slot_id,
        artifactId: sub.contract.artifact_id,
        roleCode: 'SFX',
        anchorPoint: 'END',
        offsetMs: -300,
        durationMs: 400,
      })

      // Baseline timeline before move: slot1 [0..4000], slot2 [3500..6500], slot3 [6700..8700]
      const beforeTimeline = await db.sequenceLedger.resolveTimeline('WS-EP01-MAIN')
      expect(beforeTimeline.items.map((i) => i.slot_id)).toEqual([
        slot1.contract.slot_id,
        slot2.contract.slot_id,
        slot3.contract.slot_id,
      ])
      expect(beforeTimeline.items[1]?.resolved_start_ms).toBe(3500)
      expect(beforeTimeline.items[1]?.resolved_end_ms).toBe(6500)
      expect(beforeTimeline.items[2]?.resolved_start_ms).toBe(6700)
      expect(beforeTimeline.items[2]?.resolved_end_ms).toBe(8700)
      expect(beforeTimeline.items[1]?.resolved_attachments).toEqual([
        expect.objectContaining({
          attachment_id: attStart.contract.attachment_id,
          resolved_start_ms: 3750,
          resolved_end_ms: 4950,
        }),
        expect.objectContaining({
          attachment_id: attEnd.contract.attachment_id,
          resolved_start_ms: 6200,
          resolved_end_ms: 6600,
        }),
      ])

      const s2Before = await db.getNode(s2r1.nodeId)
      const attBefore = await db.getNode(attStart.nodeId)

      // Move slot3 before slot2 -> order becomes slot1, slot3, slot2
      const movedSlot3 = await db.sequenceLedger.moveSlot({
        slotId: slot3.contract.slot_id,
        beforeSlotId: slot2.contract.slot_id,
      })
      expect(compareRankKeys(slot1.contract.rank_key, movedSlot3.contract.rank_key)).toBeLessThan(0)
      expect(compareRankKeys(movedSlot3.contract.rank_key, slot2.contract.rank_key)).toBeLessThan(0)

      // Verify atomic_artifacts and slot_attachments were NOT written during moveSlot
      const s2After = await db.getNode(s2r1.nodeId)
      const attAfter = await db.getNode(attStart.nodeId)
      expect(s2After?.updatedAt).toBe(s2Before?.updatedAt)
      expect(attAfter?.updatedAt).toBe(attBefore?.updatedAt)

      // Promote SHOT-0002 to rev 2 and confirm TRACK_LATEST resolves to rev 2 automatically
      const s2r2 = await db.sequenceLedger.createArtifactRevision('SHOT-0002', {
        payload: { prompt: 'Shot 2 r2' },
      })
      const afterTimeline = await db.sequenceLedger.resolveTimeline('WS-EP01-MAIN')
      expect(afterTimeline.items.map((i) => i.slot_id)).toEqual([
        slot1.contract.slot_id,
        slot3.contract.slot_id,
        slot2.contract.slot_id,
      ])
      // slot1 [0..4000], slot3 (+200) [4200..6200], slot2 (-500) [5700..8700]
      expect(afterTimeline.items[2]?.artifact_id).toBe(s2r2.contract.artifact_id)
      expect(afterTimeline.items[2]?.revision_no).toBe(2)
      expect(afterTimeline.items[2]?.resolved_start_ms).toBe(5700)
      expect(afterTimeline.items[2]?.resolved_end_ms).toBe(8700)

      // Rebalance keeps exact order and attachments intact
      const rebalanced = await db.sequenceLedger.rebalanceTrackRanks('WS-EP01-MAIN')
      expect(rebalanced.map((s) => s.contract.slot_id)).toEqual([
        slot1.contract.slot_id,
        slot3.contract.slot_id,
        slot2.contract.slot_id,
      ])
      const rebalancedTimeline = await db.sequenceLedger.resolveTimeline('WS-EP01-MAIN')
      expect(rebalancedTimeline.totalDurationMs).toBe(8700)
    } finally {
      await db.dispose()
    }
  })

  test('Tier 3 commits append-only snapshots, computes O(N) boundary edge diffs, and supports non-destructive rollback', async () => {
    const db = await createHeadlessGraphDb({
      database: new SqliteDatabase(':memory:'),
      logger: silentLogger,
    })

    try {
      await db.sequenceLedger.defineArtifactType({
        typeCode: 'SHOT',
        category: 'PRIMARY',
        isTemporal: true,
        payloadSchema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } },
      })

      const a = await db.sequenceLedger.createArtifact({
        typeCode: 'SHOT',
        lineageId: 'SHOT-0001',
        status: 'SEALED',
        payload: { prompt: 'A' },
      })
      const b = await db.sequenceLedger.createArtifact({
        typeCode: 'SHOT',
        lineageId: 'SHOT-0002',
        status: 'SEALED',
        payload: { prompt: 'B' },
      })
      const c = await db.sequenceLedger.createArtifact({
        typeCode: 'SHOT',
        lineageId: 'SHOT-0003',
        status: 'SEALED',
        payload: { prompt: 'C' },
      })

      await db.sequenceLedger.createWorkspace({
        workspaceCode: 'WS-MAIN',
        title: 'Main',
      })
      const slotA = await db.sequenceLedger.insertSlot({
        workspaceIdOrCode: 'WS-MAIN',
        lineageId: 'SHOT-0001',
        pinnedArtifactId: a.contract.artifact_id,
        effectiveDurationMs: 1000,
      })
      const slotB = await db.sequenceLedger.insertSlot({
        workspaceIdOrCode: 'WS-MAIN',
        lineageId: 'SHOT-0002',
        pinnedArtifactId: b.contract.artifact_id,
        pinPolicy: 'TRACK_LATEST',
        effectiveDurationMs: 2000,
      })
      const slotC = await db.sequenceLedger.insertSlot({
        workspaceIdOrCode: 'WS-MAIN',
        lineageId: 'SHOT-0003',
        pinnedArtifactId: c.contract.artifact_id,
        effectiveDurationMs: 1500,
      })

      const snap1 = await db.sequenceLedger.commitSnapshot({
        workspaceIdOrCode: 'WS-MAIN',
        committedBy: 'director-1',
      })
      expect(snap1.contract.assembly_no).toMatch(/^SEQ-\d{4}-0001$/)
      expect(snap1.contract.total_duration_ms).toBe(4500)
      expect(snap1.contract.boundary_edges).toHaveLength(2)
      expect(snap1.contract.boundary_edges[0]?.edge_digest_sha256).toBe(
        sha256Hex(`${a.contract.content_sha256}:${b.contract.content_sha256}:0`),
      )

      // Append-only enforcement on Tier 3 snapshot
      await expect(
        db.updateNode(snap1.nodeId, { attributes: { committed_by: 'attacker' } }),
      ).rejects.toThrow(/append-only/i)
      await expect(db.deleteNode(snap1.nodeId)).rejects.toThrow(/append-only/i)

      // Upgrade SHOT-0002 to rev 2; slotB (TRACK_LATEST) changes edge A->B and B->C
      const b2 = await db.sequenceLedger.createArtifactRevision('SHOT-0002', {
        payload: { prompt: 'B v2' },
      })
      const snap2 = await db.sequenceLedger.commitSnapshot({
        workspaceIdOrCode: 'WS-MAIN',
        committedBy: 'director-1',
      })
      expect(snap2.contract.assembly_no).toMatch(/^SEQ-\d{4}-0002$/)
      expect(snap2.contract.resolved_items[1]?.slot_id).toBe(slotB.contract.slot_id)
      expect(snap2.contract.resolved_items[1]?.artifact_id).toBe(b2.contract.artifact_id)

      const diff12 = await db.sequenceLedger.diffSnapshotBoundaries(
        snap1.contract.assembly_no,
        snap2.contract.assembly_no,
      )
      expect(diff12.unchangedEdges).toHaveLength(0)
      expect(diff12.addedOrChangedEdges).toHaveLength(2)
      expect(diff12.removedEdges).toHaveLength(2)

      // Rollback to snap1 via a new branched workspace and re-commit as SEQ-YYYY-0003
      const restored = await db.sequenceLedger.restoreSnapshotToWorkspace({
        snapshotIdOrNo: snap1.contract.assembly_no,
        workspaceCode: 'WS-ROLLBACK',
        title: 'Rollback to snap1',
      })
      expect(restored.restoredSlotCount).toBe(3)
      const snap3 = await db.sequenceLedger.commitSnapshot({
        workspaceIdOrCode: restored.workspace.workspaceId,
        committedBy: 'director-2',
      })
      expect(snap3.contract.assembly_no).toMatch(/^SEQ-\d{4}-0003$/)
      expect(snap3.contract.parent_snapshot_id).toBe(snap1.contract.snapshot_id)
      expect(snap3.contract.resolved_items.map((i) => i.artifact_id)).toEqual([
        a.contract.artifact_id,
        b.contract.artifact_id,
        c.contract.artifact_id,
      ])

      const usage = await db.sequenceLedger.getArtifactUsage(b.contract.artifact_id)
      expect(usage.freezingSnapshots.map((s) => s.contract.assembly_no)).toContain(
        snap1.contract.assembly_no,
      )
      expect(slotA.contract.slot_id).toBeTruthy()
      expect(slotC.contract.slot_id).toBeTruthy()
    } finally {
      await db.dispose()
    }
  })

  test('Integrates with PortableGraphNode MCP tools, Graphology/DOT ERD export, and JsonlBackupService', async () => {
    const node = await createPortableGraphNode(new SqliteDatabase(':memory:'), {
      logger: silentLogger,
    })

    const mcpPost = async (method: string, params: Record<string, unknown>, id: string) => {
      const res = await node.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            params: {
              ...params,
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
      await mcpPost('tools/call', { name: 'sequence-ensure-schema', arguments: {} }, '1')
      await mcpPost(
        'tools/call',
        {
          name: 'sequence-define-type',
          arguments: {
            typeCode: 'SHOT',
            category: 'PRIMARY',
            isTemporal: true,
            payloadSchema: {
              type: 'object',
              required: ['prompt'],
              properties: { prompt: { type: 'string' } },
            },
          },
        },
        '2',
      )
      const artRes = await mcpPost(
        'tools/call',
        {
          name: 'sequence-create-artifact',
          arguments: {
            typeCode: 'SHOT',
            lineageId: 'SHOT-0100',
            status: 'SEALED',
            intrinsicDurationMs: 1500,
            payload: { prompt: 'MCP shot' },
          },
        },
        '3',
      )
      const artifactId = (artRes.contract as { artifact_id: string }).artifact_id

      await mcpPost(
        'tools/call',
        {
          name: 'sequence-create-workspace',
          arguments: { workspaceCode: 'WS-MCP', title: 'MCP Workspace' },
        },
        '4',
      )
      await mcpPost(
        'tools/call',
        {
          name: 'sequence-insert-slot',
          arguments: {
            workspaceIdOrCode: 'WS-MCP',
            lineageId: 'SHOT-0100',
            pinnedArtifactId: artifactId,
            effectiveDurationMs: 1500,
          },
        },
        '5',
      )
      const snapRes = await mcpPost(
        'tools/call',
        {
          name: 'sequence-commit-snapshot',
          arguments: { workspaceIdOrCode: 'WS-MCP', committedBy: 'mcp-agent' },
        },
        '6',
      )
      expect((snapRes.contract as { assembly_no: string }).assembly_no).toMatch(/^SEQ-\d{4}-0001$/)

      const tableRepository = await node.container.resolve(RepositoryTokens.TABLE_REPOSITORY)
      const attributeRepository = await node.container.resolve(RepositoryTokens.ATTRIBUTE_REPOSITORY)
      const attributeTypeRepository = await node.container.resolve(RepositoryTokens.ATTRIBUTE_TYPE_REPOSITORY)
      const nodeRepository = await node.container.resolve(RepositoryTokens.NODE_REPOSITORY)
      const nodeAttributeRepository = await node.container.resolve(RepositoryTokens.NODE_ATTRIBUTE_REPOSITORY)
      const nodeRelationRepository = await node.container.resolve(RepositoryTokens.NODE_RELATION_REPOSITORY)
      const relationTypeRepository = await node.container.resolve(RepositoryTokens.RELATION_TYPE_REPOSITORY)

      // Verify Graphology & DOT ERD export over the 6 Sequence Ledger EAV tables
      const schemaGraphology = await node.ia.exportGraphology({ mode: 'schema' })
      const tableKeys = schemaGraphology.nodes.map((n) => n.key)
      for (const expectedTable of Object.values(SEQUENCE_LEDGER_TABLES)) {
        expect(tableKeys).toContain(expectedTable)
      }
      expect(schemaGraphology.edges.length).toBeGreaterThanOrEqual(7)

      const erdDot = await node.ia.exportDiagramDot({ mode: 'erd' })
      expect(erdDot.dot).toContain('atomic_artifacts')
      expect(erdDot.dot).toContain('assembly_snapshots')

      // Verify JsonlBackupService export -> fresh HeadlessGraphDb import round-trip
      const backupDir = makeTempDir('seq-ledger-jsonl-')
      const backupSvc = new JsonlBackupService(
        tableRepository as never,
        attributeRepository as never,
        attributeTypeRepository as never,
        nodeRepository as never,
        nodeAttributeRepository as never,
        nodeRelationRepository as never,
        relationTypeRepository as never,
        silentLogger,
      )
      const exportResult = await backupSvc.export({
        outputDir: backupDir,
        includeSchema: true,
        includeRelations: true,
      })
      expect(exportResult.success).toBe(true)

      const restoredDb = await createHeadlessGraphDb({
        database: new SqliteDatabase(':memory:'),
        logger: silentLogger,
      })
      try {
        const restoreSvc = new JsonlBackupService(
          restoredDb.repositories.tables,
          restoredDb.repositories.attributes,
          restoredDb.repositories.attributeTypes,
          restoredDb.repositories.nodes,
          restoredDb.repositories.nodeAttributes,
          restoredDb.repositories.nodeRelations,
          restoredDb.repositories.relationTypes,
          silentLogger,
          { execute: (input) => restoredDb.createNode(input) },
          restoredDb.schemaGate,
          restoredDb.repositories.nodeEmbeddings,
          restoredDb.repositories.nodeMutations,
        )
        const importResult = await restoreSvc.import({
          inputDir: backupDir,
          conflictResolution: 'overwrite',
        })
        expect(importResult.success).toBe(true)

        const restoredSnapshots = await restoredDb.sequenceLedger.listSnapshots('WS-MCP')
        expect(restoredSnapshots).toHaveLength(1)
        expect(restoredSnapshots[0]?.contract.total_duration_ms).toBe(1500)
      } finally {
        await restoredDb.dispose()
      }
    } finally {
      await node.dispose()
    }
  })
})
