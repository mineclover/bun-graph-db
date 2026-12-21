---
docType: how-to
sourceLocale: ko
canonical: true
lastVerified: "2026-12-21"
owner: "Bun Graph DB maintainers"
sources:
  - index.ts
  - src/presentation/http/StandaloneServer.ts
  - src/application/security/AccessControl.ts
  - src/infrastructure/database/sqlite/DatabaseMigrationRunner.ts
  - src/application/services/NodeAttributeSchemaGate.ts
  - src/domain/services/JsonlBackupService.ts
  - src/infrastructure/database/sqlite/SqliteNodeEmbeddingRepository.ts
  - src/application/use-cases/nodes/HybridSearchNodes.ts
  - src/application/services/BestEffortTabularSyncHook.ts
  - src/application/services/WorkspaceEvents.ts
  - src/application/services/WorkspaceBoard.ts
  - src/presentation/http/routes/WorkspaceEventStream.ts
  - src/application/hub/PathNormalization.ts
  - src/application/hub/IgnoreMatcher.ts
  - src/application/hub/AnchorExtractor.ts
  - src/application/hub/PathIndexService.ts
  - src/application/hub/PathOccupancyService.ts
  - src/application/hub/SpaceMirror.ts
  - src/application/hub/WriteReportService.ts
  - src/presentation/http/routes/HubRoutes.ts
  - src/presentation/http/observability/MetricsRegistry.ts
  - src/application/services/McpToolRegistry.ts
  - src/mcp/http-server/McpRootToolHandlers.ts
  - src/mcp/http-server/McpHttpServer.ts
  - bin/agent-hub-hook
  - scripts/hub-pre-commit
  - scripts/benchmark-hub-scan.ts
  - scripts/benchmark-hub-watch.ts
  - scripts/benchmark-hub-board.ts
  - scripts/hub-benchmark-baseline.ts
  - docs/qa/baselines/hub-scan.baseline.json
  - docs/qa/baselines/hub-watch.baseline.json
  - docs/qa/baselines/hub-tree-10k.baseline.json
  - docs/qa/baselines/hotpaths.baseline.json
  - scripts/occupancy-simulator.ts
  - scripts/hub-simulator.ts
  - src/presentation/ui/hub/HubTreeState.ts
  - src/presentation/ui/hub/hub-entry.ts
  - src/presentation/ui/hub/hub.css
  - src/presentation/studio/HubViewerHtml.ts
  - .github/workflows/cross-platform.yml
tests:
  - tests/unit/access-control.test.ts
  - tests/unit/database-migration-runner.test.ts
  - tests/unit/schema/node-attribute-schema-gate.test.ts
  - tests/unit/jsonl-backup-pagination.test.ts
  - tests/unit/sqlite-node-embedding-and-hybrid-search.test.ts
  - tests/unit/engine-optimizations-p0-p2.test.ts
  - tests/unit/observability-studio-and-security-ops.test.ts
  - tests/unit/workspace-event-feed.test.ts
  - tests/unit/agent-hub-m1.test.ts
  - tests/unit/agent-hub-m2.test.ts
  - tests/unit/agent-hub-m3.test.ts
  - tests/unit/agent-hub-m4.test.ts
  - tests/unit/agent-hub-m5.test.ts
  - tests/unit/agent-hub-telemetry.test.ts
  - tests/unit/agent-hub-security.test.ts
  - tests/unit/agent-hub-hook-faults.test.ts
  - tests/unit/pm-observability.test.ts
  - tests/unit/cross-platform-paths.test.ts
  - tests/unit/hub-benchmark-baseline.test.ts
  - tests/comprehensive/agent-hub-load.test.ts
  - tests/comprehensive/agent-hub-watcher-soak.test.ts
  - tests/e2e/agent-hub-restart.e2e.test.ts
---

# Bun Graph DB 운영 및 관리 가이드

이 문서는 단일 Node.js 26 프로세스(`node:sqlite`)와 SQLite 데이터베이스로 동작하는 Bun Graph DB의 배포 구성, 접근 제어, 스키마 마이그레이션·정합성 감사, 하이브리드 검색·임베딩 관리, JSONL 백업·재해 복구, 표 형식 동기화 큐 제어, 정기 품질 점검 절차를 정리한다.

시스템 계층과 설계 배경은 [아키텍처 개요](../architecture/overview.md)를, 운영 준비도 요구사항은 [운영 준비도 명세](../../specs/008-production-readiness/spec.md)를 함께 참조한다.

---

## 1. 기동, 빌드 및 환경 변수 구성

### 주요 실행 명령

```bash
# 개발 실행 (파일 변경 감지)
pnpm run dev

# 프로덕션 ESM 번들 빌드 (선택적 Excel 어댑터 xlsx는 외부 모듈로 분리)
pnpm run build

# 프로덕션 기동 예시 (NODE_ENV=production 포트 범위: 8000-8999)
NODE_ENV=production \
PORT=8080 \
DATABASE_PATH=/var/lib/bun-graph-db/graph.sqlite \
BUN_GRAPH_DB_INTERNAL_BRIDGE_TOKEN="<32자-이상-고엔트로피-토큰>" \
BUN_GRAPH_DB_ACCESS_TOKENS='{"<admin-token>":{"id":"ops-admin","role":"admin","tableIds":["*"]}}' \
node dist/index.js
```

- **단일 Writer 원칙**: SQLite 파일 잠금과 트랜잭션 일관성을 위해 하나의 SQLite 파일에는 단일 서버 인스턴스만 쓰기를 수행하도록 배포한다.
- **선택적 Excel 의존성**: `pnpm run build`(`tsup.config.ts`)는 `xlsx`와 `node:sqlite`를 번들에서 분리(`external`)하고 `removeNodeProtocol: false`를 유지한다. 로컬 `.xlsx` 표 동기화 대상을 활성화한 배포에서만 런타임 `node_modules/xlsx`가 로드된다.
- **정상 종료(`SIGINT` / `SIGTERM`) 순서**:
  1. `AutoPersistenceService.shutdown()` 자동 백업 확인 및 수행
  2. Node HTTP 리스너(`NodeHttpServer`) 신규 연결 수락 중단(`server.stop()`)
  3. 루트 MCP(`McpHttpServer.close()`) 및 테이블 MCP(`tableMcpMiddleware.close()`) 종료
  4. DI 컨테이너 역순 해제(`disposeContainer()`)를 통한 SQLite 연결 정리(`PRAGMA optimize` 포함)

### 핵심 환경 변수 요약

