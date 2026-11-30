[← All Demos](../README.md) · [Repository README](../../README.md) · [Docs Index](../../docs/README.md)

# Role 4: Cloudflare Durable Objects Single-Node Edge Hub

Deploy an isolated per-tenant graph + IA + AI memory + MCP node on Cloudflare Workers backed by Durable Object SQLite storage and optional R2 snapshot backups.

## Files in This Demo

- [`demo.ts`](./demo.ts) — Multi-tenant DO SQLite simulator & local HTTP server (`pnpm run demo:cf`)
- [`../../deploy/cloudflare/wrangler.jsonc`](../../deploy/cloudflare/wrangler.jsonc) — Worker & DO SQLite configuration
- [`../../deploy/cloudflare/worker.ts`](../../deploy/cloudflare/worker.ts) — `GraphNodeDurableObject` + `routeSingleNodeRequest`

## Local Multi-Tenant Simulator Demo

Verify per-tenant isolation (`workspace-alpha` vs `workspace-beta`) and RBAC enforcement (`reader` vs `admin`) locally without waiting for a cloud deploy:

```bash
# Headless verification summary
pnpm run demo:cf

# Interactive local HTTP simulator
pnpm run demo:cf -- --serve --port 8414
```

Pass `x-graph-node-id: workspace-alpha` (or `workspace-beta`) to route requests to isolated Durable Object SQLite instances.

## Production Wrangler Deploy

```bash
wrangler deploy --config deploy/cloudflare/wrangler.jsonc
```

## Related Docs & Sibling Demos

- **Guides**: [Cloudflare 단일 노드 아키텍처](../../docs/architecture/cloudflare-single-node.md) · [운영 및 관리 가이드](../../docs/guides/OPERATIONS_GUIDE.md)
- **Sibling Demos**: [Role 1: MCP AI Memory](../mcp-ai-memory/README.md) · [Role 2: Spec Lineage & OpenAPI](../spec-lineage-openapi/README.md) · [Role 3: Browser Embedded Platform](../web-embedded-ia-memory/README.md) · [Role 5: GraphiForge Diagrams](../graphiforge-styled-diagrams/README.md)
