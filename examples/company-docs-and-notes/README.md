# Role 6: 쉬운 사내 문서 & 팀/개인 노트 데모 (`company-docs-and-notes`)

[← 전체 데모 허브](../README.md) · [쉬운 실전 사례 가이드](../../docs/guides/EASY_USE_CASES_DOCS_AND_NOTES.md) · [스프레드시트 게이트웨이 · 가독성 정리 가이드](../../docs/guides/SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md) · [키 설계 & 발급 가이드](../../docs/guides/KEY_DESIGN_AND_ISSUANCE_GUIDE.md)

복잡한 용어 없이 **사내 문서(규정·핸드북·배포대장)**와 **팀/개인 노트(주제·원자 메모·주간 공유본)**를 하나의 [`schema.tsp`](./schema.tsp) 파일로 만들고, Studio에서 클릭 몇 번으로 **자동 채번 + 연결 그래프 + 원장 확정**까지 바로 체험할 수 있는 입문 예제입니다.

---

## 1. 1분 만에 콘솔로 확인하기

```bash
pnpm run demo:docs-notes
```

실행하면 메모리 SQLite DB 위에서 다음 흐름이 자동으로 돌아갑니다:
1. [`schema.tsp`](./schema.tsp) 하나로 **7개 테이블 + 외래 키 관계 + 7개 `@keyRule` 자동 채번 규칙** 생성
2. 사내 문서(`DOC-2026-0001`), 핸드북 묶음(`HB-2026-001`·`HB-2026-002` — 같은 문서를 두 묶음에 동시에 재사용), Mod-36 체크문자가 붙은 배포 원장(`DIST-2026-0001-...`) 자동 채번 및 저장
3. 원자 메모(`NOTE-0001`~`NOTE-0003`) 및 주간 노트 공유본(`DIG-2026-0001`) 저장
4. 잘못된 위치형 키(`EP01-SLOT02-NOTE`)가 `ATOMIC_POSITIONAL_KEY_POLLUTION` 규칙에 의해 자동 차단되는지 검증

---

## 2. 브라우저 작성 워크벤치 (`/studio/author`) · Studio (`/studio/user`)에서 직접 쓰기

```bash
pnpm run demo:docs-notes:author -- --database-path ./data/my-docs-notes.sqlite
```

1. **문서·노트 작성 도구**: **`http://127.0.0.1:8415/studio/author`** 에서 본문 Markdown 편집·실시간 미리보기, `⚡ 자동 채번`(`ATOMIC_POSITIONAL_KEY_POLLUTION` 차단), `.md` 저장, `.xlsx`/Google Sheets 원클릭 동기화 및 9단계 Verify를 바로 실행할 수 있습니다. (`--spreadsheet-id <ID>` 추가 시 라이브 시트 연동 활성화)
2. **전체 표 · 관계 지도 Studio**: **`http://127.0.0.1:8415/studio/user`**
   - 좌측 목록에서 **`company_docs`** (사내 문서) 또는 **`atomic_notes`** (메모 카드) 선택
   - 우측 상단 **`+ New`** 클릭 → `doc_code` 또는 `note_code` 입력 칸 아래 **`자동 채번`** 버튼 클릭 (`DOC-2026-0003`, `NOTE-0004` 즉시 채번)
   - 상단 **`Graph`** → **`전체 표 지도 (ERD)`** 또는 **`GraphiForge SVG`**로 부서–문서–핸드북–배포대장 연결 구조 확인

---

## 3. Excel(`.xlsx`) / Google Sheets 시각화 내보내기 (`tfg-toolkit` + `google-tools`)

[`export-sheets-workbook.ts`](./export-sheets-workbook.ts)는 실데이터(7개 테이블·13건 자동 채번·재사용 관계·차단 검증)를 **`@pipe-builder/template-table-bridge` (`tfg-toolkit`)**로 변환해 7개 탭(`.xlsx`)으로 생성합니다.

```bash
# 로컬 Excel(.xlsx) 기준 내보내기 (`--link-mode local`: 상대경로 .md 링크 / `drive`: Google Docs 링크)
pnpm run demo:docs-notes:xlsx -- --database-path ./data/my-docs-notes.sqlite --link-mode local --out /tmp/company-docs-and-notes.xlsx
```

