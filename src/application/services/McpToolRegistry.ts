/**
 * T018: MCP tool registry service
 *
 * Purpose: Central registry for tool definitions with discovery capabilities
 * Must Include: Load the versioned root tool contract, tools/list, tool lookup
 * Integration: Tool discovery for MCP protocol
 */

import { debugMcp } from '@/shared/utils/debugLog.js'
import { deriveDefaultToolAnnotations, type McpToolAnnotations } from '../../mcp/http-server/modern-protocol.js'
import type { AccessControl } from '../security/AccessControl.js'
import type { SecurityAuditLog } from '../security/SecurityAuditLog.js'

export interface McpToolInputSchema {
  type?: unknown
  properties?: object
  required?: unknown
  additionalProperties?: unknown
}

export const ROOT_MCP_TOOL_CONTRACT_VERSION = '2026-08-10.1'

export type McpToolAction = 'read' | 'write'

export interface McpToolAccessContract {
  action: McpToolAction
  scope: 'global' | 'table'
  tableIdArgument?: 'tableId' | 'tableIdentifier' | 'space'
}

export interface ResolvedMcpToolAccess extends McpToolAccessContract {
  tableId?: string
}

export interface McpToolDefinition {
  name: string
  title?: string
  description: string
  inputSchema: McpToolInputSchema
  outputSchema?: Record<string, unknown>
  _meta?: Record<string, unknown>
  annotations?: McpToolAnnotations
  operationType?: 'query' | 'mutation'
  graphqlOperation?: {
    operationType?: string
    query?: string
  }
  contractVersion?: string
  access?: McpToolAccessContract
}

export interface ToolDiscoveryResult {
  tools: Array<{
    name: string
    title?: string
    description: string
    inputSchema: McpToolInputSchema
    outputSchema?: Record<string, unknown>
    _meta?: Record<string, unknown>
    annotations?: McpToolAnnotations
  }>
}

export interface McpToolAudience {
  id?: string
  role: AccessRole
  tableIds?: readonly string[]
  /** Per-subject agent id allowlist carried by an authenticated AccessPrincipal. */
  agentIds?: readonly string[]
  /** Whether `<subjectId>:<session>` agent ids are allowed for the subject. */
  allowSessionAgents?: boolean
  /** Credential expiry carried by an authenticated AccessPrincipal. */
  expiresAt?: string | number
  /** Explicit marker that the audience is an authenticated principal. */
  authenticated?: boolean
  /** Access control instance backing agent id binding and audit records. */
  accessControl?: AccessControl
  /** Optional audit sink used when an AccessControl instance is not supplied. */
  securityAuditLog?: SecurityAuditLog
}

type AccessRole = 'reader' | 'writer' | 'admin'

export interface ToolLookupResult {
  found: boolean
  tool?: McpToolDefinition
  error?: string
}

/**
 * @doc [[McpAndApiSpec#REQ-MCP-001]]
 * @responsibility 루트(/mcp) 및 테이블 범위(/sub/:tableId/mcp) MCP 도구 스키마, 주석, 권한 계약 단일 레지스트리
 */
export class McpToolRegistry {
  private tools: Map<string, McpToolDefinition> = new Map()
  private loaded: boolean = false

  /**
   * Load tool definitions from the GraphQL tools contract
   */
  async loadFromContract(): Promise<void> {
    try {
      this.loadBuiltInContract()
      this.loaded = true
      debugMcp('root tool contract loaded', () => ({
        tools: this.tools.size,
        version: ROOT_MCP_TOOL_CONTRACT_VERSION,
      }))
    } catch (error) {
      console.error('Failed to load tools from contract:', error)
      throw new Error(`Tool registry initialization failed: ${error}`)
    }
  }

