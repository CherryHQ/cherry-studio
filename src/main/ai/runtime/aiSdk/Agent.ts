/**
 * AI SDK execution and stream lifecycle. See `docs/dev/references/ai/agent-loop.md`.
 */

import {
  type FinishReason,
  InvalidResponseDataError,
  type LanguageModelUsage,
  type ModelMessage,
  stepCountIs,
  type StreamTextResult,
  type ToolSet,
  type UIMessage,
  type UIMessageChunk
} from 'ai'

import { createAgent, createExecutor } from '@cherrystudio/ai-core'
import type { StringKeys } from '@cherrystudio/ai-core/provider'
import { logAiFailure } from '@main/ai/errorReporting'
import { isAbortError } from '@main/utils/error'
import { getSafeProviderErrorMessage } from '@shared/ai/providerError'
import { redactSecretText, redactSecretTokens } from '@shared/utils/redaction'

import { usesAnthropicMessagesSdk } from '../../messages/anthropicThinking'
import { ALL_MEDIA, routeToolResultMedia } from '../../messages/messageCapabilities'
import { toModelMessages } from '../../messages/messageRules'
import { fitModelMessagesToHardBodyLimit } from '../../messages/outboundMediaBudget'
import type { AppProviderSettingsMap } from '../../types'
import { getTerminalModelError } from '../../utils/retryError'
import { serializeError } from '../../utils/serializeError'
import { classifyAiSdkFailure, isMissingFinishReason, MissingFinishReasonError } from './failureFacts'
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

/**
 * Aggregate a streaming agent run into the same shape `generate()` resolves with.
 * Backends that reject non-streaming requests (OpenAI Codex on the ChatGPT
 * Responses endpoint answers HTTP 400 "Stream must be set to true") are driven
 * through `stream()` instead; their callers keep the non-streaming contract.
 */
/** Coerce a captured stream failure into a throwable, keeping the readable message. */
export function asProviderError(failure: unknown): Error {
  if (failure instanceof Error) return failure
  // Some parts arrive as plain objects (e.g. a Codex response.failed payload carries
  // message/type/code/statusCode) rather than Error instances.
  const plainMessage: unknown =
    typeof failure === 'object' && failure !== null ? Reflect.get(failure, 'message') : undefined
  const detail = typeof plainMessage === 'string' ? plainMessage : typeof failure === 'string' ? failure : 'unknown'
  return new Error(`Response stream ended with a terminal provider error: ${boundProviderDetail(detail)}`)
}

const MAX_PROVIDER_DETAIL_CHARS = 500

/** Provider text is untrusted: strip credential-shaped fragments and cap length before it reaches IPC or logs. */
function boundProviderDetail(text: string): string {
  // Run the provider sanitizer first: a structured request echo in `message` (JSON or an encoded container)
  // is dropped there rather than copied into the wrapped Error that reaches renderer IPC and the file log.
  const sanitized = getSafeProviderErrorMessage({ message: text }) || 'details withheld'
  const safe = redactSecretTokens(redactSecretText(sanitized))
  return safe.length > MAX_PROVIDER_DETAIL_CHARS ? `${safe.slice(0, MAX_PROVIDER_DETAIL_CHARS)}…` : safe
}

