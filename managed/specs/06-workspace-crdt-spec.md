---
title: Agent Workspace CRDT v2, Property-Scoped Occupancy, and Event Stream Specification
type: project-spec
owner: workspace-and-concurrency
---

# [[WorkspaceCrdtSpec]]

[[ProductIntent]]의 다중 에이전트 협업 워크스페이스(행/속성 단위 예고·점유·인계·CRDT 동기화) 및 실시간 보드·SSE 계약을 정의합니다. 파일 경로 기반 조율(`hub_*`)은 `docs/architecture/agent-hub-design.md`가 소유하며 본 명세의 `AgentWorkspaceCrdtService`와 `RowConcurrencyService`를 공유합니다.

### REQ-WS-001 — Plan-keyed CRDT v2 인식 계층 (`bgdb-workspace-crdt/v2`)

```yaml meta
id: REQ-WS-001
ttscReqId: REQ-WS-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-CORE-001
layer: application
responsibility: 비차단 변경 예고(planned)·진행(claimed/updating)·완료 인계(completed)·취소 묘비(aborted)를 plan-keyed LWW-Element-Map 및 Lamport 논리 시계로 병합
invariants:
  - 모든 인식 레지스터의 기본 키는 (table_id, node_id, agent_id, plan_id)이다
  - compareCrdtVersions 합류는 교환법칙·결합법칙·멱등성을 만족하며 높은 lamport 묘비(deleted=true)는 낮은 lamport 활성 쓰기를 이긴다
  - 병합 시 원격 lamport가 DEFAULT_MAX_MERGE_LAMPORT_SKEW(2^32) 이상 앞서면 시계 중독(clock poisoning)으로 거부한다
  - 스냅샷 직렬화 스키마 버전은 bgdb-workspace-crdt/v2이다
bindings:
  - id: BIND-WS-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/AgentWorkspaceCrdtService.ts#AgentWorkspaceCrdtService:class
  - id: BIND-WS-002
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/AgentWorkspaceCrdtService.ts#compareCrdtVersions:function
```

`AgentWorkspaceCrdtService`는 `agent_crdt_clock`, `agent_crdt_intents`, `agent_workspace_claims` 테이블을 추가 DDL로 관리하며 기존 `nodes` 스키마를 변경하지 않습니다. 외부 런타임 의존성 없이 Node 26 `node:sqlite`, `sql.js`, Cloudflare Durable Objects SQLite에서 동일하게 동작합니다.

### REQ-WS-002 — 속성 단위 점유·업데이트·인계 생명주기 및 행 락 위임

```yaml meta
id: REQ-WS-002
ttscReqId: REQ-WS-002
status: implemented
requires: REQ-WS-001
layer: application
responsibility: 속성 슬라이스/와일드카드(*) 점유, 비중복 속성 공존, 중복 409 차단, 행 CAS 리비전 연동, 완료 인계(handoffSummary) 영속화
invariants:
  - 비중복 속성 집합의 동시 점유는 허용하고 교집합 또는 * 점유는 WORKSPACE_CLAIM_CONFLICT(409)로 거부한다
  - * 전체 행 점유는 RowConcurrencyService 행 락을 원자적으로 획득·연장·해제한다
  - completeWorkspace는 활성 점유를 해제하는 동시에 updatedProperties·resultingVersion·handoffSummary를 후속 에이전트용 컨텍스트로 남긴다
  - 비소유자 또는 만료 점유의 update/heartbeat/complete/abort는 WORKSPACE_CLAIM_NOT_OWNED(409)로 거부한다
bindings:
  - id: BIND-WS-003
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/RowConcurrencyService.ts#RowConcurrencyService:class
  - id: BIND-WS-004
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/AgentWorkspaceCrdtService.ts#WorkspaceClaimOccupancyInspector:class
```

`RowConcurrencyService`는 `node_revisions`(CAS), `node_locks`(TTL 리스), `node_change_log`(단조 시퀀스)를 담당하며, `WorkspaceClaimOccupancyInspector`는 쓰기 가드(`OccupancyPolicy`)에 동일한 점유 판정을 노출합니다.

### REQ-WS-003 — 워크스페이스 REST·보드·SSE 및 `/studio/occupancy` 표면

```yaml meta
id: REQ-WS-003
ttscReqId: REQ-WS-003
status: implemented
requires: REQ-WS-002
layer: presentation-http
endpoint: /api/workspace/*, /api/workspace/board, /api/workspace/board/rows, /api/workspace/events, /studio/occupancy
authScope: reader | writer | admin (tableIds isolation)
responsibility: 워크스페이스 생명주기·CRDT 동기화 REST API, 페이지네이션 보드 스냅샷, SSE 이벤트 스트림 제공
invariants:
  - /api/workspace/context, /claims, /crdt/snapshot은 읽기(reader) 범위이고 /plan, /claim, /heartbeat, /update, /complete, /abort, /crdt/merge는 쓰기(writer) 범위다
  - /api/workspace/events는 slow_consumer(큐 초과)·abort 사유를 메트릭으로 기록하고 종료한다
bindings:
  - id: BIND-WS-005
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/http/routes/WorkspaceRoutes.ts#handleWorkspaceRoute:function
  - id: BIND-WS-006
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/http/routes/WorkspaceBoardRoutes.ts#handleWorkspaceBoardRoute:function
  - id: BIND-WS-007
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/http/routes/WorkspaceEventStream.ts#handleWorkspaceEventStream:function
```

`handleWorkspaceRoute`는 10개 REST 엔드포인트(`GET /context`, `GET /claims`, `GET /crdt/snapshot`, `POST /plan`, `/claim`, `/heartbeat`, `/update`, `/complete`, `/abort`, `/crdt/merge`)를 노출하며 `WorkspaceBoardService`·`WorkspaceEventStream`과 함께 `/studio/occupancy` 실시간 보드를 구동합니다.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:18
- [[WorkspaceMcpToolsSpec]] → managed/specs/07-workspace-mcp-tools-spec.md:9
- [[WorkspaceVisualizerQaSpec]] → managed/specs/08-workspace-visualizer-qa-spec.md:9

### Implemented By

- AgentWorkspaceCrdtService (REQ-WS-001) → src/application/services/AgentWorkspaceCrdtService.ts:706
- compareCrdtVersions (REQ-WS-001) → src/application/services/AgentWorkspaceCrdtService.ts:579
- RowConcurrencyService (REQ-WS-002) → src/application/services/RowConcurrencyService.ts:292
- WorkspaceClaimOccupancyInspector (REQ-WS-002) → src/application/services/AgentWorkspaceCrdtService.ts:1889
- handleWorkspaceRoute (REQ-WS-003) → src/presentation/http/routes/WorkspaceRoutes.ts:218
- handleWorkspaceBoardRoute (REQ-WS-003) → src/presentation/http/routes/WorkspaceBoardRoutes.ts:41
- handleWorkspaceEventStream (REQ-WS-003) → src/presentation/http/routes/WorkspaceEventStream.ts:79
