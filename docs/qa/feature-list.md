---
docType: reference
sourceLocale: ko
canonical: true
lastVerified: "2026-12-20"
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
  - tests/unit/row-concurrency-service.test.ts
  - tests/unit/agent-workspace-crdt-service.test.ts
  - tests/unit/workspace-event-feed.test.ts
  - tests/unit/agent-hub-telemetry.test.ts
  - tests/unit/agent-hub-security.test.ts
  - tests/unit/agent-hub-hook-faults.test.ts
  - tests/e2e/agent-hub-restart.e2e.test.ts
  - tests/comprehensive/agent-hub-load.test.ts
  - tests/comprehensive/agent-hub-watcher-soak.test.ts
  - tests/unit/benchmark-hotpaths.test.ts
---

# 성능 모니터링 및 QA 기능 리스트

이 문서는 성능 모니터링(`PM-*`), QA(`QA-*`), 워크스페이스 CRDT·MCP·시각화(`WS-*`) 영역의 기능 목록과 현재 구현 상태, 그리고 M1~M5 검증 중 확인된 결함(`DEF-*`)을 정리한다. 상태 표기는 `IMPLEMENTED`(동작 및 테스트 확인), `PARTIAL`(일부 연결 또는 제한적 계측), `PLANNED`(설계/명세 완료, 구현 대기), `FIXED`(수정 완료)를 사용한다. 상세 명세는 `managed/specs/06..08-*.md`로 분할 관리한다.

---

## 1. 성능 모니터링 기능 (`PM-*`)

