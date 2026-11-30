---
docType: specification
sourceLocale: ko
canonical: true
lastVerified: "2026-11-30"
owner: "Bun Graph DB maintainers"
sources:
  - src/presentation/ui/contracts.ts
  - src/presentation/ui/GraphPlatformWorkspace.ts
  - src/presentation/ui/authoring/FieldEditorRegistry.ts
  - src/presentation/ui/views/ViewRegistry.ts
  - src/presentation/ui/views/TableViewPlugin.ts
  - src/presentation/ui/views/DocsViewPlugin.ts
  - src/presentation/ui/views/OutlineViewPlugin.ts
  - src/presentation/ui/views/BoardViewPlugin.ts
  - src/presentation/ui/views/GraphViewPlugin.ts
  - src/presentation/ui/views/TimelineViewPlugin.ts
  - src/presentation/ui/views/QueryComposerViewPlugin.ts
  - src/presentation/ui/views/AuditViewPlugin.ts
  - src/presentation/ui/components/SchemaBuilderDialog.ts
  - src/application/services/ForeignKeyIntegrityService.ts
  - src/application/services/DiagramDotExporter.ts
  - src/application/services/GraphologyExporter.ts
  - src/application/services/InformationArchitectureService.ts
  - src/infrastructure/diagrams/GraphiForgeBridge.ts
  - src/presentation/http/routes/DiagramRoutes.ts
tests:
  - tests/unit/platform-ui-architecture.test.ts
  - tests/unit/graphiforge-diagram-bridge.test.ts
  - tests/unit/schema-fk-graphology-composer.test.ts
---

# Bun Graph DB 시각화 계약 명세 (`Visualization Contract`)

이 문서는 **Bun Graph DB 플랫폼 UI(`bun-graph-db/ui`)** 및 **다이어그램/ERD 출력 엔진**이 **무엇을(What Data)** 입력으로 받아 **어떤 방식으로(How Encoded)** 시각화하고 상태를 순환시키는지 정의하는 정본 명세다.

- 구현 개요 및 임베드 레시피: [플랫폼 UI · 작성/시각화 워크스페이스 가이드](../guides/PLATFORM_UI_AND_WORKSPACE.md)
- GraphiForge 연계 실행 데모: [Role 5: GraphiForge Diagrams](../../examples/graphiforge-styled-diagrams/README.md)
- MCP 프로토콜 계약: [Bun Graph DB MCP 참조](../mcp/README.md)

---

## 1. 단방향 데이터 흐름 및 렌더 루프 계약

모든 시각화는 런타임 독립적인 단일 계약 [`IGraphPlatformClient`](../../src/presentation/ui/contracts.ts) → `ViewDataSlice` → `IVisualizationPlugin` → `ViewIntent` 순환으로 동작한다. 뷰 플러그인은 저장소(SQLite, IndexedDB, HTTP `/api`·`/mcp`·`/graphql`)를 직접 알지 못하며, 오직 불변 스냅샷 `ViewDataSlice`를 렌더링하고 사용자 액션을 `ViewIntent`로 방출한다.

```mermaid
flowchart LR
  C["IGraphPlatformClient (LocalHeadlessClient / RemoteHttpClient)"] -->|"inspectArchitecture, queryTable, listTableDocs, getOutline, getDependencyGraph, recall, getDiagramCapabilities"| W["GraphPlatformWorkspace (refreshSeq concurrency guard)"]
  W -->|"ViewDataSlice (immutable snapshot)"| P["IVisualizationPlugin (table | docs | outline | board | graph | timeline | query | audit)"]
  P -->|"ViewIntent"| W
  W -->|"authoring mutations"| H["AuthoringCommandStack (Undo / Redo)"]
  H -->|"CRUD / Relation / Move"| C
  W -->|"renderStyledDiagram (HTTP server only)"| G["GraphiForgeBridge + /api/diagrams/*"]
  G -->|"Sanitized SVG + DOT"| W
  C -->|"subscribe(ChangeScope)"| W
```

- **동시성 가드(`refreshSeq`, `diagramRequestSeq`)**: 빠른 테이블 전환·테마 변경 시 지연 도착한 비동기 응답이 최신 UI를 덮어쓰지 않도록 단조 증가 시퀀스 번호를 비교해 오래된 응답을 폐기한다.
- **표준 상태 동기화**: `AuthoringCommandStack`에 등록되는 변이(`inline-update`, `create-row`, `delete-row`, `reparent`, `create-relation`, `delete-relation`)는 실행 후 `refresh()`로 최신 `ViewDataSlice`를 재구성하며, 실패 시 스택 상태를 손실 없이 보존한다.

