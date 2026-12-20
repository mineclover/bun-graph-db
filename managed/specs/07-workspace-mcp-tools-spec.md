---
title: Workspace CRDT MCP Tools Specification (workspace_*)
type: project-spec
owner: mcp-and-workspace
---

# [[WorkspaceMcpToolsSpec]]

[[WorkspaceCrdtSpec]]와 [[McpAndApiSpec]]를 잇는 **후속 구현 정본 명세**입니다. HTTP를 직접 호출하지 않는 MCP 에이전트가 구조화 테이블·행·속성 단위로 계획 예고, 점유, 업데이트, 완료 인계, 중단, CRDT 스냅샷/병합을 수행하도록 `workspace_*` 도구 10종을 정의합니다.

## 1. 역할 경계 (`workspace_*` vs `hub_*`)

| 도구군 | 조율 대상 | 식별자 | 하위 서비스 |
| --- | --- | --- | --- |
| `workspace_*` (본 명세, 신규 예정) | 그래프 DB 테이블·행(`nodeId`)·속성(`properties[]`) | `tableId`, `nodeId`, `planId`, `claimId` | `AgentWorkspaceCrdtService`, `RowConcurrencyService` |
| `hub_*` (구현됨) | 로컬 저장소 파일 경로·디렉터리·앵커 | `space`, `paths[]`, `anchors[]` | `PathOccupancyService`, `PathIndexService` |

두 도구군은 **동일한 `AgentWorkspaceCrdtService`·`WorkspaceEventBus`·`AccessControl`** 을 공유하며 별도 CRDT/락 테이블을 복제하지 않습니다.

### REQ-WMCP-001 — 단일 레지스트리 등록·권한·구조화 오류 매핑

```yaml meta
id: REQ-WMCP-001
ttscReqId: REQ-WMCP-001
status: implemented
refines: REQ-MCP-001
requires: REQ-WS-003
layer: presentation-mcp
authScope: reader | writer | admin (tableIds isolation)
responsibility: workspace_* 10종을 McpToolRegistry 단일 정본에 등록하고 MCP 2026-07-28/2025-11-25 규약(ToolAnnotations, outputSchema, structuredContent) 및 오류 코드를 강제
invariants:
  - 모든 workspace_* 도구는 inputSchema, JSON Schema 2020-12 outputSchema, readOnlyHint/destructiveHint/idempotentHint ToolAnnotations를 포함한다
  - agentId 생략 시 audience.id를 사용하고 둘 다 없으면 "mcp-agent"로 해석한다 (hub_* resolveHubAgentId 패턴과 동일)
  - 권한은 reader(조회 3종) / writer(생명주기 6종) / writer 또는 admin(crdt_merge)으로 분류하고 tableIds 스코프 외부 접근은 존재 여부를 노출하지 않고 거부한다
  - 도메인 오류는 MCP tool error payload 내 구조화 code로 보존한다 (WORKSPACE_CLAIM_CONFLICT, WORKSPACE_CLAIM_NOT_OWNED, WORKSPACE_CLAIM_NOT_FOUND, CONCURRENCY_CONFLICT, VALIDATION_ERROR)
  - 메트릭 전용 workspace_mcp_tool_* 카운터는 후속 확장으로 유지한다
```

**구현 위치 (`a40b74e`)**:

- `src/application/services/McpToolRegistry.ts`: `hub_context` 직후 `workspace_*` 10종 정의 추가.
- `src/mcp/http-server/McpRootToolHandlers.ts`: `McpWorkspaceServices` 주입 및 `handleWorkspaceTool` 디스패치 추가.
- `src/application/security/AccessControl.ts`: `workspace_*` 도구별 `read`/`write` 액션 및 `tableId` 리소스 스코프 매핑.
- `src/mcp/stdio/McpStdioServer.ts` · `src/infrastructure/container/RuntimeSurfaceFactory.ts`: 루트 HTTP MCP 및 Stdio MCP 양쪽에서 동일한 `AgentWorkspaceCrdtService` 인스턴스 연결.

### REQ-WMCP-002 — 조회 도구 3종 (`reader`)

```yaml meta
id: REQ-WMCP-002
ttscReqId: REQ-WMCP-002
status: implemented
requires: REQ-WMCP-001
layer: presentation-mcp
authScope: reader (tableIds isolation)
responsibility: 에이전트가 쓰기 전후로 예고·점유·완료 인계·CRDT 스냅샷을 읽기 전용으로 조회하는 MCP 도구 3종 제공
invariants:
  - 3종 모두 readOnlyHint=true, destructiveHint=false, idempotentHint=true를 선언한다
```

| 도구명 | 필수 입력 | 선택 입력 | 반환 `structuredContent` | 대응 서비스/REST |
| --- | --- | --- | --- | --- |
| `workspace_context` | `tableId` | `nodeId`, `property`, `handoffLimit` | `WorkspaceContextReport` (`lamportClock`, `activeClaims`, `plannedIntents`, `recentHandoffs`, `mergedRegisters`, `conflicts`) | `inspectContext()` / `GET /api/workspace/context` |
| `workspace_claims` | — | `tableId`, `nodeId`, `includeReleased`, `limit` | `{ claims: WorkspaceClaimRecord[] }` | `listClaims()` / `GET /api/workspace/claims` |
| `workspace_crdt_snapshot` | — | `tableId` | `CrdtSnapshot` (`schemaVersion: "bgdb-workspace-crdt/v2"`, `lamportClock`, `registers`) | `exportCrdtSnapshot()` / `GET /api/workspace/crdt/snapshot` |

