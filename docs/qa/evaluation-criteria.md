---
docType: reference
sourceLocale: ko
canonical: true
lastVerified: "2026-12-21"
owner: "Bun Graph DB maintainers"
sources:
  - docs/architecture/agent-hub-design.md
  - src/presentation/http/observability/MetricsRegistry.ts
  - scripts/benchmark-hub-scan.ts
  - scripts/benchmark-hub-watch.ts
  - scripts/benchmark-hub-board.ts
  - scripts/hub-benchmark-baseline.ts
  - scripts/benchmark-hotpaths.ts
  - scripts/test-lanes.ts
  - src/presentation/http/StandaloneServer.ts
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
  - tests/unit/agent-hub-telemetry.test.ts
  - tests/unit/hub-benchmark-baseline.test.ts
  - tests/unit/benchmark-hotpaths.test.ts
  - tests/unit/pm-observability.test.ts
  - tests/unit/cross-platform-paths.test.ts
  - tests/comprehensive/agent-hub-load.test.ts
  - tests/comprehensive/agent-hub-watcher-soak.test.ts
  - tests/e2e/agent-hub-restart.e2e.test.ts
---

# 성능 모니터링 및 QA 평가 기준

이 문서는 에이전트 허브(M1~M5)와 Bun Graph DB 런타임의 **정량 평가 기준(SLI/SLO)**, **6대 릴리스 품질 게이트(G1~G6)**, **성능 회귀 판정 규칙**, **결함 심각도 및 Go/No-Go 규칙**을 정의한다.

---

## 1. 성능 SLI / SLO 목표 및 판정 임계값

