---
docType: guide
sourceLocale: ko
canonical: true
lastVerified: "2026-12-04"
owner: "Bun Graph DB maintainers"
sources:
  - src/application/services/SequenceLedgerService.ts
  - src/application/services/WorkflowFrameworkService.ts
  - src/application/services/EavGovernanceGuard.ts
  - src/domain/services/LexoRank.ts
  - src/domain/services/WorkflowArchetypeGrammar.ts
  - src/domain/services/KeyDesignGovernance.ts
  - src/application/services/KeyIssuanceService.ts
  - src/core/schema/TypeSpecBidirectionalCodec.ts
  - src/application/blueprints/SequenceLedgerBlueprint.ts
  - src/application/blueprints/WorkflowFrameworkBlueprint.ts
  - src/application/services/McpToolRegistry.ts
tests:
  - tests/unit/sequence-ledger-eav.test.ts
  - tests/unit/workflow-framework-eav.test.ts
  - tests/unit/typespec-bidirectional-codec.test.ts
  - tests/integration/workflow-operational-live.test.ts
---

# 불변 채번 시퀀스 원장 · 4단계 워크플로우 프레임워크 · TypeSpec 양방향 가이드

이 문서는 **Bun Graph DB**의 Typed EAV 그래프 엔진 위에 구축된 다음 세 가지 핵심 역량의 구조·규격·API·운영 절차를 정리한다.

1. **Tier 0–3 불변 채번 시퀀스 원장(Sequence Ledger)**
2. **4단계 워크플로우 아키텍처 프레임워크(4-Stage Workflow Framework)**
3. **양방향 TypeSpec(`.tsp`) 스키마 빌드 & 역출력 규격(`TypeSpecBidirectionalCodec`)**

---

## 1. Tier 0–3 시퀀스 원장 아키텍처

식별 채번의 불변성과 시퀀스 편집의 유연성을 동시에 보장하기 위해 저장 계층을 4계층(10개 통합 EAV 테이블)으로 분리한다.

| 계층 | EAV 테이블 | 채번·식별 키 | 시간·순서 저장 방식 | 변경·삭제 정책 |
| --- | --- | --- | --- | --- |
| **Tier 0 · 헌법** | `artifact_type_defs` | `type_code` | `is_temporal` 선언만 보유 | 하위 인스턴스 존재 시 스키마 파괴 변경(`type_code`, `category`, `is_temporal`, `payload_schema`) 차단 |
| **Tier 1 · 원자 산출물** | `atomic_artifacts` | `lineage_id` + `revision_no` | 내재 길이(`intrinsic_duration_ms`)만 보유, 순서·절대 시각 컬럼 없음 | `SEALED` 전환 후 내용 불변, 수정 필요 시 신규 리비전 발행 (`createArtifactRevision`) |
| **Tier 2 · 가변 편성** | `sequence_workspaces`, `placement_slots`, `slot_attachments` | `workspace_code`, `slot_id`, `attachment_id` | ASCII `LexoRank` (`rank_key`) + 상대 여백(`pre_gap_ms`, `offset_ms`) | 단일 슬롯 삽입/이동(`insertSlot`, `moveSlot`) 시 원자 산출물 무변경 |
| **Tier 3 · 확정 원장** | `assembly_snapshots` | `assembly_no` (`^SEQ-[0-9]{4}-[0-9]{4,8}$`) | 적분 완료된 `resolved_start_ms`, `resolved_end_ms` 및 `snapshot_sha256` 동결 | Append-only(수정/삭제 전면 차단); 롤백은 `restoreSnapshotToWorkspace` 후 신규 판본 커밋 |

### 핵심 불변식 및 이중 방어 (`EavGovernanceGuard`)

- **서비스 계층(`SequenceLedgerService`, `WorkflowFrameworkService`) + 원시 EAV 계층(`UpdateNodeUseCase`, `CreateRelationUseCase`, `HeadlessGraphDb.deleteNode`)** 양쪽에서 거버넌스 불변식을 강제한다.
- **ASCII `LexoRank` ([LexoRank.ts](../../src/domain/services/LexoRank.ts))**: 고정 알파벳 `0-9A-Za-z` 기반 중간값 생성(`generateRankBetween`), 로케일 왜곡 원천 차단.
- **실시간 타임라인 적분(`resolveTimeline`)**: 절대 시각을 DB 컬럼에 저장하지 않고 `pre_gap_ms`와 `effective_duration_ms`(또는 `intrinsic_duration_ms`)를 누적 합산하며 `START`/`END` 앵커 부속물 좌표를 동적으로 계산한다.

