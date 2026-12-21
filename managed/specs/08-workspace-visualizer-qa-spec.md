---
title: Workspace Visualizer, Browser QA, and Ecosystem Alignment Specification
type: project-spec
owner: visualization-and-qa
---

# [[WorkspaceVisualizerQaSpec]]

[[WorkspaceCrdtSpec]]의 외부 시각화(`tfg-toolkit` `@pipe-builder/template-table-bridge` 및 `gpt_space/projects/identifier-matrix`)와 내장 `/studio/occupancy` 운영 UI 사이의 역할 경계, 브라우저 시각 검증 시나리오, 후속 거버넌스 정렬 명세를 정의합니다.

## 1. 시각화 표면 역할 분리

| 표면 | 정본 위치 | 역할 | 하지 않는 것 |
| --- | --- | --- | --- |
| `/studio/occupancy` | `bun-graph-db` (`WorkspaceBoardRoutes`, `WorkspaceEventStream`) | 범용 테이블의 운영 실시간 SSE 점유 보드 | Excel `.xlsx` 물리 병합·CSV 변환 내보내기 |
| `/studio/hub` | `bun-graph-db` (`HubRoutes`) | 파일 경로·디렉터리·앵커 기반 에이전트 허브 트리 | 테이블 셀/41칼럼 매트릭스 편집 |
| `renderTablePreviewHtml` + `serve-visualizer.mjs` | `tfg-toolkit` (`preview-html.ts`), `gpt_space/projects/identifier-matrix/` | 오프라인 스냅샷 HTML 및 41칼럼 병합/배색/CRDT v2 라이브 시연·검토기 | `bun-graph-db` 저장소/권한 정책 대체 |

### REQ-WVIS-001 — `tfg-toolkit` `O3` HTML/CRDT v2 뷰어 및 라이브 어댑터

```yaml meta
id: REQ-WVIS-001
ttscReqId: REQ-WVIS-001
status: implemented
requires: REQ-WS-003
layer: external-consumer
responsibility: 외부 의존성 없는 순수 TS O3 HTML 셸로 물리 병합 표와 CRDT v2 계획·점유·인계 컨텍스트를 렌더링
invariants:
  - escapeHtml 및 safeJsonForHtmlScript를 통과해 스크립트 삽입·U+2028/2029·U+2026·홈디렉터리 절대 경로 노출을 차단한다
  - TableWorkspaceIntentView는 bgdb-workspace-crdt/v2 plan-keyed 계약(planId 필수, expiresAt 노출, propertyKey 제거)과 일치한다
  - 검색/필터 활성 시 병합 셀을 자동 평면화해 상위 그룹 값(tier, authority_slug)이 유실되지 않는다
```

구현 정본은 외부 저장소 `tfg-toolkit/packages/template-table-bridge/src/preview-html.ts` 및 `gpt_space/projects/identifier-matrix/serve-visualizer.mjs`입니다.

### REQ-WVIS-002 — 라이브 서버 실브라우저 자동화 시각·경합 QA

```yaml meta
id: REQ-WVIS-002
ttscReqId: REQ-WVIS-002
status: implemented
requires: REQ-WVIS-001
layer: verification
responsibility: 임시 SQLite 복사본을 물린 serve-visualizer.mjs에 대해 실브라우저로 CRDT 경합·드로어·테마·필터·콘솔 무결성을 검증
invariants:
  - 테스트 실행 시 원본 identifier-matrix.sqlite를 변경하지 않고 DB_PATH로 임시 복사본을 사용한다
  - 콘솔 오류·페이지 예외 0건, 가로/세로 클리핑 없음, 245행 × 41칼럼 렌더링 시 rAF Long Task 경고 기준을 기록한다
```

**필수 검증 시나리오 (6단계)**:

