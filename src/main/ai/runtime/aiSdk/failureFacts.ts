import {
  APICallError,
  InvalidResponseDataError,
  InvalidToolInputError,
  JSONParseError,
  LoadAPIKeyError,
  NoSuchToolError,
  RetryError,
  TypeValidationError
} from 'ai'

import { providerFailureFacts } from '@main/ai/errorReporting'
import { ProviderTransportError } from '@main/ai/utils/customFetch'
import { attachErrorAttribution, getAttachedErrorAttribution } from '@main/ai/utils/errorAttribution'
import { getTerminalModelError } from '@main/ai/utils/retryError'
import { serializeError } from '@main/ai/utils/serializeError'
import { ProviderContextOverflowError } from '@shared/ai/providerError'
import type { FailureFacts } from '@shared/types/errorReporting'
import { extractHttpStatus } from '@shared/utils/errorCategory'
import { isCancellation } from '@shared/utils/errorReporting'

import { OutputTokenLimitTerminalError, ToolLoopTerminalError } from './loop/toolLoopTermination'

const MISSING_FINISH_REASON_MESSAGE = 'Response stream ended without a finish reason.'

export class MissingFinishReasonError extends Error {
  readonly i18nKey = 'missing_finish_reason'

  constructor(
    cause: Error,
    readonly providerId: string,
    readonly modelId: string
  ) {
    super(cause.message, { cause })
    this.name = 'MissingFinishReasonError'
  }
}

export function isMissingFinishReason(error: unknown): error is InvalidResponseDataError {
  return InvalidResponseDataError.isInstance(error) && error.message === MISSING_FINISH_REASON_MESSAGE
}

export type RecoverableModelTransportFailure = 'network-unavailable' | 'interrupted'

export const UPSTREAM_STREAM_INTERRUPTED_MESSAGE =
  'Connection interrupted while receiving the response. Retry the turn.'

function isUpstreamHttp2StreamFailureText(text: string): boolean {
  const msg = text.toLowerCase()
  return (
    // The normalized replacement's own message is a sentinel: once the raw
    // provider text is replaced (or a serialization round-trip stringifies
    // the cause, e.g. a plain-object cause becomes "[object Object]"), the
    // actionable message is the only stable signal left for the Pi/Harness
    // transport-failure predicates, so it must classify as interrupted too.
    msg === UPSTREAM_STREAM_INTERRUPTED_MESSAGE.toLowerCase() ||
    msg.includes('upstream http/2 stream failed') ||
    msg.includes('http/2 stream') ||
    msg.includes('http2 stream') ||
    msg.includes('rst_stream') ||
    msg.includes('goaway') ||
    msg.includes('nghttp2') ||
    msg.includes('err_http2_') ||
    msg.includes('http2_protocol_error')
  )
}

function errorRecord(node: unknown): Record<string, unknown> | undefined {
  return typeof node === 'object' && node !== null ? (node as Record<string, unknown>) : undefined
}

function errorNodeMessage(node: unknown): string | undefined {
  if (typeof node === 'string') return node
  const record = errorRecord(node)
  return record && typeof record.message === 'string' ? record.message : undefined
}

/**
 * Flatten an error chain for classification/retry predicates. Providers do
 * not always throw `Error` instances: an OpenAI-compatible HTTP 200 SSE
 * `data: {"error":{...}}` frame surfaces as a plain object (preserved by the
 * provider error boundary and handed to `onError` as-is), so the walk must
 * follow plain-object `cause`/`error`/`errors` links — and string values —
 * not only `Error.cause`. `RetryError.lastError`/`errors` entries come first
 * so the terminal attempt keeps the precedence the `Error`-only walk had.
 * Cycles and self-references are visited once.
 */
