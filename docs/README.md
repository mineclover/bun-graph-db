---
docType: navigation
sourceLocale: ko
canonical: true
lastVerified: "2026-12-21"
---

# Bun Graph DB 문서

운영 경계와 완료 조건은 [운영 준비도 명세](../specs/008-production-readiness/spec.md)를 기준으로 한다. 시스템 구성과 선택의 이유는 [아키텍처 개요](./architecture/overview.md)에서 설명하며, 실제 배포·보안·마이그레이션·백업·점검 절차는 [운영 및 관리 가이드](./guides/OPERATIONS_GUIDE.md)에 정리되어 있다.

## 문서 간 역할 매핑 매트릭스 (Inter-Document SSOT Role Matrix)

| 계층 / 영역 | 정본 (SSOT) 문서 | 역할 및 독자 | 검증 기준 |
| --- | --- | --- | --- |
| **사용자 온보딩 · 용어** | [README.md](../README.md) · [GETTING_STARTED.md](../GETTING_STARTED.md) · [GLOSSARY.md](../GLOSSARY.md) | 5분 Web Studio 실습, CLI/서버 기동, 용어 사전 | 수동 점검 · 링크 검사 |
| **4-Layer 실행형 명세 (`managed/`)** | [managed/README.md](../managed/README.md) (`specs/01~08`) · [DOCUMENTATION-GUIDE.md](../managed/DOCUMENTATION-GUIDE.md) | 코드 AST 심볼과 1:1 결속(`SpecGraph`)된 기획/명세/구현 SSOT | `ttsc-doc sync --check` · `route graph-lint` |
| **정본 가이드 · 계약 (`docs/`, 25종)** | [PLATFORM_UI_AND_WORKSPACE.md](./guides/PLATFORM_UI_AND_WORKSPACE.md) · [EASY_USE_CASES_DOCS_AND_NOTES.md](./guides/EASY_USE_CASES_DOCS_AND_NOTES.md) · [SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md](./guides/SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md) · [SEQUENCE_LEDGER_AND_WORKFLOW_FRAMEWORK.md](./guides/SEQUENCE_LEDGER_AND_WORKFLOW_FRAMEWORK.md) · [KEY_DESIGN_AND_ISSUANCE_GUIDE.md](./guides/KEY_DESIGN_AND_ISSUANCE_GUIDE.md) · [agent-hub-design.md](./architecture/agent-hub-design.md) · [visualization-contract.md](./architecture/visualization-contract.md) · [occupancy-protocol.md](./architecture/occupancy-protocol.md) · [OPERATIONS_GUIDE.md](./guides/OPERATIONS_GUIDE.md) · [USE_CASES_AND_CAPABILITIES.md](./guides/USE_CASES_AND_CAPABILITIES.md) · [성능 모니터링·QA](./qa/README.md) · [MCP 참조](./mcp/README.md) | UI/시각화 계약, 사내 문서·노트 입문 사례, 가독성 스프레드시트·양방향 문서 게이트웨이, 시퀀스 원장·워크플로우·`.tsp` 양방향 코덱, 키 설계·단조 발급 시스템, 에이전트 허브 설계, 점유 프로토콜 v1, 운영·보안·백업, 활용 매트릭스, 성능 모니터링/QA, MCP 규약 | `pnpm run check:docs` · `check-docs.test.ts` |
| **실행 데모 (`examples/`)** | [examples/README.md](../examples/README.md) (Role 1~6) | MCP · Spec Lineage · WASM Studio · Cloudflare DO · GraphiForge · 사내 문서/노트 데모 | `pnpm run demo:all` · `check:docs` |
| **아카이브 (`docs/archive/`)** | [docs/archive/README.md](./archive/README.md) (21종) | 완료된 과거 마일스톤, 구형 로드맵, 초기 스냅샷 평가 분리 보관 | 링크 무결성 유지 |

## 시작하기와 사용법

- [5분 시작 가이드 (Web Studio 4단계 · GraphQL · MCP)](../GETTING_STARTED.md)
- [쉬운 실전 사례집 (사내 문서 · 팀/개인 노트)](./guides/EASY_USE_CASES_DOCS_AND_NOTES.md)
- [핵심 용어집 (테이블 · 외래키 · 설명서 · 간편 입력 · 관계 지도)](../GLOSSARY.md)
- [플랫폼 UI · 작성/시각화 워크스페이스 가이드 (`bun-graph-db/ui`)](./guides/PLATFORM_UI_AND_WORKSPACE.md)

