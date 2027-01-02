/**
 * Mid-stream auto-retry. ai-retry only retries before the first content chunk,
 * so a connection that drops after some text has streamed would otherwise
 * surface as an error. When the interrupted partial output is plain text, this
 * re-issues the request with that text as an assistant prefill and splices the
 * continuation into the same text part. Interruptions that carry reasoning,
 * tool calls, files or sources are not resumable and surface unchanged.
 */
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult
} from '@ai-sdk/provider'
import { APICallError, AISDKError, RetryError } from 'ai'

import { tokenxTokenizer } from '@main/ai/tokens/textTokenizer'
import { isAbortError } from '@main/utils/error'

export interface StreamContinuationOptions {
  /** Maximum number of continuation attempts per call. */
  maxAttempts: number
  /** Shares remaining same-model retries with the pre-content retry layer. */
  takeRetry?: () => boolean
  /**
   * Number of retries the whole operation has used so far (pre-content retries and continuations),
   * read after `takeRetry` succeeds. Drives the backoff exponent so a resume continues the operation's
   * delay sequence instead of restarting at the base delay.
   */
  operationRetries?: () => number
  baseDelayMs: number
  backoffEnabled: boolean
  /** Called before each continuation attempt (1-based) with a short reason. */
  onRetry?: (info: { attempt: number; reason: string }) => void
  /** Called once a continuation attempt produced output or the stream settled. */
  onSettled?: () => void
  /**
   * Called when a buffered (invisible) resumed attempt receives a part. Buffered output never
   * reaches the consumer, so a consumer-side idle timer would otherwise see a silent stream.
   */
  onBufferedActivity?: () => void
  /**
   * Model used for the resumed request. Defaults to the wrapped model. A key pool passes the model
   * bound to the credential that produced the visible text, so a resume cannot rotate to another key.
   */
  resumeModel?: LanguageModelV3
}

/** Shorter prefixes can legitimately reappear at the start of a continuation. */
const MIN_ECHO_PREFIX = 16

function isResumableError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted || isAbortError(error)) return false
  // ai-retry aggregates failures once more than one attempt has run. The
  // last failure still decides whether an interrupted accepted body can resume.
  if (RetryError.isInstance(error)) return isResumableError(error.lastError, signal)
  if (APICallError.isInstance(error)) {
    if (error.isRetryable) return true
    // An accepted response can fail while its body is read; a permanent HTTP rejection cannot.
    const successfulResponse = error.statusCode !== undefined && error.statusCode >= 200 && error.statusCode < 300
    return (
      successfulResponse &&
      error.cause instanceof Error &&
      /terminated|socket|network|incomplete.*chunk|connection.*(?:reset|closed)|content.?length.?mismatch/i.test(
        error.cause.message
      )
    )
  }
  // Normalized provider errors can arrive as plain objects with an explicit `isRetryable: false`
  // (OpenAI Responses `invalid_prompt`): honor the flag instead of re-issuing the request.
  if (typeof error === 'object' && error !== null && (error as { isRetryable?: unknown }).isRetryable === false) {
    return false
  }
  return !AISDKError.isInstance(error)
}

const MAX_RETRY_AFTER_MS = 60_000

/** Server-requested wait (`retry-after-ms`, `retry-after` seconds or HTTP date) from a failed attempt, capped. */
function retryAfterMs(error: unknown): number {
  const unwrapped = RetryError.isInstance(error) ? error.lastError : error
  if (!APICallError.isInstance(unwrapped)) return 0
  const headers = unwrapped.responseHeaders ?? {}
  const get = (name: string) => Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1]
  const ms = Number(get('retry-after-ms'))
  if (Number.isFinite(ms) && ms > 0) return Math.min(ms, MAX_RETRY_AFTER_MS)
  const raw = get('retry-after')
  if (!raw) return 0
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
  const date = Date.parse(raw)
  return Number.isFinite(date) ? Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_AFTER_MS) : 0
}

/**
 * Output allowance left for a resume. `undefined` means no explicit cap. `0` means the prefix
 * already used the whole cap, so the interruption surfaces instead of resuming past it.
 */
