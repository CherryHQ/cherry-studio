import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type { ModelMessage, PrepareStepFunction, StepResult, ToolChoice, ToolSet } from 'ai'
import * as z from 'zod'

import {
  objectValues,
  REASONING_EFFORT,
  type ReasoningEffort,
  type ServiceTierRequestControl
} from '@cherrystudio/provider-registry'

export const DEFAULT_MAX_TOKENS = 8192

/** Selectable reasoning effort including the `'default'` sentinel meaning "send no reasoning params". */
export type ReasoningEffortOption = ReasoningEffort | 'default'

export const ReasoningEffortOptionSchema = z.enum(['default', ...objectValues(REASONING_EFFORT)])

/** AI SDK standard generation parameters shared across providers. */
const AiSdkParamsSchema = z.enum([
  'maxOutputTokens',
  'temperature',
  'topP',
  'topK',
  'presencePenalty',
  'frequencyPenalty',
  'stopSequences',
  'seed'
])

export type AiSdkParam = z.infer<typeof AiSdkParamsSchema>

export const isAiSdkParam = (param: string): param is AiSdkParam => AiSdkParamsSchema.safeParse(param).success

/** Sampling parameters a request asks for before model-capability gating. */
export interface SamplingSettings {
  temperature: number
  enableTemperature: boolean
  topP: number
  enableTopP: boolean
  maxTokens: number
  enableMaxTokens: boolean
}

/** Computed capability flags controlling provider-specific request option builders. */
export interface ProviderCapabilities {
  enableReasoning: boolean
  enableWebSearch: boolean
  enableGenerateImage: boolean
}

/** Protocol wire dialect of an endpoint. */
export type TokenDialect = 'anthropic' | 'openai' | 'google' | 'ollama'

/** Resolved service-tier control projected from the provider registry. */
export interface ResolvedServiceTierControl {
  readonly default: ServiceTierRequestControl['default']
  readonly options: ServiceTierRequestControl['options']
  readonly wire: ServiceTierRequestControl['wire']
}

/** Event emitted while retrying a model call. */
export type ModelRetryEvent =
  | {
      readonly state: 'retrying'
      readonly modelId: string
      readonly attempt: number
      readonly reason: string
      readonly retryFrom?: number
      readonly retryAt?: number
    }
  | { readonly state: 'settled' }

export interface ModelFailureFacts {
  source: 'application' | 'sdk' | 'provider' | 'tool' | 'environment'
  kind: 'defect' | 'reliability' | 'expected' | 'unknown'
  reason: string
  outcome: 'retrying' | 'recovered' | 'failed' | 'cancelled'
  runtime?: 'claude-code' | 'pi' | 'ai-sdk'
}

export type Serializable = string | number | boolean | null | Serializable[] | { [key: string]: Serializable }

export interface SerializedError {
  name: string | null
  message: string | null
  stack: string | null
  [key: string]: Serializable
}

export interface ErrorContext {
  error: Error
}

export interface ToolExecutionStartEvent {
  callId: string
  toolName: string
  input: unknown
  messages: ModelMessage[]
}

export type ToolExecutionEndEvent = ToolExecutionStartEvent & {
  durationMs: number
  toolOutput: { type: 'tool-result'; output: unknown } | { type: 'tool-error'; error: unknown }
}

export interface AgentLoopHooks {
  onStart?: () => Promise<void> | void
  prepareStep?: PrepareStepFunction
  onStepFinish?: (step: StepResult<ToolSet>) => Promise<void> | void
  onToolExecutionStart?: (event: ToolExecutionStartEvent) => Promise<void> | void
  onToolExecutionEnd?: (event: ToolExecutionEndEvent) => Promise<void> | void
  onFinish?: () => Promise<void> | void
  onAbort?: () => Promise<void> | void
  onError?: (ctx: ErrorContext) => Promise<'retry' | 'abort'> | 'retry' | 'abort'
}

/** Subset of step options portable across Desktop and Mobile single-step runners. */
export interface PortableStepOptions {
  maxOutputTokens?: number
  temperature?: number
  topP?: number
  topK?: number
  presencePenalty?: number
  frequencyPenalty?: number
  stopSequences?: string[]
  seed?: number
  maxRetries?: number
  timeout?: number | { totalMs?: number; stepMs?: number; chunkMs?: number }
  headers?: Record<string, string | undefined>
  toolChoice?: ToolChoice<ToolSet>
  activeTools?: string[]
  providerOptions?: ProviderOptions
  context?: unknown
}
