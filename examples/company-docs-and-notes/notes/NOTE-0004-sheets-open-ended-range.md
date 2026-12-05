---
note_code: NOTE-0004
topic_code: TOP-001
topic: 백엔드 운영
kind: 기술팁
digest_code: DIG-2026-0002
tags:
  - sheets
  - named-range
  - tfg
---

# NOTE-0004 · Google Sheets Open-Ended 범위 팁

## 핵심 요약
- Google Sheets API로 Named Range를 등록할 때 `endRowIndex`를 생략하면 `B2:B` 같은 Open-Ended(무종단) 범위로 저장됩니다.
- 시트 하단에 새 행이 추가되거나 버퍼 행이 확장될 때 `COUNTIF`, `COUNTIFS`, `COUNTA` 수식이 별도 범위 수정 없이 새 행을 즉시 포함합니다.

## 주의사항
- `spreadsheets.get` / `listNamedRanges` 응답에서는 현재 시트의 `gridProperties.rowCount`가 `endRowIndex`로 구체화되어 내려오므로, 검증 시에는 `r.endRowIndex === undefined || r.endRowIndex >= sheetRowCount`로 확인하는 것이 정확합니다.
- 플레이스홀더 값(`(미편성) (-)`)이 집계에 섞이지 않도록 `COUNTIFS(NR_DOC_HANDBOOK, "<>", NR_DOC_HANDBOOK, "<>(미편성) (-)")`처럼 방어 조건을 함께 둡니다.
