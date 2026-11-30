---
title: Project Documentation Guide
type: engineering-spec
---

# [[DocumentationGuide]]

> 아래 `ttsc-doc:guidebook` 시작/종료 마커 바깥의 프로젝트 배경·도메인 규칙은 자유롭게 편집할 수 있으며, 마커 안쪽 규격은 `.ttsc-doc.json` 기준으로 `ttsc-doc sync`가 자동 동기화합니다.

<!-- ttsc-doc:guidebook:start -->

## 1. 활성 문서 아키텍처 및 레이어 규약 (`.ttsc-doc.json` SSOT)

- **활성 `docProfile`**: `4-layer`
- **활성 코드/의도 프리셋**: `builtin:default`
- **가이드북 동기화 대상**: `managed/DOCUMENTATION-GUIDE.md` (`ttsc-doc sync` 자동 갱신 / `sync --check` 드리프트 검증)

```text
managed/
├─ README.md / 가이드북      ← [Layer 0] 목차 허브 · 문서 규약 정본
├─ design/            ← [intent] Narrative Intent & Design
├─ specs/             ← [structured-spec] Structured Specifications
├─ engineering/       ← [implementation] Engineering & Operations
├─ reference/         ← [archive] Reference Archive
└─ examples/          ← [archive] Examples & Samples
```

| 레이어 ID | 경로 | 역할 (`role`) | 소유하는 정보 (SSOT) | 자동 검증 · 제외 규칙 |
| :--- | :--- | :--- | :--- | :--- |
| **`design`** | `managed/design/` | `intent` | 기획 목적, 도메인 원칙, UX 의도와 경량 REQ-* 요구사항 소유 | 구현 세부 금지 패턴 5개(`TTSC-DOC-LAYER-HYGIENE`) |
| **`specs`** | `managed/specs/` | `structured-spec` | 헤딩 직후 yaml meta 기반 정형 계약·불변 ID·코드 바인딩 소유 | 구현 세부 금지 패턴 5개(`TTSC-DOC-LAYER-HYGIENE`), `yaml meta` 필수(`TTSC-DOC-SECTION-META-REQUIRED`) |
| **`engineering`** | `managed/engineering/` | `implementation` | 시스템 모듈 구조, API 계약, 런타임·DB·배포 및 검증 절차 기록 | 별도 제한 없음 |
| **`reference`** | `managed/reference/` | `archive` | 과거 계약, 마일스톤 기록, 은퇴한 명세의 참조 보관 | `unusedDocuments` 제외 |
| **`examples`** | `managed/examples/` | `archive` | 산출물 샘플 및 참조용 작성 예제 보관 | `unusedDocuments` 제외 |

### 레이어 분류 기준 (어디에 작성하는가)

- **design (`managed/design/`)**: 원칙·사용자 흐름·협업 경계를 서술형으로 설명할 때
- **specs (`managed/specs/`)**: 반복 스키마(schema=...)·상태/속성 집계·코드 바인딩이 필요할 때
- **engineering (`managed/engineering/`)**: 구현 아키텍처, 파일/모듈 매핑, 빌드·운영 절차를 다룰 때
- **reference (`managed/reference/`)**: 활성 개발에서 은퇴했으나 이력 보존이 필요한 문서 보관 시
- **examples (`managed/examples/`)**: 참조 샘플이나 작성 예시를 둘 때

## 2. 단일 문서 4단 골격 및 `yaml meta` 규약

1. **YAML Frontmatter + `# [[Checkpoint]]`**: 모든 관리 문서는 H1에 고유 논리 주소(예: `# [[Checkpoint]]`)를 선언합니다.
2. **헤딩 직후 `yaml meta` 블록 (활성)**: ATX 헤딩 바로 아래 ```` ```yaml meta ```` 블록의 `id`, `ttscReqId`, `status`, `tags`, 관계 10종(`dependsOn`/`refines`/`related`/`supersedes`/`operationalizes`/`constrains`/`verifiedBy`/`exemplifies`/`conflictsWith`/`mirrors`), `bindings`가 `SpecGraph`로 자동 투영됩니다.
   - `yaml meta` 필수 레이어(허브 `README.md`/`index.md` 제외): `specs/`
   - 산문 구현 세부 금지 레이어: `design/`, `specs/` (`yaml meta` / `tsdoc-spec` 펜스 내 `bindings:` 코드 ID는 자동 예외)
3. **자유 Prose 본문**: 펜스 바깥에 사람이 읽는 배경과 의도를 서술합니다.
4. **하단 `## Backlinks` (자동 생성)**: `ttsc-doc sync`가 관리합니다. **본문과 신규 `[[Link]]` 참조는 반드시 `## Backlinks` 앞에 추가**하세요(실수로 `## Backlinks` 뒤에 덧붙인 사용자 본문은 `ttsc-doc sync`가 `## Backlinks` 위로 자동 승격 보존함).

