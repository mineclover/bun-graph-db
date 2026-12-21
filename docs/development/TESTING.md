# Testing Guide

This document provides comprehensive guidance for testing in the bun-graph-db project using our **Test Isolation Strategy**.

## 🎯 Overview

Our testing approach ensures complete isolation between test suites, enabling:
- ✅ **Parallel execution** without conflicts
- ✅ **Independent databases** per test suite
- ✅ **Automatic cleanup** and resource management
- ✅ **Consistent results** across multiple runs

## 🚀 Quick Start

> 💡 **현재 Vitest 5 레인 기준**: 전체 테스트 스위트는 `pnpm run test` (`scripts/test-lanes.ts`, `parallel-safe` / `serial-only` / `e2e` / `stress` 4개 레인)로 실행하며, 레인 분류 감사는 `pnpm run test:lanes:audit`로 검증합니다. 아래 `test:unit`, `test:integration` 등은 레거시 격리 러너 호환 스크립트입니다.

### Run All Tests (Recommended)
```bash
pnpm run test
pnpm run test:lanes:audit
```

### Run by Category
```bash
# Fast unit lane (parallel-safe)
pnpm run test:parallel-safe

# Stateful unit, integration, contract, and system-query lane
pnpm run test:serial-only

# Legacy isolated integration subset runner (`tests/test-runner.ts integration`)
pnpm run test:integration

# Full end-to-end lane
pnpm run test:e2e

# Long-running stress/comprehensive lane
pnpm run test:stress

# Lane classification audit
pnpm run test:lanes:audit

# Single file or subset directly with Vitest
pnpm exec vitest run tests/unit/backup-service.test.ts
```

### Agent Hub, Occupancy Protocol v1 & QA
```bash
# 에이전트 허브 M1~M5 · 보안 · 텔레메트리 · 훅 장애 단위 스위트
pnpm exec vitest run tests/unit/agent-hub-m1.test.ts tests/unit/agent-hub-m2.test.ts tests/unit/agent-hub-m3.test.ts tests/unit/agent-hub-m4.test.ts tests/unit/agent-hub-m5.test.ts
pnpm exec vitest run tests/unit/agent-hub-security.test.ts tests/unit/agent-hub-telemetry.test.ts tests/unit/agent-hub-hook-faults.test.ts

# 점유 프로토콜 v1(WP0~WP9) 단위 스위트
pnpm exec vitest run tests/unit/occupancy-scope-core.test.ts tests/unit/occupancy-lease-store.test.ts tests/unit/occupancy-fencing.test.ts tests/unit/occupancy-durable-events.test.ts tests/unit/occupancy-identity.test.ts tests/unit/occupancy-mcp-tools.test.ts tests/unit/occupancy-folder-adapter.test.ts tests/unit/occupancy-tree-view.test.ts

# 재기동 복구 E2E
pnpm exec vitest run tests/e2e/agent-hub-restart.e2e.test.ts

# QA-08 실제 브라우저 시각·가상화 QA 및 QA-14 통합 QA 리포트
pnpm run qa:hub:browser
pnpm run qa:hub:report

# 50 에이전트 부하·감시자 소크 등 stress 레인
pnpm run test:stress
```

### Cleanup Test Environment
```bash
# Suites using mkdtempSync clean their own temp dirs in afterEach/afterAll.
# Remove leftovers from the legacy isolated runner fixture:
rm -rf /tmp/bun-graph-db-tests
```

## 📋 Test Categories

### Unit Tests (`tests/unit/`, `tests/template-indexing/`)
- **Environment**: File-based SQLite databases (enforced for full isolation)
- **Execution**: Parallel by default with unique database paths
- **Purpose**: Fast feedback, isolated logic testing
- **Performance**: < 100ms per test, < 5s per suite
- **Migration Status**: ✅ All critical tests migrated to file-based isolation

```bash
pnpm run test:unit
pnpm run test:unit:parallel  # Explicit parallel execution
```

**Example test structure**:
```typescript
import { TestDatabaseFactory } from '../fixtures/test-database-factory'

describe('Component Unit Tests', () => {
  let testEnv: any

  beforeEach(async () => {
    testEnv = await TestDatabaseFactory.createTestEnvironment('test-suite-name')
  })

  afterEach(async () => {
    await testEnv.cleanup()
  })

  test('should work correctly', async () => {
    const db = testEnv.database.getConnection()

    // Example: Create test table
    db.exec(`CREATE TABLE IF NOT EXISTS test_table (id INTEGER PRIMARY KEY, name TEXT)`)
    db.exec(`INSERT INTO test_table (name) VALUES ('test data')`)

    const result = db.prepare('SELECT * FROM test_table WHERE name = ?').get('test data')
    expect(result.name).toBe('test data')
  })
})
```

