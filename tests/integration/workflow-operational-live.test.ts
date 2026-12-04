import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import {
  createHeadlessGraphDb,
  parseTypeSpecToSchemaOrThrow,
} from '@/core-sdk.js'
import { Database as SqliteDatabase } from '@/infrastructure/database/sqlite/SqliteAdapter.js'
import { MODERN_MCP_PROTOCOL_VERSION } from '@/mcp/http-server/modern-protocol.js'

const REPO_ROOT = resolve(import.meta.dirname, '../..')

const READER_TOKEN = 'live-ops-reader-token-0001'
const WRITER_TOKEN = 'live-ops-writer-token-0002'
const ADMIN_TOKEN = 'live-ops-admin-token-0003'
const INTERNAL_BRIDGE_TOKEN = 'live-ops-internal-bridge-token-0123456789abcdef'

const LIVE_TSP_SCHEMA = `
@doc("Live Operational Verification Workflow Schema")
namespace LiveOpsPipeline.V1;

@doc("Character Master Sheet")
@workflowSpec("WF_CHAR_MASTER", "REFERENCE_MASTER", "On master registration", "^CHAR-[0-9]{4}$", [], "Immutable once APPROVED", "live-ops-v1", "CHAR_SPEC")
@artifactType("CHAR_SPEC", "PRIMARY", false)
model CharacterMasterSpec {
  @pattern("^CHAR-[0-9]{4}$")
  characterCode: string;

  @minLength(1)
  @maxLength(80)
  displayName: string;
}

@doc("Upstream Beat Plan")
@workflowSpec("WF_BEAT_PLAN", "UPSTREAM_ARRANGEMENT", "On plan open", "^EP[0-9]{2}-PLAN$", ["WF_CHAR_MASTER"], "Editable concept sequence and budget", "live-ops-v1", null)
model BeatPlanSpec {}

@doc("Atomic Shot Specification")
@workflowSpec("WF_SHOT_ATOMIC", "ATOMIC", "On materialization from plan item", "^SHOT-[0-9]{4}$", ["WF_BEAT_PLAN", "WF_CHAR_MASTER"], "Position-free; SEALED immutable", "live-ops-v1", "SHOT_SPEC")
@artifactType("SHOT_SPEC", "PRIMARY", true)
model ShotAtomicSpec {
  @minLength(1)
  @maxLength(400)
  dialogue: string;

  @minValue(0)
  @maxValue(100)
  energyScore: int32 = 50;
}

@doc("Downstream Edit Workspace")
@workflowSpec("WF_EDIT_WS", "DOWNSTREAM_ARRANGEMENT", "On workspace creation", "^WS-[A-Z0-9-]+$", ["WF_SHOT_ATOMIC", "WF_CHAR_MASTER"], "LexoRank + relative pre_gap_ms only", "live-ops-v1", null)
model EditWorkspaceSpec {}

@doc("Confirmed Snapshot Ledger")
@workflowSpec("WF_SNAP_LEDGER", "LEDGER", "On snapshot commit", "^SEQ-[0-9]{4}-[0-9]{4,8}$", ["WF_EDIT_WS"], "Append-only freeze", "live-ops-v1", null)
model SnapshotLedgerSpec {}

@doc("Directors Registry")
@eavTable("live_directors", "Directors Registry")
model LiveDirectorsTable {
  @format("email")
  @searchable
  email: string;
}

@doc("Production Assets Linked to Directors")
@eavTable("production_assets", "Production Assets Linked to Directors")
model ProductionAssetsTable {
  @columnRole("slug")
  @sortable
  asset_code: string;

  @columnRole("reference")
  @fk("live_directors", "N:1", "restrict", "directedBy")
  director_id: string;
}
`

async function isPortFree(port: number): Promise<boolean> {
  return await new Promise((resolveFree) => {
    const server = net.createServer()
    server.unref()
    server.once('error', () => resolveFree(false))
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolveFree(true))
    })
  })
}

async function findFreePortInRange(minPort = 8100, maxPort = 8999): Promise<number> {
  const span = maxPort - minPort + 1
  const offset = Math.floor(Math.random() * span)
  for (let i = 0; i < span; i += 1) {
    const candidate = minPort + ((offset + i) % span)
    if (await isPortFree(candidate)) {
      return candidate
    }
  }
  throw new Error(`No free TCP port found in production range ${minPort}-${maxPort}`)
}

async function stopChildProcess(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return
  }
  await new Promise<void>((resolveStop) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(killTimer)
      resolveStop()
    }
    const killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
      }
      finish()
    }, 5000)
    child.once('exit', finish)
    child.kill('SIGTERM')
  })
}

