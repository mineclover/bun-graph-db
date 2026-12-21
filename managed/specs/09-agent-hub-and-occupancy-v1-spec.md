---
title: Agent Hub Path Occupancy and Occupancy Protocol v1 Specification
type: project-spec
owner: agent-hub-and-occupancy
---

# [[AgentHubOccupancySpec]]

[[ProductIntent]]의 다중 에이전트 경로·행 조율 계층과 점유 프로토콜 v1 계약(`docs/architecture/occupancy-protocol.md`)을 정의합니다. `WP0`~`WP9`가 구현되어 있으며, 저장소 행·속성 협업 표면은 [[WorkspaceCrdtSpec]], MCP 도구는 [[WorkspaceMcpToolsSpec]], 뷰어·QA 정렬은 [[WorkspaceVisualizerQaSpec]]이 공유합니다. 설계 배경은 `docs/architecture/agent-hub-design.md`를 따릅니다.

### REQ-HUB-001 — 통합 Scope 코어와 leases 저장소 (`WP0`–`WP3`, `v15`/`v17`)

```yaml meta
id: REQ-HUB-001
ttscReqId: REQ-HUB-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-CORE-001
layer: application
responsibility: 정규 Scope 정규화·겹침·커버 판정과 통합 leases 저장소로 표 행·셀·표 락 및 허브 경로·디렉터리·앵커 점유를 단일 모델로 관리
invariants:
  - Scope는 정본 space 키, 경로 세그먼트 배열, depth(self·subtree), facets(문자열 배열 또는 "*")로 정규화하며 subtree는 항상 facets "*"를 가진다
  - 겹침 판정은 normalizeScope와 overlaps 단일 술어만 사용하고, 커버리지는 overlaps와 분리된 covers로 판정한다
  - 같은 주체(subjectId·agentId)의 점유 겹침은 위반이 아니며, 락의 정규 Scope는 항상 subtree와 "*"다
  - 다중 Scope 쓰기·점유·락 획득은 all-or-nothing으로 원자적이며, 하나라도 겹치면 아무것도 얻거나 쓰지 않는다
  - 모든 claim과 lock은 통합 leases 테이블에 저장하고 신규 쓰기는 leases에만 기록한다
  - 표 id·identifier 별칭은 경계에서 TableKeyResolver로 정본 space 키로 치환하며 별칭을 저장하거나 비교하지 않는다
  - 점유 프로토콜 코어는 node:* 의존성 없이 Node 26, 브라우저 WASM, Cloudflare Durable Objects SQLite에서 동일하게 동작한다
bindings:
  - id: BIND-HUB-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/occupancy/core/Scope.ts#normalizeScope:function
  - id: BIND-HUB-002
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/occupancy/core/Scope.ts#overlaps:function
  - id: BIND-HUB-003
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/occupancy/store/LeaseStore.ts#LeaseStore:class
```

`Scope`는 공간 루트 기준 상대 경로(`[]`가 루트)와 관심 패싯을 하나의 자원 주소로 표현하며, `normalizeScope`가 빈 세그먼트·`.`·`..`·`/`·NUL과 빈 패싯·중복 패싯을 정규화·거부하고 `overlaps`가 같은 공간의 같은 경로 패싯 교집합, `subtree` 접두사 포함 관계, 아직 없는 자손 경로까지 단일 규칙으로 판정합니다. 표 어댑터는 `rows` 패싯과 표 락(`path: []` `subtree` `"*"`), 폴더·앵커 어댑터는 파일 `content`·`meta`·앵커 패싯과 디렉터리 `children` 패싯을 사용합니다.

`WP0` 표 키 정본화, `WP1` 프로토콜 명세 확정, `WP2` 포터블 `Scope` 코어, `WP3` 통합 lease 저장소가 구현되어 있습니다. 마이그레이션 `v15`(`unified-lease-store`)가 통합 `leases` 스키마와 `lease_epoch_state`를 만들고, 마이그레이션 `v17`(`retire-legacy-occupancy-tables`)이 pre-`v15` 레거시 행을 `leases`로 일방향 이관한 뒤 레거시 `agent_workspace_claims`·`node_locks` 테이블을 드롭합니다. `TableKeyResolver`가 표 식별자 별칭을 정본 키로 바꾸며, 경로 조회·이동·덮어쓰기 정리 SQL은 별칭 목록에 의존하지 않습니다.

### REQ-HUB-002 — 단조 `epoch` 펜싱과 `X-Lease-Token` 검증 (`WP4`)