## ttsc-doc 4계층 SSOT 명세 그래프 (`managed/`)

- [4-Layer SSOT 인덱스 (`managed/README.md`)](../managed/README.md) · [작성 가이드북 (`DOCUMENTATION-GUIDE.md`)](../managed/DOCUMENTATION-GUIDE.md)
- [기획 의도 (`design`)](../managed/design/01-product-intent.md) · [핵심 아키텍처 명세](../managed/specs/01-architecture-spec.md) · [자기 설명 허브 명세](../managed/specs/02-studio-self-doc-spec.md) · [FK · 간편 입력 · 그래프 명세](../managed/specs/03-schema-fk-graphology-spec.md) · [MCP · HTTP API 명세](../managed/specs/04-mcp-and-api-spec.md) · [이식성 · 백업 명세](../managed/specs/05-persistence-and-ops-spec.md) · [워크스페이스 CRDT v2 명세](../managed/specs/06-workspace-crdt-spec.md) · [워크스페이스 MCP 명세](../managed/specs/07-workspace-mcp-tools-spec.md) · [워크스페이스 시각화·QA 명세](../managed/specs/08-workspace-visualizer-qa-spec.md) · [에이전트 허브·점유 프로토콜 v1 명세](../managed/specs/09-agent-hub-and-occupancy-v1-spec.md)

## 운영과 개발

- [시각화 계약 명세 (`What` & `How`: 뷰 플러그인 · Graph/ERD · 인코딩 규칙)](./architecture/visualization-contract.md)
- [운영 및 관리 가이드](./guides/OPERATIONS_GUIDE.md)
- [실전 활용 정의 및 기능 성숙도 매트릭스](./guides/USE_CASES_AND_CAPABILITIES.md)
- [가독성 스프레드시트 · 양방향 문서 게이트웨이 가이드](./guides/SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md)
- [불변 채번 시퀀스 원장 · 4단계 워크플로우 · TypeSpec(`.tsp`) 양방향 가이드](./guides/SEQUENCE_LEDGER_AND_WORKFLOW_FRAMEWORK.md)
- [키 설계 가이드 & 키 발급 시스템 구성 가이드](./guides/KEY_DESIGN_AND_ISSUANCE_GUIDE.md)
- [Web Embedded · EmbeddingGemma-2 · IA · AI Memory 가이드](./guides/EMBEDDED_WEB_AND_AI_MEMORY.md)
- [운영 준비도 명세](../specs/008-production-readiness/spec.md)
- [아키텍처 개요](./architecture/overview.md)
- [Cloudflare 단일 노드 아키텍처 검토](./architecture/cloudflare-single-node.md)
- [GraphQL 필드 탐색 계약과 계층 경계](./architecture/graph-traversal.md)
- [구현과 연결되는 문서 관리](./development/DOCUMENTATION_POLICY.md)
- [벡터 검색과 대규모 저장소 비교 기준선](./architecture/vector-and-storage-comparison.md)
- [에이전트 허브 기본 구성 설계](./architecture/agent-hub-design.md)
- [점유 프로토콜 v1 (정본 명세)](./architecture/occupancy-protocol.md)
- [성능 모니터링 및 QA 전문 영역 (`docs/qa/`)](./qa/README.md) · [기능 리스트](./qa/feature-list.md) · [평가 기준](./qa/evaluation-criteria.md)
- [MCP 참조](./mcp/README.md)
- [의존성 업데이트 정책](./development/DEPENDENCY_UPDATE_WAVES.md)
- [테스트 가이드](./development/TESTING.md)
- [골든 테스트 데이터셋](./development/GOLDEN_DATASET.md)
- [개발 환경](./development/DEVELOPMENT_ENVIRONMENT_GUIDE.md)

## API와 데이터 작업

- [API 참조](./api/doc-api-reference.md)
- [GraphQL 스키마](./api/graphql/)
- [Query Template 명세](./api/QUERY_TEMPLATES_SPEC.md)
- [빠른 Import/Export 안내](./guides/QUICK_START_IMPORT_EXPORT.md)
- [Template 시스템 가이드](./templates/template-system-guide.md)