## 3. 코드 TSDoc 연계 및 제약 전파 규칙

- **파일 책임 태그 (`wc`)**: `@responsibility`, `@functionality`, `@context`
- **심볼 배지 태그 (`wc`)**: `@feature`, `@layer`, `@implements`, `@authScope`, `@rateLimit`, `@endpoint`, `@domain`, `@contentKey`, `@designSurface`
- **테스트 탐색 경로 (`wc`)**: `src/__tests__`, `__tests__`, `test`, `e2e`, `tests`
- **상위 제약 전파 카테고리 (`dc` InheritedNotes)**: **Contract** (`@contract`, `@precondition`, `@postcondition`) · **Error/Throws** (`@errorPattern`, `@throws`) · **Side Effect** (`@sideEffect`) · **Invariant** (`@invariant`, `@invariants`, `@immutable`, `@boundary`, `@layer`, `@implements`) · **Security & Access Control** (`@authScope`, `@permission`, `@pii`, `@auditLog`) · **Performance & Reliability Budget** (`@rateLimit`, `@timeout`, `@retryPolicy`, `@perfBudget`, `@complexity`, `@algorithm`) · **Design Surface & Layout** (`@designSurface`, `@designTextRole`, `@designEmphasis`, `@designOverflow`, `@maxLength`) · **View Content & i18n** (`@contentKey`, `@announcementKey`, `@criticality`, `@domain`, `@i18nDomain`) · **Accessibility & Live Feedback** (`@a11yNameStrategy`, `@a11yDescriptionUsage`, `@liveRegionPoliteness`, `@a11yStrategy`, `@liveRegionOwner`, `@focusBehavior`)
- **로컬 격리 카테고리 (`dc` 로컬 전용)**: **Problem** (`@problem`) · **Solves** (`@solves`) · **Decision** (`@decision`) · **Rationale** (`@rationale`) · **Consequences** (`@consequences`) · **Evidence** (`@evidence`, `@evidenceReview`) · **Evidence Exclude** (`@evidenceExclude`)
- **합성 의미 간선 (`trace` / `impact`)**: `@announcesVia` → `announces_via` (전파=true), `@bindsContent` → `binds_content` (전파=true), `@callsExternal` → `calls_external` (전파=true), `@delegatesTo` → `delegates_to` (전파=true), `@enhances` → `enhances` (전파=true), `@relatedTo` → `related_to` (전파=false), `@requires` → `requires` (전파=true)

### 마크다운 YAML ↔ 코드 TSDoc 호환 키 (자동 투영)

문서 `frontmatter` 또는 헤딩 직후 `yaml meta`에 아래 Grade 1 키(스칼라 또는 YAML 리스트)를 적으면 코드 주석 없이도 `wc` / `dc` (`DocDesignNotes`)에 동일 카테고리로 자동 투영됩니다.

| 호환 등급 | 대상 어휘 | 동작 · 경계 |
| :--- | :--- | :--- |
| **Grade 1 · 책임 (`wc`)** | `responsibility`, `functionality`, `context` | `documentOnly` `wc` 직접 노출 + 코드 `@responsibility` 미기재 시 폴백 |
| **Grade 1 · 배지 (`wc`)** | `feature`, `layer`, `implements`, `authScope`, `rateLimit`, `endpoint`, `domain`, `contentKey`, `designSurface` | `DocumentTags`로 추출되어 `wc`에 노출 |
| **Grade 1 · 전파 제약 (`dc`, 2-hop+)** | `contract`, `precondition`, `postcondition`, `errorPattern`, `sideEffect`, `invariant`, `invariants`, `immutable`, `boundary`, `layer`, `implements`, `authScope`, `permission`, `pii`, `auditLog`, `rateLimit`, `timeout`, `retryPolicy`, `perfBudget`, `complexity`, `algorithm`, `designSurface`, `designTextRole`, `designEmphasis`, `designOverflow`, `maxLength`, `contentKey`, `announcementKey`, `criticality`, `domain`, `i18nDomain`, `a11yNameStrategy`, `a11yDescriptionUsage`, `liveRegionPoliteness`, `a11yStrategy`, `liveRegionOwner`, `focusBehavior` *(복수형 `contracts`/`invariants` 등 지원)* | 연결 심볼 `dc` + 호출자 `InheritedNotes`까지 전파 |
| **Grade 1 · 로컬 기록 (`dc`, 전파 금지)** | `problem`, `solves`, `decision`, `rationale`, `consequences`, `evidence`, `evidenceReview`, `evidenceExclude` *(복수형 `decisions`/`evidenceRefs` 지원)* | 문서·직접 연결 심볼 `dc`에만 노출(2-hop 전파 차단) |
| **Grade 2 · SpecGraph 10종 관계** | `dependsOn (alias: requires)`, `refines (alias: enhances)`, `related (alias: relatedTo)`, `supersedes (alias: replaces)`, `operationalizes (alias: governedBy)`, `constrains (alias: forbids)`, `verifiedBy (alias: validates)`, `exemplifies (alias: explains)`, `conflictsWith (alias: excludes)`, `mirrors (alias: syncedFrom)` | 요구사항·문서 간 10종 방향/대칭/검증·미러 간선 생성 |
| **Grade 3 · 코드 전용 (비호환)** | `@param / @returns / @throws`, `@implementationTradeoff`, `@announcesVia`, `@bindsContent`, `@callsExternal`, `@delegatesTo`, `@enhances`, `@relatedTo`, `@requires` | YAML에 적혀도 코드 제약/간선으로 승격하지 않음 (코드→문서 결속은 `bindings:` 사용) |

