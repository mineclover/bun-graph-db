# Bun Graph DB - Architecture Overview

> [!NOTE] 정본 문서 안내
> 현재 구현 기준 아키텍처, 보안 경계, 마이그레이션 `v1..v17`, MCP·검색 동작의 정본 설명은 [docs/architecture/overview.md](./overview.md), 에이전트 허브와 점유 계약은 [agent-hub-design.md](./agent-hub-design.md)와 [occupancy-protocol.md](./occupancy-protocol.md)를 확인하세요.

## 🎯 Project Vision

Bun Graph DB는 **Node.js 26 LTS (`node:sqlite`) 기반의 그래프 관계형 데이터 저장소**입니다. 동일한 코어를 포터블 `ISqliteDatabase` 포트([SqlitePort.ts](../../src/infrastructure/database/sqlite/SqlitePort.ts))를 통해 Cloudflare Durable Objects SQLite와 브라우저 WASM(`sql.js`/`sqlite-wasm`)에서도 실행하며, GraphQL·REST·MCP 통합 인터페이스와 웹 기반 작성·시각화 UI를 제공합니다.

## 🏗️ 4-Layer Architecture

```text
┌─────────────────────────────────────────────────────────────┐
│              Presentation Layer (src/presentation/)         │
│  GraphQL Yoga · REST /api/* · MCP /mcp · /sub/:tableId/mcp  │
│  SSE (/api/hub/events · /api/workspace/events) · Studio UI  │
├─────────────────────────────────────────────────────────────┤
│              Application Layer (src/application/)           │
│  Use Cases · AccessControl · Schema Gate · Agent Hub        │
│  Occupancy Core/Store · Workspace CRDT · Row Concurrency    │
├─────────────────────────────────────────────────────────────┤
│                 Domain Layer (src/domain/)                  │
│  Entities · Repository Ports · Graph Traversal · Hierarchy  │
│  Graph Analytics (SCC · PageRank)                          │
├─────────────────────────────────────────────────────────────┤
│            Infrastructure Layer (src/infrastructure/)       │
│  SqliteAdapter (node:sqlite) · DoSqliteAdapter ·            │
│  Migrations v1..v17 · FTS5 · Embeddings · Backup · DI      │
└─────────────────────────────────────────────────────────────┘
```

- **데이터 저장소**: 단일 SQLite 파일 기반이며 `node:sqlite`(`DatabaseSync`)를 기본 런타임으로 사용합니다. `schema_migrations` 원장으로 순방향 마이그레이션 `v1..v17`을 트랜잭션 단위로 적용합니다.
- **그래프 모델**: `tables`·`nodes`·`attributes`·`node_attributes`·`relation_types`·`node_relations`·`templates` 등 동적 스키마(EAV) 위에 BFS·Dijkstra·Tarjan SCC·PageRank·계층 탐색을 제공합니다.
- **검색**: FTS5(`node_search_fts`, `node_attribute_search_fts`), `node_attributes.value_num` 부분 B-Tree 인덱스, 영속 `Float32Array` 임베딩(`node_embeddings`)을 RRF 하이브리드 검색으로 결합합니다.
- **실시간 이벤트**: **SSE + 영속 `workspace_events`/`workspace_event_seq`(`v16`)** 를 사용하며 `Last-Event-ID` 커서 재개와 보존 기간 정리를 지원합니다.
- **에이전트 조율**: 에이전트 허브와 점유 프로토콜 v1이 통합 `leases` 테이블(`v15`), `X-Lease-Token`(`claimId:epoch`) 펜싱, 신원 바인딩을 제공하고 마이그레이션 `v17`에서 레거시 점유 테이블(`agent_workspace_claims`, `node_locks`)을 퇴역시킵니다.
- **플랫폼 UI**: `/studio`에서 8대 뷰(`table`, `docs`, `outline`, `board`, `graph`, `timeline`, `query`, `audit`)를 제공하며, `/studio/hub`(경로 트리)와 `/studio/occupancy`(행·셀 점유 보드)가 허브·워크스페이스 상태를 실시간으로 표시합니다.

## 🌐 External Interfaces

| 경로 | 역할 |
| --- | --- |
| `/graphql` | GraphQL Query/Mutation API 및 GraphiQL 탐색기 |
| `/api/*` | REST API (`/api/hub/*`, `/api/workspace/*`, `/api/concurrency/*`, `/api/keys/*`, `/api/diagrams/*`, `/api/openapi` 포함) |
| `/mcp` | 루트 MCP Streamable HTTP (`2026-07-28` + `2025-11-25` LTS) |
| `/sub/:tableId/mcp` | 테이블 격리 MCP |
| `/studio`, `/studio/hub`, `/studio/occupancy` | 웹 스튜디오, 에이전트 허브 트리, 점유 보드 |
| `/health`, `/api/health`, `/metrics` | 상태 확인, 운영 메트릭 |

## 🔧 Current Commands & Tooling

- **런타임**: Node.js 26 LTS(`>=26.0.0`) + `pnpm` 12.21.0, TypeScript 7, Vitest 5
- **린트·포맷**: **Biome** (`check:biome`, `lint`, `format`, `check:write`)으로 린트와 포맷을 통일합니다.

```bash
pnpm install
node --import tsx scripts/init-database.ts
pnpm run dev                         # 개발 서버 (기본 포트 4141)

pnpm run check:static                # check:embedded + check:docs + ci:versions + check:biome + typecheck + typecheck:contract + typecheck:benchmark + check:codegen + build
pnpm run test                        # Vitest 5 전체 4개 레인
pnpm run test:lanes:audit            # 186개 테스트 파일 레인 감사
pnpm run test:golden                 # 골든 데이터셋 3-런타임 검증
pnpm run projection:check            # OpenAPI 3.2 투영 계약 검증
pnpm run benchmark:hotpaths:enforce  # 핫패스 기준선 회귀 게이트
pnpm run demo:hub                    # 에이전트 허브 경로 점유 시뮬레이터
pnpm run demo:occupancy              # 워크스페이스 행·셀 점유 시뮬레이터
pnpm run qa:hub:browser              # 실제 브라우저 시각·가상화 QA
pnpm run qa:hub:report               # 통합 QA 리포트 생성
```

## 📚 Documentation Links

- **[아키텍처 개요](./overview.md)** - 계층, 요청 경로, 보안 경계, 마이그레이션, 운영 제약
- **[에이전트 허브 설계](./agent-hub-design.md)** - 경로 트리, 점유, 계획, 인계, 훅, MCP `hub_*`
- **[점유 프로토콜 v1](./occupancy-protocol.md)** - `Scope` 겹침, `leases`, `X-Lease-Token`, `workspace_events`, SSE `Last-Event-ID`
- **[성능 모니터링 및 QA](../qa/README.md)** - 기준선, `QA-*`/`DEF-*`, 벤치마크, 브라우저 QA
- **[Agent Hub & Occupancy Protocol v1 명세](../../managed/specs/09-agent-hub-and-occupancy-v1-spec.md)** - `managed/` SSOT 요구사항
- **[문서 인덱스](../README.md)** - 전체 문서 지도
- **[운영 및 관리 가이드](../guides/OPERATIONS_GUIDE.md)** - 배포, 권한, 마이그레이션, 백업
- **[테스트 가이드](../development/TESTING.md)** - Vitest 5 레인과 CI 검증

## 📜 License

MIT License - 자세한 내용은 [LICENSE](../../LICENSE) 파일을 참조하세요.