### Integration Tests (`tests/integration/`, isolated tests)
- **Environment**: File-based SQLite + isolated GraphQL servers (port range 5500-5999)
- **Execution**: Matrix parallel (each suite gets unique port)
- **Purpose**: API testing, component interaction
- **Performance**: < 1s per test, < 30s per suite
- **Server Management**: Automatic isolated server creation with TestDatabaseFactory schema

```bash
pnpm run test:integration
```

**Example test structure**:
```typescript
import { GraphQLTestServerManager } from '../fixtures/test-graphql-server'

const SUITE_NAME = 'api-integration-test'

describe('API Integration Tests', () => {
  let graphqlRequest: (query: string, variables?: Record<string, any>) => Promise<any>

  beforeAll(async () => {
    const server = await GraphQLTestServerManager.startServerForSuite(SUITE_NAME)
    console.log(`✅ Server started at: ${server.url}`)

    graphqlRequest = GraphQLTestServerManager.createRequestHelper(SUITE_NAME)
  }, 15000)

  afterAll(async () => {
    await GraphQLTestServerManager.stopServerForSuite(SUITE_NAME)
  })

  test('should handle GraphQL requests', async () => {
    const result = await graphqlRequest('query { __schema { types { name } } }')
    expect(result.data).toBeDefined()
    expect(result.data.__schema.types).toBeDefined()
  })
})
```

### E2E Tests (`tests/e2e/`)
- **Environment**: Full isolation with seed data and mocks
- **Execution**: Sequential (recommended)
- **Purpose**: Complete workflow validation
- **Performance**: < 5s per test, < 2min per suite

```bash
pnpm run test:e2e
```

**Example test structure**:
```typescript
import { TestIsolationHelpers } from '../fixtures/test-isolation-helpers'

describe('End-to-End Tests', () => {
  let testContext: IsolatedTestContext

  beforeAll(async () => {
    testContext = await TestIsolationHelpers.setupE2ETest('test-suite-name', {
      seedData: true,
      mockExternalServices: false
    })
  })

  afterAll(async () => {
    await testContext.cleanup()
  })

  test('should complete full workflow', async () => {
    // Multi-step workflow test
  })
})
```

## 🔧 Test Utilities

### TestIsolationHelpers

Main utility for creating isolated test environments:

```typescript
// Unit test (in-memory database)
const context = await TestIsolationHelpers.setupUnitTest('suite-name')

// Integration test (database + GraphQL server)
const context = await TestIsolationHelpers.setupIntegrationTest('suite-name')

// E2E test (full isolation + options)
const context = await TestIsolationHelpers.setupE2ETest('suite-name', {
  seedData: true,
  mockExternalServices: true,
  enableLogging: true
})

// Always cleanup
await context.cleanup()
```

### Performance Helpers

```typescript
const perf = TestIsolationHelpers.createPerformanceHelper('suite-name')

await perf.measure('database-operation', async () => {
  // Your operation
})

perf.reportStats() // Shows performance breakdown
```

### Assertion Helpers

```typescript
const assert = TestIsolationHelpers.createAssertionHelpers()

// GraphQL assertions
const data = assert.assertGraphQLResponse(result)

// Database assertions
const record = assert.assertDatabaseRecord(db, 'table', { id: 1 })

// Performance assertions
assert.assertPerformance(actualMs, 100, 'operation-name')
```

## 📊 Performance Monitoring

### Built-in Metrics

All test runs automatically track:
- Execution time per test and suite
- Database operation counts
- Memory usage patterns
- Server startup/shutdown times

### Performance Targets

| Test Type | Individual | Suite | Parallel |
|-----------|------------|-------|----------|
| Unit | < 100ms | < 5s | ✅ Unlimited |
| Integration | < 1s | < 30s | ✅ Port isolation |
| E2E | < 5s | < 2min | ⚠️ Sequential recommended |

### Monitoring Commands

```bash
# View performance stats
pnpm run test:unit -- --verbose

# Generate performance report
pnpm run test:all:isolated -- --report

# Benchmark specific category
time pnpm run test:integration
```

## 🐛 Debugging

### Debug Mode

```bash
# Enable debug logging
DEBUG=test:* pnpm run test:unit

# Verbose test runner output
pnpm run test:integration -- --verbose

# List leftover temp test directories
ls -la /tmp/bun-graph-db-tests 2>/dev/null || true
```

### Common Issues

