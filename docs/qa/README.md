---
docType: explanation
sourceLocale: ko
canonical: true
lastVerified: "2026-12-21"
owner: "Bun Graph DB maintainers"
sources:
  - src/presentation/http/observability/MetricsRegistry.ts
  - src/presentation/http/observability/OpsRoutes.ts
  - src/core/utils/PerformanceMonitor.ts
  - src/application/hub/PathIndexService.ts
  - src/application/hub/PathOccupancyService.ts
  - src/application/hub/SpaceMirror.ts
  - src/application/hub/WriteReportService.ts
  - src/application/hub/AnchorExtractor.ts
  - src/presentation/ui/hub/HubTreeState.ts
  - bin/agent-hub-hook
  - scripts/hub-pre-commit
  - scripts/hub-simulator.ts
  - scripts/benchmark-hub-scan.ts
  - scripts/benchmark-hub-watch.ts
  - scripts/benchmark-hub-board.ts
  - scripts/hub-benchmark-baseline.ts
  - scripts/benchmark-hotpaths.ts
  - scripts/benchmark-vector-storage.ts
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
  - tests/unit/agent-hub-security.test.ts
  - tests/unit/agent-hub-hook-faults.test.ts
  - tests/unit/hub-benchmark-baseline.test.ts
  - tests/unit/observability-studio-and-security-ops.test.ts
  - tests/unit/benchmark-hotpaths.test.ts
  - tests/unit/performance-monitor.test.ts
  - tests/unit/pm-observability.test.ts
  - tests/unit/cross-platform-paths.test.ts
  - tests/comprehensive/agent-hub-load.test.ts
  - tests/comprehensive/agent-hub-watcher-soak.test.ts
  - tests/e2e/agent-hub-restart.e2e.test.ts
---

# 성능 모니터링 및 QA 전문 영역

이 영역은 Bun Graph DB와 에이전트 허브(M1~M5)의 **성능 계측·관측성(Performance Monitoring)** 과 **품질 보증(QA)·릴리스 판정**을 전담하는 정본(SSOT) 설계 허브다. 코드 구현과 테스트 레인이 이미 제공하는 기능과 앞으로 채워야 할 관측·검증 공백을 같은 ID 체계(`PM-*`, `QA-*`, `DEF-*`)로 관리한다.

## 1. 목적과 경계

- **포함 범위**:
  - 에이전트 허브(`PathIndexService`, `PathOccupancyService`, `SpaceMirror`, `WriteReportService`, `AnchorExtractor`, `HubRoutes`, `bin/agent-hub-hook`, `scripts/hub-pre-commit`, `/studio/hub`) 및 코어 저장소의 성능 계측 계약
  - `MetricsRegistry` Prometheus/JSON 메트릭, `PerformanceMonitor`, 벤치마크 스크립트, 부하/소크 시나리오, 브라우저 가상화 검증
  - 기능 목록(`PM-*`, `QA-*`), 확인된 결함(`DEF-*`), 정량 평가 기준(SLI/SLO, 회귀 임계값, 릴리스 Go/No-Go 게이트)
- **비목표**:
  - 외부 APM/Grafana/Alertmanager 배포 매니페스트 작성은 범위 밖이다(표준 Prometheus 텍스트·JSON 엔드포인트 계약까지만 정의).
  - 일반 기능 개발 로드맵은 [에이전트 허브 설계](../architecture/agent-hub-design.md)와 [운영 및 관리 가이드](../guides/OPERATIONS_GUIDE.md)가 소유한다.

## 2. 문서 구성

| 문서 | 역할 | 주요 ID 체계 |
| --- | --- | --- |
| [기능 리스트 (`feature-list.md`)](./feature-list.md) | 현재 구현된 계측·QA·워크스페이스 자산, 후속 설계 항목, 확인된 결함 목록 | `PM-01..PM-12`, `QA-01..QA-14`, `WS-01..WS-08`, `DEF-01..DEF-12` |
| [평가 기준 (`evaluation-criteria.md`)](./evaluation-criteria.md) | SLI/SLO 목표치, 6대 릴리스 품질 게이트(G1~G6), 회귀 판정 규칙, 결함 심각도, 현재 기준선 스냅숏 | `SLI-*`, `G1..G6`, `S0..S3` |
| [베이스라인 (`baselines/`)](./baselines/) | 버전 관리되는 허브 스캔·감시·1만 경로 보드·핫패스 기준선 JSON | `hub-scan`, `hub-watch`, `hub-tree-10k`, `hotpaths` |

## 3. 4대 품질 축

```mermaid
flowchart LR
  subgraph PM["성능 모니터링 (PM)"]
    M1["실시간 텔레메트리<br/>MetricsRegistry · /metrics"]
    M2["지연·용량 계측<br/>스캔 · 감시 · 훅 · SSE · 트리"]
    M3["회귀 기준선<br/>JSON 베이스라인 · --enforce"]
  end

  subgraph QA["품질 보증 (QA)"]
    Q1["정확성 · 계약<br/>unit · contract · MCP · e2e"]
    Q2["부하 · 내구성<br/>50 에이전트 · 10만 경로 · 소크"]
    Q3["브라우저 · 이식성<br/>가상화 rAF · node:* 0개"]
  end

  M1 --> G["릴리스 판정 게이트<br/>G1~G6 (Go / No-Go)"]
  M2 --> G
  M3 --> G
  Q1 --> G
  Q2 --> G
  Q3 --> G
```