function errorChainNodes(error: unknown): unknown[] {
  const nodes: unknown[] = []
  const seen = new Set<object>()
  const queue: unknown[] = [error]
  for (let index = 0; index < queue.length && nodes.length < 24; index++) {
    const node = queue[index]
    const record = errorRecord(node)
    if (record && typeof node === 'object' && node !== null) {
      if (seen.has(node)) continue
      seen.add(node)
    }
    nodes.push(node)
    if (!record) continue
    if (RetryError.isInstance(node)) {
      if ('lastError' in record) queue.push(record.lastError)
      if (Array.isArray(record.errors)) queue.push(...record.errors)
      if ('cause' in record) queue.push(record.cause)
    } else {
      if ('cause' in record) queue.push(record.cause)
      if ('lastError' in record) queue.push(record.lastError)
      if ('error' in record) queue.push(record.error)
      if (Array.isArray(record.errors)) queue.push(...record.errors)
    }
  }
  return nodes
}

export function isUpstreamHttp2StreamFailure(error: unknown): boolean {
  return errorChainNodes(error).some((node) => {
    const message = errorNodeMessage(node)
    return message !== undefined && isUpstreamHttp2StreamFailureText(message)
  })
}

/**
 * Replace a raw upstream HTTP/2 transport failure with an actionable
 * connectivity error while preserving the original as `cause` for logs.
 * The replacement carries `providerErrorCategory: 'stream'` so
 * `toExecutionFailure` maps to `stream_interrupted`, and `isRetryable`
 * so the UI treats the failed turn as retryable.
 *
 * The original is kept as `cause` (not an unwrapped terminal): a
 * `RetryError` wrapper in the chain is the marker that the configured
 * retry budget is already spent, and downstream pre-output retry
 * predicates must still see it or they would spend that budget twice.
 *
 * Provider HTTP metadata is preserved too. When the chain carries an
 * `APICallError`, the replacement is a fresh `APICallError` with the
 * actionable message so its status and allowlisted response headers
 * (request IDs, rate-limit headers) survive serialization and the
 * internal gateway keeps forwarding them instead of flattening the
 * failure to a header-less 500; the raw response body/data is dropped so
 * the gateway detail message stays the actionable text rather than the
 * raw upstream string. Plain-object chains without an `APICallError`
 * copy any structured status/headers onto the plain replacement.
 */
export function normalizeUpstreamTransportError(error: unknown): unknown {
  if (isCancellation(error)) return error
  // Decide from the terminal attempt, not from any attempt in the chain: a
  // `RetryError` records every attempt, so an earlier HTTP/2 strike followed
  // by a definitive terminal failure (e.g. HTTP 400) must keep the terminal
  // error's message/status instead of being relabelled as a stream
  // interruption. The replacement still keeps the original wrapper as
  // `cause`, so downstream predicates see the exhausted budget.
  const terminal = getTerminalModelError(error)
  if (!isUpstreamHttp2StreamFailure(terminal)) return error
  const nodes = errorChainNodes(terminal)
  const apiError = nodes.find((node) => APICallError.isInstance(node))
  let normalized: Error
  if (APICallError.isInstance(apiError)) {
    normalized = new APICallError({
      ...apiError,
      message: UPSTREAM_STREAM_INTERRUPTED_MESSAGE,
      responseBody: undefined,
      data: undefined,
      cause: error,
      isRetryable: true
    })
  } else {
    // Keep the original value (including a plain-object provider error) as
    // `cause` so its message/shape survives for logs instead of collapsing to
    // `[object Object]`.
    normalized = new Error(UPSTREAM_STREAM_INTERRUPTED_MESSAGE, { cause: error })
    const record = normalized as unknown as Record<string, unknown>
    for (const node of nodes) {
      const nodeRecord = errorRecord(node)
      if (!nodeRecord) continue
      if (record.statusCode === undefined) {
        if (typeof nodeRecord.statusCode === 'number') record.statusCode = nodeRecord.statusCode
        else if (typeof nodeRecord.status === 'number') record.statusCode = nodeRecord.status
      }
      if (record.responseHeaders === undefined && nodeRecord.responseHeaders !== undefined) {
        record.responseHeaders = nodeRecord.responseHeaders
      }
      if (record.url === undefined && typeof nodeRecord.url === 'string') record.url = nodeRecord.url
      if (record.statusText === undefined && typeof nodeRecord.statusText === 'string') {
        record.statusText = nodeRecord.statusText
      }
    }
  }
  const normalizedRecord = normalized as unknown as Record<string, unknown>
  normalizedRecord.providerErrorCategory = 'stream'
  normalizedRecord.isRetryable = true
  // Trusted fallback attribution is keyed by the original error object's
  // identity (see `attachErrorAttribution`); a fresh replacement would lose
  // it and `serializeError` would fall back to the primary provider/model.
  // Carry the terminal attempt's attribution onto the replacement, falling
  // back to any attribution recorded on the wider original chain.
  for (const node of [...nodes, ...errorChainNodes(error)]) {
    const attribution = getAttachedErrorAttribution(node)
    if (attribution) {
      attachErrorAttribution(normalized, attribution)
      break
    }
  }
  return normalized
}

