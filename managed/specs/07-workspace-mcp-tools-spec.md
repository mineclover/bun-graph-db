---
title: Workspace CRDT and Agent Hub MCP Tools Specification (workspace_*, hub_*)
type: project-spec
owner: mcp-and-workspace
---

# [[WorkspaceMcpToolsSpec]]

[[WorkspaceCrdtSpec]], [[AgentHubOccupancySpec]], [[McpAndApiSpec]]를 잇는 MCP 도구 명세입니다. HTTP를 직접 호출하지 않는 MCP 에이전트가 구조화 테이블·행·속성 단위로 계획 예고, 점유, 업데이트, 완료 인계, 중단, CRDT 스냅샷/병합을 수행하도록 `workspace_*` 도구 10종을 정의하고, `hub_*` 도구 8종과 함께 점유 프로토콜 v1의 펜싱 토큰(`leaseTokens`/`leaseToken`/`epoch`)과 신원 바인딩을 적용합니다.

## 1. 역할 경계 (`workspace_*` vs `hub_*`)

| 도구군 | 조율 대상 | 식별자 | 하위 서비스 |
| --- | --- | --- | --- |
| `workspace_*` (본 명세, 구현됨) | 그래프 DB 테이블·행(`nodeId`)·속성(`properties[]`) | `tableId`, `nodeId`, `planId`, `claimId` | `AgentWorkspaceCrdtService`, `RowConcurrencyService` |
| `hub_*` (구현됨) | 로컬 저장소 파일 경로·디렉터리·앵커 | `space`, `paths[]`, `anchors[]` | `PathOccupancyService`, `PathIndexService` |

두 도구군은 **동일한 `AgentWorkspaceCrdtService`·`WorkspaceEventBus`·`AccessControl`** 을 공유하며 별도 CRDT/락 테이블을 복제하지 않습니다. `A4` 결정에 따라 `occupancy_*` 도구 네임스페이스는 신설하지 않고 기존 `hub_*` 8종과 `workspace_*` 10종을 제자리에서 확장합니다.

### REQ-WMCP-001 — 단일 레지스트리 등록·권한·신원·구조화 오류 매핑

```yaml meta
id: REQ-WMCP-001
ttscReqId: REQ-WMCP-001
status: implemented
refines: REQ-MCP-001
requires: REQ-WS-003
layer: presentation-mcp
authScope: reader | writer | admin (tableIds isolation)
responsibility: workspace_* 10종을 McpToolRegistry 단일 정본에 등록하고 MCP 2026-07-28/2025-11-25 규약(ToolAnnotations, outputSchema, structuredContent), 신원 바인딩, 펜싱 토큰, 구조화 오류 코드를 강제
invariants:
  - 모든 workspace_* 도구는 inputSchema, JSON Schema 2020-12 outputSchema, readOnlyHint/destructiveHint/idempotentHint ToolAnnotations를 포함한다
  - 인증 모드에서 agentId를 생략하면 AccessControl.resolveDefaultAgentId가 선택한 주체 기본값을 사용하며 "mcp-agent"로 대체하지 않는다. 권한 없는 agentId는 도구 결과 isError true와 code AGENT_ID_FORBIDDEN(details agentId·subjectId)으로 거부하고 SecurityAuditLog에 기록한다. 인증이 꺼진 로컬 개발 모드에서만 요청 agentId를 그대로 받고 agentId와 주체 id가 모두 없을 때 "mcp-agent"로 폴백한다
  - 권한은 reader(조회 3종) / writer(생명주기 6종) / writer 또는 admin(crdt_merge)으로 분류하고 tableIds 스코프 외부 접근은 존재 여부를 노출하지 않고 거부한다
  - 도메인 오류는 MCP tool error payload 내 구조화 code로 보존한다 (WORKSPACE_CLAIM_CONFLICT, WORKSPACE_CLAIM_NOT_OWNED, WORKSPACE_CLAIM_NOT_FOUND, CONCURRENCY_CONFLICT, VALIDATION_ERROR, LEASE_TOKEN_INVALID, LEASE_REQUIRED, AGENT_ID_FORBIDDEN)
  - 토큰 오류는 JSON-RPC 프로토콜 오류가 아니라 도구 결과의 구조화 오류로 돌려준다. LEASE_TOKEN_INVALID는 details.reason에 unknown, expired, inactive, superseded, owner_mismatch 중 하나를 싣고, 토큰 커버리지 부족은 LEASE_REQUIRED, 토큰 문법 오류는 VALIDATION_ERROR, 인증 주체의 agentId 사칭은 AGENT_ID_FORBIDDEN이다
  - handleWorkspaceTool은 선택 주입된 workspaceServices.metrics에 도구 이름·성공/오류 결과·지연 시간을 보고한다(recordWorkspaceMcpToolInvocation 또는 recordWorkspaceMcpToolCall·recordWorkspaceMcpToolDuration). MetricsRegistry의 기본 Prometheus 노출은 hub_*용 bun_graph_db_hub_mcp_tool_calls_total·bun_graph_db_hub_mcp_tool_duration_ms에 연결되어 있다
```