```yaml meta
id: REQ-HUB-002
ttscReqId: REQ-HUB-002
status: implemented
requires: REQ-HUB-001
layer: application
responsibility: 영속 단조 epoch와 claimId+epoch 펜싱 토큰의 문법·소유·유효성·커버리지 검증을 모든 쓰기·수명주기 경로에 적용
invariants:
  - lease 토큰은 "<claimId>:<epoch>" 와이어 형식이며 claimId는 [A-Za-z0-9_-]+, epoch는 양의 안전 정수다
  - epoch는 권위 저장소당 단일 전역 카운터(lease_epoch_state)에서 영속 발급하며 재시작·정리 후에도 줄어들거나 재사용되지 않는다
  - 같은 grant의 heartbeat·updating 전이·메타데이터 갱신은 claimId와 epoch를 유지하고, 같은 주체의 재점유는 새 claimId와 더 큰 epoch로 기존 grant를 대체한다
  - X-Lease-Token 헤더(반복 또는 쉼표 구분)와 본문 leaseTokens·leaseToken·epoch은 합집합으로 검증하며 토큰은 (subjectId, agentId, scope, expiresAt)에 묶인다
  - 무효·만료·비활성·대체·소유 불일치 토큰은 advisory 모드에서도 details.reason(unknown·expired·inactive·superseded·owner_mismatch)과 함께 409 LEASE_TOKEN_INVALID로 거부한다
  - 유효하지만 요청 쓰기 Scope를 덮지 못하는 토큰은 409 LEASE_REQUIRED로 거부하고, 토큰 문법 오류는 400 VALIDATION_ERROR로 거부한다
  - Q11 전환 기간에는 claimId만 보내는 수명주기 호출을 허용하고 응답에 epoch와 leaseToken을 실어 주며, lease 없이 허용된 쓰기는 agentId 겹침 판정으로 처리한다
bindings:
  - id: BIND-HUB-004
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/occupancy/store/FencingToken.ts#parseLeaseToken:function
  - id: BIND-HUB-005
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/occupancy/store/FencingToken.ts#verifyLeaseTokenRecord:function
```

`parseLeaseToken`은 `<claimId>:<epoch>` 와이어 문자열과 구조 객체 `{ claimId, epoch }`를 검증하고, `verifyLeaseTokenRecord`는 영속 grant의 epoch·상태·만료·소유 주체·agentId를 대조해 실패 사유를 `unknown`, `expired`, `inactive`, `superseded`, `owner_mismatch`로 구분합니다. 검증은 쓰기·수명주기 트랜잭션 안에서 다시 수행하고, `OccupancyPolicy`·`NodeWriteOccupancyGuard`·워크스페이스/허브 서비스가 같은 규칙을 따릅니다. `enforce` 모드에서는 `requireLease: true` 공간의 lease 없는 쓰기를 `LEASE_REQUIRED`로 거부하고, 남의 점유와 겹치는 직접 쓰기는 `OCCUPANCY_VIOLATION`으로 차단하며, `advisory` 모드의 남의 점유 겹침은 경고(`warned`)로 남깁니다.

### REQ-HUB-003 — 에이전트 허브 경로 색인·폴더/앵커 점유 어댑터·미러·훅 (`WP8`)

```yaml meta
id: REQ-HUB-003
ttscReqId: REQ-HUB-003
status: implemented
requires: REQ-HUB-001
layer: application-and-hooks
responsibility: 경로 색인·미러 감시·폴더/문서 앵커 점유 판정과 Claude Code·Git 훅 강제 지점을 점유 프로토콜 v1 계약 위에 제공
invariants:
  - 허브 공간은 표 하나와 정본 space 키로 대응하고 경로 노드는 공간 루트 기준 정규 상대 경로와 parentOf 관계로 색인한다
  - 존재하지 않는 경로의 lease는 pending 노드로 보존하며 파일 시스템에 경로를 만들지 않는다
  - 이동 쓰기 Scope는 출발 subtree와 양쪽 부모 children을 포함하고, 대상이 이미 있거나 pending lease가 있으면 대상 subtree를 더하며 allowOverwrite 없이는 덮어쓰기를 거부한다
  - 앵커 lease는 같은 문서의 다른 앵커와 공존하지만 문서 "*" lease와 겹치며, 구조를 바꿀 수 있는 편집은 content 또는 "*" lease를 요구한다
  - 앵커 이름 변경은 비어 있지 않은 본문 contentHash가 유일하게 1:1 일치하고 다른 활성 lease가 대상 앵커를 점유하지 않을 때만 패싯을 이관한다
  - bin/agent-hub-hook은 비동기 stdin 읽기로 훅 페이로드를 처리하고 PreToolUse·PostToolUse·SessionEnd에 X-Lease-Token을 전달하며, 인증 모드에서는 합성 "unknown-agent" 대신 agentId를 생략한다
  - scripts/hub-pre-commit은 AGENT_HUB_SUBJECT 접두사 규칙을 훅과 공유하며 스테이징 항목을 검사하고, 무효 토큰 사유를 LEASE_TOKEN_INVALID (<reason>) 형식으로 표시한다
bindings:
  - id: BIND-HUB-006
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/hub/PathIndexService.ts#PathIndexService:class
  - id: BIND-HUB-007
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/hub/PathOccupancyService.ts#PathOccupancyService:class
```

