// Import only non-problematic repositories at top level
import {
  AgentWorkspaceCrdtService,
  WorkspaceClaimOccupancyInspector,
} from '@/application/services/AgentWorkspaceCrdtService.js'
import { LeaseStore } from '@/application/occupancy/store/index.js'
import { PathIndexService } from '@/application/hub/PathIndexService.js'
import { PathOccupancyService } from '@/application/hub/PathOccupancyService.js'
import { WriteReportService } from '@/application/hub/WriteReportService.js'
import {
  type NodeWriteContextSource,
  NodeWriteOccupancyGuard,
  UNSCOPED_NODE_WRITES,
} from '@/application/services/NodeWriteOccupancyGuard.js'
import { parseOccupancyMode } from '@/application/services/OccupancyPolicy.js'
import { RowConcurrencyService } from '@/application/services/RowConcurrencyService.js'
import { SqliteWorkspaceEventStore } from '@/application/services/SqliteWorkspaceEventStore.js'
import { WorkspaceEventBus } from '@/application/services/WorkspaceEvents.js'
import {
  guardNodeAttributeRepository,
  guardNodeMutationRepository,
  guardNodeRepository,
} from '@/infrastructure/concurrency/OccupancyGuardedRepositories.js'
import type { ISqliteDatabase } from '@/infrastructure/database/sqlite/SqlitePort.js'
import { SqliteAttributeRepository } from '@/infrastructure/database/sqlite/SqliteAttributeRepository.js'
import { SqliteAttributeTypeRepository } from '@/infrastructure/database/sqlite/SqliteAttributeTypeRepository.js'
import { SqliteDocRepository } from '@/infrastructure/database/sqlite/SqliteDocRepository.js'
import { SqliteGraphRepository } from '@/infrastructure/database/sqlite/SqliteGraphRepository.js'
import { SqliteNodeAttributeRepository } from '@/infrastructure/database/sqlite/SqliteNodeAttributeRepository.js'
import { SqliteNodeEmbeddingRepository } from '@/infrastructure/database/sqlite/SqliteNodeEmbeddingRepository.js'
import { SqliteNodeMutationRepository } from '@/infrastructure/database/sqlite/SqliteNodeMutationRepository.js'
import { SqliteNodeRelationRepository } from '@/infrastructure/database/sqlite/SqliteNodeRelationRepository.js'
import { SqliteNodeRepository } from '@/infrastructure/database/sqlite/SqliteNodeRepository.js'
import { SqliteNodeSearchRepository } from '@/infrastructure/database/sqlite/SqliteNodeSearchRepository.js'
import { SqliteRelationTypeRepository } from '@/infrastructure/database/sqlite/SqliteRelationTypeRepository.js'
import { debugApplication } from '@/shared/utils/debugLog.js'
// NOTE: SqliteTableRepository and SqliteQueryTemplateRepository are imported dynamically in factories
// to avoid module loading hang when imported together

import type { DIContainer } from '../DIContainer.js'
import { CommonTokens, DatabaseTokens, RepositoryTokens } from '../tokens/index.js'

// Simple console logger factory to avoid circular dependencies
const createSimpleLogger = () => ({
  info: (msg: string, data?: unknown) => console.log(`[INFO] ${msg}`, data || ''),
  warn: (msg: string, data?: unknown) => console.warn(`[WARN] ${msg}`, data || ''),
  error: (msg: string, data?: unknown) => console.error(`[ERROR] ${msg}`, data || ''),
  debug: (msg: string, data?: unknown) => debugApplication(msg, data ? () => data : undefined),
})

/**
 * Repository module - registers all repository implementations
 *
 * Uses dynamic imports for SqliteTableRepository and SqliteQueryTemplateRepository
 * to avoid Bun module loader hang when both are imported together at top level.
 */