---

## 2. 무엇을 시각화하는가 (`What` — 입력 데이터 모델 계약)

### 2.1 `ViewDataSlice` 입력 스냅샷 계약

[`ViewDataSlice`](../../src/presentation/ui/contracts.ts)는 8개 뷰 플러그인이 공통으로 소비하는 정규화 상태다.

| 필드 | 타입 / 출처 | 시각화 대상 의미 |
| --- | --- | --- |
| `mode` | `"local-headless" \| "remote-http" \| "cloudflare-do"` | 실행 런타임 배지 및 원격 전용 기능(GraphiForge SVG, Ops 텔레메트리) 활성 분기 기준 |
| `table`, `tables` | `PlatformTableSummary \| null`, `PlatformTableSummary[]` | 활성 테이블 메타(식별자, 설명, 행 수, `treeValidation`) 및 좌측 네비게이션 레일 목록 |
| `columns`, `columnProfile` | `TableColumnSummary[]`, `TableColumnProfile \| null` | 테이블 속성 정의, 설명(`description`), 역할(`ColumnConfig.role`), 선언적 외래 키(`ColumnConfig.reference`), enum 제약, 정렬/필터/검색 가능 칼럼 프로파일 |
| `tableDocs` | `PlatformTableDoc[] \| undefined` | 활성 테이블의 5종 카테고리(`usage`/`guide`/`spec`/`example`/`general`) 버전별 문서 목록 및 활성(`isActive`) 상태 |
| `rows` | `PlatformRow[]` | 현재 검색·패싯·서브트리 조건에 일치한 노드 레코드(`id`, `title`, `content`, `attributes`, `score`, `breadcrumbs`, `topicBreadcrumbs`) |
| `relations`, `relationTypes` | `PlatformRelation[]`, `PlatformRelationType[]` | 활성 테이블에 연결된 유향 엣지(`sourceNodeId → targetNodeId`, `relationType`, `strength`, `confidence`) 및 관계 타입 카탈로그 |
| `facets` | `Record<string, IaFacetBucket[]>` | `facetable` 속성별 고유 값과 빈도 버킷 (`Table` 상단 패싯 칩 바 원천) |
| `outline` | `IaOutlineResult` | 계층 관계(`ia_topics` / `parentOf` / `dependsOn`)를 깊이 우선으로 구성한 재귀 트리 (`roots`, `maxDepthReached`, `markdown`) |
| `graph` | `GraphSubgraph` | 분석이 완료된 그래프 서브그래프 (`nodes`: PageRank·SCC·영향권·차수, `edges`, `focusNodeId`, `impactNodeIds`, `relationTypes`) |
| `diagram` | `DiagramViewState` | Graph/Schema ERD 3중 렌더러 상태(`mode`, `renderer`: `builtin` \| `graphology` \| `graphiforge`, `theme`, `routing`, `lineJump`, `rankdir`, `capabilities`, 캐시된 `dot`/`svg`/`graphology`, `elapsedMs`, `loading`/`error`) |
| `referenceCandidatesByTable`, `autoTemplates` | `Record<string, Array<{ id: string; label: string }>>`, `AutoQueryTemplateSummary[]` | 선언적 FK(`reference`) 대상 테이블의 실시간 후보 드롭다운 목록 및 테이블 스키마 기반 자동 생성 GraphQL 연산 템플릿 |
| `memoryHits`, `memoryStats` | `RecalledMemoryHit[]`, `MemoryStatsOutput` | `ai_memories` 회상 결과와 5-신호 점수 분해(`combined`, `hybrid`, `ftsRank`, `vectorScore`, `recency`, `salience`, `hopDistance`) 및 전역 통계 |
| `audit` | `ArchitectureAuditResult` | IA 스키마 정합성, 계층 사이클, 고아 노드, enum 위반 및 expected-link 감사 리포트 |
| `opsHealth`, `opsMetrics`, `opsAuditLog` | `Record<string, unknown>` | 원격 모드(`/health`, `/metrics?format=json`, `/api/audit-log`) 실시간 서버 관측 지표 |
| `selection`, `activeSubtreeRootId`, `activeFacets`, `sortColumn`, `sortDirection`, `searchQuery`, `groupByColumn` | 워크스페이스 UI 뷰 상태 | 현재 선택 노드, 서브트리 스코프 루트, 적용된 패싯 필터, 정렬·검색어 및 Board 그룹핑 칼럼 |

