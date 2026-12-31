import type { LanguageModel, Retryable } from 'ai-retry'

import { outputTokenRetry as createPortableOutputTokenRetry } from '@cherrystudio/model-runtime/retry'
import { resolveDeepSeekOutputBudget } from '@main/ai/provider/deepseekOutputBudget'

export function outputTokenRetry(maxRetries: number): Retryable<LanguageModel> {
  return createPortableOutputTokenRetry(maxRetries, {
    resolveProviderCeiling: resolveDeepSeekOutputBudget
  })
}
