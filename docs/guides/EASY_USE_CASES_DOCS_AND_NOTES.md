---
docType: guide
sourceLocale: ko
canonical: true
lastVerified: "2026-12-04"
owner: "Bun Graph DB maintainers"
sources:
  - src/domain/services/KeyDesignGovernance.ts
  - src/application/services/KeyIssuanceService.ts
  - src/core/schema/TypeSpecBidirectionalCodec.ts
  - src/presentation/ui/components/QuickCaptureDialog.ts
tests:
  - tests/unit/key-issuance-and-governance.test.ts
  - tests/unit/typespec-bidirectional-codec.test.ts
---

# 쉬운 실전 사례집: 사내 문서 관리 & 팀/개인 노트

어려운 설계 용어 대신, 회사나 개인 작업에서 매일 다루는 **사내 문서**와 **메모·노트**를 예로 들어 *"파일/문서 번호가 꼬이지 않고 재사용되는 구조"*를 가장 쉽게 정리한 입문 가이드입니다.

바로 실행해 보고 싶다면 [Role 6: 쉬운 사내 문서 & 노트 데모 (`examples/company-docs-and-notes/`)](../../examples/company-docs-and-notes/README.md)를 따라 **`pnpm run demo:docs-notes -- --serve --port 8415`** 로 띄워 보세요.

---

## 1. 한눈에 보는 Before / After

| 비교 항목 | 예전 방식 (파일명/폴더에 다 적기) | 권장 방식 (역할 분리 + 자동 채번) |
| --- | --- | --- |
| **문서 이름 예시** | `2026_보안팀_01_재택규정_신입용_최종2.docx` | 번호 **`DOC-2026-0001`** + 제목 `재택근무 보안 수칙` |
| **목차·핸드북 순서 변경 시** | 파일명 `01_`, `02_` 를 전부 고쳐야 함 | 문서는 그대로 두고 **핸드북 묶음 순서만 변경** |
| **같은 문서를 다른 곳에 쓸 때** | 폴더마다 복사본이 생겨 버전이 어긋남 | `DOC-2026-0001` 하나를 신입/감사 묶음에 **동시 연결** |
| **새 문서 번호 따기** | 엑셀 대장 열어보고 다음 번호 수기 입력 | Studio **`자동 채번`** 버튼 클릭 한 번으로 중복 0% 발급 |

---

## 2. 사례 A: 사내 문서 · 핸드북 · 배포 관리

회사에서 **부서 규정, 매뉴얼, 계약서**를 관리하는 가장 전형적인 구조입니다. 딱 4개의 표만 나누면 됩니다.

| 표 이름 | 일상적 의미 (역할) | 번호 예시 | 이 표에서 하는 일 |
| --- | --- | --- | --- |
| `doc_departments` | **공통 기준표** (부서 마스터) | `DEPT-001` (보안팀) | 여러 문서가 공통으로 가리키는 담당 부서 정보 (날짜·프로젝트 안 붙임) |
| `company_docs` | **독립 문서 1건** (원자) | `DOC-2026-0001` | 규정·매뉴얼 본문 1건. 어느 핸드북 몇 페이지에 들어가든 번호 불변 |
| `doc_handbooks` | **목적별 묶음집** (편성) | `HB-2026-001` (신입 핸드북)<br>`HB-2026-002` (감사 묶음) | 기존 `DOC-*` 문서를 복사하지 않고 연결만 해서 목록 구성 |
| `doc_distributions` | **외부·전사 배포 대장** (원장) | `DIST-2026-0001-3` | "언제 어디로 배포했는가"를 **수정 불가**로 박제 (`Mod-36` 오타 검증문자 포함) |

### 왜 좋을까?
- `DOC-2026-0001 (재택근무 보안 수칙)`을 **`신입사원 온보딩 핸드북(HB-2026-001)`** 과 **`연말 감사 제출 묶음(HB-2026-002)`** 에 동시에 연결해도 원본 문서는 단 1개뿐입니다.
- 나중에 규정이 개정되면 원본만 `revision: 2`로 올리고, 과거에 이미 전사 공지했던 `DIST-2026-0001-3` 배포 기록은 그대로 남아 "작년 감사 때는 v1을 배포했다"는 증적이 깨지지 않습니다.

---

## 3. 사례 B: 팀/개인 노트 · 회의록 · 주간 공유본

