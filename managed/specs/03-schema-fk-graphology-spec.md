---
title: Schema Foreign Key, Query Composer and Graph Visualization Specification
type: project-spec
owner: graph-and-query
---

# [[SchemaFkGraphologySpec]]

[[ProductIntent]]의 선언적 외래키, 자동 완성 쿼리, 3중 그래프 시각화 계약을 정의합니다.

### REQ-FK-001 — 선언적 외래 키 무결성 및 관계선 자동 동기화

```yaml meta
id: REQ-FK-001
ttscReqId: REQ-FK-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-CORE-001
layer: application
responsibility: ColumnConfig.reference 대상 테이블/노드 존재성 검증 및 node_relations 유향 엣지 자동 동기화·정리
invariants:
  - 존재하지 않는 대상 테이블이나 잘못된 대상 노드를 참조하는 레코드는 쓰기 시점에 차단한다
bindings:
  - id: BIND-FK-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/ForeignKeyIntegrityService.ts#ForeignKeyIntegrityService:class
```

외래 키 컬럼으로 연결된 노드를 생성·수정할 때 참조 대상을 검증하고 관계 그래프 엣지를 자동으로 생성하거나 정리합니다.

### REQ-QUERY-001 — API 작성 없는 스키마 기반 Query Composer

```yaml meta
id: REQ-QUERY-001
ttscReqId: REQ-QUERY-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-UI-001
layer: presentation
designSurface: query-composer
responsibility: 테이블 스키마·컬럼 설명·FK 후보를 읽어 GraphQL 템플릿과 입력 폼을 자동 완성하고 즉시 실행
bindings:
  - id: BIND-QUERY-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/ui/views/QueryComposerViewPlugin.ts#createQueryComposerViewPlugin:function
```

`새 데이터 넣기` · `데이터 찾기` · `전체 보기` 카드와 인라인 `.field-hint`를 통해 코드 작성 없이 저장·조회를 실행합니다.

### REQ-GRAPH-001 — Built-in · Graphology · GraphiForge 3중 시각화

```yaml meta
id: REQ-GRAPH-001
ttscReqId: REQ-GRAPH-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-FK-001
layer: application-and-ui
designSurface: graph-canvas
responsibility: 전체 테이블 Schema ERD 및 노드 의존성 그래프를 Graphology JSON, DOT, GraphiForge SVG로 변환·렌더링
bindings:
  - id: BIND-GRAPH-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/GraphologyExporter.ts#exportSchemaToGraphology:function
  - id: BIND-GRAPH-002
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/DiagramDotExporter.ts#exportGraphToDot:function
  - id: BIND-GRAPH-003
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/ui/views/GraphViewPlugin.ts#createGraphViewPlugin:function
```

0-row 테이블을 포함한 전체 스키마 FK 구조와 노드 의존성 체인을 Graphology Interactive 카드 및 GraphiForge SVG로 시각화합니다.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:15
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11

### Implemented By

- ForeignKeyIntegrityService (REQ-FK-001) → src/application/services/ForeignKeyIntegrityService.ts:60
- exportSchemaToGraphology (REQ-GRAPH-001) → src/application/services/GraphologyExporter.ts:88
- extractSvgIntrinsicWidth (REQ-GRAPH-001) → src/presentation/ui/views/GraphViewPlugin.ts:77
- createQueryComposerViewPlugin (REQ-QUERY-001) → src/presentation/ui/views/QueryComposerViewPlugin.ts:29

