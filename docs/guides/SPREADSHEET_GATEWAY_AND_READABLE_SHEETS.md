---
docType: guide
sourceLocale: ko
canonical: true
lastVerified: "2026-12-09"
owner: "Bun Graph DB maintainers"
sources:
  - src/application/spreadsheets/SpreadsheetContract.ts
  - src/application/spreadsheets/GoogleSheetsPolishEngine.ts
  - src/application/spreadsheets/SpreadsheetVerifyGate.ts
  - src/application/spreadsheets/DocumentAuthoringService.ts
  - src/infrastructure/spreadsheets/NodeDocumentAuthoringSyncAdapter.ts
  - src/presentation/http/routes/DocumentAuthoringRoutes.ts
  - src/presentation/studio/AuthoringWorkbenchHtml.ts
  - examples/company-docs-and-notes/sheet-contract.ts
  - examples/company-docs-and-notes/export-sheets-workbook.ts
  - examples/company-docs-and-notes/polish-google-sheet.ts
  - examples/company-docs-and-notes/sync-sheet-state.ts
  - examples/company-docs-and-notes/gateway-sync.ts
tests:
  - tests/unit/document-authoring-workbench.test.ts
  - tests/unit/spreadsheet-contract-and-verify.test.ts
  - tests/unit/company-docs-and-notes-sheet-contract.test.ts
  - tests/unit/company-docs-and-notes-gateway.test.ts
---

# 가독성 스프레드시트 설계 & 양방향 문서 게이트웨이 가이드

[← 쉬운 실전 사례집](./EASY_USE_CASES_DOCS_AND_NOTES.md) · [키 설계 & 발급 가이드](./KEY_DESIGN_AND_ISSUANCE_GUIDE.md) · [Role 6 실행 데모 (`examples/company-docs-and-notes/`)](../../examples/company-docs-and-notes/README.md)

이 문서는 `examples/company-docs-and-notes` 예제를 통해 정립한 **가독성 중심 2계층 스프레드시트 설계 원칙**과 **스프레드시트 ↔ DB ↔ 실제 문서(`.md` / Google Docs) 양방향 게이트웨이 아키텍처**를 정리한 정본 가이드입니다. 향후 이 체계를 도메인 독립적인 스킬(Skill)로 다듬고 추출하기 위한 기준선 역할을 합니다.

---

## 1. 개요 및 설계 철학 (Spreadsheet as Bidirectional Document Gateway)

스프레드시트를 DB 데이터의 일회성 덤프(export) 산출물로 취급하지 않고, **실무자가 매일 보고·편집하며 실제 문서 본문으로 바로 이동할 수 있는 운영 통로(Gateway)**로 정의합니다.

이를 위해 시트 전체에 **사람용 전면과 시스템용 후면의 2계층 분리 원칙**을 적용합니다.

| 계층 | 노출 방식 | 구성 탭 / 열 | 목적 |
| --- | --- | --- | --- |
| **사람용 전면 (Human Layer)** | 기본 노출 (앞쪽 4탭) | `대시보드`, `사내 문서 현황`, `팀·개인 노트`, `번호 발급 이력` | 한글 라벨, 배지, 차트, 드롭다운, 클릭 가능한 `문서 열기` / `노트 열기` 하이퍼링크 제공 |
| **시스템용 후면 (System Layer)** | 숨김 + 경고 보호 탭 (뒤쪽 3탭) | `_Sys_Codebook`, `_Sys_SchemaSpec`, `_SheetMappings` | Enum 브릿지, TypeSpec 원형 명세, 헤더 Drift 감사(`sheet-mapping-registry/v1`) 보존 |
| **열 단위 경계 분리 (Column Folding)** | 데이터 탭 우측 접힘 (`collapsed: true`) | `사내 문서 현황!I:J`, `팀·개인 노트!H:I`, `번호 발급 이력!F:J` | 평소에는 가려 두되 필요 시 `+` 버튼으로 `판본`, `Mod-36 원장`, `원형 코드`, `멱등성 키` 즉시 펼쳐 확인 |

---

## 2. 전체 구성 요소 및 파이프라인 아키텍처

