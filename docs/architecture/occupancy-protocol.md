---
docType: specification
sourceLocale: ko
canonical: false
status: accepted
lastVerified: "2026-12-21"
owner: "Bun Graph DB maintainers"
sources:
  - docs/architecture/agent-hub-design.md
  - src/application/services/OccupancyPolicy.ts
  - src/application/services/AgentWorkspaceCrdtService.ts
  - src/application/services/RowConcurrencyService.ts
  - src/application/services/NodeWriteOccupancyGuard.ts
  - src/application/services/WorkspaceEvents.ts
  - src/application/services/WorkspaceBoard.ts
  - src/application/hub/PathNormalization.ts
  - src/application/hub/PathIndexService.ts
  - src/application/hub/PathOccupancyService.ts
  - src/application/hub/AnchorExtractor.ts
  - src/application/hub/WriteReportService.ts
  - src/application/hub/SpaceMirror.ts
  - src/application/security/AccessControl.ts
  - src/presentation/http/routes/HubRoutes.ts
  - src/presentation/http/routes/WorkspaceRoutes.ts
  - src/presentation/http/routes/ConcurrencyRoutes.ts
  - src/presentation/http/routes/OccupancyHttp.ts
  - src/presentation/http/routes/WorkspaceEventStream.ts
  - src/presentation/ui/occupancy/occupancy-entry.ts
  - src/mcp/http-server/McpRootToolHandlers.ts
  - src/mcp/http-server/aspects/McpToolExecutionAspect.ts
  - src/application/services/McpToolRegistry.ts
  - bin/agent-hub-hook
  - scripts/hub-pre-commit
tests:
  - tests/unit/occupancy-policy.test.ts
  - tests/unit/agent-workspace-crdt-service.test.ts
  - tests/unit/row-concurrency-service.test.ts
  - tests/unit/node-write-occupancy-guard.test.ts
  - tests/unit/workspace-event-feed.test.ts
  - tests/unit/workspace-mcp-tools.test.ts
  - tests/unit/agent-hub-m1.test.ts
  - tests/unit/agent-hub-m2.test.ts
  - tests/unit/agent-hub-m3.test.ts
  - tests/unit/agent-hub-m4.test.ts
  - tests/unit/agent-hub-m5.test.ts
  - tests/unit/agent-hub-security.test.ts
  - tests/unit/agent-hub-hook-faults.test.ts
  - tests/e2e/agent-hub-restart.e2e.test.ts
---

# 점유 프로토콜 v1 (Occupancy Protocol v1)

> **상태: 수용됨(accepted, 미구현 목표 계약; `canonical: false`).**
> 이 문서는 표 전용 점유를 폴더 트리·문서까지 일반화하는 **v1 프로토콜 계약(Checkpoint A 확정)** 과 **현재 구현 대응**을 나눠 기록한다.
> - 1~11절과 13절은 Checkpoint A에서 수용된 목표 계약이다. 아직 구현되지 않은 규칙은 "해야 한다"로 쓰여 있어도 현재 동작을 뜻하지 않는다.
> - 12절의 대응표만 현재 저장소 구현(`main @ 36dc45d`)을 설명한다. 구현과 계약이 다른 지점은 12절에 명시한다.
> - 이 문서 자체는 구현 완료 전 정본이 아니다(`canonical: false`). WP2~WP9 구현과 테스트 근거가 연결되면 해당 절을 구현 정본으로 승격한다.
>
> 관련 문서: [에이전트 허브 기본 구성 설계](./agent-hub-design.md), [운영 및 관리 가이드](../guides/OPERATIONS_GUIDE.md), [구현과 연결되는 문서 관리](../development/DOCUMENTATION_POLICY.md).
> 프로토콜 코어(Scope 정규화, 겹침 판정, 상태 기계, 토큰 검증 규칙)는 `node:*`에 의존하지 않는 이식 가능한 코드로 둔다. 파일 시스템 감시·경로 실재 확인·훅 실행만 Node 바인딩에 둔다.

규범 용어는 "해야 한다(MUST)", "하지 않아야 한다(MUST NOT)", "권장한다(SHOULD)", "할 수 있다(MAY)"로 쓴다. 제안 계약의 모든 충돌·거부 판정은 **하나의 겹침 규칙**과 **하나의 강제 방향**에서 파생한다.

## 1. 자원 주소(Scope)

모든 점유·판정·이벤트는 자원 주소 `Scope` 하나로 표현한다.

```json
{
  "space": "workspace-a",
  "path": ["src", "auth", "login.ts"],
  "depth": "self",
  "facets": ["*"]
}
```

| 필드 | 타입 | 규칙 |
|---|---|---|
| `space` | `string` | 공간의 **정본 키**. 등록 시 확정되며 변경되지 않는다. 별칭(표 이름·숫자 id 등)은 경계에서 정본 키로 치환한 뒤에만 비교·저장한다. 비교는 정본 키의 완전 일치(대소문자 구분)다. |
| `path` | `string[]` | 공간 루트 기준 상대 경로의 세그먼트 배열. 루트는 `[]`다. 각 세그먼트는 빈 문자열, `.`, `..`, `/`, NUL을 포함하지 않는다. 경로는 어댑터가 정규화한 뒤에만 주소가 된다. |
| `depth` | `"self" \| "subtree"` | `self`는 경로 자신만, `subtree`는 경로 자신과 모든 자손을 뜻한다. 자손은 **아직 존재하지 않는 경로까지 포함**한다. `path: []` + `subtree`는 공간 전체다. |
| `facets` | `string[] \| "*"` | 관심 패싯 집합. `"*"`는 그 자원의 모든 패싯이다. 패싯 이름은 어댑터가 정하는 불투명한 문자열이며 대소문자를 구분한다. |

### 1.1 정규화와 불변식

1. **subtree의 패싯 불변식**: `depth`가 `subtree`이면 `facets`는 항상 `"*"`여야 한다. 호출자가 `subtree`와 명시적 패싯 목록을 함께 보내면 `VALIDATION_ERROR`로 거부한다(패싯을 생략하면 `"*"`를 채운다).
2. **패싯 정규화**: 앞뒤 공백을 자르고, 빈 문자열·공백만 있는 항목은 거부한다. 중복을 제거하고 정렬한다. 목록에 `"*"`가 하나라도 있으면 전체를 `"*"`로 축약한다. 빈 배열 `[]`는 거부한다. 패싯을 생략하면 `["*"]`다.
3. **말단 자원의 좁힘**: 파일처럼 자식을 가질 수 없는 자원에 `subtree`를 요청하면 어댑터는 정규 scope를 `self`로 좁힌다. 응답·이벤트의 정규 scope가 기준이며, 클라이언트는 요청 scope가 아니라 응답 scope로 이후 토큰·판정을 대조한다. 락은 이 좁힘 예외이며 항상 `subtree` + `"*"`다(3절).
4. **깊이 기본값**: `depth`를 생략하면 어댑터가 자원 종류로 정한다. 알려진 컨테이너(디렉터리 등)는 `subtree`, 알려진 말단(파일·행)은 `self`, 존재하지 않거나 종류를 모르는 경로는 `self`다.
5. **경로 탈출 거부**: 절대 경로, 루트 밖으로 나가는 `..`, 공간 루트 밖을 가리키는 심볼릭 링크는 정규화·어댑터 해석 단계에서 `PATH_OUTSIDE_SPACE`로 거부한다. 경로를 공간 안으로 잘라 맞추지 않는다.
6. **인코딩**: 프로토콜 코어의 `path`는 세그먼트 배열이다. 기존 허브 REST·MCP가 쓰는 `/` 구분 문자열은 바인딩 표현이며, 정규화 후 `/`로 이어 세그먼트 배열로 바꾼다. 세그먼트에 `/`나 NUL이 있으면 그 문자열 표현으로는 주소를 만들 수 없으므로 거부한다.
7. **패싯 어휘**: 패싯 이름의 의미와 허용 목록은 어댑터가 소유한다(11절). 어댑터가 스키마를 알 수 있는 자원에서 모르는 패싯 이름은 `VALIDATION_ERROR`로 거부하고, 알 수 없는 자원에서는 불투명한 이름으로 받을 수 있다.

### 1.2 주소 예시

| 자원 | `space` | `path` | `depth` | `facets` |
|---|---|---|---|---|
| 폴더 트리 전체 | 공간 키 | `[]` | `subtree` | `"*"` |
| 파일 하나 전체 | 공간 키 | `["src", "login.ts"]` | `self` | `"*"` |
| 파일의 마크다운 앵커 | 공간 키 | `["docs", "guide.md"]` | `self` | `["md:intro"]` |
| 표의 한 행 | 표 정본 키 | `[rowId]` | `self` | `"*"` |
| 표의 한 셀 | 표 정본 키 | `[rowId]` | `self` | `[columnId]` |
| 표 전체 락 | 표 정본 키 | `[]` | `subtree` | `"*"` |
| 아직 없는 파일 | 공간 키 | `["src", "new.ts"]` | `self` | `["content"]` |

같은 주소라도 `space` 정본 키가 다르면 다른 자원이다. 정본 키가 아닌 별칭을 그대로 비교하거나 저장하지 않는다.

## 2. 겹침 규칙

두 scope `A`, `B`가 **겹친다**는 것은 다음 단일 술어로 정의한다.

```text
overlaps(A, B) =
  A.space == B.space
  AND (
    (A.path == B.path AND intersects(A.facets, B.facets))
    OR (A.depth == "subtree" AND isPrefix(A.path, B.path))
    OR (B.depth == "subtree" AND isPrefix(B.path, A.path))
  )

intersects(F, G) = F == "*" OR G == "*" OR (F ∩ G != ∅)
isPrefix(P, Q)   = Q의 앞쪽 세그먼트가 P와 같다 (P == Q 포함)
```

- **세그먼트 접두사**로 비교한다. 문자열 접두사가 아니므로 `["src"]`는 `["src", "a.ts"]`의 접두사이지만 `["src2"]`의 접두사가 아니다.
- `subtree`는 패싯이 항상 `"*"`이므로 자손 경로의 패싯 종류와 무관하게 겹친다. 아직 없는 자손 경로도 겹친다.
- 같은 `path`에서 패싯 목록이 서로 소이면(예: 같은 파일의 `md:intro`와 `md:api`) 겹치지 않는다. `"*"`는 모든 패싯과 겹친다.
- **같은 주체 예외**: 두 점유의 주체(인증 주체 + `agentId`, 7절)가 같으면 겹침은 **위반이 아니다**. 구조적 겹침은 계산하되 충돌·차단·경고에 넣지 않는다. 같은 주체가 겹치는 범위를 다시 얻으면 기존 자기 lease를 대체한다(4절, 열린 질문 Q3).
- **락**은 정규 scope가 항상 `subtree` + `"*"`이므로 같은 space의 모든 자손 점유와 겹친다(3절).
- **쓰기 범위 확장**: 한 쓰기 동작이 여러 scope를 바꾸면 어댑터가 바꾸는 scope 집합을 모두 선언한다(예: 파일 이동 = 출발 subtree + 양쪽 부모 `children`, 11절). 다중 scope의 lease 획득·락 획득·검사는 **원자적(all-or-nothing)** 이다. 하나라도 겹치면 아무것도 얻거나 쓰지 않는다.
- **커버 판정**: lease `L`이 쓰기 scope `W`를 덮는 것은 `L`과 `W`가 겹치는지가 아니라 다음 포함 관계다.
  - `W.depth == subtree`: `L.depth == subtree`이고 `L.path`가 `W.path`의 접두사이며 `L.facets == "*"`.
  - `W.depth == self`: (`L.depth == subtree`이고 `L.path`가 `W.path`의 접두사) 이거나 (`L.path == W.path`이고 `W.facets`의 모든 패싯이 `L.facets`에 포함(또는 `L.facets == "*"`)).
- **의도(intent)는 이 규칙으로 막지 않는다**. 겹치는 의도는 계획·보기·경고에만 나타나고 획득을 거부하지 않는다.

## 3. 보유 종류와 일관성 모델

