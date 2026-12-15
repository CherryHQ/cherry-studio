import { AISDKError, APICallError, EmptyResponseBodyError, JSONParseError, RetryError, TypeValidationError } from 'ai'

import type { SerializedError } from '../types/error'
import type { Serializable } from '../types/serializable'
import { classifyErrorCategory, isDashScopeModerationError } from '../utils/errorCategory'
import { redactSecretText } from '../utils/redaction'

const MAX_PROVIDER_ERROR_MESSAGE_LENGTH = 500
const MAX_PROVIDER_ERROR_INPUT_LENGTH = 16_384
const MAX_PROVIDER_ERROR_DECODE_DEPTH = 3
const MAX_NESTED_PROVIDER_ERROR_DEPTH = 5
const NON_ACTIONABLE_PROVIDER_TEXT = new Set(['null', 'undefined', '[object object]', '{}', '[]'])
const HTML_DOCUMENT_PATTERN = /(?:<!doctype\s+html\b|<html(?:\s|>))/i
const JSON_CONTAINER_PATTERN = /\{\s*(?:["'{[]|\}|[^\s{}[\],:]+\s*:)|\[(?!\s*\d+(?:\s*,\s*\d+)*\s*\])[^\]]*(?:\]|$)/i

const EMPTY_RESPONSE_MESSAGE = 'Invalid response: empty response body. Retry or switch model.'
const INVALID_JSON_MESSAGE = 'Invalid JSON data. Retry or check the provider endpoint and model.'
const INVALID_STRUCTURE_MESSAGE =
  'Type validation failed: unexpected data structure. Check the provider endpoint and model.'
const INTERRUPTED_RESPONSE_MESSAGE = 'Connection interrupted while receiving the response. Retry the turn.'
const TERMINATED_RESPONSE_MESSAGE = 'Invalid response: response processing terminated. Retry the turn.'
const UNPROCESSABLE_RESPONSE_MESSAGE =
  'Invalid response: the provider response could not be processed. Retry or check the provider endpoint and model.'

export const PROXY_413_ERROR_MESSAGE =
  'Upstream proxy rejected the request (HTTP 413 Request Entity Too Large): the request body exceeded the proxy size limit.'

interface ProviderErrorSource {
  message?: unknown
  responseBody?: unknown
  data?: unknown
}

export class ProviderContextOverflowError extends APICallError {
  readonly providerErrorCategory = 'context_length'
}

const SAFE_AI_SDK_STRING_FIELDS = [
  'statusText',
  'parameter',
  'role',
  'toolName',
  'modelId',
  'modelType',
  'providerId',
  'reason',
  'functionality',
  'provider',
  'finishReason'
] as const

function actionableText(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return ''
  const text = value.trim()
  return text && !NON_ACTIONABLE_PROVIDER_TEXT.has(text.toLowerCase()) ? redactSecretText(text) : ''
}

function containsEncodedContainer(text: string): boolean {
  let candidate = text.trimStart()
  while (candidate.startsWith('"') || candidate.startsWith("'") || candidate.startsWith('\\')) {
    candidate = candidate.slice(1).trimStart()
  }
  return JSON_CONTAINER_PATTERN.test(candidate) || HTML_DOCUMENT_PATTERN.test(candidate)
}

function providerPayloadText(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return ''
  let parsed: unknown = value
  for (let depth = 0; depth < MAX_PROVIDER_ERROR_DECODE_DEPTH && typeof parsed === 'string'; depth += 1) {
    const text = parsed
    if (text.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return ''
    try {
      parsed = JSON.parse(text)
    } catch {
      if (containsEncodedContainer(text)) return ''
      return actionableText(value)
    }
  }
  if (typeof parsed === 'string') return ''
  if (typeof parsed === 'object' && parsed !== null) return ''
  return actionableText(value)
}

function validationIssueText(...containers: Array<Record<string, unknown> | null>): string {
  for (const container of containers) {
    if (!Array.isArray(container?.issues)) continue
    for (const issue of container.issues) {
      if (!issue || typeof issue !== 'object' || Array.isArray(issue)) continue
      const issueMessage = providerPayloadText(issue.message)
      if (!issueMessage) continue

      const rawPath = Array.isArray(issue.path)
        ? issue.path
            .filter(
              (segment) => typeof segment === 'number' || (typeof segment === 'string' && segment.trim().length > 0)
            )
            .map((segment) => String(segment).trim())
            .join('.')
        : ''
      const pathText = providerPayloadText(rawPath)
      const combined = pathText ? `${pathText}: ${issueMessage}` : issueMessage
      const safeText = providerPayloadText(combined)
      if (safeText) return safeText
    }
  }
  return ''
}

const DATA_OBJECT_PREFIX = /^\s*data:[ \t]*(?=\{)/

function parseProviderJson(value: string): unknown {
  const prefix = DATA_OBJECT_PREFIX.exec(value)
  if (!prefix) return JSON.parse(value)
  // Decoding unrelated frames could turn validation messages mentioning timeout into network errors.
  if (!isDashScopeModerationError(value.toLowerCase())) return null
  return JSON.parse(value.slice(prefix[0].length))
}

function payloadText(value: unknown, decodeDepth = 0): string {
  if (typeof value === 'string') {
    if (value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH || decodeDepth >= MAX_PROVIDER_ERROR_DECODE_DEPTH) return ''
    try {
      return payloadText(parseProviderJson(value), decodeDepth + 1)
    } catch {
      return ''
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''

  const payload = value as Record<string, unknown>
  const error = payload.error && typeof payload.error === 'object' ? (payload.error as Record<string, unknown>) : null
  const detail =
    payload.detail && typeof payload.detail === 'object' ? (payload.detail as Record<string, unknown>) : null
  const detailError =
    detail?.error && typeof detail.error === 'object' ? (detail.error as Record<string, unknown>) : null

  const issueText = validationIssueText(error, payload, detailError, detail)
  if (issueText) return issueText
  return (
    [error?.message, payload.message, detailError?.message, detail?.message, payload.msg, payload.detail, payload.error]
      .map((candidate) =>
        typeof candidate === 'string' && DATA_OBJECT_PREFIX.test(candidate)
          ? payloadText(candidate, decodeDepth)
          : providerPayloadText(candidate)
      )
      .find(Boolean) ?? ''
  )
}

function providerErrorCodes(value: unknown, decodeDepth = 0): string {
  if (typeof value === 'string') {
    if (value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH || decodeDepth >= MAX_PROVIDER_ERROR_DECODE_DEPTH) return ''
    try {
      return providerErrorCodes(parseProviderJson(value), decodeDepth + 1)
    } catch {
      return ''
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  const payload = value as Record<string, unknown>
  const detail =
    payload.detail && typeof payload.detail === 'object' ? (payload.detail as Record<string, unknown>) : null
  return [payload, payload.error, detail, detail?.error]
    .flatMap((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
      const record = entry as Record<string, unknown>
      return [record.code, record.type].filter(
        (code): code is string => typeof code === 'string' && code.length <= MAX_PROVIDER_ERROR_MESSAGE_LENGTH
      )
    })
    .join('\n')
}

const CLAUDE_CODE_REJECTION_PREFIX = /^API Error: Request rejected \(\d{3}\) \u00b7 /
const HTTP_STATUS_JSON_PREFIX =
  /^(?:(?:Compaction failed:\s*)?Summarization failed:\s*[45]\d{2}:?\s+|API Error:\s*[45]\d{2}\s+|[45]\d{2}:\s*)/i

/** Drops the `API Error: Request rejected (429) · ` prefix Claude Code puts before a provider's own rejection text. */
export function stripClaudeCodeRejectionPrefix(text: string): string {
  const stripped = text.replace(CLAUDE_CODE_REJECTION_PREFIX, '')
  if (stripped.replace(/^(?:API Error:\s*)?400\s+/i, '') === PROXY_413_ERROR_MESSAGE) {
    return PROXY_413_ERROR_MESSAGE
  }
  return stripped
}

// Claude Code formats HTTP rejections as `API Error: 400 {"error":{"message":"..."}}`;
// extract the safe provider message instead of dropping the whole string as a container.
function prefixedPayloadText(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return ''
  const trimmed = value.trimStart()
  const stripped = trimmed.replace(HTTP_STATUS_JSON_PREFIX, '')
  return stripped !== trimmed ? payloadText(stripped) : ''
}

export function getSafeProviderErrorMessage(source: ProviderErrorSource): string {
  const text =
    payloadText(source.responseBody) ||
    payloadText(source.data) ||
    prefixedPayloadText(source.message) ||
    providerPayloadText(source.message)
  return text.length > MAX_PROVIDER_ERROR_MESSAGE_LENGTH ? `${text.slice(0, MAX_PROVIDER_ERROR_MESSAGE_LENGTH)}…` : text
}

const MAX_PROVIDER_OPTION_ISSUES = 3
const MAX_PROVIDER_OPTION_ISSUE_LENGTH = 160
const MAX_PROVIDER_OPTION_DETAIL_LENGTH = 300
const PROVIDER_OPTION_REJECTION_MESSAGE = /^invalid [a-z0-9._-]+ provider options$/i

function issueMessageOf(issue: Record<string, unknown>): string {
  // `invalid_union` wraps the per-branch expectations in `errors`; they are more useful than "Invalid input".
  const nested = Array.isArray(issue.errors) ? issue.errors.flat() : []
  const candidates = nested.length > 0 ? nested : [issue.message]
  const messages = candidates.flatMap((entry) => {
    const message =
      typeof entry === 'string'
        ? entry
        : entry && typeof entry === 'object' && !Array.isArray(entry)
          ? (entry as Record<string, unknown>).message
          : undefined
    return typeof message === 'string' && message.trim() ? [message.trim()] : []
  })
  return [...new Set(messages)].join(' | ')
}

/**
 * Name the provider-options fields a local schema rejection refused, so a bare
 * `invalid anthropic provider options` becomes actionable. Zod issues carry only
 * paths and expected values — the rejected payload is never read.
 */
export function describeProviderOptionIssues(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  try {
    const rejected = error as Record<string, unknown>
    if (rejected.name !== 'AI_InvalidArgumentError' || rejected.argument !== 'providerOptions') return undefined
    const validation = TypeValidationError.isInstance(rejected.cause) ? rejected.cause : undefined
    const issues = (validation?.cause as { issues?: unknown } | undefined)?.issues
    if (!Array.isArray(issues)) return undefined

    const details: string[] = []
    for (const issue of issues) {
      if (details.length >= MAX_PROVIDER_OPTION_ISSUES) break
      if (!issue || typeof issue !== 'object' || Array.isArray(issue)) continue
      const record = issue as Record<string, unknown>
      const path = Array.isArray(record.path) ? record.path.map(String) : []
      const message = redactSecretText(issueMessageOf(record)).slice(0, MAX_PROVIDER_OPTION_ISSUE_LENGTH)
      if (!message) continue
      // A root-level issue (the namespace itself was not an object) has no field path.
      details.push(`${path.length > 0 ? `${path.join('.')} ` : 'providerOptions '}(${message})`)
    }
    const detail = details.join('; ').slice(0, MAX_PROVIDER_OPTION_DETAIL_LENGTH)
    return detail || undefined
  } catch {
    // Diagnostics must never replace the error they describe.
    return undefined
  }
}

/** Append the rejected option names to a provider-options rejection message. */
export function withProviderOptionDetails(message: string, error: unknown): string {
  // Only the adapter's own `invalid <provider> provider options` text is extended, so an
  // already-enriched message is left alone.
  if (!PROVIDER_OPTION_REJECTION_MESSAGE.test(message.trim())) return message
  const detail = describeProviderOptionIssues(error)
  if (!detail) return message
  const combined = `${message}: ${detail}`
  return combined.length > MAX_PROVIDER_ERROR_MESSAGE_LENGTH
    ? `${combined.slice(0, MAX_PROVIDER_ERROR_MESSAGE_LENGTH)}…`
    : combined
}

export function getSafeAiSdkErrorDiscriminants(source: Record<string, unknown>): Record<string, Serializable> {
  const discriminants: Record<string, Serializable> = {}

  for (const field of SAFE_AI_SDK_STRING_FIELDS) {
    if (typeof source[field] === 'string') {
      discriminants[field] = getSafeProviderErrorMessage({ message: source[field] })
    }
  }
  for (const field of ['availableProviders', 'availableTools'] as const) {
    const value = source[field]
    if (value === null) discriminants[field] = null
    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      discriminants[field] = value.map((item) => getSafeProviderErrorMessage({ message: item }))
    }
  }
  for (const field of ['statusCode', 'maxEmbeddingsPerCall'] as const) {
    const value = source[field]
    if (value === null || typeof value === 'number') discriminants[field] = value
  }
  if (typeof source.isRetryable === 'boolean') discriminants.isRetryable = source.isRetryable

  return discriminants
}

function sdkResponseDiagnostic(error: unknown): string | undefined {
  if (EmptyResponseBodyError.isInstance(error)) return EMPTY_RESPONSE_MESSAGE
  if (JSONParseError.isInstance(error)) return INVALID_JSON_MESSAGE
  if (TypeValidationError.isInstance(error)) return INVALID_STRUCTURE_MESSAGE
  return undefined
}

function isEncodedJsonParseError(value: unknown, decodeDepth = 0): boolean {
  if (typeof value === 'string') {
    if (value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH || decodeDepth >= MAX_PROVIDER_ERROR_DECODE_DEPTH) return false
    try {
      return isEncodedJsonParseError(JSON.parse(value), decodeDepth + 1)
    } catch {
      return false
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return record.name === 'AI_JSONParseError' && typeof record.text === 'string'
}

function apiResponseDiagnostic(error: APICallError, depth: number): string | undefined {
  // Anthropic reconstructs the first malformed event as a synthetic 500 without a live cause.
  if (
    depth + 1 < MAX_NESTED_PROVIDER_ERROR_DEPTH &&
    error.statusCode === 500 &&
    typeof error.responseBody === 'string' &&
    isEncodedJsonParseError(error.responseBody)
  )
    return INVALID_JSON_MESSAGE
  if (!(error.statusCode !== undefined && error.statusCode >= 200 && error.statusCode < 300)) return undefined
  const message = error.message.toLowerCase()
  if (message !== 'failed to process successful response' && message !== 'invalid json response') return undefined
  if (message === 'invalid json response' && error.responseBody === '') return EMPTY_RESPONSE_MESSAGE
  if (depth + 1 < MAX_NESTED_PROVIDER_ERROR_DEPTH) {
    if (
      error.cause instanceof Error &&
      (/^net::ERR_(INCOMPLETE_CHUNKED_ENCODING|CONNECTION_CLOSED|CONNECTION_RESET|EMPTY_RESPONSE)$/.test(
        error.cause.message
      ) ||
        (error.cause instanceof TypeError &&
          error.cause.message === 'terminated' &&
          error.cause.cause instanceof Error &&
          'code' in error.cause.cause &&
          error.cause.cause.code === 'UND_ERR_SOCKET'))
    )
      return INTERRUPTED_RESPONSE_MESSAGE
    const diagnostic = sdkResponseDiagnostic(error.cause)
    if (diagnostic) return diagnostic
    if (
      error.cause instanceof TypeError &&
      Object.getPrototypeOf(error.cause) === TypeError.prototype &&
      error.cause.message === 'terminated'
    ) {
      return TERMINATED_RESPONSE_MESSAGE
    }
  }
  return UNPROCESSABLE_RESPONSE_MESSAGE
}

function serializeNestedAiSdkError(error: AISDKError, depth: number): SerializedError {
  const source = error as unknown as Record<string, unknown>
  const diagnostic = sdkResponseDiagnostic(error)
  const serialized: SerializedError = {
    name: getSafeProviderErrorMessage({ message: error.name }),
    message: diagnostic ?? getSafeProviderErrorMessage({ message: error.message }),
    ...(diagnostic ? { providerErrorCategory: 'parse' as const } : {}),
    stack: null,
    cause: null,
    ...getSafeAiSdkErrorDiscriminants(source)
  }

  if (RetryError.isInstance(error)) {
    serialized.lastError = serializeNestedProviderErrorAtDepth(error.lastError, depth + 1)
    serialized.errors = error.errors.map((nested) => serializeNestedProviderErrorAtDepth(nested, depth + 1))
  }

  return serialized
}

function serializeNestedProviderErrorAtDepth(value: unknown, depth: number): Serializable {
  if (depth >= MAX_NESTED_PROVIDER_ERROR_DEPTH) return null
  if (APICallError.isInstance(value)) {
    const safeMessage = getSafeProviderErrorMessage(value)
    const diagnostic = apiResponseDiagnostic(value, depth)
    const message = diagnostic ?? safeMessage
    const category =
      value instanceof ProviderContextOverflowError
        ? value.providerErrorCategory
        : classifyErrorCategory({
            text: [
              payloadText(value.responseBody),
              payloadText(value.data),
              providerPayloadText(value.message),
              providerErrorCodes(value.responseBody),
              providerErrorCodes(value.data)
            ].join('\n'),
            status: value.statusCode
          })
    const code = (value.data as { error?: { code?: unknown } } | undefined)?.error?.code
    return {
      name: value.name,
      message,
      ...(value.statusCode === 422 && code === 'reasoning_off_unsupported' ? { providerErrorCode: code } : {}),
      providerErrorCategory:
        diagnostic === INTERRUPTED_RESPONSE_MESSAGE
          ? 'network'
          : diagnostic && (category === 'unknown' || category === 'parse')
            ? 'parse'
            : category,
      stack: null,
      cause: null,
      url: '',
      requestBodyValues: null,
      statusCode: value.statusCode ?? null,
      responseHeaders: null,
      responseBody: null,
      isRetryable: value.isRetryable,
      data: null
    }
  }
  if (AISDKError.isInstance(value)) return serializeNestedAiSdkError(value, depth)
  if (value instanceof Error) {
    return {
      name: getSafeProviderErrorMessage({ message: value.name }),
      message: getSafeProviderErrorMessage({ message: value.message }),
      stack: null,
      cause: null
    }
  }
  return null
}

export function serializeNestedProviderError(value: unknown): Serializable {
  return serializeNestedProviderErrorAtDepth(value, 0)
}