## 실행 데모 (`examples/`)

- **[전체 실행 데모 허브 (`examples/README.md`)](../examples/README.md)** — `pnpm run demo:all` · 포트 규칙 · 샘플 설정
- **[Role 1: Local AI Agent Memory & Stdio MCP](../examples/mcp-ai-memory/README.md)** (`pnpm run demo:mcp`, Studio `:8411`)
- **[Role 2: Spec Lineage, Dependency Impact & OpenAPI](../examples/spec-lineage-openapi/README.md)** (`pnpm run demo:spec -- --serve --port 8412`)
- **[Role 3: Browser Offline Embedded Platform (`./core` + `./ui`)](../examples/web-embedded-ia-memory/README.md)** (`pnpm run demo:web -- --serve --port 8413`)
- **[Role 4: Cloudflare Durable Objects Edge Hub](../examples/cloudflare-do-worker/README.md)** (`pnpm run demo:cf -- --serve --port 8414`)
- **[Role 5: Graph & Schema ERD Diagramming (GraphiForge Bridge)](../examples/graphiforge-styled-diagrams/README.md)** (`pnpm run demo:diagram`)
- **[Role 6: 쉬운 사내 문서 & 팀/개인 노트 (`company-docs-and-notes`)](../examples/company-docs-and-notes/README.md)** (`pnpm run demo:docs-notes -- --serve --port 8415`)

## 기록과 보조 자료

### 일반 · 아키텍처 보조 문서
- [AI 프롬프트 가이드](./AI_PROMPT_GUIDE.md)
- [AI Metadata 시스템](./architecture/AI_METADATA_SYSTEM.md)
- [백업 · 복원 아키텍처](./architecture/BACKUP_RESTORE_ARCHITECTURE.md)
- [레이어 관리 가이드](./architecture/LAYER_MANAGEMENT_GUIDE.md)

### 템플릿 · 도구 · 워크플로우
- [GraphQL 템플릿 실행 가이드](./templates/EXECUTE_TEMPLATE_WITH_GRAPHQL.md)
- [템플릿 명명 · 작성 규약](./templates/TEMPLATE_CONVENTIONS.md)
- [템플릿 검증 · 동기화 프로세스](./templates/TEMPLATE_VALIDATION_AND_SYNC_PROCESS.md)
- [To-Do 템플릿 가이드](./templates/todo-templates-guide.md)
- [테스트 격리 전략](./tooling/TEST_ISOLATION_STRATEGY.md)
- [배치 작업 가이드](./tooling/batch-operations.md)
- [스크립트 카탈로그](./tooling/scripts.md)
- [테이블 패키지 Export/Import 시스템](./tooling/table-package-system.md)
- [워크플로우 인덱스](./workflows/WORKFLOW_INDEX.md)

### 개발 설계 · 규약 참고 및 아카이브
- [의존성 주입 사양](./development/DEPENDENCY_INJECTION_SPEC.md)
- [폴더 구조 안내](./development/FOLDER_STRUCTURE.md)
- [전체 OpenAPI 문서 범위](./development/FULL_OPENAPI_DOCUMENT_SCOPE.md)
- [복잡 템플릿 재생성 안내](./development/README-recreate-complex-templates.md)
- [관계 타입 명명 규약](./development/RELATION_TYPE_NAMING_CONVENTION.md)
- [공유 스키마 엔진 경계](./development/SHARED_SCHEMA_ENGINE_BOUNDARY.md)
- [단방향 표 동기화(Tabular Sync) 리뷰 할 일](./development/TABULAR_SYNC_REVIEW_TODO.md)
- [템플릿 GraphQL 상호작용 가이드](./development/TEMPLATE_GRAPHQL_INTERACTION_GUIDE.md)
- **[문서 아카이브 (`docs/archive/`, 21개)](./archive/README.md)** — 완료된 과거 로드맵([`PRIORITY_DEVELOPMENT_ROADMAP`](./archive/development/PRIORITY_DEVELOPMENT_ROADMAP.md)), 과거 버그 리포트([`2025-01-09`](./archive/development/graphql-api-bug-report-20250109.md)), 초기 평가([`2026-03-30`](./archive/development/SYSTEM_EVALUATION_2026-03-30.md)), 구 백업 문서 보관소
- 예제와 샘플은 [samples](./samples/)에서 확인한다.
