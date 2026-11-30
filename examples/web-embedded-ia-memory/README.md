[← All Demos](../README.md) · [Repository README](../../README.md) · [Docs Index](../../docs/README.md)

# Role 3: Browser Offline-First Embedded Platform Workspace (`./core` + `./ui`)

Runs **Bun Graph DB Headless Core (`bun-graph-db/core`, `0` Node built-ins / `0` npm deps)** and the **Platform UI Workspace (`bun-graph-db/ui`, `<graph-memory-workspace>`)** directly in Chromium/browser using `sql.js` + `IndexedDbSnapshotStorage`, styled by the shared CSS token layers (`src/presentation/ui/styles/{tokens,primitives,views}.css`).

## Files in This Demo

- [`demo.ts`](./demo.ts) — Headless contract smoke runner & local static demo HTTP server (`pnpm run demo:web`)
- [`index.html`](./index.html) — Offline browser host mounting `<graph-memory-workspace mode="local-headless">`
- [`styles.css`](./styles.css) — Demo host stylesheet importing shared platform UI CSS layers
- [`app.ts`](./app.ts) — Browser-side module entrypoint wiring `sql.js`, `IndexedDbSnapshotStorage`, and `<graph-memory-workspace>`

## Run Headless Contract Verification

```bash
pnpm run demo:web
```

## Run Interactive Browser Platform Demo (`http://127.0.0.1:8413/`)

Ensure `pnpm run build` has generated `dist/core/index.js` and `dist/ui/index.js`, then start the demo server:

```bash
pnpm run demo:web -- --serve --port 8413
# or directly:
node --import tsx examples/web-embedded-ia-memory/demo.ts --serve --port 8413
```

Open `http://127.0.0.1:8413/` to:
- Switch across **Table** (sortable + inline editing), **Outline** (tree reparenting + subtree scope), **Board** (status Kanban), **Graph** (SVG PageRank/SCC impact map), **Timeline** (5-signal AI memory bars), and **Audit & Ops** views.
- Author rows, typed attributes, and node relations in the **Right Inspector Drawer** or via `+ New` / `Cmd+K` (**Quick Capture**), with full **Undo / Redo** (including relation-preserving row delete undo and relation mutations).
- Save/load **Saved Views** (`ui_views` including filters, facets, subtree root, Board grouping, Graph relation filters, sort, and search) and persist/restore full SQLite snapshots in browser IndexedDB.

## Related Docs & Sibling Demos

- **Guides**: [플랫폼 UI 가이드](../../docs/guides/PLATFORM_UI_AND_WORKSPACE.md) · [Web Embedded & AI Memory 가이드](../../docs/guides/EMBEDDED_WEB_AND_AI_MEMORY.md)
- **Sibling Demos**: [Role 1: MCP AI Memory](../mcp-ai-memory/README.md) · [Role 2: Spec Lineage & OpenAPI](../spec-lineage-openapi/README.md) · [Role 4: Cloudflare DO Worker](../cloudflare-do-worker/README.md) · [Role 5: GraphiForge Diagrams](../graphiforge-styled-diagrams/README.md)
