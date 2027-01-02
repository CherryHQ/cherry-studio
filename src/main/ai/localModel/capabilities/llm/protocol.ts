import type { LanguageModelV3GenerateResult, LanguageModelV3StreamPart } from '@ai-sdk/provider'

import type { UtilityProcessMethod } from '@main/core/utilityProcess/types'
import type { LocalSessionInfo } from '@shared/ipc/schemas/localModel'

import type { RequestByEngine } from '../../engines/registry'

/** `code` of the error a generation fails with when the prompt does not fit the model's context. */
export const LLM_CONTEXT_OVERFLOW = 'context_overflow'
export const LLM_OFFLOAD_FAILED = 'offload_failed'
export const LLM_INCOMPATIBLE_RUNTIME = 'incompatible_runtime'

const INCOMPATIBLE_RUNTIME_DIAGNOSTIC_RE =
  /unknown (pre-tokenizer type|model architecture)(?::\s*['"]?([^'"\s,)]+)['"]?)?/i

export function extractIncompatibleRuntimeDetail(text: string): string | undefined {
  const match = INCOMPATIBLE_RUNTIME_DIAGNOSTIC_RE.exec(text)
  if (!match) return undefined
  const kind = match[1].toLowerCase() === 'pre-tokenizer type' ? 'pre-tokenizer' : 'architecture'
  return match[2] ? `${kind} '${match[2]}'` : kind
}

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