async function aggregateStreamResult(
  streamed: StreamTextResult<ToolSet, never>,
  signal?: AbortSignal,
  onTextDelta?: (delta: string) => void
) {
  // Provider failures surface on the stream, not the aggregation promises: a failed
  // continuation request resolves them (empty text, finishReason "other", a tool-calls-only
  // step) with the failure only in a trailing `error` part; a mid-stream reader rejection
  // can leave them pending entirely; an initial request failure rejects them with a generic
  // no-output error while the actionable provider error sits in the stream. Watch the stream
  // concurrently so generation settles from whichever side fails first — never an unhandled
  // rejection, never a hang. Ordinary tool errors arrive as `tool-error` parts and keep
  // their own handling; only a terminal `error` part is propagated here.
  let terminalStreamError: unknown
  let streamReadError: unknown
  let sawFinish = false
  let sawAbort = false
  const watchTerminalStreamError = (async () => {
    try {
      for await (const part of streamed.fullStream) {
        signal?.throwIfAborted()
        if (part.type === 'text-delta') onTextDelta?.(part.text)
        // First error wins: a later error part with an undefined payload must not erase it.
        if (part.type === 'error' && terminalStreamError === undefined && part.error !== undefined) {
          terminalStreamError = part.error
          // A terminal error ends the turn: stop reading instead of waiting for a provider that
          // keeps its body open, which would leave the watcher settling only at EOF or never.
          return
        }
        if (part.type === 'finish') sawFinish = true
        if (part.type === 'abort') sawAbort = true
      }
    } catch (error) {
      // An abort is the caller's own signal, not a provider failure: let the abort path surface
      // the original reason instead of reclassifying it as a provider error.
      if (signal?.aborted) sawAbort = true
      // The reader itself can reject (the response body failing mid-stream); capture it so
      // the failure still settles generation below.
      else streamReadError = error
    }
  })()
  // Settle-typed wrappers keep both sides observed from the start.
  const metadata = Promise.all([
    streamed.text,
    streamed.usage,
    streamed.finishReason,
    streamed.steps,
    streamed.rawFinishReason
  ]).then(
    (value) => ({ ok: true as const, value }),
    (error) => ({ ok: false as const, error })
  )
  const watched = watchTerminalStreamError.then(() => 'watcher' as const)

  const first = await Promise.race([metadata, watched])
  let meta: Awaited<typeof metadata>
  if (first === 'watcher') {
    // The stream ended (or failed) before the metadata settled. A captured failure decides
    // now — the promises may never settle — otherwise the closed stream settles them next.
    if (terminalStreamError !== undefined) throw asProviderError(terminalStreamError)
    if (streamReadError !== undefined) throw asProviderError(streamReadError)
    // The stream stopped because the caller aborted; the metadata promises may never settle.
    if (sawAbort) throw signal?.reason ?? new Error('Model check aborted')
    meta = await metadata
  } else {
    meta = first
    await watched
  }
  const capturedFailure = terminalStreamError !== undefined ? terminalStreamError : streamReadError
  if (!meta.ok) {
    // The metadata rejected (e.g. AI_NoOutputGeneratedError on an initial HTTP 403): prefer
    // the captured provider failure, which carries the actionable diagnostics.
    throw capturedFailure !== undefined ? asProviderError(capturedFailure) : (meta.error as Error)
  }
  if (capturedFailure !== undefined) throw asProviderError(capturedFailure)
  const [text, usage, finishReason, steps, rawFinishReason] = meta.value
  // A terminal stream error (e.g. a Codex Responses `response.failed` frame) does not reject
  // these promises: the SDK closes the run with finishReason "error", empty text and partial
  // usage, so the aggregate would look like a successful empty generation. Surface it as the
  // failure it is. Ordinary tool errors carry their own finish reasons and are untouched.
  if (finishReason === 'error' || steps.some((step) => step.finishReason === 'error')) {
    throw new Error('Response stream ended with a terminal provider error (finishReason: "error").')
  }
  return { text, usage, finishReason, steps, rawFinishReason, sawFinish, sawAbort }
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
        stream: (input: ({ prompt: string } | { messages: ModelMessage[] }) & { abortSignal?: AbortSignal }) =>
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
        const { text, usage, finishReason, rawFinishReason, steps, sawFinish, sawAbort } = await aggregateStreamResult(
          stream,
          signal,
          onTextDelta
        )
        signal?.throwIfAborted()
        if (sawAbort) throw signal?.reason ?? new Error('Model check aborted')
        const finished = sawFinish
        // A tool-call round is a valid terminal state for the streaming transport and may carry
        // no text at all; the text/finish checks only constrain model-check style generations.
        // An empty tool-call round produced nothing at all and must not pass as a live model.
        // A content-filtered answer stays rejected on purpose: the provider refused the body, so
        // it proves nothing about connectivity (see successfulResponse's filtered fixture).
        const hasToolCalls = steps.some((step) => step.toolCalls.length > 0)
        const terminalFinish = finishReason === 'stop' || finishReason === 'length' || finishReason === 'tool-calls'
        if (!finished || !terminalFinish || (finishReason === 'tool-calls' ? !hasToolCalls : !text.trim())) {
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
      let hasUsedProvidedMessageId = false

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
          if (!hasUsedProvidedMessageId && params.messageId) {
            hasUsedProvidedMessageId = true
            return params.messageId
          }
          return crypto.randomUUID()
        }
      })
      const reader = uiStream.getReader()
      let readFailure: { error: unknown } | undefined
      let pendingFinish: Extract<UIMessageChunk, { type: 'finish' }> | undefined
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
            resolveOutputTokenLimitTerminalError(steps ?? [], pendingFinish?.finishReason, params.options?.stopWhen))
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
    })()
      .then(() => settleWriter())
      .catch(async (err) => {
        const isCancellation = signal.aborted && (err === signal.reason || isAbortError(err))
        if (isCancellation) {
          await safeCall('onAbort', hooks.onAbort)
          await settleWriter()
          return
        }

        const errorContext = typeof params.errorContext === 'function' ? params.errorContext() : params.errorContext
        const streamError = normalizeStreamError(
          getTerminalModelError(err),
          errorContext?.providerId ?? params.providerId,
          errorContext?.modelId ?? params.modelId
        )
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