```mermaid
flowchart LR
  TSP["schema.tsp<br/>TypeSpec SSOT"] --> DB["SQLite Graph DB<br/>(규칙·외래키·시퀀스 원장)"]
  DB -->|"export-sheets-workbook.ts<br/>(`@pipe-builder/template-table-bridge`)"| XLSX["로컬 .xlsx<br/>(t='str' + &lt;hyperlinks&gt;)"]
  XLSX -->|"gt import / polish-google-sheet.ts<br/>(`sheet-contract.ts`)"| GS["라이브 Google Sheets<br/>(2계층 탭 · 조건부서식 · Named Ranges)"]
  GS <-->|"sync-sheet-state.ts<br/>(sync / verify 9단계 게이트)"| DB
  XLSX <-->|"gateway-sync.ts<br/>(Pull · 채번 · 생성 · Push)"| DB
  GS <-->|"gateway-sync.ts<br/>(--spreadsheet-id)"| DB
  DB --> DOCS["실제 문서 본문<br/>(`.md` / Google Docs + `doc-links.json`)"]
  DOCS -.->|"HYPERLINK 열<br/>(`문서 열기` / `노트 열기`)"| XLSX
  DOCS -.->|"HYPERLINK 열<br/>(`https://docs.google.com/...`)"| GS
```

### 구성 파일별 책임

| 모듈 | 역할 및 주요 계약 |
| --- | --- |
| [`SpreadsheetContract.ts`](../../src/application/spreadsheets/SpreadsheetContract.ts) | **도메인 독립 계약 생성기 · 검증기**: `deriveSpreadsheetContractFromTypeSpec`로 TypeSpec(`schema.tsp`) 열 역할/Enum과 선언형 인간·시스템 경계를 결합해 `SpreadsheetContract`를 파생하고, `validateSpreadsheetContract`로 링크 열이 접힘 영역 안에 들어가지 않도록 Fail-Closed 검증 |
| [`GoogleSheetsPolishEngine.ts`](../../src/application/spreadsheets/GoogleSheetsPolishEngine.ts) | **공통 Google Sheets 폴리시 엔진**: `migrateAndOrderTabs`, `syncTabsFromXlsx`, `polishDataTab`(선제 `unhideColumnsReq` → `setDimensionGroup`), `applySystemTabProtections`, `resolveAndSyncNamedRanges` 제공 |
| [`SpreadsheetVerifyGate.ts`](../../src/application/spreadsheets/SpreadsheetVerifyGate.ts) | **공통 9단계 Verify 게이트**: `auditColumnVisibilityAndLinks`(열 숨김·하이퍼링크 오프라인/라이브 감사)와 `verifySpreadsheetContract`(9단계 불변식 + 도메인 KPI 리컨실리에이션) 제공 |
| [`sheet-contract.ts`](../../examples/company-docs-and-notes/sheet-contract.ts) | **사내 문서/노트 프리셋 계약**: [`schema.tsp`](../../examples/company-docs-and-notes/schema.tsp)를 `deriveSpreadsheetContractFromTypeSpec`로 컴파일해 `COMPANY_DOCS_CONTRACT`(`TAB_PLACEMENTS`, `NAMED_RANGE_BINDINGS` 9종, `DATA_TAB_SPECS`, `CONDITIONAL_BADGE_RULES` 13종, `DATA_VALIDATION_RULES` 2종) 노출 |
| [`export-sheets-workbook.ts`](../../examples/company-docs-and-notes/export-sheets-workbook.ts) | DB 실데이터를 UnifiedTable 모델로 조합하고 `tfg-toolkit`(`@pipe-builder/template-table-bridge`)로 `.xlsx` 생성. `--link-mode auto\|drive\|local`, 상위 경로 회피용 `file:///...` 폴백, OOXML `t="str"` 수식 문자열 타입 및 `<hyperlinks>` + `_rels/sheetN.xml.rels` 지원 |
| [`polish-google-sheet.ts`](../../examples/company-docs-and-notes/polish-google-sheet.ts) | 공통 `GoogleSheetsPolishEngine`에 `COMPANY_DOCS_CONTRACT`와 `대시보드` KPI·차트·링크 빌더를 결합한 실행 엔트리포인트 |
| [`sync-sheet-state.ts`](../../examples/company-docs-and-notes/sync-sheet-state.ts) | `--mode set-status`(매핑 기반 단일 셀 무스타일 전이), `--mode append-note`(노트·이력 동시 append + `.md`/Google Docs 연계), `--mode verify`(`verifySpreadsheetContract` + Cross-tab KPI 리컨실리에이션) |
| [`gateway-sync.ts`](../../examples/company-docs-and-notes/gateway-sync.ts) | `.xlsx` 또는 `--spreadsheet-id`에서 직접 수정한 `상태`와 빈 번호/`AUTO` 신규 행을 수거(`extractGatewayRows` → `planGatewayReconcile` → `syncSpreadsheetGateway`)해 DB 반영·자동 채번·오염 키 차단·문서 파일(`.md`/Google Docs) 생성·[`doc-links.json`](../../examples/company-docs-and-notes/doc-links.json) 갱신·시트 재기록까지 일괄 수행 |