| 종류 | 이름 | 목적 | 차단 | 일관성 모델 | 권위 상태 | 충돌 결과 | 펜싱 |
|---|---|---|---|---|---|---|---|
| `intent` | 계획(plan) | "곧 이 범위를 건드린다"는 비차단 예고 | 하지 않음 | 최종 수렴(eventual consistency). CRDT LWW-Element-Map을 Lamport/HLC 시계와 묘비로 병합 | 주체별 레지스터(복제·병합 가능) | 없음(겹침 목록만 보고) | 없음 |
| `lease` | 점유(claim) | 기한 있는 배타적 편집·쓰기 권리 | 함 | 권위에 대한 직렬화 가능/선형화 가능. 겹침 검사와 획득이 같은 트랜잭션 | 단일 권위 저장소의 lease 행 | 획득 시 `WORKSPACE_CLAIM_CONFLICT`(409), 모드와 무관 | 있음: `claimId + epoch` |
| `lock` | 락 | 일괄 작업용 배타 점유. lease의 한 종류 | 함 | lease와 동일(단일 권위, 원자적 다중 획득) | 단일 권위의 락(lease) 행 | `ROW_LOCK_CONFLICT` 또는 `WORKSPACE_CLAIM_CONFLICT`(409) | 있음: lease 토큰 |

### 3.1 각 모델의 계약

- **intent**
  - 키는 `(space, path, depth, facets, agentId, planId)`이고 값은 `phase: "planned"`, 알림, 만료 시각이다.
  - 병합은 교환·결합·멱등이어야 한다. Lamport 값이 큰 쪽이 이기고, 같으면 HLC·식별자로 결정적 순서를 만든다. 삭제(묘비)는 살아 있는 값보다 우선한다.
  - 읽기는 지연될 수 있고 서로 다른 복제본이 서로 다른 의도를 볼 수 있다. 의도는 상호 배제를 보장하지 않는다.
  - 만료는 `expiresAt`이 지나면 비활성으로 읽는다. 만료가 다른 주체의 lease 획득을 막지는 않는다.
- **lease**
  - 획득·연장·상태 전이는 단일 권위에서 직렬화한다. 서로 다른 두 주체가 같은 범위에 동시에 살아 있는 lease를 가질 수 없다.
  - 겹침 검사와 저장은 같은 트랜잭션 안에서 해야 한다. 검사 후 저장 사이에 다른 lease가 끼어들 수 없어야 한다.
  - 쓰기 게이트는 lease의 유효성·소유자·토큰(6절)을 쓰기와 같은 트랜잭션에서 다시 검증한다.
  - lease는 상태 변경의 단일 권위이며, 서로 다른 권위 사이에서 CRDT처럼 병합하지 않는다.
- **lock**
  - 정규 scope는 항상 `depth: "subtree"`, `facets: "*"`다(11절 어댑터의 행·표·디렉터리·공간 락 포함).
  - lease와 같은 상태 기계·TTL·하트비트·펜싱을 따른다. TTL은 더 짧고, 일괄 작업이 끝나거나 중단·만료되면 해제된다.
  - 여러 scope의 락을 한 번에 잡을 때는 모두 성공하거나 모두 실패해야 한다.
  - 저장을 lease와 공유하거나 별도 구현(현재의 `node_locks` 등)으로 둘 수 있지만, 판정·토큰·이벤트 의미는 lease와 같아야 한다.

## 4. lease 상태 기계, TTL·heartbeat, 재시작

### 4.1 상태와 전이

```mermaid
stateDiagram-v2
  [*] --> planned: plan (의도, lease 아님)
  planned --> claimed: claim (같은 planId)
  [*] --> claimed: claim (계획 없이)
  claimed --> updating: update / lease 쓰기 수락
  updating --> updating: heartbeat · update
  claimed --> claimed: heartbeat
  claimed --> completed: complete (+handoff)
  updating --> completed: complete (+handoff)
  claimed --> aborted: abort
  updating --> aborted: abort
  planned --> expired: TTL 경과 · 철회
  claimed --> expired: TTL 경과
  updating --> expired: TTL 경과
  completed --> [*]
  aborted --> [*]
  expired --> [*]
```

| 전이 | 방아쇠 | 조건·효과 |
|---|---|---|
| 없음 → `planned` | `plan` | 겹침을 막지 않는다. 의도 레지스터를 만들고 TTL을 정한다. |
| 없음/`planned` → `claimed` | `claim` | 다른 주체의 살아 있는 lease·락과 겹치지 않아야 한다(모드 무관 409). `planId`가 있으면 같은 의도 레지스터를 갱신한다. 새 `claimId`와 새 `epoch`를 발급한다. |
| `claimed` → `updating` | `update` 또는 lease를 싣는 첫 쓰기 수락 | 쓰기 작업이 시작됐음을 표시한다. 연장·메타데이터 갱신은 토큰을 유지한다. |
| `claimed`/`updating` → 같은 상태 | `heartbeat` | `expiresAt = serverNow + ttlMs`로 연장한다. 토큰(`claimId`, `epoch`)은 바뀌지 않는다. 만료·종료된 lease는 되살리지 않는다. |
| `claimed`/`updating` → `completed` | `complete` | `handoffSummary`가 필수다. 점유·연결된 락을 해제하고 종료한다. `changedPaths` 등 선택 메타데이터를 남길 수 있다. |
| `claimed`/`updating` → `aborted` | `abort` | 소유 주체가 중단한다. 연결된 락을 해제하고 의도 레지스터에 묘비를 남긴다. |
| `claimed`/`updating` → `expired` | 서버 시계가 `expiresAt`에 도달 | 읽기·판정 시 지연 판정하거나 청소 작업으로 표시한다. 종료 상태이며 연장·완료·갱신·재개할 수 없다. |
| `planned` → `expired` | TTL 경과 또는 철회 | lease 없이 의도만 만료한다. |
| 종료 상태 → 어떤 상태 | 모든 변경 요청 | `completed`/`aborted`/`expired`는 종결이다. 재사용 요청은 `WORKSPACE_CLAIM_NOT_OWNED`(409)로 거부한다. 새로 얻으려면 새 `claim`으로 새 `claimId`·더 큰 `epoch`를 받아야 한다. |

### 4.2 TTL과 heartbeat

| 대상 | 기본 TTL(제안) | heartbeat | 비고 |
|---|---|---|---|
| 의도(`plan`) | 15분 | 없음(의도 재발행) | 현재 워크스페이스 서비스 기본값은 24시간, 허브 `plan`은 15분이다(12절). |
| lease(`claim`) | 10분 | 권장 주기 TTL/3, 연장 시 `expiresAt = now + ttlMs` | 현재 워크스페이스 서비스 기본값은 60초, 허브 `claim`은 10분이다. |
| 락(`lock`) | 30초 | 권장 주기 TTL/3 | 일괄 작업이 길면 주기적으로 연장해야 한다. |

- `ttlMs`는 양의 정수(밀리초)여야 하며 0·음수·비정수·안전 정수 초과는 `VALIDATION_ERROR`다. 서버는 설정된 상한을 둘 수 있으며 상한을 넘는 요청은 거부한다(열린 질문 Q7).
- **시간 권위는 서버다.** 만료·연장·판정은 서버 시계로만 계산한다. 클라이언트가 보낸 현재 시각(`nowIso` 등)은 공개 HTTP·MCP 판정에 쓰지 않는다(열린 질문 Q9).
- heartbeat는 살아 있는 자기 lease에만 성공한다. 만료·중단·완료된 lease나 남의 lease에 대한 heartbeat는 `WORKSPACE_CLAIM_NOT_OWNED`(409)다.
- 표 행 전체(`*`) lease나 lock lease를 연장하면 연결된 락의 만료도 같이 연장한다.

### 4.3 재시작 동작

- 권위 상태(의도, lease, 락, `epoch` 고수위값, 영속 이벤트 로그)는 영속 저장소(SQLite WAL 등)에 저장한다.
- 허브/서버 재시작은 살아 있는 lease를 일괄 중단하지 않는다. 저장된 `expiresAt`과 서버 시계로만 만료되며, 아직 유효한 lease는 같은 `claimId`·`epoch` 토큰으로 계속 heartbeat·완료·쓰기를 할 수 있다.
- 만료된 lease는 재시작 후에도 만료로 읽히며 되살아나지 않는다. 연결된 락도 TTL로 만료된다.
- 의도는 저장된 TTL까지 남고, 만료 후 비활성이다. `pending` 경로 노드(존재하지 않는 경로에 대한 lease 표시)는 재색인 후에도 보존된다.
- `epoch` 고수위값은 재시작·행 정리·이벤트 보존 삭제와 무관하게 줄어들지 않는다. 이미 발급한 토큰을 새 lease가 재사용할 수 없어야 한다.
- 저장소가 초기화되거나 이전 백업으로 복원되어 권위 상태가 사라지면 이전 토큰은 모두 무효로 간주한다. 클라이언트는 lease를 다시 획득해야 하며, 서버는 이전 토큰이 현재 lease와 정확히 일치하지 않으므로 `LEASE_TOKEN_INVALID`로 거부한다.
- 저장소를 읽을 수 없으면 강제 모드에서는 쓰기·판정을 fail-closed로 거부한다.

## 5. 모드 표

모드는 `advisory` < `enforce`의 순서만 가지며, **강제는 완화할 수 없다**.

```text
effectiveMode = max(serverFloor, spaceMode, requestMode)
```

- **서버 하한**(현재 `BUN_GRAPH_DB_OCCUPANCY_MODE`)은 공간 설정·요청으로 낮출 수 없다.
- 공간 설정은 서버 하한을 낮출 수 없고 올릴 수만 있다. 요청의 `mode`는 그 호출만 올릴 수 있고, 서버·공간이 `enforce`면 `advisory`로 낮출 수 없다.
- 잘못된 모드 문자열은 `VALIDATION_ERROR`(헤더 경로는 현재 `INVALID_OCCUPANCY_MODE`)다.

### 5.1 쓰기 판정

| 상황 | `advisory`(기본) | `enforce` |
|---|---|---|
| 자기 lease 안의 쓰기 | 허용(`allow`) | 허용(`allow`) |
| 아무도 점유하지 않은 경로의 lease 없는 쓰기 | 허용(`allow`) | 허용(`allow`). 단 `requireLease: true`인 공간은 덮는 유효 자기 lease가 없으면 거부(`deny`, `LEASE_REQUIRED`; 쓰기 API는 409) |
| 남의 lease와 겹치는 쓰기 | 허용 + 경고(`warn`, `report.allowed: true`, `violations` 실림) | 거부(`deny`, `report.allowed: false`; 직접 쓰기는 409 `OCCUPANCY_VIOLATION`) |

- **획득 충돌은 모드와 무관하다**: 겹치는 lease·락 획득은 `advisory`에서도 `enforce`에서도 `409 WORKSPACE_CLAIM_CONFLICT`/`ROW_LOCK_CONFLICT`로 거부한다. 모드 표는 *이미 존재하는 남의 점유 위로 쓰려는 경우*와 *lease 없이 무점유 범위에 쓰는 경우*에 적용된다.
- **의도(`intent`) 겹침**은 어느 모드에서도 막지 않는다. 경고·겹침 목록·보기에만 표시한다.
- **같은 주체**의 점유는 위반이 아니다. 같은 주체의 lease 안의 쓰기는 허용이다.
- `requireLease`는 `enforce`에서만 강제한다. `advisory`에서는 점유 없는 쓰기를 허용한다(현재 동작과 같다, 열린 질문 Q5).
- **예외: 제시된 토큰 검증**은 모드와 무관하게 실패 시 거부한다(6절). `advisory`라도 이미 제시한 lease 토큰이 만료·탈취·대체됐으면 쓰지 않는다.
- `check` 동작은 `decision: "allow" | "warn" | "deny"`와 `report`를 반환하며 아무 상태도 바꾸지 않는다. 강제 모드의 직접 쓰기는 같은 판정을 `OCCUPANCY_VIOLATION`(409)으로 거부한다. 거부된 쓰기는 데이터를 바꾸지 않는다.
- 판정·경고 결과는 `write` 이벤트에 `ok`/`warned`/`blocked`로 남긴다(8절). `blocked`는 쓰기가 거부된 시도라는 뜻이며 데이터 변경은 없다.

## 6. 펜싱

### 6.1 토큰

lease 토큰은 `{ claimId, epoch }` 쌍이다.

