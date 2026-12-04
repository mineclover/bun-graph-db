---
docType: guide
sourceLocale: ko
canonical: true
lastVerified: "2026-12-04"
owner: "Bun Graph DB maintainers"
sources:
  - src/domain/services/KeyDesignGovernance.ts
  - src/application/blueprints/KeyIssuanceBlueprint.ts
  - src/application/services/KeyIssuanceService.ts
  - src/application/services/KeyIssuanceTypes.ts
  - src/application/services/EavGovernanceGuard.ts
  - src/core/schema/TypeSpecBidirectionalCodec.ts
  - src/presentation/http/routes/KeyIssuanceRoutes.ts
tests:
  - tests/unit/key-issuance-and-governance.test.ts
  - tests/unit/typespec-bidirectional-codec.test.ts
  - tests/unit/workflow-framework-eav.test.ts
---

# 키 설계 가이드 & 키 발급 시스템 구성 가이드

4대 논리 원형 워크플로우에서 **“어느 경계에서 어떤 성격의 키를 발급하고, 무엇을 키에 넣지 말아야 하는가”**가 무너지면 원자의 독립성과 원장의 불변성이 동시에 훼손된다. 이 문서는 **Bun Graph DB**의 도메인 거버넌스([KeyDesignGovernance.ts](../../src/domain/services/KeyDesignGovernance.ts))와 Typed EAV 기반 키 발급 엔진([KeyIssuanceService.ts](../../src/application/services/KeyIssuanceService.ts))의 설계 원칙, 규칙, 아키텍처, API 운영 절차를 정의한다.

관련 전체 워크플로우 이론 및 시퀀스 원장 체계는 [SEQUENCE_LEDGER_AND_WORKFLOW_FRAMEWORK.md](./SEQUENCE_LEDGER_AND_WORKFLOW_FRAMEWORK.md)를 참고한다.

---

## 1. 키 설계 핵심 원칙: 4대 키 축 분리

내부 참조, 사람이 읽는 채번, 정렬 순서, 내용 무결성을 하나의 문자열 ID에 섞지 않고 아래 4개 축으로 엄격히 분리한다.

| 키 축 | 목적 | 예시 | 핵심 규칙 |
| --- | --- | --- | --- |
| **1. 대리 키 (Surrogate Key)** | DB 내부 조인·그래프 엣지 연결 | `nodeId`, `UUID v4` (`issuance_id`) | 비즈니스 의미 **0%**, 생성 후 영구 불변 |
| **2. 업무 채번 키 (Business / Lineage Key)** | 사람이 인용하고 계약·증적에 남기는 식별자 | `CHAR-0001`, `DOC-2026-0001` | **계보(`lineage_id`)**와 **판본(`revision_no`)**을 반드시 분리 |
| **3. 위상·순서 키 (Positional Key)** | 편성 계층 내부의 순서·슬롯 배치 | `slot_id`, ASCII `LexoRank` (`0\|hzzzzz:`) | **편성 계층 전용** — 원자/기준 키에 절대 침투 금지 |
| **4. 내용 무결성 키 (Digest / Seal Key)** | 봉인 이후 내용 변조 검증 | `content_sha256`, `snapshot_sha256` | 내용에서 파생되는 결정적 해시, 수동 입력 금지 |

---

## 2. 5대 논리 원형별 키 설계 매트릭스

