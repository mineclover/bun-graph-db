# Demo Code

> [!NOTE]
> 이 문서에는 Bun-era CLI의 레거시 참고 워크플로(legacy reference workflows)가 포함되어 있습니다. `demo/` 디렉터리와 `demo:*` 스크립트는 현재 저장소에 존재하지 않습니다. 현재 Node 26 LTS / `pnpm` 환경의 최신 예제·운영·스크립트·MCP 절차는 [OPERATIONS_GUIDE.md](../guides/OPERATIONS_GUIDE.md), [scripts.md](../tooling/scripts.md), [MCP README](../mcp/README.md), `graph-memory` CLI 및 [examples/README.md](../../examples/README.md)를 기준으로 확인하세요.

## Overview

**실제 서버를 대상으로 하는 데모 코드 디렉토리**

이 디렉토리는 실제 실행 중인 GraphQL 서버에 요청을 보내어 템플릿 쿼리 기능을 시연하는 코드들을 포함합니다.

## Structure

```
demo/
├── template-queries/           # 템플릿 쿼리 실행 데모
│   ├── basic-demo.ts          # 기본 CRUD 데모
│   ├── import-export-demo.ts  # Import/Export 기능 데모
│   ├── file-import-export-demo.ts # 파일 기반 Import/Export 데모
│   ├── advanced-demo.ts       # 고급 기능 데모  
│   └── performance-demo.ts    # 성능 측정 데모
├── exported-templates/         # Export된 JSON 파일들 저장소
├── fixtures/                  # 데모용 데이터
│   ├── demo-templates.ts      # 데모용 템플릿들
│   └── demo-queries.ts        # 데모용 쿼리들
├── utils/                     # 데모 유틸리티
│   ├── graphql-client.ts      # GraphQL 클라이언트
│   └── demo-runner.ts         # 데모 실행 도구
├── run-demo.ts               # 통합 데모 실행기
└── README.md                 # 이 파일
```

## Usage

### 기본 실행
```bash
# 기본 서버 주소 (http://localhost:4000)
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo

# 사용자 지정 서버 주소
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo --server http://localhost:3000
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo --server https://api.example.com/graphql

# 특정 데모 실행
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:basic
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:import-export
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:file-import-export
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:cleanup-files
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:advanced
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:performance
```

### 서버 주소 설정
- 환경변수: `GRAPHQL_SERVER=http://localhost:4000`
- 파라미터: `--server <URL>`
- 기본값: `http://localhost:4000`

## Demo Categories

### 1. Basic Demo (`basic-demo.ts`)
- 템플릿 생성/조회/업데이트/삭제
- GraphQL 쿼리 실행
- 기본적인 CRUD 작업 시연

### 2. Import/Export Demo (`import-export-demo.ts`) 
- 템플릿 JSON Export/Import 기능
- ID 및 식별자 기반 내보내기
- 중복 처리 옵션 (덮어쓰기/새 식별자)
- 통계 정보 포함/제외 옵션
- **실행**: `# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:import-export`
- **문서**: [완전한 사용 가이드](../templates/template-system-guide.md)

### 3. File Import/Export Demo (`file-import-export-demo.ts`) ⭐ **NEW**
- **실제 파일 시스템**을 사용한 Import/Export 테스트
- JSON 파일 저장 및 불러오기
- 배치 Export/Import 기능
- 백업 및 복원 시나리오 시뮬레이션
- 파일 유효성 검사 및 메타데이터 관리
- **실행**: `# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:file-import-export`
- **정리**: `# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:cleanup-files`
- **저장 위치**: `demo/exported-templates/`

### 4. Advanced Demo (`advanced-demo.ts`) 
- 복잡한 템플릿 검색
- 필터링 및 정렬
- 성능 통계 확인
- 변수 스키마 검증

### 5. Performance Demo (`performance-demo.ts`)
- 대용량 템플릿 처리
- 실행 시간 측정
- 성능 메트릭 수집
- 쿼리 최적화 시연

## 시나리오 샘플 문서

- [메모리 통합 시나리오 (`memory-integration-scenarios.md`)](./memory-integration-scenarios.md)
- [프롬프트 관리 시나리오 (`prompt-management-scenarios.md`)](./prompt-management-scenarios.md)
- [테이블 분리 시나리오 (`table-separation-scenarios.md`)](./table-separation-scenarios.md)
- [템플릿 실행 패턴 (`template-execution-patterns.md`)](./template-execution-patterns.md)
- [테스트 관리 시나리오 (`test-management-scenarios.md`)](./test-management-scenarios.md)

## Safety Notes

- 모든 데모는 읽기 전용 또는 임시 데이터를 사용합니다
- 프로덕션 서버에 대한 실행 시 주의하세요
- 데모 실행 전 서버 연결을 확인하세요
