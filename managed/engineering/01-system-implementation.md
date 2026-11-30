---
title: Bun Graph DB System Implementation Specification
type: engineering-spec
track: engineering
implementsDesign: "[[ProductIntent]]"
source: src/core/HeadlessGraphDb.ts
---

# [[SystemImplementation]]

> 상위 기획 의도: [[ProductIntent]] · 정형 명세: [[ArchitectureSpec]], [[StudioSelfDocSpec]], [[SchemaFkGraphologySpec]], [[McpAndApiSpec]], [[PersistenceAndOpsSpec]] · 전체 허브: [[ProjectOverview]]

## 1. 아키텍처 모듈 배치

- **코어 & 도메인 (`src/core/`, `src/domain/`)**: 제로 의존 `createHeadlessGraphDb` (`src/core/HeadlessGraphDb.ts`), 엔티티(`Table`, `Attribute`, `Node`, `Doc`), `ColumnConfig` 값 객체.
- **공유 유틸리티 (`src/shared/`)**: 순수 오류 포매터 `toErrorMeta` / `getErrorMessage` (`src/shared/utils/errorHelpers.ts` — `domain`/`application`/`infrastructure`가 `presentation/http`를 역참조하지 않도록 계층 분리; `presentation/http/utils/errorHelpers.ts`는 하위 호환 re-export만 유지).
- **애플리케이션 (`src/application/services/`)**: `InformationArchitectureService`, `ForeignKeyIntegrityService`, `GraphologyExporter`, `DiagramDotExporter`, `AiMemoryService`, `McpToolRegistry`, 순환 없는 정렬 코어 `SortStrategyCore.ts` (`ttsc-doc route graph-lint` import cycle 0건 검증).
- **인프라 (`src/infrastructure/`)**: Node 26 `node:sqlite`, WASM SQLite (`WebSqliteAdapter`), Cloudflare DO SQLite (`DoSqliteAdapter`), `IndexedDbSnapshotStorage`, `GraphiForgeBridge`.
- **표현 계층 (`src/presentation/`)**: 4계층 Web Studio UI (`src/presentation/ui/`), GraphQL/REST 서버 (`StandaloneServer.ts`), HTTP/Stdio MCP 서버.

## 2. 검증 및 게이트 명령

```bash
pnpm run generate:embedded && pnpm run check:static && pnpm run release:check && pnpm run lint
npx vitest run tests/unit/schema-fk-graphology-composer.test.ts tests/unit/platform-ui-architecture.test.ts tests/unit/check-docs.test.ts
ttsc-doc sync --check --cwd /Users/junwoobang/workflow/oa-sdk/references/bun-graph-db
ttsc-doc route graph-lint --cwd /Users/junwoobang/workflow/oa-sdk/references/bun-graph-db
```

> 정적 게이트(`check:biome`)는 `index.ts src tests/unit/schema` 전체에 `--error-on-warnings`를 적용하며, `ttsc-doc` SSOT는 `ttsc@0.38.4` 기준과 동기화되어 있습니다.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:18
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[ArchitectureSpec]] → managed/specs/01-architecture-spec.md:9

### Implemented By

- SystemImplementation → src/core/HeadlessGraphDb.ts:1