#### Port Conflicts
```bash
# Check for busy test ports
lsof -i :14000-14100

# Remove leftover temp test databases
rm -rf /tmp/bun-graph-db-tests
```

#### Database Locks
```bash
# Clean up leftover files
rm -f /tmp/bun-graph-db-tests/*.sqlite*

# Remove the whole leftover temp directory
rm -rf /tmp/bun-graph-db-tests
```

#### Memory Issues
```bash
# Run with increased memory
NODE_OPTIONS="--max-old-space-size=4096" pnpm run test:e2e

# Monitor memory usage
NODE_OPTIONS="--expose-gc" pnpm run test:unit
```

### Debugging Test Failures

1. **Check isolation environment**:
   ```bash
   ls -la /tmp/bun-graph-db-tests 2>/dev/null || true
   ```

2. **Run single test with debug**:
   ```bash
   DEBUG=test:* pnpm exec vitest run tests/integration/specific-test.test.ts
   ```

3. **Inspect database state**:
   ```typescript
   // In your test
   const db = testContext.database!.database.getConnection()
   console.log(db.prepare('SELECT * FROM tables').all())
   ```

## 🔧 Lane Audit & Schema Migration Tooling

테스트 레인 분류 감사와 스키마 마이그레이션 검증은 다음 도구로 수행합니다.

### Lane Audit CLI

```bash
# 전체 레인 분류 감사 (186개 파일: parallel-safe 134 / serial-only 37 / e2e 5 / stress 10)
pnpm run test:lanes:audit

# 특정 레인만 실행
node --import tsx scripts/test-lanes.ts --lane parallel-safe
node --import tsx scripts/test-lanes.ts --lane serial-only
node --import tsx scripts/test-lanes.ts --lane e2e
node --import tsx scripts/test-lanes.ts --lane stress
```

- `scripts/test-lanes.ts`가 모든 테스트 파일을 4개 레인 중 하나로 분류하고 중복·누락을 감사합니다.
- 레거시 격리 하위 러너는 `node --import tsx tests/test-runner.ts unit` · `integration`으로 호환 제공됩니다.

### Schema Migration Runner

- `DatabaseMigrationRunner`가 `schema_migrations` 원장을 기준으로 `v1..v17` 마이그레이션을 각 버전별 단일 트랜잭션으로 적용합니다.
- 마이그레이션 계약과 이관 동작은 `tests/unit/database-migration-runner.test.ts` 및 `tests/unit/occupancy-lease-store.test.ts`에서 검증합니다.

## 🔄 CI/CD Integration

### GitHub Actions

- **`.github/workflows/test-isolation.yml` (`Node 26 Validation Lanes`)**: Node 26 + pnpm 12.21.0으로 다음 잡을 실행합니다.
  - `static`: `pnpm run check:static` (`check:embedded`·`check:docs`·`ci:versions`·`check:biome`·`typecheck`·`typecheck:contract`·`typecheck:benchmark`·`check:codegen`·`build`)
  - `lane-audit`: `pnpm run test:lanes:audit`
  - `unit-tests`: `pnpm run test:parallel-safe`
  - `serial-tests`: `pnpm run build` 후 `pnpm run test:serial-only`
  - `projection-contract`: `pnpm run projection:check` 및 `projection:export` 결정적 산출물 diff
  - `e2e-tests`: `pnpm run test:e2e`
  - `stress-tests`: 스케줄·수동 실행에서만 `pnpm run test:stress`와 `benchmark:hotpaths` 아티팩트 업로드
  - `test-summary`: 레인 결과 집계와 필수 레인 실패 시 종료 코드 1
- **`.github/workflows/cross-platform.yml` (`Cross-Platform Compatibility`)**: `ubuntu-latest`·`macos-latest`·`windows-latest` 매트릭스(`fail-fast: false`)에서 `check:docs`, `typecheck`, `node --check bin/agent-hub-hook`, `node --check scripts/hub-pre-commit`, `build` 및 크로스 플랫폼·허브 테스트를 실행합니다.

### Local CI Simulation

```bash
pnpm run test:lanes:audit
pnpm run test:parallel-safe
pnpm run test:serial-only
pnpm run test:e2e
pnpm run test:stress
pnpm run test:integration
```

## 📝 Writing Tests

### Test Examples

