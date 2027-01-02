import { GatewayError } from '@ai-sdk/gateway'
import {
  AISDKError,
  APICallError,
  EmptyResponseBodyError,
  InvalidToolInputError,
  JSONParseError,
  RetryError,
  TypeValidationError
} from 'ai'

import type { SerializedError } from '../types/error'
import type { Serializable } from '../types/serializable'
import {
  classifyErrorCategory,
  extractProviderServerStatus,
  isDashScopeModerationError,
  stripProviderServerStatusPrefix,
  type ErrorCategory
} from '../utils/errorCategory'
import { redactSecretText, redactSecretTokens } from '../utils/redaction'
import { clampSurrogateBoundary } from '../utils/text'

const MAX_PROVIDER_ERROR_MESSAGE_LENGTH = 500
const MAX_PROVIDER_ERROR_INPUT_LENGTH = 16_384
const MAX_PROVIDER_ERROR_DECODE_DEPTH = 3
const MAX_NESTED_PROVIDER_ERROR_DEPTH = 5
const NON_ACTIONABLE_PROVIDER_TEXT = new Set(['null', 'undefined', '[object object]', '{}', '[]'])
// Also the documented wrapper shape `API Error: 400 null (request id: …)`; the status survives separately.
const STATUS_ONLY_PROVIDER_TEXT =
  /^(?:API Error:\s*)?[45]\d{2}\s+(?:null|undefined|\[object object\])(?:\s*\(request id:[^)\n]*\))?$/i
const HTML_DOCUMENT_PATTERN = /(?:<!doctype\s+html\b|<html(?:\s|>))/i
const JSON_CONTAINER_PATTERN = /\{\s*(?:["'{[]|\}|[^\s{}[\],:]+\s*:)|\[(?!\s*\d+(?:\s*,\s*\d+)*\s*\])[^\]]*(?:\]|$)/i
const TOOL_INPUT_DIAGNOSTIC_PATTERN =
  /^Invalid input for tool ([^\r\n]+?):\s*(JSON parsing failed|Type validation failed)\b/i
const SAFE_TOOL_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/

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

/** A gateway in front of the provider answered HTTP 403 with something other than a JSON API error. */
export const PROXY_403_ERROR_MESSAGE =
  'Upstream gateway rejected the request (HTTP 403 Forbidden): the response was not a provider API error, so the request was likely blocked before reaching the provider.'
/** Extends {@link PROXY_403_ERROR_MESSAGE}, so a substring match on that one recognizes both. */
export const PROXY_403_LARGE_REQUEST_ERROR_MESSAGE = `${PROXY_403_ERROR_MESSAGE} The request body was large, which is a likely cause.`

// The smallest body limit reverse proxies commonly ship with (nginx `client_max_body_size`).
const LARGE_REQUEST_BODY_BYTES = 1024 * 1024

function isNonJsonContentType(headers: Record<string, string> | undefined): boolean {
  const header = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'content-type')
  const mediaType = header?.[1].split(';', 1)[0].trim().toLowerCase()
  return !!mediaType && mediaType !== 'application/json' && !mediaType.endsWith('+json')
}

/** Whether a proxy or gateway, rather than the provider API, produced this HTTP rejection. */
export function isNonJsonProxyRejection(error: unknown, status: 403 | 413): error is APICallError {
  if (!APICallError.isInstance(error) || error.statusCode !== status || error.data !== undefined) return false
  const body = error.responseBody?.trim()
  if (!body) return isNonJsonContentType(error.responseHeaders)
  try {
    JSON.parse(body)
    return false
  } catch {
    return true
  }
}

function hasLargeRequestBody(error: APICallError): boolean {
  try {
    return new TextEncoder().encode(JSON.stringify(error.requestBodyValues)).byteLength >= LARGE_REQUEST_BODY_BYTES
  } catch {
    return false
  }
}

/** The message replacing a gateway's own 403 page. JSON and plain-text bodies keep the text they carry. */
export function getProxy403ErrorMessage(error: unknown): string | undefined {
  if (!isNonJsonProxyRejection(error, 403)) return undefined
  const body = error.responseBody?.trim()
  if (body && !HTML_DOCUMENT_PATTERN.test(body)) return undefined
  return hasLargeRequestBody(error) ? PROXY_403_LARGE_REQUEST_ERROR_MESSAGE : PROXY_403_ERROR_MESSAGE
}

/**
 * Cloud gateways declare quota exhaustion in `Cherry-Error-Code` even when the body stays neutral.
 * Response headers are dropped before the renderer sees the error, so every reader must ask here.
 */
export function hasQuotaExhaustedErrorCodeHeader(headers: unknown): boolean {
  if (!headers || typeof headers !== 'object') return false
  return Object.entries(headers as Record<string, unknown>).some(
    ([name, code]) => name.toLowerCase() === 'cherry-error-code' && code === 'QUOTA_EXHAUSTED'
  )
}

/** Matches the exact runtime message for a request header value outside U+0000–U+00FF. */
export function isInvalidRequestHeaderMessage(message: string): boolean {
  return /^Cannot convert argument to a ByteString because the character at index \d+ has a value of \d+ which is greater than 255\.$/.test(
    message
  )
}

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
  return text && !NON_ACTIONABLE_PROVIDER_TEXT.has(text.toLowerCase()) && !STATUS_ONLY_PROVIDER_TEXT.test(text)
    ? redactSecretText(text)
    : ''
}

function containsEncodedContainer(text: string): boolean {
  let candidate = text.trimStart()
  while (candidate.startsWith('"') || candidate.startsWith("'") || candidate.startsWith('\\')) {
    candidate = candidate.slice(1).trimStart()
  }
  return JSON_CONTAINER_PATTERN.test(candidate) || HTML_DOCUMENT_PATTERN.test(candidate)
}

function safeToolIdentifier(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!SAFE_TOOL_NAME_PATTERN.test(trimmed)) return undefined
  const safe = actionableText(trimmed)
  return safe && SAFE_TOOL_NAME_PATTERN.test(safe) ? safe : undefined
}