### 2.2 `ColumnConfig` 의미 역할 계약

[`ColumnConfig`](../../src/domain/value-objects/ColumnConfig.ts)는 각 속성이 어떤 데이터 성격을 갖는지 선언하며, 작성 위젯 선택과 시각화 인코딩(정렬·그룹핑·ERD 배지)에 동시에 사용된다.

| 역할 / 제약 | 의미 | 주요 시각화 반영 |
| --- | --- | --- |
| `title`, `summary`, `body` | 제목·요약·본문 텍스트 | Table/Outline/Board 카드 제목·발췌문 및 Inspector 제목·Markdown 편집기 |
| `status`, `category` (+ `enumValues`) | 유한 상태·분류 열거값 | 상태 톤 배지(`enum-select`), `Board` 뷰 레인 축, `ia-audit` `INVALID_ENUM_VALUE` 검증 |
| `priority`, `metric` | 서수·정량 수치 지표 | `tabular-nums` 우측 정렬(`number-metric`), 정렬 기준 칼럼, `Board` 그룹 후보 |
| `tag` | 다중 분류 태그 | 쉼표 분리 칩(`tag-chips`) 및 패싯/AI Memory 태그 필터 |
| `date` | ISO 날짜/시각 | `<time datetime>` 요소 및 날짜 선택 입력(`date-picker`) |
| `reference` (+ `reference`) | 타 테이블 외래 키(FK: `targetTable`, `cardinality`, `onDelete`, `syncRelation`, `relationType`) | 대상 노드 후보 `<select>`(`reference-picker`), 생성/수정 시 [`ForeignKeyIntegrityService`](../../src/application/services/ForeignKeyIntegrityService.ts) 무결성 검증 및 `node_relations` 자동 동기화, ERD 컬럼 `FK->{targetTable} [{cardinality}]` 포트 엣지, Graphology 의존성 계층 |
| `slug` | URL/토픽 식별자 | 검색 가능 식별자 배지 및 `Topic` 네비게이션 |
| `isRequired`, `embedding.enabled` | 필수 여부 및 벡터 임베딩 정책 | 폼 제출 전 `validateRowDraft` 검증, ERD 컬럼 `REQ` · `VEC` 배지 |

### 2.3 그래프 분석 및 Schema ERD 도메인 모델

- **그래프 분석 모델 (`computeDiagramSubgraph`)**: [`DiagramDotExporter.ts`](../../src/application/services/DiagramDotExporter.ts)가 외부 라이브러리 없이 순수 TypeScript로 계산한다.
  - **PageRank**: 감쇠 계수 `d = 0.85`, 20회 반복 전력법(dangling node 균등 분배 포함), 소수 4자리 반올림.
  - **Tarjan SCC**: 유향 그래프의 강결합 컴포넌트를 탐지해 노드별 1-based `sccClusterId`를 부여.
  - **Focus Impact Set**: `focusNodeId`가 지정된 경우 나가는 엣지·들어오는 엣지 양방향 BFS로 도달 가능한 모든 노드를 `impactNodeIds`에 포함.
  - **Degree**: 유향/유입 엣지 합산 차수(`degree`).
- **Schema ERD 모델 (`ErdSchemaTableInput`, `ErdSchemaRelationInput`)**:
  - `ui_views` 내부 UI 메타 테이블은 제외하고 워크스페이스의 도메인 테이블(컬럼명, 해석된 타입 식별자, 역할, 제약 배지, 행 수)과 테이블 간 관측된 관계 빈도(`buildSchemaErdRelations` — 동일 `(sourceTable, relationType, targetTable)` 엣지 수 집계)를 모델링한다.

---

## 3. 뷰 활성화 계약 (`IVisualizationPlugin.supports`)

각 플러그인은 활성 테이블과 슬라이스 상태에 따라 탭 노출 여부를 결정한다. 현재 탭이 비지원 상태로 전환되면 워크스페이스는 지원되는 첫 번째 플러그인(`table`)으로 안전하게 폴백한다.