#### Unit Test Example
```typescript
// tests/unit/template-creation-isolated.test.ts
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { TestIsolationHelpers, type IsolatedTestContext } from '../fixtures/test-isolation-helpers'

const SUITE_NAME = 'template-creation-isolated'
let testContext: IsolatedTestContext

describe('Template Creation - Isolated Unit Tests', () => {
  beforeAll(async () => {
    testContext = await TestIsolationHelpers.setupUnitTest(SUITE_NAME)
  })

  afterAll(async () => {
    await testContext.cleanup()
  })

  test('should create template with validation', async () => {
    const db = testContext.database!.database.getConnection()

    // Create templates table
    db.exec(`
      CREATE TABLE IF NOT EXISTS templates (
        id INTEGER PRIMARY KEY,
        identifier TEXT UNIQUE,
        query_text TEXT,
        operation_type TEXT
      )
    `)

    // Test template creation
    const stmt = db.prepare('INSERT INTO templates (identifier, query_text, operation_type) VALUES (?, ?, ?)')
    const result = stmt.run('test-query', 'query { todos { id } }', 'query')

    expect(result.lastInsertRowid).toBeGreaterThan(0)
  })
})
```

#### Integration Test Example
```typescript
// tests/integration/ai-metadata-integration.test.ts
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { TestIsolationHelpers, type IsolatedTestContext } from '../fixtures/test-isolation-helpers'

const SUITE_NAME = 'ai-metadata-integration'
let testContext: IsolatedTestContext

describe('AI Metadata - Integration Tests', () => {
  beforeAll(async () => {
    testContext = await TestIsolationHelpers.setupIntegrationTest(SUITE_NAME)
  }, 30000)

  afterAll(async () => {
    await testContext.cleanup()
  })

  test('should create documentation via GraphQL API', async () => {
    const mutation = `
      mutation CreateDoc($input: CreateDocInput!) {
        createDoc(input: $input) {
          id
          tableId
          category
          content
        }
      }
    `

    const result = await testContext.graphqlRequest!(mutation, {
      input: {
        tableId: '58',
        category: 'USAGE',
        content: 'Test documentation content'
      }
    })

    expect(result.data.createDoc).toBeDefined()
    expect(result.data.createDoc.tableId).toBe('58')
    expect(result.data.createDoc.category).toBe('USAGE')
  })
})
```

#### E2E Test Example
```typescript
// tests/e2e/doc-system-e2e.test.ts
import { describe, test, expect, beforeAll, afterAll } from 'vitest'
import { TestIsolationHelpers, type IsolatedTestContext } from '../fixtures/test-isolation-helpers'

const SUITE_NAME = 'doc-system-e2e'
let testContext: IsolatedTestContext

describe('Doc System - E2E Tests', () => {
  beforeAll(async () => {
    testContext = await TestIsolationHelpers.setupE2ETest(SUITE_NAME, {
      seedData: true,
      mockExternalServices: false
    })
  }, 45000)

  afterAll(async () => {
    await testContext.cleanup()
  })

  test('should support complete CRUD workflow', async () => {
    // 1. Create
    const createResult = await testContext.graphqlRequest!(`
      mutation CreateDoc($input: CreateDocInput!) {
        createDoc(input: $input) { id }
      }
    `, {
      input: { tableId: '58', category: 'E2E_TEST', content: 'E2E content' }
    })

    const docId = createResult.data.createDoc.id

    // 2. Read
    const readResult = await testContext.graphqlRequest!(`
      query GetDoc($id: ID!) {
        getDoc(id: $id) { id content }
      }
    `, { id: docId })

    expect(readResult.data.getDoc.content).toBe('E2E content')

    // 3. Update
    await testContext.graphqlRequest!(`
      mutation UpdateDoc($id: ID!, $input: UpdateDocInput!) {
        updateDoc(id: $id, input: $input) { id }
      }
    `, { id: docId, input: { content: 'Updated content' } })

    // 4. Delete
    const deleteResult = await testContext.graphqlRequest!(`
      mutation DeleteDoc($id: ID!) {
        deleteDoc(id: $id) { success }
      }
    `, { id: docId })

    expect(deleteResult.data.deleteDoc.success).toBe(true)
  })
})
```

### Best Practices

1. **Use appropriate isolation level**:
   - Unit tests → In-memory DB
   - Integration tests → Server isolation
   - E2E tests → Full isolation with seed data

2. **Always cleanup**:
   ```typescript
   afterAll(async () => {
     await testContext.cleanup()
   })
   ```

3. **Use meaningful suite names**:
   ```typescript
   // Good
   await TestIsolationHelpers.setupUnitTest('user-authentication')

   // Bad
   await TestIsolationHelpers.setupUnitTest('test-1')
   ```

4. **Leverage performance helpers**:
   ```typescript
   const perf = TestIsolationHelpers.createPerformanceHelper('suite-name')
   await perf.measure('operation', async () => { /* test */ })
   ```