**구현 위치**:

- `src/application/services/McpToolRegistry.ts`: `hub_*` 8종과 `workspace_*` 10종을 단일 정본에 등록하고 점유 프로토콜 v1 펜싱 입력 필드(`leaseTokens`/`leaseToken`/`epoch`)를 포함.
- `src/mcp/http-server/McpRootToolHandlers.ts`: `McpHubServices`·`McpWorkspaceServices` 주입, `handleHubTool`/`handleWorkspaceTool` 디스패치, `AGENT_ID_FORBIDDEN`·`LEASE_TOKEN_INVALID`·`LEASE_REQUIRED` 구조화 오류 매핑, 선택 메트릭 보고.
- `src/mcp/http-server/aspects/McpToolExecutionAspect.ts`: 도구 실행 오류를 `isError: true`와 구조화 `code`·`details`·`conflicts`로 변환하고 토큰 문법 오류를 `VALIDATION_ERROR`로 매핑.
- `src/application/security/AccessControl.ts`: `agentIds`·`allowSessionAgents` 기반 `agentId` 바인딩과 `workspace_*`/`hub_*` 도구별 `read`/`write` 액션·`tableId` 리소스 스코프 매핑.
- `src/mcp/stdio/McpStdioServer.ts` · `src/infrastructure/container/RuntimeSurfaceFactory.ts`: 루트 HTTP MCP 및 Stdio MCP 양쪽에서 동일한 `AgentWorkspaceCrdtService`·`PathOccupancyService`·`LeaseStore` 연결.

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
  - 조회 도구는 leaseTokens·leaseToken·epoch 입력을 받지 않고 claim 레코드 출력에 epoch와 leaseToken을 포함한다
```

| 도구명 | 필수 입력 | 선택 입력 | 반환 `structuredContent` | 대응 서비스/REST |
| --- | --- | --- | --- | --- |
| `workspace_context` | `tableId` | `nodeId`, `property`, `handoffLimit` | `WorkspaceContextReport` (`lamportClock`, `activeClaims`, `plannedIntents`, `recentHandoffs`, `mergedRegisters`, `conflicts`; claim 레코드에 `epoch`·`leaseToken` 포함) | `inspectContext()` / `GET /api/workspace/context` |
| `workspace_claims` | — | `tableId`, `nodeId`, `includeReleased`, `limit` | `{ claims: WorkspaceClaimRecord[] }` (각 claim에 `epoch`·`leaseToken` 포함) | `listClaims()` / `GET /api/workspace/claims` |
| `workspace_crdt_snapshot` | — | `tableId` | `CrdtSnapshot` (`schemaVersion: "bgdb-workspace-crdt/v2"`, `lamportClock`, `registers`) | `exportCrdtSnapshot()` / `GET /api/workspace/crdt/snapshot` |

### REQ-WMCP-003 — 생명주기 쓰기 도구 6종 (`writer`)

```yaml meta
id: REQ-WMCP-003
ttscReqId: REQ-WMCP-003
status: implemented
requires: REQ-WMCP-001
layer: presentation-mcp
authScope: writer (tableIds isolation)
responsibility: 계획 예고부터 속성 점유·연장·업데이트·완료 인계·중단까지 에이전트 작업 공간 전체 생명주기를 MCP 도구 6종과 점유 프로토콜 v1 펜싱 입력으로 제공
invariants:
  - 모든 쓰기 성공 시 WorkspaceEventBus에 이벤트를 전파해 /api/workspace/events 및 /studio/occupancy에 즉시 반영한다
  - workspace_claim은 겹치는 활성 점유 존재 시 WORKSPACE_CLAIM_CONFLICT와 함께 holderAgentId, holderPlanId, overlappingProperties, holderNotice, expiresAt를 반환한다
  - workspace_complete는 handoffSummary를 필수로 요구하여 인계 문맥 없는 점유 종료를 막는다
  - 쓰기·수명주기 도구(workspace_claim·workspace_heartbeat·workspace_update·workspace_complete·workspace_abort)는 선택 입력 leaseTokens(구조 객체 { claimId, epoch } 또는 "<claimId>:<epoch>" 와이어 문자열), 단수 leaseToken, 선택 epoch을 받는다. required 필드는 유지되어 claimId만 보내는 기존 수명주기 호출(Q11 전환 호환)도 허용된다
  - 응답은 epoch와 leaseToken을 유지·반환하고 workspace_claim은 claim 레코드와 최상위 결과에 claimId·epoch·leaseToken을 싣는다
  - 무효·만료·비활성·대체·소유 불일치 토큰은 details.reason을 포함한 LEASE_TOKEN_INVALID, 토큰 커버리지 부족은 LEASE_REQUIRED로 거부한다
