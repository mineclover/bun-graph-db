---
doc_code: DOC-2026-0003
doc_type: 표준
status: 확정
revision: 1
dept_code: DEPT-003
dept_name: 플랫폼개발팀
---

# DOC-2026-0003 · 내부 API 연동 표준 (r1 · 검토중)

## 1. 적용 범위
- 사내 서비스 간 GraphQL, REST(OpenAPI 3.1), 및 MCP 도구 연동을 설계·구현할 때 따라야 하는 공통 계약 표준입니다.

## 2. 핵심 설계 원칙
- **단일 진실 원천(SSOT)**: 스키마는 TypeSpec(`.tsp`)으로 먼저 정의하고 OpenAPI 3.1 / JSON Schema / TypeScript 타입을 자동 파생합니다.
- **멱등성 보장**: 상태 변경 및 번호 발급 API는 반드시 `idempotencyKey`를 수용해 네트워크 재시도 시 중복 생성을 방지합니다.
- **표준 오류 모델**: 비즈니스 검증 실패는 HTTP 상태 코드와 함께 `code`, `message`, `field`를 구조화해 반환합니다.

## 3. 타임아웃 · 취소 · 관측성
- 모든 외부 및 내부 RPC 호출에는 명시적 `AbortSignal` 타임아웃을 전달합니다.
- 요청 상관관계 ID(`x-correlation-id`)를 로깅과 감사 원장에 전파해 추적 가능성을 유지합니다.

## 4. 현재 상태
- `r1` (**검토중**): 플랫폼개발팀 초안 작성 및 보안·운영 리뷰 진행 중
