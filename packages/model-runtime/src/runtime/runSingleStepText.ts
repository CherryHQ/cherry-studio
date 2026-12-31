import { type FinishReason, InvalidResponseDataError, type LanguageModelUsage, type ModelMessage } from 'ai'

import { getTerminalModelError } from '../errors/retryError'
import type { AgentLoopHooks } from '../types/aiSdk'
import { composeHooks } from './composeHooks'
import { createHookRunner } from './hookRunner'
import { ALL_MEDIA, routeToolResultMedia } from './messageCapabilities'
import {
  buildSingleStepBaseCallOptions,
  invokeSingleStepOnErrorHook,
  isSingleStepCancellation,
  type PortableSingleStepBaseParams,
  type SingleStepRunnerHost
} from './singleStepShared'

export type PortableSingleStepTextParams = PortableSingleStepBaseParams

/** Run a single-step non-chat model request directly via an injected executor. */
export async function runPortableSingleStepText(
  params: PortableSingleStepTextParams,
  input: { prompt: string } | { messages: ModelMessage[] },
  host: SingleStepRunnerHost,
  signal?: AbortSignal,
  mode: 'generate' | 'stream' = 'generate',
  onTextDelta?: (delta: string) => void
): Promise<{ text: string; usage: LanguageModelUsage; finishReason: FinishReason; rawFinishReason?: string }> {
  const { safeCall, wrapForwardedHook } = createHookRunner({ logger: host.logger })
  const hooks: AgentLoopHooks = composeHooks(params.hookParts ?? [], host.logger)
  try {
    await safeCall('onStart', hooks.onStart)
    signal?.throwIfAborted()

    const executor = await host.createExecutor()
    const singleStep = buildSingleStepBaseCallOptions(params, wrapForwardedHook('onStepFinish', hooks.onStepFinish))

    const routedMessages =
      'prompt' in input
        ? undefined
        : routeToolResultMedia(
            input.messages,
            params.mediaCapabilities ?? ALL_MEDIA,
            params.toolResultMediaCapabilities ?? params.mediaCapabilities ?? ALL_MEDIA
          )
    const finalMessages =
      routedMessages && host.transformMessages ? await host.transformMessages(routedMessages) : routedMessages
    const generateInput =
      'prompt' in input
        ? { prompt: input.prompt, ...(signal && { abortSignal: signal }) }
        : {
            messages: finalMessages!,
            ...(signal && { abortSignal: signal })
          }

    const result = await (async () => {
      if (mode === 'generate') {
        if (!executor.generateText) {
          throw new Error('Injected executor does not implement generateText')
        }
        return executor.generateText({ ...singleStep, ...generateInput }, params.wrapModel)
      }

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
    if (isSingleStepCancellation(err, signal)) {
      await safeCall('onAbort', hooks.onAbort)
      throw err
    }

    host.reportFailure?.({
      message: 'agent generate error',
      error: err,
      operation: 'agent.ai_sdk.generate'
    })
    const terminalError = getTerminalModelError(err)
    await invokeSingleStepOnErrorHook(hooks, terminalError, (hookErr) => {
      host.reportFailure?.({
        message: 'hooks.onError threw; rethrowing original',
        error: hookErr,
        operation: 'agent.ai_sdk.hook',
        hookFailed: true
      })
    })
    throw terminalError
  }
}
