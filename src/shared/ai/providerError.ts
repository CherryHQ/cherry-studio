import { GatewayError } from '@ai-sdk/gateway'
import { AISDKError, APICallError, EmptyResponseBodyError, JSONParseError, RetryError, TypeValidationError } from 'ai'

import type { SerializedError } from '../types/error'
import type { Serializable } from '../types/serializable'
import { classifyErrorCategory, type ErrorCategory, isDashScopeModerationError } from '../utils/errorCategory'
import { redactSecretText } from '../utils/redaction'

const MAX_PROVIDER_ERROR_MESSAGE_LENGTH = 500
const MAX_PROVIDER_ERROR_INPUT_LENGTH = 16_384
const MAX_PROVIDER_ERROR_DECODE_DEPTH = 3
const MAX_NESTED_PROVIDER_ERROR_DEPTH = 5
const NON_ACTIONABLE_PROVIDER_TEXT = new Set(['null', 'undefined', '[object object]', '{}', '[]'])
const HTML_DOCUMENT_PATTERN = /(?:<!doctype\s+html\b|<html(?:\s|>))/i
const SSE_DATA_OBJECT_LINE = /(?:^|[\r\n])[ \t]*data:[ \t]*\uFEFF?\{/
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

// Rejected events can still contain private JSON split across data and comment lines.
function hasSseObjectLine(value: unknown): boolean {
  return (
    typeof value === 'string' &&
    value.length <= MAX_PROVIDER_ERROR_INPUT_LENGTH &&
    SSE_DATA_OBJECT_LINE.test(value.replace(/^\uFEFF/, ''))
  )
}

function containsEncodedContainer(text: string): boolean {
  let candidate = text.trimStart()
  while (candidate.startsWith('"') || candidate.startsWith("'") || candidate.startsWith('\\')) {
    candidate = candidate.slice(1).trimStart()
  }
  return (
    JSON_CONTAINER_PATTERN.test(candidate) ||
    HTML_DOCUMENT_PATTERN.test(candidate) ||
    hasSseObjectLine(candidate) ||
    extractSseJsonFrame(candidate) !== undefined
  )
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

function extractSseJsonFrame(value: string): string | undefined {
  if (value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return undefined
  let payload: string | undefined
  const dataLines: string[] = []
  let doneSeen = false

  function flushEvent(): boolean {
    if (!dataLines.length) return true
    if (payload !== undefined) return false
    payload = dataLines.join('\n')
    dataLines.length = 0
    return true
  }

  for (const line of value.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/)) {
    if (/^[ \t]*$/.test(line)) {
      if (!flushEvent()) return undefined
      continue
    }
    if (/^[ \t]*:/.test(line)) continue
    if (doneSeen) return undefined

    const match = /^[ \t]*(data|event|id|retry)(?::(.*))?$/s.exec(line)
    if (!match) return undefined
    if (match[1] !== 'data') continue
    const rawValue = match[2] ?? ''
    const fieldValue = rawValue.startsWith(' ') ? rawValue.slice(1) : rawValue
    if (fieldValue.trim() === '[DONE]') {
      // Some providers omit the blank line before the terminal marker.
      if (!flushEvent() || payload === undefined) return undefined
      doneSeen = true
    } else {
      dataLines.push(fieldValue)
    }
  }

  if (!flushEvent() || payload === undefined) return undefined
  const trimmed = payload.trim()
  return trimmed.startsWith('{') ? trimmed : undefined
}

function isDashScopeModerationPayload(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { payload, error, detail, detailError, messages } = providerPayloadFields(value)
  for (const entry of [payload, error, detail, detailError]) {
    if (!entry || Array.isArray(entry)) continue
    for (const field of [entry.code, entry.type]) {
      if (typeof field === 'string' && field.trim().toLowerCase() === 'data_inspection_failed') return true
    }
  }
  return messages.some(
    (candidate) => typeof candidate === 'string' && isDashScopeModerationError(candidate.toLowerCase())
  )
}

function parseProviderJson(value: string): unknown {
  const frame = extractSseJsonFrame(value)
  if (frame === undefined) return JSON.parse(value)
  // Decoding unrelated frames could turn validation messages mentioning timeout into network errors.
  if (!isDashScopeModerationError(frame.toLowerCase())) return null
  const parsed: unknown = JSON.parse(frame)
  return isDashScopeModerationPayload(parsed) ? parsed : null
}

function providerPayloadFields(value: object) {
  const payload = value as Record<string, unknown>
  const error = payload.error && typeof payload.error === 'object' ? (payload.error as Record<string, unknown>) : null
  const detail =
    payload.detail && typeof payload.detail === 'object' ? (payload.detail as Record<string, unknown>) : null
  const detailError =
    detail?.error && typeof detail.error === 'object' ? (detail.error as Record<string, unknown>) : null

  return {
    error,
    payload,
    detailError,
    detail,
    messages: [
      error?.message,
      payload.message,
      detailError?.message,
      detail?.message,
      payload.msg,
      payload.detail,
      payload.error
    ]
  }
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

  const { error, payload, detailError, detail, messages } = providerPayloadFields(value)
  const issueText = validationIssueText(error, payload, detailError, detail)
  if (issueText) return issueText
  return (
    messages
      .map((candidate) =>
        framedMessagePayload(candidate) !== undefined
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
  const { payload, error, detail, detailError, messages } = providerPayloadFields(value)
  const nestedCodes = messages.map((candidate) => providerErrorCodes(framedMessagePayload(candidate), decodeDepth))
  return [payload, error, detail, detailError]
    .flatMap((entry) => {
      if (!entry || Array.isArray(entry)) return []
      return [entry.code, entry.type].filter(
        (code): code is string => typeof code === 'string' && code.length <= MAX_PROVIDER_ERROR_MESSAGE_LENGTH
      )
    })
    .map((code) => code.trim())
    .concat(nestedCodes)
    .filter(Boolean)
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
function prefixedPayload(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return undefined
  const trimmed = value.trimStart()
  const stripped = trimmed.replace(HTTP_STATUS_JSON_PREFIX, '')
  return stripped !== trimmed ? stripped : undefined
}

function framedMessagePayload(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length <= MAX_PROVIDER_ERROR_INPUT_LENGTH &&
    extractSseJsonFrame(value) !== undefined
    ? value
    : undefined
}

export function getProviderErrorCodes(source: ProviderErrorSource): string {
  return [
    providerErrorCodes(source.responseBody),
    providerErrorCodes(source.data),
    providerErrorCodes(prefixedPayload(source.message) ?? framedMessagePayload(source.message))
  ]
    .filter(Boolean)
    .join('\n')
}

// Work carries the original HTTP error. Keep rejected frame contents out of keyword classification.
export function getProviderClassificationMessage(message: string): string {
  if (framedMessagePayload(message) || hasSseObjectLine(message)) return payloadText(message)
  const trimmed = message.trimStart()
  const body = prefixedPayload(trimmed)
  if (!body?.includes('data:')) return message
  try {
    const parsed: unknown = JSON.parse(body)
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      providerPayloadFields(parsed).messages.some(
        (candidate) => framedMessagePayload(candidate) !== undefined || hasSseObjectLine(candidate)
      )
    ) {
      const prefix = trimmed.slice(0, trimmed.length - body.length)
      return (prefix + payloadText(body)).trim()
    }
  } catch {
    return message
  }
  return message
}

export function classifyProviderErrorCodes(source: ProviderErrorSource): ErrorCategory {
  const text = getProviderErrorCodes(source)
  return text ? classifyErrorCategory({ text }) : 'unknown'
}

export function isAutoToolChoiceUnsupported(message: string): boolean {
  return /\bauto\s+tool\s+choice\s+requires\b[\s\S]{0,120}--enable-auto-tool-choice\b[\s\S]{0,120}--tool-call-parser\b/i.test(
    message.replace(/['"`]/g, '')
  )
}

export function getSafeProviderErrorMessage(source: ProviderErrorSource): string {
  const text =
    payloadText(source.responseBody) ||
    payloadText(source.data) ||
    payloadText(prefixedPayload(source.message) ?? framedMessagePayload(source.message)) ||
    providerPayloadText(source.message)
  return text.length > MAX_PROVIDER_ERROR_MESSAGE_LENGTH ? `${text.slice(0, MAX_PROVIDER_ERROR_MESSAGE_LENGTH)}…` : text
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
    const frame = framedMessagePayload(value.message)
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
              providerErrorCodes(value.data),
              payloadText(frame),
              providerErrorCodes(frame)
            ].join('\n'),
            status: value.statusCode
          })
    const structuredCodeCategory = classifyProviderErrorCodes(value)
    const code = (value.data as { error?: { code?: unknown } } | undefined)?.error?.code
    return {
      name: value.name,
      message,
      ...(value.statusCode === 422 && code === 'reasoning_off_unsupported' ? { providerErrorCode: code } : {}),
      ...(structuredCodeCategory === 'auth' || structuredCodeCategory === 'rate_limit'
        ? { providerErrorCodeCategory: structuredCodeCategory }
        : {}),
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
  if (GatewayError.isInstance(value)) {
    return {
      name: getSafeProviderErrorMessage({ message: value.name }),
      message: getSafeProviderErrorMessage({ message: value.message }),
      statusCode:
        Number.isInteger(value.statusCode) && value.statusCode >= 100 && value.statusCode <= 599
          ? value.statusCode
          : null,
      isRetryable: value.isRetryable,
      stack: null,
      cause: null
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
