---
docType: reference
sourceLocale: ko
canonical: true
lastVerified: "2026-12-20"
owner: "Bun Graph DB maintainers"
sources:
  - src/presentation/http/observability/MetricsRegistry.ts
  - src/presentation/http/observability/OpsRoutes.ts
  - src/application/hub/PathIndexService.ts
  - src/application/hub/PathOccupancyService.ts
  - src/application/hub/SpaceMirror.ts
  - src/application/hub/WriteReportService.ts
  - src/application/hub/AnchorExtractor.ts
  - src/presentation/http/routes/HubRoutes.ts
  - src/presentation/http/routes/WorkspaceEventStream.ts
  - src/presentation/ui/hub/HubTreeState.ts
  - src/presentation/ui/hub/hub-entry.ts
  - src/domain/entities/Attribute.ts
  - src/mcp/http-server/McpRootToolHandlers.ts
  - bin/agent-hub-hook
  - scripts/hub-pre-commit
  - scripts/hub-simulator.ts
  - scripts/benchmark-hub-scan.ts
  - scripts/benchmark-hotpaths.ts
  - scripts/test-lanes.ts
tests:
  - tests/unit/agent-hub-m1.test.ts
  - tests/unit/agent-hub-m2.test.ts
  - tests/unit/agent-hub-m3.test.ts
  - tests/unit/agent-hub-m4.test.ts
  - tests/unit/agent-hub-m5.test.ts
  - tests/unit/benchmark-hotpaths.test.ts
---

# 성능 모니터링 및 QA 기능 리스트

이 문서는 성능 모니터링(`PM-*`)과 QA(`QA-*`) 전문 영역의 기능 명세와 현재 구현 상태, 그리고 M1~M5 검증 중 확인된 실제 결함(`DEF-*`)을 정리한다. 상태 표기는 `IMPLEMENTED`(동작 및 테스트 확인), `PARTIAL`(일부 연결 또는 제한적 계측), `PLANNED`(설계 완료, 구현 대기)를 사용한다.

---

## 1. 성능 모니터링 기능 (`PM-*`)

