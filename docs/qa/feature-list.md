---
docType: reference
sourceLocale: ko
canonical: true
lastVerified: "2026-12-21"
owner: "Bun Graph DB maintainers"
sources:
  - src/application/services/RowConcurrencyService.ts
  - src/application/services/AgentWorkspaceCrdtService.ts
  - src/application/services/WorkspaceBoard.ts
  - src/presentation/http/routes/ConcurrencyRoutes.ts
  - src/presentation/http/routes/WorkspaceRoutes.ts
  - src/presentation/http/routes/WorkspaceBoardRoutes.ts
  - src/presentation/http/routes/WorkspaceEventStream.ts
  - src/presentation/http/observability/MetricsRegistry.ts
  - src/presentation/http/observability/OpsRoutes.ts
  - src/application/hub/PathIndexService.ts
  - src/application/hub/PathOccupancyService.ts
  - src/application/hub/SpaceMirror.ts
  - src/application/hub/WriteReportService.ts
  - src/application/hub/AnchorExtractor.ts
  - src/presentation/http/routes/HubRoutes.ts
  - src/presentation/http/routes/WorkspaceEventStream.ts
  - src/presentation/http/StandaloneServer.ts
  - src/presentation/ui/hub/HubTreeState.ts
  - src/presentation/ui/hub/hub-entry.ts
  - src/domain/entities/Attribute.ts
  - src/mcp/http-server/McpRootToolHandlers.ts
  - bin/agent-hub-hook
  - scripts/hub-pre-commit
  - scripts/hub-simulator.ts
  - scripts/benchmark-hub-scan.ts
  - scripts/benchmark-hub-watch.ts
  - scripts/benchmark-hub-board.ts
  - scripts/hub-benchmark-baseline.ts
  - scripts/benchmark-hotpaths.ts
  - scripts/test-lanes.ts
  - .github/workflows/cross-platform.yml
  - docs/qa/baselines/hub-scan.baseline.json
  - docs/qa/baselines/hub-watch.baseline.json
  - docs/qa/baselines/hub-tree-10k.baseline.json
  - docs/qa/baselines/hotpaths.baseline.json
tests:
  - tests/unit/agent-hub-m1.test.ts
  - tests/unit/agent-hub-m2.test.ts
  - tests/unit/agent-hub-m3.test.ts
  - tests/unit/agent-hub-m4.test.ts
  - tests/unit/agent-hub-m5.test.ts
  - tests/unit/row-concurrency-service.test.ts
  - tests/unit/agent-workspace-crdt-service.test.ts
  - tests/unit/workspace-event-feed.test.ts
  - tests/unit/agent-hub-telemetry.test.ts
  - tests/unit/agent-hub-security.test.ts
  - tests/unit/agent-hub-hook-faults.test.ts
  - tests/unit/pm-observability.test.ts
  - tests/unit/cross-platform-paths.test.ts
  - tests/unit/hub-benchmark-baseline.test.ts
  - tests/e2e/agent-hub-restart.e2e.test.ts
  - tests/comprehensive/agent-hub-load.test.ts
  - tests/comprehensive/agent-hub-watcher-soak.test.ts
  - tests/unit/benchmark-hotpaths.test.ts
---

# 성능 모니터링 및 QA 기능 리스트

이 문서는 성능 모니터링(`PM-*`), QA(`QA-*`), 워크스페이스 CRDT·MCP·시각화(`WS-*`) 영역의 기능 목록과 현재 구현 상태, 그리고 M1~M5 검증 중 확인된 결함(`DEF-*`)을 정리한다. 기능 상태 표기는 `IMPLEMENTED`(동작 및 테스트 확인), `PARTIAL`(일부 연결 또는 제한적 계측), `PLANNED`(설계/명세 완료, 구현 대기)를 사용하고, 결함 상태는 `RESOLVED`(수정 및 회귀 테스트 확인), `PARTIAL`(일부 보완), `OPEN`(수정 대기)을 사용한다. 상세 명세는 `managed/specs/06..08-*.md`로 분할 관리한다.

---

## 1. 성능 모니터링 기능 (`PM-*`)