- `claimId`: 권위가 lease 획득 시 발급하는 불투명한 식별자다. 연장(heartbeat)과 상태 전이에서 유지된다. 새 획득은 새 `claimId`를 받는다. 와이어 문자열 표기에서는 `:`를 포함하지 않는다(`[A-Za-z0-9_-]+`).
- `epoch`: 권위가 새 lease를 발급할 때마다 증가하는 단조 정수다. 이전 grant의 `epoch`보다 항상 커야 하며, 같은 grant의 연장·상태 전이(`updating` 등)에서는 바뀌지 않는다. `epoch`는 영속 고수위값에서 발급하며 재시작·정리 후에도 재사용하지 않는다(열린 질문 Q8).
- 토큰은 발급 시 `(subjectId, agentId, scope, expiresAt)`에 묶인다. 클라이언트는 토큰을 위조하거나 다른 범위에 재사용할 수 없다.

획득 응답은 적어도 다음을 싣는다.

```json
{
  "claimId": "clm_01J...",
  "epoch": 42,
  "scope": { "space": "workspace-a", "path": ["src", "login.ts"], "depth": "self", "facets": ["*"] },
  "holder": { "subjectId": "alice", "agentId": "alice:session-7" },
  "expiresAt": "2026-12-21T10:10:00.000Z"
}
```

### 6.2 쓰기에 싣는 방법

| 표면 | 표현 |
|---|---|
| REST 원시 쓰기(노드·속성 등) 및 허브/워크스페이스 쓰기 요청 | 헤더 `X-Agent-Id: <agentId>`, `X-Lease-Token: <claimId>:<epoch>`. 여러 토큰은 헤더 반복 또는 쉼표 구분으로 보낸다. |
| 허브·워크스페이스 REST 본문 | 구조화 필드 `leaseTokens: [{ "claimId": "...", "epoch": 42 }]`(선택. 헤더와 함께 오면 합집합으로 검증). 수명주기 요청(`heartbeat`/`complete`/`abort`)도 해당 lease의 토큰을 싣는다. |
| MCP 도구(`hub_*`, `workspace_*`) | 입력 스키마의 `leaseTokens: [{ claimId, epoch }]`(쓰기·상태 전이 대상). 판정 도구 `hub_check`는 `leaseTokens`를 받아 검증 결과를 `decision`에 반영한다. |
| 훅(Claude Code, git pre-commit) | 해당 세션이 보유한 토큰을 `X-Lease-Token`(또는 `check` 본문 `leaseTokens`)에 실어 보낸다. 훅 설정은 `AGENT_HUB_LEASE_TOKEN(S)` 환경 변수나 세션별 lease 상태를 쓸 수 있다. 서버가 없는 직접 파일 쓰기는 사전 `check`와 사후 `report-write`/Git `pre-commit`으로만 게이트한다. |

- 토큰 없이 쓰는 요청은 허용되는 경우(무점유·`advisory`·`requireLease: false`)에는 기존처럼 `agentId`로만 점유 겹침을 판정한다.
- 토큰을 **제시한 경우**에는 모드와 무관하게 유효성을 검증하고, 하나라도 유효하지 않으면 쓰기를 거부한다.
- 여러 lease가 덮는 쓰기는 그 쓰기의 모든 scope를 덮는 유효 토큰 집합을 제시하거나, 덮는 `subtree` lease 하나를 제시한다.

### 6.3 만료·탈취·대체된 토큰 판정

검증은 다음 순서로 하며, 판정과 쓰기는 같은 권위 트랜잭션 안에서 다시 확인한다(검사와 적용 사이의 경쟁 조건 방지).

1. 인증 주체(subject)를 확인한다.
2. 요청 `agentId`가 그 주체에 바인딩됐는지 확인한다(7절). 아니면 `403 AGENT_ID_FORBIDDEN`.
3. scope를 정규화하고 어댑터의 자원 종류·경로 탈출을 검증한다.
4. 제시된 각 토큰에 대해 `(claimId, epoch)`가 존재하고, 주체·`agentId`가 일치하며, 상태가 `claimed`/`updating`이고, `expiresAt > serverNow`이며, 그 epoch가 현재 고수위·해당 grant의 epoch와 일치하는지 확인한다.
5. 토큰이 덮는 범위가 쓰기 scope를 모두 포함하는지 확인한다.
6. 다른 주체의 lease와 겹침을 모드에 따라 판정한다.
7. 통과하면 상태 변경과 이벤트 기록을 같은 트랜잭션에서 커밋한다.

| 경우 | 쓰기·상태 변경 | `check` 결정 |
|---|---|---|
| `enforce` + `requireLease: true`인데 토큰이 없고 덮는 자기 lease도 없음 | `409 LEASE_REQUIRED` | `decision: "deny"`, `reason: "LEASE_REQUIRED"` |
| 토큰 문법이 깨짐(`claimId` 없음·비정수 `epoch` 등) | `400 VALIDATION_ERROR` | `400 VALIDATION_ERROR` |
| 토큰이 존재하지 않거나 위조(`claimId` 불일치, `epoch`가 권위 값보다 큼) | `409 LEASE_TOKEN_INVALID`, `reason: "unknown"` | `decision: "deny"`, `reason: "LEASE_TOKEN_INVALID"` |
| lease가 만료됨(`serverNow >= expiresAt`) | `409 LEASE_TOKEN_INVALID`, `reason: "expired"` | `decision: "deny"`, `reason: "LEASE_TOKEN_INVALID"` |
| lease가 완료·중단·만료 표시됨 | `409 LEASE_TOKEN_INVALID`, `reason: "inactive"` | `decision: "deny"`, `reason: "LEASE_TOKEN_INVALID"` |
| 더 낮은 `epoch`의 옛 토큰(같은 범위가 새 grant로 대체됨) | `409 LEASE_TOKEN_INVALID`, `reason: "superseded"` | `decision: "deny"`, `reason: "LEASE_TOKEN_INVALID"` |
| 토큰 소유 주체·`agentId`가 요청과 다름(탈취·전용) | `409 LEASE_TOKEN_INVALID`, `reason: "owner_mismatch"`. 별도로 요청 `agentId` 자체가 남의 것이면 먼저 `403 AGENT_ID_FORBIDDEN` | `decision: "deny"`, `reason: "LEASE_TOKEN_INVALID"`(또는 403) |
| 토큰은 유효하지만 요청 쓰기 scope를 덮지 않음 | `409 LEASE_REQUIRED`, `details.scope`에 덮지 않는 scope | `decision: "deny"`, `reason: "LEASE_REQUIRED"` |
| 유효 토큰이 모든 scope를 덮고 다른 점유와 겹치지 않음 | 허용 | `decision: "allow"` |

- 탈취된 토큰은 유효한 lease를 가진 주체가 아니면 쓰지 못한다. lease 소유권은 `agentId` 문자열만이 아니라 `(subjectId, agentId)`와 토큰으로 판정한다.
- 훅을 거치지 않는 직접 파일 쓰기는 사전 `check`와 실제 쓰기 사이에 경쟁 조건이 남는다. 서버를 거치는 쓰기는 토큰 재검증을 쓰기 트랜잭션에 포함해 펜싱이 확정적이며, 훅·`pre-commit`은 최선 노력 방어선이다.

## 7. 신원

### 7.1 주체와 agentId

- **주체(subject)** 는 인증 자격(Bearer 토큰·API 키)의 안정된 식별자다(현재 `AccessControl`의 `AccessPrincipal.id`). 역할과 표·공간 범위를 함께 가진다.
- **agentId**는 점유 소유자·이벤트 행위자로 쓰는 작업 주체 이름이다(세션, 훅 실행, 배치 작업 등).
- 주체와 `agentId`를 분리하되 **주체마다 쓸 수 있는 `agentId`를 바인딩**한다. 클라이언트가 보낸 `agentId`만으로 소유권을 인정하지 않는다.

### 7.2 바인딩 규칙

1. 관리자는 자격(주체)마다 허용 `agentId` 목록을 설정한다(`agentIds` 허용 목록). 기본값은 그 주체의 `agentId = subjectId` 하나다.
2. **세션 스코프 네임스페이스**: 관리자가 해당 주체에 세션 바인딩을 허용하면 `agentId = "<subjectId>:<sessionSuffix>"`를 쓸 수 있다. 접두사 `<subjectId>:`를 소유한 주체만 그 `agentId`를 쓸 수 있으므로 세션마다 동적으로 id를 만들 수 있고 다른 주체의 `agentId`를 사칭할 수 없다. 주체 id에는 구분자 `:`를 쓰지 않는다.
3. 요청에 `agentId`가 없으면 그 주체의 기본 `agentId`(허용 목록이 하나면 그 값, 아니면 `subjectId`)를 쓴다. 기본값이 없거나 모호하면 `VALIDATION_ERROR`다. `mcp-agent`, `unknown-agent` 같은 암묵적 대체값은 쓰지 않는다(개발 모드는 7.4).
4. 요청 `agentId`가 그 주체의 허용 목록·네임스페이스에 없으면 **`403 AGENT_ID_FORBIDDEN`** 으로 거부하고 상태를 바꾸지 않는다. `details`에 요청 `agentId`와 주체 id를 싣고 감사 로그에 남긴다.
5. lease 토큰은 발급 시 `(subjectId, agentId)`에 묶는다. 연장·수정·완료·중단은 같은 `subjectId`와 같은 `agentId`만 할 수 있다. 같은 주체의 다른 `agentId`도 이 lease를 대신 갱신·완료·중단할 수 없다(세션 간 분리를 위해).
6. 같은 `agentId` 문자열은 바인딩 규칙상 한 주체에만 속한다. 따라서 2절의 "같은 주체" 판정은 `(subjectId, agentId)`가 같다는 뜻이며, 다른 주체가 같은 `agentId`를 쓰려는 시도는 4번에서 먼저 거절된다.
7. 바인딩 검사는 `agentId`를 받는 모든 표면에 적용한다: REST 본문, `X-Agent-Id` 헤더, MCP 도구의 `agentId` 인자, Claude Code 훅의 `session_id`/`AGENT_HUB_NAME`, Git `pre-commit`의 `AGENT_HUB_ID`/`AGENT_HUB_NAME`. MCP 세션 인증 주체가 있는데 인자 `agentId`가 다른 주체의 것이면 거절한다.
8. 조회·이벤트 구독의 권한은 기존 표·공간 범위(`AccessControl`)를 따르고, 쓰기·lease 소유권은 바인딩된 `agentId`와 토큰으로 판정한다. `abort all`도 같은 `(subjectId, agentId)`의 lease만 대상으로 한다.

예: 주체 `alice`에 `["alice", "alice:ci-runner"]` 또는 `alice:*` 세션 바인딩이 있으면 `alice:session-42`는 허용되고 `bob`, `bob:session-42`, `alice-other`는 `403 AGENT_ID_FORBIDDEN`이다. 공유 토큰 하나로 여러 Claude Code 세션을 운영하던 구성은 토큰의 주체 id를 접두사로 세션 `agentId`를 만들거나, 관리자가 세션 id를 허용 목록에 넣는 방식으로 이전한다(열린 질문 Q10).

### 7.3 감사와 거부

- 인증 실패(자격 없음·무효)는 `401`(현재 `AccessControl` 본문 코드는 `authentication_required`/`invalid_credentials`), 역할·표 범위 부족은 `403`(본문 `forbidden`), `agentId` 사칭은 `403 AGENT_ID_FORBIDDEN`이다.
- 거부된 사칭 시도와 토큰 소유 불일치는 기존 보안 감사 로그(`SecurityAuditLog`)에 주체·요청 `agentId`·동작·결과로 남긴다.
- 민감한 `agentId` 목록·토큰 원문은 응답에 되돌려 보내지 않는다.

### 7.4 인증이 꺼진 개발 모드

로컬 개발에서 인증이 비활성화된 경우(`BUN_GRAPH_DB_AUTH_REQUIRED=false`, 비운영) 모든 요청을 단일 로컬 주체 `local`로 보고 입력 `agentId`를 그대로 받을 수 있다. 이 모드는 신원 보장·사칭 방지를 제공하지 않는다고 경고를 남겨야 하며, 운영 환경에서는 인증을 켜고 바인딩을 적용한다(열린 질문 Q10).

## 8. 이벤트

### 8.1 공통 봉투

모든 점유 이벤트는 다음 공통 필드를 가진다.

```json
{
  "id": 1234,
  "type": "claim",
  "at": "2026-12-21T10:00:00.000Z",
  "scope": { "space": "workspace-a", "path": ["src", "login.ts"], "depth": "self", "facets": ["*"] },
  "subjectId": "alice",
  "agentId": "alice:session-7",
  "claimId": "clm_01J...",
  "epoch": 42,
  "source": "hub"
}
```

