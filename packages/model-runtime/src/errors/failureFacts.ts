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

import type { ModelFailureFacts } from '../types/aiSdk'
import { classifyErrorCategory } from './errorCategory'
import { ProviderContextOverflowError } from './providerError'
import { ProviderTransportError } from './transportError'

const MISSING_FINISH_REASON_MESSAGE = 'Response stream ended without a finish reason.'

const PROVIDER_REPORTING_CATEGORIES = new Set([
  'auth',
  'permission',
  'quota',
  'rate_limit',
  'region',
  'model',
  'deprecated',
  'context_length',
  'prefill_memory',
  'payload',
  'content',
  'network',
  'stream',
  'proxy',
  'server'
])

export function isAbortError(error: unknown): boolean {
  return !!(error && typeof error === 'object' && 'name' in error && (error as { name: string }).name === 'AbortError')
}

export function isCancellationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const value = error as Record<string, unknown>
  return (
    value.name === 'AbortError' ||
    value.name === 'CanceledError' ||
    value.code === 'ABORT_ERR' ||
    value.code === 'ERR_CANCELED'
  )
}

export function hasReportingOwner(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'reportingHandled' in error && error.reportingHandled === true
}

export function markReportingHandled(error: unknown): void {
  if (error && typeof error === 'object' && Object.isExtensible(error) && !hasReportingOwner(error)) {
    Object.defineProperty(error, 'reportingHandled', { value: true, configurable: true, writable: true })
  }
}

export function providerFailureFacts(error: unknown): ModelFailureFacts | undefined {
  if (!error || typeof error !== 'object') return
  const value = error as Record<string, unknown>
  const status = typeof value.statusCode === 'number' ? value.statusCode : undefined
  const category = classifyErrorCategory({ text: typeof value.message === 'string' ? value.message : '', status })
  if (!PROVIDER_REPORTING_CATEGORIES.has(category)) return
  return { source: 'provider', kind: 'expected', reason: category, outcome: 'failed' }
}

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
    if (isCancellationError(current)) return undefined
    if (current instanceof MissingFinishReasonError || isMissingFinishReason(current)) return 'interrupted'
    const code = 'code' in current && typeof current.code === 'string' ? current.code : undefined
    const chromiumCode = /^net::(ERR_[A-Z_]+)$/.exec(current.message)?.[1]
    switch (code ?? chromiumCode) {
      case 'ERR_INTERNET_DISCONNECTED':
      case 'ERR_NETWORK_IO_SUSPENDED':
      case 'ENETDOWN':
        return 'network-unavailable'
      case 'ERR_NETWORK_CHANGED':
      case 'ERR_CONNECTION_RESET':
      case 'ERR_CONNECTION_CLOSED':
      case 'ERR_CONNECTION_ABORTED':
      case 'ECONNRESET':
      case 'ECONNABORTED':
      case 'UND_ERR_SOCKET':
        return 'interrupted'
    }
    current = RetryError.isInstance(current) ? current.lastError : current.cause
  }
  return undefined
}

export interface ClassifyAiSdkFailureOptions {
  readonly classifyProviderApiError?: (error: APICallError) => Partial<ModelFailureFacts> | undefined
  readonly isToolTerminalError?: (error: unknown) => boolean
}

export function classifyAiSdkFailure(
  error: unknown,
  optionsOrDepth: ClassifyAiSdkFailureOptions | number = {},
  depthArg = 0
): ModelFailureFacts {
  const options = typeof optionsOrDepth === 'number' ? {} : optionsOrDepth
  const depth = typeof optionsOrDepth === 'number' ? optionsOrDepth : depthArg
  const facts: ModelFailureFacts = {
    runtime: 'ai-sdk',
    source: 'application',
    kind: 'unknown',
    reason: 'execution_failed',
    outcome: 'failed'
  }
  if (isCancellationError(error)) return { ...facts, kind: 'expected', reason: 'cancelled', outcome: 'cancelled' }
  if (RetryError.isInstance(error) && depth < 3) return classifyAiSdkFailure(error.lastError, options, depth + 1)
  if (error instanceof ProviderTransportError) {
    return { ...facts, source: 'environment', kind: 'expected', reason: error.reason }
  }
  if (error instanceof ProviderContextOverflowError) {
    return { ...facts, source: 'provider', kind: 'expected', reason: error.providerErrorCategory }
  }
  if (APICallError.isInstance(error)) {
    const providerFacts = options.classifyProviderApiError?.(error) ?? providerFailureFacts(error)
    return { ...facts, source: 'provider', ...providerFacts }
  }
  if (LoadAPIKeyError.isInstance(error)) return { ...facts, source: 'environment', kind: 'expected', reason: 'auth' }
  if (
    options.isToolTerminalError?.(error) ||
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
  return facts
}
