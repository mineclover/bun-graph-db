# 🚀 관계형 데이터 저장소

**연결된 정보를 쉽게 저장하고 탐색**할 수 있는 그래프 기반 데이터 시스템입니다.

**🎯 처음 시작하시나요?** [**GETTING_STARTED.md**](GETTING_STARTED.md) - 5분 만에 배우기

**📚 용어가 궁금하신가요?** [**GLOSSARY.md**](GLOSSARY.md) - 모든 용어 설명

[![System Health](https://img.shields.io/badge/System%20Health-Core%20flows%20verified-brightgreen)](./docs/guides/OPERATIONS_GUIDE.md)
[![Quality Gates](https://img.shields.io/badge/Build%20%2B%20Typecheck%20%2B%20Lint-Passing-brightgreen)](./docs/README.md)
[![Test Status](https://img.shields.io/badge/pnpm%20run%20test-Passing-brightgreen)](./docs/development/TESTING.md)
[![Documentation](https://img.shields.io/badge/Docs-Complete-blue)](./docs/README.md)

## ⚡ 빠른 시작

```bash
# 1) CLI로 즉시 초기화 (지식/IA 프리셋 적용 + Claude Desktop / Cursor MCP 설정 생성)
pnpm run cli -- init --database-path ./data/graph-memory.sqlite --preset knowledge

# 2) Stdio MCP 서버로 실행 (Claude Desktop / Cursor 연동)
pnpm run cli -- mcp --database-path ./data/graph-memory.sqlite

# 3) HTTP / GraphQL / REST / MCP / Web Studio 통합 서버 실행
pnpm run dev
# 또는 빌드 후 바이너리:
node dist/cli/index.js serve --port 4141

# 동작 확인
curl -X POST http://localhost:4141/graphql -H "Content-Type: application/json" \
  -d '{"query": "query { healthCheck { status database version } }"}'
```

**접속 주소:**
- Web Studio / 플랫폼 UI: `http://localhost:4141/studio` (`사용자용: /studio/user` · `개발자용: /studio/dev` · `/studio.css` · `/studio.js`)
- 에이전트 허브 실시간 보기: `http://localhost:4141/studio/hub` (`?space=<space>`)
- 점유 보드 (워크스페이스): `http://localhost:4141/studio/occupancy` (`?tableId=<table>`)
- 에이전트 허브 · 워크스페이스 · 동시성 REST: `http://localhost:4141/api/hub/*` · `http://localhost:4141/api/workspace/*` · `http://localhost:4141/api/concurrency/*`
- 메인 GraphQL 인터페이스: `http://localhost:4141/graphql`
- AI 전역 MCP: `http://localhost:4141/mcp` (테이블 격리: `/sub/:tableId/mcp`)
- 키 설계·발급 REST API: `http://localhost:4141/api/keys/*` (`/rules`, `/allocate`, `/reserve`, `/commit`, `/void`, `/verify`, `/ledger`, `/stats`)
- 운영 관측 지표(admin): `http://localhost:4141/metrics`, `http://localhost:4141/api/audit-log`

### 📦 패키지 엔트리포인트 (`.js` + `.d.ts`)

- `bun-graph-db/core` — 그래프·IA·5-신호 AI 메모리·Typed EAV 전용 **제로-의존(Zero External Deps, Zero `node:*`)** 헤드리스 SDK (`createHeadlessGraphDb`, `IndexedDbSnapshotStorage`)
- `bun-graph-db/ui` — 제로-프레임워크 작성·시각화 플랫폼 UI 및 `<graph-memory-workspace>` Web Component (8대 뷰 `table`/`docs`/`outline`/`board`/`graph`/`timeline`/`query`/`audit`, Self-Documentation 허브 + Schema/FK Builder + GraphQL Query Composer + Graphology Interactive, `createLocalHeadlessClient`/`createRemoteHttpClient`, `PLATFORM_UI_CSS`, [플랫폼 UI 가이드](docs/guides/PLATFORM_UI_AND_WORKSPACE.md), [시각화 계약 명세](docs/architecture/visualization-contract.md))
- `bun-graph-db/feedback` — 제로 의존성(`0 node:*`, `0` 외부 npm) 범용 입력 검증·오류 정규화·UI 피드백 엔진 (`createFeedbackController`, `validateFeedback`, `normalizeErrorFeedback`, [입력 검증·UI 피드백 가이드](docs/guides/UNIVERSAL_VALIDATION_FEEDBACK.md))
- `bun-graph-db/embedded` — Browser WASM (`sql.js`/`sqlite-wasm`) 및 Cloudflare DO 풀스택 임베디드 (`createEmbeddedWebGraphDb`, `createPortableGraphNode`)
- `bun-graph-db/mcp-stdio` — Claude/Cursor용 line-delimited JSON-RPC 2.0 Stdio MCP (`startMcpStdioServer`)
- `bun-graph-db/cli` (`graph-memory` / `bun-graph-db` 바이너리) — `init`, `inspect`, `mcp`, `serve`, `diagram`, `backup`, `restore`
- `bun-graph-db` — 풀스택 Node.js 26 standalone 서버

### 🎯 6대 실전 역할 & 실행 데모 ([전체 데모 허브](examples/README.md))

```bash
pnpm run demo:all   # 6개 역할 데모 일괄 검증
```

| 역할 | 데모 / 실행 명령 | 핵심 구성 |
| --- | --- | --- |
| **1. MCP AI Agent Memory (Stdio / CLI)** | `pnpm run demo:mcp` | [examples/mcp-ai-memory/](examples/mcp-ai-memory/README.md) · `graph-memory mcp` · 5-신호 기억 회상/통합 |
| **2. 스펙 계보 & OpenAPI 투영 그래프** | `pnpm run demo:spec` | [examples/spec-lineage-openapi/](examples/spec-lineage-openapi/README.md) · `product-spec` · 의존성 체인·PageRank·SCC |
| **3. 브라우저 오프라인 플랫폼 (`./core` + `./ui`)** | `pnpm run demo:web` (`--serve --port 8413`) | [examples/web-embedded-ia-memory/](examples/web-embedded-ia-memory/README.md) · `sql.js` + `<graph-memory-workspace>` + IndexedDB |
| **4. Cloudflare Durable Object Worker** | `pnpm run demo:cf` | [examples/cloudflare-do-worker/](examples/cloudflare-do-worker/README.md) · `CloudflareSingleNodeWorker` + `DoSqliteDatabase` |
| **5. 그래프 & 스키마 ERD 다이어그램 (GraphiForge)** | `pnpm run demo:diagram` | [examples/graphiforge-styled-diagrams/](examples/graphiforge-styled-diagrams/README.md) · `diagram-export-dot` · `/api/diagrams/*` · `graph-memory diagram` |
| **6. 쉬운 사내 문서 & 팀/개인 노트** | `pnpm run demo:docs-notes` | [examples/company-docs-and-notes/](examples/company-docs-and-notes/README.md) · `schema.tsp` + User Studio `:8415/studio/user` + `자동 채번` + 스프레드시트 양방향 게이트웨이 (`demo:docs-notes:xlsx/polish/sync/verify/gateway`) |

### 🧭 에이전트 허브 & 점유 프로토콜 v1 (Agent Hub & Occupancy Protocol v1)

- **실시간 보기 · 점유 보드**: `/studio/hub` (`?space=<space>`)와 `/studio/occupancy` (`?tableId=<table>`)에서 경로 트리·행·셀 점유, 계획, 충돌, 인계를 SSE로 확인합니다.
- **REST 표면**: `/api/hub/*` (공간·경로 계획/점유/판정/보고/보드/트리/앵커/SSE), `/api/workspace/*` (워크스페이스 claim·CRDT·이벤트), `/api/concurrency/*` (행 락·버전 커밋·점유 판정)
- **훅**: `bin/agent-hub-hook` (Claude Code `PreToolUse`·`PostToolUse`·`SessionStart`·`SessionEnd`)와 `scripts/hub-pre-commit` (Git `pre-commit`)이 `X-Agent-Id`·`X-Occupancy-Mode`·`X-Lease-Token`으로 사전 판정과 사후 보고를 수행합니다.
- **마이그레이션 `v1..v17`**: 통합 `leases` 저장소(`v15`), 영속 `workspace_events`·`workspace_event_seq`(`v16`), 레거시 `agent_workspace_claims`·`node_locks` 테이블 퇴역(`v17`)을 포함합니다.
- **실행 · 검증 명령**: `pnpm run demo:hub`, `pnpm run demo:occupancy`, `pnpm run qa:hub:browser`, `pnpm run qa:hub:report`, `pnpm run benchmark:hub:scan`, `pnpm run benchmark:hub:watch`, `pnpm run benchmark:hub:board`
- **문서**: [에이전트 허브 기본 구성 설계](docs/architecture/agent-hub-design.md) · [점유 프로토콜 v1 정본 명세](docs/architecture/occupancy-protocol.md) · [성능 모니터링 및 QA 전문 영역](docs/qa/README.md) · [Agent Hub & Occupancy Protocol v1 명세 (`managed/specs/09`)](managed/specs/09-agent-hub-and-occupancy-v1-spec.md)

## 📌 검증 스냅샷

다음 품질·성능·계약 게이트는 Node.js 26 LTS(`node:sqlite`) + pnpm 12.21.0 환경에서 모두 통과합니다.

- `pnpm run check:static` (`check:embedded` + `check:docs` + `ci:versions` + `check:biome` + `typecheck` + `typecheck:contract` + `typecheck:benchmark` + `check:codegen` + `build` + `.d.ts` 생성) 통과
- `pnpm run release:check` (`dist/core/index.js`·`dist/ui/index.js`·`dist/feedback/index.js` 도달 번들 그래프 외부 의존성 0개·`node:*` 0개·비보호 `process.env` 0개, `dist/embedded/index.js` `node:*` 0개와 `@oa-sdk/openapi-projection-contract` 번들 포함, `dist/index.js` 투영 계약 번들, 전체 exports/bin/`.d.ts` 계약) 통과
- `pnpm run check:mcp-spec` (`@modelcontextprotocol/server` 공식 스키마 기반 LTS `2025-11-25` & Modern `2026-07-28`, `memory-stats`, `/sub/:tableId/mcp` 적합성 검증) 통과
- `pnpm run test:golden` (핵심 10대 기능군 골든 데이터셋 3-런타임 교차 검증) 통과 ([GOLDEN_DATASET.md](docs/development/GOLDEN_DATASET.md))
- `pnpm run test:lanes:audit` (Vitest 5 기반 4개 레인 전체 186개 테스트 파일 감사: `parallel-safe` 134 / `serial-only` 37 / `e2e` 5 / `stress` 10) 및 주요 UI·워크플로우·키 발급·보안·MCP 스위트 통과
- 플랫폼 UI (`bun-graph-db/ui` · `<graph-memory-workspace>`, 8대 뷰 · Self-Documentation 허브(`설명서`) · 선언적 외래 키 무결성 `ColumnConfig.reference` · Schema Builder · 자동 완성 GraphQL Query Composer · Graphology Interactive/JSON · `LocalHeadlessClient`/`RemoteHttpClient` 다중 페이지 · CORS · `memory-stats` 정합, 관계 보존 Undo/Redo, 전체 상태 Saved Views `ui_views`), Web Embedded (`bun-graph-db/core` + `IndexedDbSnapshotStorage` + `sql.js`/`sqlite-wasm`), 제로-임베딩 우선 IA, 5-신호 AI Agent Memory 검증 ([PLATFORM_UI_AND_WORKSPACE.md](docs/guides/PLATFORM_UI_AND_WORKSPACE.md), [EMBEDDED_WEB_AND_AI_MEMORY.md](docs/guides/EMBEDDED_WEB_AND_AI_MEMORY.md))
- `pnpm run projection:check` (`oa-sdk` OpenAPI 3.2 스키마 투영 계약) 통과
- `pnpm run benchmark:hotpaths:enforce`, `pnpm run benchmark:hotpaths:ci` 및 `pnpm run benchmark:vector-storage` 통과
- `pnpm run qa:hub:browser`(QA-08 실제 브라우저 CDP 시각·가상화 검증), `pnpm run qa:hub:report`(QA-14 통합 QA 리포트) 및 `pnpm run benchmark:hub:scan`, `pnpm run benchmark:hub:watch`, `pnpm run benchmark:hub:board` 통과
- 배포 템플릿: [Dockerfile](Dockerfile), [deploy/cloudflare/wrangler.jsonc](deploy/cloudflare/wrangler.jsonc), [examples/](examples/README.md) 6종 실전 데모 제공

운영 배포·권한·백업·마이그레이션 기준은 [운영 및 관리 가이드](docs/guides/OPERATIONS_GUIDE.md)를, 초기 평가 이력(역사적 스냅샷)은 [초기 시스템 평가(2026-03-30)](docs/archive/development/SYSTEM_EVALUATION_2026-03-30.md)를 참고하세요.

---

## 🎯 무엇을 할 수 있나요?

### 1. 노코드 스키마 & 외래 키(FK) 설계 (`+ Table`)
Web Studio(`/studio`)에서 코드나 마이그레이션 작성 없이 테이블, 컬럼 타입/필수 여부, 다른 테이블을 가리키는 외래 키(`FK -> targetTable`)를 직접 설계합니다.

### 2. 테이블 자기 설명 허브 (`설명서`)
내가 만든 테이블의 한줄 소개, 컬럼·FK 사전, 5종 카테고리(`사용법`·`가이드`·`구조 명세`·`예시`·`일반 메모`) 버전별 마크다운 문서를 관리하고 `.md` 핸드북으로 내보냅니다. 작성한 설명은 입력 폼 힌트·표 헤더·관계 지도에 즉시 공유됩니다.

### 3. API 코드 없는 자동 완성 입력 (`간편 입력`)
`QueryComposerViewPlugin`이 스키마를 읽어 GraphQL `createNode` / `searchNodes` 템플릿과 입력 폼(FK 대상 드롭다운 포함)을 자동 생성하므로 API를 손수 작성하지 않고도 데이터를 저장·조회할 수 있습니다.

### 4. 전체 구조 시각화 (`관계 지도`: Graphology · GraphiForge ERD)
`Graphology Interactive` 카드 캔버스와 15종 테마 · 9종 라우팅을 지원하는 `GraphiForge` 서버 SVG/DOT 엔진으로 테이블 간 FK 의존성과 노드 관계 체인을 드래그·강조·내보내기할 수 있습니다.

### 5. 그래프 탐색 · 5-신호 AI 메모리 · 듀얼 MCP 연동
BFS/Dijkstra/Tarjan SCC/PageRank 탐색, Tree/DAG 계층 구조, FTS5 + `EmbeddingGemma-2` 하이브리드 검색, AI 장기 메모리와 `/mcp` · `/sub/:tableId/mcp` 및 Stdio MCP(`2026-07-28` / `2025-11-25` LTS)를 기본 제공합니다.

### 6. 브라우저 오프라인 WASM · 단일 노드 엣지 배포
외부 의존성 0개의 `bun-graph-db/core` · `bun-graph-db/ui` SDK로 브라우저(`sql.js` + IndexedDB 스냅샷)와 `Cloudflare Durable Objects` SQLite까지 동일 API로 실행합니다.

### 7. 불변 채번 시퀀스 원장 · 4단계 워크플로우 · TypeSpec(`.tsp`) 양방향 스키마 빌드
Tier 0–3 시퀀스 원장(ASCII `LexoRank`, `SEALED` 불변 원자 산출물, `SEQ-YYYY-NNNN` append-only 확정 원장), 5대 논리 원형 4단계 워크플로우 거버넌스(3문항 판별·5대 정방향 파생·3대 역참조 차단), 제로-의존 양방향 `TypeSpec (.tsp) ↔ EAV` 코덱(`workflow-import-tsp` / `workflow-export-tsp`, `@keyRule` 포함)을 기본 제공합니다 ([상세 가이드](docs/guides/SEQUENCE_LEDGER_AND_WORKFLOW_FRAMEWORK.md)).

### 8. 키 설계 거버넌스 & 단조 키 발급 시스템
4대 키 축 분리, 5대 논리 원형별 채번 위생 검사(`ATOMIC_POSITIONAL_KEY_POLLUTION`·`MASTER_TEMPORAL_KEY_POLLUTION` 차단), 버킷별 직렬화 단조 카운터(`key_counters`), `idempotencyKey` 재생과 2단계 예약/확정/폐기(`RESERVED`→`COMMITTED`\|`VOIDED`), Mod-36 체크 디지트, append-only 감사 원장(`key_issuance_ledger`), REST(`/api/keys/*`)·MCP(`key-*` 8종)·Studio UI(`자동 채번`)를 제공합니다 ([상세 가이드](docs/guides/KEY_DESIGN_AND_ISSUANCE_GUIDE.md)).

### 9. 2계층 가독성 스프레드시트 & 양방향 문서 게이트웨이
`src/application/spreadsheets/`(`deriveSpreadsheetContractFromTypeSpec`, `polishDataTab`, 9단계 `verifySpreadsheetContract`)를 통해 TypeSpec(`schema.tsp`)에서 사람용 전면(노출 탭 + 클릭 가능한 문서 하이퍼링크 열)과 시스템용 후면(숨김·보호 탭 + 접이식 열) 계약을 파생하고, `.xlsx` / Google Sheets ↔ SQLite ↔ 실제 문서(`.md` / Google Docs) 양방향 동기화를 제공합니다 ([상세 가이드](docs/guides/SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md)).

---

## 🏗️ 시스템 구조

**계층화된 헥사고날 설계**로 명확하게 분리:
- **AI 통합 계층**: AI 어시스턴트 인터페이스
- **쿼리 인터페이스 계층**: 타입 안전한 작업
- **비즈니스 로직**: 유스케이스와 도메인 서비스
- **도메인 계층**: 엔티티와 리포지토리 인터페이스
- **인프라 계층**: 저장소 및 구현

---

## 📊 핵심 개념

### 데이터 모델
- **테이블**: 엔티티 스키마 정의
- **노드**: 유연한 속성을 가진 개별 레코드
- **관계**: 노드 간의 타입이 지정된 연결
- **속성**: 강타입 속성
- **템플릿**: 재사용 가능한 쿼리 패턴

### 작업
- **검색**: 속성이나 텍스트로 엔티티 찾기
- **탐색**: 관계를 따라가고 경로 찾기
- **일괄 처리**: 여러 레코드를 원자적으로 처리
- **템플릿 실행**: 매개변수화된 쿼리 실행

---

## 🔧 개발

### 명령어
```bash
pnpm run dev                 # 개발 서버 시작 (tsx watch)
pnpm run test:direct         # 기본 Vitest 테스트 실행
pnpm run test:parallel-safe
pnpm run test:serial-only
pnpm run test:e2e
pnpm run test:stress         # 예약/수동 부하 검증
pnpm run benchmark:hotpaths:ci # 결정적 hot-path 측정과 correctness invariant
pnpm run typecheck           # 타입 검증
pnpm run check:static        # 버전 + lint + 타입 + codegen + build
```

Hot-path 벤치마크는 검색, 그래프 순회, JSONL 다중 페이지 export,
원자적 node/attribute 쓰기, projection cache miss/hit의 median/p95/p99와
SQLite query plan을 함께 기록합니다. 기본 비교는 advisory이며 같은 fixture
schema의 baseline을 넘겨 `--enforce`한 경우에만 회귀를 실패로 처리합니다.
SQLite 자체가 이미 durable하므로 전체 JSONL write autosave는 기본적으로
꺼져 있습니다. 필요한 배포에서만 `JSONL_AUTO_SAVE_ON_WRITE=true`로 명시해
활성화하세요.

### 프로젝트 구조
```
src/
├── application/        # 유스케이스 & 오케스트레이션
├── domain/            # 비즈니스 엔티티 & 인터페이스
├── infrastructure/    # 기술적 구현
└── presentation/      # 인터페이스 계층

tests/
├── unit/              # 도메인/유스케이스 단위 테스트
└── integration/       # 인터페이스 엔드포인트 테스트
```

---

## 📚 문서

### 사용자용
- **[시작 가이드](GETTING_STARTED.md)** - 5분 만에 시작하기
- **[쉬운 실전 사례집 (사내 문서 · 노트)](docs/guides/EASY_USE_CASES_DOCS_AND_NOTES.md)** - 비개발자도 바로 따라 하는 문서·메모·자동 채번 사례 (`pnpm run demo:docs-notes`)
- **[가독성 스프레드시트 · 양방향 문서 게이트웨이](docs/guides/SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md)** - 2계층 시트 분리·`.xlsx`/Google Sheets ↔ DB ↔ 문서 양방향 동기화·9단계 Verify 게이트
- **[용어집](GLOSSARY.md)** - 모든 용어 상세 설명
- **[인터페이스 레퍼런스](docs/api/doc-api-reference.md)** - 전체 작업 스키마
- **[템플릿 가이드](docs/templates/template-system-guide.md)** - 재사용 쿼리 만들기
- **[AI 통합 설정](docs/guides/MCP_SETUP_GUIDE.md)** - Claude 연동

### 개발자 및 운영자용
- **[플랫폼 UI · 작성/시각화 워크스페이스 가이드 (`bun-graph-db/ui`)](docs/guides/PLATFORM_UI_AND_WORKSPACE.md)** - `<graph-memory-workspace>`, 8대 뷰 플러그인(`table`/`docs`/`outline`/`board`/`graph`/`timeline`/`query`/`audit`), Self-Documentation 허브(`설명서`), `FieldEditorRegistry`, Saved Views, CSS 토큰 커스터마이징
- **[에이전트 허브 기본 구성 설계](docs/architecture/agent-hub-design.md)** - 경로 트리·점유·계획·인계·앵커·MCP `hub_*`·훅 계약
- **[점유 프로토콜 v1 정본 명세](docs/architecture/occupancy-protocol.md)** - `Scope` 겹침·`leases`·`X-Lease-Token` 펜싱·신원 바인딩·`workspace_events`·SSE `Last-Event-ID`
- **[성능 모니터링 및 QA 전문 영역](docs/qa/README.md)** - `PM-*`/`QA-*`/`DEF-*`, 기준선, 브라우저 QA, 통합 리포트
- **[Agent Hub & Occupancy Protocol v1 명세 (`managed/specs/09`)](managed/specs/09-agent-hub-and-occupancy-v1-spec.md)** - `managed/` 4계층 SSOT 요구사항과 코드 바인딩
- **[시각화 계약 명세 (`visualization-contract.md`)](docs/architecture/visualization-contract.md)** - `ViewDataSlice`, `IVisualizationPlugin.supports`, Graphology/GraphiForge 인코딩 및 `ViewIntent` 계약
- **[Web Embedded · IA · AI Memory 가이드](docs/guides/EMBEDDED_WEB_AND_AI_MEMORY.md)** - `bun-graph-db/core`·`bun-graph-db/embedded`, IndexedDB, `google/embeddinggemma-2`, 5-신호 메모리
- **[운영 및 관리 가이드](docs/guides/OPERATIONS_GUIDE.md)** - 기동, 역할·테이블 권한, 마이그레이션, 하이브리드 검색, JSONL 재해 복구, 품질 게이트
- **[실전 활용 정의 및 기능 성숙도 매트릭스](docs/guides/USE_CASES_AND_CAPABILITIES.md)** - 11대 활용 시나리오, 계층 구조(Tree/DAG) 가이드, SDL 연결 현황
- **[불변 채번 시퀀스 원장 · 4단계 워크플로우 · TypeSpec(`.tsp`) 가이드](docs/guides/SEQUENCE_LEDGER_AND_WORKFLOW_FRAMEWORK.md)** - Tier 0–3 원장, 4단계 논리 원형 프레임워크, 양방향 `.tsp` 코덱
- **[키 설계 가이드 & 키 발급 시스템 구성 가이드](docs/guides/KEY_DESIGN_AND_ISSUANCE_GUIDE.md)** - 4대 키 축 분리, 원형별 채번 경계, 단조 발급·예약/폐기·`@keyRule`·자동 채번
- **[아키텍처 개요](docs/architecture/overview.md)** - 모듈형 모놀리스 계층과 운영 경계
- **[GraphQL 필드 탐색 계약과 계층 경계](docs/architecture/graph-traversal.md)** - BFS·Dijkstra/Yen·계층 쿼리 계약
- **[Cloudflare 단일 노드 아키텍처 검토](docs/architecture/cloudflare-single-node.md)** - Durable Object SQLite Phase 1 및 `PortableBootstrap`
- **[개발 가이드](docs/development/DEVELOPMENT_ENVIRONMENT_GUIDE.md)** - 기여 & 설정
- **[초기 시스템 평가 · 문서 아카이브](docs/archive/README.md)** - 과거 스냅샷([2026-03-30 평가](docs/archive/development/SYSTEM_EVALUATION_2026-03-30.md)) 및 이력 보관소
- **[스키마 Projection 실험](docs/development/SCHEMA_PROJECTION_EXPERIMENT.md)** - 동적 테이블 스키마를 `$defs`/`$ref` projection으로 만들고 MCP/runtime validation에 연결
- **[테스팅 전략](docs/development/TESTING.md)** - 품질 보증
- **[리포지토리 패턴](docs/architecture/ARCHITECTURE_OVERVIEW.md)** - 데이터 접근

### AI 통합용
- **[MCP 참조](docs/mcp/README.md)** - `2026-07-28` / `2025-11-25` LTS 프로토콜·인증·요청 규약
- **[AI 통합 구조](docs/mcp/MCP_SYSTEM_ARCHITECTURE.md)** - 프로토콜 구현
- **[도구 생성](docs/architecture/MCP_TEMPLATE_ARCHITECTURE.md)** - 템플릿-도구 변환
- **[스키마 탐색](docs/guides/MCP_EXAMPLES.md)** - 동적 기능 노출
- **[사용 예제](docs/samples/template-execution-patterns.md)** - 일반 패턴

---

## 🔌 Claude AI 연동 설정

### 전역 템플릿 관리
테이블 간 작업을 위한 루트 서버 구성:

```bash
claude mcp add --transport http graph-root http://localhost:4141/mcp
```

**기능:**
- 템플릿 생성 및 관리
- 테이블 간 검색
- 전역 쿼리 실행
- 시스템 관리

### 테이블별 작업
격리된 작업을 위한 테이블별 서버 구성:

```bash
# 예시: 특정 테이블 추가
claude mcp add --transport http my-table http://localhost:4141/sub/my-table-id/mcp
```

**기능:**
- 테이블 범위 쿼리
- 노드 작업
- 관계 관리
- 템플릿 실행

**테이블 격리의 이점:**
- **보안**: 작업이 하나의 테이블로 제한됨
- **조직화**: 명확한 도구 분리
- **성능**: 집중된 기능 세트
- **유연성**: 테이블별 맞춤 설정

---

## 📊 시스템 상태

### 현재 지표
```
✅ Build / Typecheck / Lint: 통과
✅ 핵심 서버 경로: 검증됨
├── REST health: 검증됨
├── GraphQL healthCheck: 검증됨
├── MCP (`2026-07-28` / `2025-11-25` LTS): 검증됨
├── createTable → tableByIdentifier: 검증됨
├── createNode → searchNodes: 검증됨
└── table-scoped MCP route (`/sub/:tableId/mcp`): 검증됨

✅ 전체 `pnpm run test`: 통과
✅ 기본 품질 게이트: build + typecheck + lint + lane tests 통과
```

### 알려진 제한사항
- 파일 기반 저장소 (단일 작성자)
- 수평 확장 없음 (단일 프로세스)
- 파일 기반 백업만
- 인프로세스 트랜잭션 관리

---

## 🚀 다음 단계

### 새 사용자를 위해
1. 빠른 시작 섹션 검토
2. 쿼리 인터페이스 탐색
3. 예제 쿼리 시도 (인터페이스 레퍼런스 참조)
4. 첫 테이블 만들기

### 개발자를 위해
1. 아키텍처 개요 읽기
2. 테스트 스위트 실행
3. 코드 구조 검토
4. 기여 가이드라인 확인

### AI 통합을 위해
1. AI 통합 서버 설정
2. 도구 탐색 테스트
3. 샘플 작업 실행
4. 통합 패턴 검토

---

## 🔧 문제 해결

### 일반적인 문제

**서버가 시작되지 않음**
- 포트 4141 사용 가능 여부 확인
- 저장소 초기화 확인
- 서버 로그 검토

**쿼리 인터페이스 오류**
- 쿼리 인터페이스 탐색기에서 스키마 확인
- 쿼리 문법 검증
- 스키마에서 필드 사용 가능 여부 확인

**저장소 문제**
- `node --import tsx scripts/init-database.ts`로 초기화
- `./data/` 디렉토리 권한 확인
- 손상된 경우 삭제 후 재초기화

### 도움 받기
- 상세한 오류는 서버 로그 확인
- `http://localhost:4141/graphql`에서 쿼리 인터페이스 탐색기 사용
- `docs/` 디렉토리의 문서 검토

---

## 📖 핵심 개념

- **헥사고날 아키텍처**: 포트 & 어댑터 패턴
- **도메인 주도 설계**: 비즈니스 로직 조직화
- **리포지토리 패턴**: 데이터 접근 추상화
- **의존성 주입**: 서비스 구성
- **템플릿 엔진**: 쿼리 매개변수화
- **AI 통합 프로토콜**: AI 도구 통합 표준

---

## 📄 라이선스

MIT License - 자세한 내용은 [LICENSE](LICENSE) 파일 참조
