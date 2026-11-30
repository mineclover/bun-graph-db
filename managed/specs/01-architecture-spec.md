---
title: Bun Graph DB Core Architecture Specification
type: project-spec
owner: core-architecture
---

# [[ArchitectureSpec]]

[[ProjectOverview]]와 [[ProductIntent]]의 코어·IA·AI 메모리·플랫폼 UI 계약을 헤딩 직후 `yaml meta`(P1)로 관리합니다. 상세 구현 가이드는 [[SystemImplementation]]을 참조하세요.

### REQ-CORE-001 — 제로 의존 헤드리스 코어 엔진

```yaml meta
id: REQ-CORE-001
ttscReqId: REQ-CORE-001
status: implemented
refines: REQ-INTENT-001
layer: core
responsibility: Node built-in과 외부 npm 의존성 0개로 SQLite, Typed EAV, IA, AI Memory 부트스트랩 제공
invariants:
  - dist/core 번들에는 node:* built-in 및 외부 런타임 패키지 import가 0개여야 한다
  - 브라우저 WASM SQLite, Node node:sqlite, Cloudflare DO SQLite에서 동일 계약을 유지한다
bindings:
  - id: BIND-CORE-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/core/HeadlessGraphDb.ts#createHeadlessGraphDb:function
```

`createHeadlessGraphDb`는 SQLite 어댑터를 감싸 마이그레이션, 스키마 게이트, IA, 5-신호 AI 메모리, 스냅샷 포트까지 일괄 초기화합니다.

### REQ-IA-001 — 선언적 정보구조화(IA) & Typed EAV

```yaml meta
id: REQ-IA-001
ttscReqId: REQ-IA-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-CORE-001
layer: application
responsibility: 선언적 블루프린트 적용/비교/내보내기 및 계층·패싯 기반 제로-임베딩 구조화 쿼리 제공
bindings:
  - id: BIND-IA-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/InformationArchitectureService.ts#InformationArchitectureService:class
```

블루프린트(`knowledge`, `product-spec`, `decision-log`)와 컬럼 구성 옵션(`ColumnConfig`)을 통해 스키마 일관성과 계층 무결성을 보장합니다.

### REQ-MEM-001 — 5-신호 AI 에이전트 메모리

```yaml meta
id: REQ-MEM-001
ttscReqId: REQ-MEM-001
status: implemented
requires: REQ-IA-001
layer: application
responsibility: FTS5·벡터·최신성 감쇠·중요도·그래프 근접도 5-신호 회상 및 메모리 통합 제공
bindings:
  - id: BIND-MEM-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/AiMemoryService.ts#AiMemoryService:class
```

`remember`, `recall`, `consolidate`, `getStats`를 통해 로컬·HTTP·MCP 전반에서 일관된 에이전트 장기 기억을 제공합니다.

### REQ-UI-001 — 4계층 8대 뷰 플랫폼 UI 워크스페이스

```yaml meta
id: REQ-UI-001
ttscReqId: REQ-UI-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-CORE-001
layer: presentation
designSurface: studio-workspace
responsibility: 8대 시각화 플러그인(table, docs, outline, board, graph, timeline, query, audit)과 단방향 ViewDataSlice/ViewIntent 루프 오케스트레이션
invariants:
  - UI 번들에는 이모티콘을 포함하지 않고 모노크롬 SVG 아이콘만 사용한다
  - 비동기 refresh() 경합 시 refreshSeq 시퀀스 가드로 오래된 응답을 폐기한다
bindings:
  - id: BIND-UI-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/ui/GraphPlatformWorkspace.ts#mountGraphPlatformWorkspace:function
  - id: BIND-UI-002
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/ui/views/ViewRegistry.ts#createDefaultViewRegistry:function
```

`mountGraphPlatformWorkspace`와 `createDefaultViewRegistry`가 로컬 WASM·원격 HTTP·Cloudflare DO 위에서 동일한 8대 뷰 워크스페이스를 제공합니다.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:13
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11

### Implemented By

- createHeadlessGraphDb (REQ-CORE-001) → src/core/HeadlessGraphDb.ts:158
- mountGraphPlatformWorkspace (REQ-UI-001) → src/presentation/ui/GraphPlatformWorkspace.ts:158