| 뷰 ID | 레이블 | 활성화 조건 (`supports(table, columns, slice)`) | 주요 역할 |
| --- | --- | --- | --- |
| **`table`** | `표 보기` | 항상 `true` | 구조화 그리드 조회·정렬·패싯 필터·인라인 셀 편집·컬럼 설명 툴팁 |
| **`docs`** | `설명서` | 항상 `true` | 테이블·컬럼·FK 사전 관리, 5종 카테고리 버전별 마크다운 설명서·자동 초안·`.md` 핸드북 내보내기 |
| **`outline`** | `계층 트리` | `table !== null` AND (`treeValidation.totalEdges > 0` OR `outline.roots.length > 0` OR 테이블명 포함: `"topic"` / `"spec"` / `"domain"`) | 계층 트리 탐색·서브트리 스코프·드래그/선택 이동 |
| **`board`** | `카드 보드` | `table !== null` AND (`findBoardColumns(columns).length > 0` OR `table.identifier === "ai_memories"`) | 상태/분류/우선순위/Enum 기반 칸반 레인 조작 |
| **`graph`** | `관계 지도` | `table !== null` AND (`slice.relations.length > 0` OR `slice.rows.length > 0` OR `slice.diagram?.mode === "erd"`) | Built-in SVG, **Graphology Interactive** 카드/포스 탐색, GraphiForge 스타일 Graph/ERD |
| **`timeline`** | `기억 타임라인` | `table?.identifier === "ai_memories"` OR `(slice.memoryHits?.length ?? 0) > 0` | AI 에이전트 메모리 타임라인·5-신호 점수 분해·통합 |
| **`query`** | `간편 입력` | `table !== null` | 스키마 기반 자동 생성 GraphQL 템플릿·컬럼 설명 힌트·FK 드롭다운 자동 입력·직접 실행 |
| **`audit`** | `건강 점검` | 항상 `true` | IA/FK 무결성 감사(`BROKEN_FOREIGN_KEY*`)·프리셋 적용·원격 헬스/메트릭/감사 로그 |

---

## 4. 어떻게 시각화하는가 (`How` — 뷰·다이어그램 인코딩 계약)

### 4.1 필드 단위 시각 표현 (`FieldEditorRegistry`)

[`FieldEditorRegistry.ts`](../../src/presentation/ui/authoring/FieldEditorRegistry.ts)는 위에서 아래로 첫 일치 규칙을 적용해 셀 표시(`renderCell`)와 인라인/모달 편집기(`renderEditor`)를 결정한다.

1. **`enum-select`**: `enumValues`가 존재하거나 `role === "status" | "category"`인 경우. 셀에 상태 톤 배지(`.badge--status`)를 표시하고 선택 시 즉시 `inline-update`를 커밋한다.
2. **`number-metric`**: `role === "priority" | "metric"`이거나 숫자형(`number`/`integer`/`float`/`real`)인 경우. `tabular-nums` 우측 정렬과 `data-value` 속성을 사용한다.
3. **`tag-chips`**: `role === "tag"`인 경우. 배열/문자열을 쉼표 분해해 칩 배지 리스트로 렌더한다.
4. **`date-picker`**: `role === "date"` 또는 날짜 타입인 경우. `<time datetime>` 시맨틱 태그와 `<input type="date">`를 사용한다.
5. **`reference-picker`**: `role === "reference"`인 경우. `referenceCandidates` 목록 기반 `<select>` 피커를 제공한다.
6. **`default-text`**: 그 외 텍스트·슬러그. IME 조합 중(`isComposing || keyCode === 229`) `Enter` 제출을 차단하고 `Escape` 취소를 보장한다.

### 4.2 Table View (`TableViewPlugin`)

- **패싯 칩 바**: `slice.facets`의 각 그룹 상위 6개 버킷을 클릭 토글 칩(`aria-pressed`)으로 렌더링한다. 선택 시 `buildFilterQueryFromFacets`가 따옴표 및 역슬래시를 이스케이프해 `key:"escaped"` AND 쿼리를 생성한다.
- **정렬 & 반응형 레이아웃**: 헤더 클릭으로 `aria-sort`(`ascending`/`descending`)를 전환하며, CSS `@container` 규칙으로 컨테이너 폭 600px 미만에서 테이블 행이 카드 스택(.table-card)으로 전환된다.
- **행 액션**: `Inspect`/`제목` 클릭 → `open-detail` + `focus-graph-node`, `Delete` 클릭 → `delete-row`(삭제 시 연쇄 제거된 관계 ID를 재매핑해 Undo 시 원복).