| 필드 | 필수 | 설명 |
|---|---|---|
| `id` | 예 | 권위 저장소의 **영속 단일 증가 시퀀스**. SSE `id` 필드와 `Last-Event-ID` 재개 커서로 쓴다. 재시작·정리 후에도 재사용하지 않는다. |
| `type` | 예 | 이벤트 종류(8.2). |
| `at` | 예 | 서버 UTC ISO-8601 시각. |
| `scope` | 예(또는 전역 이벤트만 `null`) | 이벤트가 가리키는 정규 `Scope`. 전역 `resync`만 `null`을 허용한다. |
| `subjectId` | 아니오 | 인증 주체 id. 관측만 된 미러 쓰기처럼 알 수 없으면 생략. |
| `agentId` | 아니오 | 행위자·점유자 id. 관측만 된 쓰기는 `null`/생략. |
| `claimId`, `epoch` | lease·lock·토큰 관련 이벤트에서 예 | 펜싱 토큰. |
| `source` | 아니오 | `hook`, `hub`, `watcher` 등 쓰기 출처. |
| 어댑터 필드 | 아니오 | `tableId`, `nodeId`, `fromPath`, `kind` 등 호환·조회용 부가 필드. |

### 8.2 이벤트 종류

| `type` | 발생 시점 | 주요 필드 |
|---|---|---|
| `plan` | 의도 발행·갱신·만료 | `planId`, `phase`/`op`, `notice`, `expiresAt` |
| `claim` | lease 획득·연장(`renewed`)·`updating` 전이·완료·중단·만료 | `claimId`, `epoch`, `planId`, `state`/`op`, `expiresAt`, `handoffSummary`(완료) |
| `lock` | 락 획득·연장(`held`)·해제(`released`)·만료 | `lockId`/`claimId`, `epoch`, `state`, `expiresAt` |
| `change` | 노드 리비전 커밋(어댑터의 영속 변경 기록) | 변경 시퀀스, 리비전 버전, `op`, `properties` |
| `write` | 훅·허브 보고, 원시 쓰기 판정, 미러 감지 | `outcome: ok\|warned\|blocked`, `source`, `properties`/패싯, `holders[]` |
| `path` | 미러가 생성·삭제·이동 감지 | `op: created\|deleted\|moved`, `fromScope`/이전 경로, `kind` |
| `untracked` | 보고 없는 미러 변경이 유예 시간(기본 5초) 안에 대응 보고를 못 받음 | `holders[]`(현재 겹치는 점유자) |
| `resync` | CRDT 병합 등으로 클라이언트가 스냅숏을 다시 읽어야 함 | `reason`, `scope`/`scopes` 또는 `tableIds` |

- `ready`·keep-alive 주석·커서 만료로 합성한 `resync`는 제어 프레임이며 영속 로그에 남기지 않는다. 그 밖의 이벤트는 영속 로그에 남긴다.
- `write`의 `blocked`는 거부된 쓰기 시도도 관측하기 위해 발행한다. 적용된 쓰기만 `ok`/`warned`다.
- `claim`/`lock` 획득 충돌로 거부된 요청은 상태 변경 이벤트를 발행하지 않는다(감사·메트릭만 남김).

### 8.3 영속 시퀀스

- 권위는 이벤트를 append-only 로그에 저장하고 `id`를 단조 증가로 발급한다. 상태 변경 이벤트는 **상태 변경과 같은 트랜잭션**에서 로그에 추가해, 커밋된 변경과 이벤트가 어긋나지 않게 한다. 롤백되면 이벤트도 남지 않는다.
- 전달(구독자 fan-out)은 커밋 뒤에 한다. 구독자가 없어도 로그에는 남긴다.
- 시퀀스는 재시작 후에도 이어진다. 삭제·보존 정리된 id는 다시 발급하지 않는다.
- 느린 구독자는 연결을 끊어 재연결·재개하게 한다. 서버가 무한히 버퍼링하지 않는다.

### 8.4 SSE와 `Last-Event-ID` 재개

- 스트림 프레임은 `id: <event.id>`, `event: <type>`, `data: <JSON 봉투>` 형식이며, 연결 직후 `ready` 제어 이벤트(`schemaVersion`, 필터, 현재 `headId`)를 보낸다. `retry: 3000`, 유휴 시 15초마다 keep-alive 주석을 보낸다.
- 인증·권한은 일반 조회와 같다. 구독 필터(공간·표·범위)는 재생과 실시간 모두에 적용하며, 권한 없는 자원의 이벤트는 보내지 않는다.
- **재개 절차**
  1. `Last-Event-ID` 헤더(브라우저 EventSource 자동 전송) 또는 `?lastEventId=` 쿼리에서 커서를 읽는다. 헤더가 우선한다.
  2. 현재 `headId`를 읽고 구독을 등록하여, 스냅숏 이후에 커밋된 이벤트가 빠지지 않게 한다(등록과 `headId` 읽기 사이에 들어온 이벤트는 `id > headId` 버퍼로 합친다).
  3. 커서가 없으면 `ready` 후 실시간 이벤트만 보낸다.
  4. 커서가 보존 범위 안이면 `ready` 후 `id > cursor`인 로그 이벤트를 오름차순으로 필터에 맞춰 재생하고, 이어서 `id > max(headId, 마지막 재생 id)`인 실시간 이벤트를 중복 없이 보낸다. 필터 때문에 id가 연속하지 않을 수 있으므로 클라이언트는 마지막으로 받은 `id`를 커서로 쓴다.
  5. 커서가 보존 범위보다 오래됐거나, `headId`보다 크거나, 해석할 수 없으면 합성 `resync`(`reason: "cursor_expired"`/`"invalid_cursor"`)를 보낸 뒤 현재 `headId` 이후부터 실시간으로 보낸다. 클라이언트는 스냅숏(보드·트리·컨텍스트)을 다시 읽고 이어서 적용한다.
- 보존 기간 기본값은 **권위당 24시간, 최대 100,000개 이벤트**(먼저 도래하는 쪽)다. 보존을 넘긴 이벤트는 오래된 것부터 정리하며, 정리 때문에 쓰기·발행을 막지 않는다(열린 질문 Q12).
- 구독자가 따라오지 못하면 연결을 닫는다. 클라이언트는 `Last-Event-ID`로 재연결해 보존 범위 안이면 이어 받고, 밖이면 `resync`를 받는다.

## 9. 오류 코드 목록과 HTTP·MCP 대응

### 9.1 응답 모양

REST 오류는 HTTP 상태와 함께 다음 모양이다(현재 `/api/hub/*`, `/api/workspace/*`, `/api/concurrency/*`와 같다).

```json
{
  "success": false,
  "error": "사람이 읽을 수 있는 메시지",
  "code": "WORKSPACE_CLAIM_CONFLICT",
  "details": { "conflicts": [] },
  "conflicts": []
}
```

MCP의 도메인 오류는 JSON-RPC 오류가 아니라 도구 결과의 `isError: true`와 본문에 구조화 `code`를 싣는다(현대 프로토콜에서는 같은 JSON을 `structuredContent`에도 싣는다).

```json
{
  "success": false,
  "toolName": "hub_claim",
  "serviceName": "AgentHub",
  "error": "사람이 읽을 수 있는 메시지",
  "code": "WORKSPACE_CLAIM_CONFLICT",
  "details": { "conflicts": [] },
  "conflicts": []
}
```

인증 실패·없는 도구·잘못된 도구 인자 스키마는 MCP 전송 계층의 JSON-RPC/HTTP 오류로 처리할 수 있다. 도구가 실행되어 도메인 검증에 실패하면 위 `isError` 모양을 쓴다. 판정 도구(`hub_check`)의 정상 결과는 오류가 아니라 `decision`(`allow`/`warn`/`deny`)와 `report`를 담은 성공 결과다.

### 9.2 코드 표

| 코드 | HTTP | MCP | 의미·발생 조건 |
|---|---|---|---|
| `VALIDATION_ERROR` | 400 | `isError` + `code` | 본문·필드·scope·패싯·TTL·모드·토큰 문법 등 입력 검증 실패 |
| `PATH_OUTSIDE_SPACE` | 400 | `isError` + `code` | 경로 탈출, 절대 경로, 루트 밖 심볼릭 링크, 공간 밖 경로 |
| `PATH_VALIDATION_UNAVAILABLE` | 503(제안; 현재 MCP 전용) | `isError` + `code` | 경로 검증기(미러)가 없어 fail-closed |
| `SPACE_NOT_FOUND` | 404 | `isError` + `code` | 알 수 없는 공간 키 |
| `PATH_NOT_FOUND` | 404 | `isError` + `code` | 색인된 경로가 있어야 하는 조회·앵커 대상이 없음 |
| `SPACE_ALREADY_EXISTS` | 409 | `isError` + `code` | 같은 공간 이름·루트가 이미 등록됨 |
| `INVALID_OCCUPANCY_MODE` | 400 | `isError` + `code`(제안) | 모드 헤더·값이 `advisory`/`enforce`가 아님(본문 검증은 현재 `VALIDATION_ERROR`) |
| `WORKSPACE_CLAIM_CONFLICT` | 409 | `isError` + `conflicts[]`/`details` | lease·락 획득이 다른 주체 점유와 겹침. 모드와 무관 |
| `WORKSPACE_CLAIM_NOT_FOUND` | 404 | `isError` + `code` | 수명주기 요청이 없는 claim을 참조 |
| `WORKSPACE_CLAIM_NOT_OWNED` | 409 | `isError` + `details` | 남의 lease·종료/만료된 lease에 heartbeat·수정·완료·중단 시도 |
| `OCCUPANCY_VIOLATION` | 409 | `isError` + `details.report` | `enforce`에서 남의 점유와 겹치는 직접 쓰기 거부. `details`는 `OccupancyReport` |
| `LEASE_REQUIRED` | 409(쓰기); `check`는 200 + `decision: "deny"`, `reason: "LEASE_REQUIRED"` | 쓰기 `isError` + `code`; `check` 성공 결과의 `reason` | `enforce` + `requireLease: true`에서 덮는 유효 자기 lease·토큰이 없음 |
| `LEASE_TOKEN_INVALID` **(신규 확정)** | 409 | `isError` + `code` + `details.reason`; `check`는 `decision: "deny"`, `reason: "LEASE_TOKEN_INVALID"` | 제시한 토큰이 존재하지 않음, 만료(`expired`), 종료(`inactive`), 대체됨(`superseded`), 소유 불일치(`owner_mismatch`) |
| `AGENT_ID_FORBIDDEN` **(신규 확정)** | 403 | `isError` + `code` | 인증 주체가 요청 `agentId`를 쓸 수 없음(사칭 거부, 분류는 `SecurityAuditLog` 기록) |
| `ROW_LOCK_CONFLICT` | 409 | `isError` + `details` | 행 락이 다른 소유자에게 잡혀 있음 |
| `ROW_LOCK_NOT_OWNED` | 409 | `isError` + `details` | 자기 락이 아닌데 연장·해제 시도 |
| `CONCURRENCY_CONFLICT` | 409 | `isError` + `details` | 기대 버전과 현재 버전이 다름(CAS 실패) |
| `NOT_IMPLEMENTED` | 501 | `isError` + `code` | 해당 서비스·기능이 구성되지 않음 |
| `INTERNAL_ERROR` | 500 | `isError` + `code` | 예상하지 못한 서버 오류 |
| `authentication_required` / `invalid_credentials` | 401 | MCP 인증 오류 | 자격 없음·무효(현재 `AccessControl` 본문 코드) |
| `forbidden` | 403 | MCP 권한 오류 | 역할·표 범위 부족(현재 `AccessControl` 본문 코드) |
| `not_found` | 404 | MCP 오류 | 표 범위 은닉 대상(존재 여부를 숨김) |
| `rate_limited` | 429 | MCP 오류 | 요청 빈도 제한 |
| `request_too_large` | 413 | MCP 오류 | 요청 본문 크기 제한 |

