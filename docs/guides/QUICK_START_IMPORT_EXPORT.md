# 템플릿 Import/Export 빠른 시작 가이드

> [!NOTE]
> 이 문서에는 Bun-era CLI의 레거시 참고 워크플로(legacy reference workflows)가 포함되어 있습니다. 현재 Node 26 LTS / `pnpm` 환경에서는 `pnpm run dev`(기본 포트 4141)를 사용하며, 최신 운영·스크립트·MCP 절차는 [OPERATIONS_GUIDE.md](./OPERATIONS_GUIDE.md), [scripts.md](../tooling/scripts.md), [MCP README](../mcp/README.md), `graph-memory` CLI를 기준으로 확인하세요.

## 🚀 5분 만에 시작하기

### 1. 서버 실행
```bash
pnpm run dev
# 서버가 http://localhost:4141/graphql에서 실행됩니다
```

### 2. Demo 실행
```bash
# 완전한 Import/Export 데모 실행
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo:import-export

# 또는 직접 실행
# (제거된 레거시 명령; 현재는 examples/README.md 참고) demo/run-import-export-demo.ts
```

### 3. GraphQL Playground 사용
브라우저에서 http://localhost:4141/graphql을 열고 다음 예시를 실행해보세요:

#### 템플릿 Export
```graphql
mutation {
  exportTemplate(templateId: "1", includeStatistics: true) {
    success
    exportData
    filename
    errors { message }
  }
}
```

#### 템플릿 Import  
```graphql
mutation {
  importTemplate(
    jsonData: "여기에_JSON_데이터"
    generateNewIdentifier: true
  ) {
    success
    template { id identifier name }
    warnings
  }
}
```

## 📚 상세 문서

- **완전한 사용 가이드**: [template-system-guide.md](../templates/template-system-guide.md)
- **템플릿 Import/Export 서비스**: [TemplateImportExportService.ts](../../src/domain/services/TemplateImportExportService.ts)
- **템플릿 Export 유스케이스**: [ExportTemplateUseCase.ts](../../src/application/use-cases/templates/ExportTemplateUseCase.ts)

## 🔧 주요 기능

- ✅ **ID/식별자 기반 Export**: 유연한 템플릿 선택
- ✅ **통계 정보 포함**: 사용 횟수, 실행 시간 등
- ✅ **중복 처리**: 덮어쓰기 또는 새 식별자 생성
- ✅ **JSON 형태**: 표준 JSON 형식으로 호환성 보장
- ✅ **완전한 복원**: 모든 메타데이터와 설정 보존

## 💡 사용 사례

- 🔄 **개발 환경 간 템플릿 동기화**
- 💾 **템플릿 백업 및 복원**
- 🚀 **프로덕션 배포 관리**  
- 🔄 **팀 간 템플릿 공유**
- 📊 **템플릿 버전 관리**
