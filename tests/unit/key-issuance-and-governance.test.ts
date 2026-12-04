import { describe, expect, test } from 'vitest'
import {
  auditKeyFormatAgainstArchetype,
  computeMod36CheckChar,
  createHeadlessGraphDb,
  deriveKeyPatternRegex,
  deriveScopeBucket,
  emitTypeSpecFromSchema,
  formatIssuedKey,
  KEY_COUNTERS_TABLE,
  KEY_ISSUANCE_LEDGER_TABLE,
  parseTypeSpecToSchema,
  validateKeyRuleDefinition,
  verifyMod36CheckChar,
} from '@/core-sdk.js'
import { createPortableGraphNode } from '@/infrastructure/container/PortableBootstrap.js'
import { Database as SqliteDatabase } from '@/infrastructure/database/sqlite/SqliteAdapter.js'
import { MODERN_MCP_PROTOCOL_VERSION } from '@/mcp/http-server/modern-protocol.js'
import { createDefaultFieldEditorRegistry } from '@/presentation/ui/authoring/FieldEditorRegistry.js'
import { mountQuickCaptureDialog } from '@/presentation/ui/components/QuickCaptureDialog.js'
import type {
  IGraphPlatformClient,
  ViewDataSlice,
} from '@/presentation/ui/contracts.js'

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
}

class KeyUiMockElement {
  tagName: string
  id = ''
  className = ''
  textContent = ''
  value = ''
  type = ''
  placeholder = ''
  title = ''
  htmlFor = ''
  hidden = false
  disabled = false
  required = false
  checked = false
  selected = false
  noValidate = false
  rows = 0
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  attributes = new Map<string, string>()
  children: KeyUiMockElement[] = []
  listeners = new Map<string, Array<(ev: unknown) => void>>()

  classList = {
    add: (...cls: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean))
      for (const c of cls) set.add(c)
      this.className = [...set].join(' ')
    },
    remove: (...cls: string[]) => {
      const rm = new Set(cls)
      this.className = this.className
        .split(/\s+/)
        .filter((c) => c && !rm.has(c))
        .join(' ')
    },
    contains: (cls: string) => this.className.split(/\s+/).includes(cls),
  }

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase()
  }

  get options(): KeyUiMockElement[] {
    return this.children.filter((c) => c.tagName === 'OPTION')
  }

  setAttribute(name: string, val: string): void {
    this.attributes.set(name, String(val))
    if (name === 'class') this.className = String(val)
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name)
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }

  append(...nodes: Array<KeyUiMockElement | string>): void {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this.textContent += node
      } else {
        this.children.push(node)
      }
    }
  }

  insertBefore(
    newNode: KeyUiMockElement,
    refNode: KeyUiMockElement | null,
  ): KeyUiMockElement {
    const idx = refNode ? this.children.indexOf(refNode) : -1
    if (idx === -1) {
      this.children.push(newNode)
    } else {
      this.children.splice(idx, 0, newNode)
    }
    return newNode
  }

  replaceChildren(...nodes: Array<KeyUiMockElement | string>): void {
    this.children = []
    this.textContent = ''
    this.append(...nodes)
  }

  addEventListener(type: string, cb: (ev: unknown) => void): void {
    const list = this.listeners.get(type) ?? []
    list.push(cb)
    this.listeners.set(type, list)
  }

  dispatchEvent(ev: {
    type: string
    preventDefault?: () => void
  }): boolean {
    for (const cb of this.listeners.get(ev.type) ?? []) {
      cb(ev)
    }
    return true
  }

  click(): void {
    this.dispatchEvent({ type: 'click', preventDefault: () => {} })
  }

  focus(): void {}

  showModal(): void {
    this.hidden = false
  }

  close(): void {
    this.hidden = true
  }

  remove(): void {
    this.children = []
  }

  querySelectorAll(selector: string): KeyUiMockElement[] {
    const out: KeyUiMockElement[] = []
    const cls = selector.startsWith('.') ? selector.slice(1) : null
    const walk = (el: KeyUiMockElement) => {
      for (const child of el.children) {
        if (
          (cls && child.classList.contains(cls)) ||
          child.tagName.toLowerCase() === selector.toLowerCase()
        ) {
          out.push(child)
        }
        walk(child)
      }
    }
    walk(this)
    return out
  }

  querySelector(selector: string): KeyUiMockElement | null {
    return this.querySelectorAll(selector)[0] ?? null
  }
}

