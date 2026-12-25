import type { JSONSchema7 } from '@ai-sdk/provider'

import type { UtilityProcessMethod } from '@main/core/utilityProcess/types'

import type { ChatModelRuntime } from '../../runtime/modelRuntime'

/** `code` of the error a generation fails with when the prompt does not fit the model's context. */
export const LLM_CONTEXT_OVERFLOW = 'context_overflow'
export const LLM_OFFLOAD_FAILED = 'offload_failed'

export interface LlmToolCall {
  name: string
  params: unknown
}

export interface LlmTool {
  name: string
  description?: string
  parameters: JSONSchema7
}

export type LlmUserPart = { type: 'text'; text: string } | { type: 'file'; mediaType: string; base64: string }

/** A conversation turn, converted from the AI SDK prompt for the inference worker. */
export type LlmChatMessage =
  | { role: 'system'; text: string }
  | { role: 'user'; text: string; parts?: LlmUserPart[] }
  | { role: 'assistant'; text: string; reasoning?: string; toolCalls?: Array<LlmToolCall & { result: unknown }> }

export interface LlmGenerateInput {
  messages: LlmChatMessage[]
  tools?: LlmTool[]
  thinking: boolean
  utilityTask?: boolean
  maxOutputTokens?: number
  sampling?: Partial<ChatModelRuntime['sampling']>
}

export type LlmGenerateEvent = { type: 'text' | 'reasoning'; delta: string }
export interface LlmLoadPlan {
  backend: 'cpu' | 'metal' | 'cuda' | 'vulkan'
  slots: number
  cuda?: { runtimeDir: string; plugin: string }
}
export type PrepareLlmLoad = () => Promise<LlmLoadPlan>
export type LlmContextInfo = {
  type: 'context_info'
  effectiveContextSize?: number
  backend: LlmLoadPlan['backend']
  slots: number
  gpuLayers?: number
}
export type LlmWorkerGenerateEvent = LlmGenerateEvent | LlmContextInfo | { type: 'prefill'; percent: number }

export interface LlmGenerateResult {
  finishReason: 'stop' | 'length' | 'tool-calls' | 'other'
  toolCalls?: LlmToolCall[]
  usage: { inputTokens: number; outputTokens: number }
  /** Actual per-request context reported by the runtime. */
  effectiveContextSize?: number
}

interface GenerationRequest extends LlmGenerateInput {
  modelPath: string
  runtime: ChatModelRuntime
  maxInputTokens?: number
}

export interface MlxGenerationRequest extends GenerationRequest {
  engine: 'mlx'
  bindingPath: string
}

export interface LlamaServerGenerationRequest extends GenerationRequest {
  engine: 'llama-server'
  executable: string
  projector?: string
  imageMinTokens?: number
  ffmpegDir?: string
}

export type LlmGenerationRequest =
  | MlxGenerationRequest
  | LlamaServerGenerationRequest
  | (GenerationRequest & { engine: 'node-llama-cpp' })

export type LlmInferenceContract = {
  methods: {
    generate: UtilityProcessMethod<LlmGenerationRequest, LlmGenerateResult, LlmWorkerGenerateEvent>
  }
}

export interface LlmInitData {
  appPath: string
  /** Directory holding the node-llama-cpp `<platform>/llama-addon.node` folders. */
  binsDir: string
}