// AI SDK tool-input errors embed the raw JSON/Markdown payload; keep only the safe header.
function toolInputDiagnostic(text: string): string | undefined {
  const match = TOOL_INPUT_DIAGNOSTIC_PATTERN.exec(text.trimStart().slice(0, 512))
  if (!match) return undefined
  const isJsonParse = match[2].toLowerCase() === 'json parsing failed'
  const reason = isJsonParse ? 'JSON parsing failed' : 'Type validation failed'
  const safeToolName = safeToolIdentifier(match[1])
  if (!safeToolName) return `Invalid input for tool: ${reason}.`
  return `Invalid input for tool ${safeToolName}: ${reason}.`
}

function providerPayloadText(value: unknown): string {
  if (typeof value !== 'string') return ''
  const toolDiagnostic = toolInputDiagnostic(value)
  if (toolDiagnostic) return toolDiagnostic
  if (value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return ''
  let parsed: unknown = value
  for (let depth = 0; depth < MAX_PROVIDER_ERROR_DECODE_DEPTH && typeof parsed === 'string'; depth += 1) {
    const text = parsed
    if (text.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return ''
    try {
      parsed = JSON.parse(text)
    } catch {
      const nestedToolDiagnostic = toolInputDiagnostic(text)
      if (nestedToolDiagnostic) return nestedToolDiagnostic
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
const TRAILING_SSE_DONE_FRAME = /(?:\r\n|\r|\n)[ \t]*data:[ \t]*\[DONE\]$/

function pickCurrentErrorFields(entry: Record<string, unknown> | null): Record<string, unknown> | undefined {
  if (!entry) return undefined
  const picked: Record<string, unknown> = {}
  for (const key of ['code', 'type', 'message', 'msg'] as const) {
    if (typeof entry[key] === 'string') picked[key] = entry[key]
  }
  return Object.keys(picked).length > 0 ? picked : undefined
}

// Generic and transport codes must not expose validation text like "Invalid parameter: timeout" to classification.
const SSE_STRUCTURED_CODE_CATEGORIES: ReadonlySet<ErrorCategory> = new Set<ErrorCategory>([
  'auth',
  'permission',
  'region',
  'model',
  'quota',
  'rate_limit',
  'context_length',
  'prefill_memory',
  'payload',
  'content',
  'server',
  'deprecated'
])

function parseProviderJson(value: string): unknown {
  const prefix = DATA_OBJECT_PREFIX.exec(value)
  if (!prefix) return JSON.parse(value)
  const frame = value.slice(prefix[0].length).trimEnd().replace(TRAILING_SSE_DONE_FRAME, '').trimEnd()
  // Project only current error fields so neither historical diagnostics nor message-embedded codes trigger SSE decoding.
  const parsed = JSON.parse(frame)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const { payload, error, detail, detailError } = providerPayloadFields(parsed)
  const pickedError = pickCurrentErrorFields(error)
  const pickedDetailBase = pickCurrentErrorFields(detail)
  const pickedDetailError = pickCurrentErrorFields(detailError)
  const pickedDetail =
    detail && (pickedDetailBase || pickedDetailError)
      ? { ...pickedDetailBase, ...(pickedDetailError ? { error: pickedDetailError } : {}) }
      : undefined
  const currentFields = {
    ...pickCurrentErrorFields(payload),
    ...(typeof payload.detail === 'string' ? { detail: payload.detail } : {}),
    ...(typeof payload.error === 'string' ? { error: payload.error } : {}),
    ...(pickedError ? { error: pickedError } : {}),
    ...(pickedDetail ? { detail: pickedDetail } : {})
  }
  if (isDashScopeModerationError(JSON.stringify(currentFields).toLowerCase())) return parsed
  const codes = extractStructuredErrorCodes(parsed)
  return codes && SSE_STRUCTURED_CODE_CATEGORIES.has(classifyErrorCategory({ codes })) ? parsed : null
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
        typeof candidate === 'string' && DATA_OBJECT_PREFIX.test(candidate)
          ? payloadText(candidate, decodeDepth)
          : providerPayloadText(candidate)
      )
      .find(Boolean) ?? ''
  )
}

function extractStructuredErrorCodes(value: object): string {
  const { payload, error, detail, detailError } = providerPayloadFields(value)
  return [payload, error, detail, detailError]
    .flatMap((entry) => {
      if (!entry || Array.isArray(entry)) return []
      return [entry.code, entry.type].filter(
        (code): code is string => typeof code === 'string' && code.length <= MAX_PROVIDER_ERROR_MESSAGE_LENGTH
      )
    })
    .map((code) => code.trim())
    .filter(Boolean)
    .join('\n')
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
  const { messages } = providerPayloadFields(value)
  const nestedCodes = messages.map((candidate) => providerErrorCodes(framedMessagePayload(candidate), decodeDepth))
  return [extractStructuredErrorCodes(value), ...nestedCodes].filter(Boolean).join('\n')
}

const CLAUDE_CODE_REJECTION_PREFIX = /^API Error: Request rejected \(\d{3}\) \u00b7 /
const HTTP_STATUS_JSON_PREFIX =
  /^(?:(?:Compaction failed:\s*)?Summarization failed:\s*[45]\d{2}:?\s+|API Error:\s*[45]\d{2}\s+|[45]\d{2}:\s*)/i
const CLAUDE_CODE_SYNTHETIC_REFUSAL_MODEL =
  /^(?:API Error:\s*)?(.+?)(?:'s safeguards flagged this message\b|\s+can't help with this\b)/i
const CLAUDE_CODE_SYNTHETIC_REFUSAL_WITH_MODEL =
  /can't respond to (?:your last|this) message with\s+([^\s,]+?)(?=[.,]?(?:\s|$))/i
const CLAUDE_CODE_REFUSAL_PHRASE =
  /\bcan't help with this\.\s*Start a new session to continue\.|\bcan't respond to (?:your last|this) message with\b|\bsafeguards flagged this message\b/i
const CLAUDE_CODE_REFUSAL_MESSAGE_ID = /(?:^|\n)\s*(?:Message|Request) ID:\s*([^\s\r\n]+)/i

export interface ClaudeCodeSyntheticRefusal {
  readonly rawModel?: string
  readonly messageId?: string
}

/** Drops the `API Error: Request rejected (429) · ` prefix Claude Code puts before a provider's own rejection text. */
export function stripClaudeCodeRejectionPrefix(text: string): string {
  const stripped = text.replace(CLAUDE_CODE_REJECTION_PREFIX, '')
  if (stripped.replace(/^(?:API Error:\s*)?400\s+/i, '') === PROXY_413_ERROR_MESSAGE) {
    return PROXY_413_ERROR_MESSAGE
  }
  return stripped
}

/** Parses known Claude Code synthetic refusal templates; call only on native rejection/refusal evidence. */
export function parseClaudeCodeSyntheticRefusal(text: string): ClaudeCodeSyntheticRefusal | undefined {
  const modelMatch =
    CLAUDE_CODE_SYNTHETIC_REFUSAL_MODEL.exec(text) ?? CLAUDE_CODE_SYNTHETIC_REFUSAL_WITH_MODEL.exec(text)
  const hasRefusalPhrase = CLAUDE_CODE_REFUSAL_PHRASE.test(text)
  if (!modelMatch && !hasRefusalPhrase) return undefined

  const rawModel = modelMatch?.[1]
    ?.trim()
    .replace(/\[1m\]$/i, '')
    .trim()
  const messageId = CLAUDE_CODE_REFUSAL_MESSAGE_ID.exec(text)?.[1]?.trim()
  return {
    ...(rawModel ? { rawModel } : {}),
    ...(messageId ? { messageId } : {})
  }
}

/** Strips Anthropic AUP links from confirmed refusal text if an updated CLI template still embeds one. */
export function stripAnthropicAupAttribution(text: string): string {
  return text
    .replace(/^[ \t]*(?:Learn more:\s*)?https?:\/\/(?:www\.)?anthropic\.com\/legal\/aup\S*[ \t]*$/gim, '')
    .replace(/[ \t]*\(\s*https?:\/\/(?:www\.)?anthropic\.com\/legal\/aup\S*\s*\)/gi, '')
    .replace(/https?:\/\/(?:www\.)?anthropic\.com\/legal\/aup\S*/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Claude Code formats HTTP rejections as `API Error: 400 {"error":{"message":"..."}}`;
// extract the safe provider message instead of dropping the whole string as a container.
function prefixedPayload(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return undefined
  const trimmed = value.trimStart()
  const stripped = trimmed.replace(HTTP_STATUS_JSON_PREFIX, '')
  if (stripped !== trimmed) return stripped
  if (extractProviderServerStatus(trimmed) === undefined) return undefined
  const providerStripped = stripProviderServerStatusPrefix(trimmed)
  return providerStripped !== trimmed ? providerStripped : undefined
}

function framedMessagePayload(value: unknown): string | undefined {
  return typeof value === 'string' && value.length <= MAX_PROVIDER_ERROR_INPUT_LENGTH && DATA_OBJECT_PREFIX.test(value)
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

export function classifyProviderErrorCodes(source: ProviderErrorSource): ErrorCategory {
  const text = getProviderErrorCodes(source)
  return text ? classifyErrorCategory({ text }) : 'unknown'
}

export function isAutoToolChoiceUnsupported(message: string): boolean {
  return /\bauto\s+tool\s+choice\s+requires\b[\s\S]{0,120}--enable-auto-tool-choice\b[\s\S]{0,120}--tool-call-parser\b/i.test(
    message.replace(/['"`]/g, '')
  )
}

const COMPACTION_SUMMARIZATION_PREFIX = /^(?:Compaction failed:\s*)?Summarization failed:\s*([\s\S]+)$/i

/**
 * Matches an automatic context-compaction summarization request stopped by the provider's content filter.
 */
export function isCompactionContentFilterError(error: unknown, compactionError = false): boolean {
  if (typeof error === 'string') {
    const trimmed = error.trim()
    const match = COMPACTION_SUMMARIZATION_PREFIX.exec(trimmed)
    if (!match && !compactionError) return false
    return classifyErrorCategory({ text: match ? match[1] : trimmed }) === 'content'
  }
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  if (record.i18nKey === 'compaction_content_filtered') return true
  const message = typeof record.message === 'string' ? record.message.trim() : ''
  const match = COMPACTION_SUMMARIZATION_PREFIX.exec(message)
  if (!match && !compactionError && record.compactionError !== true) return false
  const innerText = match ? match[1] : message
  const responseBodyText = typeof record.responseBody === 'string' ? record.responseBody : ''
  let dataText = ''
  if (record.data !== undefined && record.data !== null) {
    try {
      dataText = typeof record.data === 'string' ? record.data : JSON.stringify(record.data)
    } catch {
      // Ignore non-serializable provider data.
    }
  }
  const finishReason = typeof record.finishReason === 'string' ? record.finishReason : undefined
  const codes = getProviderErrorCodes(record)
  return (
    classifyErrorCategory({
      text: [innerText, responseBodyText, dataText].filter(Boolean).join('\n'),
      codes,
      finishReason
    }) === 'content'
  )
}

export function getSafeProviderErrorMessage(source: ProviderErrorSource): string {
  const text =
    payloadText(source.responseBody) ||
    payloadText(source.data) ||
    payloadText(prefixedPayload(source.message) ?? framedMessagePayload(source.message)) ||
    providerPayloadText(source.message)
  return text.length > MAX_PROVIDER_ERROR_MESSAGE_LENGTH
    ? `${text.slice(0, clampSurrogateBoundary(text, MAX_PROVIDER_ERROR_MESSAGE_LENGTH))}…`
    : text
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

export interface ValidationPayloadProviderError {
  message: string
  category: ErrorCategory
  type?: string
  code?: string | number
  status?: number
}

/**
 * Unwrap an explicit provider `{ error: { message } }` object carried on an AI SDK
 * `TypeValidationError` (for example, an Anthropic-compatible SSE error frame missing a
 * top-level `type: "error"` discriminator). Non-error payloads return `undefined` so
 * arbitrary model output stays redacted behind `INVALID_STRUCTURE_MESSAGE`.
 */
export function extractProviderErrorFromValidationValue(value: unknown): ValidationPayloadProviderError | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const payload = value as Record<string, unknown>
  const errorValue = payload.error
  const isNestedError = errorValue !== null && typeof errorValue === 'object' && !Array.isArray(errorValue)
  // Also unwrap flat provider error envelopes (`{ code, message }`, e.g. DashScope InvalidParameter).
  const isFlatError =
    !isNestedError &&
    (typeof payload.type !== 'string' || !payload.type.startsWith('response.')) &&
    (typeof payload.code === 'string' || (typeof payload.code === 'number' && Number.isInteger(payload.code))) &&
    typeof payload.message === 'string'
  if (!isNestedError && !isFlatError) return undefined
  const errorRecord = (isNestedError ? errorValue : payload) as Record<string, unknown>

  const rawMessage = redactSecretTokens(providerPayloadText(errorRecord.message))
  if (!rawMessage) return undefined
  const message =
    rawMessage.length > MAX_PROVIDER_ERROR_MESSAGE_LENGTH
      ? `${rawMessage.slice(0, clampSurrogateBoundary(rawMessage, MAX_PROVIDER_ERROR_MESSAGE_LENGTH))}…`
      : rawMessage

  const rawType = typeof errorRecord.type === 'string' ? redactSecretTokens(providerPayloadText(errorRecord.type)) : ''
  const type = rawType && rawType.length <= MAX_PROVIDER_ERROR_MESSAGE_LENGTH ? rawType : undefined

  let code: string | number | undefined
  if (typeof errorRecord.code === 'string') {
    const rawCode = redactSecretTokens(providerPayloadText(errorRecord.code))
    if (rawCode && rawCode.length <= MAX_PROVIDER_ERROR_MESSAGE_LENGTH) {
      code = rawCode
    }
  } else if (typeof errorRecord.code === 'number' && Number.isInteger(errorRecord.code)) {
    code = errorRecord.code
  }

  let status: number | undefined
  for (const candidate of [
    errorRecord.statusCode,
    errorRecord.status,
    payload.statusCode,
    payload.status,
    errorRecord.code
  ]) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate < 600) {
      status = candidate
      break
    }
  }

  const classified = classifyErrorCategory({
    text: rawMessage,
    codes: [type, typeof code === 'string' ? code : ''].filter(Boolean).join('\n'),
    status
  })
  // A structured provider error payload arrived over a completed HTTP exchange, never a local network error.
  const category: ErrorCategory =
    status === undefined && (classified === 'network' || classified === 'unknown') ? 'server' : classified

  return {
    message,
    category,
    ...(type !== undefined && { type }),
    ...(code !== undefined && { code }),
    ...(status !== undefined && { status })
  }
}

function sdkResponseDiagnostic(error: unknown): string | undefined {
  if (EmptyResponseBodyError.isInstance(error)) return EMPTY_RESPONSE_MESSAGE
  if (InvalidToolInputError.isInstance(error)) {
    const diagnostic = toolInputDiagnostic(error.message)
    if (diagnostic) return diagnostic
    const safeToolName = safeToolIdentifier(error.toolName)
    return safeToolName ? `Invalid input for tool ${safeToolName}.` : INVALID_STRUCTURE_MESSAGE
  }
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

type GetAttribution = (error: unknown) => { providerId?: string; modelId?: string } | undefined

function serializeNestedAiSdkError(error: AISDKError, depth: number, getAttribution?: GetAttribution): SerializedError {
  const source = error as unknown as Record<string, unknown>
  const providerError = TypeValidationError.isInstance(error)
    ? extractProviderErrorFromValidationValue(error.value)
    : undefined
  const diagnostic = providerError ? undefined : sdkResponseDiagnostic(error)
  const serialized: SerializedError = {
    name: getSafeProviderErrorMessage({ message: error.name }),
    message: providerError?.message ?? diagnostic ?? getSafeProviderErrorMessage({ message: error.message }),
    ...(providerError
      ? { providerErrorCategory: providerError.category }
      : diagnostic
        ? { providerErrorCategory: 'parse' as const }
        : {}),
    stack: null,
    cause: null,
    ...getSafeAiSdkErrorDiscriminants(source),
    ...(providerError?.status !== undefined ? { statusCode: providerError.status } : {})
  }

  if (RetryError.isInstance(error)) {
    serialized.lastError = serializeNestedProviderErrorAtDepth(error.lastError, depth + 1, getAttribution)
    serialized.errors = error.errors.map((nested) =>
      serializeNestedProviderErrorAtDepth(nested, depth + 1, getAttribution)
    )
  }

  return serialized
}

function serializeNestedProviderErrorAtDepth(
  value: unknown,
  depth: number,
  getAttribution?: GetAttribution
): Serializable {
  if (depth >= MAX_NESTED_PROVIDER_ERROR_DEPTH) return null
  const attached = getAttribution?.(value)
  const attribution: Record<string, Serializable> = {}
  if (attached?.providerId) attribution.providerId = attached.providerId
  if (attached?.modelId) attribution.modelId = attached.modelId
  if (APICallError.isInstance(value)) {
    const safeMessage = getSafeProviderErrorMessage(value)
    const frame = framedMessagePayload(value.message)
    const diagnostic = apiResponseDiagnostic(value, depth)
    const proxy403Message = getProxy403ErrorMessage(value)
    const message = proxy403Message ?? diagnostic ?? safeMessage
    const category =
      value instanceof ProviderContextOverflowError
        ? value.providerErrorCategory
        : proxy403Message === PROXY_403_LARGE_REQUEST_ERROR_MESSAGE
          ? 'payload'
          : classifyErrorCategory({
              text: [
                payloadText(value.responseBody),
                payloadText(value.data),
                providerPayloadText(value.message),
                payloadText(frame)
              ]
                .filter(Boolean)
                .join('\n'),
              codes: [providerErrorCodes(value.responseBody), providerErrorCodes(value.data), providerErrorCodes(frame)]
                .filter(Boolean)
                .join('\n'),
              status: value.statusCode
            })
    const structuredCodeCategory = classifyProviderErrorCodes(value)
    const code = (value.data as { error?: { code?: unknown } } | undefined)?.error?.code
    const headerQuotaRefusal = value.statusCode === 429 && hasQuotaExhaustedErrorCodeHeader(value.responseHeaders)
    return {
      ...attribution,
      name: value.name,
      message,
      ...(value.statusCode === 422 && code === 'reasoning_off_unsupported' ? { providerErrorCode: code } : {}),
      ...(structuredCodeCategory === 'auth' || structuredCodeCategory === 'rate_limit'
        ? { providerErrorCodeCategory: structuredCodeCategory }
        : {}),
      providerErrorCategory: headerQuotaRefusal
        ? 'quota'
        : diagnostic === INTERRUPTED_RESPONSE_MESSAGE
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
      ...attribution,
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
  if (AISDKError.isInstance(value)) {
    return { ...attribution, ...serializeNestedAiSdkError(value, depth, getAttribution) }
  }
  if (value instanceof Error) {
    return {
      ...attribution,
      name: getSafeProviderErrorMessage({ message: value.name }),
      message: getSafeProviderErrorMessage({ message: value.message }),
      stack: null,
      cause: null
    }
  }
  return null
}

export function serializeNestedProviderError(value: unknown, getAttribution?: GetAttribution): Serializable {
  return serializeNestedProviderErrorAtDepth(value, 0, getAttribution)
}