### 4.3 Outline View (`OutlineViewPlugin`)

- `slice.outline.roots`를 재귀적으로 렌더링하며 각 노드에 제목, `subtreeNodeCount`, `linkedCounts` 요약 배지를 표시한다.
- **서브트리 스코프(`Focus`)**: `focus-subtree` 인텐트로 특정 루트 하위 노드만 테이블/그래프에 격리 표시한다(`Clear Subtree`로 해제).
- **재배치(`Reparent`)**: 드래그 앤 드롭 또는 카드 내 부모 `<select>`로 `moveHierarchyNode`를 호출하며 사이클 발생 시 서버/코어가 거부한다.

### 4.4 Board View (`BoardViewPlugin`)

- **그룹 축 선택**: `findBoardColumns`가 `enumValues` 보유 칼럼 및 `status` / `category` / `priority` 칼럼을 추출하고 기본값으로 `role === "status"` 우선 선택. `Group by` 변경 시 `set-group-by` 인텐트로 `SavedViewConfig`와 동기화한다.
- **레인 정렬 규칙**: `chosenCol.config.enumValues` 순서를 선행 배치하고, 정의되지 않은 실측값을 추가한 뒤, 누락 행은 `(Unassigned)` 레인에 모은다.
- **상태 이동**: 카드 드롭 또는 카드 하단 `<select>` 변경 시 해당 속성만 패치하는 `inline-update`를 발행해 즉시 컬럼을 재분류한다.

### 4.5 Graph View (`GraphViewPlugin`) — 3중 렌더러 계약 (`builtin` · `graphology` · `graphiforge`)

`GraphViewPlugin`은 하나의 데이터 소스(`graph` + `diagram`) 위에서 **오프라인 내장 SVG**와 **GraphiForge 스타일 SVG**를 매끄럽게 전환한다.

#### A. Built-in SVG 렌더러 (`renderer === "builtin"`, 전 런타임 동작)

- **배치**: 캔버스 중심 기준 방사형(원형) 좌표 배치 (`viewBox="0 0 {760*zoom} {380*zoom}"`).
- **노드 반지름 인코딩**: PageRank에 비례하여 `r = clamp(12, 26, round(12 + node.pageRank * 24))`로 결정한다.
- **포커스/영향권 인코딩**:
  - `focusNodeId`가 존재할 때 `node.inImpactSet === true`인 노드는 `.is-impact`(강조 테두리·채움), 그 외는 `.is-dimmed`(`opacity: 0.35`)로 감쇠한다.
  - 양 끝점이 모두 영향권에 속한 엣지는 `.is-impact` 및 `stroke-width: 2.4`로 강조하고, 일반 엣지는 `stroke-width: 1.4`를 사용한다.
- **보조 접근성 계층**: 하단 `<details>`에 PageRank 내림차순 테이블(`Node (#id) — PageRank · SCC # · Degree`)을 텍스트로 제공한다.

#### B. GraphiForge Styled SVG — `Graph` 모드 (`mode === "graph"`, `exportGraphToDot`)

- **스코프**: 현재 선택된 활성 테이블(`tableIdentifier`)의 노드와 해당 노드 간 엣지를 대상으로 한다.
- **시각 인코딩 규칙 (`DiagramDotExporter.exportGraphToDot`)**:
  - **SCC 클러스터**: 멤버가 2개 이상인 `sccClusterId`는 `subgraph cluster_scc_<id>` 둥근 박스로 그룹화한다.
  - **노드 라벨**: `<줄임된 Title>\n#<id> · PR <0.xxx> · deg <N>` (제목 42자 초과 시 말줄임).
  - **포커스/영향권 강조**: `focusNodeId`는 `peripheries=2, penwidth=2.4`, `inImpactSet` 노드는 `penwidth=1.8`.
  - **엣지 스타일**: 영향권 내부 엣지 `penwidth=2.4`; `relationType`에 `"derived"`·`"supersed"` 포함 시 `style="dashed"`, `"contradict"`·`"conflict"` 포함 시 `style="dotted"`.

#### C. GraphiForge Styled SVG — `Schema ERD` 모드 (`mode === "erd"`, `exportSchemaToErdDot`)

