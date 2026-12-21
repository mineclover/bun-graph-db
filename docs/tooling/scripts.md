# Scripts 디렉토리 및 CLI 명령 가이드

`bun-graph-db`의 `scripts/` 디렉토리와 `package.json` 검증·빌드·유틸리티 스크립트를 안내합니다. (Node.js 26 LTS + `pnpm` 12 + Vitest 5 기준)

## 📁 현재 `scripts/` 디렉토리 구조

```text
scripts/
├── database/
│   └── schema.sql                    # 스키마 기준 SQL (embedded-assets 생성 원본)
├── fixtures/                         # oa-sdk-projection-fixture.ts 등 검증 픽스처
├── check-codegen.ts                  # GraphQL codegen 최신 상태 검증
├── check-docs.ts                     # canonical 문서 frontmatter / 상대 링크 검증
├── check-release-artifacts.ts        # 배포 번들 exports/bin/.d.ts 계약 검증
├── ci-versions.ts                    # Node / pnpm / 의존성 버전 정책 검증
├── generate-embedded-assets.ts       # schema.sql → src/generated/embedded-assets.ts 생성
├── emit-dts.ts                       # 번들 .d.ts 방출
├── test-lanes.ts                     # Vitest 5 4개 레인 분류 감사 및 오케스트레이션
├── export-oa-sdk-projection-artifacts.ts # oa-sdk OpenAPI 3.2 투영 아티팩트 내보내기/검증
├── benchmark-hotpaths.ts             # 핵심 핫패스 성능 벤치마크 (--profile ci, --enforce)
├── benchmark-vector-storage.ts       # 벡터 저장/검색 성능 벤치마크
├── benchmark-hub-scan.ts             # 허브 10만 경로 초기 스캔 벤치마크 (QA-04)
├── benchmark-hub-watch.ts            # 허브 10만 경로 증분 감시 지연 벤치마크 (QA-06)
├── benchmark-hub-board.ts            # 허브 보드/트리 파이프라인 벤치마크 (QA-05)
├── hub-benchmark-baseline.ts         # 허브 벤치마크 공용 기준선 비교기
├── hub-simulator.ts                  # 에이전트 허브 경로 점유 시뮬레이터 (demo:hub)
├── occupancy-simulator.ts            # 워크스페이스 행·셀 점유 시뮬레이터 (demo:occupancy)
├── qa-hub-browser.ts                 # 실제 Chrome CDP 브라우저 QA 러너 (QA-08)
├── run-hub-qa-report.ts              # G1~G6 통합 QA 리포트 생성기 (QA-14)
├── hub-pre-commit                    # Git pre-commit 훅 판정 스크립트
├── init-database.ts                  # 로컬 SQLite 스키마 초기화
├── export-all-templates-fixed.ts     # 템플릿 일괄 내보내기 유틸리티
├── setup-git-hooks.sh                # Git pre-commit/pre-push 훅 설정
├── gql                               # 로컬 GraphQL CLI 헬퍼
└── *tabular-sync* / *google-oauth*   # Google Sheets Tabular Sync 설정·테스트 스크립트

bin/
└── agent-hub-hook                    # Claude Code PreToolUse/PostToolUse/SessionStart/SessionEnd 훅
```

---

## 🧪 핵심 검증 및 테스트 스크립트

### 정적 게이트 (`pnpm run check:static`)
```bash
pnpm run check:embedded    # embedded-assets.ts가 database/schema.sql과 동기화되었는지 검증
pnpm run check:docs        # canonical 문서 메타데이터 및 링크 무결성 검증
pnpm run ci:versions       # Node 26 / pnpm / 워크스페이스 버전 정책 검증
pnpm run check:biome       # Biome 린트 및 --error-on-warnings 검증
pnpm run typecheck         # TypeScript 기본 프로젝트 타입 검증
pnpm run typecheck:contract # OpenAPI 투영 계약 프로젝트 타입 검증 (tsconfig.contract.json)
pnpm run typecheck:benchmark # 벤치마크/스크립트 프로젝트 타입 검증 (scripts/tsconfig.benchmark.json)
pnpm run check:codegen     # GraphQL codegen 드리프트 검사
pnpm run build             # tsup 번들 빌드 검증
```

