---
title: Web Studio Self-Documentation Hub Specification
type: project-spec
owner: studio-ui
---

# [[StudioSelfDocSpec]]

[[ProductIntent]]의 자기 설명 요구사항을 구현하는 `설명서` 허브(`docs` 뷰)와 다중 뷰 설명 연동 규격을 정의합니다.

### REQ-DOC-001 — 테이블·컬럼·버전 설명서 허브

```yaml meta
id: REQ-DOC-001
ttscReqId: REQ-DOC-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-UI-001
layer: presentation
designSurface: docs-hub
responsibility: 테이블 한줄 소개, 컬럼/FK 사전, 5종 카테고리 버전별 설명서 편집 및 마크다운 핸드북 내보내기 UI 제공
invariants:
  - 설명서 뷰는 테이블이 선택되어 있을 때 항상 활성화된다
  - 테이블·컬럼 설명 저장 시 상단 컨텍스트 스트립, 표 보기, 간편 입력, 관계 지도에서 즉시 재사용된다
bindings:
  - id: BIND-DOC-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/ui/views/DocsViewPlugin.ts#createDocsViewPlugin:function
```

사용자가 만든 테이블의 목적과 컬럼 의미, 외래키 연결 이유, 버전별 설명서를 스스로 기록하고 관리할 수 있습니다.

### REQ-DOC-002 — 로컬·원격 클라이언트 설명/문서 영속 동등성

```yaml meta
id: REQ-DOC-002
ttscReqId: REQ-DOC-002
status: implemented
requires: REQ-DOC-001
layer: presentation-client
responsibility: LocalHeadlessClient와 RemoteHttpClient 양쪽에서 테이블·컬럼 설명 수정 및 버전별 Doc CRUD 동등 지원
invariants:
  - 새 버전 저장 시 동일 카테고리의 기존 활성 문서를 비활성화하고 최신 버전을 활성화한다
bindings:
  - id: BIND-DOC-002
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/ui/clients/LocalHeadlessClient.ts#createLocalHeadlessClient:function
  - id: BIND-DOC-003
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/ui/clients/RemoteHttpClient.ts#createRemoteHttpClient:function
```

로컬 SQLite 리포지토리와 원격 GraphQL API(`updateTable`, `updateAttribute`, `getDocs`, `createDoc`, `updateDoc`, `activateDoc`, `deleteDoc`)가 동일한 `IGraphPlatformClient` 계약으로 동작합니다.

### REQ-DOC-003 — 스키마 생성 시 인라인 컬럼 설명 입력

```yaml meta
id: REQ-DOC-003
ttscReqId: REQ-DOC-003
status: implemented
refines: REQ-INTENT-001
requires: REQ-DOC-002
layer: presentation
responsibility: 새 표 또는 새 컬럼 추가 모달에서 컬럼별 사용자 도움말(description)을 함께 입력받아 저장
bindings:
  - id: BIND-DOC-004
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/ui/components/SchemaBuilderDialog.ts#mountSchemaBuilderDialog:function
```

스키마 설계 시점부터 테이블과 각 칸의 설명을 함께 작성해 이후 입력·시각화 단계까지 일관되게 전달합니다.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:14
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11

### Implemented By

- mountSchemaBuilderDialog (REQ-DOC-003) → src/presentation/ui/components/SchemaBuilderDialog.ts:54
- createDocsViewPlugin (REQ-DOC-001) → src/presentation/ui/views/DocsViewPlugin.ts:140

