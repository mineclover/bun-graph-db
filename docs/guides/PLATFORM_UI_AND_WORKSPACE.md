---
docType: reference
sourceLocale: ko
canonical: true
lastVerified: "2026-12-21"
owner: "Bun Graph DB maintainers"
sources:
  - src/presentation/ui/index.ts
  - src/presentation/ui/contracts.ts
  - src/presentation/ui/aspects/FormValidationAspect.ts
  - src/presentation/ui/aspects/WorkspaceAudienceAspect.ts
  - src/presentation/ui/clients/sharedHelpers.ts
  - src/presentation/ui/clients/LocalHeadlessClient.ts
  - src/presentation/ui/clients/RemoteHttpClient.ts
  - src/presentation/ui/authoring/FieldEditorRegistry.ts
  - src/presentation/ui/authoring/AuthoringController.ts
  - src/presentation/ui/views/ViewRegistry.ts
  - src/presentation/ui/views/TableViewPlugin.ts
  - src/presentation/ui/views/DocsViewPlugin.ts
  - src/presentation/ui/views/OutlineViewPlugin.ts
  - src/presentation/ui/views/BoardViewPlugin.ts
  - src/presentation/ui/views/GraphViewPlugin.ts
  - src/presentation/ui/views/TimelineViewPlugin.ts
  - src/presentation/ui/views/QueryComposerViewPlugin.ts
  - src/presentation/ui/views/AuditViewPlugin.ts
  - src/presentation/ui/components/RightInspectorDrawer.ts
  - src/presentation/ui/components/QuickCaptureDialog.ts
  - src/presentation/ui/components/SchemaBuilderDialog.ts
  - src/presentation/ui/GraphPlatformWorkspace.ts
  - src/presentation/ui/workspace/workspaceHelpers.ts
  - src/presentation/ui/GraphMemoryWorkspaceElement.ts
  - src/presentation/ui/studio-entry.ts
  - src/presentation/ui/styles/tokens.css
  - src/presentation/ui/styles/primitives.css
  - src/presentation/ui/styles/views.css
  - src/application/services/ForeignKeyIntegrityService.ts
  - src/application/services/DiagramDotExporter.ts
  - src/application/services/GraphologyExporter.ts
  - src/infrastructure/diagrams/GraphiForgeBridge.ts
  - src/presentation/http/routes/DiagramRoutes.ts
  - src/presentation/http/routes/KeyIssuanceRoutes.ts
  - src/presentation/studio/StudioHtml.ts
  - src/presentation/http/observability/OpsRoutes.ts
tests:
  - tests/unit/platform-ui-architecture.test.ts
  - tests/unit/observability-studio-and-security-ops.test.ts
  - tests/unit/graphiforge-diagram-bridge.test.ts
  - tests/unit/schema-fk-graphology-composer.test.ts
  - tests/unit/studio-form-validation-ui.test.ts
  - tests/unit/studio-audience-and-readability-ui.test.ts
  - tests/unit/key-issuance-and-governance.test.ts
---

# 플랫폼 UI · 작성/시각화 워크스페이스 가이드 (`bun-graph-db/ui`)

`bun-graph-db/ui` (`dist/ui/index.js`, `0` Node built-ins / `0` 외부 npm 의존성)는 **브라우저 WASM SQLite · 로컬 Node HTTP 서버 · Cloudflare Durable Objects** 위에서 동일하게 동작하는 제로-프레임워크 작성·시각화 플랫폼 UI 계층입니다. 무엇을 어떤 방식으로 시각화하는지에 대한 상세 규격은 [시각화 계약 명세 (`visualization-contract.md`)](../architecture/visualization-contract.md)를 참고하세요.

내장 Web Studio(`/studio`)와 브라우저 임베디드 데모([examples/web-embedded-ia-memory/](../../examples/web-embedded-ia-memory/README.md) · [전체 데모 허브](../../examples/README.md))가 모두 단일 Web Component `<graph-memory-workspace>`와 공통 View Plugin · Authoring 엔진을 공유합니다.

---

## 1. 4계층 플랫폼 아키텍처