| 환경 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production`일 때 인증과 속도 제한이 기본 활성화됨 |
| `PORT` | `4000` / `4141` (`dev` 4000–4999, `prod` 8000–8999) | HTTP / GraphQL / MCP 수신 포트 (`--port` CLI 인수로 재정의 가능; 범위 외 포트는 환경 기본값으로 폴백) |
| `DATABASE_PATH` | `./data/bun-graph-db.sqlite` | SQLite 데이터 파일 경로 (`--database-path` CLI 인수로 재정의 가능) |
| `BUN_GRAPH_DB_AUTH_REQUIRED` | `NODE_ENV === 'production'` | 외부 요청 인증 강제 여부 (`true` / `false`) |
| `BUN_GRAPH_DB_ACCESS_TOKENS` | 미설정 | 토큰별 `{ id, role, tableIds, agentIds?, allowSessionAgents? }` JSON 맵 |
| `BUN_GRAPH_DB_API_TOKEN` | 미설정 | 레거시 호환 전역 `admin` 단일 토큰 |
| `BUN_GRAPH_DB_INTERNAL_BRIDGE_TOKEN` | 미설정 | 인증 활성화 시 필수(32자 이상). 프로세스 내 MCP -> GraphQL/REST 브리지 전용 Bearer 토큰 |
| `BUN_GRAPH_DB_ALLOWED_ORIGINS` | 미설정 (`CORS_ORIGIN` 대체) | 허용 브라우저 `Origin` 쉼표 구분 목록 (`AccessControl`·`StandaloneServer` REST/MCP `OPTIONS` preflight 및 `Access-Control-Allow-*` 공용; 제한 설정 시 `/studio` 호스트 Origin도 함께 포함) |
| `BUN_GRAPH_DB_RATE_LIMIT_ENABLED` | `NODE_ENV === 'production'` | 주체(`principal`) 또는 클라이언트 IP 기준 요청 속도 제한 활성화 |
| `BUN_GRAPH_DB_RATE_LIMIT_MAX` | `1000` | 윈도우당 최대 허용 요청 수 |
| `BUN_GRAPH_DB_RATE_LIMIT_WINDOW_MS` | `900000` (15분) | 속도 제한 시간 윈도우(ms) |
| `BUN_GRAPH_DB_MAX_REQUEST_BYTES` | `1048576` (1 MiB) | 요청 본문 최대 바이트 (`413 request_too_large` 반환) |
| `BUN_GRAPH_DB_GRAPHQL_MAX_COMPLEXITY` | `250` | GraphQL AST 필드 수 상한 (`400 query_too_complex` 반환) |
| `JSONL_AUTO_SAVE_ON_WRITE` | `false` | 쓰기 직후 전체 JSONL 자동 내보내기 여부 (SQLite 자체 내구성이 있으므로 기본 비활성) |
| `DB_TEMP_STORE` | `MEMORY` | SQLite `PRAGMA temp_store` 설정 (`MEMORY` / `FILE` / `DEFAULT`) |
| `DB_MMAP_SIZE_BYTES` | `67108864` (64 MiB) | 디스크 SQLite 파일용 `PRAGMA mmap_size` 바이트 크기 |
| `BUN_GRAPH_DB_OCCUPANCY_MODE` | `advisory` | 점유 정책의 서버 하한(`advisory` / `enforce`). 아래 "점유 정책" 참조 |
| `BUN_GRAPH_DB_SLOW_OP_THRESHOLD_MS` | 미설정 | 양의 유한수(ms)로 설정할 때만 `PerformanceMonitor`를 `MetricsRegistry`에 옵트인 연결해 HTTP 요청·허브 스캔/감시/체크·MCP 허브 도구 지연을 상세 기록하고 느린 작업(임계값 초과)을 `bun_graph_db_slow_operations_total`과 `/metrics?format=json` `slowOperations`에 노출한다. 미설정·0·비유한 값이면 모니터를 연결하지 않아 오버헤드가 없다 |

### 인증 주체와 `agentId` 바인딩

인증이 활성화되면 점유·쓰기의 `agentId`(`X-Agent-Id`, REST 본문의 `agentId`·`ownerId`·`actorId`)는 요청을 인증한 주체(`AccessPrincipal.id`)에 바인딩된다. 토큰 정의의 `agentIds`(허용 목록)와 `allowSessionAgents`(세션 스코프)로 허용 범위를 정하며, 둘 다 설정하지 않으면 `agentId`가 주체 id와 정확히 같은 경우만 허용한다.

- `agentIds`: 해당 주체가 쓸 수 있는 정확한 `agentId` 문자열 목록이다. 세션 패턴 항목은 `<subjectId>:*` 또는 `<subjectId>:<prefix>*` 형식으로 쓰며, 자기 주체 네임스페이스 안의 비어 있지 않은 세션 접미사만 일치한다. 예를 들어 `alice`의 `alice:*`는 `alice:session-1`만 일치하고 `alice-other`나 `bob:session-1`은 일치하지 않는다.
- `allowSessionAgents`: `true`이면 `<subjectId>:<session>` 형식의 세션 `agentId`를 허용한다. 주체 id에는 구분자 `:`를 쓰지 않는다.
- 요청에 `agentId`가 없으면 그 주체의 모호하지 않은 기본 `agentId`(허용 목록에 정확한 항목이 하나면 그 값, 아니면 주체 id)를 쓴다. 암묵적인 대체 id(`mcp-agent`, `unknown-agent`)는 인증 모드에서 쓰지 않는다.
- 허용되지 않은 `agentId`는 상태를 바꾸지 않고 `403 AGENT_ID_FORBIDDEN`과 `{ success: false, code: "AGENT_ID_FORBIDDEN", error, details: { agentId, subjectId } }`로 거부한다. 응답에는 허용 목록이나 토큰 원문을 싣지 않는다.
- 거부된 사칭 시도와 토큰 소유 불일치는 `SecurityAuditLog`에 주체(`principalId`/`subjectId`)·요청 `agentId`·동작(`action`)·엔드포인트(`endpoint`)·분류(`code: "AGENT_ID_FORBIDDEN"`, `reason: "impersonation_denied"`, `agentIdDecision: "agent_id_forbidden"`)로 기록된다. `/api/audit-log`는 기존처럼 관리자 권한으로만 조회한다.
- 하나의 `AGENT_HUB_TOKEN`을 여러 Claude Code 세션에 공유하던 구성은 훅에 `AGENT_HUB_SUBJECT=<subjectId>`를 설정해 `<subjectId>:<session_id>`(세션 id가 없으면 `<subjectId>:<AGENT_HUB_NAME>`)를 `agentId`로 보내도록 이전한다. 토큰에 `allowSessionAgents: true` 또는 `agentIds: ["<subjectId>:*"]`를 설정하거나, 세션 id를 `agentIds`에 명시한다. `AGENT_HUB_SUBJECT`가 없으면 훅은 기존처럼 `session_id` 또는 `AGENT_HUB_NAME`을 그대로 보낸다.
- 인증이 꺼진 로컬 개발 모드(`BUN_GRAPH_DB_AUTH_REQUIRED=false`, 비운영)는 모든 요청을 단일 로컬 주체로 보고 임의의 `agentId`를 허용한다. 이 모드는 신원 보장과 사칭 방지를 제공하지 않으며 기동 후 처음 사용할 때 경고를 남긴다. 운영 환경에서는 인증을 켜고 위 바인딩을 적용한다.

### 점유 정책 (`/api/concurrency`, `/api/workspace`)

쓰기는 자신이 건드리는 속성 범위(`properties`, 생략 시 노드 전체 `*`)를 선언하고, 다른 주체가 그 범위에 가진 살아 있는 점유(워크스페이스 속성 claim, 다른 소유자의 행 락)는 위반(`violations`)으로 보고된다.

- `advisory`(기본): 쓰기는 진행되고 응답의 `occupancy.violations`에 경고로 표시된다.
- `enforce`: 위반이 있으면 쓰기를 거부하고 `409 OCCUPANCY_VIOLATION`(`details`에 보고서)을 반환한다.
- 요청 본문의 `occupancy`는 그 호출만 `enforce`로 강화할 수 있고, 서버가 `enforce`이면 `advisory`로 완화할 수 없다.
- `dryRun: true`(`POST /api/concurrency/claim`, `POST /api/concurrency/commit`)는 실제 호출과 같은 결과(성공 또는 같은 409)를 내되 아무것도 저장하지 않는다. `POST /api/concurrency/occupancy`는 위반 여부와 `allowed`만 조회하는 사전 점검이다.
- 다른 소유자가 살아 있는 행 락을 가진 노드에 대한 `claim`은 모드와 관계없이 항상 `409 ROW_LOCK_CONFLICT`다.
- 속성 범위를 준 커밋의 `expectedVersion`은 그 속성(또는 노드 전체 쓰기)이 해당 버전 이후 바뀌었을 때만 충돌한다. 따라서 서로 겹치지 않는 속성 claim은 같은 기준 버전에서 각각 커밋할 수 있다.

#### 일반 노드 쓰기 (GraphQL, REST, MCP)

HTTP 서버를 거치는 노드·속성 값 쓰기는 모두 같은 점유 정책으로 점검된다. 점검은 노드 저장소 앞에서 일어나므로 어느 경로로 쓰든 동일하다.

- 쓰기 주체는 `X-Agent-Id` 헤더이고, 없으면 인증된 주체(`principal.id`)다. 둘 다 없는 익명 쓰기에는 모든 claim이 남의 것이다. 자기가 가진 claim·행 락은 위반이 아니다.
- 속성 이름은 속성 값이면 그 속성의 `identifier`, 노드 열이면 `content` / `title` / `description` / `metadata`이다. 노드 삭제는 노드 전체(`*`)로 점검한다. 새 노드 생성은 점검하지 않는다.
- claim의 `tableId`가 숫자 id이든 테이블 `identifier`이든 같은 노드로 인식한다.
- `X-Occupancy-Mode: enforce`는 그 요청만 강화한다. 허용되지 않는 값이면 `400 INVALID_OCCUPANCY_MODE`다.
- `enforce`에서 막힌 쓰기는 아무것도 저장하지 않는다. GraphQL 뮤테이션은 `success: false`와 `errors[].code = "OCCUPANCY_VIOLATION"`, REST는 `409`로 응답한다.
- 위반이 하나라도 있었던 응답에는 `X-Occupancy-Report` 헤더가 붙는다. 값은 URI 인코딩한 JSON(`mode`, `allowed`, `properties`, `violationCount`, 최대 20개의 `violations`)이고, `advisory`에서는 경고, `allowed: false`면 차단을 뜻한다.
- 서버 밖에서 쓰는 경우(복원, 마이그레이션, 임베디드·워커 런타임)는 요청 문맥이 없으므로 점검하지 않는다. 일반 쓰기는 미리 보기(dry run)를 지원하지 않으므로, 쓰기 전 확인은 `POST /api/concurrency/occupancy`로 한다.

#### 실시간 점유 보기 (`/studio/occupancy`)

`/studio/occupancy?tableId=<id 또는 identifier>`는 한 표 위의 점유와 쓰기를 실시간으로 보여 주는 페이지다. 큰 표도 보이는 행만 그리며, 셀마다 다음을 표시한다.

- 점유(claim): 에이전트 색과 머리글자. 계획(plan)은 점선 테두리, 두 에이전트 이상이 같은 셀을 노리면 겹침 표시, 행 락은 행 전체 빗금.
- 쓰기: 정상·경고 후 쓰기·차단을 색으로 잠시 강조하고, 값은 그 행만 다시 읽어 갱신한다.
- 옆 패널: 표 전체 미니맵(클릭하면 이동), 에이전트별 점유 셀·쓰기 수(클릭하면 그 에이전트만 강조), 이벤트 기록(클릭하면 그 행으로 이동).
- `활동 따라가기`(기본 켜짐): 최근 4초 동안 활동이 일어난 행들의 중앙값이 화면 가장자리로 밀려나면 그 행을 화면 가운데로 옮긴다. 이동은 1.2초에 한 번까지만 일어난다. 에이전트를 강조 중이면 그 에이전트만 따라간다. 표를 직접 스크롤하거나 미니맵·이벤트를 클릭하면 멈추고, 버튼으로 다시 켠다.
- 이벤트 기록의 `충돌만`은 경고 후 쓰기와 차단된 쓰기만 보여 주고, 지금까지의 충돌 수를 함께 표시한다. `일시정지` 중이거나 포인터가 기록 위에 있으면 목록이 멈추며, 일시정지 버튼에 쌓인 새 항목 수가 표시된다.

페이지가 쓰는 API는 다음과 같다.

- `GET /api/workspace/events?tableId=` — Server-Sent Events. 연결 직후 `ready`(`tableKeys`)를 보내고, 그 표의 이벤트를 `id`·`event`·`data` 프레임으로 보낸다. 이벤트 종류는 `plan`, `claim`(상태 변화 전체), `lock`(`held`/`released`), `change`(커밋된 버전), `write`(일반 노드 쓰기의 `ok`/`warned`/`blocked`와 점유자, 그리고 허브 미러의 `source: "watcher"` 감지), `path`(허브 경로 색인의 `created`/`deleted`/`moved`), `resync`(CRDT 병합으로 다시 읽어야 함; `tableIds`가 있으면 그 표 구독자에게만 전달)다. 이벤트는 트랜잭션이 커밋된 뒤에만 나가고, 롤백되거나 거부된 쓰기·dry run은 보내지 않는다. 15초마다 keep-alive 주석을 보내며, 따라오지 못하는 클라이언트는 연결을 끊어 다시 연결하게 한다.
- `GET /api/workspace/board?tableId=&offset=&limit=` — 행(속성 값 포함, 한 번에 최대 1000행), 열, 살아 있는 claim·plan·행 락, `eventCursor`. 클라이언트는 `eventCursor` 이하의 이벤트를 이미 반영된 것으로 보고 건너뛴다.
- `GET /api/workspace/board/rows?tableId=&nodeIds=1,2` — 지정한 행(최대 500개)의 현재 값. 표에 없는 id는 빠진다.

`write` 이벤트는 요청 문맥이 있거나 구독자가 있을 때만 만들어진다. 이벤트 버스는 서버 프로세스 안에만 있으므로, 여러 서버 인스턴스를 띄우면 각 인스턴스는 자기가 처리한 쓰기만 보낸다. 노드 생성은 이벤트가 없어서, 보기를 연 뒤 추가된 행은 다시 불러와야 보인다.

시뮬레이션 에이전트로 화면을 채워 볼 수 있다. 표가 없으면 행과 함께 만든다.

```bash
pnpm run demo:occupancy -- --base http://127.0.0.1:4420 --table occupancy-demo --rows 3000 --agents 8 --spread 40
```

각 에이전트는 계획 → claim → `X-Agent-Id`로 속성 쓰기 → 완료(커밋)를 반복한다. `--intrusion`(기본 0.15)의 확률로 남의 claim에 쓰고 그중 `--enforce`(기본 0.5) 비율은 `enforce`로 보내 경고·차단을 만들며, `--batch 1`이면 행 락을 잡는 일괄 작업이 함께 돈다. `--spread`는 에이전트들이 함께 일하는 행 범위(시간에 따라 이동)이고 `0`이면 표 전체에 흩어진다. `--hotspot`(기본 0.3)의 확률로 에이전트는 그 범위 가운데 몇 행(`--hotspot-rows`, 기본 3)의 같은 두 열을 노리므로 계획 겹침과 claim 거부가 자주 생긴다. claim을 거부당한 에이전트는 `--pushy`(기본 0.5)의 확률로 그냥 쓰므로, 점유자 쪽에서 경고나 차단이 보인다. 옵션 전체는 `scripts/occupancy-simulator.ts` 머리말에 있다.

### 에이전트 허브 경로 색인 및 미러 (M1)

에이전트 허브 M1은 공간(작업 트리 루트 하나)마다 표 하나를 만들어 경로 색인과 파일 시스템 미러를 유지한다. 공간 등록·조회·트리 조회·SSE 이벤트를 제공하고, M2 경로 점유와 M3 강제 지점(훅·MCP·`pre-commit`)이 이 색인 위에서 동작한다.

- **공간 등록과 목록**: `POST /api/hub/spaces`(`{identifier, rootPath, mode?, ignoreGlobs?, requireLease?, autoWatch?}`)는 루트를 `realpath` 절대 경로로 정규화해 표·`hub_spaces` 행·경로 속성(`kind`, `size`, `mtime`, `contentHash`, `lastWriter`, `lastWriteAt`)·루트 노드(`content = ""`, `kind = "dir"`)를 하나의 트랜잭션으로 만들고 초기 스캔 요약(`scanJobId`, `scan`)을 `201`로 돌려준다. 정규화 결과가 입력 경로와 다르면(예: `/tmp`와 `/private/tmp`) 원래 입력 경로를 `source_root_path`에 저장해 재시작 뒤에도 같은 OS 별칭 경로를 공간으로 해석한다. `GET /api/hub/spaces`는 등록된 공간 목록을 반환한다. `POST /api/hub/spaces`와 `PATCH /api/hub/spaces/:space`는 전역 `admin` 권한이 필요하다. 나머지 `/api/hub/*`는 `space` 쿼리·본문 값, `absPath`의 소속 공간(등록된 공간 중 가장 긴 루트 접두사와 검증 경로), `claimIds`가 속한 공간 표를 표 범위 키로 삼아 기존 `AccessControl`의 표 범위 토큰으로 제한한다.
- **스키마와 노드 표현**: `PathIndexService.ensureSchema()`가 `hub_spaces`와 `parentOf` 관계 타입을 멱등하게 만든다(마이그레이션 버전은 늘리지 않는다). 기존 `hub_spaces`에 `require_lease`나 `source_root_path` 컬럼이 없으면 `PRAGMA table_info(hub_spaces)` 확인 후 `ALTER TABLE`로 멱등하게 추가하고, 저장된 `source_root_path` 별칭을 다시 읽는다. 색인 노드는 `nodes.content`에 공간 기준 정규화 상대 경로(루트는 `""`), `nodes.title`에 마지막 이름을 저장하고, 디렉터리 포함 관계는 `parentOf` 엣지로 표현한다. 각 공간 표의 미러 속성 식별자는 `snake_case` 6개(`content_hash`, `kind`, `last_write_at`, `last_writer`, `mtime`, `size`)이며, REST/MCP JSON 필드는 `camelCase`(`contentHash`, `lastWriter`, `lastWriteAt`)로 노출한다. 기존 camelCase 속성 식별자는 `ensureSchema()`가 멱등하게 마이그레이션한다.
- **경로 정규화와 탈출 차단**: 경로는 `\`를 `/`로 바꾸고 `.`·`..`·중복 구분자를 접으며, 절대 경로·`..` 탈출·심볼릭 링크로 공간 밖을 가리키는 경로·형제 접두사(`/tmp/root2` 대 `/tmp/root`)는 `400 PATH_OUTSIDE_SPACE`로 거부한다. `GET /api/hub/tree?space=&path=&depth=`와 `POST /api/hub/plan`·`claim`·`check`, MCP `hub_tree`·`hub_plan`·`hub_claim`·`hub_check`는 미러의 `resolveValidatedTreePath`/`resolveSpaceForValidatedPath`로 실재 경로·심볼릭 링크 포함 여부와 공간 루트를 검증한다. 루트 별칭 fallback에서도 공간 루트 아래 심볼릭 링크 성분을 대상 경로로 접지 않고 `400 PATH_OUTSIDE_SPACE`로 거부한다. `GET /api/hub/tree`는 요청 경로를 루트로 하는 상대 깊이 노드(`id`, `path`, `name`, `parentPath`, `kind`, `size`, `mtime`, `contentHash`, `lastWriter`, `lastWriteAt`, `depth`, `childCount`)와 additive `occupancy` 롤업(`claims`, `plans`, `locks`, `claimCount`, `planCount`, `lockCount`, 경로별 `direct*`/`subtree*` 카운트)을 반환하며, 없는 공간은 `404 SPACE_NOT_FOUND`, 없는 경로는 `404 PATH_NOT_FOUND`, 잘못된 깊이는 `400 VALIDATION_ERROR`다.
- **초기 스캔**: 공간 루트를 재귀 순회해 `.git`을 항상 제외하고 루트·중첩 `.gitignore`와 공간 `ignoreGlobs`를 적용한다. `.gitignore`는 1 MiB 이하의 일반 파일만 적용하며, 1 MiB를 초과하거나 심볼릭 링크인 `.gitignore`는 건너뛴다. 심볼릭 링크는 따라가지 않고 색인하지 않는다. `maxHashBytes`(기본 16 MiB) 이하의 일반 파일은 SHA-256 `contentHash`를 기록하고 더 큰 파일은 `contentHash: ""`로 크기·수정 시각만 기록한다. 결과는 한 트랜잭션의 배치로 커밋되며(초기 스캔은 이벤트를 발행하지 않는다), 재스캔은 디스크에서 사라진 비-`pending` 항목을 정리하되 `pending` 노드는 보존한다.
- **실시간 감시**: 공간 등록 시 초기 스캔보다 먼저 `fs.watch(root, { recursive: true })`를 붙여 스캔 중 발생한 변경을 놓치지 않고, 받은 이벤트 파일명을 기본 80ms 디바운스로 모아 변경된 경로만 증분 재조정한다. 이벤트 경로에 `.git` 세그먼트가 있으면 즉시 무시하고, 파일명이 없는 이벤트나 `.gitignore` 변경은 전체 스냅샷 재조정으로 폴백한다. 증분 재조정은 후보 경로와 조상 디렉터리의 `.gitignore`·공간 `ignoreGlobs`를 적용해 `lstat`·크기·내용 해시·수정 시각을 비교하고, 새 디렉터리는 하위 트리를 순회해 빠른 `mkdir`+쓰기를 반영하며 심볼릭 링크는 무시한다. 새 경로는 `path`(`created`), 파일 변경은 `write`(`source: "watcher"`, `actorId: null`)와 색인 노드의 `lastWriter: "unknown"`, 삭제는 `path`(`deleted`), 내용 해시가 같고 크기가 0보다 큰 파일의 삭제·생성 짝은 `path`(`moved`, `fromPath`, `path`)로 기록하며 모든 `path` 이벤트에 `nodeId`를 싣는다(빈 파일은 이름 변경으로 짝지지 않는다). 초기 스캔은 `lastWriter`를 기록하지 않으며, 무시된 경로는 색인·이벤트에서 제외된다. 서버는 기동 시 저장된 공간의 감시를 `reconcile: true`로 재개해 오프라인 변경을 반영하고, 루트 디렉터리가 없으면 경고하고 계속한다. 기동 재개 중 재조정이 실패하면 등록된 감시자를 정리한 뒤 오류를 전파한다. OS watcher `error`는 닫고 제한된 지수 백오프로 재생성하며 복구 중 놓친 변경을 전체 재조정하고, 이전 watcher의 지연된 `error` 이벤트는 새 watcher를 종료하지 않는다. 종료 시 컨테이너 해제가 감시자·디바운스·복구 타이머를 정리한다.
- **이벤트 스트림**: `GET /api/hub/events?space=`는 `GET /api/workspace/events`와 같은 SSE 형식을 쓰며, 공간을 지정하면 그 표의 모든 공간 이벤트(`path`, `write`, `plan`, `claim`, `lock`, `change`, `untracked`, `resync`)를, 생략하면 모든 워크스페이스 이벤트를 보낸다. CRDT 병합이 만든 `resync`는 병합으로 바뀐 표를 `tableIds`에 실어 그 표 구독자에게만 전달하고, `tableIds`가 없는 `resync`만 모든 구독자에게 방송한다. `streamWorkspaceEvents`는 두 경로가 공유하는 스트림 헬퍼다.

초기 스캔 기준선은 200개 디렉터리에 500개씩 총 100,000개 파일을 만든 뒤 `SpaceMirror.registerAndScanSpace`로 측정한다. `--db-mode memory`(기본값)는 인메모리 SQLite를, `--db-mode file-wal`은 `mkdtempSync` 임시 디렉터리의 실제 SQLite 파일과 WAL 모드를 사용한다. `--dirs`/`--files-per-dir`로 규모를 줄여 스모크 실행할 수 있고, `--baseline <file> --enforce`로 기준선을 비교하거나 `--write-baseline <file>`로 기준선을 갱신한다.

```bash
pnpm run benchmark:hub:scan -- --db-mode memory
pnpm run benchmark:hub:scan -- --db-mode file-wal
pnpm run benchmark:hub:scan -- --dirs 20 --files-per-dir 50
pnpm run benchmark:hub:scan -- --db-mode memory --baseline docs/qa/baselines/hub-scan.baseline.json --enforce
```

### 에이전트 허브 경로 점유 (M2)

에이전트 허브 M2는 기존 워크스페이스 claim·행 락·점유 정책·이벤트 버스를 그대로 재사용해 경로 범위 점유를 제공한다. 별도의 claim·락 테이블을 만들지 않으며, `PathOccupancyService`와 REST `/api/hub/*` 경로가 게이트웨이 역할을 한다. 점유 판정 서비스는 `node:` 의존성 없이 포터블하게 유지되고 `src/application/hub/index.ts`에서 내보낸다.

- **점유 수명주기와 TTL**: `POST /api/hub/plan`은 계획을 알리고(`phase: "planned"`, 기본 TTL 15분), `POST /api/hub/claim`은 점유를 얻으며(기본 TTL 10분, 충돌 시 모드와 무관하게 `409 WORKSPACE_CLAIM_CONFLICT`), `POST /api/hub/heartbeat`는 claim을 연장하고(기본 TTL 10분), `POST /api/hub/complete`는 인계 요약·선택적 `changedPaths`와 함께 완료하며, `POST /api/hub/abort`는 `claimIds[]` 또는 `all: true`(지정한 `space` 또는 모든 공간)로 중단한다. 모든 변경 메서드는 하나의 SQLite 트랜잭션과 `WorkspaceEventBus.atomically` 안에서 실행되어 실패 시 아무것도 저장되지 않고 이벤트도 나가지 않는다.
- **경로 노드와 `pending`**: `plan`·`claim`은 없는 경로에 대해 `ensurePendingNode`로 `pending` 노드와 누락된 조상 `pending` 노드·`parentOf` 엣지를 만든다. `check`·`context`는 노드를 만들거나 SQLite를 쓰지 않는다. 미러 재스캔과 삭제는 `pending` 노드와 그 조상 경로를 보존한다.
- **점유 메타데이터**: claim의 `tableId`는 공간 표, `nodeId`는 경로 노드, `properties`는 기본 `["*"]`이며 `metadata`에 `scope`(`node`|`subtree`)와 `path`를 저장한다. 디렉터리는 기본 `subtree`, 파일은 요청과 관계없이 항상 `node`이며, 아직 없는 경로에 명시적으로 `subtree`를 요청하면 `pending` 노드에 `subtree`로 저장한다. 잘못된 `scope`는 `400 VALIDATION_ERROR`다.
- **겹침 판정**: `PathOccupancyService`는 같은 공간의 살아 있는 claim과 행 락을 `[space.tableId, space.identifier]` 표 키로 모두 읽어 중복 제거한다. 두 점유는 ① 같은 경로이고 속성 집합이 겹치거나(`*`는 모든 속성과 겹침), ② 한쪽이 `subtree`이고 다른 쪽 경로가 그 엄격한 자손이거나(디렉터리 `subtree`는 아직 색인되지 않은 새 파일 경로도 포함), ③ 활성 행 락은 항상 `subtree` + `*`로 취급될 때 겹친다. 같은 `agentId`의 점유끼리는 겹치지 않는다. 자손 판정은 경로 구분자 경계를 지키므로 `src/`와 `src2/`는 겹치지 않는다.
- **쓰기 판정 `POST /api/hub/check`**: `{space?, absPath | path, agentId, op: "write"|"delete"|"move", mode?, properties?}`를 받아 자기 점유·조상 `subtree` 점유·대상이 디렉터리이거나 `delete`/`move`로 색인된 자손이 있는 경우의 자손 점유·행 락을 판정하고 `{space, path, op, decision, report}`를 반환한다. 판정은 `violations`가 없으면 `allow`, `advisory`에서 위반이 있으면 `warn`(`report.allowed: true`), `enforce`에서 위반이 있으면 `deny`(`report.allowed: false`)다. `report`는 `dryRun: true`이며 각 위반에 점유자 경로(`path`), 요청 경로(`requestedPath`), 점유 범위(`scope`)가 실린다. 서버 모드(`BUN_GRAPH_DB_OCCUPANCY_MODE`)와 공간 모드 중 강제가 있으면 요청 `mode: "advisory"`로 완화할 수 없다.
- **`absPath`와 `space` 범위**: `absPath`는 등록된 공간 중 가장 긴 루트 접두사로 공간을 찾고(`SpaceMirror.resolveSpaceForValidatedPath`), 실재 경로·심볼릭 링크 검증을 거쳐 공간 밖 경로를 `400 PATH_OUTSIDE_SPACE`로 거부한다. 루트 별칭 fallback에서도 공간 루트 아래 심볼릭 링크 성분이 있으면 대상 경로로 바꾸지 않고 `400 PATH_OUTSIDE_SPACE`로 거부한다. `space`와 `path` 조합은 `resolveValidatedTreePath`로 검증한다. 없는 공간은 `404 SPACE_NOT_FOUND`, 없는 claim은 `404 WORKSPACE_CLAIM_NOT_FOUND`, 소유하지 않은 claim은 `409 WORKSPACE_CLAIM_NOT_OWNED`다.
- **작업 문맥 `GET /api/hub/context`**: `space`(필수), `path`(선택, 기본 루트), `handoffLimit`(선택)을 받아 대상 경로·조상 `subtree`·(`path`가 루트이거나 디렉터리·`pending`이면) 자손에 해당하는 `activeClaims`, `plannedIntents`, `activeLocks`, `recentHandoffs`를 반환한다. `recentHandoffs`는 완료·중단·만료된 claim을 `claimId`로 중복 제거해 최신순으로 정렬한다.
- **권한과 영속화**: `/api/hub/*`는 기존 `AccessControl`의 표 범위를 따르며 `space` 쿼리·본문 값뿐 아니라 `absPath`의 소속 공간 표(`resolveHubPathTableId`)와 `claimIds`의 소속 공간 표(`resolveHubClaimTableId`)도 표 범위 키로 해석한다. `POST /api/hub/check`와 `POST /api/hub/hook-telemetry`는 상태를 바꾸지 않는 읽기 작업으로 분류되어 `reader`도 자기 공간 범위에서 호출할 수 있다. `POST /api/hub/report-write`와 `space` 또는 `claimIds`가 있는 `heartbeat`/`complete`/`abort`는 소속 공간 표 범위의 쓰기 작업이며, `space` 없는 `all: true` `abort`는 전역 범위(`tableIds: ["*"]`, 예: `globalWriter`)여야 한다. 이는 MCP `hub_abort`의 `all: true` 범위 규칙과 같고, `claimIds` 기반 `abort`는 각 claim이 속한 공간 표 범위로 해석한다. 서버는 DI 토큰 `AGENT_WORKSPACE_CRDT_SERVICE`·`PATH_OCCUPANCY_SERVICE`로 같은 워크스페이스 서비스와 점유 서비스를 공유하고, `plan`/`claim`/`heartbeat`/`complete`/`abort`와 공간 등록 POST 성공 시 자동 영속화를 위해 `markDirty()`를 호출한다.

### 에이전트 허브 강제 지점 (M3)

에이전트 허브 M3는 M1 경로 색인과 M2 경로 점유 위에서 Claude Code 훅, Git `pre-commit`, MCP `hub_*` 도구가 같은 판정을 사용하도록 연결한다. 허브 밖에서 파일을 고치는 경로는 쓰기 직전 훅 판정과 사후 미러 감지(`untracked`)로 다룬다.

- **쓰기 보고 `POST /api/hub/report-write`**: `{absPath | path, space?, agentId, contentHash?, source?: "hook"|"hub", hookLatencyMs?, nowIso?}`를 받아 대상 노드의 `lastWriter`·`lastWriteAt`·`contentHash`를 갱신하고 `source`가 붙은 `write` 이벤트(`outcome: "ok"`, `properties: ["*"]`)를 발행한다. 경로가 공간 밖이면 `400 PATH_OUTSIDE_SPACE`, 없는 공간은 `404 SPACE_NOT_FOUND`이며, 같은 `(공간, 경로)`의 대기 중 `untracked` 타이머를 취소하고 최근 보고를 기록한다.
- **`untracked` 감지**: 미러가 파일 생성·수정을 감지하면 `WriteReportService`가 최근 보고와 `(space, path, contentHash)`를 대조한다(보고에 해시가 없거나 해시가 비어도 같은 경로면 일치). 일치하는 보고가 `untrackedDelayMs` 창 안에 있으면 소비하고 아무것도 내보내지 않으며, 없으면 `untrackedDelayMs`(기본 `5000ms`) 뒤에 현재 겹치는 점유자를 `{ holderId, kind, claimId, planId }[]`로 담은 `untracked` 이벤트를 발행한다. 보고가 감지 전에 도착해도, 감지 후 지연 창 안에 도착해도 `untracked`는 억제된다.
- **Claude Code 훅 `bin/agent-hub-hook`**: `AGENT_HUB_URL`(미설정 시 모든 이벤트가 무동작 종료), `AGENT_HUB_TOKEN`(Bearer), `AGENT_HUB_NAME`(세션 id가 없을 때의 에이전트 id 대체), `AGENT_HUB_SUBJECT`(설정 시 `<subjectId>:<세션 id 또는 AGENT_HUB_NAME>` 세션 스코프 `agentId`), `AGENT_HUB_TIMEOUT_MS`(기본 `1500ms`)를 읽는다. `PreToolUse`는 `Edit`/`Write`/`MultiEdit`/`NotebookEdit`의 파일 경로로 `POST /api/hub/check`를 호출하고 `deny`면 종료 코드 `0`과 `hookSpecificOutput.permissionDecision: "deny"`·점유자 경로/공지가 담긴 이유를, `warn`이면 `permissionDecision: "allow"`와 `additionalContext` 경고를, `allow`면 빈 출력으로 허용한다. HTTP 200 응답 본문이 JSON 객체가 아니거나(배열·원시값·파싱 실패) 하면 `hookFailure.reason: "invalid_json"`으로, JSON 객체이지만 `decision`이 `"allow"`/`"warn"`/`"deny"`가 아니면 `"invalid_response"`로 텔레메트리를 보내고, `AGENT_HUB_FAIL_CLOSED=true`이면 `permissionDecision: "deny"`(`Invalid Agent Hub check decision`), 아니면 fail-open 경고 후 종료 코드 `0`으로 처리한다. `PostToolUse`는 16 MiB 이하 파일의 SHA-256 `contentHash`, 로컬 해시 시간 `hashMs`, HTTP 응답 시간 `httpRttMs`, 전체 처리 시간 `clientTotalMs`를 측정해 `report-write`로 보낸다. 각 훅은 응답을 지연시키지 않는 사후 `POST /api/hub/hook-telemetry`로 `{hookLatencyMs, hashMs?, httpRttMs?, clientTotalMs?, hookFailure?}` 샘플을 보고하며, `AGENT_HUB_DISABLE_HOOK_TELEMETRY=1`이면 이 보고를 생략한다. `SessionStart`는 `AGENT_HUB_INJECT_CONTEXT=true`일 때만 공간 문맥과 최근 인계를 `additionalContext`로 주입한다(기본 꺼짐). `SessionEnd`와 `Stop`은 해당 에이전트의 모든 점유를 `abort`하며, 선택적 `AGENT_HUB_SPACE`가 있으면 그 공간으로 대상을 제한한다. `AGENT_HUB_FAIL_CLOSED`, `AGENT_HUB_INJECT_CONTEXT`, `AGENT_HUB_SPACE`, `AGENT_HUB_SUBJECT`는 환경 변수이며 `hub_spaces` 컬럼이 아니다. 허브 연결 실패·시간 초과·5xx·404·무효 응답은 기본 허용(fail-open)이며 `stderr`에 경고를 남기고, `AGENT_HUB_FAIL_CLOSED=true`일 때만 `PreToolUse`가 차단 사유와 함께 거부한다.
- **Git `pre-commit` `scripts/hub-pre-commit`**: `AGENT_HUB_URL`이 없으면 즉시 `0`으로 종료한다. 저장소 루트와 스테이징 경로(`git diff --cached --name-status --diff-filter=ACMRDT --find-copies-harder -z`)를 읽어 이름 변경(R)의 이전 경로는 `op: "delete"`, 그 밖의 대상 경로(복사(C)·타입 변경(T) 포함)는 `op: "write"`로 `POST /api/hub/check`를 호출하고, 경고와 차단 사유(경로·점유자·공지·만료 시각)를 `stderr`에 출력한다. `deny`가 하나라도 있으면 종료 코드 `1`로 커밋을 막는다. HTTP 400/401/403(`PATH_OUTSIDE_SPACE`, `VALIDATION_ERROR`, 인증 실패, 권한 거부 등)과 `404` 가운데 코드가 `SPACE_NOT_FOUND`가 아닌 응답(`not_found` 표 범위 은닉 거부 등)은 `DENY` 메시지와 종료 코드 `1`로 차단하고, `allow`/`warn`·네트워크 오류·시간 초과·5xx·`404 SPACE_NOT_FOUND`·200 응답이 JSON 객체가 아니거나 배열이거나 `decision`이 `allow`/`warn`/`deny`가 아닌 경우는 경고(fail-open)와 함께 `0`으로 통과시킨다. 수집한 `{event:"pre-commit", httpRttMs, clientTotalMs}` 샘플은 항목별 요청이 아니라 한 번의 `POST /api/hub/hook-telemetry` 배치(`samples`, 최대 1,000개)로 보고한다. 에이전트 id는 `AGENT_HUB_ID`·`AGENT_HUB_NAME`·`git config user.name`·`"git-pre-commit"` 순으로 정한다.
- **MCP `hub_*` 도구**: 루트 MCP 서버에 `hub_tree`, `hub_plan`, `hub_claim`, `hub_heartbeat`, `hub_complete`, `hub_abort`, `hub_check`, `hub_context`를 등록한다. 각 도구는 2020-12 `outputSchema`, `annotations`, `structuredContent`를 제공하고 `agentId`가 생략되면 인증된 MCP 주체 id를 사용한다. `McpHubServices.mirror` 검증 포트는 경로를 검증하는 `hub_tree`·`hub_plan`·`hub_claim`·`hub_check`·`hub_context`의 필수 요구사항이며, 없으면 fail-closed로 `PATH_VALIDATION_UNAVAILABLE`을 반환한다. 미러가 있으면 REST와 같은 실재 경로·심볼릭 링크 검사를 수행하고, `hub_plan`·`hub_claim`·`hub_check`는 `anchors`(와 `hub_claim`의 `anchorSnapshots`·`anchorSnapshotsByPath`)를 전달하며 `hub_claim`은 스냅숏 생략 시 현재 앵커 해시를 캡처한다. `properties`·`anchors`를 명시적으로 빈 배열이나 공백 항목으로 보내면 스키마(`minItems: 1`, `minLength: 1`) 또는 서비스 검증에서 거부한다. `space` 인자를 받는 도구는 `tableIdArgument: "space"`로 공간 표 범위에 묶인다. `hub_heartbeat`·`hub_complete`·`hub_abort`는 `scope: "table"`이고 `claimIds`에서 소속 공간 표를 해석하거나 `space` 인자로 표 범위를 정한다(`hub_abort`의 `all: true`에 `space`가 없으면 전역 범위이며 `tableIds: ["*"]` 주체가 필요하다). `hub_check`는 `space`가 있으면 표 범위, 없으면 `absPath`의 소속 공간 표로 판정하고 둘 다 없으면 전역 범위가 된다.
- **관측성과 훅 텔레메트리**: `POST /api/hub/hook-telemetry`는 단일 샘플 또는 `samples` 배열(최대 1,000개)을 받아 `hookLatencyMs`·`hashMs`·`httpRttMs`·`clientTotalMs`·`hookFailure{mode,reason}`를 검증하고 `{success:true,data:{recorded}}`를 반환한다. AccessControl에서는 읽기 작업(`read`)으로 분류된다. `hookFailure.reason`은 `MetricsRegistry`에서 제한된 허용 목록(`timeout`, `network`, `invalid_json`, `invalid_response`, `aborted`, `parse_error`, `http_4xx`, `http_5xx`, `http_other`, `http_error`, `unknown`, `other`)으로 정규화한다. `http_<3자리 상태>`는 4xx→`http_4xx`, 5xx→`http_5xx`, 그 외 상태→`http_other`로 접고, 목록에 없는 임의 문자열은 `other`로 접어 Prometheus 라벨 카디널리티를 제한한다. `PathOccupancyService.setTelemetry`는 REST(`rest`)·MCP(`mcp`)·서비스 직접 호출(`service`)의 `check` 결정을 중복 없이 텔레메트리로 전달하고, 미보고 변경(`untracked`) 상관관계용 내부 `check`는 `recordTelemetry: false`로 호출되어 `check` 결정 지표를 오염시키지 않는다. `MetricsRegistry`는 판정 결과(`bun_graph_db_hub_check_decisions_total{decision="allow|warn|deny"}`), 분류 카운터(`bun_graph_db_hub_check_breakdown_total{decision,op,mode,reason,surface}`), 훅 지연(`bun_graph_db_hub_hook_latency_ms`, `bun_graph_db_hub_hook_stage_latency_ms{stage="hash|http_rtt|client_total"}`), 훅 실패(`bun_graph_db_hub_hook_failures_total{mode,reason}`), 미보고 변경(`bun_graph_db_hub_untracked_total`), 미러·감시 지표(`bun_graph_db_hub_scan_duration_ms`, `bun_graph_db_hub_scan_paths_total{kind}`, `bun_graph_db_hub_watch_reconcile_duration_ms{mode}`, `bun_graph_db_hub_watch_pending_paths`, `bun_graph_db_hub_watch_skipped_total{reason}`), 앵커·MCP 지표(`bun_graph_db_hub_anchor_reconcile_total{outcome}`, `bun_graph_db_hub_mcp_tool_calls_total{tool,outcome}`, `bun_graph_db_hub_mcp_tool_duration_ms{tool}`), SSE 지표(`bun_graph_db_sse_active_clients`, `bun_graph_db_sse_dropped_clients_total{reason}`, `bun_graph_db_sse_events_sent_total{type}`), HTTP 라우트·상태 지표(`bun_graph_db_http_route_duration_ms{route}`, `bun_graph_db_http_responses_total{status}`; `normalizeHttpRouteTemplate`로 카디널리티 제한), 옵트인 느린 작업(`bun_graph_db_slow_operations_total`)과 실시간 게이지(`bun_graph_db_hub_active_{spaces,claims,plans,locks}`, `bun_graph_db_hub_watched_spaces`, `bun_graph_db_hub_os_watchers`, `bun_graph_db_hub_reused_watchers`, `bun_graph_db_hub_pending_untracked_timers`, `bun_graph_db_process_resident_memory_bytes`, `bun_graph_db_nodejs_eventloop_lag_ms`, `bun_graph_db_sqlite_wal_size_bytes`, `bun_graph_db_sqlite_wal_checkpoint_duration_ms`)를 Prometheus 텍스트와 `/metrics?format=json` 스냅숏에 노출한다. `StandaloneServer`는 기동 시 `monitorEventLoopDelay({ resolution: 20 })`를 켜고 정상 종료(`cleanup()`)에서 끄며, `/metrics` 스크레이프에서 실제 파일 DB의 `${dbPath}-wal` 크기만 `statSync`로 읽고(`:memory:`는 `0`) 스크레이프 중 `PRAGMA wal_checkpoint`를 실행하지 않는다. `MetricsRegistry.recordSqliteWalCheckpoint`는 마지막 체크포인트 지연 게이지를 갱신한다. `BUN_GRAPH_DB_SLOW_OP_THRESHOLD_MS`가 양의 유한수이면 `PerformanceMonitor`가 연결되어 HTTP 요청(`http.request`), 허브 스캔·감시 재조정·체크(`hub.scan`, `hub.watch.reconcile`, `hub.check`), MCP 허브 도구(`mcp.tool.*`) 지연을 `recordOperationTiming`으로 전달한다.
- **권한과 수명주기**: `POST /api/hub/report-write`는 `space`가 있으면 그 공간 표 범위의 쓰기 작업으로 분류되고, `space` 없이 `absPath`만 있어도 소속 공간 표를 해석해 그 표 범위의 쓰기 작업으로 분류한다. `POST /api/hub/check`는 계속 읽기 작업이다. 성공한 `report-write`는 자동 영속화를 위해 `markDirty()`를 호출한다. `SpaceMirror.close()`/`dispose()`는 공유 `WriteReportService`를 영구 종료하지 않고 `clearPendingTimers()`로 대기 중인 `untracked` 타이머와 최근 보고 상관 기록만 지우며, `WriteReportService.close()`/`dispose()`와 컨테이너 해제가 서비스를 영구 종료하고 타이머를 정리한다.

### 에이전트 허브 트리 보기 (M4)

에이전트 허브 M4는 공간의 경로 트리를 실시간으로 보여 주는 `/studio/hub` 페이지와 한 번에 읽는 스냅숏 API, 시뮬레이터를 제공한다. DOM 없는 `HubTreeState`가 경로 트리·점유·계획·락·충돌·미추적 상태와 디렉터리 롤업을 계산하고, 브라우저 클라이언트는 가상화 고정 행 그리드로 보이는 행만 그린다.

- **일관된 스냅숏 `GET /api/hub/board?space=`**: 공간의 인덱스 노드 전체(`id`, `path`, `name`, `parentPath`, `kind`, `size`, `mtime`, `contentHash`, `lastWriter`, `lastWriteAt`, `depth`, `childCount`)와 살아 있는 `claims`, `plans`, `locks`, `serverTime`, `eventCursor`를 한 응답으로 돌려준다. `eventCursor = events.lastEventId()`를 SQLite를 읽기 전에 동기적으로 캡처하므로, 클라이언트는 이 값 이하의 SSE 이벤트를 이미 반영된 것으로 보고 건너뛴 뒤 이후 이벤트만 적용한다. `GET /api/hub/tree`는 그대로 유지되며, 이 엔드포인트는 `space`가 없으면 `400 VALIDATION_ERROR`, 없는 공간은 `404 SPACE_NOT_FOUND`, GET 외 메서드는 `405`를 돌려준다. 권한은 `GET /api/hub/tree?space=`와 같이 공간 표 범위로 제한된다.
- **실시간 트리 보기 `/studio/hub?space=`**: 공간을 고르면 `GET /api/hub/board?space=` 스냅숏을 먼저 읽고 `GET /api/hub/events?space=` SSE(`path`, `write`, `claim`, `plan`, `lock`, `change`, `untracked`, `resync`)를 이어서 적용한다. 행 높이 28px 가상 그리드는 화면에 보이는 행과 오버스캔만 DOM으로 유지하고, `requestAnimationFrame`으로 렌더를 합친다. 각 행은 들여쓰기·펼침 표시(`▾`/`▸`)·종류 배지(`dir`/`file`/`pending`)·점유 칩(에이전트 색·머리글자·`node`/`subtree` 범위)·계획·락·쓰기 결과(`ok`/`warned`/`blocked`)·미추적 표시·마지막 쓰기 주체와 출처 배지(`hook`/`hub`/`watcher`/`unknown`)를 보여 준다.
- **접기/펼치기와 디렉터리 롤업**: 기본으로 루트와 최상위 디렉터리가 펼쳐지며 `모두 펼치기`·`모두 접기`·행 클릭으로 바꾼다. 모든 디렉터리(접힌 디렉터리 포함)는 하위 트리의 `directClaimCount`·`subtreeClaimCount`, `directPlanCount`·`subtreePlanCount`, `subtreeConflictCount`(경고/차단 쓰기 플래시 + `untracked` + 서로 다른 에이전트의 겹치는 점유/계획), `subtreeUntrackedCount`, `subtreeLockCount`, `hasSubtreeActivity`를 계산해 롤업 칩(`점유 N`, `계획 N`, `충돌 N`, `미추적 N`)으로 표시한다. 그래서 접힌 디렉터리에도 하위 충돌이 보인다. 롤업은 상태가 바뀐 뒤에만 다시 계산하고 캐시한다.
- **경로 검색**: 검색 입력은 대소문자를 구분하지 않는 경로 부분 문자열 매칭을 디바운스해 적용하고, 일치 경로와 그 조상 디렉터리를 함께 펼쳐 보여 준다. 조상은 문맥 행으로 표시하며 원래 접힘 상태는 검색을 지우면 그대로 복원된다.
- **활동 따라가기·충돌만 거르기·에이전트**: `/studio/occupancy`의 동작을 재사용한다. 최근 4초 활동의 보이는 행 중앙값으로 따라가며 직접 스크롤·클릭하면 멈추고 `활동 따라가기` 버튼으로 다시 켠다. 이벤트 기록은 `전체`/`충돌만`(`warn`·`block`·`untracked`)과 충돌 수, `일시정지`, 일시정지·호버 중 대기 개수를 표시한다. 에이전트 목록은 점유·계획 수, 쓰기 정상/경고/차단 횟수, 마지막 활동 시각을 보여 주며 클릭하면 그 에이전트를 강조하고 따라가기 대상을 좁힌다. 상태 표시줄은 전체 경로 수, 보이는 행 수, 점유, 계획, 락, 충돌, 미추적, 이벤트 수와 연결 상태를 보여 준다.
- **진단 드로어(`진단` 버튼)**: 상태 표시줄의 `진단` 토글(`data-role="diagnostics-toggle"`, `aria-expanded`, `aria-controls="hub-diagnostics-panel"`)은 가상화 행 컨테이너 바깥에 고정 배치된 접이식 패널(`hidden` 기본)을 연다. 패널은 `HubTreeState.eventToApplyStats()`의 `count`·`p50Ms`·`p95Ms`·`maxMs`와 SLI-11 상태(`<=200ms` Pass, `201..500ms` Warn, `>500ms` Fail, 표본 없음 `-`), 스트림 상태, `eventCursor`, `eventCount`, 활성 공간 식별자, 실시간 `nodes`·`claims`·`plans`·`locks`·`untracked`를 표시한다. 패널이 열려 있을 때만 기존 250ms 렌더 루프에서 갱신하며 별도 폴링 타이머를 만들지 않고, 행 가상화 상한(DOM 행 `<=80`)을 유지한다.
- **정적 셸과 권한**: `/studio/hub`, `/studio/hub.css`, `/studio/hub.js`는 `/studio`·`/studio/occupancy*`와 같은 CSP(`script-src 'self'`)와 버전 ETag `304` 캐시를 쓰는 내장 자산이며, 익명 GET으로 열 수 있다. 공간 목록·보드·SSE·이벤트 데이터 호출은 기존 `AccessControl`의 Bearer 토큰과 공간 표 범위 검사를 그대로 받는다. 401/403이면 같은 화면에서 Bearer 토큰을 입력할 수 있고, 토큰은 Studio와 같은 `sessionStorage` 키(`bun_graph_db_token`)를 쓴다.
- **시뮬레이터 `pnpm run demo:hub`**: 서버에 공간이 없으면 실제 임시 디렉터리 트리를 만들어 공간으로 등록하고(종료 시 임시 루트 삭제, 기존 공간은 그 루트 재사용), 가상 에이전트가 `plan` → `claim` → `check` → 실제 파일 쓰기 + `report-write` → `heartbeat` → `complete`를 반복한다. 같은 인기 경로를 함께 노려 `409` claim 충돌과 `check` 경고·차단을 만들고, 남의 점유에 보호된 노드 속성 쓰기를 시도해 `warned`/`blocked` `write` 이벤트를 발생시키며, 일부 파일은 보고 없이 직접 고쳐 미러의 `untracked` 이벤트를 유도한다. 옵션은 `--base`(기본 `http://127.0.0.1:4141`), `--space`(기본 `hub-demo`), `--root`, `--files`(기본 `200`, `--files 10000`으로 규모 테스트), `--agents`(기본 `6`), `--mode`(`advisory`|`enforce`, 기본 `advisory`), `--duration`(초, 기본 `0`=Ctrl-C까지), `--interval`(ms, 기본 `400`), `--token`이다.

```bash
pnpm run demo:hub -- --base http://127.0.0.1:4141 --space hub-demo --files 200 --agents 6 --mode advisory
```

### 에이전트 허브 정밀화 (M5)

에이전트 허브 M5는 파일 내부 앵커 단위 점유, 공간별 `requireLease` 강제, 공간 여러 개 동시 감시 최적화를 제공한다. 앵커 추출기는 `node:` 의존성이 없는 포터블 모듈이며 `src/application/hub/index.ts`에서 내보낸다.

- **앵커 추출 `AnchorExtractor`**: `extractAnchorsFromContent(relPath, content)`는 Markdown(`.md`, `.markdown`, `.mdx`)의 ATX 제목(`#`..`######`)을 펜스 코드 블록(백틱 3개 이상 또는 `~~~`) 밖에서 추출해 `md:<슬러그>` 앵커를 만든다. 슬러그는 소문자로 바꾸며 유니코드 문자·숫자를 보존하고 공백·구두점을 `-`로 축약하며, 중복 제목은 `-2`, `-3`으로 구분한다. 섹션 본문은 같은 또는 더 높은 단계의 다음 제목 전까지이며, 공백을 축약한 본문의 SHA-256 `contentHash`를 기록한다(빈 본문은 `""`). TypeScript/JavaScript(`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`)는 주석·문자열·템플릿 리터럴·정규식 리터럴을 경량 스캐너로 가린 뒤 톱레벨/export 선언(`function`, `class`, `interface`, `type`, `enum`, `const`/`let`/`var`)과 톱레벨 클래스 메서드를 `ts:Symbol` 또는 `ts:ClassName.methodName`으로 추출한다. 지문은 선언 시작부터 대응 중괄호/세미콜론 블록까지의 공백 축약 본문에서 선언 식별자 이름을 제외해 계산하므로, 본문이 같으면 심볼 이름만 바꿔도 `contentHash`가 같다. `normalizeAnchorName`은 `md:`/`ts:`/`*` 접두사와 유니코드를 보존한 채 앞뒤 공백만 다듬는다.
- **앵커 겹침과 `anchors` 별칭**: `POST /api/hub/plan`, `claim`, `check`는 `properties` 대신 `anchors` 배열을 받을 수 있고 둘 다 오면 합쳐 정규화한다. `properties`·`anchors`를 생략하면 기본 `["*"]`이지만, 명시적으로 빈 배열(`[]`)을 보내거나 공백만 있는 항목을 포함하면 `400 VALIDATION_ERROR`로 거부한다. 앵커 점유는 기존 `findPropertyOverlap` 겹침 규칙을 그대로 따르며, 같은 파일의 서로 다른 앵커(`md:intro`와 `md:api`, `ts:alpha`와 `ts:beta`)는 여러 에이전트가 동시에 점유할 수 있고 앵커 전용 점유는 노드 전체 행 락을 잡지 않는다. 같은 앵커끼리는 `409 WORKSPACE_CLAIM_CONFLICT`, 파일 단위 `*`는 모든 앵커와 겹치고, 부모 디렉터리 `subtree` 점유는 하위 파일 앵커와 겹친다. `claim`에 `anchorSnapshots`(`앵커 이름 → contentHash`)를 주면 앵커 전용 claim의 `metadata.anchorSnapshots`에 저장되며, HTTP `claim`은 생략 시 미러(`SpaceMirror.extractAnchors`)로 현재 파일에서 스냅숏을 캡처한다. `GET /api/hub/anchors?space=&path=`는 파일의 현재 앵커를 읽기 전용으로 반환한다.
- **앵커 이름 변경 보존 규칙**: `PathOccupancyService.reconcileAnchors(space, relPath, nextAnchors)`는 해당 파일의 살아 있는 앵커 전용 claim을 새 추출 결과와 대조한다. 이름이 남은 앵커는 그대로 유지하며 스냅숏 해시만 갱신한다. 이름이 사라진 앵커는 ① 새로 나타났고 ② 다른 활성 claim이 점유하지 않았고 ③ 비어 있지 않은 `contentHash`가 사라진 앵커의 스냅숏 해시와 같으며 ④ 유일하게 1:1로 대응하고 다른 사라진 앵커가 같은 대상을 유일하게 노리지 않을 때만 새 앵커 이름으로 이관한다. 이때 claim `properties`를 새 이름으로 바꾸고 `metadata.renamedAnchors`에 `{from, to, reason: "content-hash-match"}`를 추가하며 스냅숏을 갱신하고 갱신된 `claim` 이벤트를 발행한다. 그 밖의 경우(일치 0개 또는 2개 이상, 빈 본문 지문, 다른 에이전트가 대상 앵커를 이미 점유, 본문 변경 후 이름 변경)는 추측하지 않고 기존 앵커 이름을 점유에 유지하며 `metadata.missingAnchors`에 표시한다. 미러는 감시 중 추적 대상 Markdown/TS/JS 파일이 생성·수정되고 그 파일에 활성 앵커 claim이 있으면 `maxHashBytes` 이하의 파일을 읽어 앵커를 다시 추출하고 `reconcileAnchors`를 호출한다.
- **`requireLease` 강제**: `hub_spaces`는 `require_lease INTEGER NOT NULL DEFAULT 0 CHECK (require_lease IN (0, 1))` 컬럼을 가진다. `PathIndexService.ensureSchema()`는 새 DB에 이 컬럼을 포함해 만들고, 기존 M1~M4 DB에는 `PRAGMA table_info(hub_spaces)` 확인 후 `ALTER TABLE`로 멱등하게 추가한다. `mode: "enforce"`이고 `requireLease: true`인 공간에서 남의 점유 위반이 없지만 요청 에이전트의 덮는 활성 lease(같은 경로의 요청 속성을 덮는 claim 또는 `*` claim/행 락, 조상 `subtree` claim/행 락)가 없으면 `check`는 `decision: "deny"`, `report.allowed: false`, `reason: "LEASE_REQUIRED"`와 `holderId: "lease-required"` 위반 항목을 반환한다. `advisory` 모드이거나 `requireLease: false`이면 아무도 점유하지 않은 경로의 쓰기는 기존처럼 `allow`다. `POST /api/hub/spaces`는 `requireLease`를 받고, `PATCH /api/hub/spaces/:space`는 `mode`/`requireLease`/`ignoreGlobs`를 갱신하며 `POST /api/hub/spaces`와 같이 전역 `admin` 권한이 필요하다.
- **다중 공간 감시 최적화**: `SpaceMirror`는 중첩된 공간들을 감시 루트별 단일 OS `FSWatcher`로 묶는다. 공간을 감시하기 시작하면 부모 루트를 감시하는 기존 watcher에 붙고, 부모가 먼저 떠 있으면 새 공간이 그 watcher를 재사용하며, 부모가 나중에 시작하면 내부 자식 watcher들을 흡수해 닫는다. OS 이벤트는 절대 경로로 바꿔 각 공간 루트 안에 들어가는 공간에만 자체 상대 경로로 라우팅하고 공간별 디바운스로 증분 재조정한다. 루트 공간 감시를 멈추면 소유 watcher를 닫고 남은 공간들을 가장 작은 포괄 루트(예: 자식 공간별 watcher)로 승격해 이벤트를 계속 받게 하며, `close()`/`dispose()`는 모든 watcher와 타이머를 정리한다. `startWatching(space, { reconcile: true })`는 watcher를 붙인 뒤 전체 스냅샷을 재조정해 오프라인 변경을 즉시 반영한다. `getWatcherStats()`는 `watchedSpaces`, `activeOsWatchers`, `reusedWatchers`(`watchedSpaces - activeOsWatchers`, 최소 0), `watcherErrors`, `watcherRecoveries`, `deadOsWatchers`를 반환한다.

### 성능 기준선 및 회귀 게이트

허브 성능 기준선 JSON은 `docs/qa/baselines/`에 버전 관리하며, 공용 비교 스키마와 이중 임계값 판정은 `scripts/hub-benchmark-baseline.ts`가 제공한다. 중앙값 회귀 >15%·p95 회귀 >20%가 각각 5ms 절대 하한과 함께 성립하거나 단일 샷 `maxAbsoluteMs`를 초과하면 실패로 판정하고, RSS는 베이스라인 대비 +20%·+32 MiB 이상이면 경고, 768 MiB를 초과하면 실패로 판정한다. `--enforce`는 실패가 있을 때 종료 코드 `1`을 반환하고 경고만 있으면 `0`을 반환한다.

```bash
# 허브 스캔·증분 감시·1만 경로 보드 기준선 게이트
pnpm run benchmark:hub:scan -- --db-mode memory --baseline docs/qa/baselines/hub-scan.baseline.json --enforce
pnpm run benchmark:hub:watch -- --iterations 5 --baseline docs/qa/baselines/hub-watch.baseline.json --enforce
pnpm run benchmark:hub:board -- --nodes 10000 --baseline docs/qa/baselines/hub-tree-10k.baseline.json --enforce

# 기준선 재기록
pnpm run benchmark:hub:scan -- --write-baseline docs/qa/baselines/hub-scan.baseline.json
pnpm run benchmark:hub:watch -- --write-baseline docs/qa/baselines/hub-watch.baseline.json
pnpm run benchmark:hub:board -- --write-baseline docs/qa/baselines/hub-tree-10k.baseline.json

# 코어 핫패스 회귀 게이트
pnpm run benchmark:hotpaths:enforce
```

- `benchmark:hub:watch`는 10만 경로 공간을 `autoWatch: true`로 등록하고 유한 스크래치 파일 프로브로 OS 감시자 준비를 확인한 뒤 create/modify/move/delete 지연과 `fullReconciles === 0`을 검증한다.
- `benchmark:hub:board`는 실제 SQLite `PathIndexService` 공간에 활성 claims/plans/locks를 구성하고 `GET /api/hub/board` 응답·파싱·`HubTreeState` 처리·200회 라이브 갱신을 측정한다.
- `benchmark:hotpaths:enforce`는 `docs/qa/baselines/hotpaths.baseline.json`을 `--profile ci --baseline ... --enforce`로 비교한다.

---

## 2. 인증, 역할 및 테이블 범위 접근 제어

`AccessControl`은 외부 엔드포인트(`/graphql`, `/mcp`, `/sub/:tableId/mcp`, `/api/*`, `/schema*`)에 대해 **기본 닫힘(closed-by-default)** 정책을 적용한다. 익명 접근은 `OPTIONS`(허용된 CORS `Origin` preflight `204` / 비허용 `Origin` `403`), `/`, `/health`, `/api/health`, 그리고 Studio 정적 UI 셸(`/studio`, `/studio.css`, `/studio.js`, `/studio/occupancy*`, `/studio/hub*` — 실제 데이터 호출 시 Bearer 토큰 필요)에만 허용된다.

### 역할(`AccessRole`)과 테이블 범위(`tableIds`)

```json
{
  "tok_orders_reader": {
    "id": "agent-orders-ro",
    "role": "reader",
    "tableIds": ["orders"]
  },
  "tok_orders_writer": {
    "id": "agent-orders-rw",
    "role": "writer",
    "tableIds": ["orders"]
  },
  "tok_platform_admin": {
    "id": "ops-admin",
    "role": "admin",
    "tableIds": ["*"]
  }
}
```

- **`reader`**: 허용된 테이블 범위 내 조회(`Query`, `GET /api/*`, `POST /api/nodes/hybrid-search`, `POST /api/nodes/shortest-path`, 읽기 전용 MCP `tools/call` 및 `tools/list`).
- **`writer`**: 허용된 테이블 범위 내 노드·속성·임베딩·관계 생성/수정/삭제 (`strength` 및 `confidence`는 SQLite 제약에 맞춘 `0..4` 정수 범위 검증).
- **`admin`**: 테이블·속성 타입·관계 타입·템플릿 DDL, 스키마 산출물(`/schema*`), JSONL 백업·복원(`exportJsonl`, `importJsonl`, `inspectJsonlBackup`), 표 동기화 관리(`/api/tabular-sync*`).
- **테이블 ID·식별자 자동 정합**: 토큰의 `tableIds`에 사람이 읽기 쉬운 테이블 `identifier`(`"orders"`)를 지정하든 숫자 `id`(`"1"`)를 지정하든, 런타임이 `tableId`, `tableIdentifier`, `nodeId`(소속 테이블 역추적) 요청과 양방향으로 대조한다. 허용되지 않은 타 테이블 리소스는 존재 여부를 노출하지 않도록 `404 Not Found`로 거부한다.
- **GraphQL 루트 필드별 AST 격리**:
  - 쿼리에서 실제로 참조하지 않는 미사용 `variables`에 `tableId`를 넣어도 전역 쿼리(`tables`, `deleteTable` 등) 권한이 부여되지 않는다(`403 forbidden`).
  - 하나의 GraphQL 요청에 여러 루트 필드를 묶을 때 어느 한 필드라도 범위가 없거나 전역 작업이면 전역 범위(`*`)를 요구한다.
  - 파일 시스템 백업/복원 및 전역 DDL 루트 필드는 `tableIds` 인수를 포함하더라도 항상 `admin` 역할을 요구한다.

자격 증명은 `Authorization: Bearer <token>` 또는 `X-API-Key: <token>` 헤더로 전달한다.

---

## 3. 스키마 마이그레이션(`v1..v17`) 및 동적 스키마 감사

### 순방향 마이그레이션 운영 원칙

서버 기동 시 `DatabaseMigrationRunner`가 `schema_migrations` 원장을 확인하고 미적용 마이그레이션(`v1..v17`)을 각 버전별 단일 트랜잭션으로 적용한다.

- 주요 최신 마이그레이션:
  - `v11` (`node-attributes-typed-value-num`): `node_attributes.value_num` 수치·날짜 투영 컬럼 및 부분 B-Tree 인덱스
  - `v12` (`fts-attributes-and-relation-traversal-indexes`): 속성 FTS5 색인 및 방향별 그래프 탐색·`relation_type_id` pushdown 복합 인덱스
  - `v13` (`persistent-node-embeddings`): `node_embeddings` Float32 BLOB 저장소 및 `node_embedding_revisions` 캐시 무효화 카운터 트리거
  - `v14` (`optimize-eav-indexes-and-write-triggers`): `node_attributes` 커버링 복합 인덱스 및 `node_embeddings` 테이블 변경 시에만 갱신되는 조건부 개정 트리거
  - `v15` (`unified-lease-store`): 통합 `leases` 테이블 스키마 생성 및 기존 claim·행 락 멱등 이관(세부 계약은 [점유 프로토콜 v1](../architecture/occupancy-protocol.md))
  - `v16` (`durable-workspace-events`): 영속 `workspace_events`·`workspace_event_seq` 원장 생성 및 SSE `Last-Event-ID` 재개 지원
  - `v17` (`retire-legacy-occupancy-tables`): pre-`v15` 레거시 점유 행을 `leases`로 이관한 뒤 `agent_workspace_claims`·`node_locks` 테이블 드롭
- **Fail-Closed 보호**: 데이터베이스에 현재 바이너리가 알 수 없는 상위 버전이 기록되어 있거나 기존 버전 이름이 불일치하면 즉시 연결을 닫고 기동을 중단한다. 업그레이드 전에는 반드시 SQLite 파일 또는 JSONL 백업을 먼저 확보한다.

### 동적 테이블 스키마 정합성 감사

모든 노드 속성 쓰기(GraphQL 단일/배치, REST, JSONL 복원)는 `NodeAttributeSchemaGate`를 통과하며 미등록 속성 키, 타입 불일치, 필수값 누락, `format` / 범위 위반을 사전 차단한다.

기존 저장 데이터에 대한 비파괴 정합성 감사는 다음 REST 경로로 수행한다:

```bash
curl -H "Authorization: Bearer <token>" \
  http://localhost:4141/api/tables/<tableId>/schema/audit
```

응답은 테이블의 현재 `TableSchemaProjection`(`versionHash`) 기준으로 누락된 필수 속성, 타입 변환 불일치, 알 수 없는 속성 레코드 건수와 상세 목록을 반환한다.

---

## 4. 영속 벡터 임베딩 및 4-신호 하이브리드 검색 운영

### 노드 임베딩 저장 및 일괄 적재

노드 임베딩은 `node_embeddings` 테이블에 Little-Endian `Float32Array` BLOB과 사전 계산된 L2 `norm`으로 영속화되며, 인메모리에서는 `(dimension, model)` 버킷별 연속(contiguous) `Float32Array` 슬랩과 `node_embedding_revisions` 카운터로 동기화된다.

- **단건 저장/조회/삭제**:
  - GraphQL: `setNodeEmbedding`, `nodeEmbedding`, `removeNodeEmbedding`
  - REST: `PUT /api/nodes/:nodeId/embedding`, `GET /api/nodes/:nodeId/embedding`, `DELETE /api/nodes/:nodeId/embedding`
- **대량 적재 권장 경로 (`batchSetNodeEmbeddings`)**:
  - 수백~수천 건의 임베딩을 적재할 때는 단일 SQLite `IMMEDIATE` 트랜잭션으로 처리하는 GraphQL `batchSetNodeEmbeddings`를 사용해 커밋 오버헤드와 슬랩 재구성을 최소화한다.
- **차원·모델 관리**:
  - 동일 테이블 내에서도 모델 전환 과도기에 서로 다른 `(dimension, model)` 임베딩이 공존할 수 있으며, 검색 시 `queryVector.length`와 일치하는 차원(및 지정된 `model`) 버킷만 정확 코사인 스캔 대상이 된다.

### 4-신호 RRF 하이브리드 검색

`hybridSearchNodes` (GraphQL) 및 `POST /api/nodes/hybrid-search` (REST)는 다음 4가지 신호를 Reciprocal Rank Fusion(RRF)으로 결합한다:

1. **그래프 탐색 제약 (`graph`)**: `anchorNodeIds`, `maxDepth`, `direction`, `relationTypes`, `includeAnchors` 기준 N-hop 연결 후보 및 홉 거리 점수
2. **타입 속성 필터 (`filterQuery`)**: `NodeAttributeSchemaGate` 타입과 `value_num` 부분 인덱스를 활용하는 수치·문자열 필터
3. **전문 검색 (`textQuery`)**: `node_search_fts` + `node_attribute_search_fts` FTS5 BM25 순위
4. **의미 벡터 검색 (`vector`)**: 영속 `Float32Array` 정확 코사인 유사도 (`BoundedTopKCollector` `O(N log K)`)

---

## 5. JSONL 백업 및 재해 복구

JSONL 백업·복원은 Git 추적, 스키마 이관, 버전 업그레이드 전후 재해 복구에 사용하는 표준 논리 백업 경로이며 **`admin` 역할**이 필요하다.

### 백업 내보내기 (`exportJsonl`)

```graphql
mutation ExportFullBackup {
  exportJsonl(
    input: {
      outputDir: "/var/backups/bun-graph-db/2026-11-27"
      includeSchema: true
      includeRelations: true
      includeEmbeddings: true
      prettyPrint: false
    }
  ) {
    success
    outputDir
    stats {
      tablesExported
      nodesExported
      relationsExported
      embeddingsExported
      totalBytes
    }
    errors
  }
}
```

- `tableIds` 또는 `tableIdentifiers`를 지정하면 선택한 테이블만 부분 백업할 수 있다.
- `includeEmbeddings: true`를 지정하면 `embeddings.jsonl`이 함께 기록되고 `manifest.json`에 `hasEmbeddings: true`가 추가된다. 생략 시 기본 `manifest.json` 포맷과 바이트 호환성을 그대로 유지한다.
- 모든 파일 쓰기는 동일 디렉터리 임시 파일 기록 후 원자적 `rename`으로 교체되어, 도중 실패 시 직전 유효 스냅샷을 훼손하지 않는다.

### 백업 검증 및 복원 (`inspectJsonlBackup` / `importJsonl`)

복원 전 `inspectJsonlBackup(inputDir: ...)` 쿼리로 매니페스트와 테이블 목록을 먼저 점검한 뒤 `importJsonl`을 실행한다.

```graphql
mutation RestoreFullBackup {
  importJsonl(
    input: {
      inputDir: "/var/backups/bun-graph-db/2026-11-27"
      conflictResolution: OVERWRITE
      validateSchema: true
    }
  ) {
    success
    stats {
      tablesImported
      nodesImported
      nodesUpdated
      nodesSkipped
      relationsImported
      embeddingsImported
    }
    warnings
    errors
  }
}
```

- **빈 DB / ID 시프트 환경 완전 복원**: 대상 DB에 테이블·커스텀 속성·관계 타입이 미리 없거나 자동 증가 ID가 달라진 상태에서도 `schema.jsonl` -> `tables/*.jsonl` -> `relation-types.jsonl` & `relations.jsonl` -> `embeddings.jsonl` 순서로 스키마, 정규화된 속성값, 리매핑된 노드 간 관계, 영속 임베딩을 일괄 복원한다.
- **충돌 정책 (`conflictResolution`)**:
  - `SKIP`: 동일 `(table, content)` 노드 및 기존 관계·임베딩이 있으면 건너뜀
  - `OVERWRITE`: 기존 노드의 제목·내용·속성값과 관계·임베딩을 백업 값으로 갱신
  - `MERGE`: 기존 노드의 제목·내용은 유지하고 백업에 포함된 속성·임베딩을 병합 갱신

---

## 6. 단방향 표 형식 동기화(Tabular Sync) 운영

표 형식 동기화는 그래프 테이블 변경을 로컬 Excel(`.xlsx`) 또는 Google Sheets로 단방향 내보내는 영속 작업 큐(`tabular_sync_jobs`)로 동작한다.

- **상태 조회**: `GET /api/tabular-sync-status` (전역 `admin` 권한 필요)
  - 작업 상태: `queued`, `running`(60초 임대), `retry_wait`(1초~60초 지수 백오프, 최대 5회), `paused`, `succeeded`, `failed`
- **운영자 수동 제어**:
  - 일시 중지: `POST /api/tabular-sync-status/:tableIdentifier/pause`
  - 재개: `POST /api/tabular-sync-status/:tableIdentifier/resume`
  - 실패 작업 즉시 재시도: `POST /api/tabular-sync-status/:tableIdentifier/retry`
- 프로세스 비정상 종료 후 재기동하면 만료되거나 중단된 `running` 임대가 자동으로 재시도 대기열로 복구된다.

---

## 7. 일상 상태 점검 및 배포 전 품질 게이트

### 런타임 헬스체크

- **HTTP Liveness**: `GET /health` 및 `GET /api/health` (익명 허용)
- **교차 플랫폼 검증([.github/workflows/cross-platform.yml](../../.github/workflows/cross-platform.yml))**: `ubuntu-latest`·`macos-latest`·`windows-latest` 매트릭스에서 Node 26·pnpm 12.21.0으로 `check:docs`, `typecheck`, `node --check bin/agent-hub-hook && node --check scripts/hub-pre-commit`, 그리고 `cross-platform-paths`·허브 M1~M5·텔레메트리·훅 장애·보안·`pm-observability` 테스트를 실행한다. 로컬에서는 `.github/workflows/cross-platform.yml` YAML 파싱과 `tests/unit/cross-platform-paths.test.ts`를 검증하며, 원격 Ubuntu/Windows 실행 결과는 푸시 후 워크플로에서 확인한다.
- **Web Studio UI (`<graph-memory-workspace>`)**: `GET /studio` (`/studio.css`, `/studio.js` 및 정적 `./public/index.html` 미존재 시 `GET /` 폴백)에서 테이블·개요·보드·그래프·타임라인·인라인/관계 편집 및 `/health`·`/metrics`·`/api/audit-log` 운영 감사 뷰 제공
- **Prometheus & JSON 관측성([MetricsRegistry.ts](../../src/presentation/http/observability/MetricsRegistry.ts))**: `GET /metrics`(OpenMetrics/Prometheus 텍스트, `?format=json` JSON 스냅샷, 전역 `admin` 권한 필요). 허브 판정·훅·미러·감시·앵커·MCP 도구·SSE 지표, 라우트 템플릿별 HTTP 지연·상태 코드(`httpRouteDurationMs`, `httpByStatus`), 옵트인 느린 작업(`slowOperations`)과 실시간·런타임 게이지(`runtime`, `hub.pendingUntrackedTimers`)가 함께 노출되며, 훅 텔레메트리는 `POST /api/hub/hook-telemetry`로 수집한다.
- **동적 토큰 회전·만료 & 보안 감사 로그([SecurityAuditLog.ts](../../src/application/security/SecurityAuditLog.ts))**: `AccessControl.registerToken` / `revokeToken` / `listPrincipals` / `expiresAt` 만료 검사 및 `GET /api/audit-log`(전역 `admin` 권한 필요)
- **컨테이너 & 엣지 배포**: [Dockerfile](../../Dockerfile) (`node:26-slim`, `/data` 볼륨, `/health` 헬스체크) 및 [deploy/cloudflare/wrangler.jsonc](../../deploy/cloudflare/wrangler.jsonc) 제공
- **배포 아티팩트 계약 검증**: `pnpm run release:check` (`dist/core/index.js`·`dist/ui/index.js`·`dist/feedback/index.js` 도달 번들 그래프의 외부/Node 의존성 0·비보호 `process.env` 0, `dist/embedded/index.js` `node:*` 0과 `@oa-sdk/openapi-projection-contract` 번들 포함, `dist/index.js` 투영 계약 번들, 전체 `exports`/`bin`/`.d.ts` 검증)
- **GraphQL 상태 점검**:
  ```graphql
  query {
    healthCheck {
      status
      database
      version
      timestamp
    }
  }
  ```

### 배포 및 커밋 전 검증 체크리스트

변경 배포 또는 릴리스 커밋 전에는 다음 명령이 모두 통과해야 한다:

```bash
# 1. 정적 품질 게이트 (임베디드 에셋 + 문서 검증 + 런타임 버전 + Biome + TypeScript + GraphQL codegen + 번들 빌드)
pnpm run check:static
pnpm run release:check
pnpm run check:mcp-spec

# 2. 테스트 레인 분류 감사 및 전체 테스트 스위트(parallel-safe, serial-only, e2e, stress)
pnpm run test:lanes:audit
pnpm run test

# 3. oa-sdk OpenAPI 투영 아티팩트 결정성 검증
pnpm run projection:check

# 4. 핵심 핫패스(검색·그래프 탐색·JSONL 백업·원자 쓰기·투영 캐시) 및 허브 기준선 검증
pnpm run benchmark:hotpaths:enforce
pnpm run benchmark:hub:scan -- --db-mode memory --baseline docs/qa/baselines/hub-scan.baseline.json --enforce
pnpm run benchmark:hub:watch -- --iterations 5 --baseline docs/qa/baselines/hub-watch.baseline.json --enforce
pnpm run benchmark:hub:board -- --nodes 10000 --baseline docs/qa/baselines/hub-tree-10k.baseline.json --enforce
pnpm run benchmark:vector-storage
```

벤치마크와 레인 구성의 세부 규칙은 [테스트 가이드](../development/TESTING.md)와 [벡터·하이브리드 검색 기준선](../architecture/vector-and-storage-comparison.md)을 따른다.