---

## 3. 가독성 시트 정리 원칙 (스킬화 핵심 규칙 카탈로그)

엑셀과 Google Sheets를 사람이 읽기 편한 운영 콘솔로 유지하기 위해 강제하는 4개 영역의 설계 규칙입니다.

### 3.1 레이아웃 & 시각 계층
- **사람용·시스템용 완전 분리**: 일반 사용자는 앞쪽 4탭의 업무 컬럼만 보고, 코드/원장/매핑 메타는 숨김 탭(`_Sys_*`) 또는 데이터 탭 우측 접이식 열(`collapseCols`)로 격리합니다.
- **2톤 헤더 대비**: 인간용 컬럼 헤더는 짙은 네이비(`#0F172A`), 접히는 시스템 컬럼 헤더는 차분한 슬레이트(`#334155`)로 구분하고 1행을 고정(`freeze`)합니다.
- **가독성 보조 타이포그래피**: 식별 코드·원장·태그는 고정폭(`Roboto Mono`), 본문은 산세리프(`Noto Sans KR`) + `WRAP` + 행 높이(`44~48px`)를 지정하고 기본 그리드라인을 숨겨(`hideGridlines: true`) 표 선이 깔끔하게 보이도록 합니다.
- **반복 라벨 생략(`hide-repeats`)**: `번호 발급 이력`이나 `_Sys_SchemaSpec`처럼 그룹핑 성격이 강한 표는 상위 분류 셀의 중복 표기를 시각적으로 덜어 스캔 피로를 줄입니다.

### 3.2 동적 확장성 & 서식 분리
- **인라인 행 스타일 금지 → 네이티브 규칙 위임**: 행마다 색을 하드코딩하면 사용자가 시트에 행을 추가할 때 서식이 깨집니다. 배지 강조(`확정`/`검토중`/`트러블슈팅` 등 13종)는 `CONDITIONAL_BADGE_RULES`로, 상태 입력 드롭다운(2종)은 `DATA_VALIDATION_RULES`로 컬럼 전체(`startRowIndex: 1`, 끝 행 생략)에 선언합니다.
- **버퍼 행 사전 서식(Trailing Buffer Pre-formatting)**: 데이터 마지막 행 아래 20행 이상의 여유 영역에 폰트·정렬·줄바꿈·테두리를 미리 깔아 두어 사용자가 빈 행에 바로 입력해도 서식이 유지됩니다.
- **오픈-엔드 Named Range (`NR_*`)**: 대시보드 `COUNTIFS`가 참조하는 범위는 고정 행(`B2:B20`) 대신 열 전체(`startRowIndex: 1`, `endRowIndex` 미지정)로 바인딩해 행이 늘어나도 수식이 누락되지 않습니다.
- **`_Sys_Codebook` 한글↔Enum 브릿지 & 미편성 제외**: 화면에는 한글 라벨(`기준 정보 (부서·주제)` 등)을 띄우고, 수식 집계(`COUNTIFS`)에서는 `(미편성) (-)` 플레이스홀더를 명시적으로 제외해 허수 집계를 방지합니다.

