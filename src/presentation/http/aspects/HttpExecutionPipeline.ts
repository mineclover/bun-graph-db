import type { ILogger } from '@/application/ports/ILogger.js'
import { isRestReadOnlyOperation } from '@/core/contracts/RestRouteContract.js'
import { BaseException } from '@/shared/exceptions/DomainException.js'
import { createBunControllerContext, type HttpControllerHandler } from '../adapters/BunControllerAdapter.js'
import { sendHandleError } from '../utils/responseHelpers.js'

export interface HttpExecutionTelemetry {
  method: string
  path: string
  status: number
  durationMs: number
  isMutation: boolean
}

export interface HttpExecutionHooks {
  onMutationSuccess?: (telemetry: HttpExecutionTelemetry) => void | Promise<void>
  onRequestCompleted?: (telemetry: HttpExecutionTelemetry) => void | Promise<void>
}

export interface HttpRouteExecutionOptions {
  logger?: ILogger
  hooks?: HttpExecutionHooks
}

/**
 * Around-advice execution pipeline for REST controller handlers:
 * adapts the Web Request/Response contract, guarantees unified Domain/BaseException
 * error mapping on unexpected throws, and emits post-execution mutation telemetry.
 */
export async function executeHttpController(
  request: Request,
  handler: HttpControllerHandler,
  params: Record<string, string>,
  logger: ILogger,
  hooks?: HttpExecutionHooks,
): Promise<Response> {
  const startedAt = Date.now()
  const pathname = new URL(request.url).pathname
  const context = await createBunControllerContext(request, params)

  try {
    await handler(context.request, context.response)
  } catch (error) {
    sendHandleError(context.response, logger, error, `${request.method} ${pathname}`)
  }

  const response = context.toResponse()
  const isMutation = !isRestReadOnlyOperation(request.method, pathname)
  const telemetry: HttpExecutionTelemetry = {
    method: request.method,
    path: pathname,
    status: response.status,
    durationMs: Math.max(0, Date.now() - startedAt),
    isMutation,
  }

  if (isMutation && response.status >= 200 && response.status < 300 && hooks?.onMutationSuccess) {
    try {
      await hooks.onMutationSuccess(telemetry)
    } catch (error) {
      logger.warn('HTTP post-mutation hook failed', {
        path: pathname,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (hooks?.onRequestCompleted) {
    try {
      await hooks.onRequestCompleted(telemetry)
    } catch (error) {
      logger.warn('HTTP telemetry hook failed', {
        path: pathname,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return response
}

function createUnifiedRouteErrorResponse(
  error: unknown,
  logger: ILogger | undefined,
  operation: string,
): Response {
  logger?.error(`${operation} error:`, {
    error: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  })

  if (error instanceof BaseException) {
    const context = error.context
    const rawValidationErrors = context?.validationErrors
    const errors =
      Array.isArray(rawValidationErrors) && rawValidationErrors.length > 0
        ? rawValidationErrors
        : [{ message: error.message, code: error.code }]
    return new Response(
      JSON.stringify({
        success: false,
        error: error.message,
        code: error.code,
        details: context,
        errors,
      }),
      {
        status: error.statusCode,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      },
    )
  }

  return new Response(
    JSON.stringify({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }),
    {
      status: 500,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    },
  )
}

/**
 * Around-advice execution pipeline for direct Web Fetch route handlers (`(request, url) => Response | null`):
 * guards throws with unified `BaseException` JSON serialization and emits mutation/completion telemetry hooks
 * identically to REST controllers.
 */
export async function executeHttpRoute(
  request: Request,
  handler: (request: Request, url: URL) => Promise<Response | null>,
  options?: HttpRouteExecutionOptions,
): Promise<Response | null> {
  const startedAt = Date.now()
  const url = new URL(request.url)
  const pathname = url.pathname

  let response: Response | null
  try {
    response = await handler(request, url)
  } catch (error) {
    response = createUnifiedRouteErrorResponse(
      error,
      options?.logger,
      `${request.method} ${pathname}`,
    )
  }

  if (!response) {
    return null
  }

  const isMutation = !isRestReadOnlyOperation(request.method, pathname)
  const telemetry: HttpExecutionTelemetry = {
    method: request.method,
    path: pathname,
    status: response.status,
    durationMs: Math.max(0, Date.now() - startedAt),
    isMutation,
  }

  if (
    isMutation &&
    response.status >= 200 &&
    response.status < 300 &&
    options?.hooks?.onMutationSuccess
  ) {
    try {
      await options.hooks.onMutationSuccess(telemetry)
    } catch (error) {
      options.logger?.warn('HTTP post-mutation hook failed', {
        path: pathname,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (options?.hooks?.onRequestCompleted) {
    try {
      await options.hooks.onRequestCompleted(telemetry)
    } catch (error) {
      options.logger?.warn('HTTP telemetry hook failed', {
        path: pathname,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  return response
}
