---
note_code: NOTE-0006
topic_code: TOP-001
topic: 백엔드 운영
kind: 기술팁
digest_code: DIG-2026-0002
tags:
  - sheets
  - 2-layer
  - tfg
  - live-sync
---

# NOTE-0006 · Google Sheets 2계층 운영 패턴 요약

## 1. 사람용 전면 vs 시스템용 후면 2계층 분리
- **사람용 노출 탭 (4종)**: `대시보드`, `사내 문서 현황`, `팀·개인 노트`, `번호 발급 이력`만 전면에 노출하고 한글 업무 용어로 구성합니다.
- **시스템용 숨김+보호 탭 (3종)**: `_Sys_Codebook`, `_Sys_SchemaSpec`, `_SheetMappings`는 `hidden: true` + `warningOnly: true`로 보호하며, 각 데이터 시트 우측의 시스템 코드 열(`판본`, `Mod-36 원장`, `원형/규칙/상태 코드`, `멱등성 키` 등)은 접이식 컬럼 그룹으로 접어둡니다.

## 2. 동적 범위 & 코드북 브릿지 안정화
- `NamedRange` 9종(`NR_*`)은 `endRowIndex`를 비운 Open-Ended 열 범위로 등록해 행이 늘어나도 `대시보드` 수식 범위를 손대지 않습니다.
- 한글 표시 라벨(`기준 정보 (부서·주제)` 등)과 시스템 Enum 코드(`REFERENCE_MASTER`, `COMMITTED`, `BLOCKED`)는 `_Sys_Codebook` 조회(`INDEX`/`MATCH`)로 연결합니다.
- 미편성 핸드북 플레이스홀더(`(미편성) (-)`)는 `COUNTIFS` 조건으로 집계에서 제외해 실제 연계 건수만 계산합니다.

## 3. 무스타일 증분 동기화 & PK 보호 가드
- 상태 배지(`초안`/`검토중`/`확정`, `배포 완료`/`미배포`, 노트 분류, 처리 상태)와 드롭다운 검증은 Google Sheets 네이티브 조건부 서식(11종)과 데이터 검증(2종)으로 선언해 **값만 갱신해도 배지가 즉시 바뀝니다.**
- 타깃 수정 시 `assertNotPkMappingKey`로 기본키 컬럼 덮어쓰기를 사전 차단하고, `tfg.planTargetedCellEdits`의 `kind: "by-mapping"`으로 정확한 셀 좌표만 패치합니다.

## 4. 자주 쓰는 운영 커맨드
```bash
# 문서 상태 무스타일 전이
pnpm run demo:docs-notes:sync -- \
  --spreadsheet-id <SPREADSHEET_ID> \
  --mode set-status --doc DOC-2026-0003 --status 검토중

# 마크다운 노트 -> Google Doc 생성 + 시트 동시 반영
pnpm run demo:docs-notes:sync -- \
  --spreadsheet-id <SPREADSHEET_ID> \
  --mode append-note --code NOTE-0006 --topic "백엔드 운영" --topic-code TOP-001 \
  --title "Google Sheets 2계층 운영 노트" --kind "기술팁" \
  --summary "..." --from-md examples/company-docs-and-notes/notes/NOTE-0006-google-sheets-2layer-pattern.md \
  --parent-folder-id <FOLDER_ID>

# 시트 구조·매핑·Named Range·조건부 서식·KPI 일괄 검증
pnpm run demo:docs-notes:verify -- --spreadsheet-id <SPREADSHEET_ID>
```