- 공개 REST 경로와 기존 코드(`WORKSPACE_CLAIM_CONFLICT`, `ROW_LOCK_CONFLICT`, `OCCUPANCY_VIOLATION` 등)는 그대로 유지한다. 새 코드 `LEASE_TOKEN_INVALID`, `AGENT_ID_FORBIDDEN`은 추가다(열린 질문 Q17).
- `check`의 `report`에는 `mode`, `dryRun: true`, `allowed`, `properties`(패싯 정규화 목록), `violations[]`가 있고, 각 위반에는 점유자·겹친 패싯·경로·scope가 실린다. `LEASE_REQUIRED`처럼 합성된 거부는 `holderId: "lease-required"` 같은 합성 표시와 `reason`으로 구분할 수 있다.

## 10. 바인딩

### 10.1 프로토콜 동작별 대응

| 프로토콜 동작 | REST | MCP 도구 | 훅·SSE |
|---|---|---|---|
| 공간 등록·조회·설정 변경 | `POST /api/hub/spaces`, `GET /api/hub/spaces`, `PATCH /api/hub/spaces/:space` | 없음 | SessionStart가 `GET /api/hub/spaces`로 문맥 조회 |
| 트리·보드·앵커·문맥 읽기 | `GET /api/hub/tree?space=&path=&depth=`, `GET /api/hub/board?space=`, `GET /api/hub/anchors?space=&path=`, `GET /api/hub/context?space=&path=` | `hub_tree`, `hub_context` (`hub_anchors`·`hub_board` 없음) | `plan`/`claim`/`lock`/`change`/`write`/`path`/`untracked`/`resync` SSE |
| 의도(plan) | `POST /api/hub/plan`, `POST /api/workspace/plan` | `hub_plan`, `workspace_plan` | `plan` SSE |
| lease 획득(claim) | `POST /api/hub/claim`, `POST /api/workspace/claim` | `hub_claim`, `workspace_claim` | `claim` SSE |
| lease 연장(heartbeat) | `POST /api/hub/heartbeat`, `POST /api/workspace/heartbeat` | `hub_heartbeat`, `workspace_heartbeat` | `claim` SSE |
| lease 진행(`updating`) | `POST /api/workspace/update`(허브 경로 전용 `update` 없음) | `workspace_update` | `claim` SSE |
| lease 완료(+인계) | `POST /api/hub/complete`, `POST /api/workspace/complete` | `hub_complete`, `workspace_complete` | `claim` SSE |
| lease·의도 중단 | `POST /api/hub/abort`, `POST /api/workspace/abort` | `hub_abort`, `workspace_abort` | `claim` SSE |
| 쓰기 전 판정(`check`) | `POST /api/hub/check`(경로), `POST /api/concurrency/occupancy`(노드 기준), 직접 쓰기 가드 | `hub_check` | Claude Code `PreToolUse`, Git `pre-commit` |
| 쓰기 후 보고(`report-write`) | `POST /api/hub/report-write` | 없음 | Claude Code `PostToolUse` |
| 락 획득·연장·해제·목록 | `POST /api/concurrency/claim`, `/heartbeat`, `/release`, `GET /api/concurrency/locks` | 없음 | `lock` SSE. workspace `*` claim은 내부적으로 행 락을 연결 |
| 버전 커밋·변경 조회 | `POST /api/concurrency/commit`, `GET /api/concurrency/changes`, `GET /api/concurrency/revisions/:nodeId` | `workspace_update`/`workspace_complete`의 `commitRevision`(MCP 전용 변경 조회 도구 없음) | `change` SSE |
| CRDT 스냅숏·병합 | `GET /api/workspace/crdt/snapshot`, `POST /api/workspace/crdt/merge` | `workspace_crdt_snapshot`, `workspace_crdt_merge` | `resync` SSE |
| 원시 노드·속성 쓰기 | GraphQL/REST/MCP 쓰기 + `NodeWriteOccupancyGuard`(`X-Agent-Id`, `X-Occupancy-Mode`, 응답 `X-Occupancy-Report`) | 같은 가드 적용(현재 토큰 없음) | `write` SSE |
| 이벤트 스트림 | `GET /api/hub/events?space=`, `GET /api/workspace/events?tableId=` | 없음 | SSE `event/id/data`, `ready`, `Last-Event-ID`(제안), keep-alive |

### 10.2 훅 바인딩

| 훅 | 언제 | 하는 일 | 실패·경계 |
|---|---|---|---|
| Claude Code `PreToolUse` | `Edit`·`Write`·`MultiEdit`·`NotebookEdit` 직전 | 도구 입력의 파일 절대 경로로 `POST /api/hub/check`(op `write`). `deny`면 `permissionDecision: "deny"`와 이유, `warn`이면 허용 + 경고 문맥을 모델에 전달 | 허브 연결 실패·무효 응답은 기본 fail-open 경고, `AGENT_HUB_FAIL_CLOSED=true`면 `deny`. HTTP 200 본문이 JSON 객체가 아니면 `invalid_json`, `decision`이 없거나 값이 이상하면 `invalid_response` 텔레메트리 |
| Claude Code `PostToolUse` | 같은 도구 실행 직후 | 파일 SHA-256(`contentHash`, 16 MiB 이하)과 지연을 `POST /api/hub/report-write`로 보고 | 보고 실패는 fail-open 경고. 미러 변경과 보고를 대조해 `untracked`를 판정 |
| Claude Code `SessionStart` | 세션 시작 | `AGENT_HUB_INJECT_CONTEXT=true`일 때만 공간 문맥·최근 인계를 `additionalContext`로 주입 | 기본 꺼짐 |
| Claude Code `SessionEnd` / `Stop` | 세션 종료 | 같은 `agentId`의 점유를 `POST /api/hub/abort`(`all: true`)로 중단. `AGENT_HUB_SPACE`가 있으면 그 공간만 | 실패는 경고만 |
| Git `pre-commit` | 커밋 전 | 스테이징 목록(`git diff --cached --name-status --find-copies-harder --diff-filter=ACMRDT -z`)을 읽어 이름 변경 이전 경로는 `delete`, `T`(typechange) 및 나머지 대상은 `write`로 `POST /api/hub/check`. `deny`가 하나라도 있으면 커밋 차단(종료 1) | HTTP 400/401/403(`PATH_OUTSIDE_SPACE`, `VALIDATION_ERROR`, 인증/권한 거부)과 `SPACE_NOT_FOUND` 이외의 404 및 `PATH_OUTSIDE_SPACE` 본문 코드는 차단. 네트워크 오류·시간 초과·5xx·비객체/무효 `decision` 200 응답은 경고 후 fail-open. 텔레메트리는 `hook-telemetry`에 배치 보고 |

- 훅 공통 환경 변수: `AGENT_HUB_URL`(없으면 무동작), `AGENT_HUB_TOKEN`(Bearer), `AGENT_HUB_NAME`, `AGENT_HUB_TIMEOUT_MS`(기본 1500ms). Git 훅은 `AGENT_HUB_ID`도 읽고, 에이전트 id를 `AGENT_HUB_ID` → `AGENT_HUB_NAME` → `git config user.name` → `git-pre-commit` 순으로 정한다.
- 제안 v1의 훅은 7절의 `agentId` 바인딩(Claude Code `session_id`를 세션 스코프 `agentId`로 매핑 등)과 6절의 `X-Lease-Token` 전달을 따른다. 토큰이 없으면 판정만 하고, 토큰이 있으면 제시된 토큰의 유효성·커버리지를 `check`가 검증한다.

### 10.3 SSE 바인딩

- 허브 공간 스트림은 `GET /api/hub/events?space=<space>`이며, 그 공간 표의 이벤트를 `path`/`tableId` 필터로 보낸다. `space`를 생략하면 모든 이벤트를 보낸다(전역 읽기 권한 필요).
- 워크스페이스 스트림은 `GET /api/workspace/events?tableId=<id 또는 identifier>`이며 해당 표 이벤트를 보낸다. `tableId`를 생략하면 전체다.
- 현재 구현은 초기 `ready` 이벤트(`tableKeys`) 뒤 실시간 이벤트만 보내고 `Last-Event-ID` 재생·영속 시퀀스가 없다(8절, 12절). 제안 v1은 위 URL 모양을 유지하면서 8.4의 재개·보존을 추가한다.

## 11. 어댑터

어댑터는 자원 종류별로 `space` 정본 키, `path` 정규화, `facets` 어휘, `depth` 해석, 쓰기 scope 확장, 이벤트 `scope` 매핑을 정의한다. 공통 규약은 다음과 같다.

- scope 정규화·탈출 검증을 어댑터 경계에서 수행하고, 권위 검사는 정규 scope만 받는다.
- 어댑터는 요청한 동작이 바꾸는 scope 집합을 모두 펼쳐 판정한다. 하나라도 겹치면 거부한다.
- 어댑터가 관리하는 파생 메타데이터(미러의 크기·mtime·해시 갱신 등)는 시스템 소유이며 사용자 lease 판정 대상이 아니다. 사용자 메타데이터 변경만 `meta` 패싯으로 다룬다.

### 11.1 표 어댑터: 행·셀·행 락·표 락

`space`는 표 정본 키, 표 루트는 `path: []`, 행은 `path: [rowId]`(행 노드 id를 한 세그먼트로)다. 행 id는 불투명·불변이다.

| 자원 | Scope |
|---|---|
| 셀 | `{ space: tableKey, path: [rowId], depth: "self", facets: [columnId] }` (`columnId`는 노드 열 `content`/`title`/`description`/`metadata` 또는 속성(열) identifier) |
| 행 | `{ space: tableKey, path: [rowId], depth: "self", facets: "*" }` 또는 바꾸는 패싯 목록 |
| 행 락(`lock`) | `{ space: tableKey, path: [rowId], depth: "subtree", facets: "*" }` (락은 항상 subtree+*) |
| 표 락(`lock`) | `{ space: tableKey, path: [], depth: "subtree", facets: "*" }` (모든 행·셀·앞으로 생길 행 포함) |
| 표 루트 멤버십 | `{ space: tableKey, path: [], depth: "self", facets: ["rows"] }` (행 추가·삭제) |

| 동작 | 선언할 쓰기 scope |
|---|---|
| 셀 값 쓰기 | 해당 셀 scope |
| 행의 여러 열 쓰기 | 바꾸는 열(패싯) 목록의 행 `self` scope. 전체 행 저장·삭제는 행 `*` |
| 행 생성 | 표 루트 `rows` + 새 행 `self` `"*"` |
| 행 삭제 | 행 `self` `"*"` + 표 루트 `rows` |
| 행 락 | 행 락 scope. 같은 주체의 해당 행 lease가 있으면 락 해제·만료와 함께 정리 |
| 표 락 | 표 락 scope |

- 노드 필드 쓰기는 실제로 바뀐 열만 패싯으로 선언한다(삭제는 `"*"`). 속성 값 쓰기는 그 속성 identifier를 패싯으로 쓴다.
- 표 락의 `path: []` + `subtree`는 모든 행 path의 접두사이므로 모든 셀·행 lease와 겹친다.
- 행 락은 행 path의 `subtree`이므로 같은 행의 셀·행 lease와 겹치고, 다른 행이나 표 락(`[]` subtree)과도 겹친다.

### 11.2 폴더 트리 어댑터

`space`는 허브 공간 정본 키, `path`는 공간 루트 기준 정규화 상대 경로 세그먼트다. 루트는 `[]`다.

| 자원 | 패싯 | 설명 |
|---|---|---|
| 파일 | `content`, `meta`, 앵커 `md:<slug>` / `ts:<symbol>`, `"*"` | `content`는 파일 바이트, `meta`는 사용자 메타데이터(제목·설명·속성), 앵커는 11.3의 이름이다. `"*"`는 파일 전체. |
| 디렉터리 | `children`, `meta`, `"*"` | `children`은 직계 자식 생성·삭제·이름 변경, `meta`는 디렉터리 사용자 메타데이터. 하위 트리 작업은 `subtree` + `"*"`. |
| 없는 경로 | 요청한 패싯(기본 `["*"]`) | lease를 만들 수 있다. 어댑터는 `pending` 표시만 남기고 파일 시스템에 경로를 만들지 않는다. 재색인 후에도 보존하며, 실제 파일·디렉터리가 생기면 종류만 갱신한다. 부모의 `subtree` lease는 새로 생기는 자손을 자동으로 덮는다. |