| ID | 기능명 | 상태 | 우선순위 | 현재 위치 / 제안 위치 | 상세 명세 및 산출 지표 |
| --- | --- | --- | --- | --- | --- |
| `PM-01` | HTTP 공통 메트릭 및 표면 분류 | `IMPLEMENTED` | P0 | `MetricsRegistry.ts`, `OpsRoutes.ts` | `bun_graph_db_uptime_seconds`, `http_requests_total`, `http_errors_total`, `http_mutations_total`, `http_surface_requests_total{surface,method}`, `auth_decisions_total{outcome,code}`, `http_request_duration_ms` 히스토그램(`/studio/hub*`는 `studio` 표면 분류). |
| `PM-02` | 허브 판정(`allow`/`warn`/`deny`) 및 `untracked` 카운터 | `IMPLEMENTED` | P0 | `MetricsRegistry.ts`, `StandaloneServer.ts`, `PathOccupancyService.ts`, `HubRoutes.ts`, `McpRootToolHandlers.ts`, `WriteReportService.ts` | `PathOccupancyService.setTelemetry`가 `check` 결정을 `bun_graph_db_hub_check_decisions_total{decision}`와 `bun_graph_db_hub_check_breakdown_total{decision,op,mode,reason,surface}`로 기록한다. 라벨은 `op`(`write|delete|move`), `mode`(`advisory|enforce`), `reason`(`NONE|OCCUPANCY_CONFLICT|LEASE_REQUIRED`), `surface`(`rest|mcp|service`)이며, 서비스가 직접 텔레메트리를 처리하면 REST/MCP 계층은 중복 기록하지 않는다. 미보고 변경(`untracked`) 상관관계용 내부 `check`는 `recordTelemetry: false`로 호출되어 판정 지표에서 제외된다. `bun_graph_db_hub_untracked_total`도 함께 노출한다. |
| `PM-03` | 훅 종단 지연(End-to-End) 및 실패 모드 계측 | `IMPLEMENTED` | P0 | `bin/agent-hub-hook`, `scripts/hub-pre-commit`, `HubRoutes.ts`, `MetricsRegistry.ts` | `PreToolUse`·`PostToolUse`·`pre-commit`이 `hashMs`·`httpRttMs`·`clientTotalMs`를 분리 계측해 `bun_graph_db_hub_hook_stage_latency_ms{stage="hash|http_rtt|client_total"}`와 `bun_graph_db_hub_hook_latency_ms`에 반영한다. 훅은 응답을 지연시키지 않는 사후 `POST /api/hub/hook-telemetry`로 샘플을 보고하고, `hub-pre-commit`은 스테이징 항목 전체를 한 번의 배치 요청으로 보낸다. `fail-open`/`fail-closed` 실패는 `bun_graph_db_hub_hook_failures_total{mode,reason}`으로 집계하며, `hookFailure.reason`은 허용 목록과 `http_4xx`/`http_5xx`/`http_other`/`other` 정규화로 카디널리티를 제한한다. |
| `PM-04` | 미러 스캔·증분 감시 재조정 지연 및 처리량 | `IMPLEMENTED` | P0 | `SpaceMirror.ts`, `StandaloneServer.ts`, `MetricsRegistry.ts` | `SpaceMirror.setTelemetry`의 스캔·재조정·대기 경로·건너뜀 콜백을 `bun_graph_db_hub_scan_duration_ms`, `bun_graph_db_hub_scan_paths_total{kind="file|dir|skipped"}`, `bun_graph_db_hub_watch_reconcile_duration_ms{mode="incremental|full"}`, `bun_graph_db_hub_watch_pending_paths` 게이지, `bun_graph_db_hub_watch_skipped_total{reason="ignored|symlink|error"}`로 노출한다. |
| `PM-05` | 실시간 상태 게이지(공간·점유·계획·락·OS 감시자) | `IMPLEMENTED` | P0 | `SpaceMirror.getWatcherStats()`, `PathOccupancyService`, `PathIndexService`, `OpsRoutes.ts`, `StandaloneServer.ts` | `OpsRoutes`의 `extraGaugesProvider`와 `StandaloneServer`의 프로바이더가 실시간 게이지 `bun_graph_db_hub_active_spaces`, `bun_graph_db_hub_active_claims`, `bun_graph_db_hub_active_plans`, `bun_graph_db_hub_active_locks`, `bun_graph_db_hub_watched_spaces`, `bun_graph_db_hub_os_watchers`, `bun_graph_db_hub_reused_watchers`를 `/metrics`와 JSON 스냅숏에 노출한다. |
| `PM-06` | SSE 스트림 생존·드롭·팬아웃 계측 | `IMPLEMENTED` | P1 | `WorkspaceEventStream.ts`, `WorkspaceEventBus`, `MetricsRegistry.ts`, `StandaloneServer.ts` | `WorkspaceEventStream` 텔레메트리가 `bun_graph_db_sse_active_clients` 게이지, `bun_graph_db_sse_dropped_clients_total{reason="slow_consumer|abort"}` 카운터, `bun_graph_db_sse_events_sent_total{type}` 카운터를 갱신한다. 연결 종료·드롭·이벤트 전송 시점에 카운터가 증분되며 서버가 `/api/workspace/events`와 `/api/hub/events` 스트림에 텔레메트리를 주입한다. |
| `PM-07` | 앵커 재조정 결과 및 MCP 허브 도구 메트릭 | `IMPLEMENTED` | P1 | `PathOccupancyService.reconcileAnchors`, `McpRootToolHandlers.ts`, `MetricsRegistry.ts` | `bun_graph_db_hub_anchor_reconcile_total{outcome="kept|renamed|missing"}`, `bun_graph_db_hub_mcp_tool_calls_total{tool,outcome}`, `bun_graph_db_hub_mcp_tool_duration_ms{tool}`을 `/metrics`와 JSON 스냅숏에 노출한다. 앵커 재조정 결과는 `PathOccupancyService` 텔레메트리로, MCP `hub_*` 도구 호출·지연은 루트 MCP 핸들러 텔레메트리로 기록한다. |
| `PM-08` | 버전 관리된 베이스라인 JSON 및 `--enforce` CI 게이트 | `IMPLEMENTED` | P0 | `scripts/hub-benchmark-baseline.ts`, `scripts/benchmark-hub-scan.ts`, `scripts/benchmark-hub-watch.ts`, `scripts/benchmark-hub-board.ts`, `docs/qa/baselines/`, `package.json` | 공용 스키마(`bun-graph-db.hub-benchmark-baseline.v1`)와 이중 임계값 비교(`medianMs` 15%·`p95Ms` 20% 각 5ms 절대 하한, 단일 샷 기간 15%·`maxAbsoluteMs`, RSS +20%/+32 MiB 경고 및 768 MiB 초과 실패)를 제공한다. 스캔·감시·1만 경로 보드·핫패스 버전 관리 기준선 JSON과 `--baseline`/`--enforce`/`--write-baseline`을 연결하고 `benchmark:hotpaths:enforce` 스크립트로 핫패스 회귀를 차단한다. |
| `PM-09` | 이벤트→보기(Event-to-View) 지연 계측 | `IMPLEMENTED` | P1 | `WorkspaceEvents.ts`, `HubTreeState.ts`, `hub-entry.ts`, `hub.css` | `HubTreeState.eventToApplyStats()`가 `event.at`과 `apply()` 시각의 차이를 최근 500개 샘플 링 버퍼에 저장해 `{count,p50Ms,p95Ms,maxMs}`를 반환하고 `formatEventToApplyDiagnostic`·`eventToApplySliStatus`가 SLI-11 상태(`<=200ms` Pass, `201..500ms` Warn, `>500ms` Fail, 표본 0개 idle `-`)를 계산한다. `/studio/hub` 상태 표시줄의 `진단` 토글(`data-role="diagnostics-toggle"`, `aria-expanded`)은 가상화 행 컨테이너 밖의 접이식 패널(`hidden` 기본)을 열어 `count`·`p50Ms`·`p95Ms`·`maxMs`·SLI-11, 스트림 상태, `eventCursor`, `eventCount`, 활성 공간 식별자와 실시간 `nodes`·`claims`·`plans`·`locks`·`untracked`를 표시하며 연 상태에서는 기존 렌더 루프에서만 갱신한다. |
| `PM-10` | HTTP 경로별 지연·상태 코드 Prometheus 내보내기 | `IMPLEMENTED` | P2 | `MetricsRegistry.ts`, `OpsRoutes.ts` | `normalizeHttpRouteTemplate`이 동적 식별자와 임의 경로를 `/api/hub/spaces/:space`, `/api/nodes/:id`, `/studio/asset`, `/other` 등 제한된 라우트 템플릿으로 접고 멱등하게 유지한다. `recordHttpResponseMetric`이 정규화한 `route`를 넘겨 `bun_graph_db_http_route_duration_ms{route}` 히스토그램과 `bun_graph_db_http_responses_total{status}` 카운터를 Prometheus 텍스트와 JSON 스냅숏(`httpRouteDurationMs`, `httpByStatus`)에 노출한다. |
| `PM-11` | `PerformanceMonitor` 허브 어댑터 또는 단일화 | `IMPLEMENTED` | P2 | `src/core/utils/PerformanceMonitor.ts`, `MetricsRegistry.ts`, `StandaloneServer.ts` | `PerformanceMonitor.record`가 사전 측정된 지속 시간을 타이머 없이 기록하고, `MetricsRegistry.attachPerformanceMonitor`·`recordOperationTiming`·`getSlowOperationSnapshot`이 옵트인으로 느린 작업(임계값 초과)을 최근 20건까지 보관하며 `bun_graph_db_slow_operations_total`과 JSON `slowOperations`를 노출한다. `StandaloneServer`는 `BUN_GRAPH_DB_SLOW_OP_THRESHOLD_MS`가 양의 유한수일 때만 모니터를 연결해 HTTP 요청, 허브 스캔·감시 재조정·체크, MCP 허브 도구 지연을 전달하고 미연결 시 추가 작업 없이 집계 전용으로 동작한다. |
| `PM-12` | 런타임 메모리·이벤트 루프·SQLite WAL 압력 모니터 | `IMPLEMENTED` | P2 | `StandaloneServer.ts`, `MetricsRegistry.ts`, `WriteReportService.ts` | `WriteReportService.getPendingUntrackedCount()`가 대기 중인 미추적 타이머 수를 반환한다. `StandaloneServer`는 기동 시 `monitorEventLoopDelay({ resolution: 20 })`를 활성화하고 `cleanup()`에서 비활성화하며, `/metrics` 스크레이프 시 `process.memoryUsage().rss`, 유한 클램프한 이벤트 루프 지연(ms), 실제 파일 DB의 `${dbPath}-wal` 크기(`statSync`, `:memory:`는 `0`, 스크레이프 내 `PRAGMA wal_checkpoint` 금지), `hubPendingUntrackedTimers`를 제공한다. `MetricsRegistry`는 `bun_graph_db_process_resident_memory_bytes`, `bun_graph_db_nodejs_eventloop_lag_ms`, `bun_graph_db_sqlite_wal_size_bytes`, `bun_graph_db_sqlite_wal_checkpoint_duration_ms`, `bun_graph_db_hub_pending_untracked_timers`와 JSON `runtime`·`hub.pendingUntrackedTimers`·`recordSqliteWalCheckpoint`를 노출한다. |