| 계층 | 주요 모듈 | 역할 |
| --- | --- | --- |
| **Layer 0: Client Adapter** | [`IGraphPlatformClient`](../../src/presentation/ui/contracts.ts), [`createLocalHeadlessClient`](../../src/presentation/ui/clients/LocalHeadlessClient.ts), [`createRemoteHttpClient`](../../src/presentation/ui/clients/RemoteHttpClient.ts) | 런타임(`HeadlessGraphDb` vs HTTP `/api`·`/mcp`·`/graphql`) 추상화, 다중 페이지 루프(`listRelations`·`listTables`·`listSavedViews`), `memory-stats` 원격 정합, `RelationCommand.properties`, `subscribe()` 반응형 무효화 |
| **Layer 1: Authoring Engine** | [`createDefaultFieldEditorRegistry`](../../src/presentation/ui/authoring/FieldEditorRegistry.ts), [`AuthoringCommandStack`](../../src/presentation/ui/authoring/AuthoringController.ts), [`validateRowDraft`](../../src/presentation/ui/clients/sharedHelpers.ts) | `ColumnConfig` 역할 기반 편집 위젯 매핑, 저장 전 스키마 검증, 실패 시 스택을 보존하는 Undo/Redo 커맨드 스택 |
| **Layer 2: Visualization Plugins** | [`createDefaultViewRegistry`](../../src/presentation/ui/views/ViewRegistry.ts) (`table`, `docs`, `outline`, `board`, `graph`, `timeline`, `query`, `audit`) | `ViewDataSlice` 입력 · `ViewIntent` 출력(`set-group-by`, `open-table-docs`, `export-table-docs-markdown`, `export-diagram-graphology`, `open-schema-builder` 포함) 계약을 따르는 8대 시각화 플러그인 |
| **Layer 3: Shell & Web Component** | [`mountGraphPlatformWorkspace`](../../src/presentation/ui/GraphPlatformWorkspace.ts), [`GraphMemoryWorkspaceElement`](../../src/presentation/ui/GraphMemoryWorkspaceElement.ts) | 3-Zone 반응형 워크스페이스(Top Command Bar · Left Nav Rail · Center Stage · Right Inspector Drawer), `refreshSeq` 동시성 가드, 이스케이프된 패싯 필터 + `<graph-memory-workspace>` |

---

## 2. 바로 쓰는 3가지 구성 레시피

### A. Remote Web Studio (`/studio`) 바로 띄우기

```bash
pnpm run build
node dist/cli/index.js serve --database-path ./data/graph-memory.sqlite --port 4141
```

브라우저에서 `http://localhost:4141/studio`(기본 개발자 뷰), `http://localhost:4141/studio/user`(일반 사용자용 UI), `http://localhost:4141/studio/dev`(개발자용 UI)를 열면 [StudioHtml.ts](../../src/presentation/studio/StudioHtml.ts)가 아래 엔드포인트를 조합해 즉시 `<graph-memory-workspace mode="remote-http">`를 실행합니다.

- `GET /studio`, `GET /studio/user`, `GET /studio/dev`: `WorkspaceAudienceAspect` 기반 사용자/개발자 모드 분기 HTML 셸
- `GET /studio.css`: 공용 CSS 레이어 (`tokens.css` + `primitives.css` + `views.css`)
- `GET /studio.js`: 브라우저 전용 번들 (`src/presentation/ui/studio-entry.ts`)
- 인증이 켜진 프로덕션 환경에서는 상단 바 `Token` 버튼(팝오버)에서 Bearer 토큰을 `sessionStorage`로 적용할 수 있습니다.
- **사용자/개발자 분리 및 가독성 개선**: [WorkspaceAudienceAspect.ts](../../src/presentation/ui/aspects/WorkspaceAudienceAspect.ts)가 일반 사용자 화면(`/studio/user`)에서 기술 제어와 저수준 DOT 설정을 숨기고, 밀도 전환(보통/넓게)·지브라 줄무늬·좌측 테이블 그룹화/필터를 제공합니다.
- **안전한 HTML 엔티티 표시**: 백엔드 저장 시 XSS 이스케이프를 유지하면서 Studio UI 수화/뷰 렌더링 계층에서 `decodeHtmlEntities`([sharedHelpers.ts](../../src/presentation/ui/clients/sharedHelpers.ts))로 `&gt;`·`&lt;`·`&amp;` 등을 `.textContent`/`.value` 안전하게 복원합니다.

### B. 브라우저 WASM 오프라인 임베드 (`mode="local-headless"`)