| ID | 기능명 | 상태 | 우선순위 | 현재 위치 / 제안 위치 | 상세 명세 및 산출 지표 |
| --- | --- | --- | --- | --- | --- |
| `PM-01` | HTTP 공통 메트릭 및 표면 분류 | `IMPLEMENTED` | P0 | `MetricsRegistry.ts`, `OpsRoutes.ts` | `bun_graph_db_uptime_seconds`, `http_requests_total`, `http_errors_total`, `http_mutations_total`, `http_surface_requests_total{surface,method}`, `auth_decisions_total{outcome,code}`, `http_request_duration_ms` 히스토그램(`/studio/hub*`는 `studio` 표면 분류). |
| `PM-02` | 허브 판정(`allow`/`warn`/`deny`) 및 `untracked` 카운터 | `PARTIAL` | P0 | `MetricsRegistry.ts`, `HubRoutes.ts`, `McpRootToolHandlers.ts`, `WriteReportService.ts` | `bun_graph_db_hub_check_decisions_total{decision}`과 `bun_graph_db_hub_untracked_total` 집계 중. **공백**: `PathOccupancyService.setTelemetry` 미연결(직접 서비스 호출 누락), `op`·`mode`·`reason=LEASE_REQUIRED`·`surface(rest|mcp)`·`space` 라벨 없음, Prometheus에서 0일 때 시리즈 미노출. |
| `PM-03` | 훅 종단 지연(End-to-End) 및 실패 모드 계측 | `PARTIAL` | P0 | `bin/agent-hub-hook`, `scripts/hub-pre-commit`, `HubRoutes.ts` | 현재 `bun_graph_db_hub_hook_latency_ms`는 `PostToolUse`의 로컬 파일 해싱 시간만 기록. **설계**: `PreToolUse`·`PostToolUse`·`SessionEnd`·`pre-commit` 각각에 대해 `client_total_ms`, `http_rtt_ms`, `hash_ms`를 분리 계측하고 `fail_open_total{reason}`·`fail_closed_total{reason}`·`timeout_total` 카운터를 추가한다. |
| `PM-04` | 미러 스캔·증분 감시 재조정 지연 및 처리량 | `PLANNED` | P0 | `SpaceMirror.ts`, `MetricsRegistry.ts` | `hub_scan_duration_ms` 히스토그램, `hub_scan_paths_total{kind}`, `hub_watch_reconcile_duration_ms{mode="incremental|full"}`, `hub_watch_pending_paths` 게이지, `hub_watch_skipped_total{reason="ignored|symlink|error"}` 노출. |
| `PM-05` | 실시간 상태 게이지(공간·점유·계획·락·OS 감시자) | `PLANNED` | P0 | `SpaceMirror.getWatcherStats()`, `PathOccupancyService`, `PathIndexService`, `OpsRoutes.ts` | 이미 존재하는 `getWatcherStats()`(`watchedSpaces`, `activeOsWatchers`, `reusedWatchers`)를 `/metrics` 게이지와 관리 API로 연결하고, `hub_active_spaces`, `hub_active_claims`, `hub_active_plans`, `hub_active_locks`를 노출한다. |
| `PM-06` | SSE 스트림 생존·드롭·팬아웃 계측 | `PLANNED` | P1 | `WorkspaceEventStream.ts`, `WorkspaceEventBus` | `sse_active_clients`, `sse_dropped_clients_total{reason="slow_consumer|abort"}`(현재 `maxQueuedChunks=2000` 초과 시 무음 종료), `sse_events_sent_total{type}`, `sse_fanout_duration_ms` 추가. |
| `PM-07` | 앵커 재조정 결과 및 MCP 허브 도구 메트릭 | `PLANNED` | P1 | `PathOccupancyService.reconcileAnchors`, `McpToolExecutionAspect.ts` | `hub_anchor_reconcile_total{outcome="kept|renamed|missing"}`, `hub_mcp_tool_calls_total{tool,outcome}`, `hub_mcp_tool_duration_ms{tool}`을 `/metrics`로 승격(현재 `debugHotpath` 로그로만 출력). |
| `PM-08` | 버전 관리된 베이스라인 JSON 및 `--enforce` CI 게이트 | `PLANNED` | P0 | `scripts/benchmark-hub-scan.ts`, `scripts/benchmark-hotpaths.ts`, `docs/qa/baselines/`(예정) | 현재 `benchmark:hotpaths:ci`는 `--baseline`/`--enforce` 없이 실행되고, `benchmark-hub-scan.ts`는 파일 수만 단언. 허브 스캔·증분 감시·점유 체크·1만 경로 트리 베이스라인 JSON을 저장하고 중앙값/p95 회귀 초과 시 exit 1로 차단한다. |
| `PM-09` | 이벤트→보기(Event-to-View) 지연 계측 | `PLANNED` | P1 | `WorkspaceEvents.ts`, `HubTreeState.ts`, `hub-entry.ts` | `event.at`과 클라이언트 `apply()`/`rAF` 완료 시각 차이를 `HubTreeState` 링 버퍼(최근 500건)에 집계해 p50/p95/max를 상태 바 진단 드로어 및 자동화 테스트에 노출한다(§9 목표: 200ms 이내). |
| `PM-10` | HTTP 경로별 지연·상태 코드 Prometheus 내보내기 | `PLANNED` | P2 | `MetricsRegistry.ts`, `OpsRoutes.ts` | 카디널리티를 제한한 라우트 템플릿 라벨(`route="/api/hub/check"` 등)별 지연 히스토그램 및 `httpByStatus` Prometheus export 추가(현재 JSON 스냅숏에만 `httpByStatus` 존재). |
| `PM-11` | `PerformanceMonitor` 허브 어댑터 또는 단일화 | `PLANNED` | P2 | `src/core/utils/PerformanceMonitor.ts`, `MetricsRegistry.ts` | 허브 서비스와 미연결된 `PerformanceMonitor`를 `MetricsRegistry`의 보조 상세 타이밍 백엔드(옵트인 느린 작업 캡처)로 연결하거나 경계 역할을 명확히 분리한다. |
| `PM-12` | 런타임 메모리·이벤트 루프·SQLite WAL 압력 모니터 | `PLANNED` | P2 | `StandaloneServer.ts`, `MetricsRegistry.ts` | `process_resident_memory_bytes`, `nodejs_eventloop_lag_ms`, SQLite WAL 파일 크기·체크포인트 지연, `WriteReportService` 대기 타이머 수 게이지 추가. |

---

## 2. QA 및 검증 자동화 기능 (`QA-*`)