`PathIndexService`는 `hub_spaces` 등록, 초기 스캔(`.gitignore`·무시 글롭 반영), 경로 노드·`parentOf` 관계 생성, 재스캔·이동·삭제 반영과 `pending` 노드 보존을 담당합니다. `SpaceMirror`는 초기 스캔과 OS 감시자 기반 증분 재조정, 다중 공간 공유 감시자, `WriteReportService`의 미보고(`untracked`) 감지(기본 5초 유예)를 제공하고, `AnchorExtractor`가 Markdown 제목과 TypeScript/JavaScript 심볼 앵커를 추출합니다. 경로 해석은 공간 루트의 실재 경로(realpath) 기준으로 `..` 탈출·절대 경로·루트 밖 심볼릭 링크를 `PATH_OUTSIDE_SPACE`로 거부합니다.

`PathOccupancyService`는 폴더 트리와 문서 앵커 어댑터를 구현하며, 겹침 판정을 `Scope` 코어에 위임하고 같은 주체 예외·다중 경로 원자적 처리·TTL/heartbeat·완료 인계·중단·`check` 판정 전용 읽기·`advisory`/`enforce` 모드 표(`effectiveMode = max(serverFloor, spaceMode, requestMode)`)를 적용합니다. 이동·덮어쓰기 Scope는 `Q15` 규칙(출발 subtree + 양쪽 부모 children, 대상 존재·pending lease 시 대상 subtree 추가, `allowOverwrite` 필수)을 따르고, 앵커 구조 변경은 `Q16` 규칙에 따라 문서 `content` 또는 `"*"` lease를 요구하며, 앵커 이름 변경은 고유한 `content-hash-match`에서만 `metadata.renamedAnchors`로 이관합니다. 점유 겹침 검사와 claim 생성은 하나의 SQLite 트랜잭션과 이벤트 버스 `atomically` 안에서 실행합니다.

`bin/agent-hub-hook`은 `readStdin()`의 비동기 스트림 읽기로 대용량·지연 훅 입력을 안전하게 파싱합니다. `PreToolUse`는 `Edit`·`Write`·`MultiEdit`·`NotebookEdit`의 파일 경로로 `/api/hub/check`를 호출하고 `deny`면 차단, `warn`이면 경고와 함께 허용하며, `PostToolUse`는 파일 SHA-256(16 MiB 이하)과 지연을 `/api/hub/report-write`로 보고하고, `SessionEnd`/`Stop`은 같은 `agentId`의 점유를 `/api/hub/abort`(`all: true`, 선택 `AGENT_HUB_SPACE`)로 중단합니다. `AGENT_HUB_LEASE_TOKEN`과 쉼표 구분 `AGENT_HUB_LEASE_TOKENS`는 중복을 제거해 `X-Lease-Token` 헤더로 `PreToolUse`·`PostToolUse`·`SessionEnd` 요청에 싣습니다. `AGENT_HUB_SUBJECT`(또는 `AGENT_HUB_AGENT_PREFIX`)가 있으면 `agentId`를 `<subject>:<session>` 세션 스코프로 만들고, 인증 토큰이 설정된 모드에서 `session_id`와 `AGENT_HUB_NAME`이 모두 비면 `agentId`를 생략해 서버의 `AccessControl.resolveDefaultAgentId`가 기본값을 선택하게 하며 `"unknown-agent"`를 합성하지 않습니다. 인증 토큰이 없는 로컬 개발 모드에서만 `"unknown-agent"`로 폴백합니다. `formatLeaseTokenDiagnostic`은 `result.reason`/`report.reason`과 `leaseTokenError.reason`을 읽어 `LEASE_TOKEN_INVALID (<reason>)` 형식으로 사유를 표시하며, 훅은 기본 fail-open·`AGENT_HUB_FAIL_CLOSED=true` fail-closed, `invalid_json`·`invalid_response`·`http_<status>` 실패 분류와 사후 `POST /api/hub/hook-telemetry` 보고를 제공합니다.