export function recoverableModelTransportFailure(error: unknown): RecoverableModelTransportFailure | undefined {
  for (const current of errorChainNodes(error)) {
    if (isCancellation(current)) return undefined
    if (current instanceof MissingFinishReasonError || isMissingFinishReason(current)) return 'interrupted'
    const message = errorNodeMessage(current)
    if (message !== undefined && isUpstreamHttp2StreamFailureText(message)) return 'interrupted'
    if (APICallError.isInstance(current) && current.statusCode !== undefined && current.statusCode >= 400)
      return undefined
    const record = errorRecord(current)
    // Plain-object provider errors carry the same HTTP status gate as an
    // `APICallError`: a 4xx/5xx payload is a definitive refusal, not a
    // transport interruption, unless its own text matched HTTP/2 above.
    if (
      record &&
      !(current instanceof Error) &&
      ((typeof record.statusCode === 'number' && record.statusCode >= 400) ||
        (typeof record.status === 'number' && record.status >= 400))
    )
      return undefined
    const code = record && typeof record.code === 'string' ? record.code : undefined
    const chromiumCode = message ? /^net::(ERR_[A-Z0-9_]+)$/.exec(message)?.[1] : undefined
    switch (code ?? chromiumCode) {
      case 'ERR_INTERNET_DISCONNECTED':
      case 'ERR_NETWORK_IO_SUSPENDED':
      case 'ENETDOWN':
        return 'network-unavailable'
      case 'ERR_NETWORK_CHANGED':
      case 'ERR_CONNECTION_RESET':
      case 'ERR_CONNECTION_CLOSED':
      case 'ERR_CONNECTION_ABORTED':
      case 'ERR_HTTP2_PROTOCOL_ERROR':
      case 'ERR_HTTP2_PING_FAILED':
      case 'ERR_HTTP2_SERVER_REFUSED_STREAM':
      case 'ERR_INCOMPLETE_CHUNKED_ENCODING':
      case 'ERR_EMPTY_RESPONSE':
      case 'ECONNRESET':
      case 'ECONNABORTED':
      case 'UND_ERR_SOCKET':
        return 'interrupted'
    }
  }
  return undefined
}

function isMissingFinishReasonFailure(error: unknown): boolean {
  return errorChainNodes(error).some((node) => node instanceof MissingFinishReasonError || isMissingFinishReason(node))
}

function isRetryExhaustedFailure(error: unknown): boolean {
  return errorChainNodes(error).some((node) => RetryError.isInstance(node))
}

/**
 * Eligibility for the unconditional one-shot pre-output retry in the Agent
 * loop and the gateway object transports. A missing-finish-reason failure
 * stays recoverable for transport-aware callers (the Harness budgeted retry
 * still receives it as `interrupted` via `recoverableModelTransportFailure`),
 * but it must not trigger this retry: an empty or keepalive-only SSE stream
 * deterministically ends without a finish reason, so retrying would issue a
 * second identical request (and a second provider exchange) for a response
 * shape the provider just proved it will repeat.
 *
 * A `RetryError` wrapper also makes the failure ineligible: both retry
 * layers (the AI SDK core and the chat-retry `ai-retry` wrapper) only wrap
 * once more than one attempt was made, so the configured retry/fallback
 * budget is already spent. Re-running the whole execution from here would
 * start that budget over (e.g. `max_attempts = 1` becomes four provider
 * requests instead of two).
 */