### REQ-WMCP-003 — 생명주기 쓰기 도구 6종 (`writer`)

```yaml meta
id: REQ-WMCP-003
ttscReqId: REQ-WMCP-003
status: implemented
requires: REQ-WMCP-001
layer: presentation-mcp
authScope: writer (tableIds isolation)
responsibility: 계획 예고부터 속성 점유·연장·업데이트·완료 인계·중단까지 에이전트 작업 공간 전체 생명주기를 MCP 도구 6종으로 제공
invariants:
  - 모든 쓰기 성공 시 WorkspaceEventBus에 이벤트를 전파해 /api/workspace/events 및 /studio/occupancy에 즉시 반영한다
  - workspace_claim은 겹치는 활성 점유 존재 시 WORKSPACE_CLAIM_CONFLICT와 함께 holderAgentId, holderPlanId, overlappingProperties, holderNotice, expiresAt를 반환한다
  - workspace_complete는 handoffSummary를 필수로 요구하여 인계 문맥 없는 점유 종료를 막는다
```

| 도구명 | 필수 입력 | 선택 입력 | Hints (`R/D/I`) | 대응 서비스/REST |
| --- | --- | --- | :---: | --- |
| `workspace_plan` | `tableId`, `nodeId`, `planId` | `agentId`, `properties[]`, `notice`, `metadata`, `ttlMs` | `F/F/T` | `announcePlan()` / `POST /api/workspace/plan` |
| `workspace_claim` | `tableId`, `nodeId`, `planId` | `claimId`, `agentId`, `properties[]`, `ttlMs`, `notice`, `metadata` | `F/F/F` | `claimWorkspace()` / `POST /api/workspace/claim` |
| `workspace_heartbeat` | `claimId` | `agentId`, `ttlMs` | `F/F/T` | `heartbeatClaim()` / `POST /api/workspace/heartbeat` |
| `workspace_update` | `claimId` | `agentId`, `notice`, `metadata`, `expectedVersion`, `op`, `commitRevision`, `ttlMs` | `F/F/F` | `updateWorkspace()` / `POST /api/workspace/update` |
| `workspace_complete` | `claimId`, `handoffSummary` | `agentId`, `notice`, `updatedProperties[]`, `metadata`, `expectedVersion`, `commitRevision` | `F/F/F` | `completeWorkspace()` / `POST /api/workspace/complete` |
| `workspace_abort` | `claimId` | `agentId`, `reason` | `F/T/F` | `abortWorkspace()` / `POST /api/workspace/abort` |

*(Hints 표기: `R`=readOnlyHint, `D`=destructiveHint, `I`=idempotentHint)*

### REQ-WMCP-004 — CRDT 상태 병합 도구 1종 (`workspace_crdt_merge`)

```yaml meta
id: REQ-WMCP-004
ttscReqId: REQ-WMCP-004
status: implemented
requires: REQ-WMCP-001
layer: presentation-mcp
authScope: writer | admin (tableIds isolation per register)
responsibility: 외부 레플리카/오프라인 세션이 생성한 bgdb-workspace-crdt/v2 스냅샷을 멱등 병합
invariants:
  - registers 내 모든 tableId가 호출자의 tableIds 허용 범위 안인지 검사하고 하나라도 벗어나면 병합 전에 전체 거부한다
  - schemaVersion이 bgdb-workspace-crdt/v2가 아니거나 lamport skew 상한을 초과하면 VALIDATION_ERROR로 거부한다
  - 동일 스냅샷 재전송 시 applied=0으로 멱등 동작한다 (idempotentHint=true)
```

| 도구명 | 필수 입력 | 반환 `structuredContent` | 대응 서비스/REST |
| --- | --- | --- | --- |
| `workspace_crdt_merge` | `schemaVersion`, `lamportClock`, `exportedAt`, `registers[]` | `CrdtMergeResult` (`received`, `applied`, `skippedOlderOrEqual`, `lamportClock`) | `mergeCrdtSnapshot()` / `POST /api/workspace/crdt/merge` |

### REQ-WMCP-005 — 검증·수용 기준 및 완료 게이트

```yaml meta
id: REQ-WMCP-005
ttscReqId: REQ-WMCP-005
status: implemented
requires: REQ-WMCP-002, REQ-WMCP-003, REQ-WMCP-004
layer: verification
responsibility: MCP 규약 적합성, 권한 격리, 비중복 공존·중복 409, CRDT 법칙, Stdio/HTTP 일관성 검증
invariants:
  - pnpm run check:mcp-spec가 신규 10종 모두에서 ToolAnnotations/outputSchema/structuredContent 누락 0건으로 통과한다
  - reader 토큰으로 쓰기 7종 호출 시 거부되고, 타 tableId 스코프 접근은 거부된다
  - Stdio MCP와 HTTP /mcp가 동일 입력에 동일한 structuredContent 및 오류 코드를 반환한다
```

**검증 테스트 (`a40b74e`)**:

- `tests/unit/workspace-mcp-tools.test.ts`: 10종 왕복(`plan` → 비중복 `claim` 공존 → 중복 `claim` `WORKSPACE_CLAIM_CONFLICT` → `heartbeat` → `update` → `complete` 인계 조회 → `abort` 묘비 → `crdt_snapshot`/`crdt_merge` 멱등·교환·결합), `tableIds` 권한 격리, `StandaloneServer` `/mcp` 및 Stdio 통합 확인.
- `tests/unit/mcp-spec-conformance.test.ts`: 신규 10종 자동 포함 검증.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:19
- [[WorkspaceCrdtSpec]] → managed/specs/06-workspace-crdt-spec.md:111
