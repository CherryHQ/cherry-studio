import {
  type FinishReason,
  type LanguageModelUsage,
  type ModelMessage,
  stepCountIs,
  type TextStreamPart,
  type ToolSet
} from 'ai'

import type { RuntimeLogger } from '../host'
import type { WrapLanguageModel } from '../retry/createRetryableWrap'
import type { AgentLoopHooks, PortableStepOptions } from '../types/aiSdk'
import type { MediaCapabilities } from './messageCapabilities'

export interface SingleStepExecutorStreamResult {
  readonly fullStream: AsyncIterable<TextStreamPart<ToolSet>>
  readonly text: PromiseLike<string>
  readonly usage: PromiseLike<LanguageModelUsage>
  readonly finishReason: PromiseLike<FinishReason>
  readonly rawFinishReason?: PromiseLike<string | undefined>
}

export interface SingleStepExecutorGenerateResult {
  readonly text: string
  readonly usage: LanguageModelUsage
  readonly finishReason: FinishReason
  readonly rawFinishReason?: string
}

export interface SingleStepExecutor {
  streamText(options: Record<string, any>, wrapModel?: any): Promise<SingleStepExecutorStreamResult>
  generateText?(options: Record<string, any>, wrapModel?: any): Promise<SingleStepExecutorGenerateResult>
}

export interface SingleStepFailureReport {
  readonly message: string
  readonly error: unknown
  readonly rawError?: unknown
  readonly operation: string
  readonly hookFailed?: boolean
}

export interface SingleStepRunnerHost {
  readonly createExecutor: () => Promise<SingleStepExecutor>
  readonly transformMessages?: (messages: ModelMessage[]) => Promise<ModelMessage[]> | ModelMessage[]
  readonly logger?: RuntimeLogger
  readonly reportFailure?: (report: SingleStepFailureReport) => void
}

export interface PortableSingleStepOptions extends PortableStepOptions {
  readonly telemetry?: unknown
  readonly download?: unknown
  readonly output?: unknown
}

export interface PortableSingleStepBaseParams {
  readonly providerId: string
  readonly modelId: string
  readonly wrapModel?: WrapLanguageModel
  readonly tools?: ToolSet
  readonly system?: string
  readonly options?: PortableSingleStepOptions
  readonly hookParts?: ReadonlyArray<Partial<AgentLoopHooks>>
  readonly mediaCapabilities?: MediaCapabilities
  readonly toolResultMediaCapabilities?: MediaCapabilities
}

export function stripToolExecuteHandlers(tools: ToolSet | undefined): ToolSet | undefined {
  if (!tools) return undefined
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, { ...tool, execute: undefined }]))
}

export function buildSingleStepBaseCallOptions(
  params: PortableSingleStepBaseParams,
  onStepFinish: AgentLoopHooks['onStepFinish']
): Record<string, unknown> {
  const opts = params.options ?? {}
  return {
    toolChoice: opts.toolChoice,
    activeTools: opts.activeTools,
    maxOutputTokens: opts.maxOutputTokens,
    temperature: opts.temperature,
    topP: opts.topP,
    topK: opts.topK,
    presencePenalty: opts.presencePenalty,
    frequencyPenalty: opts.frequencyPenalty,
    stopSequences: opts.stopSequences,
    seed: opts.seed,
    timeout: opts.timeout,
    headers: opts.headers,
    providerOptions: opts.providerOptions,
    experimental_telemetry: opts.telemetry,
    experimental_context: opts.context,
    experimental_download: opts.download,
    onStepFinish,
    output: opts.output,
    model: params.modelId,
    system: params.system,
    tools: stripToolExecuteHandlers(params.tools),
    maxRetries: params.wrapModel ? 0 : (opts.maxRetries ?? 0),
    stopWhen: stepCountIs(1)
  }
}

export function isSingleStepCancellation(
  error: unknown,
  signal?: AbortSignal,
  isAbortFn?: (err: unknown) => boolean
): boolean {
  if (signal?.aborted !== true) return false
  if (error === signal.reason) return true
  if (isAbortFn?.(error)) return true
  return !!(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError')
}

export async function invokeSingleStepOnErrorHook(
  hooks: AgentLoopHooks,
  error: unknown,
  onHookFailure?: (hookErr: unknown) => void
): Promise<void> {
  if (!hooks.onError) return
  try {
    await hooks.onError({
      error: error instanceof Error ? error : new Error(String(error))
    })
  } catch (hookErr) {
    onHookFailure?.(hookErr)
  }
}