- **스코프 계약**: Studio/워크스페이스에서 `Schema ERD` 모드를 선택하면 현재 선택된 단일 테이블로 제한하지 않고 **`tableIdentifier`를 비워(`undefined`) 워크스페이스 전체 도메인 테이블(`ui_views` 제외)과 테이블 간 cross-table 관계를 함께 렌더링한다**.
- **테이블 카드 인코딩**:
  - HTML `<TABLE BORDER="0" CELLBORDER="1" CELLSPACING="0" CELLPADDING="6">` 구조 사용.
  - 헤더 행: `<B>{table.identifier}</B> ({nodeCount} rows)` (`PORT="header"`).
  - 컬럼 행(테이블당 최대 14개, 초과 시 `+N more attributes` 요약 행):
    - 좌측 셀 (`PORT="col_<id>_l"`): `col.identifier`
    - 중앙 셀: `{resolvedAttributeType}{:role}` — [`InformationArchitectureService.exportDiagramDot`](../../src/application/services/InformationArchitectureService.ts)가 `attributeTypeRepository`를 조회해 숫자 FK ID 대신 `string`, `integer`, `number` 등 사람이 읽을 수 있는 타입 식별자로 해석한다.
    - 우측 셀 (`PORT="col_<id>_r"`): 제약/정책 배지 (`REQ`, `FK->{targetTable} [{cardinality}]`, `REF`, `ENUM(n)`, `VEC` 또는 `-`).
- **선언적 FK 및 테이블 간 엣지**: 0행(빈) 테이블에서도 `ColumnConfig.reference`가 선언된 컬럼은 `tbl_<source>:col_<colId>_r -> tbl_<target>:header` 포트 엣지를 즉시 방출하며, `buildSchemaErdRelations`가 집계한 관측 관계 중 동일 FK 엣지는 중복 제거한다.

#### D. Graphology Interactive & JSON 직렬화 (`GraphologyExporter`, `renderer === "graphology"`)

- **무의존성 표준 `SerializedGraph` 계약**: [`GraphologyExporter.ts`](../../src/application/services/GraphologyExporter.ts)는 외부 `graphology` 런타임 번들 없이도 `options: { type: "directed", multi: true, allowSelfLoops: false }`, `attributes: { mode, hasCycles, topologicalOrder, tableCount, edgeCount }`, `nodes[]`, `edges[]` JSON을 생성한다.
- **`Schema` 모드 (`exportSchemaToGraphology`)**: Kahn 위상 정렬로 FK 및 관측 관계의 의존 계층(`layer`)과 `hasCycles`를 계산해 테이블 카드 좌표 `(x, y)` 및 컬럼 스키마 메타데이터를 배치한다. Studio 캔버스에서는 테이블 카드 포인터 드래그, 줌(`+ Zoom`/`− Zoom`), 클릭 시 상·하위 의존 체인 하이라이트, 카드 내 `Open ->` 테이블 즉시 이동을 제공한다.
- **`Graph` 모드 (`exportSubgraphToGraphology`)**: 노드 수준 서브그래프를 결정적 힘-기반(force-directed) 레이아웃 좌표로 내보내 드래그/줌/포커스 탐색 및 `.graphology` (`Export .graphology`) JSON 다운로드를 지원한다.
- **표면 연계**: HTTP `GET /api/diagrams/graphology`, MCP `diagram-export-graphology`, CLI `graph-memory diagram --format graphology`, `db.ia.exportGraphology()`.

#### E. GraphiForge 스타일 옵션 및 클라이언트 SVG 보안 살균

- **허용 테마 (15종)**: `cloud-light`, `cloud-dark`, `white-red`, `enterprise-blueprint`, `soft-pastel`, `editorial`, `high-contrast`, `cyberpunk-neon`, `presentation`, `nordic-frost`, `emerald-mint`, `lavender-indigo`, `amber-sand`, `rose-quartz`, `obsidian-emerald`.
- **허용 라우팅 (9종)**: `auto`, `ortho-rounded`, `ortho`, `bus`, `erd-step`, `spline`, `polyline`, `curved`, `straight`.
- **기타 파라미터**: 방향 `TB | LR`, 직교 교차점 호 표시 `lineJump` (기본 `true`).
- **SVG 보안 살균 (`sanitizeSvgElement`)**: [`GraphViewPlugin.ts`](../../src/presentation/ui/views/GraphViewPlugin.ts)는 서버(`/api/diagrams/render-svg`)가 반환한 SVG 문자열을 raw `innerHTML`로 주입하지 않고 `DOMParser("image/svg+xml")`로 파싱한 뒤:
  1. `<parsererror>` 또는 루트 태그 `svg` 불일치 시 즉시 거부하고 Built-in SVG + 오류 상태로 폴백한다.
  2. 모든 `<script>`, `<foreignObject>` 요소를 재귀적으로 제거한다.
  3. 모든 `on*` 이벤트 핸들러 속성 및 `javascript:` 스킴의 `href`/`xlink:href` 속성을 제거한 뒤 `document.importNode`로 안전하게 마운트한다.