| ID | 기능명 | 상태 | 우선순위 | 현재 위치 / 제안 위치 | 상세 명세 |
| --- | --- | --- | --- | --- | --- |
| `QA-01` | 4-레인 테스트 분류 감사 및 실행기 | `IMPLEMENTED` | P0 | `scripts/test-lanes.ts` | `parallel-safe`, `serial-only`, `e2e`, `stress` 4개 레인의 중복/누락 자동 감사(`pnpm run test:lanes:audit`). 현재 총 161개 파일(114 / 35 / 4 / 8). |
| `QA-02` | 에이전트 허브 M1~M5 기능·통합 단위 테스트 | `IMPLEMENTED` | P0 | `tests/unit/agent-hub-m1..m5.test.ts` | 실제 SQLite(`createTestContainer()`)·임시 디렉터리·로컬 HTTP 서버·실제 훅/pre-commit 서브프로세스 기반 총 81개 케이스(M1 19, M2 14, M3 16, M4 13, M5 19). |
| `QA-03` | 정적·번들·문서·MCP 규약 통합 게이트 | `IMPLEMENTED` | P0 | `package.json`, `scripts/check-docs.ts`, `scripts/check-release-artifacts.ts` | `check:static`, `release:check`(포터블 번들 `node:*` import 0개), `check:mcp-spec`(ToolAnnotations/outputSchema/structuredContent). |
| `QA-04` | 10만 경로 초기 스캔 벤치마크 | `PARTIAL` | P0 | `scripts/benchmark-hub-scan.ts` | 200 dirs × 500 files 실제 파일 생성 + 인메모리 SQLite 스캔 측정 가능. **공백**: 디스크 WAL 모드 비교 모드(`--db-mode file-wal`)와 회귀 임계값 판정(`--enforce`) 없음. |
| `QA-05` | 1만 경로 `HubTreeState` 상태 성능 테스트 | `PARTIAL` | P1 | `tests/unit/agent-hub-m4.test.ts` | `loadSnapshot`/`expandAll`/`collapseAll`/`search`/200회 라이브 갱신 측정 및 상한 단언. **공백**: 실제 SQLite `GET /api/hub/board` 직렬화·파싱 시간과 결합된 측정 없음. |
| `QA-06` | 10만 경로 증분 감시 지연 벤치마크 | `PLANNED` | P0 | `scripts/benchmark-hub-watch.ts`(신규 예정) | 10만 파일 공간에서 단일 파일 생성/수정/삭제/이동/디렉터리 이동 시 이벤트 수신까지의 p50/p95/max 측정(증분 경로가 전체 재스캔으로 퇴행하지 않는지 자동 검증). |
| `QA-07` | 50 동시 에이전트 경합·부하 테스트 (`stress` 레인) | `PLANNED` | P0 | `tests/comprehensive/agent-hub-load.test.ts`(신규 예정) | §9 목표(동시 에이전트 50) 검증: `plan`/`claim`/`check`/`report-write`/`complete`/`abort` 혼합 트래픽에서 원자성 위반 0건, 409/allow/warn/deny 일관성, SQLite `SQLITE_BUSY` 0건 검증. |
| `QA-08` | 브라우저 자동화 시각·프레임 드롭 QA 스위트 | `PLANNED` | P1 | `scripts/qa-hub-browser.ts`(신규 예정) | 포그라운드(비스로틀) Chromium에서 1만 경로 `/studio/hub`의 펼치기/접기/검색/연속 스크롤/실시간 SSE 중 `rAF` 드롭률, Long Task(>50ms), DOM 행 상한(뷰포트+오버스캔), 콘솔 오류 0건 자동 단언. |
| `QA-09` | 다중 공간 공유 감시자 장애 전환 소크 테스트 | `PLANNED` | P1 | `tests/comprehensive/agent-hub-watcher-soak.test.ts`(신규 예정) | 루트+중첩 공간 등록·해제·재등록 반복, OS 감시자 승격/흡수 후 이벤트 유실 0건, 메모리/FD/타이머 누수 0건 검증(macOS FSEvents 워밍업 특성 반영). |
| `QA-10` | 보안·경로 탈출·권한 퍼징 QA | `PLANNED` | P1 | `tests/unit/agent-hub-security.test.ts`(신규 예정) | URL 인코딩 `..`, 혼합 구분자, 유니코드 정규화 충돌, 중첩 심볼릭 링크 순환, 깨진 심볼릭 링크, 과대 파일(`maxHashBytes` 경계), 비인가/타 공간 토큰 교차 접근 매트릭스 검증. |
| `QA-11` | `bin/agent-hub-hook`·`hub-pre-commit` 장애 주입 QA | `PLANNED` | P1 | `tests/unit/agent-hub-hook-faults.test.ts`(신규 예정) | 타임아웃, HTTP 500, 비정상 JSON 응답, 부분 응답, `AGENT_HUB_FAIL_CLOSED=true|false` 경계, 대량 스테이징 파일(1,000개) `pre-commit` 지연 검증. |
| `QA-12` | 영속성·재기동 복구·마이그레이션 호환 E2E | `PLANNED` | P1 | `tests/e2e/agent-hub-restart.e2e.test.ts`(신규 예정) | 디스크 WAL SQLite로 서버 기동 → 공간 등록·claim·M1~M4 스키마(`require_lease` 누락) 업그레이드 → 서버 재기동 → 점유·`pending` 노드·감시자 복구 확인. |
| `QA-13` | 크로스 플랫폼 감시/경로 호환성 매트릭스 | `PLANNED` | P2 | CI 매트릭스(macOS / Linux / Windows) | Linux `inotify` 비재귀/한계, macOS FSEvents 병합/워밍업, Windows 드라이브 문자·`\` 정규화 및 `pre-commit` 경로 검증. |
| `QA-14` | 통합 QA 대시보드·리포트 아티팩트 생성기 | `PLANNED` | P2 | `scripts/run-hub-qa-report.ts`(신규 예정) | `G1~G6` 실행 결과, `/metrics?format=json` 스냅숏, 벤치마크 JSON, 결함 상태를 단일 JSON+Markdown QA 리포트로 묶어 회귀 비교 지원. |

---

## 3. 확인된 결함 및 문서 불일치 백로그 (`DEF-*`)

| ID | 심각도 | 현상 및 근거 위치 | 영향 | 권고 조치 |
| --- | --- | --- | --- | --- |
| `DEF-01` | `S1` | [PathIndexService.ts](../../src/application/hub/PathIndexService.ts)가 생성하는 허브 속성(`contentHash`, `lastWriter`, `lastWriteAt`)은 camelCase인데, [Attribute.ts](../../src/domain/entities/Attribute.ts#L73-L86) `validateIdentifier()`는 소문자/숫자/`_`만 허용. | 범용 `/api/attributes/tables/:hubTableId` 및 일반 Studio 테이블 조회가 허브 공간 표에서 500 실패. | 허브 속성 식별자를 `snake_case`로 이관할지, 범용 엔티티 검증 계층의 호환 정책을 정할지 ADR 결정 후 수정. |
| `DEF-02` | `S2` | [HubTreeState.ts](../../src/presentation/ui/hub/HubTreeState.ts#L887) 및 [:1008](../../src/presentation/ui/hub/HubTreeState.ts#L1008)이 `holders`의 `holderId`를 중복 제거 없이 매핑. | 라이브 `/studio/hub` 이벤트 로그에 `(점유: carol, carol)` 형태로 중복 표시됨. | `holderId` 중복 제거 및 필요 시 `kind`/`scope` 요약 표기로 정리. |
| `DEF-03` | `S2` | [bin/agent-hub-hook](../../bin/agent-hub-hook#L261-L263)의 `hookLatencyMs`는 `PostToolUse`의 로컬 파일 해싱 시간만 측정하며 `PreToolUse` HTTP 왕복 시간을 포함하지 않음. | `bun_graph_db_hub_hook_latency_ms`가 실제 훅 사용자 체감 지연을 과소 보고. | `PM-03` 설계대로 `hash_ms`/`http_rtt_ms`/`client_total_ms`를 분리 계측. |
| `DEF-04` | `S2` | `tests/unit/agent-hub-m5.test.ts`의 루트 감시 중단 후 승격 테스트가 `sleep(40)` 직후 쓰기를 수행해 병렬 Vitest 부하 시 macOS FSEvents 워밍업으로 간헐 타임아웃 발생(단독 재실행 통과). | `test:parallel-safe` 간헐 플래키 위험. | `QA-09`·M5 테스트에서 승격 감시자 준비 대기를 견고하게 조정하고 CI 재시도 대신 근본 타이밍 원인 명시. |
| `DEF-05` | `S2` | [benchmark-hotpaths.ts](../../scripts/benchmark-hotpaths.ts)는 `--baseline`/`--enforce` 임계값이 구현되어 있으나 `package.json`의 `benchmark:hotpaths:ci`가 `--profile ci`만 실행해 회귀 실패 게이트가 비활성. | 핫패스 성능 퇴행이 CI에서 자동 차단되지 않음. | `PM-08`에서 버전 관리 베이스라인 JSON과 `--enforce` 연결. |
| `DEF-06` | `S2` | [agent-hub-m4.test.ts](../../tests/unit/agent-hub-m4.test.ts)의 1만 경로 스케일 테스트는 DB 직렬화·파싱 없이 인메모리 객체로만 `HubTreeState`를 측정하고, `rAF` 기반 실브라우저 자동화 프레임 드롭 테스트가 없음. | `GET /api/hub/board` JSON 응답 크기/지연 및 실제 렌더링 병목을 회귀로 잡지 못함. | `QA-05`, `QA-08`로 보강. |
| `DEF-07` | `S3` | [agent-hub-design.md](../architecture/agent-hub-design.md)의 상단 frontmatter(`status: proposal`)·안내 문구가 §8(M1~M5 `구현됨`)과 불일치했음. | 독자 오해 유발. | 상단 상태를 `implemented`로 동기화 완료(본 영역 문서화 시 함께 정비). |