> Layer 2 엄격 레시피(`md-meta-core`) 문서에서는 레시피에 이미 포함된 도메인 필드가 위 프리셋 키와 1:1 매칭되어 추가 키 없이 자동 투영됩니다.

## 4. 양방향 읽기 및 반복 운영 명령어

```bash
# 문서 생성 · 은퇴 · 건강도 감사 (Doc Authoring)
ttsc-doc doc new <layer> <slug> --link-hub
ttsc-doc doc archive '[[Checkpoint]]' --unlink-hub
ttsc-doc doc audit --strict

# 문서 출발 읽기 (Doc-First)
ttsc-doc route doc-map
ttsc-doc route section-meta --layer specs
ttsc-doc wc '[[Checkpoint]]'
ttsc-doc dc SectionID
ttsc-doc trace <REQ-A> <REQ-B>

# 코드 출발 읽기 (Code-Anchored)
ttsc-doc wc src/index.ts --llm
ttsc-doc dc src/index.ts
ttsc-doc route impact src/index.ts

# 동기화 및 품질 게이트
ttsc-doc route guidebook
ttsc-doc sync
ttsc-doc sync --check
ttsc-doc route graph-lint
```

## 5. 활성 품질 게이트 및 진단 복구표

| 검사 / 진단 코드 | 발동 조건 | 복구 조치 |
| :--- | :--- | :--- |
| `TTSC-DOC-LAYER-HYGIENE` | `design/`, `specs/` 본문에 금지 패턴(구현 세부) 포함 | 구현 파일·DB 세부를 구현 레이어로 이동 (단, `yaml meta` `bindings:`는 허용) |
| `TTSC-DOC-SECTION-META-REQUIRED` | `specs/` 문서에 헤딩 직후 `yaml meta` 누락 | ATX 헤딩 아래 ```` ```yaml meta ```` 블록 추가 또는 `requireSectionMeta: false` 지정 |
| `TTSC-DOC-GUIDEBOOK-DRIFT` | `.ttsc-doc.json` 변경 후 가이드북 미동기화 | `ttsc-doc sync` 실행해 마커 구간 자동 갱신 |
| `TTSC-DOC-DUPLICATE-CHECKPOINT` | 둘 이상의 활성 문서가 동일 H1 `[[Checkpoint]]` 정의 | 중복 이름을 고유 체크포인트로 바꾸거나 퇴역 문서를 `doc archive`로 이관 |
| SpecGraph 순환 오류 | 계층 DAG(`dependsOn`·`refines`·`operationalizes`·`constrains`·`exemplifies`) 또는 `supersedes` DAG에 순환 존재 | `doc audit`이 보고한 순환 경로에서 역방향 의존성을 제거하거나 비방향 `related`로 변경 |
| `brokenLinks` | 미존재 `[[Target]]` 또는 미존재 `[[Checkpoint#Section]]` 앵커 참조 | 대상 체크포인트·섹션 헤딩/`yaml meta` `id` 생성 또는 링크 교정 |
| `unusedDocuments` / `unreachableDocs` | 비아카이브 문서에 유입 링크·코드 없음 또는 허브 미도달 고립 섬(`A ↔ B`) | 허브(`README.md`/`index.md`)에서 `## Backlinks` 앞에 링크하거나 `doc archive`로 이관 (`doc audit --strict` 검증) |
| `TTSC-DOC-TAG-TARGET` | `@requires` 등 관계 태그 대상 심볼 미해석 | 심볼명 또는 정본 ID(`file.ts#Symbol:kind`)로 수정 |

<!-- ttsc-doc:guidebook:end -->
