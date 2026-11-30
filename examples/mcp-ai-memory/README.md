[← All Demos](../README.md) · [Repository README](../../README.md) · [Docs Index](../../docs/README.md)

# Role 1: Local AI Agent Long-Term Memory & ADR Hub

Connect any desktop MCP client (Claude Desktop, Cursor, Windsurf, Antigravity) directly to a local SQLite knowledge + IA + 5-signal AI Memory graph without external vector databases.

## Files in This Demo

- [`demo.ts`](./demo.ts) — Ephemeral/persistent AI memory & IA preset runner (`pnpm run demo:mcp`)
- [`claude_desktop_config.json`](./claude_desktop_config.json) — Ready-to-copy MCP Stdio client config

## Quick Demo Run

```bash
# Ephemeral in-memory verification (JSON summary)
pnpm run demo:mcp

# Persistent workspace DB + Web Studio on port 8411
pnpm run demo:mcp -- --database-path ./data/demo-agent-memory.sqlite
NODE_ENV=production BUN_GRAPH_DB_AUTH_REQUIRED=false \
  node dist/cli/index.js serve --database-path ./data/demo-agent-memory.sqlite --port 8411 --host 127.0.0.1
```

Open `http://127.0.0.1:8411/studio` in your browser to inspect tables, columns, IA outlines, AI memories, and audit logs.

## Claude Desktop / Cursor Config

Copy [`claude_desktop_config.json`](./claude_desktop_config.json) into your MCP client config and point `--database-path` to your persistent `.sqlite` file.

## Related Docs & Sibling Demos

- **Guides**: [MCP 참조](../../docs/mcp/README.md) · [Web Embedded & AI Memory 가이드](../../docs/guides/EMBEDDED_WEB_AND_AI_MEMORY.md) · [플랫폼 UI 가이드](../../docs/guides/PLATFORM_UI_AND_WORKSPACE.md)
- **Sibling Demos**: [Role 2: Spec Lineage & OpenAPI](../spec-lineage-openapi/README.md) · [Role 3: Browser Embedded Platform](../web-embedded-ia-memory/README.md) · [Role 4: Cloudflare DO Worker](../cloudflare-do-worker/README.md) · [Role 5: GraphiForge Diagrams](../graphiforge-styled-diagrams/README.md)
