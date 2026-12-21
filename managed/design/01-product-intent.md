---
title: Bun Graph DB Product Intent and Design Principles
type: design-spec
track: design
---

# [[ProductIntent]]

> 상위 허브: [[ProjectOverview]] · 정형 명세: [[ArchitectureSpec]], [[StudioSelfDocSpec]], [[SchemaFkGraphologySpec]], [[McpAndApiSpec]], [[PersistenceAndOpsSpec]], [[WorkspaceCrdtSpec]], [[WorkspaceMcpToolsSpec]], [[WorkspaceVisualizerQaSpec]], [[AgentHubOccupancySpec]] · 구현 안내: [[SystemImplementation]]

## 1. 핵심 목적과 사용자 가치

### REQ-INTENT-001 — 노코드 스키마 · 자기 설명 · 자동 쿼리 · 관계 시각화의 순환

```yaml meta
id: REQ-INTENT-001
status: active
```

Bun Graph DB는 초보자부터 개발자·AI 에이전트까지 누구나 **직접 설계한 데이터 표의 구조와 의미를 스스로 설명하고 탐색할 수 있는 지식·스펙 그래프 플랫폼**입니다.

1. **노코드 표 및 외래 키 설계**: 코드를 작성하지 않고 표와 컬럼, 타 테이블 참조 관계를 즉시 정의합니다([[SchemaFkGraphologySpec]]).
2. **자기 설명 허브(설명서)**: 사용자가 직접 표와 컬럼의 뜻, 작성 예시, 버전별 안내를 기록하고 관리하며, 그 설명이 입력 폼·표 헤더·관계 지도에 자연스럽게 공유됩니다([[StudioSelfDocSpec]]).
3. **API 코드 없는 간편 입력**: 스키마 정의만으로 입력 폼과 조회 템플릿이 자동 완성되어 그래프 문법을 몰라도 안전하게 저장·조회할 수 있습니다([[SchemaFkGraphologySpec]]).
4. **전체 연결 구조 시각화**: 표 간 외래 키 의존성과 노드 관계를 인터랙티브 관계 지도로 파악합니다.
5. **휴대 가능한 AI 에이전트 메모리**: 로컬, 브라우저 오프라인 환경, 단일 엣지 환경 어디서나 동일한 의미 모델, AI 도구 연동, 스냅샷 복구, 5-신호 메모리 회상을 유지합니다([[ArchitectureSpec]], [[McpAndApiSpec]], [[PersistenceAndOpsSpec]]).
6. **다중 에이전트 경로·행 조율**: 여러 에이전트가 같은 저장소 경로와 표 행을 동시에 다룰 때 계획·점유·인계·충돌 판정과 실시간 이벤트를 공유해 작업 충돌을 사전에 줄입니다([[WorkspaceCrdtSpec]], [[WorkspaceMcpToolsSpec]], [[WorkspaceVisualizerQaSpec]], [[AgentHubOccupancySpec]]).

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:11
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11
- [[ArchitectureSpec]] → managed/specs/01-architecture-spec.md:9
- [[StudioSelfDocSpec]] → managed/specs/02-studio-self-doc-spec.md:9
- [[SchemaFkGraphologySpec]] → managed/specs/03-schema-fk-graphology-spec.md:9
- [[McpAndApiSpec]] → managed/specs/04-mcp-and-api-spec.md:9
- [[PersistenceAndOpsSpec]] → managed/specs/05-persistence-and-ops-spec.md:9
- [[WorkspaceCrdtSpec]] → managed/specs/06-workspace-crdt-spec.md:9
- [[AgentHubOccupancySpec]] → managed/specs/09-agent-hub-and-occupancy-v1-spec.md:9