export function isPreOutputTransportRetryable(error: unknown): boolean {
  return (
    !isRetryExhaustedFailure(error) &&
    recoverableModelTransportFailure(error) !== undefined &&
    !isMissingFinishReasonFailure(error)
  )
}

export function classifyAiSdkFailure(error: unknown, depth = 0): FailureFacts {
  const facts: FailureFacts = {
    runtime: 'ai-sdk',
    source: 'application',
    kind: 'unknown',
    reason: 'execution_failed',
    outcome: 'failed'
  }
  if (isCancellation(error)) return { ...facts, kind: 'expected', reason: 'cancelled', outcome: 'cancelled' }
  if (RetryError.isInstance(error) && depth < 3) return classifyAiSdkFailure(error.lastError, depth + 1)
  if (error instanceof ProviderTransportError) {
    return { ...facts, source: 'environment', kind: 'expected', reason: error.reason }
  }
  if (error instanceof OutputTokenLimitTerminalError) {
    return { ...facts, source: 'provider', kind: 'expected', reason: error.i18nKey }
  }
  if (error instanceof ProviderContextOverflowError) {
    return { ...facts, source: 'provider', kind: 'expected', reason: error.providerErrorCategory }
  }
  if (APICallError.isInstance(error)) {
    return { ...facts, source: 'provider', ...providerFailureFacts(error) }
  }
  if (LoadAPIKeyError.isInstance(error)) return { ...facts, source: 'environment', kind: 'expected', reason: 'auth' }
  if (
    error instanceof ToolLoopTerminalError ||
    InvalidToolInputError.isInstance(error) ||
    NoSuchToolError.isInstance(error)
  ) {
    return { ...facts, source: 'tool', kind: 'expected', reason: 'tool_execution_rejected' }
  }
  if (
    InvalidResponseDataError.isInstance(error) ||
    JSONParseError.isInstance(error) ||
    TypeValidationError.isInstance(error)
  ) {
    return { ...facts, source: 'provider', kind: 'reliability', reason: 'invalid_response' }
  }
  const runtimeException = error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError
  // Pi Durable uses model_error for unanswered submissions and model-error for assistant message failures.
  if (
    !runtimeException &&
    error instanceof Error &&
    'reason' in error &&
    (error.reason === 'model_error' || error.reason === 'model-error')
  ) {
    const status = extractHttpStatus(error.message)
    const provider = providerFailureFacts(error)
    if (provider?.reason === 'model' || (provider?.reason === 'quota' && (status === 402 || status === 403))) {
      return { ...facts, ...provider }
    }
  }
  if (runtimeException) {
    return { ...facts, kind: 'defect', reason: 'runtime_exception' }
  }
  // A provider can reject a request inside a successful stream with a plain object.
  // Use the same validated status and category that the renderer receives.
  if (error && typeof error === 'object' && !(error instanceof Error) && 'message' in error) {
    const { statusCode, providerErrorCategory } = serializeError(error)
    if (statusCode === 413 && providerErrorCategory === 'payload') {
      return { ...facts, source: 'provider', kind: 'expected', reason: 'payload' }
    }
    if (!('errorSource' in error && error.errorSource === 'local')) {
      const provider = providerFailureFacts(error)
      if (provider) return { ...facts, ...provider }
    }
  }
  // Raw upstream HTTP/2 transport failures surface as plain Errors (no statusCode),
  // e.g. `Upstream HTTP/2 stream failed` from a gateway, or as plain-object
  // provider SSE errors. Classify those specific texts as expected/stream
  // instead of unknown. Other texts (e.g. `network failure`, raw
  // `net::ERR_*`) stay unknown so application bugs are not mistaken for
  // provider failures (see failureFacts.test.ts).
  if (isUpstreamHttp2StreamFailure(error)) {
    const provider = providerFailureFacts(error)
    if (provider?.reason === 'stream') return { ...facts, ...provider }
    return { ...facts, source: 'provider', kind: 'expected', reason: 'stream', outcome: 'failed' }
  }
  return facts
}