| 원형 | 채번 부여 경계 | 권장 키 구조 | 금지 포함 요소 | 변경 시 동작 |
| --- | --- | --- | --- | --- |
| **기준 (`REFERENCE_MASTER`)** | 표준 마스터 승인/등록 시 | `prefix` + 글로벌 순번 (예: `REF-0001`, `GLOBAL` 범위) | 연도·월(`YEARLY`/`MONTHLY`), 프로젝트·회차 | `master_code` 유지, 개정 시 `revision_no + 1` |
| **전단 편성 (`UPSTREAM_ARRANGEMENT`)** | 기획·청사진 단위 개설 시 | `PLAN-2026-0001` + 내부 임시 `item_id` + `rank_key` | 확정 원자 번호(실체화 전) | 항목 이동·삭제 자유, 정식 원자 채번 소모 없음 |
| **원자 (`ATOMIC`)** | 분화 실체화(제작/집행 투입) 시 | 위치 독립 불변 `lineage_id` (예: `DOC-2026-0001`) + `revision_no` | `EP`, `SCENE`, `SLOT`, `SEQ`, `ORD`, `POS`, `TRACK`, `RANK`, `TIME`, `TS` | 시퀀스 위치 이동 시 무변경, 내용 수정 시만 판본 승격 |
| **후단 편성 (`DOWNSTREAM_ARRANGEMENT`)** | 조립·편집·결재 대안 브랜치 개설 시 | `workspace_code` (`WS-2026-0001`) + `slot_id` + `LexoRank` | 절대 시각, 절대 순번 (`1, 2, 3...`) | 슬롯 이동 시 `rank_key`만 재계산 |
| **원장 (`LEDGER`)** | 단계 핸드오프·대외 확정 시 | 확정 원장 번호 (예: `SEQ-2026-0001`, `GAPLESS_STRICT`) + `snapshot_sha256` | 가변 상태 참조, 덮어쓰기 버전 | **Append-only** — 정정은 차분 환류 후 신규 원장 채번 |

---

## 3. 키 설계 5대 안티패턴 & 자동 차단 규칙

1. **위치 오염 키 (예: `EP01-S03-C005`)**: 원자를 다른 씬/슬롯으로 이동하는 순간 키와 위치가 어긋난다.
   - `KeyDesignGovernance`는 `ATOMIC` 원형에서 `EP`, `SCENE`, `SLOT`, `SEQ`, `ORD`, `POS`, `TRACK`, `RANK`, `TIME`, `TS` 접두사/세그먼트를 발견하면 `ATOMIC_POSITIONAL_KEY_POLLUTION` 오류로 차단한다.
2. **기준 원형의 시간 종속 키 (예: `CHAR-202604-0001`)**: 시간·회차 바깥에 있어야 할 마스터 기준에 연·월 리셋을 걸면 범용성이 깨진다.
   - `REFERENCE_MASTER` 원형에 `YEARLY`/`MONTHLY` 스코프나 리셋 정책을 지정하면 `MASTER_TEMPORAL_KEY_POLLUTION` 오류로 차단한다.
3. **삭제 후 번호 재사용 (Number Reuse)**: 기존 번호를 지우고 새 엔티티에 재발급하면 감사 원장·외부 인용·계보가 오염된다.
   - `EavGovernanceGuard` ([EavGovernanceGuard.ts](../../src/application/services/EavGovernanceGuard.ts))는 `key_issuance_ledger`의 삭제를 전면 차단하고, `key_counters.next_value`의 역행(감소)을 금지한다.
4. **판본을 새 계보 채번으로 발급**: 같은 문서의 개정을 별개 `lineage_id`로 따면 개정 이력이 단절된다 → `(lineage_id, revision_no)` 복합 모델을 사용한다.
5. **기획(전단 편성) 단계 조기 채번**: 아이디어 단계부터 정식 원자 번호를 할당하면 대량 결번이 발생한다 → `materializePlanItem` 경계에서 발급한다.

---

## 4. 키 발급 시스템 구성 아키텍처 (Typed EAV 기반 5대 요소)

`KeyIssuanceBlueprint` ([KeyIssuanceBlueprint.ts](../../src/application/blueprints/KeyIssuanceBlueprint.ts))는 아래 3개 EAV 테이블을 초기화하며, Node 26 SQLite · 브라우저 WASM · Cloudflare Durable Objects에서 동일하게 동작한다.

| 테이블 | 역할 | 주요 필드 & 불변식 |
| --- | --- | --- |
| `key_rules` | **규칙 레지스트리 (SSOT)** | `rule_code`, `archetype`, `prefix`, `scope`, `padding_width`, `reset_policy`, `gap_policy`, `check_digit`, `separator`, `id_pattern`, `target_table`, `target_column`, `linked_spec_code` |
| `key_counters` | **원자적 시퀀스 할당기** | `counter_key` (`<rule_code>::<scope_bucket>`), `next_value` (단조 비감소 강제), `last_issued_key` |
| `key_issuance_ledger` | **Append-Only 발급 감사 원장** | `issuance_id`, `issued_key`, `status` (`RESERVED` → `COMMITTED` \| `VOIDED`), `idempotency_key`, `expires_at`, `void_reason` |

