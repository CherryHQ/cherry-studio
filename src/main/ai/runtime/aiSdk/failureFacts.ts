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

export function recoverableModelTransportFailure(error: unknown): RecoverableModelTransportFailure | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 12; depth++) {
    if (APICallError.isInstance(current) && current.statusCode !== undefined && current.statusCode >= 400)
      return undefined
    if (isCancellation(current)) return undefined
    if (current instanceof MissingFinishReasonError || isMissingFinishReason(current)) return 'interrupted'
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

/**
 * First error in a wrapper chain matching `predicate`, walking `cause` links
 * (and `RetryError.lastError`). The ai-core image executor rethrows SDK
 * failures as a plain ImageGenerationError with the original error as
 * `cause`, so callers matching bare SDK error types must unwrap first.
 */
export function findErrorInChain<T>(error: unknown, predicate: (candidate: unknown) => candidate is T): T | undefined {
  for (let current = error, depth = 0; current instanceof Error && depth < 12; depth++) {
    if (predicate(current)) return current
    current = RetryError.isInstance(current) ? current.lastError : current.cause
  }
  return undefined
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
  return facts
}