export function registerRepositoryModule(container: DIContainer): void {
  registerOccupancyServices(container)

  // Table repository - DYNAMIC IMPORT to avoid module loading hang
  container.registerSingleton(
    RepositoryTokens.TABLE_REPOSITORY,
    async (c) => {
      const { SqliteTableRepository } = await import('@/infrastructure/database/sqlite/SqliteTableRepository.js')
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteTableRepository(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  // Attribute type repository
  container.registerSingleton(
    RepositoryTokens.ATTRIBUTE_TYPE_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteAttributeTypeRepository(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  // Attribute repository
  container.registerSingleton(
    RepositoryTokens.ATTRIBUTE_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteAttributeRepository(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  // Node repository
  container.registerSingleton(
    RepositoryTokens.NODE_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      const guard = (await c.resolve(CommonTokens.NODE_WRITE_OCCUPANCY_GUARD)) as NodeWriteOccupancyGuard
      return guardNodeRepository(new SqliteNodeRepository(connection), guard)
    },
    [DatabaseTokens.DATABASE_CONNECTION, CommonTokens.NODE_WRITE_OCCUPANCY_GUARD],
  )

  container.registerSingleton(
    RepositoryTokens.NODE_MUTATION_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      const guard = (await c.resolve(CommonTokens.NODE_WRITE_OCCUPANCY_GUARD)) as NodeWriteOccupancyGuard
      return guardNodeMutationRepository(new SqliteNodeMutationRepository(connection), guard)
    },
    [DatabaseTokens.DATABASE_CONNECTION, CommonTokens.NODE_WRITE_OCCUPANCY_GUARD],
  )

  // Node attribute repository
  container.registerSingleton(
    RepositoryTokens.NODE_ATTRIBUTE_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      const guard = (await c.resolve(CommonTokens.NODE_WRITE_OCCUPANCY_GUARD)) as NodeWriteOccupancyGuard
      return guardNodeAttributeRepository(new SqliteNodeAttributeRepository(connection), guard)
    },
    [DatabaseTokens.DATABASE_CONNECTION, CommonTokens.NODE_WRITE_OCCUPANCY_GUARD],
  )

  // Node relation repository
  container.registerSingleton(
    RepositoryTokens.NODE_RELATION_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteNodeRelationRepository(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  // Relation type repository
  container.registerSingleton(
    RepositoryTokens.RELATION_TYPE_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteRelationTypeRepository(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  // Query template repository - DYNAMIC IMPORT to avoid module loading hang
  container.registerSingleton(
    RepositoryTokens.QUERY_TEMPLATE_REPOSITORY,
    async (c) => {
      const { SqliteQueryTemplateRepository } = await import(
        '@/infrastructure/database/sqlite/SqliteQueryTemplateRepository.js'
      )
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteQueryTemplateRepository(connection, createSimpleLogger())
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  // Node search repository
  container.registerSingleton(
    RepositoryTokens.NODE_SEARCH_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteNodeSearchRepository(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  // Node embedding repository
  container.registerSingleton(
    RepositoryTokens.NODE_EMBEDDING_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteNodeEmbeddingRepository(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  // Graph repository
  container.registerSingleton(
    RepositoryTokens.GRAPH_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteGraphRepository(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  // Doc repository
  container.registerSingleton(
    RepositoryTokens.DOC_REPOSITORY,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new SqliteDocRepository(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )
}

/**
 * Row concurrency, the occupancy check on raw node writes, and the workspace
 * event feed they publish to. The service mode
 * comes from BUN_GRAPH_DB_OCCUPANCY_MODE (default `advisory`). The write
 * context defaults to unscoped, which never checks; a runtime with request
 * scopes (the Node HTTP server) registers its own source over it.
 */
function registerOccupancyServices(container: DIContainer): void {
  container.registerSingleton<NodeWriteContextSource>(CommonTokens.NODE_WRITE_CONTEXT, async () => UNSCOPED_NODE_WRITES)
  container.registerSingleton(
    CommonTokens.WORKSPACE_EVENT_BUS,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      const store = new SqliteWorkspaceEventStore(connection)
      return new WorkspaceEventBus(undefined, store)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )
  container.registerSingleton(
    CommonTokens.LEASE_STORE,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      return new LeaseStore(connection)
    },
    [DatabaseTokens.DATABASE_CONNECTION],
  )

  container.registerSingleton(
    CommonTokens.ROW_CONCURRENCY_SERVICE,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      const leaseStore = (await c.resolve(CommonTokens.LEASE_STORE)) as LeaseStore
      return new RowConcurrencyService(connection, {
        occupancyMode: parseOccupancyMode(process.env.BUN_GRAPH_DB_OCCUPANCY_MODE, 'BUN_GRAPH_DB_OCCUPANCY_MODE'),
        occupancyInspector: new WorkspaceClaimOccupancyInspector(connection, leaseStore),
        leaseStore,
        events: (await c.resolve(CommonTokens.WORKSPACE_EVENT_BUS)) as WorkspaceEventBus,
      })
    },
    [DatabaseTokens.DATABASE_CONNECTION, CommonTokens.WORKSPACE_EVENT_BUS, CommonTokens.LEASE_STORE],
  )

  container.registerSingleton(
    CommonTokens.NODE_WRITE_OCCUPANCY_GUARD,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      const concurrency = (await c.resolve(CommonTokens.ROW_CONCURRENCY_SERVICE)) as RowConcurrencyService
      const contexts = (await c.resolve(CommonTokens.NODE_WRITE_CONTEXT)) as NodeWriteContextSource
      return new NodeWriteOccupancyGuard(connection, concurrency, contexts, concurrency.getEventSink())
    },
    [DatabaseTokens.DATABASE_CONNECTION, CommonTokens.ROW_CONCURRENCY_SERVICE, CommonTokens.NODE_WRITE_CONTEXT],
  )

  container.registerSingleton(
    CommonTokens.PATH_INDEX_SERVICE,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      const events = (await c.resolve(CommonTokens.WORKSPACE_EVENT_BUS)) as WorkspaceEventBus
      const rawMode = typeof process !== 'undefined' ? process.env.BUN_GRAPH_DB_OCCUPANCY_MODE : undefined
      return new PathIndexService(connection, {
        occupancyMode: parseOccupancyMode(rawMode, 'BUN_GRAPH_DB_OCCUPANCY_MODE'),
        events,
      })
    },
    [DatabaseTokens.DATABASE_CONNECTION, CommonTokens.WORKSPACE_EVENT_BUS],
  )

  container.registerSingleton(
    CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      const concurrency = (await c.resolve(CommonTokens.ROW_CONCURRENCY_SERVICE)) as RowConcurrencyService
      const leaseStore = (await c.resolve(CommonTokens.LEASE_STORE)) as LeaseStore
      return new AgentWorkspaceCrdtService(connection, concurrency, { leaseStore })
    },
    [DatabaseTokens.DATABASE_CONNECTION, CommonTokens.ROW_CONCURRENCY_SERVICE, CommonTokens.LEASE_STORE],
  )

  container.registerSingleton(
    CommonTokens.PATH_OCCUPANCY_SERVICE,
    async (c) => {
      const connection = (await c.resolve(DatabaseTokens.DATABASE_CONNECTION)) as ISqliteDatabase
      const workspace = (await c.resolve(
        CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
      )) as AgentWorkspaceCrdtService
      const concurrency = (await c.resolve(CommonTokens.ROW_CONCURRENCY_SERVICE)) as RowConcurrencyService
      const pathIndex = (await c.resolve(CommonTokens.PATH_INDEX_SERVICE)) as PathIndexService
      const events = (await c.resolve(CommonTokens.WORKSPACE_EVENT_BUS)) as WorkspaceEventBus
      return new PathOccupancyService(connection, workspace, concurrency, pathIndex, { events })
    },
    [
      DatabaseTokens.DATABASE_CONNECTION,
      CommonTokens.AGENT_WORKSPACE_CRDT_SERVICE,
      CommonTokens.ROW_CONCURRENCY_SERVICE,
      CommonTokens.PATH_INDEX_SERVICE,
      CommonTokens.WORKSPACE_EVENT_BUS,
    ],
  )

  container.registerSingleton(
    CommonTokens.WRITE_REPORT_SERVICE,
    async (c) => {
      const pathIndex = (await c.resolve(CommonTokens.PATH_INDEX_SERVICE)) as PathIndexService
      const occupancy = (await c.resolve(
        CommonTokens.PATH_OCCUPANCY_SERVICE,
      )) as PathOccupancyService
      const events = (await c.resolve(CommonTokens.WORKSPACE_EVENT_BUS)) as WorkspaceEventBus
      return new WriteReportService(pathIndex, occupancy, events)
    },
    [
      CommonTokens.PATH_INDEX_SERVICE,
      CommonTokens.PATH_OCCUPANCY_SERVICE,
      CommonTokens.WORKSPACE_EVENT_BUS,
    ],
  )
}