| 동작 | 선언할 쓰기 scope |
|---|---|
| 파일 생성 | 새 파일 `self`(기본 `content`+`meta` 또는 `"*"`) + 부모 `self` `["children"]` |
| 파일 내용 편집(구조 변경 가능) | 파일 `self` `content` + 바뀔 수 있는 모든 앵커(알 수 없으면 `"*"`). 편집이 앵커 이름·구조를 바꾸지 않음을 어댑터가 보장할 수 있으면 해당 앵커 패싯만 쓴다 |
| 앵커 내부 편집 | 파일 `self` `[anchor]`(이름·구조 불변일 때만) |
| 파일 메타데이터 변경 | 파일 `self` `["meta"]` |
| 파일 삭제 | 파일 `self` `"*"` + 부모 `self` `["children"]` |
| 디렉터리 생성 | 부모 `self` `["children"]` + 새 디렉터리 `self` `["meta"]` |
| 디렉터리 삭제 | 디렉터리 `subtree` `"*"` + 부모 `self` `["children"]` |
| 이동·이름 변경 `from → to` | 출발 `from` `subtree` `"*"` + 양쪽 부모 `self` `["children"]` (`from` 부모와 `to` 부모. 같은 부모면 하나) |
| 덮어쓰기 이동 | 위 scope + 대상 `to` `subtree` `"*"`(대상이 이미 있거나 그 경로에 lease가 있을 때). 덮어쓰기는 명시적 허용이 없으면 거부한다(열린 질문 Q15) |

- `children` 패싯은 직계 자식 이름 집합을 바꾸는 작업을 나타낸다. 대상 자식 자체에 대한 lease는 대상 경로 scope로 따로 선언·판정한다.
- `subtree` lease는 디렉터리 하위의 아직 없는 파일·디렉터리까지 덮는다. 디렉터리 `children` lease는 그 디렉터리의 직계 목록 조작만 나타내며 자식 파일 내용 lease와 겹치지 않는다(대상 파일 scope를 함께 선언해야 한다).
- 경로 해석은 공간 루트 실재 경로(realpath) 기준으로 하고, 심볼릭 링크·`..` 탈출·공간 밖 경로는 `PATH_OUTSIDE_SPACE`다. 무시 규칙(`.gitignore`·공간 제외 목록)에 걸린 경로도 주소 검증은 동일하게 한다.

### 11.3 문서 앵커 어댑터

문서는 폴더 트리 파일의 한 종류이며, 문서 앵커는 같은 파일 자원의 패싯으로 표현한다.

- `space`는 문서 공간 정본 키, `path`는 문서 파일 경로, `depth`는 보통 `self`다. 문서 하위 트리(`subtree`)는 파일 디렉터리 구조의 subtree 규칙을 따른다.
- 패싯은 `content`, `meta`, 마크다운 제목 앵커 `md:<slug>`, TypeScript/JavaScript 심볼 앵커 `ts:<symbol>`이다. 앵커 이름은 정규화(앞뒤 공백 제거, `md:`/`ts:` 접두사 유지)하며 `"*"`와 빈 이름은 앵커 이름으로 쓰지 않는다.
- 앵커 lease는 `path: [..., doc]`, `depth: "self"`, `facets: ["md:intro"]`처럼 만든다. 같은 문서의 서로 다른 앵커는 동시에 점유할 수 있고, 문서 `"*"` lease는 모든 앵커와 겹친다. 앵커 lease는 행 락/문서 전체 락을 잡지 않는다.
- 획득 시 `anchorSnapshots: { "<anchorName>": "<contentHash>" }`를 저장할 수 있다. `contentHash`는 줄 번호가 아니라 앵커 본문 정규화 텍스트의 해시다(빈 본문은 빈 해시). 생략하면 어댑터가 현재 파일에서 추출해 캡처할 수 있다.
- **앵커 이름 변경 대응**: 파일 내용이 바뀐 뒤 사라진 앵커는 ① 새로 나타났고, ② 다른 활성 lease가 그 새 앵커를 점유하지 않았고, ③ 비어 있지 않은 스냅숏 해시가 새 앵커의 본문 해시와 같고, ④ 사라진 앵커와 새 앵커가 서로 유일한 1:1 대응일 때만 새 이름으로 패싯을 이관한다. 이관 시 `properties`(패싯)를 새 이름으로 바꾸고 `metadata.renamedAnchors`에 `{ from, to, reason: "content-hash-match" }`를 기록하며 스냅숏을 갱신하고 `claim` 이벤트를 발행한다.
- 위 조건이 하나라도 맞지 않으면(일치 0개·2개 이상, 빈 지문, 다른 lease가 대상 점유, 본문·이름 동시 변경) 추측하지 않는다. 기존 앵커 이름을 유지하고 `metadata.missingAnchors`에 표시한다.
- 문서 내용을 구조적으로 바꾸는 쓰기(제목·심볼 이름 변경, 대규모 재작성)는 `content` 또는 `"*"` lease가 필요하다. 앵커 lease는 어댑터가 앵커 이름·구조가 그대로임을 확인할 수 있는 범위 편집에만 쓴다(열린 질문 Q16).

## 12. 현재 구현 대응표와 후속 단계

이 절은 수용 계약이 아니라 이 저장소의 현재 구현(`main @ 36dc45d`)을 기록한다. 기준은 `main`의 `src/application/{hub,services,security}`, `src/presentation/http/routes`, `src/mcp`, `bin/agent-hub-hook`, `scripts/hub-pre-commit`, `scripts/qa-hub-browser.ts`, `scripts/run-hub-qa-report.ts`이다. 구현 상태는 **구현됨 / 부분 구현 / 미구현**으로 표시한다.

### 12.1 프로토콜 요소별 현재 구현