```html
<link rel="stylesheet" href="./styles.css" />
<graph-memory-workspace
  id="workspace"
  mode="local-headless"
  title="Offline Knowledge &amp; AI Memory Platform"
  version="1.0.0">
</graph-memory-workspace>

<script src="https://cdn.jsdelivr.net/npm/sql.js@1.12.0/dist/sql-wasm.js"></script>
<script type="module">
  import { createHeadlessGraphDb, IndexedDbSnapshotStorage } from "bun-graph-db/core";
  import { registerGraphMemoryWorkspace } from "bun-graph-db/ui";

  registerGraphMemoryWorkspace();
  const SQL = await window.initSqlJs();
  const snapshots = new IndexedDbSnapshotStorage({ databaseName: "my-graph-app" });

  let rawDb = new SQL.Database();
  const db = await createHeadlessGraphDb({ database: rawDb, snapshotStorage: snapshots });
  await db.applyPresetBlueprint("knowledge");

  const workspace = document.getElementById("workspace");
  workspace.connectHeadlessDb(db, {
    onSaveSnapshot: (key) => db.saveSnapshot(key),
    onRestoreSnapshot: async (key) => {
      const snap = await snapshots.getSnapshot(key);
      if (!snap?.data) throw new Error(`Missing snapshot '${key}'`);
      await db.dispose();
      rawDb = new SQL.Database(snap.data);
      const nextDb = await createHeadlessGraphDb({ database: rawDb, snapshotStorage: snapshots });
      workspace.connectHeadlessDb(nextDb);
    },
  });
</script>
```

### C. 커스텀 마운트 (`mountGraphPlatformWorkspace` + `PLATFORM_UI_CSS`)

React·Vue·Vanilla 앱의 특정 컨테이너에 직접 마운트할 때는 `mountGraphPlatformWorkspace`와 `createRemoteHttpClient` / `createLocalHeadlessClient`를 사용합니다.

```ts
import {
  createRemoteHttpClient,
  mountGraphPlatformWorkspace,
  PLATFORM_UI_CSS,
} from "bun-graph-db/ui";

const style = document.createElement("style");
style.textContent = PLATFORM_UI_CSS;
document.head.append(style);

const runtimeToken = ""; // supply a user/session token at runtime; never bundle admin secrets

const client = createRemoteHttpClient({
  baseUrl: "http://localhost:4141",
  token: window.__APP_CONFIG__?.apiToken ?? runtimeToken,
});

const handle = mountGraphPlatformWorkspace(
  document.getElementById("app")!,
  client,
  { initialTable: "ia_documents", initialView: "board" },
);
```

- 크로스 오리진 브라우저 앱에서 `createRemoteHttpClient`를 사용할 때는 서버에 `BUN_GRAPH_DB_ALLOWED_ORIGINS` (또는 `CORS_ORIGIN`)를 설정해 `StandaloneServer`의 `OPTIONS` preflight(`204`/`403`) 및 `Access-Control-Allow-*` 응답 헤더를 활성화하세요.

---

## 3. 작성 인터페이스 (`Authoring Interface`)

[`FieldEditorRegistry`](../../src/presentation/ui/authoring/FieldEditorRegistry.ts)는 테이블의 [`ColumnConfig`](../../src/domain/value-objects/ColumnConfig.ts)를 읽어 별도 폼 코드 없이 편집기를 매핑합니다.

| 매칭 조건 (`ColumnConfig` / `attributeTypeId`) | 위젯 ID | 셀 렌더 / 편집 동작 |
| --- | --- | --- |
| `enumValues` 존재 또는 `role: "status" \| "category"` | `enum-select` | 상태 톤 배지 + `<select>` 즉시 커밋 |
| `role: "priority" \| "metric"` 또는 숫자 타입 | `number-metric` | 우측 정렬 `tabular-nums` + `data-value` 숫자 입력 |
| `role: "tag"` | `tag-chips` | 칩 목록 + 쉼표 구분 태그 입력 |
| `role: "date"` | `date-picker` | `<time datetime>` + `<input type="date">` |
| `role: "reference"` | `reference-picker` | 대상 노드 후보 `<select>` 피커 |
| 기본 텍스트 / `slug` | `default-text` | IME 조합 중 제출 방지(`isComposing`/`keyCode === 229`) + `Escape` 취소 |

