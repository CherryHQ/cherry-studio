import type { LanguageModelV3GenerateResult, LanguageModelV3StreamPart } from '@ai-sdk/provider'

import type { UtilityProcessMethod } from '@main/core/utilityProcess/types'
import type { LocalSessionInfo } from '@shared/ipc/schemas/localModel'

import type { RequestByEngine } from '../../engines/registry'

/** `code` of the error a generation fails with when the prompt does not fit the model's context. */
export const LLM_CONTEXT_OVERFLOW = 'context_overflow'
export const LLM_OFFLOAD_FAILED = 'offload_failed'

export type LlmWorkerGenerateEvent =
  | LanguageModelV3StreamPart
  | { type: 'prefill'; percent: number }
  | { type: 'session_lost' }
  | { type: 'session_info'; session: LocalSessionInfo }

export interface LlmLoadPlan {
  backend: 'cpu' | 'metal' | 'cuda' | 'vulkan'
  slots: number
  fitTargetMiB?: number
  cuda?: { runtimeDir: string; plugin: string }
}

export type LlmGenerationRequest = RequestByEngine[keyof RequestByEngine]

export type LlmInferenceContract = {
  methods: {
    load: UtilityProcessMethod<LlmGenerationRequest, LocalSessionInfo>
    generate: UtilityProcessMethod<LlmGenerationRequest, LanguageModelV3GenerateResult, LlmWorkerGenerateEvent>
  }
}

export interface LlmInitData {
  appPath: string
}