interface SpawnedServer {
  baseUrl: string
  port: number
  process: ChildProcess
  logs: string[]
}

async function startLiveServer(dbPath: string, tempDir: string): Promise<SpawnedServer> {
  const port = await findFreePortInRange(8100, 8999)
  const baseUrl = `http://127.0.0.1:${port}`
  const distCliPath = resolve(REPO_ROOT, 'dist/cli/index.js')
  const useDist = existsSync(distCliPath)

  const command = useDist ? process.execPath : 'pnpm'
  const args = useDist
    ? [distCliPath, 'serve', '--port', String(port), '--host', '127.0.0.1', '--database-path', dbPath]
    : ['exec', 'tsx', 'src/cli/index.ts', 'serve', '--port', String(port), '--host', '127.0.0.1', '--database-path', dbPath]

  const logs: string[] = []
  const child = spawn(command, args, {
    cwd: useDist ? tempDir : REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      BUN_GRAPH_DB_AUTH_REQUIRED: 'true',
      BUN_GRAPH_DB_INTERNAL_BRIDGE_TOKEN: INTERNAL_BRIDGE_TOKEN,
      BUN_GRAPH_DB_ACCESS_TOKENS: JSON.stringify({
        [READER_TOKEN]: { id: 'live-reader', role: 'reader', tableIds: ['*'] },
        [WRITER_TOKEN]: { id: 'live-writer', role: 'writer', tableIds: ['*'] },
        [ADMIN_TOKEN]: { id: 'live-admin', role: 'admin', tableIds: ['*'] },
      }),
      JSONL_BACKUP_DIR: join(tempDir, 'backups'),
      JSONL_AUTO_RESTORE: 'false',
      JSONL_AUTO_BACKUP: 'false',
      JSONL_AUTO_SAVE_ON_WRITE: 'false',
    },
  })

  child.stdout?.on('data', (chunk) => logs.push(String(chunk)))
  child.stderr?.on('data', (chunk) => logs.push(String(chunk)))

  const deadline = Date.now() + 25_000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Live server exited early (${child.exitCode}):\n${logs.join('')}`)
    }
    try {
      const res = await fetch(`${baseUrl}/health`)
      if (res.status === 200) {
        return { baseUrl, port, process: child, logs }
      }
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 150))
  }

  await stopChildProcess(child)
  throw new Error(`Timed out waiting for live server at ${baseUrl}/health:\n${logs.join('')}`)
}

async function callMcpToolOverHttp(
  baseUrl: string,
  token: string | null,
  name: string,
  args: Record<string, unknown>,
  id: number,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'MCP-Protocol-Version': '2025-11-25',
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`
  }

  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
  })
  const json = (await res.json()) as Record<string, unknown>
  return { status: res.status, json }
}