```

| 도구명 | 필수 입력 | 선택 입력 | Hints (`R/D/I`) | 반환 `structuredContent` | 대응 서비스/REST |
| --- | --- | --- | :---: | --- | --- |
| `workspace_plan` | `tableId`, `nodeId`, `planId` | `agentId`, `properties[]`, `notice`, `metadata`, `ttlMs` | `F/F/T` | `CrdtRegisterRecord` (계획 인식 레지스터) | `announcePlan()` / `POST /api/workspace/plan` |
| `workspace_claim` | `tableId`, `nodeId`, `planId` | `claimId`, `agentId`, `properties[]`, `ttlMs`, `notice`, `metadata`, `leaseTokens[]`, `leaseToken`, `epoch` | `F/F/F` | `ClaimWorkspaceResult` (`claim`, `claimId`, `epoch`, `leaseToken`, `lamportClock`, `rowLockAcquired`, `overlappingPlans`; `claim`에 `epoch`·`leaseToken` 포함) | `claimWorkspace()` / `POST /api/workspace/claim` |
| `workspace_heartbeat` | `claimId` | `agentId`, `ttlMs`, `leaseTokens[]`, `leaseToken`, `epoch` | `F/F/T` | `WorkspaceClaimRecord` (`claimId`, `epoch`, `leaseToken` 포함) | `heartbeatClaim()` / `POST /api/workspace/heartbeat` |
| `workspace_update` | `claimId` | `agentId`, `notice`, `metadata`, `expectedVersion`, `op`, `commitRevision`, `ttlMs`, `leaseTokens[]`, `leaseToken`, `epoch` | `F/F/F` | `{ claim, claimId, epoch, leaseToken, version, seq, lamportClock, occupancy }` | `updateWorkspace()` / `POST /api/workspace/update` |
| `workspace_complete` | `claimId`, `handoffSummary` | `agentId`, `notice`, `updatedProperties[]`, `metadata`, `expectedVersion`, `commitRevision`, `leaseTokens[]`, `leaseToken`, `epoch` | `F/F/F` | `{ claim, claimId, epoch, leaseToken, version, seq, lamportClock, rowLockReleased, occupancy }` | `completeWorkspace()` / `POST /api/workspace/complete` |
| `workspace_abort` | `claimId` | `agentId`, `reason`, `leaseTokens[]`, `leaseToken`, `epoch` | `F/T/F` | `{ claim, claimId, epoch, leaseToken, lamportClock, rowLockReleased }` | `abortWorkspace()` / `POST /api/workspace/abort` |

*(Hints 표기: `R`=readOnlyHint, `D`=destructiveHint, `I`=idempotentHint. `leaseTokens`/`leaseToken`/`epoch`는 선택 입력이며 `claimId`만 보내는 기존 수명주기 호출은 `Q11` 전환 기간 호환으로 유지됩니다.)*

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
requires:
  - REQ-WMCP-002
  - REQ-WMCP-003
  - REQ-WMCP-004
layer: verification
responsibility: MCP 규약 적합성, 권한 격리, 신원·펜싱 토큰, 비중복 공존·중복 409, CRDT 법칙, Stdio/HTTP 일관성 검증
invariants:
  - pnpm run check:mcp-spec가 workspace_* 10종과 hub_* 8종 모두에서 ToolAnnotations/outputSchema/structuredContent 누락 0건으로 통과한다
  - reader 토큰으로 쓰기 7종 호출 시 거부되고, 타 tableId 스코프 접근은 거부된다
  - Stdio MCP와 HTTP /mcp가 동일 입력에 동일한 structuredContent 및 오류 코드를 반환한다
```

**검증 테스트**:

- `tests/unit/workspace-mcp-tools.test.ts`: 10종 왕복(`plan` → 비중복 `claim` 공존 → 중복 `claim` `WORKSPACE_CLAIM_CONFLICT` → `heartbeat` → `update` → `complete` 인계 조회 → `abort` 묘비 → `crdt_snapshot`/`crdt_merge` 멱등·교환·결합), `tableIds` 권한 격리, `StandaloneServer` `/mcp` 및 Stdio 통합 확인.
- `tests/unit/occupancy-mcp-tools.test.ts`: `hub_*` 8종·`workspace_*` 10종 등록과 `occupancy_*` 0건(`A4`), 구조·와이어 토큰 펜싱, `LEASE_TOKEN_INVALID`/`LEASE_REQUIRED`/`VALIDATION_ERROR`/`AGENT_ID_FORBIDDEN` 구조화 오류, 인증 모드 신원 바인딩 확인.
- `tests/unit/mcp-spec-conformance.test.ts`: `workspace_*`·`hub_*` 도구 자동 포함 검증.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:19
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11
- [[AgentHubOccupancySpec]] → managed/specs/09-agent-hub-and-occupancy-v1-spec.md:9

