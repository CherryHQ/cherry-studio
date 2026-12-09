import { type ModelMessage, stepCountIs, type TextStreamPart, type ToolSet } from 'ai'

import { createExecutor } from '@cherrystudio/ai-core'
import type { StringKeys } from '@cherrystudio/ai-core/provider'
import { logAiFailure } from '@main/ai/errorReporting'
import { isAbortError } from '@main/utils/error'

import { ALL_MEDIA, routeToolResultMedia } from '../../messages/messageCapabilities'
import type { AppProviderSettingsMap } from '../../types'
import { getTerminalModelError } from '../../utils/retryError'
import { classifyAiSdkFailure, isMissingFinishReason, MissingFinishReasonError } from './failureFacts'
import { logger, safeCall, wrapForwardedHook } from './loop/hookRunner'
import type { AgentLoopHooks, AgentLoopParams } from './loop/types'
import { composeHooks } from './params/composeHooks'

type AppProviderKey = StringKeys<AppProviderSettingsMap>

export type SingleStepStreamParams<T extends AppProviderKey = AppProviderKey> = Pick<
  AgentLoopParams<T>,
  | 'providerId'
  | 'providerSettings'
  | 'modelId'
  | 'errorContext'
  | 'plugins'
  | 'wrapModel'
  | 'tools'
  | 'system'
  | 'options'
  | 'hookParts'
  | 'mediaCapabilities'
  | 'toolResultMediaCapabilities'
>

function normalizeStreamError(error: unknown, providerId: string, modelId: string): unknown {
  if (isMissingFinishReason(error)) {
    return new MissingFinishReasonError(error, providerId, modelId)
  }
  return error
}

/** Run a single-step streaming model request directly via `createExecutor`, exposing `fullStream` without `Agent`. */
export async function runSingleStepStream<T extends AppProviderKey>(
  params: SingleStepStreamParams<T>,
  input: { messages: ModelMessage[] },
  signal?: AbortSignal
): Promise<{ fullStream: AsyncIterable<TextStreamPart<ToolSet>> }> {
  const hooks: AgentLoopHooks = composeHooks(params.hookParts ?? [])
  let errorHandled = false

  const handleFailure = async (err: unknown): Promise<unknown> => {
    const streamError = normalizeStreamError(
      getTerminalModelError(err),
      params.errorContext?.providerId ?? params.providerId,
      params.errorContext?.modelId ?? params.modelId
    )
    if (!errorHandled) {
      errorHandled = true
      logAiFailure(logger, 'singleStepStream error', streamError, 'agent.ai_sdk.stream', classifyAiSdkFailure(err))
      if (hooks.onError) {
        try {
          await hooks.onError({
            error: streamError instanceof Error ? streamError : new Error(String(streamError))
          })
        } catch (hookErr) {
          logAiFailure(logger, 'hooks.onError threw; continuing failure path', hookErr, 'agent.ai_sdk.hook', {
            source: 'application',
            kind: 'defect',
            reason: 'hook_failed',
            outcome: 'failed',
            runtime: 'ai-sdk'
          })
        }
      }
    }
    return streamError
  }

  let rawStream: AsyncIterable<TextStreamPart<ToolSet>>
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
    const messages = routeToolResultMedia(
      input.messages,
      params.mediaCapabilities ?? ALL_MEDIA,
      params.toolResultMediaCapabilities ?? params.mediaCapabilities ?? ALL_MEDIA
    )

    const result = await executor.streamText(
      {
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
        stopWhen: stepCountIs(1),
        messages,
        ...(signal && { abortSignal: signal })
      },
      params.wrapModel
    )
    rawStream = result.fullStream as AsyncIterable<TextStreamPart<ToolSet>>
  } catch (err) {
    const isCancellation = signal?.aborted === true && (err === signal.reason || isAbortError(err))
    if (isCancellation) {
      await safeCall('onAbort', hooks.onAbort)
      throw err
    }
    throw await handleFailure(err)
  }

  async function* wrappedStream(): AsyncIterable<TextStreamPart<ToolSet>> {
    let sawFinish = false
    let sawError = false
    let sawAbort = false
    try {
      for await (const part of rawStream) {
        if (part.type === 'error') {
          sawError = true
          const terminalError = await handleFailure(part.error)
          yield { ...part, error: terminalError }
          continue
        }
        if (part.type === 'abort') sawAbort = true
        else if (part.type === 'finish') sawFinish = true
        yield part
      }
      if (signal?.aborted || sawAbort) {
        await safeCall('onAbort', hooks.onAbort)
      } else if (sawFinish && !sawError) {
        await safeCall('onFinish', hooks.onFinish)
      }
    } catch (err) {
      const isCancellation = signal?.aborted === true && (err === signal.reason || isAbortError(err))
      if (isCancellation) {
        await safeCall('onAbort', hooks.onAbort)
        throw err
      }
      throw await handleFailure(err)
    }
  }

  return { fullStream: wrappedStream() }
}