function unwrapMcpPayload(json: Record<string, unknown>): Record<string, unknown> {
  const result = json.result as { isError?: boolean; content?: Array<{ text: string }> } | undefined
  expect(json.error).toBeUndefined()
  expect(result?.isError).not.toBe(true)
  return JSON.parse(result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
}

async function callGraphql(
  baseUrl: string,
  token: string,
  query: string,
  variables: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/graphql`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ query, variables }),
  })
  const body = (await res.json()) as Record<string, unknown>
  return { status: res.status, body }
}

describe('Real Operational Live Server Verification (SQLite WAL + Bearer RBAC + HTTP/MCP/GraphQL + Restart)', () => {
  let tempDir = ''
  let dbPath = ''
  let activeServer: SpawnedServer | null = null

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'bun-graph-db-live-ops-'))
    dbPath = join(tempDir, 'live-workflow.sqlite')
  })

  afterAll(async () => {
    await stopChildProcess(activeServer?.process ?? null)
    activeServer = null
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  test('executes full live RBAC, TypeSpec build/export, Sequence Ledger, GraphQL, observability, restart persistence & fresh DB round-trip', async () => {
    // 1. Start Live Server #1 against real file-backed SQLite DB
    activeServer = await startLiveServer(dbPath, tempDir)
    const url1 = activeServer.baseUrl

    // 1a. Health & RBAC gates
    const healthRes = await fetch(`${url1}/health`)
    expect(healthRes.status).toBe(200)

    const unauthMcp = await callMcpToolOverHttp(
      url1,
      null,
      'workflow-validate-design',
      {},
      1,
    )
    expect(unauthMcp.status).toBe(401)

    const readerDeniedWrite = await callMcpToolOverHttp(
      url1,
      READER_TOKEN,
      'workflow-import-tsp',
      { tspSource: LIVE_TSP_SCHEMA },
      2,
    )
    expect(readerDeniedWrite.status).toBe(403)

    const readerAllowedRead = await callMcpToolOverHttp(
      url1,
      READER_TOKEN,
      'workflow-triage-deliverable',
      {
        name: '캐릭터 설정 시트',
        q1ReferencedOutsideWorkflows: true,
        q2ImmutableHistoricalRecord: false,
        q3HoldsSubstantiveContent: false,
      },
      3,
    )
    expect(readerAllowedRead.status).toBe(200)
    expect(unwrapMcpPayload(readerAllowedRead.json).primaryArchetype).toBe('REFERENCE_MASTER')

    const readerDeniedMetrics = await fetch(`${url1}/metrics`, {
      headers: { Authorization: `Bearer ${READER_TOKEN}` },
    })
    expect(readerDeniedMetrics.status).toBe(403)

    // 1b. Verify MCP tool inventory over LTS tools/list and Modern server/discover
    const listRes = await fetch(`${url1}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${WRITER_TOKEN}`,
        'MCP-Protocol-Version': '2025-11-25',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    })
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { result: { tools: Array<{ name: string }> } }
    const toolNames = listBody.result.tools.map((t) => t.name)
    expect(toolNames).toContain('workflow-import-tsp')
    expect(toolNames).toContain('workflow-export-tsp')
    expect(toolNames).toContain('sequence-commit-snapshot')

    const discoverRes = await fetch(`${url1}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${READER_TOKEN}`,
        'MCP-Protocol-Version': MODERN_MCP_PROTOCOL_VERSION,
        'Mcp-Method': 'server/discover',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'server/discover',
        params: {
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: MODERN_MCP_PROTOCOL_VERSION,
            [CLIENT_CAPABILITIES_META_KEY]: {},
            [CLIENT_INFO_META_KEY]: { name: 'live-ops', version: '1.0.0' },
          },
        },
      }),
    })
    expect(discoverRes.status).toBe(200)

    // 1c. Build full workflow + EAV FK schema via workflow-import-tsp
    const importRes = await callMcpToolOverHttp(
      url1,
      WRITER_TOKEN,
      'workflow-import-tsp',
      { tspSource: LIVE_TSP_SCHEMA },
      6,
    )
    expect(importRes.status).toBe(200)
    const imported = unwrapMcpPayload(importRes.json)
    expect(imported.ok).toBe(true)
    expect((imported.designAudit as { valid: boolean }).valid).toBe(true)

    const validateRes = await callMcpToolOverHttp(
      url1,
      READER_TOKEN,
      'workflow-validate-design',
      { domainProfile: 'live-ops-v1' },
      7,
    )
    expect(validateRes.status).toBe(200)
    expect(unwrapMcpPayload(validateRes.json).valid).toBe(true)

    // 1d. Execute end-to-end 5-archetype workflow + Tier 0-3 Sequence Ledger over HTTP /mcp
    const masterCreated = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'workflow-create-master',
          {
            masterCode: 'CHAR-0001',
            typeCode: 'CHAR_SPEC',
            payload: { characterCode: 'CHAR-0001', displayName: 'Lead Hero' },
          },
          8,
        )
      ).json,
    )
    await callMcpToolOverHttp(
      url1,
      WRITER_TOKEN,
      'workflow-approve-master',
      { masterIdOrCode: String(masterCreated.masterId) },
      9,
    )

    const planCreated = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'workflow-create-plan',
          {
            planCode: 'EP01-PLAN',
            title: 'Episode 1 Live Ops',
            totalBudgetMs: 12_000,
            boundMasterIds: ['CHAR-0001'],
          },
          10,
        )
      ).json,
    )

    const item1 = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'workflow-add-plan-item',
          {
            planIdOrCode: String(planCreated.planId),
            title: 'Beat 1',
            budgetMs: 3000,
            targetTypeCode: 'SHOT_SPEC',
            draftSpec: { dialogue: 'First line in live ops.', energyScore: 65 },
          },
          11,
        )
      ).json,
    )
    const item2 = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'workflow-add-plan-item',
          {
            planIdOrCode: String(planCreated.planId),
            title: 'Beat 2',
            budgetMs: 2000,
            targetTypeCode: 'SHOT_SPEC',
            draftSpec: { dialogue: 'Second line in live ops.', energyScore: 90 },
          },
          12,
        )
      ).json,
    )

    // Reorder Beat 2 before Beat 1 in upstream plan
    await callMcpToolOverHttp(
      url1,
      WRITER_TOKEN,
      'workflow-reorder-plan-item',
      { itemId: String(item2.itemId), beforeItemId: String(item1.itemId) },
      13,
    )

    const shot1 = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'workflow-materialize-item',
          {
            itemId: String(item1.itemId),
            lineageId: 'SHOT-0001',
            intrinsicDurationMs: 3000,
            sealImmediately: true,
          },
          14,
        )
      ).json,
    )
    const shot2 = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'workflow-materialize-item',
          {
            itemId: String(item2.itemId),
            lineageId: 'SHOT-0002',
            intrinsicDurationMs: 2000,
            sealImmediately: true,
          },
          15,
        )
      ).json,
    )
    const shot1Contract = (shot1.artifact as { contract: { artifact_id: string } }).contract
    const shot2Contract = (shot2.artifact as { contract: { artifact_id: string } }).contract
    const shot1NodeId = (shot1.artifact as { nodeId: string }).nodeId

    const ws = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'sequence-create-workspace',
          { workspaceCode: 'WS-LIVE-MAIN', title: 'Live Ops Cut' },
          16,
        )
      ).json,
    )
    const wsNodeId = String(ws.nodeId)

    const slot1 = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'sequence-insert-slot',
          {
            workspaceIdOrCode: String(ws.workspaceId),
            lineageId: 'SHOT-0001',
            pinnedArtifactId: shot1Contract.artifact_id,
            effectiveDurationMs: 3000,
          },
          17,
        )
      ).json,
    )
    const slot2 = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'sequence-insert-slot',
          {
            workspaceIdOrCode: String(ws.workspaceId),
            lineageId: 'SHOT-0002',
            pinnedArtifactId: shot2Contract.artifact_id,
            effectiveDurationMs: 2000,
          },
          18,
        )
      ).json,
    )

    // Move slot2 before slot1
    const slot1Id = String((slot1.contract as { slot_id: string }).slot_id)
    const slot2Id = String((slot2.contract as { slot_id: string }).slot_id)
    await callMcpToolOverHttp(
      url1,
      WRITER_TOKEN,
      'sequence-move-slot',
      { slotId: slot2Id, beforeSlotId: slot1Id },
      19,
    )

    const timeline1 = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          READER_TOKEN,
          'sequence-resolve-timeline',
          { workspaceIdOrCode: 'WS-LIVE-MAIN' },
          20,
        )
      ).json,
    )
    expect(timeline1.totalDurationMs).toBe(5000)
    const resolvedItems1 = timeline1.items as Array<{
      lineage_id: string
      resolved_start_ms: number
      resolved_end_ms: number
    }>
    expect(resolvedItems1.map((i) => i.lineage_id)).toEqual(['SHOT-0002', 'SHOT-0001'])
    expect(resolvedItems1[0]?.resolved_start_ms).toBe(0)
    expect(resolvedItems1[0]?.resolved_end_ms).toBe(2000)
    expect(resolvedItems1[1]?.resolved_start_ms).toBe(2000)
    expect(resolvedItems1[1]?.resolved_end_ms).toBe(5000)

    const snap = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          WRITER_TOKEN,
          'sequence-commit-snapshot',
          {
            workspaceIdOrCode: 'WS-LIVE-MAIN',
            assemblyNo: 'SEQ-2026-0001',
            committedBy: 'live-ops-producer',
          },
          21,
        )
      ).json,
    )
    expect((snap.contract as { assembly_no: string }).assembly_no).toBe('SEQ-2026-0001')

    const export1 = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url1,
          READER_TOKEN,
          'workflow-export-tsp',
          {
            namespace: 'LiveOpsPipeline.V1',
            domainProfile: 'live-ops-v1',
          },
          22,
        )
      ).json,
    )
    const exportedTsp1 = String(export1.tsp)
    expect(export1.counts).toEqual({
      tier0Types: 2,
      workflowSpecs: 5,
      eavTables: 2,
    })

    // 1e. Verify GraphQL table visibility + Admin Observability (/metrics, /api/audit-log)
    const gqlTables = await callGraphql(
      url1,
      READER_TOKEN,
      'query { healthCheck { status database } tables(pagination: { limit: 50, offset: 0 }) { nodes { id identifier } } }',
    )
    expect(gqlTables.status).toBe(200)
    const gqlData = gqlTables.body.data as {
      healthCheck: { status: string; database: boolean }
      tables: { nodes: Array<{ id: string; identifier: string }> }
    }
    expect(gqlData.healthCheck.status).toBe('OK')
    expect(gqlData.healthCheck.database).toBe(true)
    const tableIdents = gqlData.tables.nodes.map((n) => n.identifier)
    expect(tableIdents).toEqual(
      expect.arrayContaining([
        'artifact_type_defs',
        'atomic_artifacts',
        'assembly_snapshots',
        'workflow_archetype_specs',
        'live_directors',
        'production_assets',
      ]),
    )
    const atomicTableId = gqlData.tables.nodes.find((n) => n.identifier === 'atomic_artifacts')?.id
    expect(atomicTableId).toBeTruthy()

    const metricsRes = await fetch(`${url1}/metrics`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    })
    expect(metricsRes.status).toBe(200)
    const metricsBody = await metricsRes.text()
    expect(metricsBody.length).toBeGreaterThan(0)

    const auditRes = await fetch(`${url1}/api/audit-log`, {
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
    })
    expect(auditRes.status).toBe(200)
    const auditJson = (await auditRes.json()) as { events?: unknown[] }
    expect(Array.isArray(auditJson.events)).toBe(true)

    // 2. Restart Server Completely Against Same Persistent SQLite File
    await stopChildProcess(activeServer.process)
    activeServer = null

    activeServer = await startLiveServer(dbPath, tempDir)
    const url2 = activeServer.baseUrl

    const validateAfterRestart = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url2,
          READER_TOKEN,
          'workflow-validate-design',
          { domainProfile: 'live-ops-v1' },
          30,
        )
      ).json,
    )
    expect(validateAfterRestart.valid).toBe(true)

    const timelineAfterRestart = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url2,
          READER_TOKEN,
          'sequence-resolve-timeline',
          { workspaceIdOrCode: 'WS-LIVE-MAIN' },
          31,
        )
      ).json,
    )
    expect(timelineAfterRestart.items).toEqual(timeline1.items)
    expect(timelineAfterRestart.totalDurationMs).toBe(5000)

    const exportAfterRestart = unwrapMcpPayload(
      (
        await callMcpToolOverHttp(
          url2,
          READER_TOKEN,
          'workflow-export-tsp',
          {
            namespace: 'LiveOpsPipeline.V1',
            domainProfile: 'live-ops-v1',
          },
          32,
        )
      ).json,
    )
    expect(exportAfterRestart.tsp).toBe(exportedTsp1)

    // Verify EavGovernanceGuard still blocks forbidden ATOMIC -> DOWNSTREAM relation after restart
    const forbiddenEdgeGql = await callGraphql(
      url2,
      WRITER_TOKEN,
      `mutation BadReverseRef($input: CreateRelationInput!) {
        createRelation(input: $input) {
          success
          errors { message }
        }
      }`,
      {
        input: {
          tableId: atomicTableId,
          sourceNodeId: shot1NodeId,
          targetNodeId: wsNodeId,
          relationshipType: 'dependsOn',
        },
      },
    )
    expect(forbiddenEdgeGql.status).toBe(200)
    const badRelResult = (
      forbiddenEdgeGql.body.data as {
        createRelation?: { success?: boolean; errors?: Array<{ message: string }> }
      }
    )?.createRelation
    const gqlErrMsg =
      badRelResult?.errors?.[0]?.message ??
      (forbiddenEdgeGql.body.errors as Array<{ message: string }> | undefined)?.[0]?.message ??
      ''
    expect(badRelResult?.success).not.toBe(true)
    expect(gqlErrMsg).toMatch(/Atomic artifacts must never|multi-sequence portability|FORBIDDEN_ATOMIC_TO_DOWNSTREAM/i)

    // 3. Round-trip Re-Import exported .tsp into a Brand-New SQLite DB
    const freshDbPath = join(tempDir, 'fresh-reimport.sqlite')
    const freshAdapter = new SqliteDatabase(freshDbPath)
    const freshDb = await createHeadlessGraphDb({
      database: freshAdapter,
      databaseLabel: freshDbPath,
      runMigrations: true,
    })

    try {
      const reimport = await freshDb.workflowFramework.importTypeSpec(exportedTsp1)
      expect(reimport.ok).toBe(true)
      expect(reimport.designAudit?.valid).toBe(true)

      const reexport = await freshDb.workflowFramework.exportTypeSpec({
        namespace: 'LiveOpsPipeline.V1',
        domainProfile: 'live-ops-v1',
      })
      expect(reexport.tsp).toBe(exportedTsp1)

      const parsedBundle = parseTypeSpecToSchemaOrThrow(reexport.tsp)
      expect(parsedBundle.workflowSpecs).toHaveLength(5)
      expect(parsedBundle.tier0Types).toHaveLength(2)
      expect(parsedBundle.blueprint?.tables).toHaveLength(2)
    } finally {
      await freshDb.dispose()
      freshAdapter.close()
    }
  }, 90_000)
})
