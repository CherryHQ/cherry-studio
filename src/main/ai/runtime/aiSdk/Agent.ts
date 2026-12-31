/**
 * AI SDK execution and stream lifecycle. See `docs/dev/references/ai/agent-loop.md`.
 */

import {
  APICallError,
  type FinishReason,
  InvalidResponseDataError,
  type LanguageModelUsage,
  type ModelMessage,
  stepCountIs,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk
} from 'ai'

import { createAgent, createExecutor } from '@cherrystudio/ai-core'
import type { StringKeys } from '@cherrystudio/ai-core/provider'
import { logAiFailure } from '@main/ai/errorReporting'
import { isAbortError } from '@main/utils/error'

import { usesAnthropicMessagesSdk } from '../../messages/anthropicThinking'
import { ALL_MEDIA, routeToolResultMedia } from '../../messages/messageCapabilities'
import { toModelMessages } from '../../messages/messageRules'
import { fitModelMessagesToHardBodyLimit } from '../../messages/outboundMediaBudget'
import type { AppProviderSettingsMap } from '../../types'
import { getTerminalModelError } from '../../utils/retryError'
import { serializeError } from '../../utils/serializeError'
import {
  classifyAiSdkFailure,
  isMissingFinishReason,
  isPreOutputTransportRetryable,
  MissingFinishReasonError,
  normalizeUpstreamTransportError
} from './failureFacts'
import { logger, safeCall, wrapForwardedHook, wrapToolsWithExecutionHooks } from './loop/hookRunner'
import {
  resolveContentFilterTerminalError,
  resolveOutputTokenLimitTerminalError,
  resolveToolLoopTerminalError
} from './loop/toolLoopTermination'
import type { AgentLoopHooks, AgentLoopParams } from './loop/types'
import { attachUsageObserver } from './observers/usage'
import { composeHooks } from './params/composeHooks'

type AppProviderKey = StringKeys<AppProviderSettingsMap>

function normalizeStreamError(error: unknown, providerId: string, modelId: string): unknown {
  if (isMissingFinishReason(error)) {
    return new MissingFinishReasonError(error, providerId, modelId)
  }
  return error
}

// The pinned AI SDK (`ai@6.0.185`) emits `start` (and `start-step`) before any
// model output. Those framing chunks — plus internal `data-*` retry signals,
// usage `message-metadata`, and `abort` — are not observable content: a retry
// after only framing cannot duplicate user-visible output. Every other chunk
// (text/reasoning deltas, tool calls/outputs, sources, files, finish-step)
// arms the wrote-content guard and disables the pre-output transport retry.
function isSemanticOutputChunk(chunk: UIMessageChunk): boolean {
  if (chunk.type.startsWith('data-')) return false
  switch (chunk.type) {
    case 'start':
    case 'start-step':
    case 'message-metadata':
    case 'abort':
      return false
    default:
      return true
  }
}

type ObserverMap = {
  [K in keyof AgentLoopHooks]?: Array<NonNullable<AgentLoopHooks[K]>>
}

export class Agent<T extends AppProviderKey = AppProviderKey> {
  private readonly observers: ObserverMap = {}
  private currentWriter?: WritableStreamDefaultWriter<UIMessageChunk>

  constructor(public readonly params: AgentLoopParams<T>) {
    attachUsageObserver(this)
  }

  /** Internal observer — composes ahead of caller hookParts via `composeHooks`. */
  on<K extends keyof AgentLoopHooks>(key: K, fn: NonNullable<AgentLoopHooks[K]>): () => void {
    const list = (this.observers[key] ??= []) as Array<NonNullable<AgentLoopHooks[K]>>
    list.push(fn)
    return () => {
      const i = list.indexOf(fn)
      if (i >= 0) list.splice(i, 1)
    }
  }

  /** No-op when no `stream()` is in flight. Used by `attachUsageObserver`. */
  write(chunk: UIMessageChunk): void {
    void this.currentWriter?.write(chunk).catch(() => {
      // Writer may already be closing from a peer cancel — swallow.
    })
  }