목표값은 [에이전트 허브 설계 §9](../architecture/agent-hub-design.md#9-비기능-요구)(공간당 10만 경로, 동시 에이전트 50, 이벤트→보기 200ms 이내)와 실측 베이스라인을 근거로 한다.

| SLI ID | 지표 | 측정 조건 | Pass (목표) | Warn (주의) | Fail (차단) | 측정 수단 / 상태 |
| --- | --- | --- | --- | --- | --- | --- |
| `SLI-01` | 10만 경로 초기 스캔 시간 (`scanMs`) | 200 dirs × 500 files, `node:sqlite`, `autoWatch: false`, `memory` 또는 `file-wal` | ≤ 15,000ms | 15,001 ~ 25,000ms | > 25,000ms | `scripts/benchmark-hub-scan.ts` (`IMPLEMENTED`; 실측: `memory` 17,475ms·재검증 12,286ms, `file-wal` 15,433ms) |
| `SLI-02` | 10만 경로 스캔 피크 RSS | `SLI-01` 동일 | ≤ 512 MiB | 513 ~ 768 MiB | > 768 MiB | `benchmark-hub-scan.ts` (`IMPLEMENTED`; 실측: `memory` 354.3~387.4 MiB, `file-wal` 226.4 MiB) |
| `SLI-03` | 증분 감시 단일 파일 반영 지연 (p95) | 10만 경로 공간에서 단일 create/modify/move/delete | ≤ 200ms (debounce 80ms 포함) | 201 ~ 400ms | > 400ms | `scripts/benchmark-hub-watch.ts` (`IMPLEMENTED`; 실측 p95 106.355~111.164ms, `fullReconciles` 0) |
| `SLI-04` | `PreToolUse` 훅 종단 지연 (p95) | 로컬 HTTP loopback, 1개 공간, `POST /api/hub/check` | ≤ 50ms | 51 ~ 150ms | > 150ms | `PM-03` (`IMPLEMENTED`; `bun_graph_db_hub_hook_stage_latency_ms`로 `hash`/`http_rtt`/`client_total` 분리 계측) |
| `SLI-05` | `HubTreeState` 1만 경로 초기 로드 (`loadSnapshotMs`) | 실제 SQLite `GET /api/hub/board` 스냅숏 10,101 경로(10,000 파일) | ≤ 100ms (현재 테스트 상한 1,500ms) | 101 ~ 500ms | > 1,500ms | `scripts/benchmark-hub-board.ts` (`IMPLEMENTED`; 실측: 3.461~9.548ms) 및 `agent-hub-m4.test.ts` (실측: 7.788~8.933ms) |
| `SLI-06` | `HubTreeState` 1만 경로 전체 펼침+평탄화 | `expandAll()` + `visibleRows()` | ≤ 100ms (현재 상한 2,000ms) | 101 ~ 300ms | > 2,000ms | `scripts/benchmark-hub-board.ts` (`IMPLEMENTED`; 실측: 38.613~68.396ms) 및 `agent-hub-m4.test.ts` (실측: 60.33~78.895ms) |
| `SLI-07` | `HubTreeState` 1만 경로 경로 검색 (`searchMs`) | 대소문자 무시 부분 일치 + 조상 유지 | ≤ 20ms (현재 상한 1,500ms) | 21 ~ 100ms | > 1,500ms | `scripts/benchmark-hub-board.ts` (`IMPLEMENTED`; 실측: 1.628~4.453ms) 및 `agent-hub-m4.test.ts` (실측: 2.515~4.21ms) |
| `SLI-08` | `HubTreeState` 1만 경로 라이브 갱신 주기 (p50 / p95) | 200회 혼합 이벤트(`write`/`claim`/`path`) | p50 ≤ 5ms, p95 ≤ 16ms | p50 ≤ 16ms, p95 ≤ 32ms | p50 > 16ms 또는 avg > 32ms | `scripts/benchmark-hub-board.ts` (`IMPLEMENTED`; 실측: p50 1.458~1.616ms, p95 8.55~16.648ms, avg 3.72~5.021ms) 및 `agent-hub-m4.test.ts` (실측: p50 1.442~2.18ms, p95 10.346~14.816ms) |
| `SLI-09` | `/studio/hub` 1만 경로 DOM 행 가상화 상한 | 10,001 경로 전체 펼침 상태 브라우저 뷰포트 | DOM 행 ≤ 80 (총 요소 ≤ 200) | 81 ~ 150 | > 150 | `scripts/qa-hub-browser.ts` (`QA-08`, `IMPLEMENTED`; Chrome 실측: `maxDomRows: 46`) |
| `SLI-10` | 브라우저 스크롤/갱신 프레임 드롭률 | 비스로틀 포그라운드 탭, 1만 경로 60Hz 스크롤 | >25ms 드롭 ≤ 5%, Long Task(>50ms) 0건 | 5~15% | > 15% 또는 Long Task ≥ 3건 | `scripts/qa-hub-browser.ts` (`QA-08`, `IMPLEMENTED`; Chrome 실측: `rafDropRate: 0`, `rafFrameCount: 99`, `p95FrameDeltaMs: 16.8ms`, Long Task 0건) |
| `SLI-11` | 이벤트 발생→보기 반영 지연 (p95) | 서버 `WorkspaceEventBus` → SSE → DOM `rAF` | ≤ 200ms | 201 ~ 500ms | > 500ms | `PM-09` (`IMPLEMENTED`; `eventToApplyStats()` 500샘플 링 버퍼와 `/studio/hub` 진단 드로어가 `count`·`p50Ms`·`p95Ms`·`maxMs`·SLI-11 Pass/Warn/Fail/`-`를 표시, `tests/unit/pm-observability.test.ts` 검증) |
| `SLI-12` | 50 동시 에이전트 경합 무결성 | `plan`/`claim`/`check`/`complete` 동시 부하 | 원자성 위반 0건, `SQLITE_BUSY` 0건, p95 ≤ 100ms | p95 101 ~ 250ms | 위반 ≥ 1건 또는 오류율 > 0% | `QA-07` (`IMPLEMENTED`; `tests/comprehensive/agent-hub-load.test.ts` 실측: 50 agents, 476 ops, p95 2.675ms, max 12.115ms, errors 0) |
| `SLI-13` | 중첩 공간 공유 OS 감시자 비율 | 루트 + N개 하위 공간 | `activeOsWatchers === 1`, `reusedWatchers === N` | — | > 1 | `agent-hub-m5.test.ts` (`IMPLEMENTED`) |
| `SLI-14` | 허브 다운 시 훅 fail-open 성공률 | 연결 불가 포트/타임아웃 | 100% exit 0 (명시 `failClosed` 제외) | — | < 100% | `agent-hub-m3.test.ts` (`IMPLEMENTED`) |

---

## 2. 회귀 판정 규칙 (베이스라인 비교)

코어 핫패스([benchmark-hotpaths.ts](../../scripts/benchmark-hotpaths.ts))와 동일한 이중 임계값 원칙을 허브 베이스라인에도 적용한다.

- **경고/실패 동시 조건**:
  - 중앙값(median) 회귀 > **15%** AND 절대 증가분 `deltaMs >= 5ms`
  - 또는 p95 회귀 > **20%** AND 절대 증가분 `deltaMs >= 5ms`
- **단일 샷 기간 지표**: `scanMs` 등 단일 샷 지표는 회귀 > **15%** AND `deltaMs >= 5ms`로 판정하거나, `limits.maxAbsoluteMs`(예: `SLI-01`의 `scanMs` 25,000ms)를 초과하면 차단한다.
- **노이즈 억제**: `deltaMs < 5ms`인 미세 흔들림은 실패로 판정하지 않는다.
- **메모리 회귀**: 피크 RSS > 베이스라인 대비 **+20%** AND `>= +32 MiB`이면 경고, `SLI-02` 상한(768 MiB) 초과 시 차단한다.
- **CI 적용**: 공용 스키마와 비교 로직은 [hub-benchmark-baseline.ts](../../scripts/hub-benchmark-baseline.ts)가 구현하고, 베이스라인 JSON 파일은 `docs/qa/baselines/`에 버전 관리한다. 변경 PR은 `--baseline <file> --enforce`로 판정하며(`PM-08`), 허브 스캔·감시·보드는 `--write-baseline <file>`로 재기록한다. 핫패스는 `pnpm run benchmark:hotpaths:enforce`가 기준선 게이트를 실행한다.

---

## 3. 6대 릴리스 품질 게이트 (`G1`~`G6`)

| 게이트 | 이름 | 검증 명령 / 기준 | 통과 조건 |
| --- | --- | --- | --- |
| `G1` | 정적 · 문서 · 빌드 · 이식성 | `pnpm run check:static` · `pnpm run release:check` · `biome lint --error-on-warnings <변경 파일>` | 오류·경고 0건, 정본 문서 깨진 링크 0개, `pnpm run release:check`가 진입점 `dist/core/index.js`·`dist/embedded/index.js`·`dist/ui/index.js`·`dist/feedback/index.js`에서 도달 가능한 번들 그래프를 따라가 각 번들 그래프의 `nodeImports: []`를 확인(비도달 파일이나 `dist` 전체 스캔이 아님) |
| `G2` | 테스트 레인 무결성 | `pnpm run test:lanes:audit` · `test:parallel-safe` · `test:serial-only` · `test:e2e` | 미분류/중복 파일 0개, 모든 레인 100% PASS |
| `G3` | 보안 · 경계 · 권한 | M1~M5 경로 탈출·심볼릭 링크·`AccessControl` 테스트 (+ `QA-10`) | `..`·절대경로·형제 접두사·심볼릭 링크 탈출 100% `400 PATH_OUTSIDE_SPACE`, 교차 공간 비인가 접근 0건 |
| `G4` | 원자성 · 수명주기 · 복구 | 다중 경로 claim 롤백, TTL 만료, `SessionEnd` 일괄 abort, `close`/`dispose`, `require_lease` 업그레이드 | 부분 claim·롤백 이벤트 유출 0건, 잔류 타이머/감시자 0건 |
| `G5` | MCP · Hook · Git 규약 | `pnpm run check:mcp-spec` · `bin/agent-hub-hook` · `scripts/hub-pre-commit` 테스트 | `enforce` 차단 및 `holderId` 사유 출력, 오프라인 fail-open 100%, `tools/list` 스키마/annotation 완전성 |
| `G6` | UI 가상화 · 성능 기준선 | `scripts/benchmark-hub-scan.ts` · `scripts/benchmark-hub-watch.ts` · `scripts/benchmark-hub-board.ts` · `pnpm run benchmark:hotpaths:enforce` · `agent-hub-m4.test.ts` + 실브라우저 `/studio/hub` 점검 (+ `QA-08`) | 접힌 디렉터리 하위 충돌 롤업 표시, 1만 경로 DOM 행 ≤ 80, 콘솔 오류 0건, 기준선 비교 실패 0건, `SLI-01..SLI-12` 실패 0건 |

교차 플랫폼 검증(`QA-13`, `PARTIAL`)은 [.github/workflows/cross-platform.yml](../../.github/workflows/cross-platform.yml)의 Ubuntu·macOS·Windows 매트릭스에서 `check:docs`, `typecheck`, 훅 구문 검사, `cross-platform-paths`·허브·관측성 테스트를 실행하고, [tests/unit/cross-platform-paths.test.ts](../../tests/unit/cross-platform-paths.test.ts)가 Windows 드라이브/UNC 경로와 훅·`pre-commit` 서브프로세스를 검증한다. 로컬 macOS 검증까지 완료된 상태이며, 원격 GitHub Actions의 Ubuntu/Windows 실행 결과는 푸시 후 확인한다.

---

## 4. 결함 심각도 및 Go / No-Go 규칙

| 심각도 | 정의 | 릴리스 판정 |
| --- | --- | --- |
| `S0` (Blocker) | 데이터 손실, 부분 claim으로 인한 원자성 파괴, 경로/권한 탈출, 서버 크래시, `node:*` 이식성 위반 | **No-Go** (즉시 수정 필수) |
| `S1` (Major) | 핵심 API 500 오류(예: 범용 속성 API 불일치), 강제 모드 미차단, 10만 경로 감시 퇴행(전체 재스캔), `SLI-*` Fail 초과 | **No-Go** (예외 승인 시에만 완화·이슈 연결) |
| `S2` (Minor) | UI 중복 표기, 지표 범위 과소 보고, 병렬 테스트 간헐 플레이크, 자동 게이트 미연결(`DEF-06` 잔여) | 조건부 Go (후속 작업 백로그 등록) |
| `S3` (Cosmetic) | 문서 상태 문구 불일치, 비기능 문구 다듬기 | Go (정기 정비) |

### Go 판정 조건
1. `G1`~`G5` 100% PASS (UI 변경 시 `G6` 필수).
2. 미해결 `S0` **0건**.
3. 미해결 `S1`은 **0건**이거나 명시적 범위 경계와 완화 계획이 문서화되어 있어야 한다.

---

## 5. 현재 기록된 기준선 스냅숏

### M1 10만 경로 초기 스캔 (`scripts/benchmark-hub-scan.ts`)
- 환경: 200 dirs × 500 files (총 100,000 파일 + 200 디렉터리 + 루트 `""` = 100,201 노드), `createTestContainer()` `node:sqlite`, `PRAGMA foreign_keys=ON`, `autoWatch: false`. `memory` 모드는 인메모리 DB를, `file-wal` 모드는 `mkdtempSync` 임시 SQLite 파일과 WAL 모드를 사용한다.
- `memory` 기준선 생성 결과: `{"paths":100201,"dirs":200,"files":100000,"skipped":0,"scanMs":17475,"totalMs":25362,"rssMb":378.5,"dbMode":"memory"}`.
- `memory` `--enforce` 재검증 결과: `{"paths":100201,"dirs":200,"files":100000,"skipped":0,"scanMs":12286,"totalMs":19367,"rssMb":387.4,"dbMode":"memory"}` (`comparison.status: "pass"`, `scanMs` 12,286~17,475ms, `rssMb` 354.3~387.4 MiB).
- `file-wal` 실측 결과: `{"paths":100201,"dirs":200,"files":100000,"skipped":0,"scanMs":15433,"totalMs":24710,"rssMb":226.4,"dbMode":"file-wal"}`.
- 버전 관리 기준선: [hub-scan.baseline.json](./baselines/hub-scan.baseline.json).

### QA-05 실제 SQLite 보드·1만 경로 트리 파이프라인 (`scripts/benchmark-hub-board.ts`)
- 환경: `createTestContainer()` 인메모리 `node:sqlite`, 100 dirs × 100 files = 10,000 파일(총 10,101 노드), 활성 claims 40·plans 20·locks 60, 실제 `handleHubRoute` `GET /api/hub/board` → JSON 파싱 → `HubTreeState.loadSnapshot` → expand/collapse/search → 200회 혼합 라이브 이벤트.
- 기준선 생성 결과: `{"nodes":10000,"paths":10101,"dirs":100,"files":10000,"claims":40,"plans":20,"locks":60,"boardRequestMs":188.253,"boardPayloadBytes":2814741,"jsonParseMs":10.871,"loadSnapshotMs":9.548,"expandAllVisibleRowsMs":68.396,"collapseAllMs":0.17,"searchMs":4.453,"searchMatchedRows":100,"liveUpdateEvents":200,"p50UpdateCycleMs":1.616,"p95UpdateCycleMs":16.648,"avgUpdateCycleMs":5.021,"rssMb":250.1}`.
- `--enforce` 재검증 결과: `{"nodes":10000,"paths":10101,"dirs":100,"files":10000,"claims":40,"plans":20,"locks":60,"boardRequestMs":122.234,"boardPayloadBytes":2814741,"jsonParseMs":5.382,"loadSnapshotMs":4.676,"expandAllVisibleRowsMs":38.613,"collapseAllMs":0.092,"searchMs":2.522,"searchMatchedRows":100,"liveUpdateEvents":200,"p50UpdateCycleMs":1.458,"p95UpdateCycleMs":9.419,"avgUpdateCycleMs":3.901,"rssMb":271}` (`comparison.status: "pass"`).
- 버전 관리 기준선: [hub-tree-10k.baseline.json](./baselines/hub-tree-10k.baseline.json).

### QA-06 10만 경로 증분 감시 지연 (`scripts/benchmark-hub-watch.ts`)
- 환경: 200 dirs × 500 files + 15개 사전 생성 감시 대상 + 루트/디렉터리 = 100,216 경로, `autoWatch: true`, 기본 80ms 디바운스, `--iterations 5`(create/modify/move/delete 각 5회, 총 20회), macOS FSEvents bounded scratch-file readiness probe.
- 기준선 생성 결과: `{"paths":100216,"iterations":5,"operations":{"create":{"p50Ms":93.884,"p95Ms":98.971,"maxMs":98.971},"modify":{"p50Ms":96.793,"p95Ms":114.737,"maxMs":114.737},"move":{"p50Ms":100.48,"p95Ms":110.786,"maxMs":110.786},"delete":{"p50Ms":98.105,"p95Ms":111.164,"maxMs":111.164}},"p50Ms":96.482,"p95Ms":111.164,"maxMs":114.737,"incrementalReconciles":20,"fullReconciles":0,"sli03Met":true,"rssMb":309.5,"telemetry":{"reconcileModes":{"incremental":20,"full":0},"reconcileDurationMs":{"p50Ms":8,"p95Ms":21,"maxMs":23},"pendingPathsMax":2}}`.
- `--enforce` 재검증 결과: `{"paths":100216,"iterations":5,"operations":{"create":{"p50Ms":96.208,"p95Ms":99.456,"maxMs":99.456},"modify":{"p50Ms":97.297,"p95Ms":99.402,"maxMs":99.402},"move":{"p50Ms":102.86,"p95Ms":106.355,"maxMs":106.355},"delete":{"p50Ms":99.88,"p95Ms":110.862,"maxMs":110.862}},"p50Ms":99.113,"p95Ms":106.355,"maxMs":110.862,"incrementalReconciles":20,"fullReconciles":0,"sli03Met":true,"rssMb":339.3,"telemetry":{"reconcileModes":{"incremental":20,"full":0},"reconcileDurationMs":{"p50Ms":7,"p95Ms":16,"maxMs":19},"pendingPathsMax":2}}` (`comparison.status: "pass"`, `fullReconciles: 0`).
- 버전 관리 기준선: [hub-watch.baseline.json](./baselines/hub-watch.baseline.json).

### QA-07 50 동시 에이전트 경합 부하 (`tests/comprehensive/agent-hub-load.test.ts`)
- 실측 요약: `{"agents":50,"ops":476,"conflicts":101,"errors":0,"p50Ms":0.331,"p95Ms":2.675,"maxMs":12.115}`. 원자성 위반 0건, `SQLITE_BUSY` 0건, `allow`/`warn`/`deny` 판정 일관성 위반 0건, `SLI-12` p95 목표(≤100ms) 충족.

### M4 1만 경로 `HubTreeState` (`tests/unit/agent-hub-m4.test.ts`)
- 기록 결과: `{"nodes":10000,"loadSnapshotMs":7.788,"expandAllVisibleRowsMs":60.33,"collapseAllMs":0.037,"searchMs":2.515,"liveUpdatesMs":1011.011,"liveUpdatesCount":200,"avgUpdateCycleMs":5.055,"medianUpdateCycleMs":1.871,"p95UpdateCycleMs":13.406,"visibleRowsAfterExpand":10000,"searchMatchedRows":99,"finalNodeCount":10132,"finalActiveClaims":67}`.
- 브라우저 가상화 실측 (`ego-browser`, 10,001 경로 전체 펼침): DOM 행 `45`, 총 DOM 요소 `92`. 비스로틀 포그라운드 프레임 드롭 자동 측정은 `QA-08`로 이관한다.

### 코어 핫패스 기준선 (`scripts/benchmark-hotpaths.ts --profile ci`)
- 기준선 파일: [hotpaths.baseline.json](./baselines/hotpaths.baseline.json) (`profile: ci`, 1,000 nodes, attributeFanout 6, warmup 3, samples 15). 기준선 생성 및 `pnpm run benchmark:hotpaths:enforce` 재검증 모두 `comparison.status: "pass"`, `enforced: true`, `warnings: []`.

| 벤치마크 | 기준선 medianMs / p95Ms | enforce 재검증 medianMs / p95Ms |
| --- | --- | --- |
| `search.eav-fanout-fts-deep-offset` | 2.87875 / 3.578375 | 3.181375 / 5.8195 |
| `graph.outgoing-dependency-tree` | 0.307041 / 0.489041 | 0.2805 / 0.434209 |
| `persistence.jsonl-multi-page-export` | 4.97875 / 9.044792 | 4.239416 / 6.806291 |
| `write.atomic-node-with-attributes` | 0.812292 / 12.610792 | 0.578334 / 12.716875 |
| `projection.cache-miss` | 0.105875 / 0.537417 | 0.100917 / 0.183833 |
| `projection.cache-hit` | 0.000542 / 0.003708 | 0.000583 / 0.002 |