  /**
   * Register a new tool definition
   */
  register(tool: McpToolDefinition): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is already registered`)
    }

    this.tools.set(tool.name, this.withContractMetadata(tool))
  }

  /**
   * Unregister a tool definition
   */
  unregister(name: string): boolean {
    return this.tools.delete(name)
  }

  /**
   * Get a specific tool by name
   */
  getTool(name: string): ToolLookupResult {
    const tool = this.tools.get(name)

    if (!tool) {
      return {
        found: false,
        error: `Tool "${name}" not found`,
      }
    }

    return {
      found: true,
      tool,
    }
  }

  /**
   * List all available tools (MCP tools/list implementation)
   */
  listTools(audience?: McpToolAudience): ToolDiscoveryResult {
    const tools = Array.from(this.tools.values())
      .filter((tool) => this.isVisibleTo(tool, audience))
      .sort((left, right) => left.name.localeCompare(right.name))
      .map((tool) => ({
        name: tool.name,
        ...(tool.title ? { title: tool.title } : {}),
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        ...(tool._meta ? { _meta: tool._meta } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      }))

    return { tools }
  }

  /**
   * Get all tool definitions
   */
  getAllTools(): McpToolDefinition[] {
    return Array.from(this.tools.values())
  }

  /**
   * Check if a tool exists
   */
  exists(name: string): boolean {
    return this.tools.has(name)
  }

  /**
   * Get tool count
   */
  getToolCount(): number {
    return this.tools.size
  }

  resolveAccess(name: string, argumentsValue: unknown): ResolvedMcpToolAccess | undefined {
    const access = this.tools.get(name)?.access
    if (!access) return undefined

    if (!access.tableIdArgument) return access
    if (!isRecord(argumentsValue)) {
      if (name === 'hub_check' && access.scope === 'table') {
        return { ...access, scope: 'global' }
      }
      return access
    }
    const tableId = argumentsValue[access.tableIdArgument]
    if (typeof tableId === 'string' && tableId.trim()) {
      return { ...access, tableId: tableId.trim() }
    }
    if (name === 'hub_check' && access.scope === 'table') {
      return { ...access, scope: 'global' }
    }
    return access
  }

  /**
   * Get tools by operation type
   */
  getToolsByType(operationType: 'query' | 'mutation'): McpToolDefinition[] {
    return Array.from(this.tools.values()).filter((tool) => tool.operationType === operationType)
  }

  /**
   * Search tools by name or description
   */
  searchTools(query: string): McpToolDefinition[] {
    if (!query || query.trim().length === 0) {
      return this.getAllTools()
    }

    const searchTerm = query.toLowerCase().trim()

    return Array.from(this.tools.values()).filter(
      (tool) => tool.name.toLowerCase().includes(searchTerm) || tool.description.toLowerCase().includes(searchTerm),
    )
  }

  /**
   * Validate all tools in the registry
   */
  validateAllTools(): { valid: boolean; errors: Array<{ tool: string; errors: string[] }> } {
    const errors: Array<{ tool: string; errors: string[] }> = []

    // Enhanced validation will be implemented when contract validation system is available
    for (const [name, tool] of this.tools) {
      // Basic validation - ensure tool has required fields
      const toolErrors: string[] = []
      if (!tool.name) toolErrors.push('Missing name')
      if (!tool.description) toolErrors.push('Missing description')
      if (!tool.inputSchema) toolErrors.push('Missing inputSchema')

      if (toolErrors.length > 0) {
        errors.push({
          tool: name,
          errors: toolErrors,
        })
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    }
  }

  /**
   * Get registry statistics
   */
  getStats(): {
    totalTools: number
    queryTools: number
    mutationTools: number
    loaded: boolean
    toolNames: string[]
  } {
    const queryTools = this.getToolsByType('query').length
    const mutationTools = this.getToolsByType('mutation').length

    return {
      totalTools: this.tools.size,
      queryTools,
      mutationTools,
      loaded: this.loaded,
      toolNames: Array.from(this.tools.keys()),
    }
  }

  /**
   * Export tool definitions for debugging or backup
   */
  exportTools(): Array<{ name: string; definition: McpToolDefinition }> {
    return Array.from(this.tools.entries()).map(([name, definition]) => ({
      name,
      definition,
    }))
  }

  /**
   * Reset the registry
   */
  clear(): void {
    this.tools.clear()
    this.loaded = false
  }

  /**
   * Check if registry is loaded
   */
  isLoaded(): boolean {
    return this.loaded
  }

  /**
   * Initialize registry with auto-loading
   */
  async initialize(): Promise<void> {
    await this.loadFromContract()
  }

  /**
   * Register built-in MCP tools
   */
  private loadBuiltInContract(): void {
    const healthCheckTool: McpToolDefinition = {
      name: 'healthCheck',
      description: 'Check GraphQL server health status and runtime readiness.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      outputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          data: { type: ['object', 'null'] },
          errors: { type: 'array' },
        },
        required: ['success', 'errors'],
      },
      graphqlOperation: {
        operationType: 'custom',
      },
    }

    const createTableTool: McpToolDefinition = {
      name: 'createTable',
      description: 'Create a new table in the graph database.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['identifier'],
        properties: {
          identifier: {
            type: 'string',
            minLength: 1,
            description: 'Unique table identifier',
          },
          name: {
            type: 'string',
            description: 'Optional display name for compatibility with older clients',
          },
          description: {
            type: 'string',
            description: 'Optional table description',
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
      },
    }

    const searchNodesTool: McpToolDefinition = {
      name: 'searchNodes',
      description: 'Search nodes inside a table by free-text content.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableId'],
        properties: {
          tableId: {
            type: 'string',
            minLength: 1,
            description: 'Table ID to search within',
          },
          search: {
            type: 'string',
            description: 'Optional free-text search term',
            default: '',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 100,
            default: 10,
            description: 'Maximum number of nodes to return',
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
      },
    }

    const rootOpenApiProjectionTool: McpToolDefinition = {
      name: 'get-root-openapi-projection',
      description:
        'Export a root MCP OpenAPI 3.2 component-bundle projection with argument schemas derived from tools/list inputSchema contracts.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          profile: {
            type: 'string',
            enum: ['component-bundle'],
            default: 'component-bundle',
            description: 'Projection profile to return. Root MCP tool contracts currently export component-bundle.',
          },
        },
      },
      outputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        properties: {
          projection: { type: ['object', 'null'] },
          validation: {
            type: 'object',
            properties: {
              valid: { type: 'boolean' },
              diagnostics: { type: 'array' },
            },
            required: ['valid', 'diagnostics'],
          },
          error: { type: 'object' },
        },
        required: ['projection', 'validation'],
      },
      graphqlOperation: {
        operationType: 'custom',
      },
    }

    this.register(healthCheckTool)
    this.register(createTableTool)
    this.register(searchNodesTool)
    this.register(rootOpenApiProjectionTool)

    const systemStatsTool: McpToolDefinition = {
      name: 'systemStats',
      description: 'Get system statistics through the REST API proxy.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      graphqlOperation: {
        operationType: 'query',
        query: 'query SystemStatsPlaceholder { _schema }',
      },
    }

    const searchTablesTool: McpToolDefinition = {
      name: 'searchTables',
      description: 'Search tables through the REST API proxy.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          searchTerm: { type: 'string', default: '' },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
        },
      },
      graphqlOperation: {
        operationType: 'query',
        query: 'query SearchTablesPlaceholder { _schema }',
      },
    }

    const getTablesTool: McpToolDefinition = {
      name: 'getTables',
      description: 'List tables through the REST API proxy.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          offset: { type: 'integer', minimum: 0, default: 0 },
          search: { type: 'string', default: '' },
        },
      },
      graphqlOperation: {
        operationType: 'query',
        query: 'query GetTablesPlaceholder { _schema }',
      },
    }

    const createAttributeTool: McpToolDefinition = {
      name: 'createAttribute',
      description: 'Create an attribute through the REST API proxy.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableId', 'identifier', 'name'],
        properties: {
          tableId: { type: 'string', minLength: 1 },
          identifier: { type: 'string', minLength: 1 },
          name: { type: 'string', minLength: 1 },
          attributeTypeId: { type: 'string' },
          description: { type: 'string' },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: 'mutation CreateAttributePlaceholder { _schema }',
      },
    }

    const searchTemplatesToolCompat: McpToolDefinition = {
      name: 'searchTemplates',
      description: 'Search templates through the REST API proxy.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          searchTerm: { type: 'string', default: '' },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          tags: {
            type: 'array',
            items: { type: 'string' },
          },
        },
      },
      graphqlOperation: {
        operationType: 'query',
        query: 'query SearchTemplatesPlaceholder { _schema }',
      },
    }

    this.register(systemStatsTool)
    this.register(searchTablesTool)
    this.register(getTablesTool)
    this.register(createAttributeTool)
    this.register(searchTemplatesToolCompat)

    // Register bulk template import tool - file path based with parallel processing
    const bulkImportTool: McpToolDefinition = {
      name: 'bulk-import-templates',
      description:
        'Bulk import templates using file paths with parallel processing. Bridge between local file system and GraphQL operations.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        required: ['filePaths'],
        properties: {
          filePaths: {
            type: 'array',
            items: { type: 'string' },
            description: 'Array of absolute file paths to JSON template files to import',
            minItems: 1,
          },
          overwriteExisting: {
            type: 'boolean',
            description: 'Whether to overwrite existing templates with same identifier',
            default: false,
          },
          generateNewIdentifier: {
            type: 'boolean',
            description: 'Whether to generate new identifier if conflict exists',
            default: false,
          },
          dryRun: {
            type: 'boolean',
            description: 'Whether to perform dry run without actually importing',
            default: false,
          },
          batchSize: {
            type: 'number',
            description: 'Number of templates to process in each parallel batch',
            default: 10,
            minimum: 1,
            maximum: 50,
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'File path based parallel template import',
      },
    }

    this.register(bulkImportTool)

    // Register list available templates tool
    const listTemplatesStatusTool: McpToolDefinition = {
      name: 'list-available-templates',
      description: 'List all available template files in exported-templates directory with metadata.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'File system discovery for available templates',
      },
    }

    this.register(listTemplatesStatusTool)

    // Register import status tool
    const importStatusTool: McpToolDefinition = {
      name: 'get-import-status',
      description: 'Get status and summary of available templates for import.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'Import status and estimation',
      },
    }

    this.register(importStatusTool)

    // Register create template tool (Global template creation)
    const createTemplateTool: McpToolDefinition = {
      name: 'create-template',
      description:
        'Create a new global GraphQL template with validation. For table-specific templates, use the table MCP server create-template tool.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        required: ['identifier', 'name', 'query'],
        properties: {
          identifier: {
            type: 'string',
            description: 'Unique identifier for the template',
          },
          name: {
            type: 'string',
            description: 'Human-readable name for the template',
          },
          query: {
            type: 'string',
            description: 'GraphQL query/mutation string',
          },
          description: {
            type: 'string',
            description: 'Description of what the template does',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tags for categorizing the template',
          },
          targetTableId: {
            type: 'string',
            description: 'Optional table context for the template',
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'Template creation with GraphQL validation',
      },
    }

    this.register(createTemplateTool)

    // Register update template tool
    const updateTemplateTool: McpToolDefinition = {
      name: 'update-template',
      description: 'Update an existing template by identifier with validation.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        required: ['identifier'],
        properties: {
          identifier: {
            type: 'string',
            description: 'Template identifier to update',
          },
          name: {
            type: 'string',
            description: 'New name for the template',
          },
          query: {
            type: 'string',
            description: 'New GraphQL query/mutation string',
          },
          description: {
            type: 'string',
            description: 'New description of what the template does',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'New tags for categorizing the template',
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'Template update with validation',
      },
    }

    this.register(updateTemplateTool)

    // Register delete template tool
    const deleteTemplateTool: McpToolDefinition = {
      name: 'delete-template',
      description: 'Delete a template by identifier with dependency checking.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        required: ['identifier'],
        properties: {
          identifier: {
            type: 'string',
            description: 'Template identifier to delete',
          },
          force: {
            type: 'boolean',
            description: 'Force deletion even with dependencies',
            default: false,
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'Template deletion with dependency checking',
      },
    }

    this.register(deleteTemplateTool)

    // Register validate template tool
    const validateTemplateTool: McpToolDefinition = {
      name: 'validate-template',
      description: 'Validate GraphQL template syntax and schema compliance.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: 'GraphQL query/mutation string to validate',
          },
          variables: {
            type: 'object',
            description: 'Optional variables to validate with the query',
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'GraphQL syntax and schema validation',
      },
    }

    this.register(validateTemplateTool)

    // Register search templates tool
    const searchTemplatesTool: McpToolDefinition = {
      name: 'search-templates',
      description: 'Advanced template search with filtering by name, tags, or description.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'Search term for name or description',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Filter by tags',
          },
          tableId: {
            type: 'string',
            description: 'Filter by target table ID',
          },
          operationType: {
            type: 'string',
            enum: ['query', 'mutation'],
            description: 'Filter by GraphQL operation type',
          },
          limit: {
            type: 'number',
            description: 'Maximum number of results',
            default: 50,
            minimum: 1,
            maximum: 1000,
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'Advanced template search with filtering',
      },
    }

    this.register(searchTemplatesTool)

    // Register get template metadata tool
    const getTemplateMetadataTool: McpToolDefinition = {
      name: 'get-template-metadata',
      description: 'Get complete template information including usage statistics and dependencies.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        required: ['identifier'],
        properties: {
          identifier: {
            type: 'string',
            description: 'Template identifier to get metadata for',
          },
          includeUsageStats: {
            type: 'boolean',
            description: 'Include usage statistics',
            default: true,
          },
          includeDependencies: {
            type: 'boolean',
            description: 'Include dependency information',
            default: true,
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'Complete template metadata access',
      },
    }

    this.register(getTemplateMetadataTool)

    // Register export table nodes tool
    const exportTableNodesTool: McpToolDefinition = {
      name: 'export-table-nodes',
      description:
        'Export table nodes to CSV or JSON with improved formatting. CSV uses column-based attributes, JSON uses key-value arrays.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        required: ['tableId'],
        properties: {
          tableId: {
            type: 'string',
            description: 'ID of the table to export nodes from',
          },
          format: {
            type: 'string',
            enum: ['CSV', 'JSON'],
            description: 'Export format - CSV with column attributes or JSON with key-value arrays',
            default: 'CSV',
          },
          outputDirectory: {
            type: 'string',
            description: 'Directory to save the exported file',
            default: './exports',
          },
          filename: {
            type: 'string',
            description: 'Custom filename for the export (without extension)',
          },
          includeAttributes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Specific attribute names to include in export (empty = all attributes)',
            default: [],
          },
          limit: {
            type: 'number',
            description: 'Maximum number of nodes to export',
            default: 1000,
            minimum: 1,
            maximum: 10000,
          },
          saveToFile: {
            type: 'boolean',
            description: 'Whether to save the export to a file',
            default: true,
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: 'Table nodes export with improved formatting',
      },
    }

    this.register(exportTableNodesTool)

    // ========== SYSTEM INITIALIZATION TOOLS ==========

    // Register system initialization tool
    const systemInitializationTool: McpToolDefinition = {
      name: 'initialize-system',
      description:
        'Initialize or reset the system with various modes: quick reset for development, full reset, demo setup, or custom initialization.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        required: ['mode'],
        properties: {
          mode: {
            type: 'string',
            enum: ['quick', 'full', 'demo', 'custom'],
            description:
              'Initialization mode: quick (reset DB + test data + samples), full (complete clean slate), demo (demo data), custom (specific options)',
          },
          options: {
            type: 'object',
            description: 'Custom options for initialization (only used with custom mode)',
            properties: {
              resetDatabase: {
                type: 'boolean',
                description: 'Reset database to clean state',
                default: false,
              },
              resetTemplates: {
                type: 'boolean',
                description: 'Reset templates to baseline',
                default: false,
              },
              resetTestData: {
                type: 'boolean',
                description: 'Reset test data',
                default: false,
              },
              createSampleData: {
                type: 'boolean',
                description: 'Create sample/demo data',
                default: false,
              },
              resetMetrics: {
                type: 'boolean',
                description: 'Reset performance metrics',
                default: false,
              },
              preserveTableIds: {
                type: 'array',
                items: { type: 'number' },
                description: 'Preserve specific table IDs (for testing)',
              },
              initMode: {
                type: 'string',
                enum: ['development', 'testing', 'production', 'demo'],
                description: 'Initialization environment mode',
                default: 'development',
              },
            },
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation InitializeSystem($input: SystemInitializationInput!) {
            initializeSystem(input: $input) {
              success
              result {
                actions
                timings
                summary {
                  tablesCount
                  templatesCount
                  nodesCount
                  attributesCount
                }
                totalTime
              }
              errors {
                message
              }
            }
          }
        `,
      },
    }

    this.register(systemInitializationTool)

    // Register system status tool
    const systemStatusTool: McpToolDefinition = {
      name: 'get-system-status',
      description: 'Get current system status including database state, table counts, and last initialization info.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      graphqlOperation: {
        operationType: 'query',
        query: `
          query GetSystemStatus {
            systemStatus {
              database
              summary {
                tablesCount
                templatesCount
                nodesCount
                attributesCount
              }
              lastInitialized
            }
          }
        `,
      },
    }

    this.register(systemStatusTool)

    // Register quick reset tool
    const quickResetTool: McpToolDefinition = {
      name: 'quick-reset',
      description:
        'Quick development reset: reset database, test data, and create sample data. Ideal for development workflow.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        properties: {
          preserveTableIds: {
            type: 'array',
            items: { type: 'number' },
            description: 'Preserve specific table IDs during reset',
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation QuickReset($preserveTableIds: [Int!]) {
            initializeSystem(input: {
              mode: QUICK
              options: {
                preserveTableIds: $preserveTableIds
              }
            }) {
              success
              result {
                actions
                totalTime
                summary {
                  tablesCount
                  templatesCount
                  nodesCount
                }
              }
              errors {
                message
              }
            }
          }
        `,
      },
    }

    this.register(quickResetTool)

    // Register demo setup tool
    const demoSetupTool: McpToolDefinition = {
      name: 'setup-demo',
      description: 'Setup demo environment with sample data for presentations and demonstrations.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        properties: {
          resetFirst: {
            type: 'boolean',
            description: 'Reset database before creating demo data',
            default: true,
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation SetupDemo($resetFirst: Boolean) {
            initializeSystem(input: {
              mode: DEMO
              options: {
                resetDatabase: $resetFirst
              }
            }) {
              success
              result {
                actions
                totalTime
                summary {
                  tablesCount
                  templatesCount
                  nodesCount
                }
              }
              errors {
                message
              }
            }
          }
        `,
      },
    }

    this.register(demoSetupTool)

    // Register tabular sync config list tool
    const listTabularSyncConfigsTool: McpToolDefinition = {
      name: 'list-tabular-sync-configs',
      description: 'List saved tabular sync configurations and their active state.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      graphqlOperation: {
        operationType: 'query',
        query: `
          query ListTabularSyncConfigs {
            tabularSyncConfigs {
              configKey
              isActive
              createdAt
              updatedAt
              config
            }
          }
        `,
      },
    }
    this.register(listTabularSyncConfigsTool)

    const getTabularSyncConfigTool: McpToolDefinition = {
      name: 'get-tabular-sync-config',
      description: 'Get one tabular sync configuration by key, or the active config when no key is provided.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          configKey: {
            type: 'string',
            description: 'Optional config key. Omit to fetch the active config.',
          },
        },
      },
      graphqlOperation: {
        operationType: 'query',
        query: `
          query GetTabularSyncConfig($configKey: String) {
            tabularSyncConfig(configKey: $configKey) {
              configKey
              isActive
              createdAt
              updatedAt
              config
            }
          }
        `,
      },
    }
    this.register(getTabularSyncConfigTool)

    const saveTabularSyncConfigTool: McpToolDefinition = {
      name: 'save-tabular-sync-config',
      description: 'Save a tabular sync configuration and optionally activate it.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['configKey', 'config'],
        properties: {
          configKey: {
            type: 'string',
            description: 'Config identifier key.',
          },
          config: {
            type: 'object',
            description: 'Full tabular sync config JSON.',
          },
          active: {
            type: 'boolean',
            description: 'Whether to activate the config immediately.',
            default: true,
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation SaveTabularSyncConfig($input: SaveTabularSyncConfigInput!) {
            saveTabularSyncConfig(input: $input) {
              success
              config {
                configKey
                isActive
                createdAt
                updatedAt
                config
              }
              errors {
                message
                code
              }
            }
          }
        `,
      },
    }
    this.register(saveTabularSyncConfigTool)

    const activateTabularSyncConfigTool: McpToolDefinition = {
      name: 'activate-tabular-sync-config',
      description: 'Activate an existing tabular sync configuration by key.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['configKey'],
        properties: {
          configKey: {
            type: 'string',
            description: 'Config identifier key to activate.',
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation ActivateTabularSyncConfig($configKey: String!) {
            activateTabularSyncConfig(configKey: $configKey) {
              success
              config {
                configKey
                isActive
                createdAt
                updatedAt
                config
              }
              errors {
                message
                code
              }
            }
          }
        `,
      },
    }
    this.register(activateTabularSyncConfigTool)

    const getTabularSyncStatusTool: McpToolDefinition = {
      name: 'get-tabular-sync-status',
      description: 'Get current tabular sync queue status, per-table metrics, and recent failures.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: {
            type: 'number',
            description: 'Maximum number of persisted events to return.',
          },
          tableIdentifier: {
            type: 'string',
            description: 'Optional table identifier filter for persisted events.',
          },
          status: {
            type: 'string',
            description: 'Optional persisted event status filter (e.g. success or failure).',
          },
          mode: {
            type: 'string',
            description: 'Optional persisted event mode filter (e.g. sync or clear).',
          },
          windowPreset: {
            type: 'string',
            description: 'Optional preset window filter (1h, 24h, 7d).',
          },
          createdAfter: {
            type: 'string',
            description: 'Optional lower bound ISO timestamp for persisted events.',
          },
          createdBefore: {
            type: 'string',
            description: 'Optional upper bound ISO timestamp for persisted events.',
          },
        },
      },
      graphqlOperation: {
        operationType: 'query',
        query: `
          query GetTabularSyncStatus(
            $limit: Int
            $tableIdentifier: String
            $status: String
            $mode: String
            $windowPreset: String
            $createdAfter: String
            $createdBefore: String
          ) {
            tabularSyncStatus(
              limit: $limit
              tableIdentifier: $tableIdentifier
              status: $status
              mode: $mode
              windowPreset: $windowPreset
              createdAfter: $createdAfter
              createdBefore: $createdBefore
            ) {
              enabled
              configSource
              syncDebounceMs
              pendingCount
              pendingTables
              totalNotifications
              totalExecutions
              totalSucceeded
              totalFailed
              lastSuccessAt
              lastFailureAt
              recentFailures {
                tableIdentifier
                mode
                error
                occurredAt
              }
              tables {
                tableIdentifier
                pending
                notifications
                executions
                successes
                failures
                lastMode
                lastScheduledAt
                lastStartedAt
                lastCompletedAt
                lastSuccessAt
                lastFailureAt
                lastError
              }
              persistedEvents {
                id
                tableIdentifier
                mode
                status
                errorMessage
                createdAt
              }
            }
          }
        `,
      },
    }
    this.register(getTabularSyncStatusTool)

    const getTabularSyncSummaryTool: McpToolDefinition = {
      name: 'get-tabular-sync-summary',
      description: 'Get aggregated persisted sync event counts grouped by table, mode, and status.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          limit: {
            type: 'number',
            description: 'Maximum number of summary groups to return.',
          },
          tableIdentifier: {
            type: 'string',
            description: 'Optional table identifier filter.',
          },
          status: {
            type: 'string',
            description: 'Optional event status filter.',
          },
          mode: {
            type: 'string',
            description: 'Optional event mode filter.',
          },
          windowPreset: {
            type: 'string',
            description: 'Optional preset window filter (1h, 24h, 7d).',
          },
          createdAfter: {
            type: 'string',
            description: 'Optional lower bound ISO timestamp.',
          },
          createdBefore: {
            type: 'string',
            description: 'Optional upper bound ISO timestamp.',
          },
        },
      },
      graphqlOperation: {
        operationType: 'query',
        query: `
          query GetTabularSyncSummary(
            $limit: Int
            $tableIdentifier: String
            $status: String
            $mode: String
            $windowPreset: String
            $createdAfter: String
            $createdBefore: String
          ) {
            tabularSyncSummary(
              limit: $limit
              tableIdentifier: $tableIdentifier
              status: $status
              mode: $mode
              windowPreset: $windowPreset
              createdAfter: $createdAfter
              createdBefore: $createdBefore
            ) {
              tableIdentifier
              mode
              eventCount
              successCount
              failureCount
              successRate
              lastCreatedAt
              latestErrorMessage
            }
          }
        `,
      },
    }
    this.register(getTabularSyncSummaryTool)

    const resyncTabularSyncTableTool: McpToolDefinition = {
      name: 'resync-tabular-sync-table',
      description: 'Trigger an immediate resync for one table identifier and return updated sync status.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableIdentifier'],
        properties: {
          tableIdentifier: {
            type: 'string',
            description: 'Table identifier to resync immediately.',
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation ResyncTabularSyncTable($tableIdentifier: String!) {
            resyncTabularSyncTable(tableIdentifier: $tableIdentifier) {
              success
              tableIdentifier
              status {
                enabled
                configSource
                syncDebounceMs
                pendingCount
                pendingTables
                totalNotifications
                totalExecutions
                totalSucceeded
                totalFailed
                lastSuccessAt
                lastFailureAt
                recentFailures {
                  tableIdentifier
                  mode
                  error
                  occurredAt
                }
                persistedEvents {
                  id
                  tableIdentifier
                  mode
                  status
                  errorMessage
                  createdAt
                }
              }
              errors {
                message
                code
              }
            }
          }
        `,
      },
    }
    this.register(resyncTabularSyncTableTool)

    // ========== BACKUP & RESTORE TOOLS ==========

    // Register database backup tool
    const backupDatabaseTool: McpToolDefinition = {
      name: 'backup-database',
      description:
        'Create a full SQLite database backup. Uses VACUUM INTO for clean backup or falls back to file copy. Returns backup path, size, and checksum.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        properties: {
          outputPath: {
            type: 'string',
            description: 'Custom output path (default: ./backups/database/db_{timestamp}.sqlite)',
          },
          compress: {
            type: 'boolean',
            description: 'Enable gzip compression',
            default: false,
          },
          validate: {
            type: 'boolean',
            description: 'Validate backup integrity after creation',
            default: true,
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation BackupDatabase($input: BackupDatabaseInput) {
            backupDatabase(input: $input) {
              success
              backupPath
              sizeBytes
              duration
              checksum
              errors
              warnings
            }
          }
        `,
      },
    }

    this.register(backupDatabaseTool)

    // Register database restore tool
    const restoreDatabaseTool: McpToolDefinition = {
      name: 'restore-database',
      description:
        'Restore database from a backup file. Creates a safety backup before restore. WARNING: Requires server restart to take effect.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        required: ['backupPath'],
        properties: {
          backupPath: {
            type: 'string',
            description: 'Path to the backup file to restore from',
          },
          safetyBackup: {
            type: 'boolean',
            description: 'Create safety backup before restore',
            default: true,
          },
          validateBeforeRestore: {
            type: 'boolean',
            description: 'Validate backup before restore',
            default: true,
          },
          verifyAfterRestore: {
            type: 'boolean',
            description: 'Verify database after restore',
            default: true,
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation RestoreDatabase($input: RestoreDatabaseInput!) {
            restoreDatabase(input: $input) {
              success
              restoredPath
              safetyBackupPath
              duration
              errors
              warnings
              verification {
                tablesCount
                nodesCount
                relationsCount
                checksumMatch
              }
            }
          }
        `,
      },
    }

    this.register(restoreDatabaseTool)

    // Register list backups tool
    const listBackupsTool: McpToolDefinition = {
      name: 'list-backups',
      description: 'List all available database backups with metadata including path, size, and creation date.',
      operationType: 'query',
      inputSchema: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ['FILE', 'TABLE', 'ALL'],
            description: 'Filter by backup type',
            default: 'ALL',
          },
          createdAfter: {
            type: 'string',
            description: 'Only backups created after this date (ISO 8601)',
          },
          createdBefore: {
            type: 'string',
            description: 'Only backups created before this date (ISO 8601)',
          },
        },
      },
      graphqlOperation: {
        operationType: 'query',
        query: `
          query ListBackups($filter: BackupListFilterInput) {
            listBackups(filter: $filter) {
              fileBackups {
                path
                sizeBytes
                createdAt
                compressed
                checksum
              }
              tableBackups {
                path
                sizeBytes
                createdAt
                tableIdentifier
                nodeCount
              }
              totalCount
              totalSizeBytes
            }
          }
        `,
      },
    }

    this.register(listBackupsTool)

    // Register JSONL export tool
    const exportJsonlTool: McpToolDefinition = {
      name: 'export-jsonl',
      description:
        'Export database to JSONL format for Git-friendly backup. Creates per-table files, schema, and relations in a folder structure.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        properties: {
          outputDir: {
            type: 'string',
            description: 'Output directory path (default: ./backups/jsonl)',
          },
          tableIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Specific table IDs to export (default: all tables)',
          },
          includeRelations: {
            type: 'boolean',
            description: 'Include relations in export',
            default: true,
          },
          includeSchema: {
            type: 'boolean',
            description: 'Include schema file',
            default: true,
          },
          includeEmbeddings: {
            type: 'boolean',
            description: 'Include persistent node embeddings in embeddings.jsonl',
            default: false,
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation ExportJsonl($input: JsonlExportInput) {
            exportJsonl(input: $input) {
              success
              outputDir
              files {
                path
                type
                tableIdentifier
                lineCount
                sizeBytes
              }
              stats {
                tablesExported
                nodesExported
                relationsExported
                embeddingsExported
                totalBytes
              }
              errors
              warnings
            }
          }
        `,
      },
    }

    this.register(exportJsonlTool)

    // Register JSONL import tool
    const importJsonlTool: McpToolDefinition = {
      name: 'import-jsonl',
      description:
        'Import database from JSONL backup with conflict resolution (skip/overwrite/merge). Supports dry run mode for validation.',
      operationType: 'mutation',
      inputSchema: {
        type: 'object',
        required: ['inputDir', 'conflictResolution'],
        properties: {
          inputDir: {
            type: 'string',
            description: 'Input directory containing JSONL backup',
          },
          tableIdentifiers: {
            type: 'array',
            items: { type: 'string' },
            description: 'Specific table identifiers to import (default: all)',
          },
          conflictResolution: {
            type: 'string',
            enum: ['SKIP', 'OVERWRITE', 'MERGE'],
            description: 'How to handle conflicts with existing data',
          },
          dryRun: {
            type: 'boolean',
            description: 'Validate without importing',
            default: false,
          },
          includeEmbeddings: {
            type: 'boolean',
            description: 'Restore embeddings.jsonl when present',
            default: true,
          },
          validateSchema: {
            type: 'boolean',
            description: 'Validate schema before import',
            default: true,
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation ImportJsonl($input: JsonlImportInput!) {
            importJsonl(input: $input) {
              success
              inputDir
              stats {
                tablesImported
                nodesImported
                nodesSkipped
                nodesUpdated
                relationsImported
                embeddingsImported
              }
              errors
              warnings
            }
          }
        `,
      },
    }

    this.register(importJsonlTool)

    const setNodeEmbeddingTool: McpToolDefinition = {
      name: 'set-node-embedding',
      description:
        'Store or update a persistent Float32 embedding vector and precomputed L2 norm for a node.',
      operationType: 'mutation',
      access: {
        action: 'write',
        scope: 'table',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['nodeId', 'vector'],
        properties: {
          nodeId: {
            type: 'string',
            minLength: 1,
            description: 'Target node ID',
          },
          tableId: {
            type: 'string',
            description: 'Optional table ID assertion for the target node',
          },
          vector: {
            type: 'array',
            minItems: 1,
            items: { type: 'number' },
            description: 'Finite embedding vector values stored as IEEE-754 Float32',
          },
          model: {
            type: 'string',
            default: 'default',
            description: 'Embedding model identifier',
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation SetNodeEmbedding($input: SetNodeEmbeddingInput!) {
            setNodeEmbedding(input: $input) {
              success
              embedding {
                nodeId
                tableId
                dimension
                model
                vector
                norm
                createdAt
                updatedAt
              }
              errors {
                message
                code
                field
              }
            }
          }
        `,
      },
    }

    this.register(setNodeEmbeddingTool)

    const getNodeEmbeddingTool: McpToolDefinition = {
      name: 'get-node-embedding',
      description: 'Fetch the persistent Float32 embedding vector and metadata for a node.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'table',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['nodeId'],
        properties: {
          nodeId: {
            type: 'string',
            minLength: 1,
            description: 'Target node ID',
          },
        },
      },
      graphqlOperation: {
        operationType: 'query',
        query: `
          query GetNodeEmbedding($nodeId: ID!) {
            nodeEmbedding(nodeId: $nodeId) {
              nodeId
              tableId
              dimension
              model
              vector
              norm
              createdAt
              updatedAt
            }
          }
        `,
      },
    }

    this.register(getNodeEmbeddingTool)

    const removeNodeEmbeddingTool: McpToolDefinition = {
      name: 'remove-node-embedding',
      description: 'Delete the persistent Float32 embedding vector stored for a node.',
      operationType: 'mutation',
      access: {
        action: 'write',
        scope: 'table',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['nodeId'],
        properties: {
          nodeId: {
            type: 'string',
            minLength: 1,
            description: 'Target node ID',
          },
        },
      },
      graphqlOperation: {
        operationType: 'mutation',
        query: `
          mutation RemoveNodeEmbedding($nodeId: ID!) {
            removeNodeEmbedding(nodeId: $nodeId) {
              success
              deleted
              errors {
                message
                code
                field
              }
            }
          }
        `,
      },
    }

    this.register(removeNodeEmbeddingTool)

    const hybridSearchNodesTool: McpToolDefinition = {
      name: 'hybrid-search-nodes',
      description:
        'Execute hybrid search combining N-hop graph neighborhood filtering, typed attribute filters, FTS5 BM25 lexical ranking, and Float32 cosine similarity via Reciprocal Rank Fusion (RRF).',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'table',
        tableIdArgument: 'tableId',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableId'],
        properties: {
          tableId: {
            type: 'string',
            minLength: 1,
            description: 'Table ID to search within',
          },
          textQuery: {
            type: 'string',
            description: 'Optional FTS5 full-text query ranked by BM25',
          },
          vector: {
            type: 'array',
            minItems: 1,
            items: { type: 'number' },
            description: 'Optional query embedding vector ranked by cosine similarity',
          },
          model: {
            type: 'string',
            description: 'Optional embedding model filter',
          },
          minVectorScore: {
            type: 'number',
            minimum: -1,
            maximum: 1,
            description: 'Minimum cosine similarity threshold (-1..1)',
          },
          filterQuery: {
            type: 'string',
            description: 'Optional typed attribute filter expression (e.g. score:>80 AND status:active)',
          },
          graph: {
            type: 'object',
            additionalProperties: false,
            required: ['anchorNodeIds'],
            description: 'Optional N-hop graph neighborhood constraint',
            properties: {
              anchorNodeIds: {
                type: 'array',
                minItems: 1,
                items: { type: 'string', minLength: 1 },
                description: 'Seed node IDs for N-hop traversal',
              },
              maxDepth: {
                type: 'integer',
                minimum: 0,
                maximum: 32,
                default: 2,
                description: 'Maximum hop distance from anchor nodes',
              },
              direction: {
                type: 'string',
                enum: ['INCOMING', 'OUTGOING', 'BOTH'],
                default: 'BOTH',
                description: 'Relation traversal direction',
              },
              relationTypes: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional relation type identifiers or IDs to traverse',
              },
              includeAnchors: {
                type: 'boolean',
                default: false,
                description: 'Whether to include anchor nodes (hopDistance = 0) in candidate results',
              },
            },
          },
          weights: {
            type: 'object',
            additionalProperties: false,
            description: 'Optional RRF signal weights',
            properties: {
              fts: { type: 'number', minimum: 0, default: 1.0 },
              vector: { type: 'number', minimum: 0, default: 1.0 },
              graph: { type: 'number', minimum: 0, default: 0.5 },
            },
          },
          rrfK: {
            type: 'number',
            minimum: 1,
            default: 60,
            description: 'Reciprocal Rank Fusion smoothing constant k',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            default: 10,
            description: 'Maximum number of results to return',
          },
          offset: {
            type: 'integer',
            minimum: 0,
            default: 0,
            description: 'Zero-based pagination offset',
          },
        },
      },
      graphqlOperation: {
        operationType: 'query',
        query: `
          query HybridSearchNodes($input: HybridSearchInput!) {
            hybridSearchNodes(input: $input) {
              results {
                node {
                  id
                  tableId
                  content
                  title
                  description
                  relevanceScore
                  distance
                  createdAt
                  updatedAt
                }
                combinedScore
                ftsScore
                ftsRank
                vectorScore
                vectorRank
                hopDistance
              }
              total
              hasMore
              hasNextPage
              hasPreviousPage
              metrics {
                eligibleCandidates
                graphCandidates
                lexicalCandidates
                vectorCandidates
                scannedVectors
                elapsedMs
              }
            }
          }
        `,
      },
    }

    this.register(hybridSearchNodesTool)

    this.register({
      name: 'memory-stats',
      description: 'Return aggregate AI memory statistics, optionally scoped to a namespace.',
      operationType: 'query',
      access: { action: 'read', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: { namespace: { type: 'string' } },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'memory-remember',
      description:
        'Store an episodic, semantic, procedural, or working AI agent memory with hierarchical topic path, temporal half-life, importance salience, superseding links, and automatic embedding.',
      operationType: 'mutation',
      access: {
        action: 'write',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: {
          content: { type: 'string', minLength: 1, description: 'Memory content' },
          summary: { type: 'string', description: 'Optional concise title/summary' },
          kind: {
            type: 'string',
            enum: ['working', 'episodic', 'semantic', 'procedural'],
            default: 'episodic',
          },
          namespace: { type: 'string', default: 'default' },
          sessionId: { type: 'string', default: 'default' },
          topicPath: {
            type: 'array',
            items: { type: 'string', minLength: 1 },
            description: 'Hierarchical topic taxonomy segments',
          },
          importance: { type: 'number', minimum: 0, maximum: 1, default: 0.6 },
          confidence: { type: 'number', minimum: 0, maximum: 1, default: 0.9 },
          halfLifeDays: { type: 'number', minimum: 0.01 },
          tags: { type: 'array', items: { type: 'string' } },
          sourceRef: { type: 'string' },
          recordedAt: { type: 'string' },
          expiresAt: { type: 'string' },
          supersedesIds: { type: 'array', items: { type: 'string' } },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'memory-recall',
      description:
        'Recall AI agent memories by fusing FTS5 lexical match, EmbeddingGemma-2 cosine similarity, topic graph proximity, exponential half-life decay, and salience reinforcement.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string', description: 'Natural-language recall query' },
          vector: { type: 'array', items: { type: 'number' } },
          namespace: { type: 'string' },
          sessionId: { type: 'string' },
          kinds: {
            type: 'array',
            items: { type: 'string', enum: ['working', 'episodic', 'semantic', 'procedural'] },
          },
          topicPath: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
          tagMatchMode: { type: 'string', enum: ['any', 'all'], default: 'all' },
          anchorMemoryIds: { type: 'array', items: { type: 'string' } },
          includeSuperseded: { type: 'boolean', default: false },
          includeExpired: { type: 'boolean', default: false },
          minImportance: { type: 'number', minimum: 0, maximum: 1 },
          reinforce: { type: 'boolean', default: true },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 10 },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'memory-consolidate',
      description:
        'Distill multiple episodic/working memories into a durable semantic or procedural memory with derivedFrom and supersedes provenance links.',
      operationType: 'mutation',
      access: {
        action: 'write',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['sourceMemoryIds', 'content'],
        properties: {
          sourceMemoryIds: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', minLength: 1 },
          },
          content: { type: 'string', minLength: 1 },
          summary: { type: 'string' },
          kind: { type: 'string', enum: ['semantic', 'procedural'], default: 'semantic' },
          namespace: { type: 'string' },
          topicPath: { type: 'array', items: { type: 'string' } },
          importance: { type: 'number', minimum: 0, maximum: 1, default: 0.9 },
          confidence: { type: 'number', minimum: 0, maximum: 1, default: 0.95 },
          markSourcesAsSuperseded: { type: 'boolean', default: true },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'memory-context-window',
      description:
        'Assemble a token-budgeted LLM prompt context block from the highest-scoring active memories for a query or topic.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          query: { type: 'string' },
          namespace: { type: 'string' },
          topicPath: { type: 'array', items: { type: 'string' } },
          kinds: {
            type: 'array',
            items: { type: 'string', enum: ['working', 'episodic', 'semantic', 'procedural'] },
          },
          maxTokens: { type: 'integer', minimum: 64, default: 1200 },
          charsPerToken: { type: 'integer', minimum: 1, default: 4 },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'ia-apply-blueprint',
      description:
        'Apply or upsert a declarative Information Architecture (IA) blueprint or built-in preset (knowledge, product-spec, decision-log) with TREE/DAG validation and SchemaGate conformance audit.',
      operationType: 'mutation',
      access: {
        action: 'write',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          preset: {
            type: 'string',
            enum: ['knowledge', 'product-spec', 'decision-log', 'sequence-ledger', 'workflow-framework'],
            description: 'Built-in IA blueprint preset name',
          },
          blueprint: {
            type: 'object',
            additionalProperties: true,
            description: 'Custom InformationArchitectureBlueprint definition',
          },
          updateExistingNodes: { type: 'boolean', default: false },
          updateExistingColumns: { type: 'boolean', default: false },
          embedNodes: { type: 'boolean', default: true },
          embeddingMode: {
            type: 'string',
            enum: ['auto', 'columns-only', 'all', 'none'],
            default: 'auto',
          },
          validateHierarchies: { type: 'boolean', default: true },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'ia-query-structured',
      description:
        'Execute a zero-embedding-capable structured IA query with FTS5 text search, typed EAV attribute filters, intra-table subtree scoping, cross-table taxonomy relation scoping, facets, breadcrumbs, and 1-hop related nodes.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableIdentifier'],
        properties: {
          tableIdentifier: { type: 'string', minLength: 1 },
          underNodeId: { type: 'string' },
          underNodeKey: { type: 'string' },
          hierarchyRelationType: { type: 'string', default: 'parentOf' },
          includeRoot: { type: 'boolean', default: true },
          scopedByRelation: {
            type: 'object',
            additionalProperties: false,
            required: ['linkRelationType'],
            properties: {
              rootNodeId: { type: 'string' },
              rootNodeKey: { type: 'string' },
              hierarchyRelationType: { type: 'string' },
              maxHierarchyDepth: { type: 'integer', minimum: 0 },
              includeRoot: { type: 'boolean' },
              linkRelationType: { type: 'string', minLength: 1 },
              linkDirection: { type: 'string', enum: ['OUTGOING', 'INCOMING', 'BOTH'] },
            },
          },
          filterQuery: { type: 'string' },
          textQuery: { type: 'string' },
          facets: { type: 'array', items: { type: 'string' } },
          autoFacets: { type: 'boolean', default: false },
          includeBreadcrumbs: { type: 'boolean', default: false },
          includeTopicBreadcrumbs: { type: 'boolean', default: false },
          includeRelated: {
            type: 'object',
            additionalProperties: false,
            properties: {
              relationTypes: { type: 'array', items: { type: 'string' } },
              direction: { type: 'string', enum: ['OUTGOING', 'INCOMING', 'BOTH'] },
              maxDepth: { type: 'integer', minimum: 1 },
            },
          },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 20 },
          offset: { type: 'integer', minimum: 0, default: 0 },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'ia-get-outline',
      description:
        'Render a deterministic nested hierarchy tree and Markdown table of contents for a table with optional linked relation counts.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableIdentifier'],
        properties: {
          tableIdentifier: { type: 'string', minLength: 1 },
          relationType: { type: 'string', default: 'parentOf' },
          rootNodeId: { type: 'string' },
          rootNodeKey: { type: 'string' },
          maxDepth: { type: 'integer', minimum: 0, default: 16 },
          countLinkedRelationTypes: { type: 'array', items: { type: 'string' } },
          includeAttributes: { type: 'boolean', default: true },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'ia-query-path',
      description:
        'Traverse ordered typed relation hops with intermediate table and EAV attribute filters and full provenance steps without requiring vector embeddings.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['hops'],
        properties: {
          startNodeIds: { type: 'array', items: { type: 'string' } },
          startNodeKeys: { type: 'array', items: { type: 'string' } },
          startTableIdentifier: { type: 'string' },
          startFilterQuery: { type: 'string' },
          hops: {
            type: 'array',
            minItems: 1,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['relationTypes'],
              properties: {
                relationTypes: { type: 'array', minItems: 1, items: { type: 'string' } },
                direction: { type: 'string', enum: ['OUTGOING', 'INCOMING', 'BOTH'] },
                minDepth: { type: 'integer', minimum: 0 },
                maxDepth: { type: 'integer', minimum: 0 },
                targetTableIdentifier: { type: 'string' },
                filterQuery: { type: 'string' },
              },
            },
          },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'ia-assemble-context',
      description:
        'Assemble a character-budgeted structured Markdown context pack combining taxonomy outline, structured query hits, facets, breadcrumbs, and 1-hop neighbors without embeddings.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableIdentifier'],
        properties: {
          tableIdentifier: { type: 'string', minLength: 1 },
          textQuery: { type: 'string' },
          filterQuery: { type: 'string' },
          underNodeKey: { type: 'string' },
          scopedByRelation: {
            type: 'object',
            additionalProperties: false,
            required: ['linkRelationType'],
            properties: {
              rootNodeId: { type: 'string' },
              rootNodeKey: { type: 'string' },
              hierarchyRelationType: { type: 'string' },
              maxHierarchyDepth: { type: 'integer', minimum: 0 },
              includeRoot: { type: 'boolean' },
              linkRelationType: { type: 'string', minLength: 1 },
              linkDirection: { type: 'string', enum: ['OUTGOING', 'INCOMING', 'BOTH'] },
            },
          },
          outlineTableIdentifier: { type: 'string' },
          outlineRootKey: { type: 'string' },
          outlineRelationType: { type: 'string' },
          expandRelationTypes: { type: 'array', items: { type: 'string' } },
          autoFacets: { type: 'boolean', default: false },
          maxChars: { type: 'integer', minimum: 256, default: 8000 },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 15 },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'ia-audit',
      description:
        'Audit Information Architecture health across tables: TREE/DAG hierarchy validity, SchemaGate conformance, isolated hierarchy nodes, and expected cross-table link rules.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tableIdentifiers: { type: 'array', items: { type: 'string' } },
          hierarchyRules: { type: 'object', additionalProperties: true },
          expectedLinks: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['tableIdentifier', 'relationType', 'direction'],
              properties: {
                tableIdentifier: { type: 'string', minLength: 1 },
                relationType: { type: 'string', minLength: 1 },
                direction: { type: 'string', enum: ['INCOMING', 'OUTGOING'] },
              },
            },
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'ia-get-columns',
      description:
        'Inspect resolved column configuration profile for a table (semantic roles, facetable/searchable/sortable columns, enum constraints, defaults, and opt-in embedding columns).',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableIdentifier'],
        properties: {
          tableIdentifier: { type: 'string', minLength: 1 },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'ia-configure-column',
      description:
        'Configure per-column IA options (role, facetable, searchable, filterable, sortable, enumValues, defaultValue, displayOrder, hidden, and opt-in embedding option) on an existing table attribute.',
      operationType: 'mutation',
      access: {
        action: 'write',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableIdentifier', 'attributeIdentifier', 'options'],
        properties: {
          tableIdentifier: { type: 'string', minLength: 1 },
          attributeIdentifier: { type: 'string', minLength: 1 },
          options: {
            type: 'object',
            additionalProperties: false,
            properties: {
              role: {
                type: 'string',
                enum: [
                  'title',
                  'slug',
                  'summary',
                  'category',
                  'tag',
                  'status',
                  'priority',
                  'owner',
                  'date',
                  'metric',
                  'reference',
                  'body',
                  'embedding',
                  'custom',
                ],
              },
              searchable: { type: 'boolean' },
              facetable: { type: 'boolean' },
              filterable: { type: 'boolean' },
              sortable: { type: 'boolean' },
              enumValues: { type: 'array', items: { type: 'string', minLength: 1 } },
              defaultValue: { type: ['string', 'number', 'boolean', 'null'] },
              displayOrder: { type: 'integer' },
              hidden: { type: 'boolean' },
              embedding: {
                type: 'object',
                additionalProperties: false,
                required: ['enabled'],
                properties: {
                  enabled: { type: 'boolean' },
                  sourceColumns: { type: 'array', items: { type: 'string', minLength: 1 } },
                  includeTitle: { type: 'boolean' },
                  includeContent: { type: 'boolean' },
                  task: {
                    type: 'string',
                    enum: [
                      'retrieval_query',
                      'retrieval_document',
                      'question_answering',
                      'fact_verification',
                      'classification',
                      'clustering',
                      'semantic_similarity',
                      'code_retrieval',
                    ],
                  },
                  model: { type: 'string' },
                  dimension: { type: 'integer', enum: [128, 256, 512, 768] },
                },
              },
            },
          },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'diagram-export-dot',
      description:
        'Export the live knowledge graph (nodes, relations, PageRank, Tarjan SCC clusters) or Typed EAV schema ERD as GraphiForge-compatible Graphviz DOT.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['graph', 'erd'], default: 'graph' },
          tableIdentifier: { type: 'string' },
          focusNodeId: { type: 'string' },
          relationTypes: { type: 'array', items: { type: 'string' } },
          rankdir: { type: 'string', enum: ['LR', 'TB'], default: 'LR' },
          title: { type: 'string' },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'diagram-export-graphology',
      description:
        'Export workspace tables (with declared FK edges and topological layers) or node subgraphs in standard Graphology JSON format.',
      operationType: 'query',
      access: {
        action: 'read',
        scope: 'global',
      },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          mode: { type: 'string', enum: ['schema', 'graph'], default: 'schema' },
          tableIdentifier: { type: 'string' },
          focusNodeId: { type: 'string' },
          relationTypes: { type: 'array', items: { type: 'string' } },
          name: { type: 'string' },
        },
      },
      graphqlOperation: {
        operationType: 'custom',
        query: '',
      },
    })

    this.register({
      name: 'sequence-ensure-schema',
      description: 'Idempotently initialize the 3-tier (+ Tier 0) Sequence Ledger EAV tables, custom Draft 2020-12 attribute types, and relation types.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-define-type',
      description: 'Define a Tier 0 artifact_type_defs entry with secondary Draft 2020-12 payload_schema.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['typeCode', 'category', 'payloadSchema'],
        properties: {
          typeCode: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,31}$' },
          category: { type: 'string', enum: ['PRIMARY', 'ATTACHMENT', 'ASSEMBLY', 'REFERENCE'] },
          isTemporal: { type: 'boolean', default: true },
          payloadSchema: { type: 'object' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-create-artifact',
      description: 'Create a position-agnostic Tier 1 atomic artifact validated against its Tier 0 payload_schema.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['typeCode', 'lineageId', 'payload'],
        properties: {
          artifactId: { type: 'string' },
          typeCode: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,31}$' },
          lineageId: { type: 'string', pattern: '^[A-Za-z]+-[0-9]{4,8}$' },
          revisionNo: { type: 'integer', minimum: 1, default: 1 },
          status: { type: 'string', enum: ['DRAFT', 'SEALED', 'DEPRECATED'], default: 'DRAFT' },
          intrinsicDurationMs: { type: ['integer', 'null'], minimum: 0 },
          contentSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          storageUri: { type: ['string', 'null'] },
          payload: { type: 'object' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-seal-artifact',
      description: 'Transition a Tier 1 DRAFT atomic artifact to immutable SEALED state.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['artifactId'],
        properties: {
          artifactId: { type: 'string', minLength: 1 },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-create-revision',
      description: 'Insert revision_no + 1 for a Tier 1 lineage_id and link a revises relation edge.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['lineageId', 'payload'],
        properties: {
          lineageId: { type: 'string', pattern: '^[A-Za-z]+-[0-9]{4,8}$' },
          artifactId: { type: 'string' },
          status: { type: 'string', enum: ['DRAFT', 'SEALED', 'DEPRECATED'], default: 'SEALED' },
          intrinsicDurationMs: { type: ['integer', 'null'], minimum: 0 },
          contentSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          storageUri: { type: ['string', 'null'] },
          payload: { type: 'object' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-create-workspace',
      description: 'Create a Tier 2 sequence editing workspace, optionally branched from a Tier 3 snapshot.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['workspaceCode', 'title'],
        properties: {
          workspaceId: { type: 'string' },
          workspaceCode: { type: 'string', minLength: 1 },
          baseSnapshotId: { type: ['string', 'null'] },
          title: { type: 'string', minLength: 1 },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-insert-slot',
      description: 'Insert a Tier 2 placement slot with ASCII LexoRank ordering and relative timing.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['workspaceIdOrCode', 'lineageId', 'pinnedArtifactId', 'effectiveDurationMs'],
        properties: {
          slotId: { type: 'string' },
          workspaceIdOrCode: { type: 'string', minLength: 1 },
          trackCode: { type: 'string', default: 'MAIN' },
          rankKey: { type: 'string' },
          beforeSlotId: { type: ['string', 'null'] },
          afterSlotId: { type: ['string', 'null'] },
          lineageId: { type: 'string', pattern: '^[A-Za-z]+-[0-9]{4,8}$' },
          pinnedArtifactId: { type: 'string', minLength: 1 },
          pinPolicy: { type: 'string', enum: ['PINNED', 'TRACK_LATEST'], default: 'PINNED' },
          preGapMs: { type: 'integer', default: 0 },
          trimInMs: { type: 'integer', minimum: 0, default: 0 },
          effectiveDurationMs: { type: 'integer', minimum: 1 },
          slotOverrides: { type: 'object' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-move-slot',
      description: 'Reorder a single Tier 2 placement slot by updating only its rank_key.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['slotId'],
        properties: {
          slotId: { type: 'string', minLength: 1 },
          beforeSlotId: { type: ['string', 'null'] },
          afterSlotId: { type: ['string', 'null'] },
          rankKey: { type: 'string' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-attach-slot',
      description: 'Attach a Tier 1 artifact relative to a parent Tier 2 placement slot START or END.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['parentSlotId', 'artifactId', 'roleCode'],
        properties: {
          attachmentId: { type: 'string' },
          parentSlotId: { type: 'string', minLength: 1 },
          artifactId: { type: 'string', minLength: 1 },
          roleCode: { type: 'string', minLength: 1 },
          anchorPoint: { type: 'string', enum: ['START', 'END'], default: 'START' },
          offsetMs: { type: 'integer', default: 0 },
          durationMs: { type: ['integer', 'null'], minimum: 0 },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-resolve-timeline',
      description: 'Compute absolute resolved start/end timestamps, attachment intervals, and boundary edges from relative Tier 2 slots.',
      operationType: 'query',
      access: { action: 'read', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['workspaceIdOrCode'],
        properties: {
          workspaceIdOrCode: { type: 'string', minLength: 1 },
          trackCode: { type: 'string', default: 'MAIN' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-commit-snapshot',
      description: 'Freeze the resolved timeline and boundary edges into an append-only Tier 3 assembly_snapshots ledger entry.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['workspaceIdOrCode', 'committedBy'],
        properties: {
          workspaceIdOrCode: { type: 'string', minLength: 1 },
          trackCode: { type: 'string', default: 'MAIN' },
          assemblyNo: { type: 'string', pattern: '^SEQ-[0-9]{4}-[0-9]{4,8}$' },
          parentSnapshotId: { type: ['string', 'null'] },
          committedBy: { type: 'string', minLength: 1 },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-diff-boundaries',
      description: 'Compare boundary_edges between two Tier 3 snapshots in O(N) using edge_digest_sha256.',
      operationType: 'query',
      access: { action: 'read', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['fromSnapshotIdOrNo', 'toSnapshotIdOrNo'],
        properties: {
          fromSnapshotIdOrNo: { type: 'string', minLength: 1 },
          toSnapshotIdOrNo: { type: 'string', minLength: 1 },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'sequence-restore-snapshot',
      description: 'Restore a historical Tier 3 assembly snapshot into a new Tier 2 workspace for non-destructive rollback.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['snapshotIdOrNo', 'workspaceCode', 'title'],
        properties: {
          snapshotIdOrNo: { type: 'string', minLength: 1 },
          workspaceCode: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1 },
          trackCode: { type: 'string', default: 'MAIN' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-triage-deliverable',
      description: 'Stage 1: Classify a deliverable into one of the 5 logical archetypes (REFERENCE_MASTER, UPSTREAM_ARRANGEMENT, ATOMIC, DOWNSTREAM_ARRANGEMENT, LEDGER) using the 3-question triage tree and detect composite documents.',
      operationType: 'query',
      access: { action: 'read', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'name',
          'q1ReferencedOutsideWorkflows',
          'q2ImmutableHistoricalRecord',
          'q3HoldsSubstantiveContent',
        ],
        properties: {
          name: { type: 'string', minLength: 1 },
          q1ReferencedOutsideWorkflows: { type: 'boolean' },
          q2ImmutableHistoricalRecord: { type: 'boolean' },
          q3HoldsSubstantiveContent: { type: 'boolean' },
          arrangementPhase: { type: 'string', enum: ['pre-materialization', 'post-materialization'] },
          containsSequenceOrdering: { type: 'boolean' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-apply-template',
      description: 'Stage 2 & 4: Apply a complete 5-archetype workflow template (video-production or erp-procurement) with Tier 0 types and worksheet specs.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['profile'],
        properties: {
          profile: { type: 'string', enum: ['video-production', 'erp-procurement'] },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-validate-design',
      description: 'Stage 3 & 4: Validate registered workflow worksheet specs and live atomic artifacts for causal completeness, forbidden reverse edges, and atomic position pollution.',
      operationType: 'query',
      access: { action: 'read', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          domainProfile: { type: 'string' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-register-spec',
      description: 'Stage 4: Register a 5-column workflow archetype specification row.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: [
          'specCode',
          'domainProfile',
          'artifactTypeName',
          'archetype',
          'numberingBoundary',
          'idPattern',
          'upstreamRefSpecs',
          'isolationPolicy',
        ],
        properties: {
          specCode: { type: 'string', minLength: 1 },
          domainProfile: { type: 'string', minLength: 1 },
          artifactTypeName: { type: 'string', minLength: 1 },
          archetype: {
            type: 'string',
            enum: [
              'REFERENCE_MASTER',
              'UPSTREAM_ARRANGEMENT',
              'ATOMIC',
              'DOWNSTREAM_ARRANGEMENT',
              'LEDGER',
            ],
          },
          numberingBoundary: { type: 'string', minLength: 1 },
          idPattern: { type: 'string', minLength: 1 },
          upstreamRefSpecs: { type: 'array', items: { type: 'string' } },
          isolationPolicy: { type: 'string', minLength: 1 },
          linkedTypeCode: { type: ['string', 'null'] },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-create-master',
      description: 'Create a cross-workflow Reference Master record validated against its Tier 0 schema.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['masterCode', 'typeCode', 'payload'],
        properties: {
          masterId: { type: 'string' },
          masterCode: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_-]{1,63}$' },
          typeCode: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,31}$' },
          revisionNo: { type: 'integer', minimum: 1, default: 1 },
          status: { type: 'string', enum: ['DRAFT', 'APPROVED', 'DEPRECATED'], default: 'DRAFT' },
          contentSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' },
          payload: { type: 'object' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-approve-master',
      description: 'Transition a Reference Master from DRAFT to immutable APPROVED status.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['masterIdOrCode'],
        properties: {
          masterIdOrCode: { type: 'string', minLength: 1 },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-create-plan',
      description: 'Create a pre-materialization Upstream Arrangement plan with budget and approved Reference Master bindings.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['planCode', 'title', 'totalBudgetMs'],
        properties: {
          planId: { type: 'string' },
          planCode: { type: 'string', minLength: 1 },
          title: { type: 'string', minLength: 1 },
          status: { type: 'string', enum: ['PLANNING', 'APPROVED', 'ARCHIVED'], default: 'PLANNING' },
          totalBudgetMs: { type: 'integer', minimum: 0 },
          boundMasterIds: { type: 'array', items: { type: 'string' } },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-add-plan-item',
      description: 'Add a conceptual item with ASCII LexoRank ordering and budget to an Upstream Arrangement plan.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['planIdOrCode', 'title', 'budgetMs', 'targetTypeCode', 'draftSpec'],
        properties: {
          itemId: { type: 'string' },
          planIdOrCode: { type: 'string', minLength: 1 },
          rankKey: { type: 'string' },
          beforeItemId: { type: ['string', 'null'] },
          afterItemId: { type: ['string', 'null'] },
          title: { type: 'string', minLength: 1 },
          budgetMs: { type: 'integer', minimum: 0 },
          targetTypeCode: { type: 'string', pattern: '^[A-Z][A-Z0-9_]{1,31}$' },
          draftSpec: { type: 'object' },
          boundMasterIds: { type: 'array', items: { type: 'string' } },
          status: { type: 'string', enum: ['CONCEPT', 'READY', 'MATERIALIZED', 'DROPPED'], default: 'CONCEPT' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-reorder-plan-item',
      description: 'Reorder a conceptual item within an Upstream Arrangement plan using ASCII LexoRank.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['itemId'],
        properties: {
          itemId: { type: 'string', minLength: 1 },
          beforeItemId: { type: ['string', 'null'] },
          afterItemId: { type: ['string', 'null'] },
          rankKey: { type: 'string' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-materialize-item',
      description: 'Derivation #2: Materialize an Upstream Arrangement item into an immutable-lineage Atomic Artifact inheriting approved Reference Master bindings.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['itemId', 'lineageId'],
        properties: {
          itemId: { type: 'string', minLength: 1 },
          lineageId: { type: 'string', pattern: '^[A-Za-z]+-[0-9]{4,8}$' },
          intrinsicDurationMs: { type: ['integer', 'null'], minimum: 0 },
          storageUri: { type: ['string', 'null'] },
          payloadOverride: { type: 'object' },
          sealImmediately: { type: 'boolean', default: false },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-import-tsp',
      description: 'Parse a TypeSpec (.tsp) schema document and build Tier 0 artifact types, Stage 4 workflow archetype specs, and custom EAV blueprint tables.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tspSource'],
        properties: {
          tspSource: { type: 'string', minLength: 1 },
          dryRun: { type: 'boolean', default: false },
          overwriteExisting: { type: 'boolean', default: false },
          applyBlueprint: { type: 'boolean', default: true },
          validateDesign: { type: 'boolean', default: true },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workflow-export-tsp',
      description: 'Export live Tier 0 artifact types, Stage 4 workflow archetype specs, and EAV tables as a canonical TypeSpec (.tsp) schema document.',
      operationType: 'query',
      access: { action: 'read', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          namespace: { type: 'string' },
          domainProfile: { type: 'string' },
          includeEavTables: { type: 'boolean', default: true },
          includeSystemTables: { type: 'boolean', default: false },
          tableIdentifiers: { type: 'array', items: { type: 'string' } },
          headerDoc: { type: 'string' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'key-register-rule',
      description: 'Register or update a governed Key Issuance rule validated against workflow archetype rules.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ruleCode', 'archetype', 'prefix'],
        properties: {
          ruleCode: { type: 'string', minLength: 2 },
          archetype: {
            type: 'string',
            enum: [
              'REFERENCE_MASTER',
              'UPSTREAM_ARRANGEMENT',
              'ATOMIC',
              'DOWNSTREAM_ARRANGEMENT',
              'LEDGER',
            ],
          },
          prefix: { type: 'string', minLength: 1 },
          scope: { type: 'string', enum: ['GLOBAL', 'YEARLY', 'MONTHLY', 'DOMAIN'], default: 'GLOBAL' },
          paddingWidth: { type: 'integer', minimum: 2, maximum: 10, default: 4 },
          resetPolicy: { type: 'string', enum: ['NEVER', 'YEARLY', 'MONTHLY'], default: 'NEVER' },
          gapPolicy: { type: 'string', enum: ['GAP_ALLOWED', 'GAPLESS_STRICT'], default: 'GAP_ALLOWED' },
          checkDigit: { type: 'string', enum: ['NONE', 'MOD36'], default: 'NONE' },
          separator: { type: 'string', enum: ['-', '_'], default: '-' },
          targetTable: { type: ['string', 'null'] },
          targetColumn: { type: ['string', 'null'] },
          linkedSpecCode: { type: ['string', 'null'] },
          description: { type: 'string' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'key-list-rules',
      description: 'List registered key issuance rules filtered optionally by archetype or target table.',
      operationType: 'query',
      access: { action: 'read', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          archetype: {
            type: 'string',
            enum: [
              'REFERENCE_MASTER',
              'UPSTREAM_ARRANGEMENT',
              'ATOMIC',
              'DOWNSTREAM_ARRANGEMENT',
              'LEDGER',
            ],
          },
          targetTable: { type: 'string' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'key-allocate',
      description: 'Atomically allocate and commit a monotonic business/lineage key with optional idempotencyKey.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ruleCode'],
        properties: {
          ruleCode: { type: 'string', minLength: 1 },
          domainKey: { type: 'string' },
          idempotencyKey: { type: 'string' },
          targetTable: { type: ['string', 'null'] },
          targetColumn: { type: ['string', 'null'] },
          targetNodeId: { type: ['string', 'null'] },
          issuedBy: { type: ['string', 'null'] },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'key-reserve',
      description: 'Reserve a monotonic key with a TTL lease before target creation (2-stage issuance).',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['ruleCode'],
        properties: {
          ruleCode: { type: 'string', minLength: 1 },
          domainKey: { type: 'string' },
          idempotencyKey: { type: 'string' },
          targetTable: { type: ['string', 'null'] },
          targetColumn: { type: ['string', 'null'] },
          issuedBy: { type: ['string', 'null'] },
          ttlSeconds: { type: 'integer', minimum: 1, default: 900 },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'key-commit',
      description: 'Commit a RESERVED key lease to a created target entity.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          issuedKey: { type: 'string' },
          issuanceId: { type: 'string' },
          targetTable: { type: ['string', 'null'] },
          targetColumn: { type: ['string', 'null'] },
          targetNodeId: { type: ['string', 'null'] },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'key-void',
      description: 'Void a RESERVED key lease and permanently record a non-reusable gap in key_issuance_ledger.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          issuedKey: { type: 'string' },
          issuanceId: { type: 'string' },
          reason: { type: 'string' },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'key-verify',
      description: 'Verify key format, check digit, archetype positional hygiene, and ledger status.',
      operationType: 'query',
      access: { action: 'read', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['key'],
        properties: {
          key: { type: 'string', minLength: 1 },
          ruleCode: { type: 'string' },
          archetype: {
            type: 'string',
            enum: [
              'REFERENCE_MASTER',
              'UPSTREAM_ARRANGEMENT',
              'ATOMIC',
              'DOWNSTREAM_ARRANGEMENT',
              'LEDGER',
            ],
          },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'key-ledger',
      description: 'List issued keys from the append-only key_issuance_ledger.',
      operationType: 'query',
      access: { action: 'read', scope: 'global' },
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ruleCode: { type: 'string' },
          status: { type: 'string', enum: ['RESERVED', 'COMMITTED', 'VOIDED'] },
          targetTable: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.registerHubTools()
    this.registerWorkspaceTools()

    debugMcp('root tool registry initialized', () => ({ tools: this.getToolCount() }))
  }

  private registerHubTools(): void {
    const hubReadAnnotations = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
    const hubWriteAnnotations = {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    }
    const outputSchemaBase = 'https://json-schema.org/draft/2020-12/schema'
    const leaseFencingFields = {
      leaseTokens: {
        type: 'array',
        description:
          'Presented lease fencing tokens as { claimId, epoch } objects or "<claimId>:<epoch>" wire strings. Invalid tokens fail with LEASE_TOKEN_INVALID.',
        items: {
          description:
            'Structured { claimId, epoch } token object or "<claimId>:<epoch>" wire string.',
          anyOf: [{ type: 'string' }, { type: 'object' }],
        },
      },
      leaseToken: {
        anyOf: [{ type: 'string' }, { type: 'object' }],
        description:
          'Optional singular lease fencing token ({ claimId, epoch } or "<claimId>:<epoch>") merged with leaseTokens.',
      },
      epoch: {
        type: 'integer',
        minimum: 1,
        description:
          'Expected lease grant epoch paired with the target claim ids for fencing checks; responses include the preserved epoch and leaseToken.',
      },
    }

    this.register({
      name: 'hub_tree',
      description:
        'List the indexed paths under a hub space root or path with their index metadata.',
      operationType: 'query',
      access: { action: 'read', scope: 'table', tableIdArgument: 'space' },
      annotations: hubReadAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['space'],
        properties: {
          space: { type: 'string', minLength: 1, description: 'Hub space identifier or table id' },
          path: { type: 'string', description: 'Space-relative path (defaults to the root)' },
          depth: { type: 'integer', minimum: 0, description: 'Maximum relative depth' },
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          space: { type: 'object' },
          path: { type: 'string' },
          depth: { type: 'number' },
          root: { type: 'object' },
          nodes: { type: 'array', items: { type: 'object' } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'hub_plan',
      description:
        'Announce planned path intents in a hub space and list overlapping claims. Disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'table', tableIdArgument: 'space' },
      annotations: hubWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['space', 'paths'],
        properties: {
          space: { type: 'string', minLength: 1 },
          paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          agentId: { type: 'string', minLength: 1 },
          planId: { type: 'string', minLength: 1 },
          notice: { type: 'string' },
          ttlMs: { type: 'integer', minimum: 1 },
          properties: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          anchors: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          scope: { type: 'string', enum: ['node', 'subtree'] },
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          space: { type: 'object' },
          plans: { type: 'array', items: { type: 'object' } },
          overlappingClaims: { type: 'array', items: { type: 'object' } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'hub_claim',
      description:
        'Claim one or more hub paths atomically for an agent. Responses include each claim epoch and leaseToken; optional leaseTokens and epoch fence re-claims. Disallowed agentId fails with AGENT_ID_FORBIDDEN and invalid tokens with LEASE_TOKEN_INVALID.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'table', tableIdArgument: 'space' },
      annotations: hubWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['space', 'paths'],
        properties: {
          space: { type: 'string', minLength: 1 },
          paths: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          agentId: { type: 'string', minLength: 1 },
          planId: { type: 'string', minLength: 1 },
          scope: { type: 'string', enum: ['node', 'subtree'] },
          properties: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          anchors: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          anchorSnapshots: {
            type: 'object',
            additionalProperties: { type: 'string' },
          },
          anchorSnapshotsByPath: {
            type: 'object',
            additionalProperties: {
              type: 'object',
              additionalProperties: { type: 'string' },
            },
          },
          ttlMs: { type: 'integer', minimum: 1 },
          notice: { type: 'string' },
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          space: { type: 'object' },
          claimId: { type: 'string' },
          epoch: { type: 'integer' },
          leaseToken: { type: 'string' },
          claims: { type: 'array', items: { type: 'object' } },
          overlappingPlans: { type: 'array', items: { type: 'object' } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'hub_heartbeat',
      description:
        'Extend one or more active hub path claims. Optional leaseTokens, leaseToken, and epoch fence the lifecycle call; responses preserve and return epoch and leaseToken, invalid tokens fail with LEASE_TOKEN_INVALID, and disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'table' },
      annotations: hubWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['claimIds'],
        properties: {
          agentId: { type: 'string', minLength: 1 },
          claimIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          ttlMs: { type: 'integer', minimum: 1 },
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          claimId: { type: 'string' },
          epoch: { type: 'integer' },
          leaseToken: { type: 'string' },
          claims: { type: 'array', items: { type: 'object' } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'hub_complete',
      description:
        'Complete active hub path claims with a handoff summary. Optional leaseTokens, leaseToken, and epoch fence completion; responses preserve and return epoch and leaseToken, invalid tokens fail with LEASE_TOKEN_INVALID, and disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'table' },
      annotations: hubWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['claimIds', 'handoffSummary'],
        properties: {
          agentId: { type: 'string', minLength: 1 },
          claimIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          handoffSummary: { type: 'string', minLength: 1 },
          changedPaths: { type: 'array', items: { type: 'string' } },
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          claimId: { type: 'string' },
          epoch: { type: 'integer' },
          leaseToken: { type: 'string' },
          claims: { type: 'array', items: { type: 'object' } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'hub_abort',
      description:
        'Abort selected hub path claims or every active claim of an agent. Optional leaseTokens, leaseToken, and epoch fence the lifecycle call; responses preserve and return epoch and leaseToken, invalid tokens fail with LEASE_TOKEN_INVALID, and disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'table' },
      annotations: hubWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          agentId: { type: 'string', minLength: 1 },
          claimIds: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          all: { type: 'boolean' },
          space: { type: 'string', minLength: 1 },
          reason: { type: 'string' },
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          claimId: { type: 'string' },
          epoch: { type: 'integer' },
          leaseToken: { type: 'string' },
          claims: { type: 'array', items: { type: 'object' } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'hub_check',
      description:
        'Evaluate whether a write, delete, or move conflicts with hub path occupancy. Optional leaseTokens, leaseToken, and epoch verify presented fencing tokens; invalid tokens return decision deny with reason LEASE_TOKEN_INVALID instead of throwing, malformed token syntax fails with VALIDATION_ERROR, and disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'query',
      access: { action: 'read', scope: 'table', tableIdArgument: 'space' },
      annotations: hubReadAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['op'],
        properties: {
          space: { type: 'string', minLength: 1 },
          absPath: { type: 'string' },
          path: { type: 'string' },
          agentId: { type: 'string', minLength: 1 },
          op: { type: 'string', enum: ['write', 'delete', 'move'] },
          mode: { type: 'string', enum: ['advisory', 'enforce'] },
          properties: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          anchors: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          space: { type: 'object' },
          path: { type: 'string' },
          op: { type: 'string' },
          decision: { type: 'string' },
          reason: { type: 'string' },
          report: { type: 'object' },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'hub_context',
      description: 'Read active claims, planned intents, locks, and recent handoffs around a hub path.',
      operationType: 'query',
      access: { action: 'read', scope: 'table', tableIdArgument: 'space' },
      annotations: hubReadAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['space'],
        properties: {
          space: { type: 'string', minLength: 1 },
          path: { type: 'string' },
          handoffLimit: { type: 'integer', minimum: 0 },
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          space: { type: 'object' },
          path: { type: 'string' },
          generatedAt: { type: 'string' },
          activeClaims: { type: 'array', items: { type: 'object' } },
          plannedIntents: { type: 'array', items: { type: 'object' } },
          activeLocks: { type: 'array', items: { type: 'object' } },
          recentHandoffs: { type: 'array', items: { type: 'object' } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })
  }

  private registerWorkspaceTools(): void {
    const workspaceReadAnnotations = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
    const workspaceWriteAnnotations = {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    }
    const workspaceIdempotentWriteAnnotations = {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }
    const workspaceDestructiveAnnotations = {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    }
    const outputSchemaBase = 'https://json-schema.org/draft/2020-12/schema'
    const leaseFencingFields = {
      leaseTokens: {
        type: 'array',
        description:
          'Presented lease fencing tokens as { claimId, epoch } objects or "<claimId>:<epoch>" wire strings. Invalid tokens fail with LEASE_TOKEN_INVALID.',
        items: {
          description:
            'Structured { claimId, epoch } token object or "<claimId>:<epoch>" wire string.',
          anyOf: [{ type: 'string' }, { type: 'object' }],
        },
      },
      leaseToken: {
        anyOf: [{ type: 'string' }, { type: 'object' }],
        description:
          'Optional singular lease fencing token ({ claimId, epoch } or "<claimId>:<epoch>") merged with leaseTokens.',
      },
      epoch: {
        type: 'integer',
        minimum: 1,
        description:
          'Expected lease grant epoch paired with claimId for fencing checks; responses preserve and return epoch and leaseToken.',
      },
    }
    const metadataSchema = {
      type: 'object',
      additionalProperties: true,
    }
    const registerProperties = {
      tableId: { type: 'string' },
      nodeId: { type: 'string' },
      agentId: { type: 'string' },
      planId: { type: 'string' },
      phase: { type: 'string' },
      targetProperties: { type: 'array', items: { type: 'string' } },
      notice: { type: ['string', 'null'] },
      value: { type: ['object', 'null'] },
      lamport: { type: 'integer' },
      hlcTs: { type: 'string' },
      expiresAt: { type: ['string', 'null'] },
      deleted: { type: 'boolean' },
    }
    const claimProperties = {
      claimId: { type: 'string' },
      tableId: { type: 'string' },
      nodeId: { type: 'string' },
      agentId: { type: 'string' },
      planId: { type: 'string' },
      properties: { type: 'array', items: { type: 'string' } },
      status: { type: 'string' },
      notice: { type: ['string', 'null'] },
      metadata: { type: ['object', 'null'] },
      handoffSummary: { type: ['string', 'null'] },
      resultingVersion: { type: ['integer', 'null'] },
      lamport: { type: 'integer' },
      acquiredAt: { type: 'string' },
      expiresAt: { type: 'string' },
      updatedAt: { type: 'string' },
      releasedAt: { type: ['string', 'null'] },
      epoch: { type: 'integer' },
      leaseToken: { type: 'string' },
    }

    this.register({
      name: 'workspace_context',
      description:
        'Read active claims, planned intents, recent handoffs, merged CRDT registers, and conflicts for a workspace table.',
      operationType: 'query',
      access: { action: 'read', scope: 'table', tableIdArgument: 'tableId' },
      annotations: workspaceReadAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableId'],
        properties: {
          tableId: { type: 'string', minLength: 1 },
          nodeId: { type: 'string', minLength: 1 },
          property: { type: 'string', minLength: 1 },
          handoffLimit: { type: 'integer', minimum: 0, maximum: 500 },
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          tableId: { type: 'string' },
          nodeId: { type: ['string', 'null'] },
          property: { type: ['string', 'null'] },
          lamportClock: { type: 'integer' },
          generatedAt: { type: 'string' },
          activeClaims: { type: 'array', items: { type: 'object', properties: claimProperties } },
          plannedIntents: { type: 'array', items: { type: 'object', properties: registerProperties } },
          recentHandoffs: { type: 'array', items: { type: 'object', properties: claimProperties } },
          mergedRegisters: { type: 'array', items: { type: 'object', properties: registerProperties } },
          conflicts: { type: 'array', items: { type: 'object' } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workspace_claims',
      description: 'List workspace occupancy claims, optionally filtered by table, node, or release status.',
      operationType: 'query',
      access: { action: 'read', scope: 'table', tableIdArgument: 'tableId' },
      annotations: workspaceReadAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tableId: { type: 'string', minLength: 1 },
          nodeId: { type: 'string', minLength: 1 },
          includeReleased: { type: 'boolean' },
          limit: { type: 'integer', minimum: 0, maximum: 500 },
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          claims: { type: 'array', items: { type: 'object', properties: claimProperties } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workspace_crdt_snapshot',
      description: 'Export a bgdb-workspace-crdt/v2 state snapshot for workspace replica synchronization.',
      operationType: 'query',
      access: { action: 'read', scope: 'table', tableIdArgument: 'tableId' },
      annotations: workspaceReadAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tableId: { type: 'string', minLength: 1 },
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          schemaVersion: { type: 'string' },
          lamportClock: { type: 'integer' },
          exportedAt: { type: 'string' },
          registers: { type: 'array', items: { type: 'object', properties: registerProperties } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workspace_plan',
      description:
        'Announce a non-blocking workspace plan intent for a table node and property scope. Disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'table', tableIdArgument: 'tableId' },
      annotations: workspaceIdempotentWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableId', 'nodeId', 'planId'],
        properties: {
          tableId: { type: 'string', minLength: 1 },
          nodeId: { type: 'string', minLength: 1 },
          planId: { type: 'string', minLength: 1 },
          agentId: { type: 'string', minLength: 1 },
          properties: { type: 'array', items: { type: 'string' } },
          notice: { type: 'string' },
          metadata: metadataSchema,
          ttlMs: { type: 'integer', minimum: 1 },
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: registerProperties,
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workspace_claim',
      description:
        'Claim workspace properties on a table node for an agent plan. Responses include claimId, epoch, and leaseToken; optional leaseTokens and epoch fence re-claims, invalid tokens fail with LEASE_TOKEN_INVALID, and disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'table', tableIdArgument: 'tableId' },
      annotations: workspaceWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['tableId', 'nodeId', 'planId'],
        properties: {
          tableId: { type: 'string', minLength: 1 },
          nodeId: { type: 'string', minLength: 1 },
          planId: { type: 'string', minLength: 1 },
          claimId: { type: 'string', minLength: 1 },
          agentId: { type: 'string', minLength: 1 },
          properties: { type: 'array', items: { type: 'string' } },
          ttlMs: { type: 'integer', minimum: 1 },
          notice: { type: 'string' },
          metadata: metadataSchema,
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          claim: { type: 'object', properties: claimProperties },
          claimId: { type: 'string' },
          epoch: { type: 'integer' },
          leaseToken: { type: 'string' },
          lamportClock: { type: 'integer' },
          rowLockAcquired: { type: 'boolean' },
          overlappingPlans: { type: 'array', items: { type: 'object', properties: registerProperties } },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workspace_heartbeat',
      description:
        'Extend the lease of an active workspace claim. Optional leaseTokens, leaseToken, and epoch fence the lifecycle call; responses preserve and return epoch and leaseToken, invalid tokens fail with LEASE_TOKEN_INVALID, and disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      annotations: workspaceIdempotentWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['claimId'],
        properties: {
          claimId: { type: 'string', minLength: 1 },
          agentId: { type: 'string', minLength: 1 },
          ttlMs: { type: 'integer', minimum: 1 },
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: claimProperties,
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workspace_update',
      description:
        'Record an in-progress workspace update under an active claim. Optional leaseTokens, leaseToken, and epoch fence the call; responses preserve and return epoch and leaseToken, invalid tokens fail with LEASE_TOKEN_INVALID, and disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      annotations: workspaceWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['claimId'],
        properties: {
          claimId: { type: 'string', minLength: 1 },
          agentId: { type: 'string', minLength: 1 },
          notice: { type: 'string' },
          metadata: metadataSchema,
          expectedVersion: { type: 'integer', minimum: 0 },
          op: { type: 'string' },
          commitRevision: { type: 'boolean' },
          ttlMs: { type: 'integer', minimum: 1 },
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          claim: { type: 'object', properties: claimProperties },
          claimId: { type: 'string' },
          epoch: { type: 'integer' },
          leaseToken: { type: 'string' },
          version: { type: ['integer', 'null'] },
          seq: { type: ['integer', 'null'] },
          lamportClock: { type: 'integer' },
          occupancy: { type: ['object', 'null'] },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workspace_complete',
      description:
        'Complete an active workspace claim with a required handoff summary and release occupancy. Optional leaseTokens, leaseToken, and epoch fence completion; responses preserve and return epoch and leaseToken, invalid tokens fail with LEASE_TOKEN_INVALID, and disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      annotations: workspaceWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['claimId', 'handoffSummary'],
        properties: {
          claimId: { type: 'string', minLength: 1 },
          handoffSummary: { type: 'string', minLength: 1 },
          agentId: { type: 'string', minLength: 1 },
          notice: { type: 'string' },
          updatedProperties: { type: 'array', items: { type: 'string' } },
          metadata: metadataSchema,
          expectedVersion: { type: 'integer', minimum: 0 },
          commitRevision: { type: 'boolean' },
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          claim: { type: 'object', properties: claimProperties },
          claimId: { type: 'string' },
          epoch: { type: 'integer' },
          leaseToken: { type: 'string' },
          version: { type: ['integer', 'null'] },
          seq: { type: ['integer', 'null'] },
          lamportClock: { type: 'integer' },
          rowLockReleased: { type: 'boolean' },
          occupancy: { type: ['object', 'null'] },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workspace_abort',
      description:
        'Abort an active workspace claim and record a tombstone in the CRDT map. Optional leaseTokens, leaseToken, and epoch fence the call; responses preserve and return epoch and leaseToken, invalid tokens fail with LEASE_TOKEN_INVALID, and disallowed agentId fails with AGENT_ID_FORBIDDEN.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'global' },
      annotations: workspaceDestructiveAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['claimId'],
        properties: {
          claimId: { type: 'string', minLength: 1 },
          agentId: { type: 'string', minLength: 1 },
          reason: { type: 'string' },
          ...leaseFencingFields,
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          claim: { type: 'object', properties: claimProperties },
          claimId: { type: 'string' },
          epoch: { type: 'integer' },
          leaseToken: { type: 'string' },
          lamportClock: { type: 'integer' },
          rowLockReleased: { type: 'boolean' },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })

    this.register({
      name: 'workspace_crdt_merge',
      description:
        'Idempotently merge an external bgdb-workspace-crdt/v2 snapshot into workspace state.',
      operationType: 'mutation',
      access: { action: 'write', scope: 'table' },
      annotations: workspaceIdempotentWriteAnnotations,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['schemaVersion', 'lamportClock', 'exportedAt', 'registers'],
        properties: {
          schemaVersion: { type: 'string', minLength: 1 },
          lamportClock: { type: 'integer', minimum: 0 },
          exportedAt: { type: 'string', minLength: 1 },
          registers: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: registerProperties,
            },
          },
        },
      },
      outputSchema: {
        $schema: outputSchemaBase,
        type: 'object',
        properties: {
          received: { type: 'integer' },
          applied: { type: 'integer' },
          skippedOlderOrEqual: { type: 'integer' },
          lamportClock: { type: 'integer' },
        },
        additionalProperties: true,
      },
      graphqlOperation: { operationType: 'custom', query: '' },
    })
  }

  private withContractMetadata(tool: McpToolDefinition): McpToolDefinition {
    const action: McpToolAction = tool.access?.action || (tool.operationType === 'query' ? 'read' : 'write')
    const tableIdArgument = tool.access?.tableIdArgument || this.requiredTableIdArgument(tool.inputSchema)
    const scope = tool.access?.scope || (tableIdArgument ? 'table' : 'global')
    const contractVersion = tool.contractVersion || ROOT_MCP_TOOL_CONTRACT_VERSION
    const annotations = deriveDefaultToolAnnotations(tool.name, action, tool.annotations)

    return {
      ...tool,
      contractVersion,
      annotations,
      access: { action, scope, ...(tableIdArgument ? { tableIdArgument } : {}) },
      _meta: {
        ...tool._meta,
        contractVersion,
        action,
        scope,
      },
    }
  }

  private requiredTableIdArgument(inputSchema: McpToolInputSchema): 'tableId' | 'tableIdentifier' | undefined {
    const required = Array.isArray(inputSchema.required) ? inputSchema.required : []
    if (required.includes('tableId')) return 'tableId'
    if (required.includes('tableIdentifier')) return 'tableIdentifier'
    return undefined
  }

  private isVisibleTo(tool: McpToolDefinition, audience?: McpToolAudience): boolean {
    if (audience?.role !== 'reader') return true
    return tool.access?.action === 'read'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Create a registry with tools loaded from contract
 */
export async function createMcpToolRegistryWithContract(_contractPath?: string): Promise<McpToolRegistry> {
  const registry = new McpToolRegistry()
  await registry.initialize()
  return registry
}

/**
 * Create an empty registry for custom tool registration
 */
export function createEmptyMcpToolRegistry(): McpToolRegistry {
  return new McpToolRegistry()
}

/**
 * Create registry and validate all tools
 */
export async function createAndValidateMcpToolRegistry(contractPath?: string): Promise<{
  registry: McpToolRegistry
  validation: { valid: boolean; errors: Array<{ tool: string; errors: string[] }> }
}> {
  const registry = await createMcpToolRegistryWithContract(contractPath)
  const validation = registry.validateAllTools()

  return {
    registry,
    validation,
  }
}
