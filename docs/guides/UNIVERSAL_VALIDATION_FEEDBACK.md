---
docType: guide
sourceLocale: ko
canonical: true
lastVerified: "2026-12-09"
owner: "Bun Graph DB maintainers"
sources:
  - src/core/feedback/types.ts
  - src/core/feedback/catalog.ts
  - src/core/feedback/engine.ts
  - src/core/feedback/controller.ts
  - src/core/feedback/index.ts
  - src/presentation/ui/feedback/DomFeedbackBinder.ts
  - src/application/spreadsheets/DocumentAuthoringService.ts
tests:
  - tests/unit/universal-validation-feedback.test.ts
  - tests/unit/document-authoring-workbench.test.ts
---

# 범용 입력 검증 & UI 피드백 라이브러리 가이드 (`bun-graph-db/feedback`)

[← 가독성 스프레드시트 & 작성 워크벤치 가이드](./SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md) · [원본 모듈 (`src/core/feedback/index.ts`)](../../src/core/feedback/index.ts)

`bun-graph-db/feedback`은 **DOM·프레임워크·Node 런타임 의존성이 전혀 없는(0 `node:*`, 0 external npm)** 범용 입력 검증·오류 정규화·UI 피드백 엔진입니다.

- 독립 서브패스 `bun-graph-db/feedback` 으로 단독 import 가능
- `bun-graph-db/core` 및 브라우저 UI 번들 `bun-graph-db/ui`(DOM 바인더 포함)에서도 동일 API 재노출

---

## 1. 왜 모드와 카탈로그가 분리되어 있는가

실제 제품 UI마다 사용자에게 보여줄 피드백 문구와 요구 행동이 다릅니다.

| 상황 (`mode`) | 기본 목표 | 대표 문구·조치 |
| --- | --- | --- |
| **`form`** | 여러 필드의 누락·타입·선택값을 한 번에 안내 | `"필수 입력 항목이 비어 있습니다: 제목, kind, topic_id"` |
| **`single` / `inline-text`** | 단일 리소스(인라인 텍스트/슬러그/제목 수정)에 집중해 수정 유도 | `"변경된 내용이 없습니다. 텍스트를 수정한 뒤 저장해주세요."` / `remediation: { kind: "edit_text" }` |
| **`wizard-step`** | 단계별 확인 요약 | `"이 단계에서 확인이 필요합니다: ..."` |

---

## 2. 다중 필드 폼 검증 & 기본값 적용 (`validateFeedback`)

```ts
import {
  applyFieldDefaults,
  validateFeedback,
} from "bun-graph-db/feedback";

const fields = [
  { field: "title", label: "문서 제목", required: true, minLength: 2 },
  {
    field: "status",
    label: "상태",
    kind: "select",
    required: true,
    enumValues: ["초안", "검토중", "확정"],
  },
  {
    field: "revision",
    label: "판본",
    kind: "integer",
    defaultValue: 1,
    min: 1,
  },
  {
    field: "reviewNote",
    label: "검토 사유",
    required: true,
    when: (vals) => vals.status === "검토중",
  },
];

const report = validateFeedback({
  fields,
  values: { title: "보안 정책", status: "초안" },
  isNew: true,
});
// report.valid === true, report.normalizedValues?.revision === 1
```

TypeSpec / EAV 컬럼 메타데이터가 이미 있다면 `fromAuthoringColumns(columns)`로 `FeedbackFieldRule[]`를 즉시 생성할 수 있습니다.

---

## 3. 단일 리소스 · 텍스트 수정 유도 (`validateSingleResourceFeedback`)

단일 텍스트(제목 인라인 편집, 슬러그 이름 변경, 한줄 메모 등)만 다루는 UI에서는 `requireChange: true`와 함께 `validateSingleResourceFeedback()`을 호출해 변경 없음(`unchanged`)과 빈 입력을 구분할 수 있습니다.

```ts
import { validateSingleResourceFeedback } from "bun-graph-db/feedback";

const report = validateSingleResourceFeedback(
  {
    field: "headline",
    label: "문서 제목",
    required: true,
    requireChange: true,
  },
  currentText,
  {
    mode: "inline-text",
    initialValue: savedText,
  },
);

if (!report.valid) {
  // report.banner -> "변경된 내용이 없습니다. 텍스트를 수정한 뒤 저장해주세요."
  // report.actions[0]?.remediation -> { kind: "edit_text", label: "텍스트 수정" }
}
```

---

## 4. 톤·언어·필드별 문구 커스터마이즈 (`createFeedbackCatalog`)

기본 제공 프리셋 4종:
- `KO_DEFAULT_FEEDBACK_CATALOG`: 친절한 한국어 기본값
- `KO_FORMAL_FEEDBACK_CATALOG`: 기업·공식 톤(`~해 주십시오.`)
- `KO_CONCISE_FEEDBACK_CATALOG`: 좁은 인라인/배지용 단문(`필수 입력`, `수정 필요`)
- `EN_DEFAULT_FEEDBACK_CATALOG`: 영어 기본값

```ts
import {
  createFeedbackCatalog,
  KO_CONCISE_FEEDBACK_CATALOG,
} from "bun-graph-db/feedback";

const inlineCopyCatalog = createFeedbackCatalog(KO_CONCISE_FEEDBACK_CATALOG, {
  fieldLabels: { slug: "주소 슬러그" },
  fieldMessages: {
    slug: {
      duplicate: "이미 쓰이는 주소입니다. 뒤 숫자를 붙여 텍스트를 수정해 주세요.",
    },
  },
});
```

---

## 5. 서버/도메인 에러 정규화 (`normalizeErrorFeedback`)

`TableSchemaProjection` 검증 실패, `ValidationException`, HTTP 409/422 JSON 응답, `@keyRule` 키 거버넌스 오류(`ATOMIC_POSITIONAL_KEY_POLLUTION`), 사용자 지정 `errorMappers`를 모두 하나의 `FeedbackReport` 형식으로 통일합니다.

```ts
import { normalizeErrorFeedback } from "bun-graph-db/feedback";

const report = normalizeErrorFeedback(apiError, {
  mode: "single",
  defaultField: "slug",
  catalog: inlineCopyCatalog,
});
```

---

## 6. 프레임워크 연동 (`createFeedbackController` · `bindFeedbackToDom`)

### React (`useSyncExternalStore`) / Svelte / Vue 등 헤드리스 스토어

```ts
const controller = createFeedbackController({
  mode: "inline-text",
  initialValues: { text: "원본" },
  fields: [{ field: "text", label: "문구", required: true, requireChange: true }],
});

// React: const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
await controller.runSubmit(async (vals) => saveText(vals.text));
// 서버가 { suggestedValue: "원본-v2" }를 내려준 경우:
controller.applyRemediation("text");
```

### Vanilla DOM 원샷 바인딩 (`bun-graph-db/ui`)

```ts
import { bindFeedbackToDom, createFeedbackController } from "bun-graph-db/ui";

const handle = bindFeedbackToDom({
  controller,
  bannerEl,
  fields: {
    text: { control: inputEl, wrapper: rowEl, errorEl, actionContainer },
  },
});
```