### 4.6 Timeline View (`TimelineViewPlugin`)

- `ai_memories` 회상 결과(`memoryHits`)를 최신/관련도 카드로 표시한다.
- 각 카드 헤더에 `#id`, `kind`(`semantic`/`episodic`/`procedural`/`working`), `status`(`active`/`superseded`/`archived`), `topicPath` 배지 및 `recordedAt` · `half-life Nd` 메타데이터를 표시한다.
- 하단 5-신호 `<progress max="1">` 바 그리드: `Combined`, `Lexical/Hybrid`, `Vector`, `Recency`, `Salience/Graph`(`max(salience, 1 / (1 + hopDistance))`).
- 상단 KPI(`Total`, `Embedded`, `Topics`)는 `memory-stats` MCP/헤드리스 집계를 정확히 반영하며, 활성 메모리 2개 이상 시 `Consolidate Recent Memories` 액션(`consolidate-memory`)을 활성화한다.

### 4.7 Schema-Driven Query Composer (`QueryComposerViewPlugin`)

- [`QueryComposerViewPlugin.ts`](../../src/presentation/ui/views/QueryComposerViewPlugin.ts)는 활성 테이블의 [`listAutoTemplates`](../../src/presentation/ui/contracts.ts) 결과를 읽어 API 코드를 수동 작성하지 않고도 **GraphQL Mutation/Query 템플릿 선택 → 스키마 입력 폼(FK 대상 테이블 `referenceCandidatesByTable` 드롭다운 포함) → Variables JSON 동기화 → `Run GraphQL` 실행**을 1-화면에서 처리한다.
- **선언적 FK 무결성 연동**: 스키마 빌더([`SchemaBuilderDialog.ts`](../../src/presentation/ui/components/SchemaBuilderDialog.ts))로 `ColumnConfig.reference`가 설정된 테이블에 노드를 생성·수정하면 코어 [`ForeignKeyIntegrityService`](../../src/application/services/ForeignKeyIntegrityService.ts)가 대상 테이블/노드 존재 여부를 검증하고 `node_relations` 유향 엣지를 자동 생성·정리한다.

### 4.8 Audit & Ops View (`AuditViewPlugin`)

- `architecture.auditArchitecture()` 결과(`healthy`, 에러/경고 수, 고아 노드, enum 불일치, 계층 사이클, 끊어진 FK 이슈 `BROKEN_FOREIGN_KEY_TABLE`/`BROKEN_FOREIGN_KEY`)와 프리셋 원클릭 적용 버튼(`knowledge`, `product-spec`, `decision-log`)을 제공한다.
- 원격 모드(`remote-http` / `cloudflare-do`)에서는 `/health`, `/metrics?format=json`, `/api/audit-log` 상태를 KPI 카드와 접힌 Raw JSON으로 추가 노출한다.

### 4.9 Table & Schema Self-Documentation Hub (`DocsViewPlugin`)

- [`DocsViewPlugin.ts`](../../src/presentation/ui/views/DocsViewPlugin.ts)는 사용자가 직접 생성한 테이블의 **한줄 소개**, **컬럼 사전 및 외래키(FK) 설명**, **카테고리별(`usage`/`guide`/`spec`/`example`/`general`) 버전 관리 설명서**를 편집·미리보기·내보내기(`handbook.md`)할 수 있는 자기 설명 허브다.
- 여기서 저장한 테이블 설명과 컬럼 설명은 상단 컨텍스트 스트립(`.table-context-strip`), `TableViewPlugin` 헤더/배너, `QueryComposerViewPlugin` 입력 힌트, `GraphViewPlugin` 카드 콜아웃에 즉시 반영된다.

---

## 5. 상호작용 · 영속성 · 런타임 경계 계약

### 5.1 `ViewIntent` 및 Undo/Redo 참여 매트릭스

