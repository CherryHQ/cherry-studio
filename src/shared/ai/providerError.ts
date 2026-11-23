import { AISDKError, APICallError, EmptyResponseBodyError, JSONParseError, RetryError, TypeValidationError } from 'ai'

import type { SerializedError } from '../types/error'
import type { Serializable } from '../types/serializable'
import { classifyErrorCategory } from '../utils/errorCategory'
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

type SafeAiSdkErrorDiscriminants = Partial<Record<(typeof SAFE_AI_SDK_STRING_FIELDS)[number], string>> & {
  availableProviders?: string[] | null
  availableTools?: string[] | null
  statusCode?: number | null
  maxEmbeddingsPerCall?: number | null
  isRetryable?: boolean
}

function actionableText(value: string): string {
  if (value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return ''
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

// oxlint-disable-next-line quality/no-unknown-parameters -- Provider message fields may contain structured values; accept only bounded text and reject encoded containers before display.
function providerPayloadText(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH) return ''
  let parsed: Serializable = value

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

// oxlint-disable-next-line quality/no-unknown-parameters -- SDK responseBody/data and recursive JSON.parse results are unvalidated; inspect supported message fields within the decode limit.
function payloadText(value: unknown, decodeDepth = 0): string {
  if (typeof value === 'string') {
    if (value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH || decodeDepth >= MAX_PROVIDER_ERROR_DECODE_DEPTH) return ''

    try {
      return payloadText(JSON.parse(value), decodeDepth + 1)
    } catch {
      return ''
    }
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''

  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- SAFETY: Only the object container is checked; SDK response data may retain arbitrary native fields.
  const payload = value as Record<string, unknown>
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- SAFETY: The nested container is checked; each message candidate is validated as bounded text before display.
  const error = payload.error && typeof payload.error === 'object' ? (payload.error as Record<string, unknown>) : null

  const detail =
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- SAFETY: The nested container is checked; provider detail fields remain unknown until the scalar readers validate them.
    payload.detail && typeof payload.detail === 'object' ? (payload.detail as Record<string, unknown>) : null

  const detailError =
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- SAFETY: The nested container is checked; message extraction validates the selected field before display.
    detail?.error && typeof detail.error === 'object' ? (detail.error as Record<string, unknown>) : null

  return (
    [error?.message, payload.message, detailError?.message, detail?.message, payload.msg, payload.detail, payload.error]
      .map(providerPayloadText)
      .find(Boolean) ?? ''
  )
}

// oxlint-disable-next-line quality/no-unknown-parameters -- Provider responseBody/data may be encoded JSON; inspect only bounded string code/type fields for error classification.
function providerErrorCodes(value: unknown, decodeDepth = 0): string {
  if (typeof value === 'string') {
    if (value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH || decodeDepth >= MAX_PROVIDER_ERROR_DECODE_DEPTH) return ''

    try {
      return providerErrorCodes(JSON.parse(value), decodeDepth + 1)
    } catch {
      return ''
    }
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- SAFETY: Only the object container is checked; SDK response data may retain arbitrary native fields.
  const payload = value as Record<string, unknown>

  const detail =
    // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- SAFETY: The nested container is checked; provider detail fields remain unknown until the scalar readers validate them.
    payload.detail && typeof payload.detail === 'object' ? (payload.detail as Record<string, unknown>) : null

  return [payload, payload.error, detail, detail?.error]
    .flatMap((entry) => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return []
      // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- SAFETY: The object container is checked; code and type are accepted only as bounded strings below.
      const record = entry as Record<string, unknown>

      return [record.code, record.type].filter(
        (code): code is string => typeof code === 'string' && code.length <= MAX_PROVIDER_ERROR_MESSAGE_LENGTH
      )
    })
    .join('\n')
}

const CLAUDE_CODE_REJECTION_PREFIX = /^API Error: Request rejected \(\d{3}\) \u00b7 /
const HTTP_STATUS_JSON_PREFIX = /^(?:API Error:\s*[45]\d{2}\s+|[45]\d{2}:\s*)/i

/** Drops the `API Error: Request rejected (429) · ` prefix Claude Code puts before a provider's own rejection text. */
export function stripClaudeCodeRejectionPrefix(text: string): string {
  return text.replace(CLAUDE_CODE_REJECTION_PREFIX, '')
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

// oxlint-disable-next-line quality/no-unknown-parameters -- Native SDK errors and serialized context carry unchecked extension fields; only validated, redacted discriminants may enter diagnostics.
export function getSafeAiSdkErrorDiscriminants(source: unknown): SafeAiSdkErrorDiscriminants {
  const discriminants: SafeAiSdkErrorDiscriminants = {}

  if (source === null || typeof source !== 'object') return discriminants
  // oxlint-disable-next-line quality/no-unsafe-dictionary-type -- SAFETY: Only the object container is checked; native SDK extensions are validated field by field before redaction.
  const record = source as Record<string, unknown>

  for (const field of SAFE_AI_SDK_STRING_FIELDS) {
    if (typeof record[field] === 'string') {
      discriminants[field] = getSafeProviderErrorMessage({ message: record[field] })
    }
  }

  for (const field of ['availableProviders', 'availableTools'] as const) {
    const value = record[field]

    if (value === null) discriminants[field] = null

    if (Array.isArray(value) && value.every((item) => typeof item === 'string')) {
      discriminants[field] = value.map((item) => getSafeProviderErrorMessage({ message: item }))
    }
  }

  for (const field of ['statusCode', 'maxEmbeddingsPerCall'] as const) {
    const value = record[field]

    if (value === null || typeof value === 'number') discriminants[field] = value
  }

  if (typeof record.isRetryable === 'boolean') discriminants.isRetryable = record.isRetryable

  return discriminants
}

// oxlint-disable-next-line quality/no-unknown-parameters -- APICallError.cause can be any thrown value; SDK instance guards identify the supported response failures.
function sdkResponseDiagnostic(error: unknown): string | undefined {
  if (EmptyResponseBodyError.isInstance(error)) return EMPTY_RESPONSE_MESSAGE

  if (JSONParseError.isInstance(error)) return INVALID_JSON_MESSAGE

  if (TypeValidationError.isInstance(error)) return INVALID_STRUCTURE_MESSAGE

  return undefined
}

function isEncodedJsonParseError(value: Serializable, decodeDepth = 0): boolean {
  if (typeof value === 'string') {
    if (value.length > MAX_PROVIDER_ERROR_INPUT_LENGTH || decodeDepth >= MAX_PROVIDER_ERROR_DECODE_DEPTH) return false

    try {
      return isEncodedJsonParseError(JSON.parse(value), decodeDepth + 1)
    } catch {
      return false
    }
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value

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
  const diagnostic = sdkResponseDiagnostic(error)

  const identity: Pick<SerializedError, 'name' | 'message'> & Partial<Pick<SerializedError, 'providerErrorCategory'>> =
    {
      name: getSafeProviderErrorMessage({ message: error.name }),
      message: diagnostic ?? getSafeProviderErrorMessage({ message: error.message })
    }

  if (diagnostic) identity.providerErrorCategory = 'parse'

  const serialized: SerializedError = {
    ...identity,
    stack: null,
    cause: null,
    ...getSafeAiSdkErrorDiscriminants(error)
  }

  if (RetryError.isInstance(error)) {
    serialized.lastError = serializeNestedProviderErrorAtDepth(error.lastError, depth + 1)
    serialized.errors = error.errors.map((nested) => serializeNestedProviderErrorAtDepth(nested, depth + 1))
  }

  return serialized
}

// oxlint-disable-next-line quality/no-unknown-parameters -- SDK retry errors contain arbitrary lastError/errors values; recognize supported errors and discard other values within the recursion limit.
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

    return {
      name: value.name,
      message,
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

// oxlint-disable-next-line quality/no-unknown-parameters -- Main and renderer error serializers pass SDK failures or raw retry.lastError values; the bounded serializer validates and redacts them.
export function serializeNestedProviderError(value: unknown): Serializable {
  return serializeNestedProviderErrorAtDepth(value, 0)
}