---

## 2. 4단계 워크플로우 아키텍처 프레임워크

### 2.1 1단계: 3문항 원형 판별 트리 (`workflow-triage-deliverable`)

현업 문서·파일명 대신 3개의 존재론적 질문으로 대상을 5대 논리 원형에 배정하고, 복수 역할이 섞인 복합 문서는 분리 권고안을 산출한다.

1. 시간과 개별 워크플로우 바깥에서 반복 참조되는 불변 기준인가? → `REFERENCE_MASTER` (기준 원형)
2. 변경 불가능한 과거 사실이나 단계 간 확정 합의를 박제한 증적인가? → `LEDGER` (원장 원형)
3. 실질 내용물을 담는가, 아니면 배치·순서·시간 구조만 정의하는가?
   - 내용물 보유 → `ATOMIC` (원자 원형)
   - 실체화 이전 기획·예산 편성 → `UPSTREAM_ARRANGEMENT` (전단 편성 원형)
   - 실체화 이후 시퀀스·공정 배치 → `DOWNSTREAM_ARRANGEMENT` (후단 편성 원형)

### 2.2 2·4단계: 5대 논리 원형 매트릭스 & 5열 워크시트

모든 도메인 객체는 `workflow_archetype_specs` 테이블에 **원형(`archetype`), 채번 경계(`numbering_boundary`), ID 정규식(`id_pattern`), 상류 참조(`upstream_ref_specs`), 격리 규칙(`isolation_policy`)** 5열 규격으로 등록된다. 기본 제공 도메인 프리셋으로 `video-production`, `erp-procurement` 템플릿(`workflow-apply-template`)을 지원한다.

### 2.3 3단계: 5대 정방향 파생 & 3대 금지 역참조

- **허용된 5대 정방향 파생**:
  1. `REFERENCE_BINDING` (`REFERENCE_MASTER → UPSTREAM_ARRANGEMENT | ATOMIC | DOWNSTREAM_ARRANGEMENT`)
  2. `MATERIALIZE_TO_ATOMIC` (`UPSTREAM_ARRANGEMENT → ATOMIC`)
  3. `TOPOLOGICAL_ASSEMBLY` (`ATOMIC + REFERENCE_MASTER → DOWNSTREAM_ARRANGEMENT`)
  4. `INTEGRATE_AND_SEAL` (`DOWNSTREAM_ARRANGEMENT → LEDGER`)
  5. `DELTA_FEEDBACK` (`LEDGER(sealed) → REFERENCE_MASTER` 개정 루프)
- **차단되는 3대 역방향 참조**:
  - `FORBIDDEN_ATOMIC_TO_DOWNSTREAM`: 원자 산출물이 배치 슬롯·워크스페이스나 `order_index`/`resolved_start_ms` 같은 위치 필드를 소유·참조할 수 없다.
  - `FORBIDDEN_MASTER_TO_EVENT`: 기준 원형이 개별 편성안·원장 이벤트를 직접 가리킬 수 없다.
  - `FORBIDDEN_LEDGER_TO_MUTABLE`: 확정 원장이 가변 전단 편성안이나 미봉인(Unsealed) 대상을 직접 참조할 수 없다.

---

## 3. 양방향 TypeSpec(`.tsp`) 스키마 빌드 & 역출력 규격

`TypeSpecBidirectionalCodec` ([TypeSpecBidirectionalCodec.ts](../../src/core/schema/TypeSpecBidirectionalCodec.ts))은 외부 `@typespec/compiler` 런타임이나 `node:*` 의존성 없이 **Node 26, 브라우저 WASM, Cloudflare Durable Objects 모두에서 동작하는 제로-의존 양방향 코덱**이다.

### 3.1 지원 문법 및 데코레이터 레퍼런스