### 테스트 실행 (`pnpm` + Vitest 5)
```bash
pnpm run test:golden       # 핵심 기능 골든 데이터셋 3-런타임 검증
pnpm run test:lanes:audit  # 186개 테스트 파일의 4개 레인 분류 감사 (parallel-safe 134 / serial-only 37 / e2e 5 / stress 10)
pnpm run test              # 전체 테스트 스위트 실행
pnpm run test:parallel-safe # parallel-safe 레인
pnpm run test:serial-only  # serial-only 레인
pnpm run test:unit         # 단위 테스트 레인
pnpm run test:integration  # 통합 테스트 레인
pnpm run test:e2e          # E2E 테스트 레인
pnpm run test:stress       # 예약/수동 stress 레인
```

### OpenAPI 투영 & 벤치마크
```bash
pnpm run projection:check      # oa-sdk OpenAPI 3.2 투영 계약 결정적 검증
pnpm run benchmark:hotpaths:ci # 핫패스 레이턴시 회귀 검사
pnpm run benchmark:hotpaths:enforce # 기준선(--baseline) 대비 회귀 시 실패하는 enforce 게이트
pnpm run benchmark:hub:scan    # 허브 10만 경로 초기 스캔 기준선
pnpm run benchmark:hub:watch   # 허브 10만 경로 증분 감시 지연 기준선
pnpm run benchmark:hub:board   # 허브 보드/트리 1만 경로 기준선
pnpm run qa:hub:browser        # QA-08 실제 브라우저 시각·가상화 QA (--enforce 지원)
pnpm run qa:hub:report         # QA-14 통합 QA 리포트 (hub-qa-report.json/.md)
```

---

## 🛠️ 데이터베이스 & 운영 유틸리티

### 데이터베이스 초기화 & 임베디드 SQL 재생성
```bash
node --import tsx scripts/init-database.ts
pnpm run generate:embedded
```

### 에이전트 허브 & 점유 시뮬레이터
```bash
pnpm run demo:hub              # scripts/hub-simulator.ts: /studio/hub 경로 점유 시나리오
pnpm run demo:occupancy        # scripts/occupancy-simulator.ts: /studio/occupancy 행·셀 점유 시나리오
```

### 에이전트 허브 훅
- **Claude Code 훅 (`bin/agent-hub-hook`)**: `PreToolUse`에서 `POST /api/hub/check`, `PostToolUse`에서 `POST /api/hub/report-write`, `SessionStart` 문맥 주입(옵트인), `SessionEnd` 점유 중단을 수행합니다. `AGENT_HUB_URL`·`AGENT_HUB_TOKEN`·`AGENT_HUB_NAME`·`AGENT_HUB_LEASE_TOKEN(S)`·`AGENT_HUB_FAIL_CLOSED` 환경 변수를 읽습니다.
- **Git pre-commit 훅 (`scripts/hub-pre-commit`)**: `git diff --cached`의 스테이징 경로를 `POST /api/hub/check`로 점검하고 `AGENT_HUB_URL`이 없으면 무동작합니다.

### 템플릿 내보내기 (`scripts/export-all-templates-fixed.ts`)
```bash
node --import tsx scripts/export-all-templates-fixed.ts
```

### Google Sheets Tabular Sync 및 OAuth 스크립트
```bash
node --import tsx scripts/list-tabular-sync-configs.ts
node --import tsx scripts/smoke-google-sheets-tabular-sync.ts
```

> 참고: 레거시 `scripts/archive/`와 `utils/executeTemplate.ts`는 제거되었으며, 모든 개발·검증 명령은 Node.js 26 LTS + `pnpm` + Vitest 5 기준입니다.