생성되는 7개 탭은 **사람용 전면(4탭)** 과 **시스템용 후면(3개 숨김 탭 + 우측 접이식 열)** 으로 2계층 분리됩니다:
- **[사람용 노출 탭 4종]**
  - `대시보드`: 순수 한글 업무 지표 KPI · `_Sys_Codebook` 연동 4유형 비교표 · 차트 · 도입 전/후 변화
  - `사내 문서 현황`: 전면 `A~H`(`담당 부서`·`문서 번호`·`제목`·`상태`·`핸드북`·`배포 상태`·`문서 열기` 하이퍼링크), 우측 `I~J` 접힘(`판본`·`Mod-36 원장`)
  - `팀·개인 노트`: 전면 `A~G`(`주제`·`메모 번호`·`제목`·`분류`·`핵심 내용`·`주간 공유본`·`노트 열기` 하이퍼링크), 우측 `H~I` 접힘(`주제 코드`·`태그`, [`doc-links.json`](./doc-links.json) 연동)
  - `번호 발급 이력`: 전면 `A~E`(`업무 영역`·`데이터 성격`·`발급 번호`·`처리 상태`·`안내`), 우측 `F~J` 접힘(`원형 코드`·`규칙 코드`·`상태 코드`·`체크디지트`·`멱등성 키`, `hide-repeats` 적용)
- **[시스템용 숨김+보호 탭 3종]** (`hidden: true`, `warningOnly: true`)
  - `_Sys_Codebook`: 한글 표시 라벨 ↔ 시스템 Enum 코드(`REFERENCE_MASTER`, `COMMITTED` 등) 브릿지
  - `_Sys_SchemaSpec`: TypeSpec 7개 테이블과 `@keyRule` · 정규식 패턴 (`hide-repeats`)
  - `_SheetMappings`: `sheet-mapping-registry/v1` 메타데이터 (`auditMappingRegistryAgainstTable` 무손실 검증)

생성한 `.xlsx`는 `@google-tools` (`gt --oauth2 vcs import-xlsx`)로 Google Drive 지정 프로젝트 폴더에 최초 업로드한 뒤, [`sheet-contract.ts`](./sheet-contract.ts) 단일 계약을 기준으로 [`polish-google-sheet.ts`](./polish-google-sheet.ts)와 [`sync-sheet-state.ts`](./sync-sheet-state.ts)를 통해 전체 동기화·증분 갱신·구조 검증을 수행할 수 있습니다:

```bash
# 전체 시트 오버레이 + 9종 Open-Ended Named Ranges + 네이티브 조건부 서식/드롭다운 + 대시보드 재적용
pnpm run demo:docs-notes:polish -- \
  --spreadsheet-id <SPREADSHEET_ID> \
  --sync-from-xlsx /tmp/company-docs-and-notes.xlsx

# (폴리시 재실행 없이) 상태값 무스타일 전이 또는 신규 노트·발급 이력 동시 추가
pnpm run demo:docs-notes:sync -- \
  --spreadsheet-id <SPREADSHEET_ID> \
  --mode set-status --doc DOC-2026-0003 --status 검토중

# 라이브 시트 구조·매핑·Named Range·조건부서식·KPI 정합성 자동 검증
pnpm run demo:docs-notes:verify -- --spreadsheet-id <SPREADSHEET_ID>

# [양방향 게이트웨이] 시트(.xlsx 또는 Google Sheets)에서 직접 수정한 상태값·빈 번호/AUTO 신규 행을 DB로 수거 → 자동 채번 → 실제 문서 생성 → 시트 재기록
pnpm run demo:docs-notes:gateway -- --xlsx /tmp/company-docs-and-notes.xlsx --database-path ./data/my-docs-notes.sqlite
pnpm run demo:docs-notes:gateway -- --spreadsheet-id <SPREADSHEET_ID> --database-path ./data/my-docs-notes.sqlite
```

---

## 4. 내 팀에 맞게 고쳐 쓰는 법

1. [`schema.tsp`](./schema.tsp) 파일을 복사해 부서명, 문서 종류(`"규정" | "계약서" | ...`), 접두어(`"DOC"`, `"NOTE"`)만 바꿉니다.
2. 서버 또는 코드에서 `workflowFramework.importTypeSpec(tspSource)`(또는 MCP `workflow-import-tsp`) 한 번만 호출하면 표·속성·외래 키·자동 채번 규칙이 모두 만들어집니다.