폴더 하나에 노트를 넣으면 *"이건 운영 팁이기도 하고, 이번 주 회고이기도 한데 어디 넣지?"* 하고 고민하게 됩니다. 아래 3개 표로 나누면 고민이 사라집니다.

| 표 이름 | 일상적 의미 (역할) | 번호 예시 | 특징 |
| --- | --- | --- | --- |
| `note_topics` | **큰 주제 태그** (기준) | `TOP-001` (백엔드 운영) | 노트를 분류하는 변하지 않는 대분류 |
| `atomic_notes` | **짧은 메모 카드 1장** (원자) | `NOTE-0001` | 회의 메모·아이디어·트러블슈팅 1건. 순서나 날짜에 종속되지 않음 |
| `note_digests` | **주간/월간 공유본** (원장) | `DIG-2026-0001` (2026-W49) | 금요일마다 그 주의 핵심 `NOTE-*` 카드만 골라 팀에 고정 공유한 스냅샷 |

### 실전 팁: 메모 번호에는 절대 순서/회차를 넣지 마세요
- 나쁜 예: `EP01-SLOT02-NOTE` (회차나 슬롯이 바뀌면 번호를 다시 따야 함 — 시스템이 `ATOMIC_POSITIONAL_KEY_POLLUTION`으로 자동 차단)
- 좋은 예: `NOTE-0001` (번호는 평생 그대로, 주간 공유본이나 온보딩 목차에는 연결만 바꿔 끼우기)

---

## 4. 일반 사용자용 Studio (`/studio/user`) 3단계 사용법

개발자가 아니어도 아래 순서대로 5분 안에 바로 쓸 수 있습니다.

1. **데모 실행 후 사용자 화면 열기**
   ```bash
   pnpm run demo:docs-notes -- --serve --port 8415
   ```
   브라우저에서 **`http://127.0.0.1:8415/studio/user`** 를 엽니다.
2. **`+ New` + `자동 채번`으로 새 문서/메모 추가하기**
   - 왼쪽 목록에서 `company_docs` 또는 `atomic_notes` 선택 → 오른쪽 위 **`+ New`** 클릭
   - `doc_code` 또는 `note_code` 입력 칸 아래에 뜨는 **`자동 채번`** 버튼을 누르면 다음 번호(`DOC-2026-0003`, `NOTE-0004`)가 자동으로 채워집니다.
3. **`Graph`(관계 지도)로 연결 구조 한눈에 보기**
   - 상단 탭에서 `Graph` 선택 → `전체 표 지도 (ERD)` 또는 `GraphiForge SVG`를 고르면 부서·문서·핸드북·배포 원장이 어떻게 엮여 있는지 그림으로 바로 확인할 수 있습니다 (`크게 보기`, `SVG 저장` 지원).

---

## 5. 내 업무에 적용하는 30초 체크리스트

엑셀이나 노션에 있던 목록을 가져오기 전에 아래 3가지만 먼저 물어보세요.

1. **"이 표는 여러 업무에서 계속 꺼내 쓰는 공통 기준표인가?"** → **`REFERENCE_MASTER`** (예: 부서, 주제, 고객사)
2. **"한 번 확정되면 나중에 고치면 안 되는 기록인가?"** → **`LEDGER`** (예: 배포 대장, 주간 공유본, 영수증)
3. **"독립된 알맹이인가, 알맹이들을 엮은 목차인가?"**
   - 알맹이 1건 → **`ATOMIC`** (예: 개별 문서, 개별 메모 카드)
   - 알맹이들을 묶은 목차 → **`DOWNSTREAM_ARRANGEMENT`** (예: 신입 핸드북, 재생목록)

더 깊은 아키텍처와 키 설계 규칙은 다음 공식 문서를 참고하세요:
- [예제 파일 & 스키마 (`examples/company-docs-and-notes/`)](../../examples/company-docs-and-notes/README.md) ([`schema.tsp`](../../examples/company-docs-and-notes/schema.tsp))
- [가독성 스프레드시트 설계 & 양방향 문서 게이트웨이 가이드](./SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md)
- [키 설계 가이드 & 키 발급 시스템 구성 가이드](./KEY_DESIGN_AND_ISSUANCE_GUIDE.md)
- [불변 채번 시퀀스 원장 · 4단계 워크플로우 · TypeSpec(`.tsp`) 양방향 가이드](./SEQUENCE_LEDGER_AND_WORKFLOW_FRAMEWORK.md)
