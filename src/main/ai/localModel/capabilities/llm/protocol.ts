import type { JSONSchema7 } from '@ai-sdk/provider'

import type { UtilityProcessMethod } from '@main/core/utilityProcess/types'

import type { ChatModelRuntime } from '../../runtime/modelRuntime'

/** `code` of the error a generation fails with when the prompt does not fit the model's context. */
export const LLM_CONTEXT_OVERFLOW = 'context_overflow'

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
  | { role: 'assistant'; text: string; toolCalls?: Array<LlmToolCall & { result: unknown }> }

export interface LlmGenerateInput {
  messages: LlmChatMessage[]
  tools?: LlmTool[]
  requireTool?: boolean
  thinking: boolean
  maxOutputTokens?: number
  stopSequences?: string[]
  sampling?: Partial<ChatModelRuntime['sampling']> & { frequencyPenalty?: number; seed?: number; minP?: number }
}

export type LlmGenerateEvent = { type: 'text' | 'reasoning'; delta: string }
export type LlmWorkerGenerateEvent =
  | { type: 'session_lost' }
  | LlmGenerateEvent
  | { type: 'context_info'; effectiveContextSize: number }

export interface LlmGenerateResult {
  finishReason: 'stop' | 'length' | 'tool-calls' | 'other'
  toolCalls?: LlmToolCall[]
  usage: { inputTokens: number; outputTokens: number }
  /** Actual allocated context window when `node-llama-cpp` shrinks it to fit memory. */
  effectiveContextSize?: number
}

export interface GenerationRequest extends LlmGenerateInput {
  releaseId: string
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
  ffmpegDir?: string
}

export interface RyzenGenerationRequest extends GenerationRequest {
  engine: 'ryzen-hybrid-bridge'
  template: 'qwen3.5'
  runtimePath: string
  runtimeHash: string
  xclbin?: string
  tempDir: string
}

export type LlmGenerationRequest =
  | RyzenGenerationRequest
  | MlxGenerationRequest
  | LlamaServerGenerationRequest
  | (GenerationRequest & { engine: 'node-llama-cpp' })

export type LlmInferenceContract = {
  methods: {
    load: UtilityProcessMethod<LlmGenerationRequest, void>
    generate: UtilityProcessMethod<LlmGenerationRequest, LlmGenerateResult, LlmWorkerGenerateEvent>
  }
}

export interface LlmInitData {
  backend: false | 'metal' | 'cuda' | 'vulkan'
  appPath: string
  /** Directory holding the node-llama-cpp `<platform>/llama-addon.node` folders. */
  binsDir: string
}
