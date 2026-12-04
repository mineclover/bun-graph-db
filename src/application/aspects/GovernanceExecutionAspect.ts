import type { ILogger } from '@/application/ports/ILogger.js'

export interface AspectInvocationContext {
  domain: string
  operation: string
  startedAt: number
  metadata?: Record<string, unknown>
}

export interface AspectExecutionRecord {
  domain: string
  operation: string
  status: 'ok' | 'error'
  durationMs: number
  timestamp: string
  errorCode?: string
  errorMessage?: string
  metadata?: Record<string, unknown>
}

export type AspectAdvice<TResult = unknown> = (
  ctx: AspectInvocationContext,
  next: () => Promise<TResult>,
) => Promise<TResult>

export interface GovernanceExecutionAspectOptions {
  logger?: ILogger
  maxAuditEntries?: number
  onRecord?: (record: AspectExecutionRecord) => void
  advices?: readonly AspectAdvice[]
}

export interface GovernanceOperationStats {
  count: number
  errors: number
  avgDurationMs: number
  maxDurationMs: number
}

/**
 * Onion-model Around-Advice composer: executes `advices` outer-to-inner around `terminal`.
 */
export function composeAspectAdvices<TResult>(
  advices: readonly AspectAdvice[],
  ctx: AspectInvocationContext,
  terminal: () => Promise<TResult>,
): Promise<TResult> {
  let chain = terminal
  for (let i = advices.length - 1; i >= 0; i -= 1) {
    const advice = advices[i]
    if (!advice) continue
    const next = chain
    chain = () => advice(ctx, next) as Promise<TResult>
  }
  return chain()
}

function extractErrorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.length > 0) return code
  }
  return undefined
}

/**
 * Core/Application-layer Around-Advice AOP managing cross-cutting schema precondition
 * (`before` advice), pluggable onion advices, bounded audit trail capture, timing
 * statistics, and uniform structured error telemetry — with zero external dependencies
 * and zero `node:*` imports.
 */
export class GovernanceExecutionAspect {
  private readonly maxAuditEntries: number
  private readonly auditTrail: AspectExecutionRecord[] = []
  private readonly advices: AspectAdvice[]

  constructor(private readonly options: GovernanceExecutionAspectOptions = {}) {
    this.maxAuditEntries = Math.max(10, options.maxAuditEntries ?? 200)
    this.advices = [...(options.advices ?? [])]
  }

  use(advice: AspectAdvice): void {
    this.advices.push(advice)
  }

  async execute<T>(
    domain: string,
    operation: string,
    fn: () => Promise<T>,
    options: {
      before?: () => Promise<unknown> | unknown
      metadata?: Record<string, unknown>
    } = {},
  ): Promise<T> {
    const ctx: AspectInvocationContext = {
      domain,
      operation,
      startedAt: Date.now(),
      ...(options.metadata ? { metadata: options.metadata } : {}),
    }

    const terminal = async (): Promise<T> => {
      if (options.before) {
        await options.before()
      }
      return await fn()
    }

    try {
      const result = await composeAspectAdvices(this.advices, ctx, terminal)
      this.record({
        domain,
        operation,
        status: 'ok',
        durationMs: Math.max(0, Date.now() - ctx.startedAt),
        timestamp: new Date().toISOString(),
        ...(options.metadata ? { metadata: options.metadata } : {}),
      })
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const code = extractErrorCode(error)
      this.record({
        domain,
        operation,
        status: 'error',
        durationMs: Math.max(0, Date.now() - ctx.startedAt),
        timestamp: new Date().toISOString(),
        ...(code ? { errorCode: code } : {}),
        errorMessage: message,
        ...(options.metadata ? { metadata: options.metadata } : {}),
      })
      this.options.logger?.warn('Governed operation failed', {
        domain,
        operation,
        ...(code ? { errorCode: code } : {}),
        error: message,
      })
      throw error
    }
  }

  private record(entry: AspectExecutionRecord): void {
    this.auditTrail.push(entry)
    if (this.auditTrail.length > this.maxAuditEntries) {
      this.auditTrail.splice(0, this.auditTrail.length - this.maxAuditEntries)
    }
    this.options.onRecord?.(entry)
  }

  getAuditTrail(filter?: {
    domain?: string
    operation?: string
    status?: 'ok' | 'error'
    limit?: number
  }): AspectExecutionRecord[] {
    let entries = this.auditTrail
    if (filter?.domain) {
      entries = entries.filter((e) => e.domain === filter.domain)
    }
    if (filter?.operation) {
      entries = entries.filter((e) => e.operation === filter.operation)
    }
    if (filter?.status) {
      entries = entries.filter((e) => e.status === filter.status)
    }
    if (filter?.limit !== undefined && filter.limit >= 0) {
      return entries.slice(-filter.limit)
    }
    return [...entries]
  }

  getOperationStats(): Record<string, GovernanceOperationStats> {
    const acc = new Map<
      string,
      { count: number; errors: number; totalDurationMs: number; maxDurationMs: number }
    >()
    for (const entry of this.auditTrail) {
      const key = `${entry.domain}.${entry.operation}`
      let bucket = acc.get(key)
      if (!bucket) {
        bucket = { count: 0, errors: 0, totalDurationMs: 0, maxDurationMs: 0 }
        acc.set(key, bucket)
      }
      bucket.count += 1
      if (entry.status === 'error') bucket.errors += 1
      bucket.totalDurationMs += entry.durationMs
      if (entry.durationMs > bucket.maxDurationMs) {
        bucket.maxDurationMs = entry.durationMs
      }
    }
    const stats: Record<string, GovernanceOperationStats> = {}
    for (const [key, bucket] of acc.entries()) {
      stats[key] = {
        count: bucket.count,
        errors: bucket.errors,
        avgDurationMs: bucket.count > 0 ? bucket.totalDurationMs / bucket.count : 0,
        maxDurationMs: bucket.maxDurationMs,
      }
    }
    return stats
  }

  clearAuditTrail(): void {
    this.auditTrail.length = 0
  }
}
