import type { LanguageModel, Retryable } from 'ai-retry'

import {
  developerRoleRetry as createPortableDeveloperRoleRetry,
  type DeveloperRoleRetryOptions
} from '@cherrystudio/model-runtime/retry'

import { CLAUDE_CODE_RUNTIME_CONTEXT_PREFIX } from '../../../steerReminder'

export type { DeveloperRoleRetryOptions }

export function developerRoleRetry(maxRetries: number, options?: DeveloperRoleRetryOptions): Retryable<LanguageModel> {
  return createPortableDeveloperRoleRetry(maxRetries, {
    ...options,
    runtimeContextPrefix: options?.runtimeContextPrefix ?? CLAUDE_CODE_RUNTIME_CONTEXT_PREFIX
  })
}

export const responsesDeveloperRoleRetry: Retryable<LanguageModel> = developerRoleRetry(1, {
  labelClaudeCodeRuntimeContext: true
})