- **인라인 편집 & 전체 Undo / Redo**: 테이블 뷰 셀 인라인 수정, Quick Capture 행 생성(`create-row`), 행 삭제(`delete-row` Undo 시 연쇄 삭제된 `node_relations`를 새 노드 ID로 재매핑 복원 및 Redo 시 최신 ID 삭제), 계층 재정렬(`reparent`), 관계 추가/삭제(`create-relation`, `delete-relation`)가 모두 `AuthoringCommandStack`에 기록되며 비동기 실패 시에도 히스토리 스택을 손실 없이 보존합니다.
- **Right Inspector Drawer**: 행 ID/제목/Inspect 클릭 시 슬라이드오버(또는 우측 도킹)로 열리며, 제목·Markdown 본문·스키마 속성·**Relation Composer**(연결 목록, 삭제, 대상 노드 + 관계 타입 추가)·Breadcrumb·Raw Node JSON을 제공합니다.
- **AOP 폼 검증 하이라이트 (`FormValidationAspect`)**: [FormValidationAspect.ts](../../src/presentation/ui/aspects/FormValidationAspect.ts)가 `QuickCaptureDialog`, `SchemaBuilderDialog`, `RightInspectorDrawer`의 입력 오류 필드 포커스·붉은 보더 하이라이트·인라인 메시지/요약 배너를 일관되게 처리합니다.
- **Quick Capture (`+ New` / `Cmd+K`)**: 모달 `<dialog>`에서 **New Row**(동적 스키마 폼 + `reference` FK 드롭다운 + `key_rules` 바인딩 컬럼용 **`자동 채번`** 버튼 + `validateRowDraft` 오류 표시), **Quick AI Memory**(`kind`, `topicPath`, `importance`), **Apply Preset**(`knowledge`, `product-spec`, `decision-log`, `sequence-ledger`, `workflow-framework`)을 전환 실행할 수 있습니다.
- **Schema & Foreign Key Builder (`+ Table` / `+ Col / FK`)**: [`SchemaBuilderDialog`](../../src/presentation/ui/components/SchemaBuilderDialog.ts) 모달에서 코드/마이그레이션 작성 없이 새 테이블 스키마와 컬럼(`string`/`integer`/`number`/`boolean`/`date`/`json`, `enumValues`, `isRequired`, **`reference -> targetTable [N:1 | 1:1 | 1:N | N:M]` 선언적 외래 키**)을 즉시 생성하거나 기존 테이블에 추가할 수 있습니다.

---

## 4. 8대 시각화 플러그인 (`IVisualizationPlugin`)

