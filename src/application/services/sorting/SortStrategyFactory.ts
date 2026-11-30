import type { EnhancedSortOption, SortContext } from '@/domain/value-objects/SortStrategy.js'
import { type AdaptiveSortResult, buildOptimizedSort, createExecutionPlan } from './AdaptiveSortEngine.js'
import { type CachedSortOptions, type CachedSortResult, globalCachedSortEngine } from './CachedSortEngine.js'
import { getOptimizationRecommendation } from './SortComplexityAnalyzer.js'
import type { CacheStats } from './SortResultCache.js'

export * from './SortStrategyCore.js'

/**
 * Build optimized sort with performance analysis and adaptive strategy selection
 */
export function buildOptimizedSortFactory(
  sortOptions: EnhancedSortOption[],
  context: SortContext,
  options: {
    estimatedDataSize?: number
    performanceBudget?: 'interactive' | 'background' | 'batch'
    allowApproximateResults?: boolean
  } = {},
): AdaptiveSortResult {
  return buildOptimizedSort(sortOptions, context, options)
}

/**
 * Analyze sort complexity without executing the sort
 */
export function analyzeSortComplexity(
  sortOptions: EnhancedSortOption[],
  context: SortContext,
  estimatedDataSize: number = 1000,
) {
  return createExecutionPlan(sortOptions, context, estimatedDataSize)
}

/**
 * Get performance recommendations for sort operations
 */
export function getPerformanceRecommendations(
  sortOptions: EnhancedSortOption[],
  context: SortContext,
  estimatedDataSize: number = 1000,
): {
  complexity: 'low' | 'medium' | 'high' | 'extreme'
  recommendations: string[]
  estimatedCost: number
  cacheRecommended: boolean
} {
  const { metrics, hint } = getOptimizationRecommendation(sortOptions, context, estimatedDataSize)

  const recommendations: string[] = []

  if (metrics.overallComplexity === 'high' || metrics.overallComplexity === 'extreme') {
    recommendations.push('Consider implementing pagination for large result sets')
    recommendations.push('Enable result caching to avoid recomputation')
  }

  if (metrics.indexUtilization < 0.5) {
    recommendations.push('Add database indexes for frequently sorted fields')
  }

  if (metrics.computedFieldsCount > 3) {
    recommendations.push('Consider pre-computing complex sort criteria as materialized columns')
  }

  if (hint.indexSuggestion) {
    recommendations.push(hint.indexSuggestion)
  }

  return {
    complexity: metrics.overallComplexity,
    recommendations,
    estimatedCost: hint.estimatedCost,
    cacheRecommended: hint.cacheRecommended,
  }
}

/**
 * Build cached optimized sort with intelligent caching system
 */
export function buildCachedOptimizedSort(
  sortOptions: EnhancedSortOption[],
  context: SortContext,
  options: CachedSortOptions = {},
): CachedSortResult {
  return globalCachedSortEngine.buildOptimizedSort(sortOptions, context, options)
}

/**
 * Build multiple cached sorts with shared caching benefits
 */
export function buildMultipleCachedSorts(
  requests: Array<{
    sortOptions: EnhancedSortOption[]
    context: SortContext
    options?: CachedSortOptions
  }>,
): CachedSortResult[] {
  return globalCachedSortEngine.buildMultipleSorts(requests)
}

/**
 * Get sort caching statistics and performance insights
 */
export function getCacheStats(): CacheStats {
  return globalCachedSortEngine.getCacheStats()
}

/**
 * Get performance insights from cache usage patterns
 */
export function getCachePerformanceInsights(): {
  mostExpensiveQueries: Array<{ complexity: string; cost: number; count: number }>
  cacheEfficiency: { hitRate: number; recommendation: string }
  memoryUsage: { current: number; max: number; recommendation: string }
} {
  return globalCachedSortEngine.getPerformanceInsights()
}

/**
 * Prewarm cache with common sort patterns for a table
 */
export async function prewarmTableCache(
  tableId: string,
  context: SortContext,
  commonPatterns?: EnhancedSortOption[][],
): Promise<{
  cached: number
  skipped: number
  errors: number
}> {
  return globalCachedSortEngine.prewarmTableCache(tableId, context, commonPatterns)
}

/**
 * Invalidate cached entries for a specific table
 */
export function invalidateTableCache(tableId: string): number {
  return globalCachedSortEngine.invalidateTableCache(tableId)
}

/**
 * Clear all cached sort results (useful for testing or manual refresh)
 */
export function clearSortCache(): void {
  globalCachedSortEngine.clearCache()
}

/**
 * Clean up expired cache entries
 */
export function cleanupSortCache(): number {
  return globalCachedSortEngine.cleanupCache()
}
