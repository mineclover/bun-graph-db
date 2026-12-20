import { getDatabasePath } from '@/config/database.js'
import { SpaceMirror } from '@/application/hub/SpaceMirror.js'
import type { PathIndexService } from '@/application/hub/PathIndexService.js'
import type { PathOccupancyService } from '@/application/hub/PathOccupancyService.js'
import type { WriteReportService } from '@/application/hub/WriteReportService.js'
import { AsyncLocalNodeWriteContext } from '@/infrastructure/concurrency/AsyncLocalNodeWriteContext.js'
import { DIContainer } from './DIContainer.js'
import {
  registerCoreModule,
  registerDatabaseModule,
  registerGraphQLModule,
  registerRepositoryModule,
  registerTablePackageModule,
  registerUseCaseModule,
} from './modules/index.js'
import { CommonTokens, DatabaseTokens } from './tokens/index.js'

/**
 * Container Bootstrap - Sets up the entire DI container
 *
 * Uses static imports and lazy resolution through DIContainer.
 * Actual instances are only created when resolve() is called.
 */
let containerInstance: DIContainer | undefined
let containerDatabasePath: string | undefined

/**
 * Create and configure the main application container
 */
export async function createContainer(): Promise<DIContainer> {
  const databasePath = getDatabasePath()

  if (containerInstance && containerDatabasePath === databasePath) {
    return containerInstance
  }

  if (containerInstance && containerDatabasePath !== databasePath) {
    await disposeContainer()
  }

  const container = new DIContainer()

  // Register modules in dependency order
  // These only register factory functions, not create instances
  registerCoreModule(container)
  registerDatabaseModule(container)
  registerRepositoryModule(container)
  registerHubServices(container)
  registerRequestScopedNodeWrites(container)
  registerTablePackageModule(container)
  registerUseCaseModule(container)
  registerGraphQLModule(container)

  containerInstance = container
  containerDatabasePath = databasePath
  return container
}

/**
 * Get the singleton container instance
 */
export function getContainer(): DIContainer {
  if (!containerInstance) {
    throw new Error('Container not initialized. Call createContainer() first.')
  }
  return containerInstance
}

/**
 * Reset the container (for testing)
 */
export async function disposeContainer(): Promise<void> {
  const container = containerInstance
  containerInstance = undefined
  containerDatabasePath = undefined
  await container?.dispose()
}

/**
 * @deprecated Use disposeContainer() and await it so database connections and
 * other infrastructure resources are released deterministically.
 */
export async function resetContainer(): Promise<void> {
  await disposeContainer()
}

export interface CreateTestContainerOptions {
  /** SQLite file path; defaults to an in-memory database. */
  databasePath?: string
}

/**
 * Create an isolated test container backed by an in-memory SQLite database,
 * or by a real file database when `databasePath` is provided.
 */
export async function createTestContainer(
  options: CreateTestContainerOptions = {},
): Promise<DIContainer> {
  const container = new DIContainer()

  registerCoreModule(container)
  registerDatabaseModule(container)
  container.registerSingleton(DatabaseTokens.DATABASE_CONFIG, async () => ({
    url: options.databasePath ?? ':memory:',
    type: 'sqlite' as const,
  }))
  registerRepositoryModule(container)
  registerHubServices(container)
  registerRequestScopedNodeWrites(container)
  registerTablePackageModule(container)
  registerUseCaseModule(container)
  registerGraphQLModule(container)

  return container
}

/**
 * Node runtime: each HTTP request runs in its own write context, so raw node
 * writes are checked against occupancy held by agents other than the writer.
 */
function registerRequestScopedNodeWrites(container: DIContainer): void {
  container.registerSingleton(CommonTokens.NODE_WRITE_CONTEXT, async () => new AsyncLocalNodeWriteContext())
}

function registerHubServices(container: DIContainer): void {
  container.registerSingleton(
    CommonTokens.SPACE_MIRROR_SERVICE,
    async (c) => {
      const pathIndex = (await c.resolve(CommonTokens.PATH_INDEX_SERVICE)) as PathIndexService
      const writeReports = (await c.resolve(
        CommonTokens.WRITE_REPORT_SERVICE,
      )) as WriteReportService
      const occupancy = (await c.resolve(
        CommonTokens.PATH_OCCUPANCY_SERVICE,
      )) as PathOccupancyService
      return new SpaceMirror(pathIndex, { writeReports, occupancy })
    },
    [
      CommonTokens.PATH_INDEX_SERVICE,
      CommonTokens.WRITE_REPORT_SERVICE,
      CommonTokens.PATH_OCCUPANCY_SERVICE,
    ],
  )
}