| 프로토콜 요소 | 현재 구현(파일·심볼) | 상태 | 제안과의 차이 |
|---|---|---|---|
| 자원 주소(Scope) 정규화·경로 검증 | `src/application/hub/PathNormalization.ts`(`normalizeRelativePath`, `isDescendantOrSelf`, `subtreePathRange`, `PathOutsideSpaceError`), `PathIndexService.ts`(`requireSpace`, `getSpace`, `resolveSpaceForPath`, `ensurePendingNode`, `source_root_path` 영속 별칭), `SpaceMirror.ts`(`resolveValidatedTreePath`, `resolveSpaceForValidatedPath`, `.gitignore` 1 MiB 일반 파일 제한) | 부분 구현 | 공간 경로는 `/` 구분 문자열이고 `path` 세그먼트 배열·단일 `Scope` 객체가 없다. 공간 키는 표 id와 identifier 별칭을 모두 받는다. 파일은 요청과 무관하게 `node`로 좁히고, 없는 경로는 `pending` 노드로 만든다. 디렉터리 기본 scope는 `subtree`, 그 밖은 `node`다. 심볼릭 링크·탈출(루트 별칭 fallback 포함)은 `PATH_OUTSIDE_SPACE`로 거부하고 `.gitignore`는 1 MiB 이하 일반 파일만 적용한다. 표·문서는 독립 Scope 주소가 아니라 노드/속성 claim과 허브 경로로 각각 표현된다. |
| 겹침 규칙 | `src/application/hub/PathOccupancyService.ts`(`overlapWithSubject`, `collectOccupancyEntries`, `describeClaim`, `describeLock`), `src/application/services/OccupancyPolicy.ts`(`findPropertyOverlap`, `normalizePropertyScope`, `WILDCARD_PROPERTY`), `AgentWorkspaceCrdtService.ts`(`claimWorkspace`의 속성 겹침·행 락 확인) | 부분 구현 | 경로 점유는 같은 space·같은 경로 패싯 겹침·subtree 접두사·같은 `agentId` 예외·행 락 `subtree+*`를 2절과 같게 판정한다. 허브 claim은 조상·자손 검사와 생성을 한 트랜잭션으로 묶는다. 다만 워크스페이스 표 claim은 같은 노드 속성만 보고 조상·자손 개념이 없으며, subtree에 `facets: "*"` 불변식을 강제하지 않는다. 같은 주체가 다른 plan으로 겹치는 표 claim을 잡으면 허브 경로 계층은 자기 claim을 먼저 중단하지만 표 서비스는 충돌로 거부한다. |
| 의도(intent)와 CRDT | `AgentWorkspaceCrdtService.ts`(`announcePlan`, `publishLocalRegister`, `mergeCrdtSnapshot`, `agent_crdt_intents`, `agent_crdt_clock`, `bgdb-workspace-crdt/v2`, Lamport/HLC·묘비·`DEFAULT_MAX_MERGE_LAMPORT_SKEW`), `PathOccupancyService.ts`(`plan`), `HubRoutes.ts` `/api/hub/plan`, MCP `hub_plan`·`workspace_plan` | 구현됨 | 의도는 비차단 CRDT 레지스터이며 겹침 목록을 반환한다. 키는 `(table_id, node_id, agent_id, plan_id)`이고 경로 메타데이터(`metadata.path`, `metadata.scope`)를 함께 저장한다. 기본 TTL은 허브 `plan` 15분, 워크스페이스 서비스 24시간으로 다르다. 2절의 통합 `Scope` 키·전역 만료 판정·이벤트 `scope` 객체는 제안이다. |
| lease 수명주기·TTL·재시작 | `AgentWorkspaceCrdtService.ts`(`claimWorkspace`, `heartbeatClaim`, `updateWorkspace`, `completeWorkspace`, `abortWorkspace`, `requireLiveOwnedClaim`, `markClaimsExpired`, 기본 claim TTL 60초), `PathOccupancyService.ts`(`claim`/`heartbeat`/`complete`/`abort`, 기본 TTL 10분, `pending` 노드, 앵커 메타데이터), `WorkspaceRoutes.ts`, `HubRoutes.ts`, MCP `hub_*`·`workspace_*` | 부분 구현 | 단일 SQLite 트랜잭션·단일 권위, 속성 겹침 시 `409 WORKSPACE_CLAIM_CONFLICT`, heartbeat 연장, 완료 인계(`handoffSummary`), 중단 묘비, 만료 지연 판정, SQLite WAL 영속과 재기동 후 유지가 구현됐다(재기동은 `tests/e2e/agent-hub-restart.e2e.test.ts`). `epoch`·lease 토큰 펜싱, 서버 시각 강제(`nowIso`를 REST 본문에서 받음), 허브 경로 claim의 `updating` 전이(허브 claim은 `claimed`에 머물고 완료로 바로 감), subtree 패싯 불변식은 없다. `expired`는 읽기·획득 시 지연 표시되며 만료 전이 `claim` 이벤트는 따로 발행하지 않고, `abortWorkspace`는 만료된 본인 claim의 묘비 정리용 abort를 허용한다. |
| lock | `RowConcurrencyService.ts`(`node_locks`, `claimLock`, `heartbeatLock`, `releaseLock`, `listActiveLocks`, 기본 TTL 30초, `ROW_LOCK_CONFLICT`/`ROW_LOCK_NOT_OWNED`), `ConcurrencyRoutes.ts`(`/api/concurrency/claim|heartbeat|release|locks|occupancy|commit|changes|revisions`), `AgentWorkspaceCrdtService.ts`(전체 노드 `*` claim이 행 락을 원자적으로 획득·연장·해제), `PathOccupancyService.ts`(`describeLock`이 행 락을 `subtree`+`*`로 취급) | 부분 구현 | 행 단위 TTL 락과 `lock` 이벤트(`held`/`released`)는 있다. 락 전용 토큰·`epoch`, 표 전체/디렉터리 subtree 락 API, MCP 락 도구, 다중 scope 원자 락은 없다. |
| 모드·강제 | `OccupancyPolicy.ts`(`resolveOccupancyMode`·`parseOccupancyMode`, `BUN_GRAPH_DB_OCCUPANCY_MODE`는 `RepositoryModule.ts`에서 주입), `PathIndexService.ts`(`getEffectiveMode`), `PathOccupancyService.ts`(`check`의 `allow/warn/deny`, `requireLease` 위반 `holderId: "lease-required"`), `NodeWriteOccupancyGuard.ts`(원시 노드 쓰기 전 점검·`write` 이벤트), `OccupancyHttp.ts`(`X-Agent-Id`, `X-Occupancy-Mode`, `X-Occupancy-Report`, `readNodeWriteContext`, `withOccupancyReport`) | 구현됨 | 서버→공간→요청 순 강제 하한, `advisory` 경고/`enforce` 409 `OCCUPANCY_VIOLATION`, claim 충돌은 모드 무관 409, `enforce`+`requireLease`의 `LEASE_REQUIRED` deny가 구현됐다. 제안의 "제시한 토큰은 모드 무관 검증"은 토큰·펜싱 구현 후 성립한다. `check`의 `reason`은 현재 `LEASE_REQUIRED`/`OCCUPANCY_CONFLICT`/`NONE` 메트릭·보고용이고 `LEASE_TOKEN_INVALID` reason은 없다. |
| 펜싱 | 없음 | 미구현 | `claimId`만 있고 `epoch`·lease 토큰 발급·`X-Lease-Token`/`leaseTokens` 운반·쓰기 트랜잭션 내 토큰 재검증·`LEASE_TOKEN_INVALID`가 없다. 현재 소유권은 `agentId` 문자열 비교로만 확인한다. |
| 신원·바인딩 | `AccessControl.ts`(`AccessPrincipal.id/role/tableIds/expiresAt`, `AccessControl.authorize`, `authorizeExternalRequest`, `classifyHubApiAccess`의 허브 경로별 읽기/쓰기/관리 권한과 `resolveHubPathTableId`/`resolveHubClaimTableId`), `HubRoutes.ts`의 `body.agentId`, `McpRootToolHandlers.ts`의 `resolveHubAgentId`·`resolveWorkspaceAgentId`, `bin/agent-hub-hook`의 `resolveAgentId`, `scripts/hub-pre-commit`의 에이전트 id 결정 | 부분 구현 | Bearer/API 키 인증, 역할(`reader`/`writer`/`admin`), 표 범위 격리, 허브 공간 표 범위 ACL은 있다. 주체→`agentId` 바인딩 검사가 없어 인증된 어느 토큰이든 임의 `agentId`를 보낼 수 있고, 하나의 `AGENT_HUB_TOKEN`을 여러 세션 `session_id`가 공유할 수 있다. MCP는 인자 `agentId` → 인증 주체 id → `"mcp-agent"` 순, Claude Code 훅은 `session_id` → `AGENT_HUB_NAME` → `"unknown-agent"` 순, Git 훅은 `AGENT_HUB_ID` → `AGENT_HUB_NAME` → `git config user.name` → `"git-pre-commit"` 순으로 `agentId`를 정한다. `403 AGENT_ID_FORBIDDEN`은 없다. |
| 이벤트·SSE | `WorkspaceEvents.ts`(`WorkspaceEventBus`, `WorkspaceEventSink.atomically`, 프로세스 내 `id`·`at`, 종류 `plan/claim/lock/change/write/path/untracked/resync`), `WorkspaceEventStream.ts`(`/api/workspace/events`, `ready`, `id/event/data`, `retry: 3000`, 15초 keep-alive, 느린 클라이언트 종료, `resync.tableIds` 범위 전달), `HubRoutes.ts`(`/api/hub/events?space=`, `/api/hub/board`의 `eventCursor`), `WriteReportService.ts`(`write`·`untracked`), `PathIndexService.ts`(`path`·`write` watcher) | 부분 구현 | 이벤트 종류·공통 `path`/`scope` 메타데이터·트랜잭션 커밋 후 발행·SSE 스트림·CRDT 병합 `resync.tableIds` 표 필터가 있다. 그러나 `id`는 프로세스 내 순번이며 리스너가 있을 때만 증가하고 재시작 시 초기화된다. 영속 이벤트 로그·`Last-Event-ID` 재생·보존 기간·커서 만료 `resync`는 없다. 현재 이벤트의 `scope`는 `"node"|"subtree"` 문자열이고 수용 계약의 `Scope` 객체가 아니다. |
| 오류 코드·HTTP/MCP | `OccupancyHttp.ts`, `ConcurrencyRoutes.ts`, `WorkspaceRoutes.ts`, `HubRoutes.ts`의 `errorResponse`, `AccessControl.responseFor`, `McpToolExecutionAspect.ts`(`executeMcpServiceTool`의 `isError: true` 구조화 payload), `DomainException.ts`(`OCCUPANCY_VIOLATION` 등) | 부분 구현 | 표의 기존 코드는 구현됐다(`VALIDATION_ERROR`, `PATH_OUTSIDE_SPACE`, `SPACE_NOT_FOUND`, `PATH_NOT_FOUND`, `SPACE_ALREADY_EXISTS`, `WORKSPACE_CLAIM_CONFLICT`, `WORKSPACE_CLAIM_NOT_FOUND`, `WORKSPACE_CLAIM_NOT_OWNED`, `OCCUPANCY_VIOLATION`, `ROW_LOCK_CONFLICT`, `ROW_LOCK_NOT_OWNED`, `CONCURRENCY_CONFLICT`, `NOT_IMPLEMENTED`, `INTERNAL_ERROR`, `PATH_VALIDATION_UNAVAILABLE`[MCP 전용]). `LEASE_TOKEN_INVALID`, `AGENT_ID_FORBIDDEN`은 없고, `INVALID_OCCUPANCY_MODE`는 헤더 검증 경로에만 있다. |
| 바인딩(REST/MCP/훅/SSE) | `HubRoutes.ts`(`/api/hub/spaces`, `PATCH /api/hub/spaces/:space`, `/board`, `/tree`, `/anchors`, `/context`, `/plan`, `/claim`, `/heartbeat`, `/complete`, `/abort`, `/check`, `/report-write`, `/hook-telemetry`, `/events`), `WorkspaceRoutes.ts`(`/api/workspace/*` 10종), `WorkspaceBoardRoutes.ts`, `ConcurrencyRoutes.ts`, `McpToolRegistry.ts`+`McpRootToolHandlers.ts`(`hub_*` 8종, `workspace_*` 10종), `bin/agent-hub-hook`, `scripts/hub-pre-commit` | 구현됨 | 10절 표의 경로·도구·훅 동작이 구현됐다. 제안과의 차이: 허브 경로 `update` 없음, MCP `hub_*`에 `report-write`·락·공간 설정·앵커·보드·이벤트 도구 없음, MCP 락 도구 없음, 훅의 lease 토큰 전달 없음. |
| 어댑터: 표 행/셀/락 | `AgentWorkspaceCrdtService.ts`(속성 claim, 노드 `*` claim, 인계), `RowConcurrencyService.ts`(노드 행 락), `NodeWriteOccupancyGuard.ts`(바뀐 노드 열·속성 identifier를 패싯으로 점검), `OccupancyPolicy.ts` | 부분 구현 | 셀=속성(열) identifier, 행=노드, 행 락=`node_locks`, 전체 행 `*` claim이 행 락을 함께 잡는 구조로 동작한다. 표 루트 `rows` 패싯·표 전체 락·`Scope` 경로 주소는 없다. 표 키는 id/identifier 별칭을 허용한다. |
| 어댑터: 폴더 트리 | `PathIndexService.ts`(경로 노드·`kind: dir|file|pending`·`parentOf`·서브트리 범위 조회), `PathNormalization.ts`, `SpaceMirror.ts`(초기 스캔·감시·실경로/심볼릭 링크 검증·이동 추적), `PathOccupancyService.ts`(`node/subtree`, `pending`, 앵커 claim), `IgnoreMatcher.ts` | 부분 구현 | 경로 정규화·탈출 차단·`pending` 노드·디렉터리 `subtree`·파일 앵커 claim·미러 `path` 이벤트는 있다. `content`/`meta`/`children` 패싯 구분, 이동 시 양쪽 부모 `children` scope, subtree `facets: "*"` 불변식, 파일 `meta`와 시스템 파생 메타데이터 분리는 없다. 이동은 미러가 감지해 색인·이벤트를 반영한다. |
| 어댑터: 문서 앵커 | `AnchorExtractor.ts`(`md:<slug>`·`ts:<Symbol>` 추출, `normalizeAnchorName`, 본문 해시), `PathOccupancyService.ts`(`anchorSnapshots`, `reconcileAnchors`, `renamedAnchors`/`missingAnchors`, `listActiveAnchorClaims`), `PathIndexService.ts`·`SpaceMirror.ts` 앵커 재조정, REST `/api/hub/anchors`·`anchorSnapshots[ByPath]`, MCP `hub_*`의 `anchors`·스냅숏 | 부분 구현 | M5 앵커 추출·스냅숏·유일 1:1 지문 이관·모호 시 유지와 `missingAnchors` 표시는 구현됐다. 앵커 lease의 범위 편집 검증, `content` 구조 변경과 앵커의 명시적 커버 관계, 토큰 펜싱은 제안 단계다. |

### 12.2 현재 구현의 핵심 파일과 동작 요약

- **워크스페이스 점유 계층**: `OccupancyPolicy.ts`(모드·정규화·겹침·보고서·`OccupancyViolationError`), `AgentWorkspaceCrdtService.ts`(plan CRDT, claim·heartbeat·update·complete·abort, CRDT 스냅숏/병합), `RowConcurrencyService.ts`(버전·행 락·변경 로그), `NodeWriteOccupancyGuard.ts`(원시 쓰기 점검·`write` 이벤트), `WorkspaceEvents.ts`(이벤트 버스·`atomically`), `WorkspaceBoard.ts`(보드 스냅숏)이 현재 동작한다.
- **허브 경로 계층**: `src/application/hub/`의 `PathNormalization`·`PathIndexService`·`PathOccupancyService`·`AnchorExtractor`·`WriteReportService`·`IgnoreMatcher`는 이식 가능한 코어이고, `SpaceMirror.ts`만 Node 파일 시스템(`node:fs`·감시)에 의존한다. `hub_spaces`(`source_root_path` 영속 별칭 포함)·경로 노드·`pending`·앵커 메타데이터는 SQLite에 영속하며, 재시작 E2E(`tests/e2e/agent-hub-restart.e2e.test.ts`)가 `require_lease` 마이그레이션·점유·`pending`·감시자 복구를 검증한다.
- **QA 자동화 기준선(`main @ 36dc45d`)**: `scripts/qa-hub-browser.ts`(`QA-08`, Chrome CDP 기반 `/studio/hub` 실브라우저 검증, `DEF-06` 해소)와 `scripts/run-hub-qa-report.ts`(`QA-14`, 통합 QA 리포트)가 구현돼 있고 `test:lanes:audit` 기준선은 175파일(`123/37/5/10`)이다. `QA-13`(Windows 경로·감시 매트릭스)은 별도 `PLANNED` 항목으로 남아 있다.
- **전송·권한**: `HubRoutes`·`WorkspaceRoutes`·`ConcurrencyRoutes`·`OccupancyHttp`·`WorkspaceEventStream`이 REST/SSE를 제공하고, `McpToolRegistry`·`McpRootToolHandlers`가 `hub_*` 8종·`workspace_*` 10종을 제공한다. `AccessControl`이 인증, 역할, 표 범위와 허브 경로별 권한(`spaces` POST/PATCH는 전역 `admin`, 조회는 공간 표 범위 `read`, `plan`/`claim`은 `write`, `check`는 `read`, `report-write`는 `write`, `heartbeat`/`complete`/`abort`는 `claimIds`의 공간 표 해석)을 판정한다.
- **훅**: `bin/agent-hub-hook`(Claude Code `PreToolUse`/`PostToolUse`/`SessionStart`/`SessionEnd`/`Stop`)과 `scripts/hub-pre-commit`(Git pre-commit, `--diff-filter=ACMRDT`·`400/401/403` 및 `SPACE_NOT_FOUND` 외 `404` 차단)이 `/api/hub/check`·`/api/hub/report-write`·`/api/hub/hook-telemetry`·`/api/hub/abort`를 호출한다.
- **이벤트**: `WorkspaceEventBus`는 리스너가 있을 때만 이벤트에 프로세스 내 `id`를 붙여 전달한다. `WorkspaceEventStream`은 `ready` 뒤 실시간 프레임만 보내며, 영속 로그를 읽지 않는다. `GET /api/hub/board`의 `eventCursor`는 그 시점의 프로세스 내 마지막 이벤트 id다. 영속 변경 시퀀스(`node_change_log.seq`)는 별도로 존재하지만 SSE 커서·재개에는 연결되지 않는다.

### 12.3 후속 단계(`WP2`~`WP9`, Checkpoint A 확정)

실행 순서와 경계는 `PLAN.md`의 Wave 일정을 기준으로 확정한다. 각 단계는 앞 단계 위에서 동작하고 완료 조건을 자동 테스트·문서로 보인다.