1. **초기 로드**: `GET http://127.0.0.1:<port>/` — 4개 시트 탭(`01_Conversion_Matrix` ~ `04_OFL_Gate2_Proposal`), 245행, 24개 `<td rowspan>` 병합 영역, KPI 스트립(`Lamport Clock`, `Planned Intents`, `Active Claims`, `Conflicts (409)`) 표시 확인.
2. **예고 발행 (`plan`)**: 행 상세 드로어에서 `agent-a` / `plan-fmt` / `proposed_target_format`으로 `Announce Plan` 클릭 → `Planned Intents` 패널 및 행 `PLAN` 배지 반영 확인.
3. **비중복 속성 점유 공존**: `agent-a`가 `proposed_target_format` 점유 → `agent-b`가 `reviewer_notes` 점유 → 두 건 모두 `Workspace Claims` 패널에 공존하고 TTL 카운트다운이 감소하는지 확인.
4. **중복 속성 충돌 (`409`)**: `agent-c`가 `proposed_target_format` 점유 시도 → 드로어 오류 배너에 `409 WORKSPACE_CLAIM_CONFLICT`, 점유자 `agent-a`, 겹친 속성명이 표시되고 KPI `Conflicts (409)`가 증가하는지 확인.
5. **업데이트 → 완료 인계 → 해제**: `agent-a`가 `Mark Updating (+v)` 후 `Complete & Handoff` 실행 → 활성 점유 해제, `Handoff Context` 패널 및 행 `HANDOFF`·`vN` 배지 유지 확인. 이어 `agent-b` `Abort / Release` 후 활성 점유 `0` 복귀 확인.
6. **UI 상태 전환**: 검색/필터 적용 시 병합 자동 평면화 및 그룹 값 보존, 다크/라이트 테마 토글 대비 가독성 확인.

### REQ-WVIS-003 — 폴링 → `/api/workspace/events` SSE 옵트인 스트림 전환

```yaml meta
id: REQ-WVIS-003
ttscReqId: REQ-WVIS-003
status: implemented
requires:
  - REQ-WVIS-001
  - REQ-WS-003
layer: external-consumer
responsibility: preview-html.ts에 선택형 SSE 스트림 구독을 추가해 변경 발생 즉시 뷰어 상태를 갱신하고 SSE 미지원 서버에서는 기존 폴링으로 안전 폴백
invariants:
  - liveSse: true 설정 시 /api/workspace/events를 EventSource로 구독하고 재연결 백오프 및 오류 시 폴링 폴백을 제공한다
  - 기본값은 하위 호환을 위해 폴링 모드를 유지한다
  - 외부 CDN/의존성 없이 순수 브라우저 API만 사용한다
```

**구현 현황**:

- 완료 (`tfg-toolkit`): `packages/template-table-bridge/src/preview-html.ts`에 `TablePreviewHtmlOptions.liveSse?: boolean`, `liveEventsPath?: string`, 150ms 디바운스 갱신, `1s -> 15s` 지수 백오프 재연결, 폴링 폴백, `Pause/Resume` 연동 완료 (`vitest` 60/60).
- 완료 (`identifier-matrix`): `serve-visualizer.mjs`에 `streamWorkspaceEvents` 기반 `GET /api/workspace/events` SSE 라우트(POST `405`, 인프로세스 이벤트 버스 공유, `liveSse: true`) 연결 및 브라우저 `Live SSE CRDT` 연동 확인.

### REQ-WVIS-004 — 생태계 거버넌스·의존성 잔여 정렬

```yaml meta
id: REQ-WVIS-004
ttscReqId: REQ-WVIS-004
status: implemented
requires: REQ-WVIS-001
layer: governance
responsibility: 식별자 체계 확정과 bun-graph-db 로컬 패키지 경로 정상화로 전체 게이트를 복구
invariants:
  - OFL- 접두사는 Gate 2 승인 및 Gate 3 원자적 등록 완료 후(공식 21/통합 33) 정규식 계약을 유지한다
  - ChatGPT Space 미러(page_space_*)는 직접 편집하지 않는다
```

**추적 대상 항목**:

| 항목 | 현재 상태 | 완료 조건 |
| --- | --- | --- |
| `OFL-1..11` Gate 2/3 등록 | 완료 (`spec-management-platform`, `google-tools`) | 공식 21종/통합 33종 반영 및 parity 테스트 통과 완료 |
| Tier 0-5 권위 슬러그 및 교차 표기 | 완료 (옵션 A `<authority>:<id>`, `ReferenceScheme` `'authority'`) | `AUTHORITY_REF_REGEX` 반영 및 `document-path` 30/30 통과 |
| `identifier-matrix` 정합화 및 잔여 항목 | 완료 (`245/245 verified`, `0 pending-decision`, `0 needs-audit`, `0 pending-gate2`) — Google Sheet `MR-*`/`MC-*`/`CM-*` 실측(`140`/`77`/`217`), Space `STS-005` `rev 30`(`10/25`, `b3:60c10db9...`) 재투영, `local-ref/v1` `[A-Za-z0-9_-]+` 및 88건 일관성 규칙 확정 완료 | 완료 |
| `bun-graph-db/package.json` `file:` 경로 | 해소됨 (`"@oa-sdk/openapi-projection-contract": "0.2.0"`) | 완료 |

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:20
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11
- [[AgentHubOccupancySpec]] → managed/specs/09-agent-hub-and-occupancy-v1-spec.md:9

