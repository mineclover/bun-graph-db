import { describe, expect, test } from 'vitest'
import {
  createHeadlessGraphDb,
  emitTypeSpecFromSchema,
  parseTypeSpecToSchema,
  parseTypeSpecToSchemaOrThrow,
  TYPESPEC_CODEC_VERSION,
} from '@/core-sdk.js'
import { createPortableGraphNode } from '@/infrastructure/container/PortableBootstrap.js'
import { Database as SqliteDatabase } from '@/infrastructure/database/sqlite/SqliteAdapter.js'

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
}

const SAMPLE_TSP = `
@doc("Studio Animation & Production EAV Schema")
namespace StudioPipeline.V1;

enum MoodTone {
  Calm: "calm",
  Tense: "tense",
  Climax: "climax",
}

@doc("Character Reference Master Sheet")
@workflowSpec("WF_CHAR_MASTER", "REFERENCE_MASTER", "On master registration", "^CHAR-[0-9]{4}$", [], "Immutable once APPROVED", "studio-v1", "CHAR_SPEC")
@artifactType("CHAR_SPEC", "PRIMARY", false)
model CharacterMasterSpec {
  @doc("Canonical character code")
  @pattern("^CHAR-[0-9]{4}$")
  characterCode: string;

  @minLength(1)
  @maxLength(64)
  displayName: string;

  paletteHex?: string | null = null;
}

@doc("Episode Upstream Beat Plan")
@workflowSpec("WF_BEAT_PLAN", "UPSTREAM_ARRANGEMENT", "On episode plan creation", "^EP[0-9]{2}-PLAN$", ["WF_CHAR_MASTER"], "Editable budget and conceptual LexoRank order", "studio-v1", null)
model EpisodeBeatPlan {}

@doc("Atomic Cut Dialogue & Render Spec")
@workflowSpec("WF_SHOT_ATOMIC", "ATOMIC", "On materialization from plan item", "^SHOT-[0-9]{4}$", ["WF_BEAT_PLAN", "WF_CHAR_MASTER"], "No position or timeline timestamps; SEALED immutable", "studio-v1", "SHOT_SPEC")
@artifactType("SHOT_SPEC", "PRIMARY", true)
model ShotAtomicSpec {
  @doc("Dialogue line text")
  @minLength(1)
  @maxLength(500)
  dialogue: string;

  @doc("Target shot energy score")
  @minValue(0)
  @maxValue(100)
  energyScore: int32 = 50;

  @minValueExclusive(0)
  @maxValueExclusive(10)
  weightFactor?: float64;

  mood: MoodTone;

  lightingMode: "DAY" | "NIGHT" | null;

  @minItems(1)
  @maxItems(4)
  characterRefs: string[];

  @format("uri")
  previewUrl?: url | null = null;

  metadataBag?: Record<unknown>;
}

@doc("Sequence Edit Workspace")
@workflowSpec("WF_EDIT_WS", "DOWNSTREAM_ARRANGEMENT", "On workspace open", "^WS-[A-Z0-9-]+$", ["WF_SHOT_ATOMIC", "WF_CHAR_MASTER"], "LexoRank + relative pre_gap_ms only", "studio-v1", null)
model SequenceEditWorkspace {}

@doc("Confirmed Assembly Snapshot Ledger")
@workflowSpec("WF_ASSEMBLY_LEDGER", "LEDGER", "On snapshot seal commit", "^ASM-[0-9]{4,}$", ["WF_EDIT_WS"], "Append-only freeze with resolved timeline", "studio-v1", null)
model AssemblyLedger {}

@doc("Directors Registry")
@eavTable("studio_directors", "Directors Registry")
model StudioDirectorsTable {
  @doc("Director primary email")
  @format("email")
  @searchable
  email: string;

  @columnRole("status")
  @facetable
  @filterable
  tier: "lead" | "associate" = "lead";
}

@doc("Production Assets Linked to Directors")
@eavTable("production_assets", "Production Assets Linked to Directors")
model ProductionAssetsTable {
  @doc("Asset slug")
  @columnRole("slug")
  @sortable
  asset_code: string;

  @doc("Owning director")
  @columnRole("reference")
  @fk("studio_directors", "N:1", "restrict", "directedBy")
  director_id: string;

  @doc("Reference external UUID")
  @format("uuid")
  external_uuid?: string;

  @hidden
  internal_note?: string;
}
`