### 3.3 문서 연결 통로 (Link Gateway)
- **전용 열 배치**: `사내 문서 현황!H`(`문서 열기` — `📄 문서 열기`)와 `팀·개인 노트!G`(`노트 열기` — `📝 노트 열기`)를 각 표의 독립 통로 열로 고정하고, `대시보드!G2`에 Drive 프로젝트 폴더 링크(`📁 Drive 문서함 열기 ↗`)를 배치합니다.
- **환경별 링크 해석 (`resolveDocLinkTarget`)**:
  - `--link-mode local`: 작업 문서 `.xlsx` 위치 기준 로컬 `.md` 파일의 상대경로를 생성하고, `../`로 상위 디렉터리를 거슬러 올라가야 하는 경로(예: `scratch/` 내 `.xlsx`)는 `file:///...` URI로 폴백합니다.
  - `--link-mode drive`: [`doc-links.json`](../../examples/company-docs-and-notes/doc-links.json) 매니페스트의 Google Docs URL(`https://docs.google.com/document/d/.../edit`)로 연결합니다.
  - `--link-mode auto`: `doc-links.json` URL이 있으면 Drive 링크를, 없으면 로컬 `.md` 경로를 우선 선택합니다.
- **플랫폼 무관 클릭 보장**: `tfg-toolkit`(`xlsx.ts`)에서 수식 문자열 결과 타입(`t="str"`)과 OOXML 네이티브 `<hyperlinks>` / `xl/worksheets/_rels/sheetN.xml.rels`를 함께 방출해 Excel·macOS Numbers·Google Sheets 모두에서 즉시 클릭할 수 있습니다.

### 3.4 안전한 증분 편집 & 9단계 자동 검수 (`verify`)
- **매핑 키 기반 타깃 편집 (`by-mapping`)**: `sync`와 `gateway-sync`는 열 문자(`E5`)를 하드코딩하지 않고 `_SheetMappings`의 `mappingKey`로 헤더를 조회한 뒤 `assertNotPkMappingKey`로 기본키 덮어쓰기를 차단합니다.
- **`demo:docs-notes:verify` 9단계 불변식**:
  1. 7개 탭 존재·순서·표시/숨김 상태 일치
  2. 숨김 시스템 탭 3종의 `warningOnly` + `[System Layer]` 보호 존재
  3. 3개 데이터 탭의 `collapseCols` 열 그룹(`collapsed: true`) 존재
  4. 네이티브 조건부 서식 13종 개수 일치
  5. `_SheetMappings` 대비 전 데이터 탭 헤더 드리프트 `0`건 (`alignedCount` 100%)
  6. 9종 Named Ranges의 시트·컬럼·오픈-엔드 범위 정합성
  7. `대시보드` 수식 인벤토리 오류 `0`건 (`inspectFormulaInventory`)
  8. `_Sys_SchemaSpec`, `사내 문서 현황`, `팀·개인 노트`, `번호 발급 이력` ↔ `대시보드` KPI 및 4유형 카운트 Cross-tab 정합성
  9. **열 가시성(`hiddenByUser`) & 라이브 하이퍼링크 정합성**: 모든 인간용 열(`대시보드 A:H`, 각 데이터 탭의 `0 .. collapseCols.startIndex - 1`)이 실제로 노출(`hiddenByUser=false`)되어 있고, 접힌 시스템 열만 숨겨져 있으며, 연결된 모든 문서·노트 행에 `https://` 하이퍼링크가 살아 있는지 검증

---

## 4. 실전 구현에서 발견한 핵심 함정과 방어 규칙 (Lessons Learned)

| 함정 (현상) | 근본 원인 | 적용한 방어 규칙 |
| --- | --- | --- |
| **`노트 열기`/`문서 열기` 열이 라이브 시트에서 안 보임** | 기존 접힌 열 그룹 범위 오른쪽으로 새 링크 열을 추가했을 때, `clearDimensionGroups` (`deleteDimensionGroup`)가 그룹 괄호만 지울 뿐 기존 `hiddenByUser: true`를 풀지 않음 | `polishDataTab`에서 `setDimensionGroup` 전에 전체 열(`0..colCount`) `hiddenByUser: false`를 선행 실행하고, `verify`에 `columnMetadata` 가시성 체크를 추가 |
| **`by-mapping` 수정이 PK 열(`B`)을 덮어씀** | 타깃 객체 스키마(`target: SheetTargetQuery`)와 `mappingKey`를 잘못 지정하면 기본키 셀이 수정될 위험 | `assertNotPkMappingKey` 가드로 PK `mappingKey` 쓰기를 실행 전 단계에서 즉시 거부 |
| **Google Sheets API 런타임 에러 및 범위 차이** | ① `fontSize`에 소수점을 넘기면 `TYPE_INT32` 오류 발생 ② `listNamedRanges`가 오픈-엔드 `endRowIndex`를 `sheet.rowCount`로 구체화해 반환 ③ 동일 스프레드시트 `#gid=` 수식은 `CellData.hyperlink`가 `null` | ① `fontSize`는 정수만 사용 ② `verify`에서 `endRowIndex === undefined \|\| endRowIndex >= rowCount` 허용 ③ 외부 Docs/Drive 링크 중심으로 `CellData.hyperlink` 검사 |
| **로컬 `.xlsx` 하이퍼링크 무반응** | `=HYPERLINK()` 수식만 있고 `t="str"` 속성이나 OOXML `<hyperlinks>`·`.rels`가 없으면 Excel/Numbers가 클릭 링크로 인식하지 못함 | `tfg-toolkit` OOXML 라이터에서 `t="str"` + `<hyperlinks>` + `xl/worksheets/_rels/sheetN.xml.rels`를 함께 생성하고, 상대경로 `..` 이탈 시 `file:///`로 전환 |