| 구분 | 문법 / 데코레이터 | 매핑 대상 & 설명 |
| --- | --- | --- |
| 네임스페이스·열거형 | `namespace Foo.Bar;`, `enum Name { A: "a", B }` | 번들 `namespace` 및 JSON Schema `enum` 제약으로 컴파일 |
| 기본 타입·유니온 | `string`, `int32`, `float64`, `boolean`, `utcDateTime`, `plainDate`, `url`, `Record<unknown>`, `T[]`, `T \| null`, `"A" \| "B"` | JSON Schema Draft 2020-12 (`['string','null']` 포함) 및 EAV `attribute_types`로 매핑 |
| 표준 제약 데코레이터 | `@doc(...)`, `@pattern(...)`, `@minValue(n)`, `@maxValue(n)`, `@minValueExclusive(n)`, `@maxValueExclusive(n)`, `@minLength(n)`, `@maxLength(n)`, `@minItems(n)`, `@maxItems(n)`, `@format("email"\|"uuid"\|"uri")` | Tier 0 `payload_schema` 검증 및 EAV `typeIdentifier` (`email`/`uuid`/`url`/`date`/`datetime`) 반영 |
| `@workflowSpec` | `@workflowSpec(specCode, archetype, numberingBoundary, idPattern, upstreamRefSpecs, isolationPolicy, domainProfile?, linkedTypeCode?)` | Stage 4 `workflow_archetype_specs` 행 생성. `ATOMIC` 원형 모델에 위치 필드(`order_index`, `slot_id`, `workspace_id`, `rank_key`, `resolved_start_ms`, `resolved_end_ms`, `sequence_no`, `track_code`)가 포함되면 `ATOMIC_POSITION_POLLUTION` 오류 발생 |
| `@keyRule` | `@keyRule(ruleCode, archetype, prefix, scope, paddingWidth?, resetPolicy?, gapPolicy?, checkDigit?, targetColumn?)` | [KeyDesignGovernance](../../src/domain/services/KeyDesignGovernance.ts) & `key_rules` SSOT 등록. `ATOMIC` 위치 접두사 오염(`ATOMIC_POSITIONAL_KEY_POLLUTION`) 및 `REFERENCE_MASTER` 시간 축 오염(`MASTER_TEMPORAL_KEY_POLLUTION`) 차단. 상세 규격은 [KEY_DESIGN_AND_ISSUANCE_GUIDE.md](./KEY_DESIGN_AND_ISSUANCE_GUIDE.md) 참고 |
| `@artifactType` | `@artifactType(typeCode, category, isTemporal?)`, `@openModel` | Tier 0 `artifact_type_defs` 등록 및 모델 필드를 `payload_schema`로 컴파일 (`@openModel` 미지정 시 `additionalProperties: false`) |
| `@eavTable` & 컬럼 | `@eavTable(identifier, description?)`, `@columnRole(role)`, `@fk(targetTable, cardinality?, onDelete?, relationType?)`, `@searchable`, `@facetable`, `@filterable`, `@sortable`, `@hidden` | 일반 EAV 테이블(`IaTableSpec`) 및 `ColumnConfig` 생성. **규칙**: `@eavTable` 컬럼명은 EAV 식별자 규칙 `^[a-z][a-z0-9_]*$`(소문자 snake_case)을 준수해야 한다 |

### 3.2 완전한 `.tsp` 작성 예시 및 양방향 왕복 코드

