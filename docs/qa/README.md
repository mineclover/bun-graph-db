---
docType: explanation
sourceLocale: ko
canonical: true
lastVerified: "2026-12-20"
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
  - scripts/benchmark-hotpaths.ts
  - scripts/benchmark-vector-storage.ts
  - scripts/test-lanes.ts
tests:
  - tests/unit/agent-hub-m1.test.ts
  - tests/unit/agent-hub-m2.test.ts
  - tests/unit/agent-hub-m3.test.ts
  - tests/unit/agent-hub-m4.test.ts
  - tests/unit/agent-hub-m5.test.ts
  - tests/unit/observability-studio-and-security-ops.test.ts
  - tests/unit/benchmark-hotpaths.test.ts
  - tests/unit/performance-monitor.test.ts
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
| [기능 리스트 (`feature-list.md`)](./feature-list.md) | 현재 구현된 계측·QA·워크스페이스 자산, 후속 설계 항목, 확인된 결함 목록 | `PM-01..PM-12`, `QA-01..QA-14`, `WS-01..WS-08`, `DEF-01..DEF-07` |
| [평가 기준 (`evaluation-criteria.md`)](./evaluation-criteria.md) | SLI/SLO 목표치, 6대 릴리스 품질 게이트(G1~G6), 회귀 판정 규칙, 결함 심각도, 현재 기준선 스냅숏 | `SLI-*`, `G1..G6`, `S0..S3` |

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

- **실시간 메트릭**: `GET /metrics` (Prometheus 텍스트 / `?format=json`, 전역 `admin` 권한, [MetricsRegistry.ts](../../src/presentation/http/observability/MetricsRegistry.ts), [OpsRoutes.ts](../../src/presentation/http/observability/OpsRoutes.ts))
- **감사 로그**: `GET /api/audit-log` (전역 `admin` 권한)
- **인메모리 타이밍 유틸**: [PerformanceMonitor.ts](../../src/core/utils/PerformanceMonitor.ts) (현재 에이전트 허브 미연결)
- **테스트 레인**: [test-lanes.ts](../../scripts/test-lanes.ts) (`parallel-safe`, `serial-only`, `e2e`, `stress`)
- **벤치마크**: [benchmark-hub-scan.ts](../../scripts/benchmark-hub-scan.ts), [benchmark-hotpaths.ts](../../scripts/benchmark-hotpaths.ts), [benchmark-vector-storage.ts](../../scripts/benchmark-vector-storage.ts)
- **시뮬레이터**: [hub-simulator.ts](../../scripts/hub-simulator.ts) (`pnpm run demo:hub`), [occupancy-simulator.ts](../../scripts/occupancy-simulator.ts) (`pnpm run demo:occupancy`)
- **연관 문서**: [테스트 가이드](../development/TESTING.md), [운영 및 관리 가이드](../guides/OPERATIONS_GUIDE.md), [에이전트 허브 설계](../architecture/agent-hub-design.md)
