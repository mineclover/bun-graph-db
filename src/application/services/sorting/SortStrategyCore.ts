import type { AttributeTypeInfo } from '@/application/services/SearchQueryParser.js'
import type {
  EnhancedSortOption,
  MultiCriteriaSortResult,
  SortContext,
  SortStrategy,
} from '@/domain/value-objects/SortStrategy.js'
import { AggregateSortStrategy } from './AggregateSortStrategy.js'
import type { CustomSortFunction, CustomSortUsageStats } from './CustomSortFunctionRegistry.js'
import { CustomSortStrategy } from './CustomSortStrategy.js'
import { DateTimeSortStrategy } from './DateTimeSortStrategy.js'
import { NumericSortStrategy } from './NumericSortStrategy.js'
import { RelationshipSortStrategy } from './RelationshipSortStrategy.js'
import { RelevanceSortStrategy } from './RelevanceSortStrategy.js'
import { TextSortStrategy } from './TextSortStrategy.js'

export interface SortOption {
  field: string
  direction: 'asc' | 'desc'
  nullHandling?: 'first' | 'last' | 'default'
}

const strategies: SortStrategy[] = [
  new AggregateSortStrategy(), // High priority: 75
  new RelationshipSortStrategy(), // High priority: 85
  new RelevanceSortStrategy(), // High priority: 80
  new CustomSortStrategy(), // Medium priority: 40
  new NumericSortStrategy(),
  new DateTimeSortStrategy(),
  new TextSortStrategy(), // TextSortStrategy has lowest priority, acts as fallback
]

const customSortStrategy = new CustomSortStrategy()

function getTextSortStrategy(): SortStrategy {
  const strategy = strategies.find((s) => s instanceof TextSortStrategy)
  return strategy ?? new TextSortStrategy()
}

function getDateTimeSortStrategy(): SortStrategy {
  const strategy = strategies.find((s) => s instanceof DateTimeSortStrategy)
  return strategy ?? new DateTimeSortStrategy()
}

/**
 * Get the appropriate sort strategy for a field based on its data type
 */
export function getStrategy(field: string, availableAttributes: AttributeTypeInfo[]): SortStrategy {
  if (['created_at', 'updated_at'].includes(field)) {
    return getDateTimeSortStrategy()
  }

  if (['title', 'content'].includes(field)) {
    return getTextSortStrategy()
  }

  const attributeInfo = availableAttributes.find((attr) => attr.identifier === field)
  const dataType = attributeInfo?.dataType || 'string'

  const applicableStrategies = strategies.filter((strategy) => strategy.canHandle(field, dataType))

  if (applicableStrategies.length === 0) {
    return getTextSortStrategy()
  }

  return applicableStrategies.reduce((best, current) => (current.getPriority() > best.getPriority() ? current : best))
}

/**
 * Build sort clauses for multiple fields with proper priority handling
 */
export function buildMultiCriteriaSort(sortOptions: SortOption[], context: SortContext): MultiCriteriaSortResult {
  if (sortOptions.length === 0) {
    return {
      sqlClause: '',
      parameters: [],
      sortFields: [],
    }
  }

  const sortClauses: string[] = []
  const parameters: unknown[] = []
  const sortFields: string[] = []

  for (const sortOption of sortOptions) {
    try {
      const strategy = getStrategy(sortOption.field, context.availableAttributes)
      const result = strategy.buildSortClause(sortOption.field, sortOption.direction, context)

      if (result.sqlClause.trim()) {
        sortClauses.push(result.sqlClause)
        parameters.push(...result.parameters)
        sortFields.push(sortOption.field)
      }
    } catch (error) {
      console.warn(`Failed to build sort clause for field '${sortOption.field}':`, error)
    }
  }

  return {
    sqlClause: sortClauses.length > 0 ? `ORDER BY ${sortClauses.join(', ')}` : '',
    parameters,
    sortFields,
  }
}

/**
 * Validate that all sort fields are available in the context
 */