5. **Use assertion helpers**:
   ```typescript
   const helpers = TestIsolationHelpers.createAssertionHelpers()
   const data = helpers.assertGraphQLResponse(result)
   ```

### Migration from Legacy Tests

1. **Identify isolation needs**:
   - Database access → Unit test
   - GraphQL API → Integration test
   - Full workflow → E2E test

2. **Replace setup/teardown**:
   ```typescript
   // Before
   beforeAll(async () => {
     // Manual setup
   })

   // After
   beforeAll(async () => {
     testContext = await TestIsolationHelpers.setupIntegrationTest('suite-name')
   })
   ```

3. **Update test structure**:
   ```typescript
   // Before
   const response = await fetch('http://localhost:4000/graphql', ...)

   // After
   const result = await testContext.graphqlRequest!(query, variables)
   ```

## 📚 Resources

### Documentation
- [Architecture Overview](../architecture/overview.md)
- [CI/CD Configuration](../../.github/workflows/test-isolation.yml)

### Core APIs
- [TestIsolationHelpers API](../../tests/fixtures/test-isolation-helpers.ts)
- [Test Database Factory](../../tests/fixtures/test-database-factory.ts)
- [GraphQL Test Server Manager](../../tests/fixtures/test-graphql-server.ts)

### Example Tests
- [Unit Test Example](../../tests/unit/mcp-modern-protocol.test.ts) - MCP `2026-07-28` / `2025-11-25` unit suite
- [DO SQLite Portability Test](../../tests/unit/cloudflare-do-sqlite-portability.test.ts) - Strict Cloudflare DO SQLite mock & single-node worker test
- [Use Cases & Hierarchy Test](../../tests/unit/use-case-scenarios-and-hierarchy.test.ts) - 6대 시나리오 및 계층 구조 검증

### Utilities
- [Lane Runner](../../scripts/test-lanes.ts)
- [Enhanced Test Runner](../../tests/test-runner.ts)

## 🎯 Migration Checklist

### From Legacy Tests to Isolated Tests

- [x] **Assess current test**: Identify what resources it uses (database, server, external services)
- [x] **Choose isolation level**:
  - Unit test (file-based DB) for pure logic ✅ All tests now use file-based SQLite
  - Integration test (DB + server) for API testing ✅ GraphQL server with port isolation (5500-5999)
  - E2E test (full isolation) for complete workflows
- [x] **Replace setup/teardown**:
  - Remove manual database setup ✅ TestDatabaseFactory handles all setup
  - Replace with `TestDatabaseFactory.createTestEnvironment()`
- [x] **Update test structure**:
  - Use `testEnv.database.getConnection()` for DB access ✅ Fixed connection method
  - Use `graphqlRequest` helper for API calls ✅ GraphQLTestServerManager provides helpers
- [x] **Add proper cleanup**:
  - Always call `await testEnv.cleanup()` in `afterAll` ✅ Implemented in all migrated tests
- [x] **Test parallel compatibility**:
  - Ensure no shared state between tests ✅ Unique database paths per suite
  - Verify unique suite names ✅ Enforced by TestDatabaseFactory
- [x] **Add performance monitoring**:
  - Use performance helpers if needed ✅ Built into migration system
  - Set appropriate timeouts ✅ Adjusted for file-based operations
- [x] **Update CI/CD**:
  - Add to appropriate test category in runner
  - Verify matrix execution works ✅ Port isolation enables parallel execution

### Migration Success Status

✅ **Template Indexing Tests**: 45/45 tests passing (100% success rate)
✅ **GraphQL Integration**: Schema compatibility fixed, port range corrected (5500-5999)
✅ **Database Schema**: Extended TestDatabaseFactory with comprehensive template schema
✅ **Performance Tolerance**: Adjusted timing expectations for file-based operations
✅ **CLI Tools**: Complete migration toolchain with analyze/execute/validate commands

### Migration Examples

**Before (Legacy)**:
```typescript
describe('Legacy Test', () => {
  beforeAll(async () => {
    // Manual server startup
    await startServer()
  })

  afterAll(async () => {
    // Manual cleanup
    await stopServer()
  })

  test('should work', async () => {
    const response = await fetch('http://localhost:4000/graphql', ...)
    // Test logic
  })
})
```

**After (Isolated)**:
```typescript
describe('Isolated Test', () => {
  let testContext: IsolatedTestContext

  beforeAll(async () => {
    testContext = await TestIsolationHelpers.setupIntegrationTest('suite-name')
  })

  afterAll(async () => {
    await testContext.cleanup()
  })

  test('should work', async () => {
    const result = await testContext.graphqlRequest!(query, variables)
    // Test logic
  })
})
```