async function flushUiMicrotasks(): Promise<void> {
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 15))
}

describe('Key Design Governance & Monotonic Key Issuance System', () => {
  test('Domain governance enforces archetype key hygiene, bucket derivation, and MOD36 checksums', () => {
    // 1) ATOMIC positional prefix pollution blocked
    const atomicPolluted = validateKeyRuleDefinition({
      ruleCode: 'BAD_SHOT',
      archetype: 'ATOMIC',
      prefix: 'EP',
      scope: 'GLOBAL',
      paddingWidth: 4,
      resetPolicy: 'NEVER',
      gapPolicy: 'GAP_ALLOWED',
    })
    expect(
      atomicPolluted.some(
        (i) => i.severity === 'error' && i.code === 'ATOMIC_POSITIONAL_KEY_POLLUTION',
      ),
    ).toBe(true)

    // 2) REFERENCE_MASTER temporal reset/scope blocked
    const masterTemporal = validateKeyRuleDefinition({
      ruleCode: 'BAD_CHAR',
      archetype: 'REFERENCE_MASTER',
      prefix: 'CHAR',
      scope: 'YEARLY',
      paddingWidth: 4,
      resetPolicy: 'YEARLY',
      gapPolicy: 'GAP_ALLOWED',
    })
    expect(
      masterTemporal.some(
        (i) => i.severity === 'error' && i.code === 'MASTER_TEMPORAL_KEY_POLLUTION',
      ),
    ).toBe(true)

    // 3) MOD36 formatting, check-digit verification, and derived regex
    const rule = {
      ruleCode: 'ERP_LEDGER',
      archetype: 'LEDGER' as const,
      prefix: 'DIST',
      scope: 'YEARLY' as const,
      paddingWidth: 4,
      resetPolicy: 'YEARLY' as const,
      gapPolicy: 'GAPLESS_STRICT' as const,
      checkDigit: 'MOD36' as const,
      separator: '-' as const,
    }
    expect(validateKeyRuleDefinition(rule).some((i) => i.severity === 'error')).toBe(
      false,
    )

    const bucket = deriveScopeBucket(rule, new Date('2026-12-04T00:00:00Z'))
    expect(bucket).toBe('2026')
    const issued = formatIssuedKey(rule, 7, bucket)
    const expectedCheck = computeMod36CheckChar('DIST-2026-0007')
    expect(issued).toBe(`DIST-2026-0007-${expectedCheck}`)
    expect(verifyMod36CheckChar(issued)).toBe(true)
    expect(verifyMod36CheckChar('DIST-2026-0007-Z' === issued ? 'DIST-2026-0007-0' : 'DIST-2026-0007-Z')).toBe(
      false,
    )

    const pattern = new RegExp(deriveKeyPatternRegex(rule))
    expect(pattern.test(issued)).toBe(true)

    // 4) Key audit detects positional segment contamination in ATOMIC keys
    const pollutedAtomicKey = auditKeyFormatAgainstArchetype('EP01-S03-C005', 'ATOMIC')
    expect(
      pollutedAtomicKey.some(
        (i) => i.severity === 'error' && i.code === 'ATOMIC_POSITIONAL_KEY_POLLUTION',
      ),
    ).toBe(true)
  })

  test('KeyIssuanceService provides concurrent monotonic allocation, idempotency, 2-stage leases, void gap tracking, and EAV guards', async () => {
    const db = await createHeadlessGraphDb({
      database: new SqliteDatabase(':memory:'),
      logger: silentLogger,
    })

    try {
      await db.keyIssuance.registerRule({
        ruleCode: 'DOC_ATOMIC',
        archetype: 'ATOMIC',
        prefix: 'DOC',
        scope: 'YEARLY',
        paddingWidth: 4,
        resetPolicy: 'YEARLY',
        gapPolicy: 'GAP_ALLOWED',
        targetTable: 'erp_documents',
        targetColumn: 'doc_code',
      })

      const fixedDate = new Date('2026-12-04T01:00:00Z')

      // Concurrent Promise.all allocation yields strictly unique monotonic keys
      const batch = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          db.keyIssuance.allocateKey({
            ruleCode: 'DOC_ATOMIC',
            issuedBy: `worker-${idx}`,
            now: fixedDate,
          }),
        ),
      )
      const issuedKeys = batch.map((r) => r.record.issuedKey).sort()
      expect(issuedKeys).toEqual([
        'DOC-2026-0001',
        'DOC-2026-0002',
        'DOC-2026-0003',
        'DOC-2026-0004',
        'DOC-2026-0005',
      ])
      expect(batch.every((r) => !r.idempotentReplay)).toBe(true)

      // Idempotency replay returns identical record without advancing counter
      const firstIdem = await db.keyIssuance.allocateKey({
        ruleCode: 'DOC_ATOMIC',
        idempotencyKey: 'idem-create-doc-99',
        now: fixedDate,
      })
      expect(firstIdem.idempotentReplay).toBe(false)
      expect(firstIdem.record.issuedKey).toBe('DOC-2026-0006')

      const replayIdem = await db.keyIssuance.allocateKey({
        ruleCode: 'DOC_ATOMIC',
        idempotencyKey: 'idem-create-doc-99',
        now: fixedDate,
      })
      expect(replayIdem.idempotentReplay).toBe(true)
      expect(replayIdem.record.issuedKey).toBe('DOC-2026-0006')

      // 2-stage reserve -> void records permanent gap; retry on voided idempotencyKey rejected
      const reservedVoid = await db.keyIssuance.reserveKey({
        ruleCode: 'DOC_ATOMIC',
        idempotencyKey: 'idem-reserve-void',
        ttlSeconds: 600,
        now: fixedDate,
      })
      expect(reservedVoid.record.issuedKey).toBe('DOC-2026-0007')
      expect(reservedVoid.record.status).toBe('RESERVED')

      const voided = await db.keyIssuance.voidKey({
        issuedKey: 'DOC-2026-0007',
        reason: 'Operator cancelled draft',
        now: fixedDate,
      })
      expect(voided.status).toBe('VOIDED')

      await expect(
        db.keyIssuance.allocateKey({
          ruleCode: 'DOC_ATOMIC',
          idempotencyKey: 'idem-reserve-void',
          now: fixedDate,
        }),
      ).rejects.toThrow(/VOIDED/)

      const verifyVoided = await db.keyIssuance.verifyKey({ key: 'DOC-2026-0007' })
      expect(verifyVoided.valid).toBe(false)
      expect(verifyVoided.issues.some((i) => i.code === 'KEY_VOIDED')).toBe(true)

      // 2-stage reserve -> commit succeeds and next allocation never reuses 0007
      const reservedCommit = await db.keyIssuance.reserveKey({
        ruleCode: 'DOC_ATOMIC',
        now: fixedDate,
      })
      expect(reservedCommit.record.issuedKey).toBe('DOC-2026-0008')
      const committed = await db.keyIssuance.commitReservation({
        issuanceId: reservedCommit.record.issuanceId,
        targetTable: 'erp_documents',
        now: fixedDate,
      })
      expect(committed.status).toBe('COMMITTED')

      // Stale reservation expires cleanly
      const expiring = await db.keyIssuance.reserveKey({
        ruleCode: 'DOC_ATOMIC',
        ttlSeconds: 10,
        now: fixedDate,
      })
      expect(expiring.record.issuedKey).toBe('DOC-2026-0009')
      const expiredRows = await db.keyIssuance.expireStaleReservations(
        new Date(fixedDate.getTime() + 20_000),
      )
      expect(expiredRows.some((r) => r.issuedKey === 'DOC-2026-0009')).toBe(true)

      // Verify stats
      const stats = await db.keyIssuance.getIssuanceStats('DOC_ATOMIC')
      expect(stats.totalIssued).toBe(9)
      expect(stats.committedCount).toBe(7)
      expect(stats.voidedCount).toBe(2)
      expect(stats.counters[0]?.nextValue).toBe(9)

      // Raw EAV governance guard blocks ledger delete & counter decrement
      await expect(db.deleteNode(committed.nodeId)).rejects.toThrow(/append-only/i)

      const counterTable = await db.getTable(KEY_COUNTERS_TABLE)
      expect(counterTable).not.toBeNull()
      if (!counterTable) throw new Error('counterTable missing')
      const counterRows = await db.repositories.nodes.findByTableId(
        counterTable.id as Parameters<typeof db.repositories.nodes.findByTableId>[0],
      )
      const firstCounterNodeId = counterRows.data?.[0]?.getId()
      expect(firstCounterNodeId).toBeDefined()
      if (firstCounterNodeId) {
        await expect(
          db.updateNode(firstCounterNodeId, {
            attributes: { next_value: 2 },
          }),
        ).rejects.toThrow(/monotonically/i)
      }

      const ledgerTable = await db.getTable(KEY_ISSUANCE_LEDGER_TABLE)
      expect(ledgerTable).not.toBeNull()
    } finally {
      await db.dispose()
    }
  })

  test('TypeSpec @keyRule round-trips deterministically and WorkflowFrameworkService auto-allocates keys', async () => {
    const tspWithKeyRules = `
@doc("Keyed Workflow Schema")
namespace KeyedPipeline.V1;

@doc("Department registry")
@eavTable("org_departments", "Department registry")
@keyRule("ORG_DEPT", "REFERENCE_MASTER", "DEPT", "GLOBAL", 3, "NEVER", "GAP_ALLOWED", "NONE", "dept_code")
model OrgDepartmentsTable {
  @columnRole("slug")
  dept_code: string;
}

@doc("Character Reference")
@workflowSpec("WF_CHAR", "REFERENCE_MASTER", "On registration", "^CHAR-[0-9]{4}$", [], "Immutable APPROVED", "keyed-v1", "CHAR_SPEC")
@keyRule("WF_CHAR_KEY", "REFERENCE_MASTER", "CHAR", "GLOBAL", 4, "NEVER", "GAP_ALLOWED", "NONE")
@artifactType("CHAR_SPEC", "PRIMARY", false)
model CharSpec {
  displayName: string;
}

@doc("Shot Draft Plan")
@workflowSpec("WF_PLAN", "UPSTREAM_ARRANGEMENT", "On plan open", "^PLAN-[0-9]{4}-[0-9]{4}$", ["WF_CHAR"], "Editable draft", "keyed-v1", null)
@keyRule("WF_PLAN_KEY", "UPSTREAM_ARRANGEMENT", "PLAN", "YEARLY", 4, "YEARLY", "GAP_ALLOWED", "NONE")
model PlanSpec {}

@doc("Atomic Shot")
@workflowSpec("WF_SHOT", "ATOMIC", "On materialization", "^SHOT-[0-9]{4}$", ["WF_PLAN", "WF_CHAR"], "Position-free", "keyed-v1", "SHOT_SPEC")
@keyRule("WF_SHOT_KEY", "ATOMIC", "SHOT", "GLOBAL", 4, "NEVER", "GAP_ALLOWED", "NONE")
@artifactType("SHOT_SPEC", "PRIMARY", true)
model ShotSpec {
  dialogue: string;
}
`
    const parsed = parseTypeSpecToSchema(tspWithKeyRules)
    expect(parsed.ok).toBe(true)
    expect(parsed.bundle.keyRules).toHaveLength(4)

    const emitted = emitTypeSpecFromSchema(parsed.bundle)
    expect(emitted).toContain('@keyRule("ORG_DEPT"')
    expect(emitted).toContain('@keyRule("WF_SHOT_KEY"')
    const reparsed = parseTypeSpecToSchema(emitted)
    expect(reparsed.ok).toBe(true)
    const byRuleCode = (a: { ruleCode: string }, b: { ruleCode: string }) =>
      a.ruleCode.localeCompare(b.ruleCode)
    expect([...(reparsed.bundle.keyRules ?? [])].sort(byRuleCode)).toEqual(
      [...(parsed.bundle.keyRules ?? [])].sort(byRuleCode),
    )

    // Invalid @keyRule diagnostic check
    const badTsp = `
namespace InvalidKeys.V1;
@keyRule("BAD_ATOMIC_EP", "ATOMIC", "EP", "GLOBAL", 4, "NEVER", "GAP_ALLOWED")
model BadShotKey {}
`
    const badParsed = parseTypeSpecToSchema(badTsp)
    expect(badParsed.ok).toBe(false)
    expect(
      badParsed.diagnostics.some(
        (d) => d.code === 'ATOMIC_POSITIONAL_KEY_POLLUTION',
      ),
    ).toBe(true)

    // End-to-end auto-key allocation inside WorkflowFrameworkService
    const db = await createHeadlessGraphDb({
      database: new SqliteDatabase(':memory:'),
      logger: silentLogger,
    })

    try {
      const imported = await db.workflowFramework.importTypeSpec(tspWithKeyRules, {
        validateDesign: false,
      })
      expect(imported.ok).toBe(true)
      expect(imported.registeredKeyRules?.sort()).toEqual([
        'ORG_DEPT',
        'WF_CHAR_KEY',
        'WF_PLAN_KEY',
        'WF_SHOT_KEY',
      ])

      const master = await db.workflowFramework.createReferenceMaster({
        keyRuleCode: 'WF_CHAR_KEY',
        typeCode: 'CHAR_SPEC',
        payload: { displayName: 'Hero Hana' },
      })
      expect(master.masterCode).toBe('CHAR-0001')
      await db.workflowFramework.approveReferenceMaster(master.masterCode)

      const plan = await db.workflowFramework.createUpstreamPlan({
        keyRuleCode: 'WF_PLAN_KEY',
        title: 'Episode 1 Blueprint',
        totalBudgetMs: 10_000,
        boundMasterIds: [master.masterId],
      })
      expect(plan.planCode).toMatch(/^PLAN-[0-9]{4}-0001$/)

      const item = await db.workflowFramework.addPlanItem({
        planIdOrCode: plan.planId,
        title: 'Opening Line',
        budgetMs: 2_500,
        targetTypeCode: 'SHOT_SPEC',
        draftSpec: { dialogue: 'Ready to launch.' },
      })

      const materialized = await db.workflowFramework.materializePlanItem({
        itemId: item.itemId,
        keyRuleCode: 'WF_SHOT_KEY',
        sealImmediately: true,
      })
      expect(materialized.artifact.contract.lineage_id).toBe('SHOT-0001')
      expect(materialized.artifact.contract.status).toBe('SEALED')

      const exported = await db.workflowFramework.exportTypeSpec({
        namespace: 'KeyedPipeline.V1',
        tableIdentifiers: ['org_departments'],
      })
      expect(exported.tsp).toContain('@keyRule("ORG_DEPT"')
      expect(exported.counts.keyRules).toBe(4)
    } finally {
      await db.dispose()
    }
  })

  test('REST /api/keys/* and MCP key-* tools operate cleanly on PortableGraphNode', async () => {
    const node = await createPortableGraphNode(new SqliteDatabase(':memory:'), {
      databaseLabel: ':memory:',
      logger: silentLogger,
    })

    try {
      // 1) REST POST /api/keys/rules & allocate & verify & stats
      const regRes = await node.fetch(
        new Request('http://localhost/api/keys/rules', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ruleCode: 'API_DOC',
            archetype: 'ATOMIC',
            prefix: 'DOC',
            scope: 'GLOBAL',
            paddingWidth: 4,
            resetPolicy: 'NEVER',
            gapPolicy: 'GAP_ALLOWED',
            targetTable: 'erp_documents',
            targetColumn: 'doc_code',
          }),
        }),
      )
      expect(regRes.status).toBe(200)

      const allocRes = await node.fetch(
        new Request('http://localhost/api/keys/allocate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ruleCode: 'API_DOC',
            idempotencyKey: 'rest-alloc-1',
          }),
        }),
      )
      const allocJson = (await allocRes.json()) as {
        success: boolean
        data: { record: { issuedKey: string }; idempotentReplay: boolean }
      }
      expect(allocRes.status).toBe(200)
      expect(allocJson.data.record.issuedKey).toBe('DOC-0001')

      const verifyRes = await node.fetch(
        new Request('http://localhost/api/keys/verify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key: 'DOC-0001', ruleCode: 'API_DOC' }),
        }),
      )
      const verifyJson = (await verifyRes.json()) as {
        success: boolean
        data: { valid: boolean; registeredInLedger: boolean; status: string }
      }
      expect(verifyRes.status).toBe(200)
      expect(verifyJson.data.valid).toBe(true)
      expect(verifyJson.data.registeredInLedger).toBe(true)
      expect(verifyJson.data.status).toBe('COMMITTED')

      // 2) MCP key-allocate & key-ledger via /mcp
      const callMcp = async (name: string, args: Record<string, unknown>, id: string) => {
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
        const json = (await res.json()) as {
          result?: {
            structuredContent?: unknown
            content?: Array<{ text: string }>
            isError?: boolean
          }
          error?: { message: string }
        }
        expect(json.error).toBeUndefined()
        expect(json.result?.isError).not.toBe(true)
        if (json.result?.structuredContent !== undefined) {
          return json.result.structuredContent
        }
        return JSON.parse(json.result?.content?.[0]?.text ?? '{}') as unknown
      }

      const mcpAllocData = (await callMcp(
        'key-allocate',
        { ruleCode: 'API_DOC', idempotencyKey: 'mcp-alloc-2' },
        'mcp-1',
      )) as { record?: { issuedKey: string } }
      expect(mcpAllocData.record?.issuedKey).toBe('DOC-0002')

      const mcpLedgerData = (await callMcp(
        'key-ledger',
        { ruleCode: 'API_DOC' },
        'mcp-2',
      )) as unknown[]
      expect(Array.isArray(mcpLedgerData)).toBe(true)
      expect(mcpLedgerData).toHaveLength(2)
    } finally {
      await node.dispose()
    }
  })

  test('QuickCaptureDialog shows 자동 채번 button for matching key rule and populates input', async () => {
    const g = globalThis as unknown as { document?: unknown }
    const prevDoc = g.document
    g.document = {
      createElement: (tag: string) => new KeyUiMockElement(tag),
    }

    try {
      const host = new KeyUiMockElement('div')
      const editors = createDefaultFieldEditorRegistry()
      const allocatedCalls: string[] = []
      const fakeClient = {
        mode: 'remote-http',
        async listKeyRules() {
          return [
            {
              ruleCode: 'ERP_DOC',
              archetype: 'ATOMIC',
              prefix: 'DOC',
              scope: 'YEARLY',
              idPattern: '^DOC-[0-9]{4}-[0-9]{4,}$',
              targetTable: 'erp_documents',
              targetColumn: 'doc_code',
            },
          ]
        },
        async allocateKey(input: { ruleCode: string }) {
          allocatedCalls.push(input.ruleCode)
          return {
            issuedKey: 'DOC-2026-0042',
            ruleCode: input.ruleCode,
            sequenceNo: 42,
            idempotentReplay: false,
          }
        },
      } as unknown as IGraphPlatformClient

      const controller = mountQuickCaptureDialog(
        host as unknown as HTMLElement,
        fakeClient,
        editors,
        async () => {},
        () => {},
      )

      const slice: ViewDataSlice = {
        table: {
          id: '1',
          identifier: 'erp_documents',
          description: 'Documents',
          attributeCount: 1,
          nodeCount: 0,
        },
        columns: [
          {
            id: 'c1',
            identifier: 'doc_code',
            name: '문서번호',
            typeIdentifier: 'string',
            isRequired: true,
            config: { role: 'slug' },
          },
        ],
        rows: [],
        relations: [],
        relationTypes: [],
        facets: {},
        activeFacets: {},
        selectedNodeId: null,
        uiAudience: 'user',
      }

      controller.open(slice, 'row')
      await flushUiMicrotasks()

      const issueBtn = host.querySelector('.key-auto-issue-btn')
      expect(issueBtn).not.toBeNull()
      issueBtn?.click()
      await flushUiMicrotasks()

      expect(allocatedCalls).toEqual(['ERP_DOC'])
      const inputs = host.querySelectorAll('input')
      expect(inputs.some((el) => el.value === 'DOC-2026-0042')).toBe(true)

      controller.destroy()
    } finally {
      g.document = prevDoc
    }
  })
})
