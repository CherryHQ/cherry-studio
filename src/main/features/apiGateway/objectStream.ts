import { randomUUID } from 'node:crypto'

import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import type { ObjectTransportResponse, ObjectTransports } from '@earendil-works/pi-ai'
import { APICallError } from 'ai'

import { application } from '@application'
import { loggerService } from '@logger'
import { isRoutedAnswerChunk, routedIdleTimeoutError, type RoutingAttempt } from '@main/ai/routing'
import { isPreOutputTransportRetryable } from '@main/ai/runtime/aiSdk'
import type { StreamListener } from '@main/ai/streamManager'
import type { InProcessUsageContext } from '@main/ai/types'
import { getTerminalModelError } from '@main/ai/utils/retryError'
import { serializeError } from '@main/ai/utils/serializeError'
import { RetryPartDataSchema } from '@shared/data/types/uiParts'

import { type IStreamAdapter, StreamAdapterFactory, type StreamAdapterOptions } from './adapters'
import { objectGatewayError } from './errors'
import type { AgentGatewayContext, GatewayIncoming, MessageConfig } from './gatewayRequest'
import { gatewayPromptOptions, prepareGatewayMessage } from './prepareGatewayMessage'
import { AttemptSwitchError, runRoutedAttempts } from './routedGateway'
import { isStartupCommitChunk, requiresSemanticFrames, streamInterruptedError } from './streamLifecycle'

const logger = loggerService.withContext('GatewayObjectStream')

type ObjectMessageConfig = MessageConfig & { timeoutMs?: number }

type ObjectItem<T> = { kind: 'event'; event: T } | { kind: 'error'; error: unknown }

export function createGatewayObjectTransports(config: {
  agentContext: AgentGatewayContext
  requestHeaders?: Headers
}): Required<ObjectTransports> {
  return {
    'anthropic-messages': async (params, options) => {
      const response = await processObjectMessage(
        { ...config, params, ...options, inputFormat: 'anthropic', outputFormat: 'anthropic' },
        (input) => StreamAdapterFactory.createAdapter('anthropic', input)
      )
      return {
        ...response,
        events: mapEvents(response.events, (event) =>
          event.type === 'message_delta'
            ? {
                ...event,
                delta: { ...event.delta, container: null },
                usage: { ...event.usage, output_tokens_details: event.usage.output_tokens_details ?? null }
              }
            : event.type === 'message_start'
              ? {
                  ...event,
                  message: {
                    ...event.message,
                    diagnostics: null,
                    container: null,
                    usage: { ...event.message.usage, output_tokens_details: null }
                  }
                }
              : event
        )
      }
    },
    'openai-completions': (params, options) =>
      processObjectMessage({ ...config, params, ...options, inputFormat: 'openai', outputFormat: 'openai' }, (input) =>
        StreamAdapterFactory.createAdapter('openai', input)
      ),
    'openai-responses': (params, options) =>
      processObjectMessage(
        { ...config, params, ...options, inputFormat: 'openai-responses', outputFormat: 'openai-responses' },
        (input) => StreamAdapterFactory.createAdapter('openai-responses', input)
      ),
    'google-generative-ai': async (params, options) => {
      const nativeConfig = params.config ?? {}
      const {
        systemInstruction,
        tools,
        toolConfig,
        safetySettings,
        cachedContent,
        labels,
        temperature,
        topP,
        topK,
        maxOutputTokens,
        stopSequences,
        thinkingConfig,
        presencePenalty,
        frequencyPenalty,
        seed,
        responseMimeType,
        responseSchema,
        responseJsonSchema,
        responseModalities,
        imageConfig,
        mediaResolution,
        audioTimestamp,
        automaticFunctionCalling,
        automaticContinuation
      } = nativeConfig
      const paramsRecord = {
        contents: params.contents,
        systemInstruction,
        tools,
        toolConfig,
        safetySettings,
        cachedContent,
        labels,
        ...('serviceTier' in nativeConfig && { serviceTier: nativeConfig.serviceTier }),
        ...('continuationToken' in nativeConfig && { continuationToken: nativeConfig.continuationToken }),
        generationConfig: {
          temperature,
          topP,
          topK,
          maxOutputTokens,
          stopSequences,
          thinkingConfig,
          presencePenalty,
          frequencyPenalty,
          seed,
          responseMimeType,
          responseSchema,
          responseJsonSchema,
          responseModalities,
          imageConfig,
          mediaResolution,
          audioTimestamp
        }
      }
      const supported = new Set([
        ...Object.keys(paramsRecord),
        ...Object.keys(paramsRecord.generationConfig),
        'serviceTier',
        'continuationToken',
        'abortSignal',
        'httpOptions',
        ...(automaticFunctionCalling?.disable === true ? ['automaticFunctionCalling'] : []),
        ...(automaticContinuation === false ? ['automaticContinuation'] : [])
      ])
      const unsupported = Object.entries(nativeConfig).filter(
        ([key, value]) => value !== undefined && !supported.has(key)
      )
      if (unsupported.length > 0) {
        const error = new UnsupportedFunctionalityError({
          functionality: 'Gemini object transport configuration',
          message: `Unsupported Gemini config: ${unsupported.map(([key]) => key).join(', ')}`
        })
        logger.warn('Gateway object request failed', { agentSessionId: config.agentContext.agentSessionId, error })
        throw error
      }
      const { GenerateContentResponse } = await import('@google/genai')
      const response = await processObjectMessage(
        {
          ...config,
          ...options,
          inputFormat: 'gemini',
          outputFormat: 'gemini',
          modelString: params.model,
          params: paramsRecord
        },
        (input) => StreamAdapterFactory.createAdapter('gemini', input)
      )
      return {
        ...response,
        events: mapEvents(response.events, (event) => Object.assign(new GenerateContentResponse(), event))
      }
    }
  }
}