활성화 predicate, 필드/카드/SVG/5-신호 바의 상세 시각 인코딩 계약은 [시각화 계약 명세 §3~§4](../architecture/visualization-contract.md#3-뷰-활성화-계약-ivisualizationpluginsupports)에서 확인할 수 있습니다.

| 뷰 ID | 활성화 조건 (`supports`) | 주요 기능 & 발행 `ViewIntent` |
| --- | --- | --- |
| **`table`** | 항상 활성 | 반응형(`@container < 600px` 카드 스택), `aria-sort` 정렬, 패싯 칩 필터(따옴표·`AND`/`OR` 이스케이프 지원), 인라인 수정, 삭제, 컬럼 설명 툴팁 |
| **`docs`** | 항상 활성 | Self-Documentation 허브 — 테이블 설명 완성도, 한줄 소개, 컬럼/FK 사전, 5종 카테고리(`usage`/`guide`/`spec`/`example`/`general`) 버전 관리 설명서, 스키마 기반 자동 초안 & `.md` 핸드북 내보내기 |
| **`outline`** | 계층 엣지 존재 또는 `topic`/`spec`/`domain` 테이블 | `ia_topics`/`parentOf` 트리 탐색, 드래그 앤 드롭 & `<select>` 안전 이동(`moveHierarchyNode`), 서브트리 스코프(`focus-subtree`) |
| **`board`** | `enumValues` 또는 `status`/`category`/`priority` 칼럼 존재 (또는 `ai_memories`) | 그룹 기준 `<select>`(`set-group-by` 인텐트 동기화), 드래그 앤 드롭 + 카드 `<select>` 상태 이동(`inline-update`) |
| **`graph`** | 노드/관계 존재 시 (`erd` 모드 시 테이블 존재 시) | Built-in SVG(PageRank/Tarjan SCC) + **Graphology Interactive**(테이블/노드 드래그, 줌, 체인 하이라이트, `.graphology` 내보내기) + **GraphiForge 결과 뷰어(`.graphiforge-viewer`)**(로딩/오류 카드, `화면 맞춤`/`100%` 전환, 드래그 패닝, `크게 보기` 라이트박스, 새 탭/SVG 저장, 개발자용 DOT 소스 드로어) |
| **`timeline`** | `ai_memories` 또는 회상 결과 존재 시 | AI Memory 통계(`memory-stats` MCP 도구 기반 원격 정합), 5-신호 점수 분해 `<progress>` 바(`Combined`/`Lexical`/`Vector`/`Recency`/`Salience·Graph`), `Consolidate` 통합 버튼 |
| **`query`** | 테이블 선택 시 항상 활성 | 테이블 스키마 기반 자동 완성 GraphQL 템플릿(`CreateNodeInput`/`NodesFilter`), FK 대상 드롭다운 자동 입력, Variables JSON 동기화 및 즉시 실행(`Run GraphQL`) |
| **`audit`** | 항상 활성 | 프리셋 적용, IA·FK 무결성(`BROKEN_FOREIGN_KEY*`)/적합성/고아 노드 테이블, 이슈 배지, 원격 모드 시 `/health`·`/metrics`·`/api/audit-log` 점검 |

---

### 실전 사용 흐름 (Web Studio 4단계 워크플로우)

처음 Web Studio(`/studio`)에 접속하면 상단 **3단계 빠른 시작 Strip**과 테이블 요약 바(`.table-context-strip`)가 작업 순서를 안내합니다.

1. **표 설계 (`+ Table` / [`SchemaBuilderDialog`](../../src/presentation/ui/components/SchemaBuilderDialog.ts))**: 영문 식별자·표 설명·컬럼(`string`/`integer`/`number`/`boolean`/`date`/`json`, 필수 여부, 컬럼 설명)·다른 표 외래키(`FK -> targetTable`)를 코드 없이 선언합니다.
2. **자기 설명 관리 (`설명서` / [`DocsViewPlugin`](../../src/presentation/ui/views/DocsViewPlugin.ts))**: 테이블 한줄 소개, 컬럼 & FK 사전, 5종 카테고리(`usage`/`guide`/`spec`/`example`/`general`) 버전별 마크다운 문서를 편집·자동 초안 생성(`synthesizeTableDocDraft`)하고 핸드북 `.md`(`buildTableHandbookMarkdown`)로 내보냅니다. 저장된 표·컬럼 설명은 상단 `.table-context-strip`, `표 보기` 헤더, `간편 입력` 폼(`.field-hint`), `관계 지도` 선택 카드에 즉시 반영됩니다.
3. **API 없는 입력·조회 (`간편 입력` / [`QueryComposerViewPlugin`](../../src/presentation/ui/views/QueryComposerViewPlugin.ts))**: `새 데이터 넣기` · `데이터 찾기` · `전체 보기` 3개 액션 카드를 고르면 GraphQL 쿼리와 변수 JSON이 자동 생성되며, FK 대상 노드는 드롭다운에서 바로 선택해 저장할 수 있습니다.
4. **전체 연결 구조 탐색 (`관계 지도` / [`GraphViewPlugin`](../../src/presentation/ui/views/GraphViewPlugin.ts))**: `전체 표 지도 (ERD)` + `Graphology Interactive` 또는 `GraphiForge SVG`로 전환해 표 간 FK 의존성과 노드 관계를 드래그·줌·강조 탐색하고, 선택한 표의 **`설명서 보기`** 버튼으로 바로 문서 허브로 이동합니다.

---

## 5. Saved Views SSOT 및 CSS 토큰 커스터마이징

- **Saved Views (`ui_views` 메타 테이블)**: 상단 `Save View` 클릭 시 현재 `tableIdentifier`, `viewType`, `sortColumn`, `sortDirection`, `searchQuery`, `filterQuery`, `activeFacets`, `activeSubtreeRootId`, `groupByColumn`, `graphRelationTypes`를 `ui_views` 노드의 `metadata.savedView`에 저장하며, Left Nav Rail의 `Saved Views` 목록에서 1클릭 복원하거나 삭제할 수 있습니다. 브라우저 IndexedDB 스냅샷·로컬 파일 SQLite·Cloudflare DO 간에 동일하게 이동합니다.
- **CSS 토큰 체계**: [tokens.css](../../src/presentation/ui/styles/tokens.css)가 `color-scheme: light dark`, `light-dark()` 및 `@media (prefers-color-scheme: dark)` 폴백을 정의합니다. 호스트 페이지에서 `--bg`, `--panel`, `--panel-alt`, `--border`, `--text`, `--accent`, `--accent-soft` 변수를 덮어쓰면 전체 셸과 8대 뷰의 테마를 일괄 변경할 수 있습니다.

---

## 6. Graph & Schema ERD 다이어그램 (GraphiForge 연계)

[`DiagramDotExporter`](../../src/application/services/DiagramDotExporter.ts) (`bun-graph-db/core` 및 `bun-graph-db/ui` 공용, Node/외부 의존성 0개)와 Node 전용 [`GraphiForgeBridge`](../../src/infrastructure/diagrams/GraphiForgeBridge.ts)를 통해 그래프와 스키마 ERD를 Graphviz DOT 및 GraphiForge 스타일 SVG로 내보낼 수 있습니다([Role 5 데모](../../examples/graphiforge-styled-diagrams/README.md)).

- **오프라인 DOT & Graphology 내보내기**: `exportGraphToDot` / `exportSchemaToErdDot`, `exportSchemaToGraphology` / `exportSubgraphToGraphology` ([`GraphologyExporter`](../../src/application/services/GraphologyExporter.ts)) 및 MCP 도구 `diagram-export-dot` · `diagram-export-graphology`는 브라우저 WASM·Cloudflare DO·Node 모두에서 외부 도구 없이 동작합니다.
- **Node HTTP / CLI SVG & Graphology**: `StandaloneServer`는 `GET /api/diagrams/themes` (15종 테마·9종 엣지 라우팅), `GET /api/diagrams/dot`, `GET /api/diagrams/graphology`, `POST /api/diagrams/render-svg`를 제공하며, `GraphViewPlugin`은 Graphology Interactive 캔버스 및 `DOMParser`로 살균된 GraphiForge SVG를 모두 렌더링합니다.
- **CLI 단일 명령**: `graph-memory diagram --mode erd --format svg --theme enterprise-blueprint --routing erd-step -o schema.svg` 또는 `--format graphology -o schema.graphology`로 로컬 SQLite DB에서 바로 SVG, DOT, 또는 표준 Graphology JSON을 생성할 수 있습니다.

---

## 7. 에이전트 허브 & 점유 보드 (`/studio/hub`, `/studio/occupancy`)

멀티 에이전트 조율 화면은 플랫폼 UI의 가상 그리드·SSE 클라이언트를 재사용하는 별도 뷰어입니다.

| 화면 | 경로 | 역할 |
| --- | --- | --- |
| **에이전트 허브 트리** | `GET /studio/hub?space=<space>` | 공간 경로 트리, 디렉터리 롤업(`점유`/`계획`/`충돌`/`미추적`/`락`), 경로 검색, 실시간 SSE 반영 |
| **점유 보드** | `GET /studio/occupancy?tableId=<table>` | 표 행·셀 점유, 행 락, 계획·인계 상태 보드 |

- **REST 표면**: `/api/hub/*`(공간·트리·보드·앵커·계획·점유·판정·쓰기 보고·훅 텔레메트리·SSE), `/api/workspace/*`(claim·heartbeat·완료·중단·컨텍스트·CRDT 스냅숏/병합·SSE), `/api/concurrency/*`(행 락·점유 판정·버전 커밋·변경 조회)
- **권위 저장소**: 통합 `leases` 테이블(`v15`), 영속 `workspace_events`·`workspace_event_seq`(`v16`, `v17` 레거시 점유 테이블 퇴역)
- **펜싱 토큰**: `X-Lease-Token: <claimId>:<epoch>` 헤더(또는 본문 `leaseTokens`)로 쓰기·수명주기 검증, 응답 `X-Occupancy-Report` 노출
- **이벤트 재개**: SSE는 `Last-Event-ID` 커서로 영속 `workspace_events`를 재생하며 보존 범위를 벗어난 커서에는 합성 `resync`를 보냅니다.
- **계약 문서**: [에이전트 허브 기본 구성 설계](../architecture/agent-hub-design.md) · [점유 프로토콜 v1](../architecture/occupancy-protocol.md) · [QA/성능 문서](../qa/README.md)