  private composedHooks(): AgentLoopHooks {
    const parts: Array<Partial<AgentLoopHooks>> = []
    for (const key of Object.keys(this.observers) as Array<keyof AgentLoopHooks>) {
      const list = this.observers[key]
      if (!list) continue
      for (const fn of list) {
        parts.push({ [key]: fn })
      }
    }
    if (this.params.hookParts) parts.push(...this.params.hookParts)
    return composeHooks(parts)
  }

  private async buildExecution(hooks: AgentLoopHooks) {
    const params = this.params
    const opts = params.options ?? {}
    const settings = {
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
      maxRetries: opts.maxRetries,
      timeout: opts.timeout,
      headers: opts.headers,
      providerOptions: opts.providerOptions,
      experimental_telemetry: opts.telemetry,
      experimental_context: opts.context,
      experimental_download: opts.download,
      onStepFinish: wrapForwardedHook('onStepFinish', hooks.onStepFinish)
    }
    if (params.contextOwner === 'caller') {
      const executor = await createExecutor<AppProviderSettingsMap, T>(
        params.providerId,
        params.providerSettings,
        params.plugins
      )
      const tools = params.tools
        ? Object.fromEntries(
            Object.entries(params.tools).map(([name, tool]) => [name, { ...tool, execute: undefined }])
          )
        : undefined
      const singleStep = {
        ...settings,
        output: opts.output,
        model: params.modelId,
        system: params.system,
        tools,
        maxRetries: params.wrapModel ? 0 : (opts.maxRetries ?? 0),
        stopWhen: stepCountIs(1)
      }
      return {
        stream: (input: { messages: ModelMessage[]; abortSignal?: AbortSignal }) =>
          executor.streamText({ ...singleStep, ...input }, params.wrapModel),
        generate: (input: ({ prompt: string } | { messages: ModelMessage[] }) & { abortSignal?: AbortSignal }) =>
          executor.generateText({ ...singleStep, ...input }, params.wrapModel)
      }
    }
    const toolsWithHooks = wrapToolsWithExecutionHooks(params.tools, hooks)
    const forwardedPrepareStep = wrapForwardedHook('prepareStep', hooks.prepareStep)
    const prepareStep: AgentLoopHooks['prepareStep'] = async (options) => {
      const routedMessages = routeToolResultMedia(
        options.messages,
        params.mediaCapabilities ?? ALL_MEDIA,
        params.toolResultMediaCapabilities ?? params.mediaCapabilities ?? ALL_MEDIA
      )
      const prepared = await forwardedPrepareStep?.({ ...options, messages: routedMessages })
      const preparedMessages = prepared?.messages
        ? routeToolResultMedia(
            prepared.messages,
            params.mediaCapabilities ?? ALL_MEDIA,
            params.toolResultMediaCapabilities ?? params.mediaCapabilities ?? ALL_MEDIA
          )
        : routedMessages
      const finalMessages =
        params.mediaBudget?.hardBodyLimit !== undefined
          ? await fitModelMessagesToHardBodyLimit(preparedMessages, params.mediaBudget.hardBodyLimit)
          : preparedMessages

      if (!prepared && finalMessages === options.messages) return undefined
      return { ...prepared, ...(finalMessages !== options.messages && { messages: finalMessages }) }
    }
    return createAgent<AppProviderSettingsMap, T, ToolSet>({
      providerId: params.providerId,
      providerSettings: params.providerSettings,
      modelId: params.modelId,
      plugins: params.plugins,
      wrapModel: params.wrapModel,
      agentSettings: {
        ...settings,
        tools: toolsWithHooks,
        instructions: params.system,
        stopWhen: opts.stopWhen,
        experimental_repairToolCall: opts.repairToolCall,
        prepareStep
      }
    })
  }