| 단계 | Wave | 목표 | 주요 작업 | 완료 조건 |
|---|---|---|---|---|
| **WP2 프로토콜 코어** | 2 (직렬) | 포터블 `Scope`·겹침·`rows` 패싯 규약 공통화 | `src/application/occupancy/core/`(zero `node:*`), 겹침 판정 4곳 통합(`OccupancyPolicy`·`AgentWorkspaceCrdtService`·`RowConcurrencyService`·`OccupancyBoardState`), 표 루트 `rows` 패싯 규약 정의(`PathOccupancyService.ts:638`은 `WP8` 이관) | 표 기반·무작위 대칭성 테스트, 기존 점유 테스트 무수정 통과, `node:*` 0개 |
| **WP3 통합 lease 저장소** | 3 (직렬 → **Checkpoint B**) | 단일 `leases` 테이블(`v15`) 마이그레이션 | `agent_workspace_claims`·`node_locks` 멱등 통합, 전체 행 이중 기록 제거, 행 락/표 락(`path: []` `subtree` `"*"`) 저장 표현 지원, 원자적 겹침 검사·생성 | 마이그레이션 전/후 활성 lease 동등성, 멱등성, 행/표 락과 셀/속성 상호 배제 테스트 통과 |
| **WP4 펜싱 토큰** | 4 (`WP6`과 병렬) | 6절 구현(`X-Lease-Token: <claimId>:<epoch>`) | 영속 단조 `epoch`, 토큰 발급·운반(`X-Lease-Token`/`leaseTokens`), 쓰기 트랜잭션 재검증(원시 쓰기 가드·표 락·`rows` 가드 포함), `409 LEASE_TOKEN_INVALID` + `details.reason`, `advisory`에서도 제시된 무효 토큰 거부, `Q11` 전환기 `claimId` 단독 허용 | 만료·중단·대체·소유 불일치·위조·전환기 단독 호출 모드별 테스트 통과 |
| **WP6 영속 이벤트·SSE 재개** | 4 (`WP4`와 병렬) | 8절 구현(`v16`) | 영속 이벤트 로그·시퀀스, 트랜잭션 내 append, `Last-Event-ID` 재생·만료 `resync`, 보존 정리(24h/100k), `N-14` `resync.tableIds` 보존, `Q13` `scope: Scope`·`depth`·`eventSchemaVersion: 1` 이중 읽기 | 재시작 연속성, 누락 없는 재생, `resync`, 롤백 미저장, `tableIds` 필터 테스트 통과 |
| **WP5 신원 바인딩** | 5 (`WP7`과 병렬) | 7절 및 `F-16` 구현 | `AccessControl` 주체별 허용 `agentId`·`<subjectId>:<session>` 세션 스코프, `403 AGENT_ID_FORBIDDEN`, `SecurityAuditLog`, `bin/agent-hub-hook` 공유 토큰 세션 이전, 개발 모드 유지 | 사칭 거부, 세션 패턴 일치, 남의 claim 변경 거부, 훅 세션 호환, ACL 회귀 테스트 통과 |
| **WP7 MCP 확장** | 5 (`WP5`와 병렬) | 10절 기존 표면 확장(`A4`) | `occupancy_*` 7종 신설 없이 기존 `hub_*`(8)·`workspace_*`(10)에 `leaseTokens`·`epoch`·바인딩 반영 및 누락 기능 최소 보완, 문서·projection 동기화 | 도구별 계약 테스트, `projection:check`, `check:mcp-spec`, MCP 문서 반영 |
| **WP8 폴더 트리·앵커 어댑터 정렬** | 6 (`WP9`과 병렬) | 기배포 M1–M5를 v1 계약 위로 정렬 | `agent-hub-design.md` 갱신, `PathOccupancyService.ts:638` 및 `WP0` 별칭 잔존 3곳(`PathOccupancyService.ts:817`, `PathIndexService.ts:2186..2326`, `HubRoutes.ts:715`) 제거, `content`/`meta`/`children`/앵커 패싯, `Q15` 명시 덮어쓰기 플래그(`N-03` 정렬), `Q16` 앵커 편집 범위 검증, 훅 토큰 전달 | M1–M5 회귀·이동/덮어쓰기/앵커 구조 변경 테스트, `e2e` 재시작 테스트 통과 |
| **WP9 뷰어 트리 통합** | 6 (`WP8`과 병렬) | 기배포 `/studio/hub`·`/studio/occupancy` 통합 | `HubTreeState` 가상 그리드·롤업·`WP2` 코어·`WP6` `Last-Event-ID` 연결, `scripts/qa-hub-browser.ts`(`QA-08`)·`scripts/run-hub-qa-report.ts`(`QA-14`) 재사용, 선택적으로 `/studio/hub` `/favicon.ico` 404 해소(`QA-13` Windows는 별도 `PLANNED`) | 1만 경로 프레임 기준선, 접힌 디렉터리 충돌 롤업, 실브라우저·통합 QA 통과 |

의존 순서: `WP2` → `WP3` → **Checkpoint B** → `WP4` ‖ `WP6` → `WP5` ‖ `WP7` → `WP8` ‖ `WP9`. 병렬 쌍은 수정 파일을 겹치지 않게 분리한다(`WP4`/`WP5`가 모두 만지는 `OccupancyHttp` 때문에 `WP5`를 `WP4` 뒤로 둔다).

## 13. 확정 결정(`Q1`–`Q18`, Checkpoint A 승인)

아래 결정 지점은 Checkpoint A에서 기본값(및 `Q14`/`Q18` 번호 정렬)으로 확정됐다.

| 번호 | 질문 | 확정 결정 |
|---|---|---|
| Q1 | `subtree`에 명시적 패싯 목록이 오면? | `VALIDATION_ERROR`로 거부한다. 말단 자원의 `subtree → self` 좁힘(1.1절 3항)을 먼저 적용한 뒤, 여전히 `subtree`이면 패싯은 `"*"`만 허용한다. |
| Q2 | 존재하지 않는 경로의 lease를 허용하는가? | 허용한다. `pending` 표시만 남기고 파일 시스템에 만들지 않으며, 재색인 후에도 보존하고, 부모 `subtree` lease가 새 자손을 덮는다. 기본 `depth`는 `self`다. |
| Q3 | 같은 주체가 이미 가진 범위(또는 겹치는 범위)를 다시 lease하면? | 기존 자기 lease를 원자적으로 대체(supersede)하고 새 `claimId`·더 큰 `epoch`를 발급해 옛 토큰을 펜싱한다. 같은 `claimId`로 연장·범위 확장을 요청하면 같은 grant로 처리할지, 새 grant로 처리할지는 구현 시 확정하되 겹치는 새 범위는 새 epoch를 쓴다. |
| Q4 | 락의 정규 범위와 종류 | 모든 락은 `subtree` + `"*"`다. 행 락은 `path: [rowId]`, 표 락은 `path: []`, 디렉터리 락은 디렉터리 경로다. 말단 경로라도 락은 `self`로 좁히지 않는다. |
| Q5 | `requireLease`를 `advisory`에서도 강제하는가? | 아니다. `enforce`에서만 lease 없는 쓰기를 `LEASE_REQUIRED`로 거부하고, `advisory`에서는 허용한다(현재 동작과 같음). `enforce`가 되면 항상 lease가 필요한지도 별도 정책으로 두지 않고 `requireLease` 플래그로만 정한다. |
| Q6 | `updating` 전이는 언제 일어나는가? | lease를 싣는 첫 쓰기가 수락될 때 `updating`으로 전이하고, 명시적 `update`/`workspace_update`도 같은 전이를 한다. 허브 경로 lease도 이 규칙을 따른다. |
| Q7 | TTL 상한과 기본값 | 기본값은 plan 15분, lease 10분, lock 30초, heartbeat 주기 TTL/3이다. 서버 설정 상한을 두며 상한 초과는 `VALIDATION_ERROR`로 거부한다. 상한 기본값은 24시간으로 제안한다. |
| Q8 | `epoch` 발급 범위 | 권위 저장소당 단일 단조 증가 카운터(모든 scope 공통)로 발급하고 영속한다. scope별 카운터보다 단순하고 교차 scope 재사용 위험이 없다. |
| Q9 | 클라이언트가 보낸 시각(`nowIso`) 처리 | 공개 REST·MCP 판정은 서버 시각만 쓴다. `nowIso`는 내부 서비스·테스트 주입용으로만 남기고 HTTP/MCP 입력에서는 제거하거나 무시한다(마이그레이션 기간에는 경고). |
| Q10 | 신원 바인딩 기본값과 공유 토큰 이전 | 기본은 주체별 허용 목록이며, 설정이 없으면 `agentId = subjectId`만 허용한다. 여러 세션을 쓰려면 `<subjectId>:<session>` 세션 스코프를 명시적으로 허용하거나 세션 id를 목록에 넣는다. 인증 비활성 개발 모드는 단일 로컬 주체로 자유 `agentId`를 허용하되 운영에서는 금지한다. |
| Q11 | 수명주기 변경에 토큰을 필수로 요구하는가? | `heartbeat`·`complete`·`abort`·`update`도 `{claimId, epoch}` 토큰을 요구한다. 전환 기간에는 `claimId`만 보내는 기존 호출을 허용하고 응답에 `epoch`를 실어 주며, 펜싱 강제 시점에 토큰 누락을 `LEASE_TOKEN_INVALID`/`LEASE_REQUIRED`로 거부한다. |
| Q12 | 이벤트 보존 기간·용량·영속 범위 | 권위당 24시간, 최대 100,000개(먼저 도래하는 쪽)를 보존하고 오래된 것부터 정리한다. `ready`·keep-alive·커서 만료 합성 `resync`를 제외한 모든 종류를 영속 로그에 남긴다. 보존을 넘긴 커서는 `resync`로 복구한다. |
| Q13 | 현재 이벤트의 문자열 `scope` 필드와 새 `Scope` 객체 | v1 표준은 공통 `scope: Scope` 객체로 하고, 기존 `node`/`subtree` 문자열은 `depth` 같은 별도 필드로 옮긴다. 전환 기간에는 클라이언트·보드가 두 모양을 모두 읽고, `eventSchemaVersion: 1`로 구분한다. |
| Q14 | WP2~WP9 경계와 순서 | 12.3의 `PLAN.md` Wave 일정을 확정한다(`WP2` → `WP3` → Checkpoint B → `WP4` ‖ `WP6` → `WP5` ‖ `WP7` → `WP8` ‖ `WP9`). 각 단계 착수 전 범위 문서를 정렬한다. |
| Q15 | 이동·덮어쓰기의 쓰기 scope | 이동은 출발 `subtree` `"*"` + 양쪽 부모 `children`을 기본으로 하고, 대상이 이미 있거나 `pending` lease가 있으면 대상 `subtree` `"*"`를 추가한다. 덮어쓰기는 명시적 허용 플래그 없이는 거부한다(`WP8`에서 기존 `N-03` 덮어쓰기 동작 정렬). |
| Q16 | 앵커 lease의 범위 편집 보장 | 앵커 lease는 앵커 이름·구조가 변하지 않음을 어댑터가 확인할 수 있는 편집에만 허용하고, 구조를 바꿀 수 있는 쓰기는 문서 `content` 또는 `"*"` lease를 요구한다. 현재 훅은 기본 `"*"`로 점검한다. |
| Q17 | 새 오류 코드와 기존 응답 호환 | 기존 공개 코드(`WORKSPACE_CLAIM_CONFLICT`, `ROW_LOCK_CONFLICT`, `OCCUPANCY_VIOLATION`, `VALIDATION_ERROR` 등)는 이름·상태를 유지하고, `LEASE_TOKEN_INVALID`, `AGENT_ID_FORBIDDEN`만 새로 추가한다. `PATH_VALIDATION_UNAVAILABLE`은 HTTP에도 503으로 제안한다. `AccessControl`의 인증·권한 본문 코드(`authentication_required`, `forbidden`, `not_found` 등)는 기존 응답 호환을 위해 유지한다. |
| Q18 | 표 루트 `rows` 패싯과 표 락 도입 시점 | 표 어댑터에 `rows` 패싯과 표 락(`path: []` `subtree` `"*"`)을 추가하고, `WP2`(규약) → `WP3`(저장 표현) → `WP4`(원시 쓰기 가드·펜싱)에 걸쳐 구현한다. |
