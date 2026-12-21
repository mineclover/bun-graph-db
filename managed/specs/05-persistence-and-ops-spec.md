---
title: Portable Runtime, Cloudflare DO, and Snapshot Backup Specification
type: project-spec
owner: persistence-and-ops
---

# [[PersistenceAndOpsSpec]]

[[ProductIntent]]의 런타임 이식성(Node · Browser WASM · Cloudflare Durable Objects) 및 스냅샷·JSONL 백업 복원 계약을 정의합니다.

### REQ-PORT-001 — 포터블 단일 노드 부트스트랩 & Cloudflare DO 어댑터

```yaml meta
id: REQ-PORT-001
ttscReqId: REQ-PORT-001
status: implemented
refines: REQ-INTENT-001
requires: REQ-CORE-001
layer: infrastructure
responsibility: Node 26 node:sqlite, Browser WASM, Cloudflare Durable Objects SQLite를 단일 Fetch 핸들러 및 코어로 부트스트랩
invariants:
  - Cloudflare DO SQLite 제약 환경에서 금지 PRAGMA 및 100개 바인딩 한도를 준수한다
bindings:
  - id: BIND-PORT-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/infrastructure/container/PortableBootstrap.ts#createPortableGraphNode:function
  - id: BIND-PORT-002
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/presentation/cloudflare/CloudflareSingleNodeWorker.ts#createCloudflareDurableObjectNode:function
```

`createPortableGraphNode`와 `createCloudflareDurableObjectNode`는 엣지 및 임베디드 서버리스 환경에서도 동일한 GraphQL·REST·MCP 동작을 보장합니다.

### REQ-BAK-001 — IndexedDB 스냅샷 및 Git 친화적 JSONL 백업·복원

```yaml meta
id: REQ-BAK-001
ttscReqId: REQ-BAK-001
status: implemented
requires: REQ-CORE-001
layer: infrastructure-and-domain
responsibility: 브라우저 IndexedDB 바이트 스냅샷 영속화와 테이블별 JSONL(노드·속성·관계·임베딩) 직렬화/리매핑 복원 제공
bindings:
  - id: BIND-BAK-001
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/infrastructure/database/sqlite/IndexedDbSnapshotStorage.ts#IndexedDbSnapshotStorage:class
  - id: BIND-BAK-002
    kind: implements
    target:
      type: code-node
      canonicalNodeId: src/domain/services/JsonlBackupService.ts#JsonlBackupService:class
```

오프라인 브라우저 스냅샷(`IndexedDbSnapshotStorage`)과 로컬/운영 재해 복구용 `JsonlBackupService`를 함께 지원합니다.

---

## Backlinks

### Referenced By

- [[ProjectOverview]] → managed/README.md:17
- [[ProductIntent]] → managed/design/01-product-intent.md:9
- [[SystemImplementation]] → managed/engineering/01-system-implementation.md:11

### Implemented By

- JsonlBackupService (REQ-BAK-001) → src/domain/services/JsonlBackupService.ts:62
- createPortableGraphNode (REQ-PORT-001) → src/infrastructure/container/PortableBootstrap.ts:99