### 4.1 핵심 동작 메커니즘
- **직렬화 락 (`counterLocks`)**: 동일 `${ruleCode}::${scopeBucket}` 버킷의 동시 `allocateKey`/`reserveKey` 요청을 비동기 뮤텍스로 직렬화해 중복 발급을 원천 차단한다.
- **멱등성 보장 (`idempotencyKey`)**: 동일 `(ruleCode, idempotencyKey)`로 재요청 시 새 번호를 소모하지 않고 기존 레코드(`idempotentReplay: true`)를 반환한다. 단, 이미 `VOIDED`된 키의 재부활 시도는 `409 Conflict`로 거부한다.
- **2단계 예약 수명주기 (`reserveKey` → `commitReservation` / `voidKey`)**:
  - `reserveKey`: `RESERVED` 상태로 TTL(`expiresAt`)과 함께 선점.
  - `commitReservation`: 대상 엔티티 생성 완료 시 `COMMITTED`로 확정 (TTL 초과 시 자동 `VOIDED` 전환).
  - `voidKey`: 취소 시 `VOIDED`로 전환하고 카운터는 절대 되돌리지 않아 결번 감사가 가능하다.
- **검증기 (`verifyKey`) & Mod-36 체크 디지트**: 규칙 정규식 매칭, 선택적 `MOD36` 체크 디지트 검증, `ATOMIC` 위치 토큰 오염 검사, 원장 `VOIDED` 여부를 단일 호출로 판정한다.

---

## 5. 결번 정책(`Gap Policy`) & 배포 환경별 전략

| 정책 | 동작 | 권장 원형 | 주의사항 |
| --- | --- | --- | --- |
| **`GAP_ALLOWED` (기본 권장)** | 카운터 증가 후 트랜잭션 취소 시 `VOIDED`로 남기고 결번 허용 | 기준, 전단·후단 편성, 원자, 일반 원장 | 락 경합 최소화 및 최고 동시성 |
| **`GAPLESS_STRICT` (엄격 무결번)** | 최종 확정 커밋 직전의 직렬화 경계에서만 채번 | 법정 세무/회계 원장, 감사 필수 최종 원장 | 작성 중에는 대리 키만 사용하고 확정 순간에만 호출 (`LEDGER` 이외 원형에서는 경고 `GAPLESS_ON_NON_LEDGER` 발생) |

- **단일 SQLite / 로컬 서버**: 프로세스 내 버킷 뮤텍스 + `EavGovernanceGuard` 단조 카운터 강제.
- **브라우저 WASM / 오프라인 퍼스트**: 오프라인 작성 중에는 임시 대리 키(`nodeId`/UUID)로 편집하고, 온라인 동기화 또는 분화 실체화 시점에 중앙 규칙으로 정식 채번 승격.
- **분산 / Cloudflare DO**: 단일 Durable Object 인스턴스에 버킷별 카운터를 귀속하거나 Hi-Lo 세그먼트 임대 방식으로 확장.

---

## 6. TypeSpec (`.tsp`) `@keyRule` 양방향 레퍼런스

`TypeSpecBidirectionalCodec` ([TypeSpecBidirectionalCodec.ts](../../src/core/schema/TypeSpecBidirectionalCodec.ts))는 `@workflowSpec` 또는 `@eavTable` 모델 위, 혹은 독립 모델에 `@keyRule(...)` 데코레이터를 선언해 스키마와 채번 정책을 하나의 `.tsp` 파일로 관리한다.

### 문법

```typespec
@keyRule(ruleCode, archetype, prefix, scope, paddingWidth?, resetPolicy?, gapPolicy?, checkDigit?, targetColumn?)
```

- `@eavTable`과 함께 쓰면 `targetTable`이 자동 연결되고, `@workflowSpec`과 함께 쓰면 `linkedSpecCode`가 자동 연결된다.

### 예시 (`.tsp` → `importTypeSpec` → `exportTypeSpec`)