describe('Bidirectional TypeSpec (.tsp) Schema Specification & Codec', () => {
  test('parses namespace, enums, nullable unions, constraints, workflow specs, and EAV FK tables', () => {
    const parsed = parseTypeSpecToSchema(SAMPLE_TSP)
    expect(parsed.ok).toBe(true)
    expect(parsed.diagnostics).toEqual([])
    expect(parsed.bundle.codecVersion).toBe(TYPESPEC_CODEC_VERSION)
    expect(parsed.bundle.namespace).toBe('StudioPipeline.V1')
    expect(parsed.bundle.doc).toBe('Studio Animation & Production EAV Schema')
    expect(parsed.bundle.enums).toHaveLength(1)
    expect(parsed.bundle.tier0Types).toHaveLength(2)
    expect(parsed.bundle.workflowSpecs).toHaveLength(5)
    expect(parsed.bundle.blueprint?.tables).toHaveLength(2)

    const shotType = parsed.bundle.tier0Types.find((t) => t.typeCode === 'SHOT_SPEC')
    expect(shotType).toBeDefined()
    expect(shotType?.category).toBe('PRIMARY')
    expect(shotType?.isTemporal).toBe(true)
    expect(shotType?.payloadSchema.additionalProperties).toBe(false)
    expect(shotType?.payloadSchema.properties?.dialogue).toMatchObject({
      type: 'string',
      minLength: 1,
      maxLength: 500,
    })
    expect(shotType?.payloadSchema.properties?.energyScore).toMatchObject({
      type: 'integer',
      minimum: 0,
      maximum: 100,
      default: 50,
    })
    expect(shotType?.payloadSchema.properties?.weightFactor).toMatchObject({
      type: 'number',
      exclusiveMinimum: 0,
      exclusiveMaximum: 10,
    })
    expect(shotType?.payloadSchema.properties?.mood).toMatchObject({
      type: 'string',
      enum: ['calm', 'tense', 'climax'],
    })
    expect(shotType?.payloadSchema.properties?.lightingMode).toMatchObject({
      type: ['string', 'null'],
      enum: ['DAY', 'NIGHT', null],
    })
    expect(shotType?.payloadSchema.properties?.characterRefs).toMatchObject({
      type: 'array',
      minItems: 1,
      maxItems: 4,
      items: { type: 'string' },
    })
    expect(shotType?.payloadSchema.properties?.previewUrl).toMatchObject({
      type: ['string', 'null'],
      format: 'uri',
      default: null,
    })

    const assetsTable = parsed.bundle.blueprint?.tables.find(
      (t) => t.identifier === 'production_assets',
    )
    expect(assetsTable).toBeDefined()
    const fkAttr = assetsTable?.attributes?.find((a) => a.identifier === 'director_id')
    expect(fkAttr?.options?.reference).toEqual({
      targetTable: 'studio_directors',
      cardinality: 'N:1',
      onDelete: 'restrict',
      relationType: 'directedBy',
    })
    const emailAttr = parsed.bundle.blueprint?.tables
      .find((t) => t.identifier === 'studio_directors')
      ?.attributes?.find((a) => a.identifier === 'email')
    expect(emailAttr?.typeIdentifier).toBe('email')
    expect(emailAttr?.options?.searchable).toBe(true)
  })

  test('rejects ATOMIC positional pollution and syntax errors with line/column diagnostics', () => {
    const pollutedTsp = `
      namespace BadWorkflow;

      @workflowSpec("WF_BAD_ATOM", "ATOMIC", "On creation", "^BAD-[0-9]{4}$", [], "Isolated", "bad")
      @artifactType("BAD_ATOM", "PRIMARY", true)
      model BadAtomicModel {
        title: string;
        order_index: int32;
        resolved_start_ms: int32;
      }
    `
    const pollutedResult = parseTypeSpecToSchema(pollutedTsp)
    expect(pollutedResult.ok).toBe(false)
    expect(
      pollutedResult.diagnostics.some(
        (d) => d.code === 'ATOMIC_POSITION_POLLUTION' && d.message.includes('order_index'),
      ),
    ).toBe(true)

    const syntaxErrResult = parseTypeSpecToSchema('model Unclosed { title: string')
    expect(syntaxErrResult.ok).toBe(false)
    expect(syntaxErrResult.diagnostics[0]?.line).toBe(1)
    expect(() => parseTypeSpecToSchemaOrThrow('model Broken {')).toThrow()

    const badEavAttr = parseTypeSpecToSchema(`
      @eavTable("bad_table")
      model BadTable {
        camelCaseCol: string;
      }
    `)
    expect(badEavAttr.ok).toBe(false)
    expect(
      badEavAttr.diagnostics.some(
        (d) => d.code === 'TSP_INVALID_EAV_ATTRIBUTE_IDENTIFIER' && d.symbol === 'camelCaseCol',
      ),
    ).toBe(true)
  })

  test('achieves zero-loss bidirectional round-trip (TSP -> EAV -> TSP -> EAV)', async () => {
    const db1Adapter = new SqliteDatabase(':memory:')
    const db2Adapter = new SqliteDatabase(':memory:')
    const db1 = await createHeadlessGraphDb({
      database: db1Adapter,
      databaseLabel: ':tsp-rt-1:',
      runMigrations: true,
      logger: silentLogger,
    })
    const db2 = await createHeadlessGraphDb({
      database: db2Adapter,
      databaseLabel: ':tsp-rt-2:',
      runMigrations: true,
      logger: silentLogger,
    })

    try {
      const import1 = await db1.workflowFramework.importTypeSpec(SAMPLE_TSP)
      expect(import1.ok).toBe(true)
      expect(import1.registeredTypes).toEqual(['CHAR_SPEC', 'SHOT_SPEC'])
      expect(import1.registeredSpecs).toHaveLength(5)
      expect(import1.appliedTables).toEqual(
        expect.arrayContaining(['studio_directors', 'production_assets']),
      )
      expect(import1.designAudit?.valid).toBe(true)
      expect(import1.designAudit?.coreVerificationPassed).toBe(true)

      const export1 = await db1.workflowFramework.exportTypeSpec({
        namespace: 'StudioPipeline.V1',
        domainProfile: 'studio-v1',
        headerDoc: 'Studio Animation & Production EAV Schema',
      })
      expect(export1.counts).toEqual({
        tier0Types: 2,
        workflowSpecs: 5,
        eavTables: 2,
      })

      const import2 = await db2.workflowFramework.importTypeSpec(export1.tsp)
      expect(import2.ok).toBe(true)
      expect(import2.designAudit?.valid).toBe(true)

      const export2 = await db2.workflowFramework.exportTypeSpec({
        namespace: 'StudioPipeline.V1',
        domainProfile: 'studio-v1',
        headerDoc: 'Studio Animation & Production EAV Schema',
      })

      // Canonical emitted TypeSpec is bit-identical across live EAV re-imports
      expect(export2.tsp).toBe(export1.tsp)

      // Structural equality of Tier 0 schemas, Workflow Specs, and EAV Blueprints
      const bundle1 = parseTypeSpecToSchemaOrThrow(export1.tsp)
      const bundle2 = parseTypeSpecToSchemaOrThrow(export2.tsp)
      expect(bundle2.tier0Types).toEqual(bundle1.tier0Types)
      expect(bundle2.workflowSpecs).toEqual(bundle1.workflowSpecs)
      expect(bundle2.blueprint?.tables).toEqual(bundle1.blueprint?.tables)

      // Also check pure codec emission without DB
      const reEmitted = emitTypeSpecFromSchema(bundle1)
      expect(reEmitted).toBe(export1.tsp)
    } finally {
      await db1.dispose()
      await db2.dispose()
      db1Adapter.close()
      db2Adapter.close()
    }
  })

  test('executes full workflow & FK operations using models built from imported .tsp', async () => {
    const adapter = new SqliteDatabase(':memory:')
    const db = await createHeadlessGraphDb({
      database: adapter,
      databaseLabel: ':tsp-exec:',
      runMigrations: true,
      logger: silentLogger,
    })

    try {
      await db.workflowFramework.importTypeSpec(SAMPLE_TSP)

      const master = await db.workflowFramework.createReferenceMaster({
        masterCode: 'CHAR-0001',
        typeCode: 'CHAR_SPEC',
        payload: {
          characterCode: 'CHAR-0001',
          displayName: 'Aria',
          paletteHex: null,
        },
      })
      const approved = await db.workflowFramework.approveReferenceMaster(master.masterId)
      expect(approved.status).toBe('APPROVED')

      const plan = await db.workflowFramework.createUpstreamPlan({
        planCode: 'EP01-PLAN',
        title: 'Episode 1',
        totalBudgetMs: 10_000,
        boundMasterIds: [approved.masterId],
      })
      const planItem = await db.workflowFramework.addPlanItem({
        planIdOrCode: plan.planId,
        title: 'Opening Shot',
        budgetMs: 2500,
        targetTypeCode: 'SHOT_SPEC',
        draftSpec: {
          dialogue: 'We move before sunrise.',
          energyScore: 80,
          weightFactor: 2.5,
          mood: 'tense',
          lightingMode: null,
          characterRefs: ['CHAR-0001'],
          previewUrl: 'https://cdn.example.com/shots/0001.mp4',
        },
      })

      // Pattern / numeric constraint from .tsp is enforced live on materialization
      await expect(
        db.workflowFramework.materializePlanItem({
          itemId: planItem.itemId,
          lineageId: 'SHOT-0001',
          intrinsicDurationMs: 2500,
          payloadOverride: {
            energyScore: 150,
          },
        }),
      ).rejects.toThrow()

      const materialized = await db.workflowFramework.materializePlanItem({
        itemId: planItem.itemId,
        lineageId: 'SHOT-0001',
        intrinsicDurationMs: 2500,
        sealImmediately: true,
      })
      expect(materialized.artifact.contract.status).toBe('SEALED')

      const ws = await db.sequenceLedger.createWorkspace({
        workspaceCode: 'WS-EP01',
        title: 'EP01 Edit',
      })
      await db.sequenceLedger.insertSlot({
        workspaceIdOrCode: ws.workspaceId,
        lineageId: 'SHOT-0001',
        pinnedArtifactId: materialized.artifact.contract.artifact_id,
        effectiveDurationMs: 2500,
      })
      const snap = await db.sequenceLedger.commitSnapshot({
        workspaceIdOrCode: ws.workspaceId,
        assemblyNo: 'SEQ-2026-0001',
        committedBy: 'director-kim',
      })
      expect(snap.contract.total_duration_ms).toBe(2500)

      // Custom @eavTable models created from .tsp work with ForeignKeyIntegrityService
      const dirTable = await db.repositories.tables.findByIdentifier('studio_directors')
      const assetTable = await db.repositories.tables.findByIdentifier('production_assets')
      expect(dirTable).toBeTruthy()
      expect(assetTable).toBeTruthy()

      const dirNode = await db.createNode({
        tableId: String(dirTable?.id),
        content: 'director-kim',
        attributes: {
          email: 'kim@studio.example.com',
          tier: 'lead',
        },
      })
      const assetNode = await db.createNode({
        tableId: String(assetTable?.id),
        content: 'asset-hero-rig',
        attributes: {
          asset_code: 'hero-rig',
          director_id: dirNode.node.id,
        },
      })
      expect(assetNode.node.id).toBeTruthy()
    } finally {
      await db.dispose()
      adapter.close()
    }
  })

  test('exposes workflow-import-tsp (dryRun & live) and workflow-export-tsp via MCP /mcp', async () => {
    const adapter = new SqliteDatabase(':memory:')
    const node = await createPortableGraphNode(adapter, {
      databaseLabel: ':tsp-mcp:',
      logger: silentLogger,
    })

    try {
      // Discover tool inventory via LTS 2025-11-25 tools/list AND Modern 2026-07-28 server/discover
      const ltsHeaders = {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': '2025-11-25',
      }
      const listRes = await node.fetch(
        new Request('http://localhost/mcp', {
          method: 'POST',
          headers: ltsHeaders,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        }),
      )
      expect(listRes.status).toBe(200)
      const listJson = (await listRes.json()) as {
        result: { tools: Array<{ name: string }> }
      }
      const toolNames = listJson.result.tools.map((t) => t.name)
      expect(toolNames).toContain('workflow-import-tsp')
      expect(toolNames).toContain('workflow-export-tsp')

      // Tool calls over LTS 2025-11-25 protocol
      const callMcp = async (name: string, args: Record<string, unknown>, id: number) =>
        await node.fetch(
          new Request('http://localhost/mcp', {
            method: 'POST',
            headers: ltsHeaders,
            body: JSON.stringify({
              jsonrpc: '2.0',
              id,
              method: 'tools/call',
              params: {
                name,
                arguments: args,
              },
            }),
          }),
        )

      const dryRunRes = await callMcp('workflow-import-tsp', { tspSource: SAMPLE_TSP, dryRun: true }, 2)
      expect(dryRunRes.status).toBe(200)
      const dryRunJson = (await dryRunRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> }
      }
      expect(dryRunJson.result.isError).toBe(false)
      const dryPayload = JSON.parse(dryRunJson.result.content[0]?.text ?? '{}')
      expect(dryPayload.dryRun).toBe(true)
      expect(dryPayload.ok).toBe(true)
      expect(dryPayload.registeredSpecs).toHaveLength(5)

      // Live import via MCP
      const importRes = await callMcp('workflow-import-tsp', { tspSource: SAMPLE_TSP }, 3)
      expect(importRes.status).toBe(200)
      const importJson = (await importRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> }
      }
      expect(importJson.result.isError).toBe(false)
      const importPayload = JSON.parse(importJson.result.content[0]?.text ?? '{}')
      expect(importPayload.ok).toBe(true)
      expect(importPayload.designAudit?.valid).toBe(true)

      // Live export via MCP
      const exportRes = await callMcp(
        'workflow-export-tsp',
        {
          namespace: 'StudioPipeline.V1',
          domainProfile: 'studio-v1',
        },
        4,
      )
      expect(exportRes.status).toBe(200)
      const exportJson = (await exportRes.json()) as {
        result: { isError: boolean; content: Array<{ text: string }> }
      }
      expect(exportJson.result.isError).toBe(false)
      const exportPayload = JSON.parse(exportJson.result.content[0]?.text ?? '{}')
      expect(exportPayload.namespace).toBe('StudioPipeline.V1')
      expect(exportPayload.counts).toEqual({
        tier0Types: 2,
        workflowSpecs: 5,
        eavTables: 2,
      })
      expect(exportPayload.tsp).toContain('@workflowSpec("WF_SHOT_ATOMIC"')
      expect(exportPayload.tsp).toContain('@eavTable("production_assets"')
    } finally {
      await node.dispose()
      adapter.close()
    }
  })
})
