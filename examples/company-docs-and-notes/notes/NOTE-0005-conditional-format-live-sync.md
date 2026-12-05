---
note_code: NOTE-0005
topic_code: TOP-001
topic: 백엔드 운영
kind: 기술팁
digest_code: DIG-2026-0002
tags:
  - sheets
  - conditional-format
  - live-sync
---

# NOTE-0005 · 조건부 서식 기반 무스타일 증분 동기화

## 배경
- 상태 변경 때마다 인라인 배경색·폰트 스타일을 함께 패치하면 스크립트마다 색상 정의가 중복되고 버퍼 행 일관성이 깨지기 쉽습니다.

## 해결 방식
1. `polish-google-sheet.ts` 실행 시 상태·배포·분류·처리 상태 열 전체(`startRowIndex: 1`, `endRowIndex` 생략)에 네이티브 조건부 서식과 드롭다운 데이터 검증을 미리 걸어둡니다.
2. 증분 갱신(`demo:docs-notes:sync`)에서는 **값(`userEnteredValue`)만** 기록합니다.
3. 기본키 열 보호(`assertNotPkMappingKey`)로 PK 덮어쓰기 실수를 코드 레벨에서 차단합니다.