export function validateSortOptions(
  sortOptions: SortOption[],
  availableAttributes: AttributeTypeInfo[],
): { valid: SortOption[]; invalid: SortOption[] } {
  const systemFields = ['created_at', 'updated_at', 'title', 'content']
  const attributeIdentifiers = availableAttributes.map((attr) => attr.identifier)
  const allValidFields = [...systemFields, ...attributeIdentifiers]

  const valid: SortOption[] = []
  const invalid: SortOption[] = []

  for (const sortOption of sortOptions) {
    if (allValidFields.includes(sortOption.field)) {
      valid.push(sortOption)
    } else {
      invalid.push(sortOption)
    }
  }

  return { valid, invalid }
}

/**
 * Get information about available sort strategies and their capabilities
 */
export function getStrategyInfo(): {
  strategyType: string
  handledDataTypes: string[]
  priority: number
  description: string
}[] {
  return strategies.map((strategy) => {
    const strategyType = strategy.constructor.name
    let handledDataTypes: string[] = []
    let description = ''

    if (strategy instanceof NumericSortStrategy) {
      handledDataTypes = ['number', 'integer', 'float', 'decimal']
      description = 'Handles numeric sorting with proper type casting and null handling'
    } else if (strategy instanceof DateTimeSortStrategy) {
      handledDataTypes = ['datetime', 'date', 'timestamp']
      description = 'Handles temporal sorting with various datetime formats'
    } else if (strategy instanceof TextSortStrategy) {
      handledDataTypes = ['string', 'text', 'varchar', 'json', 'unknown']
      description = 'Handles text sorting with case-insensitive collation and natural sorting'
    } else if (strategy instanceof RelevanceSortStrategy) {
      handledDataTypes = ['string']
      description = 'Handles relevance-based sorting with multiple text matching algorithms'
    } else if (strategy instanceof RelationshipSortStrategy) {
      handledDataTypes = ['number']
      description = 'Handles relationship-based sorting with centrality and connection metrics'
    } else if (strategy instanceof AggregateSortStrategy) {
      handledDataTypes = ['number']
      description = 'Handles aggregate sorting with mathematical functions and grouping'
    }

    return {
      strategyType,
      handledDataTypes,
      priority: strategy.getPriority(),
      description,
    }
  })
}

/**
 * Add a custom sort strategy to the factory
 */
export function addStrategy(strategy: SortStrategy): void {
  strategies.push(strategy)
  strategies.sort((a, b) => b.getPriority() - a.getPriority())
}

/**
 * Remove all custom strategies and reset to default
 */
export function resetToDefaults(): void {
  strategies.length = 0
  strategies.push(
    new AggregateSortStrategy(),
    new RelationshipSortStrategy(),
    new RelevanceSortStrategy(),
    new NumericSortStrategy(),
    new DateTimeSortStrategy(),
    new TextSortStrategy(),
  )
}

/**
 * Build enhanced sort clauses for multiple fields with EnhancedSortOption
 */
export function buildEnhancedMultiCriteriaSort(
  sortOptions: EnhancedSortOption[],
  context: SortContext,
): MultiCriteriaSortResult {
  if (sortOptions.length === 0) {
    return {
      sqlClause: '',
      parameters: [],
      sortFields: [],
    }
  }

  const sortClauses: string[] = []
  const parameters: unknown[] = []
  const sortFields: string[] = []

  for (const sortOption of sortOptions) {
    try {
      const dataType = sortOption.dataType || detectDataTypeFromContext(sortOption.field, context)

      const strategy = getStrategyByDataType(sortOption.field, dataType, context.availableAttributes)

      const result = strategy.buildEnhancedSortClause
        ? strategy.buildEnhancedSortClause(sortOption, context)
        : strategy.buildSortClause(sortOption.field, sortOption.direction, context)

      if (result.sqlClause.trim()) {
        sortClauses.push(result.sqlClause)
        parameters.push(...result.parameters)
        sortFields.push(sortOption.field)
      }
    } catch (error) {
      console.warn(`Failed to build enhanced sort clause for field '${sortOption.field}':`, error)
    }
  }

  return {
    sqlClause: sortClauses.length > 0 ? `ORDER BY ${sortClauses.join(', ')}` : '',
    parameters,
    sortFields,
  }
}