```typespec
@doc("문서관리 ERP 통합 스키마 및 채번 규칙")
namespace DocErp.KeyedV1;

@doc("부서 마스터 (기준 원형)")
@eavTable("erp_departments", "부서 마스터")
@keyRule("ERP_DEPT", "REFERENCE_MASTER", "DEPT", "GLOBAL", 3, "NEVER", "GAP_ALLOWED", "NONE", "dept_code")
model ErpDepartmentsTable {
  @columnRole("slug")
  dept_code: string;
}

@doc("전사 단위 문서 (원자 원형)")
@eavTable("erp_documents", "개별 문서")
@keyRule("ERP_DOC", "ATOMIC", "DOC", "YEARLY", 4, "YEARLY", "GAP_ALLOWED", "NONE", "doc_code")
model ErpDocumentsTable {
  @columnRole("slug")
  doc_code: string;
}

@doc("확정 배포 원장 (원장 원형)")
@workflowSpec("WF_DIST_LEDGER", "LEDGER", "배포 승인 시", "^DIST-[0-9]{4}-[0-9]{4}-[0-9A-Z]$", [], "Append-only", "doc-erp", null)
@keyRule("ERP_DIST", "LEDGER", "DIST", "YEARLY", 4, "YEARLY", "GAPLESS_STRICT", "MOD36")
model DistLedgerSpec {}
```

---

## 7. 운영 인터페이스: SDK · REST · MCP · Studio UI

### 7.1 Headless SDK (`db.keyIssuance` & `db.workflowFramework`)

```ts
await db.keyIssuance.registerRule({
  ruleCode: 'ERP_DOC',
  archetype: 'ATOMIC',
  prefix: 'DOC',
  scope: 'YEARLY',
  paddingWidth: 4,
  resetPolicy: 'YEARLY',
  gapPolicy: 'GAP_ALLOWED',
  targetTable: 'erp_documents',
  targetColumn: 'doc_code',
})

// 1) 직접 발급 (멱등키 지원)
const issued = await db.keyIssuance.allocateKey({
  ruleCode: 'ERP_DOC',
  idempotencyKey: 'req-doc-create-001',
})

// 2) 워크플로우 분화 실체화 시 자동 채번 (lineageId 생략 가능)
await db.workflowFramework.materializePlanItem({
  itemId,
  keyRuleCode: 'ERP_DOC',
})
```

### 7.2 REST 엔드포인트 ([KeyIssuanceRoutes.ts](../../src/presentation/http/routes/KeyIssuanceRoutes.ts))

| 메서드 & 경로 | 역할 |
| --- | --- |
| `GET /api/keys/rules` | 등록된 키 규칙 조회 (`?archetype=&targetTable=`) |
| `POST /api/keys/rules` | 키 규칙 등록/비구조적 메타 수정 |
| `POST /api/keys/allocate` | 즉시 키 발급 (`COMMITTED`) + `idempotencyKey` 재생 |
| `POST /api/keys/reserve` | TTL 예약 발급 (`RESERVED`) |
| `POST /api/keys/commit` | 예약 확정 (`RESERVED` → `COMMITTED`) |
| `POST /api/keys/void` | 예약 폐기 (`RESERVED` → `VOIDED`, 결번 기록) |
| `POST /api/keys/verify` | 포맷·Mod36·원형 위생·원장 상태 검증 |
| `GET /api/keys/ledger` | Append-only 발급 원장 조회 (`?ruleCode=&status=&limit=`) |
| `GET /api/keys/stats` | 총 발급량·상태별 건수·결번률(`gapRate`)·카운터 조회 |

### 7.3 MCP 도구 (8종)

`key-register-rule`, `key-list-rules`, `key-allocate`, `key-reserve`, `key-commit`, `key-void`, `key-verify`, `key-ledger`

### 7.4 Studio UI 자동 채번

테이블의 컬럼(`targetColumn` 일치 또는 `slug` 역할 컬럼)에 `key_rules`가 바인딩되어 있으면 **빠른 입력(Quick Capture)** 대화상자에 **`자동 채번`** 버튼이 자동 표시된다. 클릭 시 `POST /api/keys/allocate`를 호출해 포맷 규칙과 일치하는 새 번호를 즉시 채우고 폼 유효성 검증을 통과시킨다.
