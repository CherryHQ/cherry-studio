import { APICallError, type LanguageModelMiddleware } from 'ai'

import { definePlugin } from '@cherrystudio/ai-core'
import { isContextOverflowError } from '@cherrystudio/model-runtime/errors'
import { createProviderErrorBoundaryMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { getSafeProviderErrorMessage, ProviderContextOverflowError } from '@shared/ai/providerError'

export function normalizeProviderError(error: unknown): unknown {
  if (error instanceof ProviderContextOverflowError || !isContextOverflowError(error)) return error

  const apiError = APICallError.isInstance(error) ? error : undefined
  const payload = typeof error === 'object' && error ? (error as Record<string, unknown>) : undefined
  const statusCode = apiError
    ? apiError.statusCode
    : typeof payload?.status === 'number'
      ? payload.status
      : typeof payload?.statusCode === 'number'
        ? payload.statusCode
        : undefined
  const message = apiError
    ? apiError.message
    : getSafeProviderErrorMessage({ data: error, message: error }) || 'Context length exceeded'
  return new ProviderContextOverflowError({
    ...apiError,
    message,
    statusCode,
    url: apiError?.url ?? '',
    requestBodyValues: apiError?.requestBodyValues,
    cause: apiError?.cause,
    isRetryable: false
  })
}

export const providerErrorBoundaryMiddleware: LanguageModelMiddleware =
  createProviderErrorBoundaryMiddleware(normalizeProviderError)

export const providerErrorBoundaryPlugin = definePlugin({
  name: 'provider-error-boundary',
  configureContext: (context) => {
    context.middlewares ??= []
    context.middlewares.push(providerErrorBoundaryMiddleware)
  }
})
