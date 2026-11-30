[← All Demos](../README.md) · [Repository README](../../README.md) · [Docs Index](../../docs/README.md)

# Role 2: Spec Lineage, Dependency Impact & OpenAPI Projection Engine

Apply the `product-spec` Information Architecture blueprint (`spec_domains`, `spec_requirements`, `spec_components`), run GraphQL dependency impact & PageRank analysis, fetch live `/api/openapi` schemas with ETags, and inspect table-scoped MCP tools at `/sub/:tableId/mcp`.

## Files in This Demo

- [`demo.ts`](./demo.ts) — Applies `product-spec`, runs PageRank/impact traversal, and optionally starts the live server (`pnpm run demo:spec`)

## Commands

```bash
# Run verification summary (JSON)
pnpm run demo:spec

# Start live local HTTP / Studio / OpenAPI / MCP server
pnpm run demo:spec -- --serve --port 8412
```

When serving:

- Studio Inspector: `http://127.0.0.1:8412/studio`
- OpenAPI Document: `http://127.0.0.1:8412/api/openapi`
- GraphQL Endpoint: `http://127.0.0.1:8412/graphql`
- Table-Scoped MCP: `http://127.0.0.1:8412/sub/<spec_components_tableId>/mcp`

## Related Docs & Sibling Demos

- **Guides**: [실전 활용 가이드](../../docs/guides/USE_CASES_AND_CAPABILITIES.md) · [그래프 탐색 계약](../../docs/architecture/graph-traversal.md) · [플랫폼 UI 가이드](../../docs/guides/PLATFORM_UI_AND_WORKSPACE.md) · [MCP 참조](../../docs/mcp/README.md)
- **Sibling Demos**: [Role 1: MCP AI Memory](../mcp-ai-memory/README.md) · [Role 3: Browser Embedded Platform](../web-embedded-ia-memory/README.md) · [Role 4: Cloudflare DO Worker](../cloudflare-do-worker/README.md) · [Role 5: GraphiForge Diagrams](../graphiforge-styled-diagrams/README.md)
