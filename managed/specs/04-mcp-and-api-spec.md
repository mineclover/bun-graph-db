---
title: MCP Tool Registry, Stdio Server, and HTTP/Access Control Specification
type: project-spec
owner: mcp-and-http
---

# [[McpAndApiSpec]]

[[ProductIntent]]의 AI 에이전트 연동·권한 격리·HTTP/GraphQL/MCP 통합 서버 규격을 정의합니다.

### REQ-MCP-001 — 단일 MCP 도구 계약 레지스트리

```yaml meta
id: REQ-MCP-001
ttscReqId: REQ-MCP-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-CORE-001
layer: application
responsibility: 루트(/mcp) 및 테이블 범위(/sub/:tableId/mcp) 공개 도구 이름, JSON Schema, ToolAnnotations, 권한 계약 단일 관리
invariants:
  - 모든 공개 도구의 입력·출력 스키마와 권한 분류(reader/writer/admin)는 McpToolRegistry 단일 정본에서 파생한다
bindings:
  - id: BIND-MCP-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/application/services/McpToolRegistry.ts#McpToolRegistry:class
```

`McpToolRegistry`는 MCP `2026-07-28` 및 `2025-11-25` LTS 도구 목록과 JSON Schema 2020-12 출력 계약을 단일 계약으로 유지합니다.

### REQ-MCP-002 — Stdio JSON-RPC 2.0 MCP 트랜스포트

```yaml meta
id: REQ-MCP-002
ttscReqId: REQ-MCP-002
status: implemented
requires: REQ-MCP-001
layer: presentation-mcp
responsibility: Claude Desktop·Cursor 연동을 위한 순수 stdout line-delimited JSON-RPC 2.0 Stdio 서버 제공
invariants:
  - 부트스트랩 및 진단 로그는 stderr로 우회하여 stdout JSON-RPC 스트림 오염을 금지한다
bindings:
  - id: BIND-MCP-002
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/mcp/stdio/McpStdioServer.ts#startMcpStdioServer:function
```

`startMcpStdioServer`는 루트 및 `--table <id>` 스코프 격리 Stdio MCP 실행을 담당합니다.

### REQ-HTTP-001 — 통합 Standalone HTTP 서버 및 역할·테이블 권한 경계

```yaml meta
id: REQ-HTTP-001
ttscReqId: REQ-HTTP-001
status: implemented
requires: REQ-CORE-001
layer: presentation-and-security
endpoint: /graphql, /mcp, /studio, /api/*
authScope: reader | writer | admin (tableIds isolation)
responsibility: Node 26 기반 GraphQL/REST/MCP/Web Studio HTTP 서버 기동 및 토큰 역할·테이블 스코프 접근 제어 적용
invariants:
  - 비인증·타 테이블 접근 요청은 대상 존재 여부를 노출하지 않고 거부한다
bindings:
  - id: BIND-HTTP-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/http/StandaloneServer.ts#startStandaloneServer:function
  - id: BIND-HTTP-002
    kind: enforces
    target:
      type: code-node
      canonicalNodeId: src/application/security/AccessControl.ts#AccessControl:class
```

`startStandaloneServer`와 `AccessControl`은 운영 기동, Origin/CORS 검증, 역할별 권한, `/studio` 및 `/api/diagrams/*` 라우팅을 제공합니다.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:16
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11
- [[WorkspaceMcpToolsSpec]] → managed/specs/07-workspace-mcp-tools-spec.md:9

### Implemented By

- McpToolRegistry (REQ-MCP-001) → src/application/services/McpToolRegistry.ts:94
- startMcpStdioServer (REQ-MCP-002) → src/mcp/stdio/McpStdioServer.ts:151
- startStandaloneServer (REQ-HTTP-001) → src/presentation/http/StandaloneServer.ts:202