---

## 5. CLI 명령어 · 플래그 · 테스트 레퍼런스

### npm 스크립트 (`package.json`)

| 명령어 (`pnpm run ...`) | 주요 플래그 | 용도 |
| --- | --- | --- |
| `demo:docs-notes` | `--database-path`, `--serve`, `--port` | 콘솔 데모 실행 또는 Studio(`:8415/studio/user`, `:8415/studio/author`) 서버 기동 |
| `demo:docs-notes:author` | `--database-path`, `--port`, `--spreadsheet-id` | 문서·노트 작성 워크벤치(`/studio/author`) 바로 기동 |
| `demo:docs-notes:xlsx` | `--database-path`, `--link-mode <auto\|drive\|local>`, `--docs-dir`, `--notes-dir`, `--doc-links`, `--out`, `--tfg-bridge` | 7탭 가독성 `.xlsx` 생성 (실제 문서 하이퍼링크 포함) |
| `demo:docs-notes:polish` | `--spreadsheet-id` (필수), `--sync-from-xlsx`, `--account`, `--doc-links`, `--drive-folder-url`, `--google-tools-root`, `--tfg-bridge` | Google Sheet 서식·보호·그룹·열 숨김 해제·대시보드·Named Range 적용 |
| `demo:docs-notes:sync` | `--spreadsheet-id` (필수), `--mode <set-status\|append-note>`, `--doc`, `--status`, `--code`, `--topic`, `--topic-code`, `--title`, `--kind`, `--summary`, `--digest`, `--tags`, `--doc-url`, `--from-md`, `--parent-folder-id` | 전체 덮어쓰기 없이 상태 전이 또는 신규 노트·발급 이력 증분 반영 |
| `demo:docs-notes:verify` | `--spreadsheet-id` (필수), `--account`, `--google-tools-root`, `--tfg-bridge` | 라이브 시트 9단계 Fail-Closed 감사 실행 |
| `demo:docs-notes:gateway` | `--xlsx` 또는 `--spreadsheet-id`, `--database-path`, `--link-mode`, `--docs-dir`, `--notes-dir`, `--doc-links`, `--account`, `--google-tools-root`, `--tfg-bridge` | 시트 변경사항·신규 `AUTO`/빈 행 수거 → 채번/차단 → 문서 생성 → 시트 재기록 |

### 검증 테스트

- [tests/unit/document-authoring-workbench.test.ts](../../tests/unit/document-authoring-workbench.test.ts): `/studio/author` CSP 무인라인 스크립트·`/api/author/*` REST·`DocumentAuthoringService` 자동 채번/오염 차단·`NodeDocumentAuthoringSyncAdapter` `.md` Frontmatter 동기화 및 경로 탈출 차단 검증
- [tests/unit/spreadsheet-contract-and-verify.test.ts](../../tests/unit/spreadsheet-contract-and-verify.test.ts): `deriveSpreadsheetContractFromTypeSpec`의 `schema.tsp` Enum 파생, 인간/시스템 열 혼재·링크 열 접힘 차단, `auditColumnVisibilityAndLinks`의 `hiddenByUser`/하이퍼링크 실패 차단, `polishDataTab`의 선제 `hiddenByUser=false` 순서 검증
- [tests/unit/company-docs-and-notes-sheet-contract.test.ts](../../tests/unit/company-docs-and-notes-sheet-contract.test.ts): `DATA_TAB_SPECS` 경계, `colIndexToA1`, `assertNotPkMappingKey`, `.xlsx` 내보내기 무드리프트 및 `by-mapping` 타깃 해상도 검증
- [tests/unit/company-docs-and-notes-gateway.test.ts](../../tests/unit/company-docs-and-notes-gateway.test.ts): 양방향 `.xlsx` 게이트웨이 왕복(상태 수정 + 빈/AUTO 행 채번 + 오염 키 차단 + 로컬 `.md` 생성 + 상대 링크 재기록 + 재실행 멱등성) 검증