| `ViewIntent.type` | Undo/Redo (`AuthoringCommandStack`) | 실행 동작 및 상태 반영 |
| --- | --- | --- |
| `inline-update`, `create-row`, `delete-row` | ✅ 지원 (`delete-row`는 연결 관계 ID 재매핑 복원 포함) | 행 생성·수정·삭제 및 관련 테이블/그래프 재조회 |
| `reparent`, `create-relation`, `delete-relation` | ✅ 지원 | 계층 부모 변경 또는 유향 엣지 생성·삭제 |
| `select`, `open-detail`, `focus-graph-node`, `open-table-docs` | 뷰 탐색 상태 | Inspector 드로어 또는 `설명서(docs)` 허브 열기 및 그래프 포커스 영향권 재계산 |
| `update-table-description`, `update-column-description`, `save-table-doc`, `activate-table-doc`, `delete-table-doc`, `export-table-docs-markdown` | 영구 스키마/문서 액션 | 테이블·컬럼 설명 업데이트, 버전별 설명서 저장/활성화/삭제 및 핸드북 `.md` 내보내기 |
| `sort`, `filter-facet`, `clear-facets`, `set-group-by`, `focus-subtree`, `clear-subtree`, `filter-graph-relations` | 뷰 투영 상태 | 현재 슬라이스의 정렬·필터·그룹·서브트리·관계 필터 갱신 |
| `configure-diagram`, `export-diagram-dot`, `export-diagram-svg`, `export-diagram-graphology` | 다이어그램 상태/내보내기 | Graph/ERD 모드, `builtin`/`graphology`/`graphiforge` 렌더러, 테마/라우팅/방향/Line Jump 변경 및 `.dot`/`.svg`/`.graphology` 다운로드 |
| `consolidate-memory`, `apply-preset`, `open-schema-builder`, `select-table`, `refresh`, `refresh-ops` | 영구 도메인/스키마/Ops 액션 | 메모리 통합, 프리셋 부트스트랩, Schema/FK Builder 모달 열기, 테이블 전환 및 전체 상태 재동기화 |

### 5.2 Saved Views 영속 계약 (`ui_views`)

`Save View`는 `ui_views` 테이블의 노드 `metadata.savedView`에 [`SavedViewConfig`](../../src/presentation/ui/contracts.ts)를 저장해 SQLite · IndexedDB 스냅샷 · Cloudflare DO 간 1:1 복원을 보장한다. 저장 항목은 `id`, `name`, `tableIdentifier`, `viewType`, `sortColumn`, `sortDirection`, `filterQuery`, `searchQuery`, `groupByColumn`, `graphRelationTypes`, `activeFacets`, `activeSubtreeRootId`, `createdAt`를 포함한다.

### 5.3 런타임 경계별 시각화 역량 매트릭스

| 기능 / 표현 surface | `local-headless` (브라우저 WASM · IndexedDB) | `remote-http` (Node Studio `:4141` / `:8411`) | `cloudflare-do` (DO SQLite) |
| --- | --- | --- | --- |
| 8대 시각화 플러그인 (`Table`·`Docs`~`Audit`) | ✅ (`Audit` Ops 텔레메트리는 비활성) | ✅ 전체 | ✅ 전체 |
| Built-in SVG & **Graphology Interactive** | ✅ (완전 오프라인 · `.graphology` 다운로드) | ✅ (`GET /api/diagrams/graphology` + Studio 드래그/줌) | ✅ (`GET /api/diagrams/graphology` + `diagram-export-graphology`) |
| `.dot` 내보내기 (`Graph` / `Schema ERD`) | ✅ (`exportGraphToDot` / `exportSchemaToErdDot`) | ✅ (`GET /api/diagrams/dot` + 클라이언트) | ✅ (`GET /api/diagrams/dot` + `diagram-export-dot` MCP) |
| GraphiForge 스타일 SVG (`15` 테마 · `9` 라우팅 · Line Jump) | ⛔ 서버 미연결 폴백 안내 (Built-in SVG 유지) | ✅ (`GraphiForgeBridge` + `POST /api/diagrams/render-svg`) | ⚠️ Graphviz/`child_process` 미지원 환경에서는 DOT 반환 + Built-in 폴백 |
| 브라우저 IndexedDB 스냅샷 저장/복원 | ✅ (`Save Snapshot` / `Restore Snapshot`) | 해당 없음 (파일/SQLite 영속) | 해당 없음 (DO SQLite + R2 백업) |