```typespec
@doc("Studio Animation & Production EAV Schema")
namespace StudioPipeline.V1;

@doc("Character Reference Master Sheet")
@workflowSpec("WF_CHAR_MASTER", "REFERENCE_MASTER", "On master registration", "^CHAR-[0-9]{4}$", [], "Immutable once APPROVED", "studio-v1", "CHAR_SPEC")
@artifactType("CHAR_SPEC", "PRIMARY", false)
model CharacterMasterSpec {
  @pattern("^CHAR-[0-9]{4}$")
  characterCode: string;

  @minLength(1)
  @maxLength(64)
  displayName: string;

  paletteHex?: string | null = null;
}

@doc("Sequence Plan (Pre-Materialization)")
@workflowSpec("WF_BEAT_PLAN", "UPSTREAM_ARRANGEMENT", "On plan open", "^EP[0-9]{2}-PLAN$", ["WF_CHAR_MASTER"], "Editable budget and order", "studio-v1", null)
model BeatPlanSpec {}

@doc("Atomic Shot Spec")
@workflowSpec("WF_SHOT_ATOMIC", "ATOMIC", "On materialization", "^SHOT-[0-9]{4}$", ["WF_BEAT_PLAN", "WF_CHAR_MASTER"], "Position-free; SEALED immutable", "studio-v1", "SHOT_SPEC")
@artifactType("SHOT_SPEC", "PRIMARY", true)
model ShotAtomicSpec {
  @minLength(1)
  dialogue: string;

  @minValue(0)
  @maxValue(100)
  energyScore: int32 = 50;

  lightingMode: "DAY" | "NIGHT" | null;
}

@workflowSpec("WF_EDIT_WS", "DOWNSTREAM_ARRANGEMENT", "On workspace open", "^WS-[A-Z0-9-]+$", ["WF_SHOT_ATOMIC", "WF_CHAR_MASTER"], "LexoRank + pre_gap_ms only", "studio-v1", null)
model EditWorkspaceSpec {}

@workflowSpec("WF_ASSEMBLY_LEDGER", "LEDGER", "On snapshot commit", "^SEQ-[0-9]{4}-[0-9]{4,8}$", ["WF_EDIT_WS"], "Append-only freeze", "studio-v1", null)
model AssemblyLedgerSpec {}

@eavTable("studio_directors", "Directors Registry")
model StudioDirectorsTable {
  @format("email")
  @searchable
  email: string;
}

@eavTable("production_assets", "Production Assets Linked to Directors")
model ProductionAssetsTable {
  @columnRole("slug")
  @sortable
  asset_code: string;

  @columnRole("reference")
  @fk("studio_directors", "N:1", "restrict", "directedBy")
  director_id: string;
}
```

```ts
import { createHeadlessGraphDb } from 'bun-graph-db/core'
import { Database } from 'bun-graph-db'

const db = await createHeadlessGraphDb({ database: new Database('./data/studio.sqlite') })

// 1) .tsp -> DB 스키마 빌드 (Tier 0 + Stage 4 + 일반 EAV FK 테이블)
const imported = await db.workflowFramework.importTypeSpec(tspSource, {
  validateDesign: true,
})

// 2) 라이브 DB 스키마 -> 정규화된 .tsp 역출력 (TSP -> EAV -> TSP 무손실 동치)
const exported = await db.workflowFramework.exportTypeSpec({
  namespace: 'StudioPipeline.V1',
  domainProfile: 'studio-v1',
})
```

---

## 4. MCP 도구 레퍼런스 (25종)