## 4. 기존 자산과의 연결

- **실시간 메트릭**: `GET /metrics` (Prometheus 텍스트 / `?format=json`, 전역 `admin` 권한, [MetricsRegistry.ts](../../src/presentation/http/observability/MetricsRegistry.ts), [OpsRoutes.ts](../../src/presentation/http/observability/OpsRoutes.ts)). 라우트 템플릿별 HTTP 지연(`bun_graph_db_http_route_duration_ms{route}`)·상태 코드(`bun_graph_db_http_responses_total{status}`), 옵트인 느린 작업(`bun_graph_db_slow_operations_total`), 런타임 메모리·이벤트 루프·SQLite WAL·대기 미추적 타이머 게이지를 함께 노출한다.
- **감사 로그**: `GET /api/audit-log` (전역 `admin` 권한)
- **인메모리 타이밍 유틸**: [PerformanceMonitor.ts](../../src/core/utils/PerformanceMonitor.ts). `MetricsRegistry.attachPerformanceMonitor`와 `StandaloneServer`의 `BUN_GRAPH_DB_SLOW_OP_THRESHOLD_MS` 옵트인으로 HTTP·허브 스캔/감시/체크·MCP 허브 도구 지연을 기록하며, 미연결 시에는 집계 전용으로 동작한다.
- **교차 플랫폼 검증**: [.github/workflows/cross-platform.yml](../../.github/workflows/cross-platform.yml)이 Ubuntu·macOS·Windows에서 문서·타입체크·훅 구문·허브/경로 테스트를 실행하고, [cross-platform-paths.test.ts](../../tests/unit/cross-platform-paths.test.ts)가 Windows 드라이브/UNC 경로와 훅·`pre-commit` 서브프로세스를 검증한다. `QA-13`은 원격 GitHub Actions의 Ubuntu/Windows 실행 확인 전까지 `PARTIAL` 상태다.
- **테스트 레인**: [test-lanes.ts](../../scripts/test-lanes.ts) (`parallel-safe`, `serial-only`, `e2e`, `stress`)
- **벤치마크**: [benchmark-hub-scan.ts](../../scripts/benchmark-hub-scan.ts)(메모리/`file-wal` 초기 스캔), [benchmark-hub-watch.ts](../../scripts/benchmark-hub-watch.ts)(10만 경로 증분 감시 지연), [benchmark-hub-board.ts](../../scripts/benchmark-hub-board.ts)(실제 SQLite `GET /api/hub/board` + `HubTreeState`), [benchmark-hotpaths.ts](../../scripts/benchmark-hotpaths.ts), [benchmark-vector-storage.ts](../../scripts/benchmark-vector-storage.ts)
- **회귀 기준선 비교**: 공용 스키마·이중 임계값 비교는 [hub-benchmark-baseline.ts](../../scripts/hub-benchmark-baseline.ts)가 담당한다. [docs/qa/baselines/](./baselines/)의 JSON 기준선을 `--baseline <file> --enforce`로 적용하며, `pnpm run benchmark:hotpaths:enforce`는 핫패스 CI 기준선 게이트다. 허브 벤치마크는 `pnpm run benchmark:hub:scan`, `pnpm run benchmark:hub:watch`, `pnpm run benchmark:hub:board`로 실행한다.
- **검증 스위트**: 계측·보안·훅 장애·재기동·부하·감시자 소크는 [agent-hub-telemetry.test.ts](../../tests/unit/agent-hub-telemetry.test.ts), [agent-hub-security.test.ts](../../tests/unit/agent-hub-security.test.ts), [agent-hub-hook-faults.test.ts](../../tests/unit/agent-hub-hook-faults.test.ts), [agent-hub-restart.e2e.test.ts](../../tests/e2e/agent-hub-restart.e2e.test.ts), [agent-hub-load.test.ts](../../tests/comprehensive/agent-hub-load.test.ts), [agent-hub-watcher-soak.test.ts](../../tests/comprehensive/agent-hub-watcher-soak.test.ts), [hub-benchmark-baseline.test.ts](../../tests/unit/hub-benchmark-baseline.test.ts)가 담당한다.
- **시뮬레이터**: [hub-simulator.ts](../../scripts/hub-simulator.ts) (`pnpm run demo:hub`), [occupancy-simulator.ts](../../scripts/occupancy-simulator.ts) (`pnpm run demo:occupancy`)
- **연관 문서**: [테스트 가이드](../development/TESTING.md), [운영 및 관리 가이드](../guides/OPERATIONS_GUIDE.md), [에이전트 허브 설계](../architecture/agent-hub-design.md)
