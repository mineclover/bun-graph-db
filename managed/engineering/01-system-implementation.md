---
title: Bun Graph DB System Implementation Specification
type: engineering-spec
track: engineering
implementsDesign: "[[ProductIntent]]"
source: src/core/HeadlessGraphDb.ts
---

# [[SystemImplementation]]

> 상위 기획 의도: [[ProductIntent]] · 정형 명세: [[ArchitectureSpec]], [[StudioSelfDocSpec]], [[SchemaFkGraphologySpec]], [[McpAndApiSpec]], [[PersistenceAndOpsSpec]], [[WorkspaceCrdtSpec]], [[WorkspaceMcpToolsSpec]], [[WorkspaceVisualizerQaSpec]], [[AgentHubOccupancySpec]] · 전체 허브: [[ProjectOverview]]

## 1. 아키텍처 모듈 배치

- **코어 & 도메인 (`src/core/`, `src/domain/`)**: 제로 의존 `createHeadlessGraphDb` (`src/core/HeadlessGraphDb.ts`), 엔티티(`Table`, `Attribute`, `Node`, `Doc`), `ColumnConfig` 값 객체.
- **공유 유틸리티 (`src/shared/`)**: 순수 오류 포매터 `toErrorMeta` / `getErrorMessage` (`src/shared/utils/errorHelpers.ts` — `domain`/`application`/`infrastructure`가 `presentation/http`를 역참조하지 않도록 계층 분리; `presentation/http/utils/errorHelpers.ts`는 하위 호환 re-export만 유지).
- **애플리케이션 (`src/application/services/`)**: `InformationArchitectureService`, `ForeignKeyIntegrityService`, `GraphologyExporter`, `DiagramDotExporter`, `AiMemoryService`, `McpToolRegistry`, 순환 없는 정렬 코어 `SortStrategyCore.ts` (`ttsc-doc route graph-lint` import cycle 0건 검증).
- **점유·허브 조율 (`src/application/occupancy/`, `src/application/hub/`)**: `node:*` 의존 없는 포터블 `Scope` 코어(`normalizeScope`, `overlaps`, `covers`)와 `LeaseStore`·`FencingToken`, 경로 색인·미러·앵커 점유를 담당하는 `PathIndexService`·`PathOccupancyService`·`SpaceMirror`·`AnchorExtractor`·`WriteReportService`가 경로·행·앵커 점유와 인계를 제공합니다([[WorkspaceCrdtSpec]], [[WorkspaceMcpToolsSpec]], [[WorkspaceVisualizerQaSpec]], [[AgentHubOccupancySpec]]).
- **인프라 (`src/infrastructure/`)**: Node 26 `node:sqlite`, WASM SQLite (`WebSqliteAdapter`), Cloudflare DO SQLite (`DoSqliteAdapter`), `IndexedDbSnapshotStorage`, `GraphiForgeBridge`.
- **표현 계층 (`src/presentation/`)**: 4계층 Web Studio UI (`src/presentation/ui/`), GraphQL/REST 서버 (`StandaloneServer.ts`), HTTP/Stdio MCP 서버, 실시간 허브·점유 뷰어(`/studio/hub`, `/studio/occupancy`)와 허브·워크스페이스 REST/SSE 표면(`HubRoutes`, `WorkspaceRoutes`, `WorkspaceBoardRoutes`, `WorkspaceEventStream`), 영속 이벤트 원장 `SqliteWorkspaceEventStore`.
- **강제 지점·운영 스크립트**: Claude Code 훅 `bin/agent-hub-hook`, Git 훅 `scripts/hub-pre-commit`이 경로 점유 검사·쓰기 보고·세션 종료 중단과 `X-Lease-Token`·`AGENT_HUB_SUBJECT` 신원 접두사를 공유합니다([[AgentHubOccupancySpec]]).

## 2. 검증 및 게이트 명령

```bash
pnpm run generate:embedded && pnpm run check:static && pnpm run release:check && pnpm run lint
npx vitest run tests/unit/schema-fk-graphology-composer.test.ts tests/unit/platform-ui-architecture.test.ts tests/unit/check-docs.test.ts
ttsc-doc sync --check --cwd .
ttsc-doc route graph-lint --cwd .
```

> 정적 게이트(`check:biome`)는 `index.ts src tests/unit tests/e2e tests/comprehensive` 디렉터리와 `package.json`에 나열된 스크립트·설정·예제 파일(`scripts/ci-versions.ts`, `scripts/check-docs.ts`, `scripts/generate-embedded-assets.ts`, `scripts/emit-dts.ts`, `scripts/check-release-artifacts.ts`, `scripts/check-codegen.ts`, `scripts/test-lanes.ts`, `scripts/export-oa-sdk-projection-artifacts.ts`, `scripts/benchmark-hotpaths.ts`, `scripts/benchmark-vector-storage.ts`, `scripts/fixtures/oa-sdk-projection-fixture.ts`, `tests/fixtures/golden/golden-loader.ts`, `tests/contract/oa-sdk-projection-artifacts.test.ts`, `deploy/cloudflare/worker.ts`, `package.json`, `tsconfig.contract.json`, `tsconfig.dts.json`, `scripts/tsconfig.benchmark.json`, `vitest.config.ts`, `tsup.config.ts`, `examples/company-docs-and-notes/sheet-contract.ts`, `examples/company-docs-and-notes/export-sheets-workbook.ts`, `examples/company-docs-and-notes/polish-google-sheet.ts`, `examples/company-docs-and-notes/sync-sheet-state.ts`, `examples/company-docs-and-notes/gateway-sync.ts`, `examples/company-docs-and-notes/demo.ts`) 전체에 `--error-on-warnings`를 적용하며, `ttsc-doc` SSOT는 `ttsc-doc 1.1.0` 기준과 동기화되어 있습니다.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:22
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[ArchitectureSpec]] → managed/specs/01-architecture-spec.md:9

### Implemented By

- SystemImplementation → src/core/HeadlessGraphDb.ts:1

