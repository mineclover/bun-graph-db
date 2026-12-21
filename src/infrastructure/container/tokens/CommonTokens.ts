/**
 * Common service tokens for dependency injection
 */

export const CommonTokens = {
  // Common services
  LOGGER: Symbol.for('Logger'),

  // Configuration
  ENVIRONMENT_CONFIG: Symbol.for('EnvironmentConfig'),

  // Application services
  SEARCH_QUERY_PARSER: Symbol.for('SearchQueryParser'),
  TABLE_SCHEMA_PROJECTION_SERVICE: Symbol.for('TableSchemaProjectionService'),
  NODE_ATTRIBUTE_SCHEMA_GATE: Symbol.for('NodeAttributeSchemaGate'),
  TABLE_SCHEMA_LIFECYCLE_ASPECT: Symbol.for('TableSchemaLifecycleAspect'),

  // Concurrency and occupancy
  LEASE_STORE: Symbol.for('LeaseStore'),
  ROW_CONCURRENCY_SERVICE: Symbol.for('RowConcurrencyService'),
  NODE_WRITE_CONTEXT: Symbol.for('NodeWriteContext'),
  NODE_WRITE_OCCUPANCY_GUARD: Symbol.for('NodeWriteOccupancyGuard'),
  WORKSPACE_EVENT_BUS: Symbol.for('WorkspaceEventBus'),
  AGENT_WORKSPACE_CRDT_SERVICE: Symbol.for('AgentWorkspaceCrdtService'),

  // Agent hub path index and filesystem mirror
  PATH_INDEX_SERVICE: Symbol.for('PathIndexService'),
  SPACE_MIRROR_SERVICE: Symbol.for('SpaceMirrorService'),
  PATH_OCCUPANCY_SERVICE: Symbol.for('PathOccupancyService'),
  WRITE_REPORT_SERVICE: Symbol.for('WriteReportService'),

  // Domain services
  EMBEDDING_PROVIDER: Symbol.for('EmbeddingProvider'),
  JSON_EXPORT_SERVICE: Symbol.for('JsonExportService'),
  JSONL_BACKUP_SERVICE: Symbol.for('JsonlBackupService'),
  SQLITE_BACKUP_SERVICE: Symbol.for('SQLiteBackupService'),
  AUTO_PERSISTENCE_SERVICE: Symbol.for('AutoPersistenceService'),
  TABULAR_SYNC_HOOK: Symbol.for('TabularSyncHook'),
  TABULAR_SYNC_CONFIG_STORE: Symbol.for('TabularSyncConfigStore'),
  TABULAR_SYNC_CONFIG_ACTIVATION_SERVICE: Symbol.for('TabularSyncConfigActivationService'),
  TABULAR_SYNC_EVENT_STORE: Symbol.for('TabularSyncEventStore'),
} as const