function getStrategyByDataType(
  field: string,
  dataType: string,
  _availableAttributes: AttributeTypeInfo[],
): SortStrategy {
  const applicableStrategies = strategies.filter((strategy) => strategy.canHandle(field, dataType))

  if (applicableStrategies.length === 0) {
    return getTextSortStrategy()
  }

  return applicableStrategies.reduce((best, current) => (current.getPriority() > best.getPriority() ? current : best))
}

function detectDataTypeFromContext(field: string, context: SortContext): string {
  if (['created_at', 'updated_at'].includes(field)) {
    return 'datetime'
  }
  if (['title', 'content'].includes(field)) {
    return 'string'
  }

  const attributeInfo = context.availableAttributes.find((attr) => attr.identifier === field)
  return attributeInfo?.dataType || 'string'
}

/**
 * Validate enhanced sort options
 */
export function validateEnhancedSortOptions(
  sortOptions: EnhancedSortOption[],
  availableAttributes: AttributeTypeInfo[],
): { valid: EnhancedSortOption[]; invalid: EnhancedSortOption[] } {
  const systemFields = ['created_at', 'updated_at', 'title', 'content']
  const attributeIdentifiers = availableAttributes.map((attr) => attr.identifier)
  const allValidFields = [...systemFields, ...attributeIdentifiers]

  const valid: EnhancedSortOption[] = []
  const invalid: EnhancedSortOption[] = []

  for (const sortOption of sortOptions) {
    if (allValidFields.includes(sortOption.field)) {
      valid.push(sortOption)
    } else {
      invalid.push(sortOption)
    }
  }

  return { valid, invalid }
}

/**
 * Get all available custom sort functions
 */
export function getCustomSortFunctions(dataType?: string): CustomSortFunction[] {
  return customSortStrategy.getAvailableCustomFunctions(dataType)
}

/**
 * Get a specific custom sort function by ID
 */
export function getCustomSortFunction(functionId: string): CustomSortFunction | undefined {
  return customSortStrategy.getCustomFunction(functionId)
}

/**
 * Search custom sort functions by query
 */
export function searchCustomSortFunctions(query: string): CustomSortFunction[] {
  return customSortStrategy.searchCustomFunctions(query)
}

/**
 * Get custom sort functions by tag
 */
export function getCustomSortFunctionsByTag(tag: string): CustomSortFunction[] {
  return customSortStrategy.getCustomFunctionsByTag(tag)
}

/**
 * Get usage statistics for custom sort functions
 */
export function getCustomSortFunctionStats(
  functionId?: string,
): CustomSortUsageStats | CustomSortUsageStats[] | undefined {
  return customSortStrategy.getCustomFunctionStats(functionId)
}

/**
 * Get custom sort function registry information
 */
export function getCustomSortRegistryInfo() {
  return customSortStrategy.getRegistryInfo()
}

/**
 * Register a new custom sort function
 */
export function registerCustomSortFunction(sortFunction: CustomSortFunction) {
  return customSortStrategy.getRegistry().register(sortFunction)
}

/**
 * Unregister a custom sort function
 */
export function unregisterCustomSortFunction(functionId: string): boolean {
  return customSortStrategy.getRegistry().unregister(functionId)
}

/**
 * Export all custom sort functions to JSON
 */
export function exportCustomSortFunctions(): string {
  return customSortStrategy.getRegistry().exportToJSON()
}

/**
 * Clear all custom sort function usage statistics
 */
export function clearCustomSortFunctionStats(): void {
  customSortStrategy.getRegistry().clearStats()
}