`scripts/hub-pre-commit`은 `git diff --cached --name-status --diff-filter=ACMRDT --find-copies-harder -z`로 이름 변경·복사·타입 변경을 포함한 스테이징 항목을 파싱해 이름 변경 이전 경로는 `delete`, 나머지 대상 경로는 `write`로 `/api/hub/check`에 검사합니다. `AGENT_HUB_LEASE_TOKEN`·`AGENT_HUB_LEASE_TOKENS`를 `X-Lease-Token` 헤더로 제시하고, `AGENT_HUB_ID` → `AGENT_HUB_NAME` → `git config user.name` → `git-pre-commit` 순으로 기본 id를 정한 뒤 `AGENT_HUB_SUBJECT`(또는 `AGENT_HUB_AGENT_PREFIX`)가 있으면 훅과 동일하게 `<subject>:` 접두사를 붙입니다. HTTP 400/401/403(`PATH_OUTSIDE_SPACE`·`VALIDATION_ERROR`·인증/권한 거부 포함)과 `SPACE_NOT_FOUND`가 아닌 404 응답은 커밋을 차단(종료 코드 1)하고, 네트워크 오류·시간 초과·5xx·`404 SPACE_NOT_FOUND`·비객체 또는 무효 `decision` 200 응답은 경고 후 fail-open으로 통과시키며, 샘플은 `POST /api/hub/hook-telemetry`에 배치로 보고합니다.

### REQ-HUB-004 — 허브 REST·SSE·MCP·뷰어 표면

```yaml meta
id: REQ-HUB-004
ttscReqId: REQ-HUB-004
status: implemented
requires: REQ-HUB-002
layer: presentation
endpoint: /api/hub/*, /api/hub/events, /studio/hub, /studio/occupancy
authScope: reader | writer | admin (tableIds isolation)
responsibility: 허브 REST/SSE·hub_* MCP 8종·실시간 뷰어 표면에 점유 프로토콜 v1 계약과 전환 기간 호환을 노출
invariants:
  - /api/hub/*는 AccessControl 권한·표 범위를 통과하고, 모든 경로는 공간 기준 상대 경로이며 공간 밖 경로는 400 PATH_OUTSIDE_SPACE로 거부한다
  - /api/hub/events는 스트림 ready(headId·schemaVersion)와 공간 필터를 제공하고 Last-Event-ID 재개·보존 범위 밖 합성 resync·keep-alive를 적용한다
  - MCP hub_* 8종은 occupancy_* 네임스페이스를 신설하지 않고(A4) 제자리에서 leaseTokens·leaseToken·epoch과 agentId 바인딩을 받는다
  - hub_check의 무효 토큰은 예외가 아니라 decision deny·reason LEASE_TOKEN_INVALID·report.leaseTokenError.reason으로 반환하고, 토큰 문법 오류만 VALIDATION_ERROR로 실패한다
  - /studio/hub와 /studio/occupancy 뷰어는 epoch 표시, eventCursor·Last-Event-ID 재연결, 합성 resync 스냅숏 재로드, Q13 이중 Scope 읽기를 지원한다
  - Q11 전환 호환(claimId만 보내는 수명주기 호출 허용과 epoch·leaseToken 응답)과 Q13 전환 호환(기존 문자열 scope와 구조화 Scope 객체 이중 읽기, eventSchemaVersion 1)을 유지한다
  - QA-13 3-OS 매트릭스(ubuntu-latest·macos-latest·windows-latest)가 경로 정규화·감시·훅·pre-commit 호환성 검증을 통과한다
bindings:
  - id: BIND-HUB-008
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/http/routes/HubRoutes.ts#handleHubRoute:function
```