---

## 2. QA 및 검증 자동화 기능 (`QA-*`)

| ID | 기능명 | 상태 | 우선순위 | 현재 위치 / 제안 위치 | 상세 명세 |
| --- | --- | --- | --- | --- | --- |
| `QA-01` | 4-레인 테스트 분류 감사 및 실행기 | `IMPLEMENTED` | P0 | `scripts/test-lanes.ts` | `parallel-safe`, `serial-only`, `e2e`, `stress` 4개 레인의 중복/누락 자동 감사(`pnpm run test:lanes:audit`). 현재 총 186개 파일(134 / 37 / 5 / 10). |
| `QA-02` | 에이전트 허브 M1~M5 기능·통합 단위 테스트 | `IMPLEMENTED` | P0 | `tests/unit/agent-hub-m1..m5.test.ts` | 실제 SQLite(`createTestContainer()`)·임시 디렉터리·로컬 HTTP 서버·실제 훅/pre-commit 서브프로세스 기반 총 122개 케이스(M1 30, M2 20, M3 30, M4 17, M5 25). |
| `QA-03` | 정적·번들·문서·MCP 규약 통합 게이트 | `IMPLEMENTED` | P0 | `package.json`, `scripts/check-docs.ts`, `scripts/check-release-artifacts.ts` | `check:static`, `release:check`(포터블 번들 `node:*` import 0개), `check:mcp-spec`(ToolAnnotations/outputSchema/structuredContent). |
| `QA-04` | 10만 경로 초기 스캔 벤치마크 | `IMPLEMENTED` | P0 | `scripts/benchmark-hub-scan.ts` | 기본 200 dirs × 500 files(총 100,000 파일) 실제 생성 후 스캔을 측정한다. `--db-mode memory|file-wal`(실제 임시 SQLite 파일 + WAL, `finally` 정리), `--dirs`/`--files-per-dir`, `--baseline`/`--enforce`/`--write-baseline`을 지원하고 `dbMode`·`comparison`을 포함한 단일 JSON 라인을 출력한다. |
| `QA-05` | 1만 경로 `HubTreeState` 상태 성능 테스트 | `IMPLEMENTED` | P1 | `scripts/benchmark-hub-board.ts`, `tests/unit/agent-hub-m4.test.ts` | `createTestContainer()`의 실제 SQLite에 10,000개 파일(100 dirs × 100 files)을 `PathIndexService`로 등록하고 활성 claims/plans/locks를 구성한다. 실제 `handleHubRoute` `GET /api/hub/board` 응답 시간·페이로드 크기, JSON 파싱, `HubTreeState.loadSnapshot`, `expandAll`+`visibleRows`, `collapseAll`, `search`, 200회 혼합 라이브 이벤트 갱신을 측정하며 `--baseline`/`--enforce`/`--write-baseline`을 지원한다. 인메모리 상한 단언은 `agent-hub-m4.test.ts`가 유지한다. |
| `QA-06` | 10만 경로 증분 감시 지연 벤치마크 | `IMPLEMENTED` | P0 | `scripts/benchmark-hub-watch.ts` | 10만 파일 공간을 `autoWatch: true`로 등록하고, 유한 스크래치 파일 프로브로 macOS FSEvents 워밍업 준비 상태를 확인한 뒤 단일 파일 create/modify/move/delete 지연을 `--iterations`(기본 5) 라운드에서 p50/p95/max로 측정한다. `SpaceMirror` 텔레메트리의 재조정 모드·기간·대기 경로를 기록하고 측정 중 `fullReconciles === 0`을 단언하며 `sli03Met`·`rssMb`·`comparison`을 출력한다. |
| `QA-07` | 50 동시 에이전트 경합·부하 테스트 (`stress` 레인) | `IMPLEMENTED` | P0 | `tests/comprehensive/agent-hub-load.test.ts` | 동시 에이전트 50의 `plan`/`claim`/`check`/`report-write`/`complete`/`abort` 혼합 트래픽에서 claim 원자성 위반 0건, 409/allow/warn/deny 판정 일관성, SQLite `SQLITE_BUSY` 0건을 검증하고 p50/p95/max 지연을 출력한다. |
| `QA-08` | 브라우저 자동화 시각·프레임 드롭 QA 스위트 | `IMPLEMENTED` | P1 | `scripts/qa-hub-browser.ts` | 설치된 Chrome/Chromium을 raw CDP(`ws`, 신규 의존성 0개)로 구동해 1만 경로 `/studio/hub`의 펼치기/접기(하위 롤업)/검색/연속 스크롤/실시간 SSE 중 `rAF` 드롭률, Long Task(>50ms), DOM 행 상한(<=80), 콘솔/페이지 오류 0건을 자동 단언(`pnpm run qa:hub:browser`). |
| `QA-09` | 다중 공간 공유 감시자 장애 전환 소크 테스트 | `IMPLEMENTED` | P1 | `tests/comprehensive/agent-hub-watcher-soak.test.ts` | 루트+중첩 공간 등록·해제·재등록을 반복하며 공유 OS 감시자 승격/흡수, 공간별 이벤트 라우팅·격리, 이벤트 유실 0건, 감시자 통계·정리 상태를 검증한다. macOS FSEvents 워밍업은 유한 스크래치 파일 프로브로 확인한다. |
| `QA-10` | 보안·경로 탈출·권한 퍼징 QA | `IMPLEMENTED` | P1 | `tests/unit/agent-hub-security.test.ts`, `PathNormalization.ts` | URL 인코딩·공백 감싼 `..` 탈출, 혼합 구분자, 유니코드 NFC/NFD, 중첩·순환·깨진 심볼릭 링크, `maxHashBytes` 경계, 비인가·교차 공간 토큰 접근 매트릭스와 훅 경로 검증을 다룬다. |
| `QA-11` | `bin/agent-hub-hook`·`hub-pre-commit` 장애 주입 QA | `IMPLEMENTED` | P1 | `tests/unit/agent-hub-hook-faults.test.ts` | 타임아웃, HTTP 500, 비정상·부분 JSON·무효 `decision` 응답(`invalid_response`), `AGENT_HUB_FAIL_CLOSED=true|false` 경계, `PostToolUse` fail-open, 대량 스테이징 파일의 `pre-commit` 단일 배치 텔레메트리를 검증한다. |
| `QA-12` | 영속성·재기동 복구·마이그레이션 호환 E2E | `IMPLEMENTED` | P1 | `tests/e2e/agent-hub-restart.e2e.test.ts`, `StandaloneServer.ts` | 임시 포트 0 기동·중지 핸들, 디스크 WAL SQLite 재기동 복구, M1~M4 스키마(`require_lease` 누락) 업그레이드와 점유·`pending` 노드·감시자 복구를 검증한다. |
| `QA-13` | 크로스 플랫폼 감시/경로 호환성 매트릭스 | `PARTIAL` | P2 | `.github/workflows/cross-platform.yml`, `tests/unit/cross-platform-paths.test.ts`, `PathNormalization.ts`, `bin/agent-hub-hook` | `.github/workflows/cross-platform.yml`이 `ubuntu-latest`·`macos-latest`·`windows-latest` 매트릭스(`fail-fast: false`)에서 Node 26·pnpm 12.21.0으로 `check:docs`, `typecheck`, `node --check` 훅 구문 검사, `cross-platform-paths`·허브 M1~M5·텔레메트리·훅 장애·보안·`pm-observability` 테스트를 실행한다. `tests/unit/cross-platform-paths.test.ts`가 Windows 드라이브 문자·`C:relative` 거부·UNC(`//server/share/...`)·혼합/후행 구분자·`..\` 탈출·공백 감싼 절대 경로·대소문자 비구분 루트 포함 관계와 `bin/agent-hub-hook`/`scripts/hub-pre-commit`의 경로 처리(대소문자·혼합 구분자·`git diff -z` 이름 변경/공백/유니코드)를 실제 서브프로세스로 검증한다. 워크플로 YAML과 테스트는 로컬 macOS에서 검증된 상태이며, 원격 GitHub Actions의 Ubuntu/Windows 실행은 푸시 후 확인한다. |
| `QA-14` | 통합 QA 대시보드·리포트 아티팩트 생성기 | `IMPLEMENTED` | P2 | `scripts/run-hub-qa-report.ts`, `tests/unit/qa-hub-report.test.ts` | `G1~G6` 실행 결과, `/metrics?format=json` 스냅숏, 벤치마크 JSON, 브라우저 QA, `DEF-*`/`QA-*` 상태를 단일 `hub-qa-report.json`+`hub-qa-report.md` 및 Go/Conditional Go/No-Go 판정으로 집계(`pnpm run qa:hub:report`). |

---

## 3. 확인된 결함 및 문서 불일치 백로그 (`DEF-*`)

| ID | 심각도 | 상태 | 현상 및 근거 위치 | 영향 | 해결 / 권고 조치 |
| --- | --- | --- | --- | --- | --- |
| `DEF-01` | `S1` | `RESOLVED` | [PathIndexService.ts](../../src/application/hub/PathIndexService.ts)가 허브 속성 식별자를 `snake_case`(`content_hash`, `last_writer`, `last_write_at` 등)로 저장하고 기존 camelCase 속성을 멱등 마이그레이션한다. | 범용 `/api/attributes/tables/:hubTableId` 및 일반 Studio 테이블 조회가 허브 공간 표에서 정상 동작한다. | `tests/unit/agent-hub-telemetry.test.ts`의 DEF-01 식별자·마이그레이션 테스트로 검증한다. |
| `DEF-02` | `S2` | `RESOLVED` | [HubTreeState.ts](../../src/presentation/ui/hub/HubTreeState.ts)와 `OccupancyBoardState.ts`가 `holders`의 `holderId`를 중복 제거한다. | 라이브 `/studio/hub` 이벤트 로그의 `(점유: carol, carol)` 중복 표시가 사라진다. | `tests/unit/agent-hub-telemetry.test.ts`의 로그 중복 제거 테스트로 검증한다. |
| `DEF-03` | `S2` | `RESOLVED` | [bin/agent-hub-hook](../../bin/agent-hub-hook)이 `hashMs`·`httpRttMs`·`clientTotalMs`를 분리 계측하고 사후 `POST /api/hub/hook-telemetry`로 보고한다. `hub-pre-commit`은 스테이징 항목을 한 번의 배치로 보고한다. | `bun_graph_db_hub_hook_stage_latency_ms`와 `bun_graph_db_hub_hook_latency_ms`가 실제 훅 지연을 구분해 관측한다. | `tests/unit/agent-hub-telemetry.test.ts`와 `tests/unit/agent-hub-hook-faults.test.ts`로 검증한다. |
| `DEF-04` | `S2` | `RESOLVED` | [agent-hub-m5.test.ts](../../tests/unit/agent-hub-m5.test.ts)와 `tests/comprehensive/agent-hub-watcher-soak.test.ts`가 승격 감시자 준비를 유한 스크래치 파일 프로브로 확인한다. | macOS FSEvents 워밍업으로 인한 간헐 타임아웃과 병렬 테스트 플레이크가 완화된다. | `test:parallel-safe`와 `stress` 레인의 감시자 테스트로 검증한다. |
| `DEF-05` | `S2` | `RESOLVED` | [benchmark-hotpaths.ts](../../scripts/benchmark-hotpaths.ts)의 `--baseline`/`--enforce`와 버전 관리 기준선 [hotpaths.baseline.json](./baselines/hotpaths.baseline.json)을 `benchmark:hotpaths:enforce` 스크립트에 연결한다. | 핫패스 성능 퇴행이 기준선 비교로 자동 차단된다. | `package.json`의 `benchmark:hotpaths:enforce` 실행과 `tests/unit/benchmark-hotpaths.test.ts`로 검증한다. |
| `DEF-06` | `S2` | `RESOLVED` | [benchmark-hub-board.ts](../../scripts/benchmark-hub-board.ts)(`QA-05`)가 실제 SQLite `GET /api/hub/board` 직렬화·파싱과 `HubTreeState` 처리를 측정하고, [qa-hub-browser.ts](../../scripts/qa-hub-browser.ts)(`QA-08`)가 실제 Chrome CDP에서 1만 경로 `/studio/hub`의 DOM 행 상한(46행≤80), `rAF` 드롭률(0%), Long Task(0건), 콘솔/페이지 오류(0건), 라이브 SSE 반영을 자동 검증한다. | DB·트리 파이프라인 및 실제 브라우저 렌더링 회귀를 모두 자동 검증할 수 있다. | `pnpm run benchmark:hub:board`와 `pnpm run qa:hub:browser -- --enforce`로 검증한다. |
| `DEF-07` | `S3` | `RESOLVED` | [agent-hub-design.md](../architecture/agent-hub-design.md)의 상단 frontmatter가 `status: implemented`로 동기화되어 있다. | 설계 문서와 구현 상태의 불일치가 해소된다. | `pnpm run check:docs`와 문서 정합성 검토로 검증한다. |
| `DEF-08` | `S2` | `RESOLVED` | [backup-service.test.ts](../../tests/unit/backup-service.test.ts)(`./backups/database`, `./data/test-backup.sqlite`), [node26-runtime-and-optimizations.test.ts](../../tests/unit/node26-runtime-and-optimizations.test.ts)(`./backups/database/metrics.json`, `./data`), [ssot-and-aop-architecture.test.ts](../../tests/unit/ssot-and-aop-architecture.test.ts)(미사용 `createContainer()`의 `./data`), [sql-coverage-integration.test.ts](../../tests/system-queries/sql-coverage-integration.test.ts)(`data/test-coverage.sqlite`), [golden-dataset.test.ts](../../tests/unit/golden-dataset.test.ts)의 스키마 생성 산출물(`./backups/database`), [test-graphql-server.ts](../../tests/fixtures/test-graphql-server.ts)의 기본 `./backups/jsonl`·`./backups/database`, 그리고 [SQLiteBackupService.ts](../../src/domain/services/SQLiteBackupService.ts) 생성자의 즉시 디렉터리 생성이 저장소 루트에 산출물을 남겼다. | `parallel-safe` 병렬 실행 시 공유 경로 충돌 위험이 있고, 루트에 `backups/`·`data/` 산출물이 잔존한다. | `SQLiteBackupService`가 `ensureBackupDirectory()`를 생성자가 아닌 쓰기 시점(`updateMetrics` 및 출력 디렉터리 생성)에 지연 호출하도록 변경했다. `backup-service.test.ts`·`node26-runtime-and-optimizations.test.ts`·`golden-dataset.test.ts`는 임시 cwd로 격리하고, `ssot-and-aop-architecture.test.ts`의 미사용 `createContainer()` 호출을 제거했다. `sql-coverage-integration.test.ts`는 `bgdb-sql-cov-*` 임시 DB를 `afterAll`에서 정리하며, `test-graphql-server.ts`는 `bgdb-graphql-server-*` 임시 cwd와 `JSONL_BACKUP_DIR`·자동 복원/종료 백업 비활성화를 주입한다. 전체 테스트 레인 실행 후 루트 `backups/`·`data/` 잔존 0건과 지연 생성 회귀 테스트로 검증한다. |
| `DEF-09` | `S2` | `RESOLVED` | [package.json](../../package.json)의 `check:biome` 스크립트가 테스트 파일을 개별 나열해 `tests/unit/agent-hub-*.test.ts` 등 신규 테스트가 정적 린트 게이트에서 제외된다. | 신규 테스트의 Biome 경고·오류가 `pnpm run check:static`에서 누락된다. | [agent-workspace-crdt-service.test.ts](../../tests/unit/agent-workspace-crdt-service.test.ts)의 `noNonNullAssertion` 경고 1건을 제거하고, `check:biome`을 `index.ts src tests/unit tests/e2e tests/comprehensive` 디렉터리 기준으로 확장해 모든 단위·E2E·부하 테스트가 `--error-on-warnings` 게이트를 통과하도록 정리했다. |
| `DEF-10` | `S3` | `RESOLVED` | [TESTING.md](../development/TESTING.md)가 `package.json`에 없는 `npm run test:cleanup*`를 안내하고, [test-runner.ts](../../tests/test-runner.ts) 도움말은 `bun run test:runner`를 표기한다. [MCP_TEST_COVERAGE.md](../guides/MCP_TEST_COVERAGE.md)·[SCHEMA_PROJECTION_EXPERIMENT.md](../development/SCHEMA_PROJECTION_EXPERIMENT.md)에 `node:sqlite`에서 실패하는 `bun test` 명령이 남아 있으며, [CLAUDE.md](../../CLAUDE.md)의 테스트 파일 수는 `134개`(현재 `174개`)로 오래되었다. | 문서·도움말대로 실행하면 명령 미존재 또는 `No such built-in module: node:sqlite` 오류가 발생한다. | `TESTING.md`를 실제 `/tmp/bun-graph-db-tests` 정리 명령과 Vitest 5 레인 명령(`pnpm run test`, `test:lanes:audit`, `test:parallel-safe`, `test:serial-only`, `test:e2e`, `test:stress`, `pnpm exec vitest run <path>`)으로 갱신했다. `test-runner.ts` 도움말을 `node --import tsx tests/test-runner.ts`·`pnpm run test:unit`·`pnpm run test:integration` 및 레거시 하위 러너 안내로 바꿨고, `bun test`/`bun run` 명령을 pnpm/Vitest 명령으로 교체했으며, `CLAUDE.md` 파일 수를 `test:lanes:audit` 출력(174개)에 맞췄다. |
| `DEF-11` | `S3` | `RESOLVED` | [test-lanes.ts](../../scripts/test-lanes.ts)가 `serial-only`·`e2e`·`stress` 레인에서 파일마다 `pnpm exec vitest run` 프로세스를 새로 띄운다. | 매 파일마다 pnpm 기동 비용이 누적되어 직렬·E2E·스트레스 레인 실행 시간이 길어진다. | `buildVitestCommand(args, root)`를 추가해 `node_modules/vitest/vitest.mjs`가 있으면 `process.execPath`로 직접 실행하고 없으면 `pnpm exec vitest`로 폴백한다. `parallel-safe`와 직렬·e2e·stress 레인의 파일별 실행에 적용했고, `tests/unit/test-lanes-script.test.ts`의 직접 경로·폴백 테스트로 검증한다. |
| `DEF-12` | `S3` | `RESOLVED` | `templates/scripts/` 3개 스크립트(`table-crud-templates.ts`, `create-update-templates.ts`, `create-core-query-templates.ts`)에 `require('bun:sqlite')` 호출이 남아 있고, [performance-stress-comprehensive.test.ts](../../tests/comprehensive/performance-stress-comprehensive.test.ts)에 `bun:sqlite` 주석이 남아 있다. | Node 26 LTS(`node:sqlite`) 기준에서 레거시 템플릿 스크립트가 동작하지 않거나 혼동을 준다. | [performance-stress-comprehensive.test.ts](../../tests/comprehensive/performance-stress-comprehensive.test.ts)의 주석을 `node:sqlite`/동기 `ISqliteDatabase` 기준으로 수정하고, `#!/usr/bin/env bun`·포트 `4000`·제거된 `template_type` 컬럼 INSERT·미존재 경로 안내에 묶여 있던 미참조 폐기 스크립트 3개를 제거했다. [todo-templates-guide.md](../templates/todo-templates-guide.md)의 미존재 스크립트 실행 예시도 함께 정리했다. |

