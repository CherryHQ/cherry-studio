import {
  type FinishReason,
  InvalidResponseDataError,
  type LanguageModelUsage,
  type ModelMessage,
  stepCountIs
} from 'ai'

import { createExecutor } from '@cherrystudio/ai-core'
import type { StringKeys } from '@cherrystudio/ai-core/provider'
import { logAiFailure } from '@main/ai/errorReporting'
import { isAbortError } from '@main/utils/error'

import { ALL_MEDIA, routeToolResultMedia } from '../../messages/messageCapabilities'
import type { AppProviderSettingsMap } from '../../types'
import { getTerminalModelError } from '../../utils/retryError'
import { classifyAiSdkFailure } from './failureFacts'
import { logger, safeCall, wrapForwardedHook } from './loop/hookRunner'
import type { AgentLoopHooks, AgentLoopParams } from './loop/types'
import { composeHooks } from './params/composeHooks'

type AppProviderKey = StringKeys<AppProviderSettingsMap>

export type SingleStepTextParams<T extends AppProviderKey = AppProviderKey> = Pick<
  AgentLoopParams<T>,
  | 'providerId'
  | 'providerSettings'
  | 'modelId'
  | 'plugins'
  | 'wrapModel'
  | 'tools'
  | 'system'
  | 'options'
  | 'hookParts'
  | 'mediaCapabilities'
  | 'toolResultMediaCapabilities'
>

/** Run a single-step non-chat model request directly via `createExecutor`, bypassing `Agent` / `ToolLoopAgent`. */
export async function runSingleStepText<T extends AppProviderKey>(
  params: SingleStepTextParams<T>,
  input: { prompt: string } | { messages: ModelMessage[] },
  signal?: AbortSignal,
  mode: 'generate' | 'stream' = 'generate',
  /** Stream mode only: each text delta as it arrives, before the result resolves. */
  onTextDelta?: (delta: string) => void
): Promise<{ text: string; usage: LanguageModelUsage; finishReason: FinishReason; rawFinishReason?: string }> {
  const hooks: AgentLoopHooks = composeHooks(params.hookParts ?? [])
  try {
    await safeCall('onStart', hooks.onStart)
    signal?.throwIfAborted()

    const opts = params.options ?? {}
    const executor = await createExecutor<AppProviderSettingsMap, T>(
      params.providerId,
      params.providerSettings,
      params.plugins
    )
    const tools = params.tools
      ? Object.fromEntries(Object.entries(params.tools).map(([name, tool]) => [name, { ...tool, execute: undefined }]))
      : undefined
    const singleStep = {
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
      onStepFinish: wrapForwardedHook('onStepFinish', hooks.onStepFinish),
      output: opts.output,
      model: params.modelId,
      system: params.system,
      tools,
      maxRetries: params.wrapModel ? 0 : (opts.maxRetries ?? 0),
      stopWhen: stepCountIs(1)
    }

    const generateInput =
      'prompt' in input
        ? { prompt: input.prompt, ...(signal && { abortSignal: signal }) }
        : {
            // Same wire-media gate `Agent.stream()` applies: without it, structured tool-result
            // media (images/audio) rides as JSON/base64 or is rejected on OpenAI/Ollama.
            messages: routeToolResultMedia(
              input.messages,
              params.mediaCapabilities ?? ALL_MEDIA,
              params.toolResultMediaCapabilities ?? params.mediaCapabilities ?? ALL_MEDIA
            ),
            ...(signal && { abortSignal: signal })
          }

    const result = await (async () => {
      if (mode === 'generate') return executor.generateText({ ...singleStep, ...generateInput }, params.wrapModel)

      const stream = await executor.streamText(
        {
          ...singleStep,
          messages:
            'prompt' in generateInput ? [{ role: 'user', content: generateInput.prompt }] : generateInput.messages,
          ...(signal && { abortSignal: signal })
        },
        params.wrapModel
      )
      let finished = false
      for await (const part of stream.fullStream) {
        signal?.throwIfAborted()
        if (part.type === 'error') throw part.error
        if (part.type === 'abort') throw signal?.reason ?? new Error('Model check aborted')
        if (part.type === 'finish') finished = true
        if (part.type === 'text-delta') onTextDelta?.(part.text)
      }
      signal?.throwIfAborted()
      const [text, usage, finishReason, rawFinishReason] = await Promise.all([
        stream.text,
        stream.usage,
        stream.finishReason,
        stream.rawFinishReason
      ])
      if (!finished || !text.trim() || (finishReason !== 'stop' && finishReason !== 'length')) {
        throw new InvalidResponseDataError({ message: 'Invalid response from model check', data: undefined })
      }
      return { text, usage, finishReason, rawFinishReason }
    })()

    signal?.throwIfAborted()
    await safeCall('onFinish', hooks.onFinish)
    return {
      text: result.text,
      usage: result.usage,
      finishReason: result.finishReason,
      ...(result.rawFinishReason === undefined ? {} : { rawFinishReason: result.rawFinishReason })
    }
  } catch (err) {
    const isCancellation = signal?.aborted === true && (err === signal.reason || isAbortError(err))
    if (isCancellation) {
      await safeCall('onAbort', hooks.onAbort)
      throw err
    }

    logAiFailure(logger, 'agent generate error', err, 'agent.ai_sdk.generate', classifyAiSdkFailure(err))
    const terminalError = getTerminalModelError(err)
    if (hooks.onError) {
      try {
        await hooks.onError({
          error: terminalError instanceof Error ? terminalError : new Error(String(terminalError))
        })
      } catch (hookErr) {
        logAiFailure(logger, 'hooks.onError threw; rethrowing original', hookErr, 'agent.ai_sdk.hook', {
          source: 'application',
          kind: 'defect',
          reason: 'hook_failed',
          outcome: 'failed',
          runtime: 'ai-sdk'
        })
      }
    }
    throw terminalError
  }
}
