# Bun Graph DB Runnable Demos & Link Hub

[← Repository README](../README.md) · [Docs Index](../docs/README.md) · [Platform UI Guide](../docs/guides/PLATFORM_UI_AND_WORKSPACE.md)

Every product role in **Bun Graph DB** has a self-contained runnable demo under `examples/`. Use this hub to jump between individual demos, entry files, port assignments, and canonical guides.

## Role Demos

| # | Role & Demo | Command | Live Port / Surface | Demo Files | Primary Guides |
| --- | --- | --- | --- | --- | --- |
| **1** | **Local AI Agent Long-Term Memory & ADR Hub**<br>([mcp-ai-memory](./mcp-ai-memory/README.md)) | `pnpm run demo:mcp` | Studio `:8411` (`/studio`), Stdio MCP | [`demo.ts`](./mcp-ai-memory/demo.ts), [`claude_desktop_config.json`](./mcp-ai-memory/claude_desktop_config.json) | [MCP 참조](../docs/mcp/README.md), [AI Memory 가이드](../docs/guides/EMBEDDED_WEB_AND_AI_MEMORY.md) |
| **2** | **Spec Lineage, Dependency Impact & OpenAPI**<br>([spec-lineage-openapi](./spec-lineage-openapi/README.md)) | `pnpm run demo:spec -- --serve --port 8412` | Studio `:8412/studio`, `/api/openapi`, `/graphql`, `/sub/:tableId/mcp` | [`demo.ts`](./spec-lineage-openapi/demo.ts) | [실전 활용 가이드](../docs/guides/USE_CASES_AND_CAPABILITIES.md), [그래프 탐색 계약](../docs/architecture/graph-traversal.md) |
| **3** | **Browser Offline-First Embedded Workspace (`./core` + `./ui`)**<br>([web-embedded-ia-memory](./web-embedded-ia-memory/README.md)) | `pnpm run demo:web -- --serve --port 8413` | Browser UI `:8413/` (`sql.js` + `<graph-memory-workspace>` + IndexedDB) | [`demo.ts`](./web-embedded-ia-memory/demo.ts), [`index.html`](./web-embedded-ia-memory/index.html), [`styles.css`](./web-embedded-ia-memory/styles.css), [`app.ts`](./web-embedded-ia-memory/app.ts) | [플랫폼 UI 가이드](../docs/guides/PLATFORM_UI_AND_WORKSPACE.md), [Web Embedded 가이드](../docs/guides/EMBEDDED_WEB_AND_AI_MEMORY.md) |
| **4** | **Cloudflare Durable Objects Single-Node Edge Hub**<br>([cloudflare-do-worker](./cloudflare-do-worker/README.md)) | `pnpm run demo:cf -- --serve --port 8414` | Simulator `:8414` (`x-graph-node-id` tenant isolation) | [`demo.ts`](./cloudflare-do-worker/demo.ts), [`wrangler.jsonc`](../deploy/cloudflare/wrangler.jsonc), [`worker.ts`](../deploy/cloudflare/worker.ts) | [Cloudflare 단일 노드 아키텍처](../docs/architecture/cloudflare-single-node.md), [운영 가이드](../docs/guides/OPERATIONS_GUIDE.md) |
| **5** | **Graph & Schema ERD Diagramming (Graphology + GraphiForge Bridge)**<br>([graphiforge-styled-diagrams](./graphiforge-styled-diagrams/README.md)) | `pnpm run demo:diagram` | Studio `:8411/studio` Graph View (`Graph` & `Schema ERD`), `/api/diagrams/*`, `graph-memory diagram`, MCP `diagram-export-dot` · `diagram-export-graphology` | [`demo.ts`](./graphiforge-styled-diagrams/demo.ts) | [플랫폼 UI 가이드](../docs/guides/PLATFORM_UI_AND_WORKSPACE.md), [시각화 계약 명세](../docs/architecture/visualization-contract.md), [MCP 참조](../docs/mcp/README.md) |
| **6** | **쉬운 사내 문서 & 팀/개인 노트 데모**<br>([company-docs-and-notes](./company-docs-and-notes/README.md)) | `pnpm run demo:docs-notes -- --serve --port 8415` | User Studio `:8415/studio/user`, `/api/keys/*` 자동 채번 | [`demo.ts`](./company-docs-and-notes/demo.ts), [`schema.tsp`](./company-docs-and-notes/schema.tsp), [`sheet-contract.ts`](./company-docs-and-notes/sheet-contract.ts), [`gateway-sync.ts`](./company-docs-and-notes/gateway-sync.ts) | [쉬운 실전 사례집](../docs/guides/EASY_USE_CASES_DOCS_AND_NOTES.md), [스프레드시트 게이트웨이 가이드](../docs/guides/SPREADSHEET_GATEWAY_AND_READABLE_SHEETS.md), [키 설계·발급 가이드](../docs/guides/KEY_DESIGN_AND_ISSUANCE_GUIDE.md) |

## Verify All 6 Demos

```bash
pnpm run demo:all
```

## Sample Configs & Port Conventions

- **Google Sheets Tabular Sync Sample**: [`tabular-sync.google-sheets.json`](./tabular-sync.google-sheets.json) ([운영 가이드 §6 Tabular Sync](../docs/guides/OPERATIONS_GUIDE.md#6-단방향-표-형식-동기화tabular-sync-운영))

| Port | Surface | Demo / Mode |
| --- | --- | --- |
| `4141` | Default Dev Server (`pnpm run dev`) | Local GraphQL / REST / MCP / `/studio` |
| `8411` | `node dist/cli/index.js serve` (`./data/demo-agent-memory.sqlite`) | [Role 1 (`mcp-ai-memory`)](./mcp-ai-memory/README.md) |
| `8412` | `pnpm run demo:spec -- --serve --port 8412` | [Role 2 (`spec-lineage-openapi`)](./spec-lineage-openapi/README.md) |
| `8413` | `pnpm run demo:web -- --serve --port 8413` | [Role 3 (`web-embedded-ia-memory`)](./web-embedded-ia-memory/README.md) |
| `8414` | `pnpm run demo:cf -- --serve --port 8414` | [Role 4 (`cloudflare-do-worker`)](./cloudflare-do-worker/README.md) |
| `8415` | `pnpm run demo:docs-notes -- --serve --port 8415` | [Role 6 (`company-docs-and-notes`)](./company-docs-and-notes/README.md) |
