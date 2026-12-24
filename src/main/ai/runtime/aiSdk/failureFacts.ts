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
import { ProviderContextOverflowError } from '@shared/ai/providerError'
import type { FailureFacts } from '@shared/types/errorReporting'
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

function isUpstreamHttp2StreamFailureText(text: string): boolean {
  const msg = text.toLowerCase()
  return (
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

export const UPSTREAM_STREAM_INTERRUPTED_MESSAGE =
  'Connection interrupted while receiving the response. Retry the turn.'

export function isUpstreamHttp2StreamFailure(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 12; depth++) {
    if (typeof current.message === 'string' && isUpstreamHttp2StreamFailureText(current.message)) return true
    current = current.cause
  }
  return false
}

/**
 * Replace a raw upstream HTTP/2 transport failure with an actionable
 * connectivity error while preserving the original as `cause` for logs.
 * The replacement carries `providerErrorCategory: 'stream'` so
 * `toExecutionFailure` maps to `stream_interrupted`, and `isRetryable`
 * so the UI treats the failed turn as retryable.
 */
export function normalizeUpstreamTransportError(error: unknown): unknown {
  if (!isUpstreamHttp2StreamFailure(error)) return error
  if (isCancellation(error)) return error
  const normalized = new Error(UPSTREAM_STREAM_INTERRUPTED_MESSAGE, {
    cause: error instanceof Error ? error : new Error(String(error))
  })
  ;(normalized as unknown as Record<string, unknown>).providerErrorCategory = 'stream'
  ;(normalized as unknown as Record<string, unknown>).isRetryable = true
  return normalized
}

export function recoverableModelTransportFailure(error: unknown): RecoverableModelTransportFailure | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 12; depth++) {
    if (isCancellation(current)) return undefined
    if (current instanceof MissingFinishReasonError || isMissingFinishReason(current)) return 'interrupted'
    if (typeof current.message === 'string' && isUpstreamHttp2StreamFailureText(current.message)) return 'interrupted'
    if (APICallError.isInstance(current) && current.statusCode !== undefined && current.statusCode >= 400)
      return undefined
    const code = 'code' in current && typeof current.code === 'string' ? current.code : undefined
    const chromiumCode = /^net::(ERR_[A-Z0-9_]+)$/.exec(current.message)?.[1]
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
    current = RetryError.isInstance(current) ? current.lastError : current.cause
  }
  return undefined
}

function isMissingFinishReasonFailure(error: unknown): boolean {
  for (let current = error, depth = 0; current instanceof Error && depth < 12; depth++) {
    if (current instanceof MissingFinishReasonError || isMissingFinishReason(current)) return true
    current = RetryError.isInstance(current) ? current.lastError : current.cause
  }
  return false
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
 */
export function isPreOutputTransportRetryable(error: unknown): boolean {
  return recoverableModelTransportFailure(error) !== undefined && !isMissingFinishReasonFailure(error)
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
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) {
    return { ...facts, kind: 'defect', reason: 'runtime_exception' }
  }
  // Raw upstream HTTP/2 transport failures surface as plain Errors (no statusCode),
  // e.g. `Upstream HTTP/2 stream failed` from a gateway. Classify those specific
  // texts as expected/stream instead of unknown. Other texts (e.g. `network
  // failure`, raw `net::ERR_*`) stay unknown so application bugs are not
  // mistaken for provider failures (see failureFacts.test.ts).
  if (isUpstreamHttp2StreamFailure(error)) {
    const provider = providerFailureFacts(error)
    if (provider?.reason === 'stream') return { ...facts, ...provider }
    return { ...facts, source: 'provider', kind: 'expected', reason: 'stream', outcome: 'failed' }
  }
  return facts
}
