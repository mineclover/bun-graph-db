---
note_code: NOTE-0002
topic_code: TOP-001
topic: 백엔드 운영
kind: 아이디어
digest_code: DIG-2026-0001
tags:
  - key-issuance
  - ux
---

# NOTE-0002 · 자동 채번 도입 아이디어

## 핵심 아이디어
- 문서 번호나 메모 번호를 담당자가 스프레드시트나 문서 제목에서 수동으로 입력하지 않고, 등록 시점(`+ New` / `--mode append-note`)에 시스템이 `@keyRule` 규칙으로 즉시 채번합니다.

## 기대 효과
- 동시 작업 시 번호 충돌 및 중간 결번이 사라집니다.
- `EP01-SLOT02-NOTE`처럼 위치·슬롯 정보가 섞인 오염 키(`ATOMIC_POSITIONAL_KEY_POLLUTION`)를 발급 직전 차단할 수 있습니다.
- `idempotencyKey` 기반으로 재시도해도 같은 번호가 안전하게 반환됩니다.