  async generate(
    input: { prompt: string } | { messages: ModelMessage[] },
    signal?: AbortSignal,
    mode: 'generate' | 'stream' = 'generate',
    /** Stream mode only: each text delta as it arrives, before the result resolves. */
    onTextDelta?: (delta: string) => void
  ): Promise<{ text: string; usage: LanguageModelUsage; finishReason: FinishReason; rawFinishReason?: string }> {
    const hooks = this.composedHooks()
    try {
      await safeCall('onStart', hooks.onStart)
      signal?.throwIfAborted()
      const execution = await this.buildExecution(hooks)
      const routedMessages =
        'prompt' in input
          ? undefined
          : routeToolResultMedia(
              input.messages,
              this.params.mediaCapabilities ?? ALL_MEDIA,
              this.params.toolResultMediaCapabilities ?? this.params.mediaCapabilities ?? ALL_MEDIA
            )
      const fittedMessages =
        routedMessages && this.params.mediaBudget?.hardBodyLimit !== undefined
          ? await fitModelMessagesToHardBodyLimit(routedMessages, this.params.mediaBudget.hardBodyLimit)
          : routedMessages
      const generateInput =
        'prompt' in input
          ? { prompt: input.prompt, ...(signal && { abortSignal: signal }) }
          : {
              messages: fittedMessages!,
              ...(signal && { abortSignal: signal })
            }
      const result = await (async () => {
        if (mode === 'generate') return execution.generate(generateInput)

        const stream = await execution.stream({
          messages:
            'prompt' in generateInput ? [{ role: 'user', content: generateInput.prompt }] : generateInput.messages,
          ...(signal && { abortSignal: signal })
        })
        let finished = false
        for await (const part of stream.fullStream) {
          signal?.throwIfAborted()
          if (part.type === 'error') throw part.error
          if (part.type === 'abort') throw signal?.reason ?? new Error('Model check aborted')
          if (part.type === 'finish') finished = true
          if (part.type === 'text-delta') onTextDelta?.(part.text)
        }
        signal?.throwIfAborted()
        const [text, usage, finishReason, rawFinishReason, steps] = await Promise.all([
          stream.text,
          stream.usage,
          stream.finishReason,
          stream.rawFinishReason,
          stream.steps
        ])
        if (!finished || !text.trim() || (finishReason !== 'stop' && finishReason !== 'length')) {
          throw new InvalidResponseDataError({ message: 'Invalid response from model check', data: undefined })
        }
        return { text, usage, finishReason, rawFinishReason, steps }
      })()
      signal?.throwIfAborted()
      const terminalError =
        this.params.contextOwner === 'caller'
          ? undefined
          : resolveToolLoopTerminalError({
              steps: result.steps,
              stopWhen: this.params.options?.stopWhen
            })
      if (terminalError) throw terminalError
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

  stream(initialMessages: UIMessage[], signal: AbortSignal): ReadableStream<UIMessageChunk> {
    const params = this.params
    let outputController!: TransformStreamDefaultController<UIMessageChunk>
    let terminalOutcome: 'running' | 'success' | 'abort' = 'running'
    let committingFinish = false
    const claimTerminalOutcome = (outcome: 'success' | 'abort'): boolean => {
      if (terminalOutcome !== 'running') return false
      terminalOutcome = outcome
      return true
    }
    const { readable, writable } = new TransformStream<UIMessageChunk, UIMessageChunk>({
      start(controller) {
        outputController = controller
      },
      transform(chunk, controller) {
        // The final finish becomes success only at the actual enqueue boundary.
        // Until then an abort may terminate a backpressured write without
        // publishing a success marker.
        if (committingFinish && chunk.type === 'finish' && !claimTerminalOutcome('success')) return
        controller.enqueue(chunk)
      }
    })
    const writer = writable.getWriter()
    this.currentWriter = writer
    const hooks = this.composedHooks()

    let writerSettled = false
    const settleWriter = async (failure?: { error: unknown }): Promise<void> => {
      if (writerSettled) return
      writerSettled = true
      this.currentWriter = undefined
      try {
        if (failure) {
          await writer.abort(failure.error)
        } else {
          await writer.close()
        }
      } catch {
        // The transform stream's writer may already be closing from a peer
        // cancel; we only care that the terminal state was signalled once.
      }
    }

    const invokeOnError = async (err: unknown): Promise<'retry' | 'abort' | void> => {
      if (!hooks.onError) return undefined
      try {
        return await hooks.onError({
          error: err instanceof Error ? err : new Error(serializeError(err).message ?? 'Unknown AI error')
        })
      } catch (hookErr) {
        logAiFailure(logger, 'hooks.onError threw; aborting run', hookErr, 'agent.ai_sdk.hook', {
          source: 'application',
          kind: 'defect',
          reason: 'hook_failed',
          outcome: 'failed',
          runtime: 'ai-sdk'
        })
        return 'abort'
      }
    }

    const commitFinish = async (finish: Extract<UIMessageChunk, { type: 'finish' }>): Promise<boolean> => {
      const abortBeforeFinish = () => {
        if (!claimTerminalOutcome('abort')) return
        try {
          // Closes the readable side cleanly and rejects the pending writable
          // operation, so a backpressured finish cannot be delivered later.
          outputController.terminate()
        } catch {
          // A peer may already have cancelled the readable side.
        }
      }

      signal.addEventListener('abort', abortBeforeFinish, { once: true })
      try {
        if (signal.aborted) abortBeforeFinish()
        if (terminalOutcome === 'abort') return false

        committingFinish = true
        await writer.write(finish)
        return terminalOutcome === 'success'
      } catch (error) {
        if (terminalOutcome === 'abort') return false
        throw error
      } finally {
        committingFinish = false
        signal.removeEventListener('abort', abortBeforeFinish)
      }
    }

    let didRetry = false
    ;(async () => {
      await safeCall('onStart', hooks.onStart)

      const execution = await this.buildExecution(hooks)

      const messages = initialMessages
      // Shape only the conversion input — keep `messages` (originalMessages for the
      // UI stream) untouched, so placeholders/strips never leak to the UI. See #16195.
      const modelMessages = await toModelMessages(
        initialMessages,
        params.mediaCapabilities,
        params.tools,
        params.toolResultMediaCapabilities,
        {
          preserveSignedGeminiWhitespace: true,
          preserveEmptyAnthropicThinking: usesAnthropicMessagesSdk(params.providerId, {
            endpointType: params.endpointType,
            sdkConfig: { modelId: params.modelId }
          }),
          mediaBudget: params.mediaBudget
        }
      )

      // Mid-stream transport failures (e.g. `Upstream HTTP/2 stream failed`)
      // abort the turn with no response. Retry once when nothing observable
      // was emitted yet so the retry cannot duplicate partial output; partial
      // chunks already written stay in the writer and are preserved by the
      // accumulator when a retry is unsafe. The pinned AI SDK emits `start`
      // (and `start-step`) before any model output, so framing chunks must not
      // arm the wrote-content guard — only semantic output disables the retry.
      let attempt = 0
      let responseMessageId: string | undefined
      for (;;) {
        let wroteContent = false
        let isFirstMessageIdForAttempt = true
        let readFailure: { error: unknown } | undefined
        let pendingFinish: Extract<UIMessageChunk, { type: 'finish' }> | undefined
        try {
          const result = await execution.stream({
            messages: modelMessages,
            abortSignal: signal
          })

          // AI SDK converts errors to lossy UI chunks. Keep the originals in the
          // same order as the error-bearing chunks so terminal provider failures
          // retain their metadata without stealing an earlier tool error.
          const capturedUiErrors: Array<{ error: unknown }> = []
          const uiStream = result.toUIMessageStream({
            originalMessages: messages,
            sendSources: true,
            messageMetadata: ({ part }) =>
              params.contextOwner === 'caller' && part.type === 'finish-step'
                ? { providerMetadata: part.providerMetadata, rawFinishReason: part.rawFinishReason }
                : undefined,
            onError: (error) => {
              capturedUiErrors.push({ error })
              return error instanceof Error ? error.message : String(error)
            },
            generateMessageId: () => {
              // Preserve the response ID across the pre-output retry so the
              // second attempt's `start` does not fork a duplicate message.
              // Subsequent messages within an attempt still get fresh IDs.
              if (isFirstMessageIdForAttempt) {
                isFirstMessageIdForAttempt = false
                if (responseMessageId) return responseMessageId
                const id = params.messageId ?? crypto.randomUUID()
                responseMessageId = id
                return id
              }
              return crypto.randomUUID()
            }
          })
          const reader = uiStream.getReader()
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break

              // AI SDK calls `onError` for invalid tool input, local tool execution
              // errors, and terminal stream errors. Consume all three projections
              // in FIFO order; only a terminal error rejects the agent stream.
              const capturedError =
                value.type === 'tool-input-error' ||
                (value.type === 'tool-output-error' && !value.providerExecuted) ||
                value.type === 'error'
                  ? capturedUiErrors.shift()
                  : undefined
              if (value.type === 'error' && capturedError) {
                await reader.cancel(capturedError.error).catch(() => {})
                throw capturedError.error
              }
              if (signal.aborted) break
              // Hold the success-looking finish marker until the loop result has
              // been classified. A cap-triggered or terminal-tool stop must reach
              // persistence as an error instead of briefly completing as success.
              if (value.type === 'finish') {
                pendingFinish = value
                continue
              }
              if (isSemanticOutputChunk(value)) wroteContent = true
              await writer.write(value)
            }
          } catch (error) {
            readFailure = { error }
          } finally {
            reader.releaseLock()
          }
          if (readFailure) throw readFailure.error
          if (signal.aborted) {
            await safeCall('onAbort', hooks.onAbort)
            return
          }

          const steps = await Promise.resolve(result.steps)
          if (signal.aborted) {
            await safeCall('onAbort', hooks.onAbort)
            return
          }
          const terminalError =
            this.params.contextOwner === 'caller'
              ? undefined
              : (resolveToolLoopTerminalError({
                  steps: steps ?? [],
                  stopWhen: params.options?.stopWhen
                }) ??
                resolveContentFilterTerminalError(steps ?? []) ??
                resolveOutputTokenLimitTerminalError(
                  steps ?? [],
                  pendingFinish?.finishReason,
                  params.options?.stopWhen
                ))
          if (terminalError) throw terminalError
          if (pendingFinish) {
            if (!(await commitFinish(pendingFinish))) {
              await safeCall('onAbort', hooks.onAbort)
              return
            }
          } else if (signal.aborted || !claimTerminalOutcome('success')) {
            await safeCall('onAbort', hooks.onAbort)
            return
          }

          // onFinish is success-only by current design: it fires only when the
          // stream drains cleanly, never on the error/abort path below. Errors
          // route through invokeOnError; aborts settle the writer cleanly.
          // Failed-turn analytics accumulate via onStepFinish and flush from
          // onError rather than rely on onFinish. Whether onFinish should become
          // terminal is a deferred design decision — see agent-loop.md.
          await safeCall('onFinish', hooks.onFinish)
          return
        } catch (error) {
          const terminal = getTerminalModelError(error)
          // Missing-finish-reason failures are excluded by the predicate: an
          // empty/keepalive-only stream deterministically has no finish
          // reason, so this loop must not issue a second identical request.
          // The predicate receives the original error, not the unwrapped
          // terminal: a `RetryError` means the configured chat-retry/fallback
          // budget already ran (wrappers only wrap after >1 attempt), and
          // re-running `execution.stream` would spend that budget twice.
          const recoverable = isPreOutputTransportRetryable(error)
          // Caller-owned requests (gateway object transports for Pi) delegate
          // transport recovery to the Harness/object layer
          // (`onModelTransportFailure`): retrying here as well would double
          // budgeted attempts (3 becomes 6 for connection resets). Work-mode
          // turns (non-caller) own their retry here.
          const delegated = params.contextOwner === 'caller'
          if (recoverable && attempt === 0 && !signal.aborted && !wroteContent && !delegated) {
            attempt += 1
            didRetry = true
            const reason =
              APICallError.isInstance(terminal) && terminal.statusCode !== undefined
                ? `http ${terminal.statusCode}: ${terminal.message}`
                : terminal instanceof Error
                  ? `${terminal.name}: ${terminal.message}`
                  : 'unknown'
            try {
              await writer.write({
                type: 'data-retry',
                id: 'retry',
                data: {
                  state: 'retrying',
                  modelId:
                    (typeof params.errorContext === 'function' ? params.errorContext() : params.errorContext)
                      ?.modelId ?? params.modelId,
                  attempt: attempt + 1,
                  reason
                }
              })
            } catch {
              // Writer already closing from a peer cancel — fall through to error path.
            }
            continue
          }
          if (didRetry) {
            try {
              await writer.write({
                type: 'data-retry',
                id: 'retry',
                data: { state: 'settled' }
              } as unknown as UIMessageChunk)
            } catch {
              // Writer already closing — the terminal error below still aborts.
            }
          }
          throw error
        }
      }
    })()
      .then(async () => {
        if (didRetry) {
          try {
            await writer.write({
              type: 'data-retry',
              id: 'retry',
              data: { state: 'settled' }
            } as unknown as UIMessageChunk)
          } catch {
            // No retry was active or the writer is already closing.
          }
        }
        await settleWriter()
      })
      .catch(async (err) => {
        const isCancellation = signal.aborted && (err === signal.reason || isAbortError(err))
        if (isCancellation) {
          await safeCall('onAbort', hooks.onAbort)
          await settleWriter()
          return
        }

        const errorContext = typeof params.errorContext === 'function' ? params.errorContext() : params.errorContext
        const classifiedStreamError = normalizeStreamError(
          getTerminalModelError(err),
          errorContext?.providerId ?? params.providerId,
          errorContext?.modelId ?? params.modelId
        )
        // Normalize from the original error, not the unwrapped terminal: a
        // `RetryError` wrapper is the exhausted-budget marker downstream
        // pre-output predicates rely on, and unwrapping here would erase it
        // (the gateway object transport would then spend the inner budget a
        // second time). The normalized replacement keeps that wrapper in its
        // cause chain. Missing-finish conversion already produced its
        // terminal replacement above and is disjoint from HTTP/2 failures.
        // When normalization does not apply (a non-HTTP/2 terminal failure —
        // including a `RetryError` exhausted by the repair/fallback wrapper,
        // whose terminal error is a definitive HTTP 400 — or a mixed sequence
        // whose terminal attempt is not an HTTP/2 strike), keep the unwrapped
        // terminal error so its status, message, and fallback attribution
        // survive serialization instead of leaking the `RetryError` wrapper.
        const normalizedStreamError =
          classifiedStreamError instanceof MissingFinishReasonError
            ? classifiedStreamError
            : normalizeUpstreamTransportError(err)
        const streamError = normalizedStreamError === err ? classifiedStreamError : normalizedStreamError
        const action = await invokeOnError(streamError)
        const failure = classifyAiSdkFailure(err)
        if (action === 'retry') {
          // TODO: retry logic
          // retry is reserved for a future implementation — today the loop logs and aborts.
          logAiFailure(
            logger,
            'agentLoop onError returned retry; retry not implemented — aborting',
            streamError,
            'agent.ai_sdk.stream',
            failure,
            {},
            'warn'
          )
        } else {
          logAiFailure(logger, 'agentLoop error', streamError, 'agent.ai_sdk.stream', failure)
        }
        await settleWriter({ error: streamError })
      })

    return readable
  }
}
