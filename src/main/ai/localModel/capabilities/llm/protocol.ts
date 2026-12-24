import type { LanguageModelV3GenerateResult, LanguageModelV3StreamPart } from '@ai-sdk/provider'

import type { UtilityProcessMethod } from '@main/core/utilityProcess/types'

import type { RequestByEngine } from '../../engines/registry'

/** `code` of the error a generation fails with when the prompt does not fit the model's context. */
export const LLM_CONTEXT_OVERFLOW = 'context_overflow'

export type LlmWorkerGenerateEvent =
  | LanguageModelV3StreamPart
  | { type: 'session_lost' }
  | { type: 'context_info'; effectiveContextSize: number }

export type LlmGenerationRequest = RequestByEngine[keyof RequestByEngine]

export type LlmInferenceContract = {
  methods: {
    load: UtilityProcessMethod<LlmGenerationRequest, void>
    generate: UtilityProcessMethod<LlmGenerationRequest, LanguageModelV3GenerateResult, LlmWorkerGenerateEvent>
  }
}

export interface LlmInitData {
  appPath: string
}