function remainingOutputTokens(cap: number | undefined, text: string): number | undefined {
  if (cap === undefined) return undefined
  // The estimate is not authoritative: provider tokenizers disagree with it by a token or two on
  // short text (tokenx counts "Hello " as one, gpt-tokenizer as two), so a cap derived from the raw
  // count can still be exceeded by the resume. Reserve a margin proportional to the prefix, at
  // least one token, so the combined output stays inside the cap rather than trusting the estimate.
  const estimate = tokenxTokenizer.count(text)
  return Math.max(cap - estimate - Math.max(1, Math.ceil(estimate * 0.25)), 0)
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

export function withStreamContinuation(model: LanguageModelV3, options: StreamContinuationOptions): LanguageModelV3 {
  const doStream = async (callOptions: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> => {
    const first = await model.doStream(callOptions)
    const signal = callOptions.abortSignal

    let reader = first.stream.getReader()
    let text = ''
    let openTextId: string | undefined
    // Structured-output calls parse the whole body as one JSON document: a
    // prefilled resume cannot produce valid JSON (the provider may restart the
    // document), so partial output must surface instead of re-issuing.
    let resumable = callOptions.responseFormat?.type !== 'json'
    let attempts = 0
    let resuming = false
    let cancelled = false
    // Reader-only cancellation must also stop a replacement that is still being set up (its inner
    // retry/backoff runs on the call signal), so setup gets a signal that cancel() aborts.
    const setupAbort = new AbortController()
    // Resumed text-part id -> the original part id the UI already has open.
    const idMap = new Map<string, string>()
    let adoptNextTextStart = false
    // A resumed attempt buffers its parts until it completes: a failed attempt's
    // output is dropped instead of spliced in, so a provider that ignores the
    // prefill and restarts cannot leave repeated partial text behind.
    let buffer: LanguageModelV3StreamPart[] | null = null
    // A failure to open the resumed request is handled like a failed attempt on the next loop turn.
    let pendingFailure: { error: unknown } | undefined
    let snapshot: { text: string; openTextId: string | undefined; resumable: boolean } | null = null

    const dropAttempt = () => {
      if (!buffer) return
      buffer = null
      if (snapshot) {
        text = snapshot.text
        openTextId = snapshot.openTextId
        // A dropped attempt's non-text output never reached the consumer, but the provider may
        // already have run the tool: the exclusion survives rollback so it cannot run twice.
        resumable = snapshot.resumable && resumable
        snapshot = null
      }
    }

    const settle = () => {
      if (!resuming) return
      resuming = false
      options.onSettled?.()
    }

    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      async pull(controller) {
        while (true) {
          let part: LanguageModelV3StreamPart | undefined
          let failure: { error: unknown } | undefined = pendingFailure
          pendingFailure = undefined
          try {
            const next = failure ? undefined : await reader.read()
            if (next?.done) {
              const prefix = snapshot?.text ?? ''
              // A restart that repeats the visible prefix would splice duplicate text. The prefill contract
              // is suffix-only, so an echo is a failed attempt, not a continuation.
              if (buffer && prefix.length >= MIN_ECHO_PREFIX) {
                const replacementText = buffer.flatMap((b) => (b.type === 'text-delta' ? [b.delta] : [])).join('')
                if (replacementText.startsWith(prefix)) {
                  failure = {
                    error: new AISDKError({
                      name: 'ResumedStreamEchoError',
                      message: 'Resumed stream repeated the text already shown instead of continuing it'
                    })
                  }
                }
              }
              if (!failure) {
                if (buffer) {
                  // A replacement that finished without opening a text part leaves the original part open.
                  let closeOpenPart = adoptNextTextStart && openTextId !== undefined ? openTextId : undefined
                  for (const buffered of buffer) {
                    if (closeOpenPart !== undefined && buffered.type === 'finish') {
                      controller.enqueue({ type: 'text-end', id: closeOpenPart })
                      closeOpenPart = undefined
                    }
                    controller.enqueue(buffered)
                  }
                  buffer = null
                  snapshot = null
                }
                settle()
                controller.close()
                return
              }
            } else if (next) {
              part = next.value
              if (part.type === 'error') failure = { error: part.error }
              else if (buffer && part.type === 'finish' && part.finishReason.unified === 'error') {
                // A replacement can end with finish reason `error` and no error chunk (OpenAI Responses
                // `response.failed` without details). Flushing it would save a truncated reply as a success
                // and hide the original disconnect, so treat it as a failed attempt and surface an error.
                // A provider-declared reason (Gemini `MALFORMED_FUNCTION_CALL`, with its `finishMessage`) is
                // deterministic, so keep it in the surfaced error and do not spend another retry on it.
                const raw = part.finishReason.raw
                const finishMessage = (part.providerMetadata?.google as { finishMessage?: unknown } | undefined)
                  ?.finishMessage
                const detail = [raw, typeof finishMessage === 'string' ? finishMessage : undefined]
                  .filter(Boolean)
                  .join(': ')
                failure = {
                  error: detail
                    ? new AISDKError({
                        name: 'ResumedStreamFinishError',
                        message: `Resumed stream finished with an error: ${detail}`
                      })
                    : new Error('Resumed stream finished with an error and no error detail')
                }
                part = undefined
              }
            }
          } catch (error) {
            failure = { error }
          }

          if (failure) {
            dropAttempt()
            const canResume =
              resumable &&
              text.length > 0 &&
              // An interruption after `text-end` would open a second text part and split the Markdown at
              // the splice, so it surfaces instead of resuming.
              openTextId !== undefined &&
              remainingOutputTokens(callOptions.maxOutputTokens, text) !== 0 &&
              attempts < options.maxAttempts &&
              !cancelled &&
              isResumableError(failure.error, signal) &&
              (options.takeRetry?.() ?? true)
            if (!canResume) {
              settle()
              if (part) controller.enqueue(part)
              else controller.error(failure.error)
              return
            }
            attempts += 1
            resuming = true
            snapshot = { text, openTextId, resumable }
            buffer = []
            options.onRetry?.({
              attempt: attempts,
              reason: failure.error instanceof Error ? failure.error.message : String(failure.error)
            })
            await reader.cancel().catch(() => {})
            const retryNumber = Math.max(attempts, options.operationRetries?.() ?? attempts)
            const backoff = options.baseDelayMs * (options.backoffEnabled ? 2 ** (retryNumber - 1) : 1)
            await sleep(Math.max(backoff, retryAfterMs(failure.error)), signal)
            if (cancelled) {
              settle()
              return
            }
            try {
              signal?.throwIfAborted()
              const remaining = remainingOutputTokens(callOptions.maxOutputTokens, text)
              const resumed = await (options.resumeModel ?? model).doStream({
                ...callOptions,
                ...(remaining !== undefined && { maxOutputTokens: remaining }),
                abortSignal: signal ? AbortSignal.any([signal, setupAbort.signal]) : setupAbort.signal,
                prompt: [...callOptions.prompt, { role: 'assistant', content: [{ type: 'text', text }] }]
              })
              const replacement = resumed.stream.getReader()
              if (cancelled) {
                await replacement.cancel().catch(() => {})
                settle()
                return
              }
              reader = replacement
            } catch (error) {
              if (cancelled) {
                settle()
                return
              }
              // Opening the replacement failed: classify it like any other failed attempt so a transient
              // setup error uses the remaining retries, and a permanent one surfaces unchanged.
              pendingFailure = { error }
              continue
            }
            resuming = true
            idMap.clear()
            adoptNextTextStart = openTextId !== undefined
            continue
          }

          let chunk = part!
          if (resuming && (chunk.type === 'stream-start' || chunk.type === 'response-metadata')) continue
          if (chunk.type === 'text-start') {
            if (resuming && adoptNextTextStart && openTextId !== undefined) {
              adoptNextTextStart = false
              idMap.set(chunk.id, openTextId)
              continue
            }
            openTextId = chunk.id
          } else if (chunk.type === 'text-delta' || chunk.type === 'text-end') {
            const mapped = idMap.get(chunk.id)
            // The joined part keeps the original part's identity: the replacement's provider item id
            // would otherwise point a stored Responses replay at only the resumed suffix.
            if (mapped !== undefined) {
              chunk = { ...chunk, id: mapped, providerMetadata: undefined }
            }
            if (chunk.type === 'text-delta') text += chunk.delta
            else if (chunk.id === openTextId) openTextId = undefined
          } else if (
            chunk.type !== 'raw' &&
            chunk.type !== 'finish' &&
            chunk.type !== 'stream-start' &&
            chunk.type !== 'response-metadata'
          ) {
            resumable = false
          }
          if (buffer) {
            // Buffered parts stay invisible until the attempt completes: keep this
            // pull looping instead of resolving it without enqueueing (that stalls
            // the stream - pull is only re-driven when a read request is pending).
            buffer.push(chunk)
            options.onBufferedActivity?.()
            continue
          }
          if (chunk.type !== 'raw') settle()
          controller.enqueue(chunk)
          return
        }
      },
      async cancel(reason) {
        cancelled = true
        setupAbort.abort()
        settle()
        await reader.cancel(reason).catch(() => {})
      }
    })

    return { ...first, stream }
  }

  return new Proxy(model, {
    get(target, prop) {
      if (prop === 'doStream') return doStream
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    }
  })
}