| ID | 기능명 | 상태 | 우선순위 | 현재 위치 / 제안 위치 | 상세 명세 및 산출 지표 |
| --- | --- | --- | --- | --- | --- |
| `PM-01` | HTTP 공통 메트릭 및 표면 분류 | `IMPLEMENTED` | P0 | `MetricsRegistry.ts`, `OpsRoutes.ts` | `bun_graph_db_uptime_seconds`, `http_requests_total`, `http_errors_total`, `http_mutations_total`, `http_surface_requests_total{surface,method}`, `auth_decisions_total{outcome,code}`, `http_request_duration_ms` 히스토그램(`/studio/hub*`는 `studio` 표면 분류). |
| `PM-02` | 허브 판정(`allow`/`warn`/`deny`) 및 `untracked` 카운터 | `IMPLEMENTED` | P0 | `MetricsRegistry.ts`, `StandaloneServer.ts`, `HubRoutes.ts`, `McpRootToolHandlers.ts`, `WriteReportService.ts` | `45fc4af`: `pathOccupancyService.setTelemetry` 연결 및 `bun_graph_db_hub_check_breakdown_total{decision,op,mode,reason,surface}` 노출 완료(`agent-hub-telemetry.test.ts`). |
| `PM-03` | 훅 종단 지연(End-to-End) 및 실패 모드 계측 | `IMPLEMENTED` | P0 | `bin/agent-hub-hook`, `scripts/hub-pre-commit`, `HubRoutes.ts`, `MetricsRegistry.ts` | `45fc4af`·`7b52398`: `bun_graph_db_hub_hook_stage_latency_ms` 및 `bun_graph_db_hub_hook_failures_total` 분리 계측 완료. |
| `PM-04` | 미러 스캔·증분 감시 재조정 지연 및 처리량 | `IMPLEMENTED` | P0 | `SpaceMirror.ts`, `StandaloneServer.ts`, `MetricsRegistry.ts` | `45fc4af`: `spaceMirror.setTelemetry` 연결, `bun_graph_db_hub_scan_duration_ms`, `hub_scan_paths_total{kind}`, `hub_watch_reconcile_duration_ms`, `hub_watch_pending_paths`, `hub_watch_skipped_total{reason}` 노출 완료. |
| `PM-05` | 실시간 상태 게이지(공간·점유·계획·락·OS 감시자) | `IMPLEMENTED` | P0 | `SpaceMirror.getWatcherStats()`, `PathOccupancyService`, `MetricsRegistry.ts` | `45fc4af`: `bun_graph_db_hub_active_{spaces,claims,plans,locks}`, `bun_graph_db_hub_watched_spaces`, `bun_graph_db_hub_reused_watchers` 게이지 노출 완료. |
| `PM-06` | SSE 스트림 생존·드롭·팬아웃 계측 | `PARTIAL` | P1 | `WorkspaceEventStream.ts`, `MetricsRegistry.ts` | `45fc4af`: `bun_graph_db_sse_active_clients`, `bun_graph_db_sse_dropped_clients_total{reason}`, `bun_graph_db_sse_events_sent_total{type}` 구현 완료. **잔여**: `sse_fanout_duration_ms` 히스토그램. |
| `PM-07` | 앵커 재조정 결과 및 MCP 허브 도구 메트릭 | `IMPLEMENTED` | P1 | `PathOccupancyService.reconcileAnchors`, `McpRootToolHandlers.ts`, `MetricsRegistry.ts` | `45fc4af`: `bun_graph_db_hub_anchor_reconcile_total{outcome}`, `bun_graph_db_hub_mcp_tool_calls_total{tool,outcome}`, `bun_graph_db_hub_mcp_tool_duration_ms` 노출 완료. |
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
| `QA-07` | 50 동시 에이전트 경합·부하 테스트 (`stress` 레인) | `IMPLEMENTED` | P0 | `tests/comprehensive/agent-hub-load.test.ts` | `58c80cc`: 동시 에이전트 혼합 트래픽 원자성·409/allow/warn/deny 일관성·`SQLITE_BUSY` 0건 스위트 추가. |
| `QA-08` | 브라우저 자동화 시각·프레임 드롭 QA 스위트 | `PLANNED` | P1 | `scripts/qa-hub-browser.ts`(신규 예정) | 포그라운드(비스로틀) Chromium에서 1만 경로 `/studio/hub`의 펼치기/접기/검색/연속 스크롤/실시간 SSE 중 `rAF` 드롭률, Long Task(>50ms), DOM 행 상한(뷰포트+오버스캔), 콘솔 오류 0건 자동 단언. |
| `QA-09` | 다중 공간 공유 감시자 장애 전환 소크 테스트 | `IMPLEMENTED` | P1 | `tests/comprehensive/agent-hub-watcher-soak.test.ts` | `58c80cc`: 루트+중첩 공간 등록·해제·재등록, 승격/흡수 후 이벤트 유실 및 누수 검증 스위트 추가. |
| `QA-10` | 보안·경로 탈출·권한 퍼징 QA | `IMPLEMENTED` | P1 | `tests/unit/agent-hub-security.test.ts`, `PathNormalization.ts` | `7b52398`·`58c80cc`: 공백 감싸기 탈출 거부, URL 인코딩 `..`, 심볼릭 링크 순환, 교차 공간 권한 매트릭스 스위트 추가. |
| `QA-11` | `bin/agent-hub-hook`·`hub-pre-commit` 장애 주입 QA | `IMPLEMENTED` | P1 | `tests/unit/agent-hub-hook-faults.test.ts` | `58c80cc`: 타임아웃·HTTP 500·비정상 JSON·`failClosed` 경계 장애 주입 스위트 추가. |
| `QA-12` | 영속성·재기동 복구·마이그레이션 호환 E2E | `IMPLEMENTED` | P1 | `tests/e2e/agent-hub-restart.e2e.test.ts`, `StandaloneServer.ts` | `260540e`·`58c80cc`: 임시 포트 0 기동·중지 핸들 및 디스크 WAL 재기동 복구·스키마 업그레이드 E2E 추가. |
| `QA-13` | 크로스 플랫폼 감시/경로 호환성 매트릭스 | `PLANNED` | P2 | CI 매트릭스(macOS / Linux / Windows) | Linux `inotify` 비재귀/한계, macOS FSEvents 병합/워밍업, Windows 드라이브 문자·`\` 정규화 및 `pre-commit` 경로 검증. |
| `QA-14` | 통합 QA 대시보드·리포트 아티팩트 생성기 | `PLANNED` | P2 | `scripts/run-hub-qa-report.ts`(신규 예정) | `G1~G6` 실행 결과, `/metrics?format=json` 스냅숏, 벤치마크 JSON, 결함 상태를 단일 JSON+Markdown QA 리포트로 묶어 회귀 비교 지원. |

---

## 3. 확인된 결함 및 문서 불일치 백로그 (`DEF-*`)

| ID | 심각도 | 현상 및 근거 위치 | 영향 | 권고 조치 |
| --- | --- | --- | --- | --- |
| `DEF-01` | `S1` (`FIXED`) | `822f481`: [PathIndexService.ts](../../src/application/hub/PathIndexService.ts) 허브 속성 식별자를 `snake_case`로 이관. | 범용 `/api/attributes/tables/:hubTableId` 및 일반 Studio 조회 호환 복구. | 해결됨 (`822f481`). |
| `DEF-02` | `S2` (`FIXED`) | `822f481`: [HubTreeState.ts](../../src/presentation/ui/hub/HubTreeState.ts) 및 `OccupancyBoardState.ts`에서 `holderId` 중복 제거. | 이벤트 로그 `(점유: carol, carol)` 중복 표시 해소. | 해결됨 (`822f481`). |
| `DEF-03` | `S2` (`FIXED`) | `45fc4af`: [bin/agent-hub-hook](../../bin/agent-hub-hook) 응답 후 RTT 및 단계별 지연(`bun_graph_db_hub_hook_stage_latency_ms`) 분리 계측. | 실제 체감 훅 지연 관측 가능. | 해결됨 (`45fc4af`). |
| `DEF-04` | `S2` (`FIXED`) | `85e7965`: `tests/unit/agent-hub-m5.test.ts` 승격 감시자 워밍업 대기 안정화. | `test:parallel-safe` 간헐 플래키 완화. | 해결됨 (`85e7965`). |
| `DEF-05` | `S2` | [benchmark-hotpaths.ts](../../scripts/benchmark-hotpaths.ts)는 `--baseline`/`--enforce` 임계값이 구현되어 있으나 `package.json`의 `benchmark:hotpaths:ci`가 `--profile ci`만 실행해 회귀 실패 게이트가 비활성. | 핫패스 성능 퇴행이 CI에서 자동 차단되지 않음. | `PM-08`에서 버전 관리 베이스라인 JSON과 `--enforce` 연결. |
| `DEF-06` | `S2` | [agent-hub-m4.test.ts](../../tests/unit/agent-hub-m4.test.ts)의 1만 경로 스케일 테스트는 DB 직렬화·파싱 없이 인메모리 객체로만 `HubTreeState`를 측정하고, `rAF` 기반 실브라우저 자동화 프레임 드롭 테스트가 없음. | `GET /api/hub/board` JSON 응답 크기/지연 및 실제 렌더링 병목을 회귀로 잡지 못함. | `QA-05`, `QA-08`로 보강. |
| `DEF-07` | `S3` (`FIXED`) | [agent-hub-design.md](../architecture/agent-hub-design.md)의 상단 frontmatter(`status: implemented`) 동기화 완료. | 독자 오해 해소. | 해결됨. |

---

## 4. 워크스페이스 CRDT · `workspace_*` MCP · 시각화 기능 (`WS-*`)

행/속성 단위 협업 워크스페이스와 `tfg-toolkit` 시각화 연계의 현재 상태 및 후속 구현 대상이다. 세부 명세는 [06-workspace-crdt-spec.md](../../managed/specs/06-workspace-crdt-spec.md), [07-workspace-mcp-tools-spec.md](../../managed/specs/07-workspace-mcp-tools-spec.md), [08-workspace-visualizer-qa-spec.md](../../managed/specs/08-workspace-visualizer-qa-spec.md)로 분할 관리한다.

| ID | 기능명 | 상태 | 우선순위 | 위치 / 명세 참조 | 상세 요약 |
| --- | --- | --- | --- | --- | --- |
| `WS-01` | 행 단위 낙관적 동시성 제어 (`RowConcurrencyService`) | `IMPLEMENTED` | P0 | `RowConcurrencyService.ts`, `ConcurrencyRoutes.ts` (`REQ-WS-002`) | `node_revisions` CAS, TTL 기반 `node_locks`, 단조 `node_change_log`, `/api/concurrency/*`. |
| `WS-02` | Plan-keyed CRDT v2 인식 계층 및 속성 단위 점유·인계 | `IMPLEMENTED` | P0 | `AgentWorkspaceCrdtService.ts` (`REQ-WS-001`, `REQ-WS-002`) | `bgdb-workspace-crdt/v2`, `(table_id, node_id, agent_id, plan_id)` LWW-Element-Map, `DEFAULT_MAX_MERGE_LAMPORT_SKEW`, 묘비 우위, 비중복 속성 공존·중복 `409 WORKSPACE_CLAIM_CONFLICT`, 완료 인계(`handoffSummary`). |
| `WS-03` | 워크스페이스 REST·보드·SSE 및 `/studio/occupancy` | `IMPLEMENTED` | P0 | `WorkspaceRoutes.ts`, `WorkspaceBoardRoutes.ts`, `WorkspaceEventStream.ts` (`REQ-WS-003`) | `/api/workspace/*` 10종, `/api/workspace/board`, `/api/workspace/board/rows`, `/api/workspace/events` SSE, `/studio/occupancy` 내장 뷰어. |
| `WS-04` | `tfg-toolkit` HTML/CRDT 뷰어 및 `identifier-matrix` 라이브 어댑터 | `IMPLEMENTED` | P1 | `tfg-toolkit` `preview-html.ts` (`ca3b705`, `5702cfa`), `identifier-matrix/serve-visualizer.mjs` (`REQ-WVIS-001`) | `O3` 셀프-컨테인드 HTML 뷰어(물리 병합 `<td rowspan>`, 그룹 배색, 3단 워크스페이스 패널, CRDT v2 `planId`/`expiresAt` 정렬). |
| `WS-05` | `workspace_*` MCP 도구 10종 래퍼 | `PLANNED` | P0 | `McpToolRegistry.ts`, `McpRootToolHandlers.ts` (`REQ-WMCP-001..005`) | HTTP 없이 MCP로 직접 계획 예고·속성 점유·업데이트·인계·중단·컨텍스트 조회·CRDT 스냅샷/병합을 호출하는 표준 도구군. `hub_*`(경로)와 단일 `AgentWorkspaceCrdtService` 재사용. |
| `WS-06` | `serve-visualizer.mjs` 실브라우저 자동화 시각·경합 QA | `PLANNED` | P1 | `identifier-matrix/serve-visualizer.mjs` (`REQ-WVIS-002`) | 2개 탭/에이전트 `plan` → 비중복 점유 → `409` 충돌 배너 → `complete` 인계 → `abort` 묘비, 필터 평면화, 다크/라이트 테마, 콘솔 오류 0건 자동 검증. |
| `WS-07` | 외부 뷰어 SSE 실시간 스트림 옵션 및 `/studio/occupancy` 경계 정렬 | `PLANNED` | P1 | `tfg-toolkit` `preview-html.ts`, `WorkspaceEventStream.ts` (`REQ-WVIS-003`) | 2초 폴링 외에 `/api/workspace/events` SSE 옵트인 구독을 지원하고 `/studio/occupancy`(내장 실시간 운영) vs `identifier-matrix`(245행 검토·병합 시연) 역할을 명확히 분리. |
| `WS-08` | 식별자 거버넌스·의존성 후속 정렬 | `PLANNED` | P2 | `package.json`, `gpt_space/projects/IDENTIFIER-SYSTEM.md` (`REQ-WVIS-004`) | `OFL-` Gate 2/3 확정, Tier 0-5 권위 슬러그 승인, `identifier-matrix` 잔여 `needs-audit` 6건, `bun-graph-db/package.json` stale `file:` 경로 수정. |