---

## 4. 워크스페이스 CRDT · `workspace_*` MCP · 시각화 기능 (`WS-*`)

행/속성 단위 협업 워크스페이스와 `tfg-toolkit` 시각화 연계의 현재 상태 및 후속 구현 대상이다. 세부 명세는 [06-workspace-crdt-spec.md](../../managed/specs/06-workspace-crdt-spec.md), [07-workspace-mcp-tools-spec.md](../../managed/specs/07-workspace-mcp-tools-spec.md), [08-workspace-visualizer-qa-spec.md](../../managed/specs/08-workspace-visualizer-qa-spec.md)로 분할 관리한다.

| ID | 기능명 | 상태 | 우선순위 | 위치 / 명세 참조 | 상세 요약 |
| --- | --- | --- | --- | --- | --- |
| `WS-01` | 행 단위 낙관적 동시성 제어 (`RowConcurrencyService`) | `IMPLEMENTED` | P0 | `RowConcurrencyService.ts`, `ConcurrencyRoutes.ts` (`REQ-WS-002`) | `node_revisions` CAS, 통합 `leases` 테이블 기반 TTL 행 락, 단조 `node_change_log`, `/api/concurrency/*`. |
| `WS-02` | Plan-keyed CRDT v2 인식 계층 및 속성 단위 점유·인계 | `IMPLEMENTED` | P0 | `AgentWorkspaceCrdtService.ts` (`REQ-WS-001`, `REQ-WS-002`) | `bgdb-workspace-crdt/v2`, `(table_id, node_id, agent_id, plan_id)` LWW-Element-Map, `DEFAULT_MAX_MERGE_LAMPORT_SKEW`, 묘비 우위, 비중복 속성 공존·중복 `409 WORKSPACE_CLAIM_CONFLICT`, 완료 인계(`handoffSummary`). |
| `WS-03` | 워크스페이스 REST·보드·SSE 및 `/studio/occupancy` | `IMPLEMENTED` | P0 | `WorkspaceRoutes.ts`, `WorkspaceBoardRoutes.ts`, `WorkspaceEventStream.ts` (`REQ-WS-003`) | `/api/workspace/*` 10종, `/api/workspace/board`, `/api/workspace/board/rows`, `/api/workspace/events` SSE, `/studio/occupancy` 내장 뷰어. |
| `WS-04` | `tfg-toolkit` HTML/CRDT 뷰어 및 `identifier-matrix` 라이브 어댑터 | `IMPLEMENTED` | P1 | `tfg-toolkit` `preview-html.ts`, `identifier-matrix/serve-visualizer.mjs` (`REQ-WVIS-001`) | `O3` 셀프-컨테인드 HTML 뷰어(물리 병합 `<td rowspan>`, 그룹 배색, 3단 워크스페이스 패널, CRDT v2 `planId`/`expiresAt` 정렬). |
| `WS-05` | `workspace_*` MCP 도구 10종 래퍼 | `IMPLEMENTED` | P0 | `McpToolRegistry.ts`, `McpRootToolHandlers.ts`, `AccessControl.ts` (`REQ-WMCP-001..005`, `a40b74e`) | HTTP 없이 MCP로 직접 계획 예고·속성 점유·업데이트·인계·중단·컨텍스트 조회·CRDT 스냅샷/병합을 호출하는 표준 도구군. `hub_*`(경로)와 단일 `AgentWorkspaceCrdtService` 재사용(`workspace-mcp-tools.test.ts` 5/5, `check:mcp-spec` 4/4). |
| `WS-06` | `serve-visualizer.mjs` 실브라우저 자동화 시각·경합 QA | `IMPLEMENTED` | P1 | `identifier-matrix/serve-visualizer.mjs` (`REQ-WVIS-002`) | 임시 DB 복사본 기반 6단계 브라우저 QA 통과(`Live SSE CRDT`, 245행·24개 `rowspan`, `plan`→비중복 `claim` 공존→`409 WORKSPACE_CLAIM_CONFLICT`→`update`/`complete` 인계→`abort`, 필터 평면화, 다크/라이트 테마, 콘솔/페이지 오류 0건). |
| `WS-07` | 외부 뷰어 SSE 실시간 스트림 옵션 및 `/studio/occupancy` 경계 정렬 | `IMPLEMENTED` | P1 | `tfg-toolkit` `preview-html.ts` (`66eb75e`), `identifier-matrix/serve-visualizer.mjs` (`f688fff`), `WorkspaceEventStream.ts` (`REQ-WVIS-003`) | `liveSse`/`liveEventsPath`(디바운스·백오프·폴링 폴백·Pause/Resume) 및 `serve-visualizer.mjs` `GET /api/workspace/events` SSE 연결(`ready`/`plan`/`claim` 프레임, POST `405`, 브라우저 `Live SSE CRDT`) 완료. |
| `WS-08` | 식별자 거버넌스 후속 정렬 | `IMPLEMENTED` | P2 | `gpt_space/projects/IDENTIFIER-SYSTEM.md`, `identifier-matrix`, `spec-management-platform` (`95401ba`), `google-tools` (`3ccd4702`), `REQ-WVIS-004` | `OFL-1..11` Gate 3 등록(공식 21/통합 33), Option A `<authority>:<id>`(`ReferenceScheme` `'authority'`), Tier 0-5 권위 슬러그 확정, Google Sheet `MR-*`/`MC-*`/`CM-*` 실측 검증, ChatGPT Space `STS-005` `rev 30`(`10/25`) 정합화 및 `local-ref/v1` `[A-Za-z0-9_-]+`·잔여 88건 일관성 확정 완료(`245/245 verified`, `0 pending-decision`, `0 needs-audit`). |