| 그룹 | 도구명 | 액션 | 설명 |
| --- | --- | --- | --- |
| **Sequence Ledger (13종)** | `sequence-ensure-schema` | `write` | Tier 0–3 6개 EAV 테이블 및 타입 초기화 |
| | `sequence-define-type` | `write` | Tier 0 `artifact_type_defs` JSON Schema 등록 |
| | `sequence-create-artifact` | `write` | Tier 1 위치 독립 원자 산출물(`DRAFT`) 생성 |
| | `sequence-seal-artifact` | `write` | Tier 1 원자 산출물을 불변 `SEALED` 상태로 동결 |
| | `sequence-create-revision` | `write` | 동일 `lineage_id`의 후속 `revision_no` 행 발행 |
| | `sequence-create-workspace` | `write` | Tier 2 가변 편집 작업공간 개설 |
| | `sequence-insert-slot` | `write` | `LexoRank` 기반 슬롯 삽입 (단일 행 쓰기) |
| | `sequence-move-slot` | `write` | 단일 슬롯의 `rank_key`만 갱신해 순서 재편집 |
| | `sequence-attach-slot` | `write` | 슬롯 시작/종료(`START`/`END`) 기준 상대 `offset_ms` 앵커 연결 |
| | `sequence-resolve-timeline` | `read` | 실시간 윈도우 적분으로 절대 시작/종료 시각 계산 |
| | `sequence-commit-snapshot` | `write` | Tier 3 `SEQ-YYYY-NNNN` 스냅샷 확정 및 해시 동결 |
| | `sequence-diff-boundaries` | `read` | 두 확정 스냅샷 간 컷 경계 해시·이동/추가/삭제 비교 |
| | `sequence-restore-snapshot` | `write` | 과거 확정 스냅샷을 새 작업공간으로 비파괴 복원 |
| **Workflow Framework (12종)** | `workflow-triage-deliverable` | `read` | Stage 1: 3문항 원형 판별 및 복합 문서 분리안 계산 |
| | `workflow-apply-template` | `write` | Stage 2 & 4: `video-production` / `erp-procurement` 템플릿 일괄 적용 |
| | `workflow-validate-design` | `read` | Stage 3 & 4: 워크시트·원자 산출물 오염·역참조 무결성 감사 |
| | `workflow-register-spec` | `write` | Stage 4: 5열 아키타입 워크시트 행 직접 등록 |
| | `workflow-create-master` | `write` | `REFERENCE_MASTER` 기준 원형 초안(`DRAFT`) 생성 |
| | `workflow-approve-master` | `write` | 기준 원형을 불변 `APPROVED` 상태로 확정 |
| | `workflow-create-plan` | `write` | `UPSTREAM_ARRANGEMENT` 기획안 및 시간/예산 총량 생성 |
| | `workflow-add-plan-item` | `write` | 기획안 내 구상 항목(`CONCEPT`/`READY`) 추가 |
| | `workflow-reorder-plan-item` | `write` | 실체화 이전 기획 항목 `LexoRank` 순서 변경 |
| | `workflow-materialize-item` | `write` | 파생 #2: 구상 항목을 불변 계보 `ATOMIC` 산출물로 실체화 |
| | `workflow-import-tsp` | `write` | `.tsp` 입력 → Tier 0/Stage 4/EAV/KeyRule 스키마 빌드 (`dryRun` 지원) |
| | `workflow-export-tsp` | `read` | 라이브 DB 스키마 → 정규 `.tsp` 역출력 |
| **Key Issuance (8종)** | `key-register-rule` ~ `key-ledger` | `read`/`write` | 규칙 등록·원자적 발급·예약/확정/폐기·포맷/원형 검증·감사 원장 조회 (상세: [KEY_DESIGN_AND_ISSUANCE_GUIDE.md](./KEY_DESIGN_AND_ISSUANCE_GUIDE.md)) |

---

## 5. 실 운영 배포·검증 런북

1. **CLI로 파일 SQLite DB 초기화**:
   ```bash
   node dist/cli/index.js init --database-path ./data/workflow.sqlite --preset workflow-framework --json
   ```
2. **Bearer RBAC 포함 통합 서버 기동** (`BUN_GRAPH_DB_AUTH_REQUIRED=true` 환경에서는 32자 이상 `BUN_GRAPH_DB_INTERNAL_BRIDGE_TOKEN` 필수):
   ```bash
   export NODE_ENV=production
   export BUN_GRAPH_DB_AUTH_REQUIRED=true
   export BUN_GRAPH_DB_INTERNAL_BRIDGE_TOKEN="replace-with-32-plus-char-internal-bridge-secret"
   export BUN_GRAPH_DB_ACCESS_TOKENS='{"reader-tok":{"role":"reader","tableIds":["*"]},"writer-tok":{"role":"writer","tableIds":["*"]},"admin-tok":{"role":"admin","tableIds":["*"]}}'
   node dist/cli/index.js serve --port 4141 --database-path ./data/workflow.sqlite
   ```
3. **실 운영 점검 항목**:
   - `GET /health` → `200`, 무인증 `POST /mcp` → `401`, `reader` 토큰으로 `workflow-import-tsp` 호출 → `403`, `writer`/`admin` 토큰 → `200`
   - `POST /mcp` (`workflow-import-tsp` → `workflow-validate-design` → `workflow-create-master` → `workflow-approve-master` → `workflow-create-plan` → `workflow-materialize-item` → `sequence-create-workspace` → `sequence-insert-slot` → `sequence-commit-snapshot` → `workflow-export-tsp`)
   - 프로세스 재기동 후 동일 SQLite 파일에서 `sequence-resolve-timeline` 및 `workflow-export-tsp` 결과 동일성, `GET /metrics` & `GET /api/audit-log`(admin) 확인
   - 주기적 Git 친화적 백업: `node dist/cli/index.js backup --database-path ./data/workflow.sqlite --dir ./backups/jsonl`

자세한 실 운영 검증 시나리오는 [workflow-operational-live.test.ts](../../tests/integration/workflow-operational-live.test.ts)와 [OPERATIONS_GUIDE.md](./OPERATIONS_GUIDE.md)를 참고한다.