async function processObjectMessage<T>(
  config: ObjectMessageConfig,
  createAdapter: (options: StreamAdapterOptions) => IStreamAdapter<T>
): Promise<ObjectTransportResponse<T>> {
  const timeoutController = new AbortController()
  const signal = AbortSignal.any([timeoutController.signal, ...(config.signal ? [config.signal] : [])])
  const timeout =
    config.timeoutMs === undefined
      ? undefined
      : setTimeout(
          () =>
            timeoutController.abort(
              Object.assign(new DOMException('Model request timeout exceeded', 'TimeoutError'), { status: 504 })
            ),
          config.timeoutMs
        )
  try {
    return await runRoutedAttempts(
      { ...config, signal, streaming: true },
      (attemptConfig, attempt, incoming) => openObjectMessage(attemptConfig, createAdapter, attempt, incoming),
      (error) => objectGatewayError(error, serializeError(error), config.outputFormat ?? 'anthropic')
    )
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
  }
}

async function openObjectMessage<T>(
  config: ObjectMessageConfig,
  createAdapter: (options: StreamAdapterOptions) => IStreamAdapter<T>,
  attempt?: RoutingAttempt,
  incoming?: GatewayIncoming
): Promise<ObjectTransportResponse<T>> {
  config.signal?.throwIfAborted()
  const request = await prepareGatewayMessage({ ...config, streaming: true }, incoming).catch((error: unknown) => {
    if (config.signal?.aborted) throw error
    logger.warn('Gateway object request failed', { agentSessionId: config.agentContext?.agentSessionId, error })
    throw objectGatewayError(error, serializeError(error), config.outputFormat ?? 'anthropic')
  })
  config.signal?.throwIfAborted()
  const manager = application.get('AiStreamManager')

  // The startup retry replays the request on a fresh adapter per attempt: a
  // first attempt that already consumed its lazy opening state (e.g. Anthropic
  // `message_start` after a `start` chunk) must not suppress the opening
  // frames of the retry. All attempts share one raw message identity so the
  // usage context and the dialect opening frames agree on the response ID.
  // The raw ID is fixed before the loop (matching BaseStreamAdapter's default
  // format) and never overwritten with an adapter's formatted ID: OpenAI
  // dialects prefix it (`chatcmpl-`/`resp_`) in `getMessageId()`, so feeding
  // that back would double-prefix the retry's wire ID while `resolveUsage`
  // keeps the first attempt's singly-prefixed ID.
  const adapterOptions: StreamAdapterOptions = { ...request.adapterOptions }
  adapterOptions.messageId ??= `msg_${Date.now()}_${Math.random().toString(36).substring(2, 11)}`
  let usageContext: InProcessUsageContext | undefined
  let usageResolved = false

  // Upstream HTTP/2 transport failures abort the turn with no response.
  // Retry once before the first semantic output so the retry cannot
  // duplicate partial content; partial output already committed stays in
  // the projection and the session remains usable for the next turn.
  let lastStartupError: unknown
  // `startupAttempt` is this loop's one-shot retry index; `attempt` remains
  // main's routed-model attempt, whose switch policy takes precedence below.
  for (let startupAttempt = 0; startupAttempt < 2; startupAttempt++) {
    const adapter = createAdapter(adapterOptions)
    if (!usageResolved) {
      usageResolved = true
      usageContext = config.agentContext?.resolveUsage(adapter.getMessageId())
    }
    const streamId = `gateway-object-${randomUUID()}`
    let controller!: ReadableStreamDefaultController<ObjectItem<T>>
    let closed = false
    let started = false
    let retryActive = false
    const settleRetry = () => {
      if (!retryActive) return
      retryActive = false
      config.agentContext?.onRetryEvent?.({ state: 'settled' })
    }
    // The outer startup retry drives the same retry-status lifecycle as inner
    // `data-retry` frames: emitting `retrying` arms `retryActive` so `close()`
    // (via `fail()`) settles it, and the explicit `settleRetry()` on success
    // or terminal second failure is a no-op when already settled.
    if (startupAttempt > 0) {
      config.signal?.throwIfAborted()
      const terminal = getTerminalModelError(lastStartupError)
      const reason =
        APICallError.isInstance(terminal) && terminal.statusCode !== undefined
          ? `http ${terminal.statusCode}: ${terminal.message}`
          : terminal instanceof Error
            ? `${terminal.name}: ${terminal.message}`
            : 'unknown'
      config.agentContext?.onRetryEvent?.({
        state: 'retrying',
        modelId: request.modelId ?? request.modelAddress ?? request.uniqueModelId,
        attempt: startupAttempt + 1,
        reason
      })
      retryActive = true
    }
    // The listener `onError` shapes the dialect response via
    // `objectGatewayError`, which drops `cause` and (outside dev) replaces a
    // status-less message with a generic envelope. Keep the original listener
    // error for transport-retry eligibility before shaping.
    let rawStartupError: unknown
    let resolveStart!: () => void
    let rejectStart!: (error: unknown) => void
    const startup = new Promise<void>((resolve, reject) => {
      resolveStart = resolve
      rejectStart = reject
    })
    const commit = () => {
      if (!started) {
        started = true
        resolveStart()
      }
    }
    const close = () => {
      if (closed) return
      closed = true
      settleRetry()
      config.signal?.removeEventListener('abort', abort)
      controller.close()
    }
    const fail = (error: unknown) => {
      if (closed) return
      if (!config.signal?.aborted || config.signal.reason?.name === 'TimeoutError') {
        logger.warn('Gateway object stream failed', { ...request.logContext, streamId, error, attempt: startupAttempt })
      }
      if (!started) rejectStart(error)
      else controller.enqueue({ kind: 'error', error })
      close()
    }
    const abort = () => {
      fail(config.signal?.reason ?? new DOMException('Model call aborted', 'AbortError'))
      manager.abort(streamId, 'object model call aborted')
    }
    const write = (events: T[]) => {
      for (const event of events) controller.enqueue({ kind: 'event', event })
    }
    const cancel = (closeStream: boolean) => {
      if (closed) return
      closed = true
      settleRetry()
      config.signal?.removeEventListener('abort', abort)
      if (closeStream) controller.close()
      manager.abort(streamId, 'object model consumer closed')
    }
    const stream = new ReadableStream<ObjectItem<T>>({
      start(value) {
        controller = value
      },
      cancel: () => cancel(false)
    })
    const listener: StreamListener = {
      id: streamId,
      onChunk: (chunk) => {
        if (closed) return
        try {
          if (chunk.type === 'data-retry') {
            const event = RetryPartDataSchema.parse(chunk.data)
            retryActive = event.state === 'retrying'
            config.agentContext?.onRetryEvent?.(event)
            return
          }
          if (!started && requiresSemanticFrames(chunk)) {
            const { opening, events } = adapter.transformChunkWithOpening(chunk)
            write(opening)
            write(events)
            if (events.length > 0) commit()
          } else {
            write(adapter.transformChunk(chunk))
            // An Auto attempt stays switchable until generated content, not just protocol scaffolding.
            if ((attempt ? isRoutedAnswerChunk : isStartupCommitChunk)(chunk)) commit()
          }
        } catch (error) {
          fail(error)
          manager.abort(streamId, 'object model adapter failed')
        }
      },
      onDone: () => {
        if (closed) return
        try {
          write(adapter.finalizeEvents())
          commit()
          close()
        } catch (error) {
          fail(error)
        }
      },
      onError: (result, error) => {
        rawStartupError = error
        // A routed attempt the policy moves on from switches models instead
        // of shaping/retrying here; the startup catch below lets the
        // `AttemptSwitchError` propagate without the one-shot retry.
        if (!started && attempt?.canSwitch(error ?? result.error, request.modelAddress)) {
          fail(new AttemptSwitchError(error ?? result.error))
          return
        }
        const wrapped = objectGatewayError(error, result.error, request.outputFormat)
        // Preserve the original transport error for `isUpstreamHttp2StreamFailure`
        // (which walks `cause`): the dialect wrapper carries no `cause`. A
        // cause-less capability error passes through unchanged, so only attach
        // the original when shaping produced a distinct wrapper.
        if (error instanceof Error && wrapped !== error && (wrapped as { cause?: unknown }).cause === undefined) {
          ;(wrapped as { cause?: unknown }).cause = error
        }
        fail(wrapped)
      },
      onPaused: () =>
        fail(
          !started && attempt?.canSwitch(routedIdleTimeoutError(), request.modelAddress)
            ? new AttemptSwitchError(routedIdleTimeoutError())
            : streamInterruptedError()
        ),
      isAlive: () => !closed
    }
    config.signal?.addEventListener('abort', abort, { once: true })
    try {
      manager.streamPrompt({
        ...gatewayPromptOptions(request, usageContext, config.timeoutMs),
        maxRetries: 3,
        onModelTransportFailure: config.agentContext?.onModelTransportFailure,
        streamId,
        listener
      })
    } catch (error) {
      fail(error)
    }
    try {
      await startup
    } catch (error) {
      await stream.cancel().catch(() => {})
      config.signal?.removeEventListener('abort', abort)
      lastStartupError = error
      // Only retry here when no transport-aware caller will retry via the
      // WeakMap/Harness path (durable Pi). Durable passes
      // `onModelTransportFailure`, populates `transportFailures`, and retries
      // with backoff in the Harness; retrying here as well would double the
      // attempts (3 → 6). Callers without transport handling (non-durable Pi,
      // direct object calls) get one immediate retry before any content.
      // Eligibility uses the original listener error: the dialect wrapper
      // above carries the actionable message with no HTTP/2 marker.
      const delegated = config.agentContext?.onModelTransportFailure !== undefined
      const candidate = rawStartupError ?? error
      // Same eligibility as the Agent loop: missing-finish-reason failures
      // (empty/keepalive-only SSE) do not retry here either.
      // Pass the unwrapped candidate through the predicate as-is (not via
      // `getTerminalModelError`): the predicate walks `RetryError` chains
      // itself and excludes failures whose retry budget is already spent.
      const recoverable = !delegated && !config.signal?.aborted && isPreOutputTransportRetryable(candidate)
      // A routed switch owns the next attempt: errors the routing policy
      // moves on from go straight to the next model instead of retrying
      // this one (see `runRoutedAttempts`), so never inner-retry them.
      const switching = error instanceof AttemptSwitchError
      if (recoverable && !switching && startupAttempt === 0) {
        manager.abort(streamId, 'object model transport retry')
        continue
      }
      // A recoverable first failure followed by a terminal second failure must
      // still settle the outer `retrying` status: `fail()` → `close()` settles
      // via `retryActive`, and this explicit settle is a no-op when already
      // settled, so a Pi child never keeps displaying retry after failure.
      settleRetry()
      throw error
    }
    settleRetry()
    attempt?.started(request.modelAddress)
    return {
      status: 200,
      headers: new Headers(),
      cancel: () => cancel(true),
      events: mapEvents(stream, (item) => {
        if (item.kind === 'error') throw item.error
        return item.event
      })
    }
  }
  throw lastStartupError
}

function mapEvents<T, U>(events: AsyncIterable<T>, map: (event: T) => U): AsyncIterable<U> {
  return {
    [Symbol.asyncIterator]() {
      const iterator = events[Symbol.asyncIterator]()
      return {
        async next() {
          let result
          try {
            result = await iterator.next()
            if (!result.done) return { done: false, value: map(result.value) } as const
          } catch (error) {
            await iterator.return?.()
            throw error
          }
          return { done: true, value: undefined } as const
        },
        async return() {
          await iterator.return?.()
          return { done: true, value: undefined } as const
        }
      }
    }
  }
}
