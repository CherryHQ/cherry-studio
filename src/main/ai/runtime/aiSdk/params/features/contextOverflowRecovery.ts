import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'

import { createOverflowRecoveryMiddleware as createPortableOverflowRecoveryMiddleware } from '@cherrystudio/model-runtime/middlewares'
import { ProviderContextOverflowError } from '@shared/ai/providerError'

export function createOverflowRecoveryMiddleware(
  compact: (prompt: LanguageModelV3Prompt, signal?: AbortSignal) => Promise<LanguageModelV3Prompt | undefined>
): LanguageModelMiddleware {
  return createPortableOverflowRecoveryMiddleware({
    compact,
    isOverflowError: (error) => error instanceof ProviderContextOverflowError
  })
}