---

## 6. 체계 고도화 및 스킬화 구현 현황

이 문서에서 도출한 4가지 고도화 방향이 아래 구조로 반영 완료되었습니다.

1. **스킬 경계 분리 (`.agents/skills/`)**:
   - **`readable-spreadsheet-craft`** (`oa-sdk/.agents/skills/readable-spreadsheet-craft/SKILL.md` + `references/pitfalls-and-gates.md`): 도메인 독립 시트 가독성·2계층 분리·선제 숨김 해제·OOXML 링크·9단계 품질 게이트 스킬
   - **`spreadsheet-document-gateway`** (`oa-sdk/.agents/skills/spreadsheet-document-gateway/SKILL.md`): `readable-spreadsheet-craft`를 조합해 TypeSpec ↔ DB ↔ `.md`/Google Docs 양방향 게이트웨이를 운영하는 스킬
2. **계약의 선언적 파생 (`schema.tsp` → `SpreadsheetContract`)**: `deriveSpreadsheetContractFromTypeSpec`가 TypeSpec `enumValues`와 `ColumnSemanticRole`을 읽어 계약과 `collapseCols`를 생성하며, 인간/시스템 열 역전·링크 열 접힘을 컴파일 단계에서 차단합니다.
3. **도메인 독립 런타임 추출 (`src/application/spreadsheets/`)**: 공통 계약(`SpreadsheetContract.ts`), 폴리시 엔진(`GoogleSheetsPolishEngine.ts`), 9단계 검증기(`SpreadsheetVerifyGate.ts`)를 코어 애플리케이션 레이어로 승격했고, `examples/company-docs-and-notes`는 참조 프리셋으로 연결했습니다.
4. **공통 Verify 품질 게이트 표준화**: `verifySpreadsheetContract`와 `auditColumnVisibilityAndLinks`가 열 가시성(`hiddenByUser`)·하이퍼링크·매핑 무드리프트·오픈-엔드 Named Range·수식 0오류를 일괄 검증합니다.

---

## 7. 통합 작성 워크벤치 (`/studio/author` & `/api/author/*`)

실무자가 CLI 없이 브라우저에서 직접 문서·노트를 작성하고 즉시 채번·`.md` 저장·`.xlsx` / Google Sheets 동기화·9단계 Verify까지 실행할 수 있는 경량 작성 워크벤치입니다.

- **포터블 애플리케이션 계층**: [`DocumentAuthoringService.ts`](../../src/application/spreadsheets/DocumentAuthoringService.ts) + [`DocumentAuthoringRoutes.ts`](../../src/presentation/http/routes/DocumentAuthoringRoutes.ts) + [`AuthoringWorkbenchHtml.ts`](../../src/presentation/studio/AuthoringWorkbenchHtml.ts) (`node:*` 비의존, strict CSP `script-src 'self'`)
- **Node 동기화 어댑터**: [`NodeDocumentAuthoringSyncAdapter.ts`](../../src/infrastructure/spreadsheets/NodeDocumentAuthoringSyncAdapter.ts) (YAML Frontmatter `.md` 파일 영속화, `export-sheets-workbook.ts`, `gateway-sync.ts`, `sync-sheet-state.ts --mode verify` 브릿지)
- **기동 예시**:
  ```bash
  pnpm run demo:docs-notes:author -- --database-path ./data/my-docs-notes.sqlite --spreadsheet-id <SPREADSHEET_ID>
  # 브라우저 접속: http://127.0.0.1:8415/studio/author
  ```
