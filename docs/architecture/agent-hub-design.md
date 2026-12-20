---
docType: explanation
sourceLocale: ko
canonical: false
status: implemented
owner: "Bun Graph DB maintainers"
---

# 에이전트 허브 기본 구성 설계

> **상태: 구현됨 (M1~M5).** 각 단계의 구현 파일·검증 테스트·기준선은 [8. 단계별 구현 계획](#8-단계별-구현-계획)을, 현재 운영 절차는 [운영 및 관리 가이드](../guides/OPERATIONS_GUIDE.md)를, 성능 모니터링·QA 기능 리스트와 평가 기준은 [성능 모니터링 및 QA 전문 영역](../qa/README.md)을 따른다.
> 이 문서는 구현을 맡는 사람·에이전트가 위에서부터 읽고 그대로 착수할 수 있도록 결정 → 구조 → 계약 → 단계 순서로 쓴다.

## 1. 목적과 범위

여러 에이전트가 같은 저장소(작업 트리)를 동시에 다룰 때, **누가 어디를 작업 중이고 무엇을 하려 하며 무엇을 넘겨주었는지**를 한곳에서 관리하고 보여 주는 거점을 만든다.

- 에이전트는 작업 전에 경로(파일·디렉터리)를 **계획(plan)** 으로 알리고 **점유(claim)** 를 얻은 뒤 작업하고, 끝나면 **인계(handoff)** 를 남긴다.
- 남의 점유에 쓰려는 시도는 권고(advisory) 모드에서는 경고, 강제(enforce) 모드에서는 차단된다.
- 사람은 실시간 보기에서 트리 위의 점유·계획·충돌을 본다.

### 비목표

- **파일 내용 저장소가 아니다.** 파일 원본은 작업 트리와 Git이 정본이다. 허브는 경로 지도와 조율 메타데이터만 가진다.
- 분산 다중 노드 운영(여러 허브 인스턴스 간 이벤트 공유)은 범위 밖이다. 단일 프로세스 + SQLite를 전제로 한다.
- Git 병합·충돌 해결을 대신하지 않는다. 충돌을 **사전에 줄이고 보이게** 하는 것이 목적이다.

## 2. 핵심 결정

| # | 결정 | 이유 |
|---|---|---|
| D1 | 허브는 **조율 계층**이다. 파일 바이트는 저장하지 않는다. | 정본이 둘이 되면 동기화 표류가 생긴다. 조율에 필요한 것은 경로·상태·점유·인계뿐이다. |
| D2 | bun-graph-db **안의 모듈**로 구현한다 (`src/application/hub/`, `src/presentation/http/routes/HubRoutes.ts`). | 점유 정책(advisory/enforce, dry run), 워크스페이스 claim·heartbeat·handoff, 버전 커밋, 이벤트 버스, SSE, 보기 페이지를 그대로 재사용한다. |
| D3 | 경로 하나 = 노드 하나, 디렉터리 포함 관계 = `parentOf` 관계. 공간(space, 감시하는 루트 하나) = 표 하나. | 기존 `nodes UNIQUE(table_id, content)`가 경로 유일성을 보장하고, 계층 서비스·그래프 탐색을 그대로 쓴다. |
| D4 | 점유 범위에 **경로 범위(path scope)** 를 추가한다. 디렉터리 점유는 기본적으로 하위 트리 전체를 덮는다. | 현재 겹침 판정은 같은 노드 안의 속성끼리만 본다. 파일 시스템에서는 `src/auth/`와 `src/auth/login.ts`가 충돌해야 한다. |
| D5 | 강제는 **클라이언트 훅**에서 한다 (Claude Code `PreToolUse`, Git `pre-commit`). 허브를 거치는 쓰기 도구는 보조 경로다. | 에이전트는 파일을 직접 고친다. 허브를 거치지 않는 쓰기는 사전에 막을 수 없으므로 쓰기 직전 지점에서 묻게 한다. |
| D6 | 기본 모드는 **권고**, 공간·요청 단위로 강제로 올릴 수 있다. | 기존 점유 정책과 같다. 강제는 완화할 수 없다: 서버 모드(`BUN_GRAPH_DB_OCCUPANCY_MODE`)가 강제면 공간 설정으로도 권고로 내릴 수 없다. |
| D7 | 파일 내부 범위는 줄 번호가 아니라 **앵커 이름**(제목·심볼)으로만 둔다. 1차 범위는 파일 단위. | 줄 번호는 편집마다 움직인다. |

## 3. 개념 모델

| 용어 | 정의 | bun-graph-db 대응 |
|---|---|---|
| 공간 (Space) | 허브가 감시하는 루트 디렉터리 하나. 이름(`identifier`)과 절대 경로를 가진다. | 표(`tables`) 하나 + 공간 설정 |
| 경로 노드 (Path node) | 공간 루트 기준 정규화된 상대 경로(`/` 구분, `.`·`..` 없음, 루트는 `""`). | 노드. `content` = 경로, `title` = 마지막 이름 |
| 에이전트 (Agent) | 쓰기 주체. 안정된 id(세션 id 등)와 표시 이름. | `X-Agent-Id` / 인증 주체 |
| 계획 (Intent) | "이 경로를 곧 건드린다"는 알림. 충돌을 막지 않고 보이게만 한다. | 워크스페이스 plan (CRDT register, phase `planned`) |
| 점유 (Lease) | 기한이 있는 작업 권리. heartbeat로 연장, 완료·중단·만료로 끝난다. | 워크스페이스 claim |
| 락 (Lock) | 일괄 작업용 배타 점유. 하위 트리 전체. | 행 락(row lock) |
| 인계 (Handoff) | 점유를 끝내며 남기는 요약. 다음 에이전트가 문맥으로 읽는다. | claim 완료의 `handoffSummary`, `/api/workspace/context` |
| 이벤트 | 위 상태 변화와 쓰기 결과의 흐름. | `WorkspaceEventBus` → SSE |

## 4. 구성도

```mermaid
flowchart TB
  subgraph Clients["클라이언트"]
    CC["Claude Code 세션<br/>PreToolUse / PostToolUse 훅"]
    MCPA["MCP 에이전트<br/>hub_* 도구"]
    GIT["git pre-commit 훅"]
    VIEW["실시간 보기<br/>/studio/hub"]
  end

  subgraph Hub["에이전트 허브 (bun-graph-db 프로세스)"]
    GW["게이트웨이<br/>REST /api/hub/* · MCP · SSE"]
    PS["경로 점유 서비스<br/>PathOccupancyService"]
    PI["경로 색인<br/>PathIndexService"]
    MR["미러<br/>초기 스캔 + 감시"]
    OCC["기존 점유 계층<br/>AgentWorkspaceCrdtService · RowConcurrencyService · OccupancyPolicy"]
    BUS["WorkspaceEventBus"]
    DB[("SQLite")]
  end

  FS[("작업 트리 / Git")]

  CC --> GW
  MCPA --> GW
  GIT --> GW
  VIEW -- "SSE · board" --> GW
  GW --> PS --> OCC --> DB
  PS --> PI --> DB
  MR -- "읽기 전용" --> FS
  MR --> PI
  OCC --> BUS
  PI --> BUS
  BUS --> GW
  CC -. "파일 직접 수정" .-> FS
```

계층별 책임:

| 구성 요소 | 책임 | 하지 않는 것 |
|---|---|---|
| 미러 | 공간 루트를 스캔·감시해 경로 색인을 현재 트리와 맞춘다. `.gitignore`(1 MiB 이하 일반 파일만 적용하고, 1 MiB를 초과하거나 심볼릭 링크인 파일은 건너뛴다)와 공간 제외 목록을 따른다. 파일을 쓰지 않는다. | 내용 저장, 쓰기 주체 추정 |
| 경로 색인 | 경로 ↔ 노드 id 변환, 조상·자손 조회, 경로 노드 생성·삭제·이동. | 점유 판정 |
| 경로 점유 서비스 | 경로 범위 점유의 겹침 판정, 기존 claim/락 API로의 변환, 훅 판정(`check`). | 파일 쓰기 |
| 게이트웨이 | 경로 중심 REST·MCP 계약, 인증(기존 `AccessControl`), SSE. | 비즈니스 규칙 |
| 기존 점유 계층 | claim 수명주기, heartbeat, 인계, 버전 커밋, advisory/enforce, 이벤트 발행. | 경로 의미 |

## 5. 데이터 모델

### 5.1 공간

공간 하나에 표 하나를 만든다. 공간 설정은 허브 전용 테이블에 둔다.

```sql
CREATE TABLE hub_spaces (
  table_id     INTEGER PRIMARY KEY REFERENCES tables(id) ON DELETE CASCADE,
  root_path    TEXT NOT NULL UNIQUE,   -- 절대 경로, 실재 경로(realpath)로 정규화
  source_root_path TEXT,               -- 등록 시 입력한 원본 루트 경로 별칭(선택)
  mode         TEXT NOT NULL DEFAULT 'advisory' CHECK (mode IN ('advisory','enforce')),
  ignore_globs TEXT NOT NULL DEFAULT '[]',  -- JSON 배열, .gitignore에 더해 적용
  require_lease INTEGER NOT NULL DEFAULT 0 CHECK (require_lease IN (0, 1)),
  created_at   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
```

`ensureSchema()`는 기존 `hub_spaces`에 `require_lease`와 `source_root_path` 컬럼이 없으면 `PRAGMA table_info(hub_spaces)` 확인 후 `ALTER TABLE`로 멱등하게 추가하고, 저장된 `source_root_path` 별칭을 다시 읽는다. 그래서 재시작 뒤에도 `/tmp`와 `/private/tmp` 같은 OS 별칭 경로를 같은 공간으로 해석하고, 별칭 fallback에서도 공간 루트 아래 심볼릭 링크 성분은 대상 경로로 접지 않고 `PATH_OUTSIDE_SPACE`로 거부한다.

`AGENT_HUB_FAIL_CLOSED`, `AGENT_HUB_INJECT_CONTEXT`, `AGENT_HUB_SPACE` 같은 훅 동작 설정은 `hub_spaces` 컬럼이 아니라 환경 변수다. 공간별 설정은 위 `mode`, `ignore_globs`, `require_lease` 컬럼이 담당한다.

### 5.2 경로 노드

| 필드 | 위치 | 값 |
|---|---|---|
| 경로 | `nodes.content` | 정규화 상대 경로. 공간 안에서 유일 |
| 이름 | `nodes.title` | 마지막 구성 요소 |
| `kind` | 속성 | `dir` \| `file` \| `pending`(점유됐지만 아직 없는 경로) |
| `parent` | `parentOf` 관계 | 부모 디렉터리 노드 → 자식 |
| `size`, `mtime`, `contentHash` | 속성 | 미러가 갱신. `contentHash`는 이름 변경 추적과 쓰기 보고 대조에 쓴다 |
| `lastWriter`, `lastWriteAt` | 속성 | 마지막으로 보고된 쓰기 주체·시각 (훅·허브 쓰기만, 미러 감지는 `unknown`) |

DB 속성 식별자는 `snake_case`(`content_hash`, `last_writer`, `last_write_at`, `kind`, `mtime`, `size`)로 저장하고, REST/MCP JSON 필드는 `camelCase`(`contentHash`, `lastWriter`, `lastWriteAt`)로 노출한다. `ensureSchema()`는 기존 camelCase 속성 식별자를 멱등하게 마이그레이션한다.

조상·자손 조회는 자주 일어나므로 경로 문자열 접두사로도 바로 찾을 수 있게 인덱스를 둔다 (`nodes(table_id, content)`는 이미 유일 인덱스). `querySubtreeRows`는 대상 경로 정확 조회(`content = ?`)와 자손 범위 조회(`content COLLATE BINARY >= P || '/' AND content COLLATE BINARY < P || '0'`)를 분리해 실행한다(`UNION ALL` 또는 개별 조회). 그래서 `OR`로 인해 `(table_id=?)` 표 전체 스캔으로 떨어지지 않고, `EXPLAIN QUERY PLAN`이 `(table_id=? AND content>? AND content<?)` 형태의 인덱스 범위 조건을 사용한다.

### 5.3 경로 범위 점유

새 저장소를 만들지 않고 기존 claim에 경로 범위를 싣는다.

| claim 필드 | 경로 점유에서의 값 |
|---|---|
| `tableId` | 공간 표 |
| `nodeId` | 경로 노드 (없으면 `pending` 노드를 만든다) |
| `properties` | 파일 단위면 `["*"]`, 앵커 단위면 앵커 이름 목록 |
| `metadata.scope` | `"node"` \| `"subtree"`. 디렉터리 기본 `subtree`, 파일은 항상 `node` |
| `metadata.path` | 경로 문자열 (이벤트·보기에서 다시 조회하지 않도록) |
| `metadata.anchorSnapshots` | 앵커 전용 claim의 앵커 이름 → 당시 `contentHash` 스냅숏 |
| `metadata.renamedAnchors` / `metadata.missingAnchors` | `content-hash-match` 앵커 이름 이관 기록과 사라진 앵커 표시 |

## 6. 점유 규칙

### 6.1 겹침 판정

두 점유 A, B는 같은 공간에서 아래 중 하나면 겹친다. 같은 주체의 점유끼리는 겹침으로 보지 않는다 (기존과 같음).

1. 같은 경로이고 속성 집합이 겹친다 (`*`는 모든 속성과 겹친다).
2. A가 `subtree`이고 B의 경로가 A 경로의 자손이다 (또는 그 반대).
3. 행 락은 항상 `subtree` + `*`로 취급한다.

쓰기 판정(`check`)은 대상 경로에 대해 **자기 자신 + 모든 조상의 `subtree` 점유 + (디렉터리 작업이면) 자손 점유**를 모아 위 규칙으로 본다. 조상 수는 경로 깊이로 제한되므로 비용은 깊이에 비례한다.

기존 `claimWorkspace`의 겹침 검사는 같은 노드 안만 본다. 그래서 경로 점유 서비스는 **조상·자손 겹침 검사와 claim 생성을 한 SQLite 트랜잭션 안에서** 실행한다 (`db.transaction` + 이벤트 버스 `atomically`). 검사와 생성 사이에 다른 claim이 끼어들 수 없어야 한다.

### 6.2 수명주기

```mermaid
stateDiagram-v2
  [*] --> planned: plan
  planned --> claimed: claim (겹침 없음)
  planned --> [*]: 만료 / 철회
  claimed --> updating: update
  updating --> updating: heartbeat · update
  claimed --> completed: complete (+handoff, 선택적 커밋)
  updating --> completed: complete
  claimed --> aborted: abort
  updating --> aborted: abort
  claimed --> expired: TTL 경과
  updating --> expired: TTL 경과
  completed --> [*]
  aborted --> [*]
  expired --> [*]
```

- 겹치는 점유가 있으면 `claim`은 모드와 관계없이 거부된다(`409`). 권고/강제는 **점유 없이 쓰는 경우**에만 적용된다.
- TTL 기본값: plan 15분, claim 10분, heartbeat 주기 권장 TTL/3. 세션이 끝나면 훅의 `SessionEnd`(또는 `Stop`)에서 그 에이전트의 점유를 모두 중단한다.
- 허브 재시작 시 점유는 저장된 그대로 유지되고 만료 시각으로만 끝난다.

### 6.3 모드

| 상황 | 권고 (기본) | 강제 |
|---|---|---|
| 자기 점유 안의 쓰기 | 허용 | 허용 |
| 아무도 점유하지 않은 경로에 점유 없이 쓰기 | 허용, `ok` | 허용, `ok` (공간 설정 `requireLease: true`면 `LEASE_REQUIRED`로 거부) |
| 남의 점유와 겹치는 쓰기 | 허용, `warned` + 경고 문구 | 거부, `blocked` |

## 7. 계약

### 7.1 REST (`/api/hub/*`)

모든 요청은 기존 `AccessControl`을 거친다. 경로는 항상 공간 기준 상대 경로이며, 정규화 결과가 공간 밖이면 `400 PATH_OUTSIDE_SPACE`.

| 메서드 · 경로 | 용도 | 요청 | 응답 요지 |
|---|---|---|---|
| `POST /api/hub/spaces` | 공간 등록 | `{identifier, rootPath, mode?, ignoreGlobs?, requireLease?, autoWatch?}` | 공간 + 초기 스캔 작업 id |
| `GET /api/hub/spaces` | 공간 목록 | | |
| `GET /api/hub/tree?space=&path=&depth=` | 하위 트리 (보기·에이전트 공용) | | 노드 + 추가(additive) `occupancy` 롤업 |
| `POST /api/hub/plan` | 계획 알림 | `{space, paths[], agentId, notice?, ttlMs?, properties?, anchors?, scope?}` | 계획 + 이미 겹치는 점유 목록 |
| `POST /api/hub/claim` | 점유 | `{space, paths[], agentId, scope?, ttlMs?, notice?, properties?, anchors?, anchorSnapshots?, anchorSnapshotsByPath?, planId?}` | 점유 목록 또는 `409` + 충돌 상대 |
| `POST /api/hub/heartbeat` | 연장 | `{agentId, claimIds[]}` | |
| `POST /api/hub/complete` | 완료 + 인계 | `{agentId, claimIds[], handoffSummary, changedPaths?}` | |
| `POST /api/hub/abort` | 중단 | `{agentId, claimIds[] \| all: true, space?, reason?}` | |
| `POST /api/hub/check` | 쓰기 전 판정 (훅용). 아무것도 저장하지 않는다 — 노드 기준 사전 점검인 `POST /api/concurrency/occupancy`의 경로판 | `{space?, absPath \| path, agentId, op: "write"\|"delete"\|"move", mode?, properties?, anchors?}` | `{decision: "allow"\|"warn"\|"deny", report, reason?}` |
| `POST /api/hub/report-write` | 쓰기 후 보고 (훅용) | `{absPath \| path, agentId, contentHash?}` | 쓰기 이벤트 발행 |
| `GET /api/hub/context?space=&path=` | 인계 문맥 | | 최근 인계·현재 점유 |
| `GET /api/hub/events?space=` | SSE | | 지정 공간 표의 모든 공간 이벤트(`path`, `write`, `plan`, `claim`, `lock`, `change`, `untracked`, `resync`) |

- `absPath`를 받으면 등록된 공간 중 가장 긴 루트 접두사로 공간을 찾는다 (훅은 공간 이름을 모른다).
- `paths[]`는 한 트랜잭션으로 처리한다. 하나라도 충돌하면 아무것도 잡지 않는다.
- `GET /api/hub/tree`와 MCP `hub_tree`는 노드 트리에 더해 `occupancy` 롤업을 additive 필드로 싣는다: 살아 있는 `claims`, `plans`, `locks`, `claimCount`/`planCount`/`lockCount`와 경로별 `direct*`/`subtree*` 카운트.
- `POST /api/hub/plan`·`claim`·`check`와 MCP `hub_plan`·`hub_claim`·`hub_check`는 `properties` 대신 또는 함께 `anchors`를 받아 앵커 겹침 규칙을 적용한다. `claim`은 `anchorSnapshots`(단일/평면) 또는 다중 경로별 `anchorSnapshotsByPath`를 받으며, 스냅숏을 생략하면 REST·MCP 모두 `SpaceMirror.extractAnchors`로 현재 파일 앵커 해시를 캡처한다.
- `hub_tree`·`hub_plan`·`hub_claim`·`hub_check`(REST·MCP 공통)는 미러의 `resolveValidatedTreePath`/`resolveSpaceForValidatedPath`로 공간 루트와 경로의 실재 경로·심볼릭 링크 포함 여부를 검증하고, 탈출·심볼릭 링크 루트는 `PATH_OUTSIDE_SPACE`로 거부한다. 루트 별칭 fallback에서도 공간 루트 아래 심볼릭 링크 성분을 대상 경로로 접지 않고 거부한다.
- 허브 라우트와 MCP 경로 검증은 미러 포트를 필수로 요구한다. REST 처리기는 미러 없이 구성할 수 없고, MCP `hub_tree`·`hub_plan`·`hub_claim`·`hub_check`·`hub_context`는 `McpHubServices.mirror`가 없으면 fail-closed로 `PATH_VALIDATION_UNAVAILABLE`을 반환한다.
- `properties`·`anchors`를 생략하면 기본 `["*"]`로 간주하지만, 명시적으로 빈 배열(`[]`)을 보내거나 공백만 있는 항목을 포함하면 `400 VALIDATION_ERROR`로 거부한다.

### 7.2 MCP 도구

MCP에는 `workspace_*` 워크스페이스 도구와 아래 허브 `hub_*` 도구가 함께 등록되어 있다. 허브 도구 입력 스키마는 위 REST 요청과 같은 경로·점유 의미를 따르고, 쓰기 주체는 MCP 세션의 인증 주체 또는 `agentId` 인자다. `hub_plan`·`hub_check`는 `anchors`를, `hub_claim`은 `anchors`·`anchorSnapshots`·`anchorSnapshotsByPath`를 입력 스키마에 포함한다.

경로를 검증하는 `hub_tree`·`hub_plan`·`hub_claim`·`hub_check`·`hub_context`는 `McpHubServices.mirror`가 없으면 `PATH_VALIDATION_UNAVAILABLE`로 실패한다. `properties`와 `anchors` 입력 스키마는 `minItems: 1`과 항목별 `minLength: 1`을 요구한다.

| 도구 | 동작 |
|---|---|
| `hub_tree` | 하위 트리와 추가(additive) `occupancy` 점유 롤업 |
| `hub_plan` / `hub_claim` / `hub_heartbeat` / `hub_complete` / `hub_abort` | 수명주기 |
| `hub_check` | 쓰기 전 판정 (`anchors` 지원) |
| `hub_context` | 작업 전 인계 문맥 읽기 |

### 7.3 Claude Code 훅

훅은 허브에 묻는 작은 실행 파일 하나(`bin/agent-hub-hook`)로 만들고, 사용자·프로젝트 설정의 `hooks`에 건다. 허브 주소와 토큰은 환경 변수(`AGENT_HUB_URL`, `AGENT_HUB_TOKEN`)로 받는다.

| 이벤트 | 대상 도구 | 동작 |
|---|---|---|
| `PreToolUse` | `Edit`, `Write`, `MultiEdit`, `NotebookEdit` | `tool_input`의 파일 경로로 `POST /api/hub/check`. `deny`면 차단하고 이유(점유자·인계 문구)를 돌려준다. `warn`이면 허용하되 경고를 모델에 전달한다. |
| `PostToolUse` | 같은 도구 | `POST /api/hub/report-write` |
| `SessionStart` | — | `AGENT_HUB_INJECT_CONTEXT=true`일 때 진행 중인 점유·인계 요약을 문맥으로 주입 (기본 끔) |
| `SessionEnd` | — | 그 에이전트의 점유 전부 `abort` (`AGENT_HUB_SPACE`가 있으면 해당 공간만) |

- 쓰기 주체 id는 훅 입력의 `session_id`를 쓰고, 표시 이름은 환경 변수(`AGENT_HUB_NAME`)로 덮어쓸 수 있게 한다.
- 허브에 연결할 수 없거나 응답이 유효하지 않으면 기본은 **허용**하고 경고만 남긴다 (fail-open). `AGENT_HUB_FAIL_CLOSED=true` 환경 변수로 fail-closed를 켜면 `PreToolUse`가 `permissionDecision: "deny"`로 차단한다.
- `PreToolUse`는 HTTP 200 응답 본문이 JSON 객체가 아니거나(배열·원시값·파싱 실패) 하면 `hookFailure.reason: "invalid_json"`으로, JSON 객체이지만 `decision`이 없거나 `"allow"` \| `"warn"` \| `"deny"`가 아니면 `"invalid_response"`로 보고한다.
- `AGENT_HUB_FAIL_CLOSED`, `AGENT_HUB_INJECT_CONTEXT`, 선택적 `AGENT_HUB_SPACE`는 모두 환경 변수이며 `hub_spaces` 컬럼이 아니다.
- 훅 입·출력 JSON 형식과 차단 방식은 현재 Claude Code 훅 문서를 따른다.

### 7.4 Git 훅

`pre-commit`에서 스테이징된 경로마다 `check`를 호출해, 남의 점유와 겹치는 변경이 있으면 목록을 보여 주고 강제 공간이면 커밋을 막는다. `git diff --cached --name-status --diff-filter=ACMRDT --find-copies-harder -z`로 이름 변경(R)·복사(C)·타입 변경(T) 항목을 파싱해 이전 경로(삭제)는 `op: "delete"`, 나머지 대상 경로(복사(C)·타입 변경(T) 포함)는 `op: "write"`로 검사한다. `check`가 HTTP 400/401/403(`PATH_OUTSIDE_SPACE`, `VALIDATION_ERROR`, 인증 실패, 권한 거부 등)이나 `404` 가운데 코드가 `SPACE_NOT_FOUND`가 아닌 응답(`not_found` 표 범위 은닉 거부 등)으로 응답하면 `DENY` 메시지를 출력하고 종료 코드 1로 커밋을 막으며, 네트워크 오류·시간 초과·5xx·`404 SPACE_NOT_FOUND`·200 응답이 JSON 객체가 아니거나 배열이거나 `decision`이 `allow`/`warn`/`deny`가 아닌 경우는 경고 후 fail-open으로 통과시킨다. 셸 명령(`sed`, 생성 스크립트 등)으로 고친 파일은 `PreToolUse`에서 못 막으므로 이 단계가 마지막 방어선이다.

### 7.5 이벤트

기존 `WorkspaceEvent`(plan, claim, lock, change, write, resync)에 아래를 더한다. 모든 경로 관련 이벤트에는 `path`를 싣는다.

| 이벤트 | 발생 | 주요 필드 |
|---|---|---|
| `path` | 미러가 생성·삭제·이동을 감지 | `op: created\|deleted\|moved`, `path`, `fromPath?`, `kind`, `nodeId?` |
| `write` (확장) | 훅·허브 쓰기 보고, 미러 변경 감지 | `source: hook\|hub\|watcher`, `path`; 감지만 된 쓰기는 `actorId: null` |
| `untracked` | 미러가 감지한 변경에 대응하는 보고가 일정 시간(기본 5초) 안에 없음 | `path`, 그 경로의 현재 점유자 |
| `resync` (확장) | CRDT 병합 등으로 클라이언트가 스냅숏을 다시 읽어야 함 | `reason`, `tableIds?`(병합으로 바뀐 표만 지정, 생략 시 모든 구독자) |

## 8. 단계별 구현 계획

각 단계는 앞 단계 위에서만 동작하며, 완료 조건을 자동 테스트로 보인다.

| 단계 | 내용 | 완료 조건 |
|---|---|---|
| **M1 경로 색인 + 미러** | `hub_spaces`, 경로 정규화, 노드·`parentOf` 생성, 초기 스캔(`.gitignore` 반영), 감시(디바운스, 해시 비교로 이름 변경 추적), `path` 이벤트, `GET /api/hub/tree` ([PathNormalization.ts](../../src/application/hub/PathNormalization.ts), [IgnoreMatcher.ts](../../src/application/hub/IgnoreMatcher.ts), [PathIndexService.ts](../../src/application/hub/PathIndexService.ts), [SpaceMirror.ts](../../src/application/hub/SpaceMirror.ts), [HubRoutes.ts](../../src/presentation/http/routes/HubRoutes.ts)) | **구현됨** — 임시 디렉터리에서 생성·수정·삭제·이름 변경이 색인과 이벤트에 반영되고, 공간 밖 경로·심볼릭 링크 탈출이 거부되는 것이 [agent-hub-m1.test.ts](../../tests/unit/agent-hub-m1.test.ts)로 검증된다. 10만 경로(200개 디렉터리 × 500개 파일) 초기 스캔 기준선은 [benchmark-hub-scan.ts](../../scripts/benchmark-hub-scan.ts)가 측정해 [hub-scan.baseline.json](../qa/baselines/hub-scan.baseline.json)에 버전 관리하며, 현재 측정값·판정 기준은 [evaluation-criteria.md](../qa/evaluation-criteria.md)를 따른다. |
| **M2 경로 점유** | `PathOccupancyService`(겹침 판정 6.1), `plan/claim/heartbeat/complete/abort/check/context` REST, `pending` 노드 ([PathOccupancyService.ts](../../src/application/hub/PathOccupancyService.ts), [HubRoutes.ts](../../src/presentation/http/routes/HubRoutes.ts)) | **구현됨** — 6.1의 각 규칙과 같은 주체 예외, 다중 경로 원자성, 만료, 모드 표, `pending` 노드·재스캔 보존, 판정 전용 `check`의 읽기 전용성이 [agent-hub-m2.test.ts](../../tests/unit/agent-hub-m2.test.ts)로 검증된다. |
| **M3 강제 지점** | `bin/agent-hub-hook`(Pre/PostToolUse, SessionStart/End), `report-write`, `untracked` 감지, Git `pre-commit` 스크립트, MCP `hub_*` 도구 ([WriteReportService.ts](../../src/application/hub/WriteReportService.ts), [agent-hub-hook](../../bin/agent-hub-hook), [hub-pre-commit](../../scripts/hub-pre-commit), [McpToolRegistry.ts](../../src/application/services/McpToolRegistry.ts), [McpRootToolHandlers.ts](../../src/mcp/http-server/McpRootToolHandlers.ts), [MetricsRegistry.ts](../../src/presentation/http/observability/MetricsRegistry.ts)) | **구현됨** — 두 Claude Code 세션이 같은 파일을 고칠 때 강제 공간에서 두 번째가 차단되고 이유에 점유자가 나오며, 허브가 꺼져 있으면 허용되는 동작과 `report-write`·`untracked` 상관관계, Git `pre-commit`, MCP `hub_*` 수명주기, 관측성 지표가 [agent-hub-m3.test.ts](../../tests/unit/agent-hub-m3.test.ts)로 검증된다. |
| **M4 트리 보기** | `/studio/hub`: 기존 보기의 가상 그리드로 평탄화한 트리 + 접기/펼치기, 디렉터리 롤업(하위 점유·충돌 수), 활동 따라가기·충돌만 거르기 재사용, 경로 검색, `GET /api/hub/board?space=` 스냅숏 ([HubTreeState.ts](../../src/presentation/ui/hub/HubTreeState.ts), [hub-entry.ts](../../src/presentation/ui/hub/hub-entry.ts), [hub.css](../../src/presentation/ui/hub/hub.css), [HubViewerHtml.ts](../../src/presentation/studio/HubViewerHtml.ts), [HubRoutes.ts](../../src/presentation/http/routes/HubRoutes.ts), [hub-simulator.ts](../../scripts/hub-simulator.ts)) | **구현됨** — 접기/펼치기·접힌 디렉터리 하위 롤업(`점유`/`계획`/`충돌`/`미추적`/`락`)·대소문자 무시 경로 검색·`path`/`write`/`claim`/`plan`/`lock`/`untracked`/`resync` 실시간 반영·활동 따라가기·충돌만 거르기·정적 셸 익명 GET/표 범위 권한이 [agent-hub-m4.test.ts](../../tests/unit/agent-hub-m4.test.ts)로 검증된다. 1만 경로 `HubTreeState` 기준선은 [benchmark-hub-board.ts](../../scripts/benchmark-hub-board.ts)가 측정해 [hub-tree-10k.baseline.json](../qa/baselines/hub-tree-10k.baseline.json)에 버전 관리하며, 현재 측정값·판정 기준은 [evaluation-criteria.md](../qa/evaluation-criteria.md)를 따른다. 실제 브라우저 프레임 드롭 텔레메트리는 `QA-08` 브라우저 자동화 범위다. |
| **M5 정밀화** | 앵커 단위 점유(Markdown 제목, TS 심볼), `requireLease` 강제, 공간 여러 개 동시 감시 최적화 ([AnchorExtractor.ts](../../src/application/hub/AnchorExtractor.ts), [PathIndexService.ts](../../src/application/hub/PathIndexService.ts), [PathOccupancyService.ts](../../src/application/hub/PathOccupancyService.ts), [SpaceMirror.ts](../../src/application/hub/SpaceMirror.ts), [HubRoutes.ts](../../src/presentation/http/routes/HubRoutes.ts)) | **구현됨** — Markdown/TS/JS 앵커 추출과 이름 변경 지문, 앵커 겹침(`*`, 같은 앵커, `subtree`, 서로 다른 앵커 동시 점유)과 노드 전체 행 락 없이 동시 점유하는 앵커 전용 claim, `requireLease` 스키마 업그레이드·판정, 다중 공간 공유 watcher 감시·승격이 [agent-hub-m5.test.ts](../../tests/unit/agent-hub-m5.test.ts)로 검증된다. 앵커 이름 변경 규칙 결정: 본문 `contentHash`가 비어 있지 않고 새 앵커와 유일하게 1:1 일치하며 다른 활성 claim이 대상 앵커를 점유하지 않을 때만 점유 속성을 새 앵커 이름으로 이관하고 `metadata.renamedAnchors`에 `{from, to, reason: "content-hash-match"}`를 기록·갱신 `claim` 이벤트를 발행한다. 모호한 경우(일치 0개·2개 이상, 빈 지문, 다른 에이전트 점유, 본문과 이름 동시 변경)는 기존 앵커를 유지하고 `metadata.missingAnchors`에 표시한다. |

권장 배치: M1 → M2 → M3 순서는 고정이다. M4는 M2가 끝나면 M3과 병행할 수 있다.

## 9. 비기능 요구

- **규모 목표:** 공간당 경로 10만, 동시 에이전트 50, 이벤트 발생에서 보기 반영까지 200ms 이내.
- **저장:** SQLite WAL. 미러 쓰기는 묶어서(배치) 한 트랜잭션으로 넣는다.
- **보안:** 경로는 항상 정규화·실재 경로 확인 후 공간 루트 안인지 검사한다. 허브는 파일을 읽지 않는다(해시 계산은 미러만, 크기 상한 설정). 토큰·쓰기 권한은 기존 `AccessControl`의 표 범위로 공간마다 준다.
- **이식성:** 허브 모듈은 `node:` 의존(감시·경로)을 미러·훅에만 둔다. 점유 판정과 경로 정규화는 이식 가능한 코드로 둬 임베디드 번들 규칙을 지킨다.
- **관측:** 판정 결과(`allow/warn/deny`)·훅 지연·`untracked` 수를 기존 메트릭에 더한다.

## 10. 열린 질문

현재 구현된 기본값과 남은 정책 고려 사항:

1. 허브가 연결 실패·무효 응답 시 막을지 (기본: 허용, `AGENT_HUB_FAIL_CLOSED=true`로 차단).
2. 디렉터리 점유가 자손의 **새 파일 생성**까지 막는지 (기본: 막는다 — `subtree`는 아직 없는 경로도 포함).
3. 셸로 고친 파일을 사후 감지(`untracked`)만 할지, 해당 세션의 다음 `PreToolUse`에서 경고로 알려 줄지 (기본: 사후 감지 + 보기 표시).
4. 한 에이전트가 동시에 가질 수 있는 점유 수 상한 (기본: 없음, 메트릭으로만 관찰).
5. 인계 문맥을 `SessionStart`에 자동 주입할지 (기본: 끔, `AGENT_HUB_INJECT_CONTEXT=true`로 켬).
6. `agentId` 주체 바인딩 (F-16): 하나의 `AGENT_HUB_TOKEN`을 여러 Claude Code 세션(`session_id`별 `agentId`)이 공유하는 현재 모델을 유지할지, 인증 주체와 `agentId`를 엄격히 1:1로 묶을지. 현재는 공유 토큰을 허용하기 위해 훅의 `session_id`와 `agentId` 인자를 우선하고 인증 주체 id는 대체값으로만 쓴다.

## 11. 재사용하는 기존 구성 요소

| 구성 요소 | 위치 | 허브에서의 쓰임 |
|---|---|---|
| 워크스페이스 claim·plan·handoff | `src/application/services/AgentWorkspaceCrdtService.ts` | 경로 점유의 저장과 수명주기 |
| 행 락·버전 커밋 | `src/application/services/RowConcurrencyService.ts` | 일괄 작업 락, 변경 기록 |
| 점유 정책 | `src/application/services/OccupancyPolicy.ts` | advisory/enforce, 위반 보고 형식 |
| 일반 쓰기 점검 | `src/application/services/NodeWriteOccupancyGuard.ts` | 허브 노드 메타데이터 쓰기 점검 |
| 이벤트 버스·SSE | `src/application/services/WorkspaceEvents.ts`, `src/presentation/http/routes/WorkspaceEventStream.ts` | 경로 이벤트 추가 후 그대로 사용 |
| 보드 스냅숏 | `src/application/services/WorkspaceBoard.ts` | 트리 스냅숏의 모양 참고, 커서 규약 재사용 |
| 보기 페이지 | `src/presentation/ui/occupancy/` | 트리 보기의 그리드·상태·스트림 클라이언트 재사용 |
| 시뮬레이터 | `scripts/occupancy-simulator.ts` | 경로 버전 시뮬레이터의 바탕 |
