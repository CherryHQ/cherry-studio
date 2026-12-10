import type { ModelMessage, TextStreamPart, ToolSet } from 'ai'

import { isMissingFinishReason, MissingFinishReasonError } from '../errors/failureFacts'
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

export interface PortableSingleStepStreamParams extends PortableSingleStepBaseParams {
  readonly errorContext?: { readonly providerId: string; readonly modelId: string }
}

function normalizeStreamError(error: unknown, providerId: string, modelId: string): unknown {
  if (isMissingFinishReason(error)) {
    return new MissingFinishReasonError(error, providerId, modelId)
  }
  return error
}

/** Run a single-step streaming model request directly via an injected executor. */
export async function runPortableSingleStepStream(
  params: PortableSingleStepStreamParams,
  input: { messages: ModelMessage[] },
  host: SingleStepRunnerHost,
  signal?: AbortSignal
): Promise<{ fullStream: AsyncIterable<TextStreamPart<ToolSet>> }> {
  const { safeCall, wrapForwardedHook } = createHookRunner({ logger: host.logger })
  const hooks: AgentLoopHooks = composeHooks(params.hookParts ?? [], host.logger)
  let errorHandled = false

  const handleFailure = async (err: unknown): Promise<unknown> => {
    const streamError = normalizeStreamError(
      getTerminalModelError(err),
      params.errorContext?.providerId ?? params.providerId,
      params.errorContext?.modelId ?? params.modelId
    )
    if (!errorHandled) {
      errorHandled = true
      host.reportFailure?.({
        message: 'singleStepStream error',
        error: streamError,
        rawError: err,
        operation: 'agent.ai_sdk.stream'
      })
      await invokeSingleStepOnErrorHook(hooks, streamError, (hookErr) => {
        host.reportFailure?.({
          message: 'hooks.onError threw; continuing failure path',
          error: hookErr,
          operation: 'agent.ai_sdk.hook',
          hookFailed: true
        })
      })
    }
    return streamError
  }

  let rawStream: AsyncIterable<TextStreamPart<ToolSet>>
  try {
    await safeCall('onStart', hooks.onStart)
    signal?.throwIfAborted()

    const executor = await host.createExecutor()
    const messages = routeToolResultMedia(
      input.messages,
      params.mediaCapabilities ?? ALL_MEDIA,
      params.toolResultMediaCapabilities ?? params.mediaCapabilities ?? ALL_MEDIA
    )

    const result = await executor.streamText(
      {
        ...buildSingleStepBaseCallOptions(params, wrapForwardedHook('onStepFinish', hooks.onStepFinish)),
        messages,
        ...(signal && { abortSignal: signal })
      },
      params.wrapModel
    )
    rawStream = result.fullStream
  } catch (err) {
    if (isSingleStepCancellation(err, signal)) {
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
      if (isSingleStepCancellation(err, signal)) {
        await safeCall('onAbort', hooks.onAbort)
        throw err
      }
      throw await handleFailure(err)
    }
  }

  return { fullStream: wrappedStream() }
}
