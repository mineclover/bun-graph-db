[← All Demos](../README.md) · [Repository README](../../README.md) · [Docs Index](../../docs/README.md)

# Role 5: Graph & Schema ERD Diagramming (GraphiForge Bridge)

Export any Bun Graph DB workspace as **Graphviz DOT** or **GraphiForge-styled SVG** (15 built-in theme presets, 9 edge routing algorithms, orthogonal line-jump arcs) across CLI, HTTP API (`/api/diagrams/*`), MCP (`diagram-export-dot`), and Studio Graph View (`/studio`).

## Files in This Demo

- [`demo.ts`](./demo.ts) — Applies `product-spec`, exports Schema ERD + Dependency Graph DOT, and renders `enterprise-blueprint` (`erd-step`) & `obsidian-emerald` (`ortho-rounded`) SVGs via `GraphiForgeBridge` (`pnpm run demo:diagram`)

## Quick Commands

```bash
# Run Role 5 verification summary (JSON)
pnpm run demo:diagram

# Also write sample .dot and .svg outputs to tmp/diagram-samples/
pnpm run demo:diagram -- --write-samples

# Render directly from any SQLite DB via the unified CLI
node dist/cli/index.js diagram --database-path ./data/demo-agent-memory.sqlite \
  --mode erd --format svg --theme enterprise-blueprint --routing erd-step \
  --output tmp/diagram-samples/memory-erd.svg
```

## Live Studio & HTTP Endpoints

Start the Studio server (`node dist/cli/index.js serve --port 8411`) and switch to the **Graph** view in `http://127.0.0.1:8411/studio`:

- Toggle **Mode**: `Graph` vs `Schema ERD`
- Toggle **Renderer**: `Built-in SVG` vs `GraphiForge Styled`
- Pick from **15 GraphiForge Themes** (`cloud-light`, `obsidian-emerald`, `enterprise-blueprint`, `cyberpunk-neon`, ...) and **9 Edge Routing Modes** (`auto`, `ortho-rounded`, `erd-step`, `bus`, `spline`, ...)
- Export `.dot` (offline-capable) or `.svg` directly from the Graph toolbar
- HTTP API: `GET /api/diagrams/themes`, `GET /api/diagrams/dot?mode=erd`, `POST /api/diagrams/render-svg`
- MCP Tool: `diagram-export-dot`

## Related Docs & Sibling Demos

- **Guides**: [시각화 계약 명세](../../docs/architecture/visualization-contract.md) · [플랫폼 UI 가이드](../../docs/guides/PLATFORM_UI_AND_WORKSPACE.md) · [MCP 참조](../../docs/mcp/README.md) · [실전 활용 가이드](../../docs/guides/USE_CASES_AND_CAPABILITIES.md)
- **Sibling Demos**: [Role 1: MCP AI Memory](../mcp-ai-memory/README.md) · [Role 2: Spec Lineage & OpenAPI](../spec-lineage-openapi/README.md) · [Role 3: Browser Embedded Platform](../web-embedded-ia-memory/README.md) · [Role 4: Cloudflare DO Worker](../cloudflare-do-worker/README.md)