`handleHubRoute`는 공간 등록·목록(`GET/POST /api/hub/spaces`), 공간 설정(`PATCH /api/hub/spaces/:space`), 트리(`GET /api/hub/tree`), 보드 스냅숏(`GET /api/hub/board`, `eventCursor`·`serverTime`·`nodes`·`claims`·`plans`·`locks`), 앵커(`GET /api/hub/anchors`), 문맥(`GET /api/hub/context`), 계획·점유·연장·완료·중단·판정·쓰기 보고(`POST /api/hub/plan`, `/claim`, `/heartbeat`, `/complete`, `/abort`, `/check`, `/report-write`), 훅 텔레메트리(`POST /api/hub/hook-telemetry`)와 SSE(`GET /api/hub/events`)를 처리합니다. 트리는 추가(additive) `occupancy` 롤업을 싣고, 쓰기·판정 요청은 `X-Agent-Id`·`X-Lease-Token` 헤더와 본문 `leaseTokens`/`leaseToken`/`epoch`을 합집합 검증하며, 인증 주체의 `agentId` 바인딩 위반은 `403 AGENT_ID_FORBIDDEN`, 토큰 오류는 `409 LEASE_TOKEN_INVALID`(details.reason 포함), 커버리지 부족은 `409 LEASE_REQUIRED`로 응답합니다. 경로 검증 미러가 없으면 `PATH_VALIDATION_UNAVAILABLE`로 fail-closed입니다.

SSE `/api/hub/events?space=`는 공간의 정본 표 키와 identifier로 이벤트를 필터링하며 `WorkspaceEventStream`의 `streamWorkspaceEvents`를 공유해 `ready`·`Last-Event-ID` 재생·합성 `resync`·15초 keep-alive를 제공합니다. `Q13` 이중 읽기로 이벤트의 문자열 `scope`와 구조화 `protocolScope`를 모두 해석하고 `eventSchemaVersion: 1`로 구분하며, `Q12` 보존(24시간·100,000개)과 마이그레이션 `v16` 영속 시퀀스를 따릅니다. `/api/workspace/events`와 CORS `Access-Control-Allow-Headers`의 `X-Lease-Token`·`Last-Event-ID`·`Mcp-Method` 포함 규칙도 같은 전송 계층에서 공유합니다.

MCP의 `hub_*` 8종(`hub_tree`, `hub_plan`, `hub_claim`, `hub_heartbeat`, `hub_complete`, `hub_abort`, `hub_check`, `hub_context`)은 `McpToolRegistry` 단일 정본에 등록되어 있으며, `leaseTokens`/`leaseToken`/`epoch`과 인증 주체 `subjectId`를 `PathOccupancyService`로 전달합니다. `hub_claim`은 각 claim 레코드와 결과 최상위에 `epoch`·`leaseToken`을 싣고, `hub_heartbeat`·`hub_complete`·`hub_abort`는 제시 토큰을 검증해 응답에 `epoch`·`leaseToken`을 유지하며, `hub_check`는 제시 토큰이 무효면 예외 대신 `decision: "deny"`, `reason: "LEASE_TOKEN_INVALID"`, `report.leaseTokenError.reason`을 반환합니다. `hub_tree`·`hub_plan`·`hub_claim`·`hub_check`·`hub_context`는 미러가 없으면 `PATH_VALIDATION_UNAVAILABLE`로 실패하고, 허용되지 않은 `agentId`는 `AGENT_ID_FORBIDDEN`으로 거부합니다.

`/studio/hub`는 `HubTreeState`와 `hub-entry.ts` 기반 가상화 트리에서 접기/펼치기·디렉터리 롤업·경로 검색·활동 따라가기·충돌 필터·epoch 배지·진단 패널(SLI-11)을 제공하고, `/studio/occupancy`는 `OccupancyBoardState`와 `occupancy-entry.ts` 기반 실시간 점유 보드를 제공합니다. 두 뷰어는 `lastEventId`/`Last-Event-ID` 커서를 유지해 재연결 시 누락 이벤트를 재생하거나 합성 `resync`에서 스냅숏을 다시 읽습니다. 교차 플랫폼 `QA-13` 매트릭스는 `.github/workflows/cross-platform.yml`의 `ubuntu-latest`·`macos-latest`·`windows-latest`(`fail-fast: false`, Node 26·pnpm 12.21.0)에서 `check:docs`, `typecheck`, 훅 `node --check`, `pnpm run build`, `tests/unit/cross-platform-paths.test.ts`와 허브 M1~M5·텔레메트리·훅 장애·보안·`pm-observability` 테스트를 실행해 3개 OS 모두 통과합니다.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:21
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11
- [[WorkspaceCrdtSpec]] → managed/specs/06-workspace-crdt-spec.md:9
- [[WorkspaceMcpToolsSpec]] → managed/specs/07-workspace-mcp-tools-spec.md:9

