---
title: Bun Graph DB Documentation Index (4-layer)
source: index.ts
---

# [[ProjectOverview]]

이 문서는 **Bun Graph DB**의 `4-layer` (`ttsc-doc 1.1.0` + `md-meta-wire/v1`) SSOT 명세·코드 그래프 라우팅 허브입니다.

- [문서 작성 가이드북 (`DOCUMENTATION-GUIDE.md`)](./DOCUMENTATION-GUIDE.md)
- [기획 · 디자인 의도 (`design/`)](./design/01-product-intent.md): [[ProductIntent]]
- 정형 섹션 명세 (`specs/`):
  - [핵심 아키텍처 명세](./specs/01-architecture-spec.md): [[ArchitectureSpec]]
  - [Web Studio 자기 설명 허브 명세](./specs/02-studio-self-doc-spec.md): [[StudioSelfDocSpec]]
  - [선언적 FK · 간편 입력 · 그래프 시각화 명세](./specs/03-schema-fk-graphology-spec.md): [[SchemaFkGraphologySpec]]
  - [MCP 도구 · Stdio · HTTP 서버 권한 명세](./specs/04-mcp-and-api-spec.md): [[McpAndApiSpec]]
  - [포터블 런타임 · 백업 · 스냅샷 명세](./specs/05-persistence-and-ops-spec.md): [[PersistenceAndOpsSpec]]
  - [에이전트 워크스페이스 CRDT v2 · 점유 · 이벤트 스트림 명세](./specs/06-workspace-crdt-spec.md): [[WorkspaceCrdtSpec]]
  - [워크스페이스 MCP 도구 명세 (`workspace_*`)](./specs/07-workspace-mcp-tools-spec.md): [[WorkspaceMcpToolsSpec]]
  - [워크스페이스 시각화 · 브라우저 QA · 거버넌스 정렬 명세](./specs/08-workspace-visualizer-qa-spec.md): [[WorkspaceVisualizerQaSpec]]
  - [에이전트 허브 경로 점유 · 점유 프로토콜 v1 명세](./specs/09-agent-hub-and-occupancy-v1-spec.md): [[AgentHubOccupancySpec]]
- [시스템 구현 (`engineering/`)](./engineering/01-system-implementation.md): [[SystemImplementation]]
- [레퍼런스 카탈로그 (`reference/`)](./reference/README.md): [[ReferenceCatalog]]

---

## Backlinks

### Referenced By

- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11
- [[ReferenceCatalog]] → managed/reference/README.md:7
- [[ArchitectureSpec]] → managed/specs/01-architecture-spec.md:9

### Implemented By

- ProjectOverview → index.ts:1

