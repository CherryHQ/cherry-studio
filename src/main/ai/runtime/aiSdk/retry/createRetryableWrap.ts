import {
  createRetryableWrap as createPortableRetryableWrap,
  type CreateRetryableWrapOptions as PortableCreateRetryableWrapOptions,
  type FallbackCallOptions,
  type FallbackResolver,
  type RetryFallback,
  type WrapLanguageModel
} from '@cherrystudio/model-runtime/retry'
import { loggerService } from '@logger'

import { chatTokenFieldRetry } from './chatTokenFieldRetry'
import { responsesDeveloperRoleRetry } from './responsesDeveloperRoleRetry'
import type { RetryPolicy } from './retryPolicy'

const logger = loggerService.withContext('ModelRetry')

export type { FallbackCallOptions, FallbackResolver, RetryFallback, WrapLanguageModel }

export type CreateRetryableWrapOptions = Omit<PortableCreateRetryableWrapOptions, 'retryPolicy'> & {
  retryPolicy: RetryPolicy
}

export function createRetryableWrap(options: CreateRetryableWrapOptions): WrapLanguageModel | undefined {
  return createPortableRetryableWrap({
    ...options,
    logger,
    chatTokenFieldRetryRule: chatTokenFieldRetry,
    responsesDeveloperRoleRetryRule: responsesDeveloperRoleRetry,
    onFailureLog: (failure, meta) => logger.error('model call failed after retries', failure, meta)
  })
}
