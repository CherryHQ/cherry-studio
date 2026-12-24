import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import { JSONRPC_VERSION, ProtocolErrorCode } from '@modelcontextprotocol/server'
import { APICallError, TypeValidationError } from 'ai'
import { ElysiaCustomStatusResponse, type ErrorHandler, ValidationError } from 'elysia'

import { loggerService } from '@logger'
import { getTerminalModelError } from '@main/ai/utils/retryError'
import { isDev } from '@main/core/platform'
import {
  extractProviderErrorFromValidationValue,
  getSafeProviderErrorMessage,
  PROXY_413_ERROR_MESSAGE
} from '@shared/ai/providerError'
import { DataApiError } from '@shared/data/api/errors'
import type { SerializedError } from '@shared/types/error'
import { GROK_SESSION_SUMMARY_PATH } from '@shared/utils/apiGateway'
import { redactSecretTokens } from '@shared/utils/redaction'

import type { OutputFormat } from './adapters'

const logger = loggerService.withContext('ApiGatewayErrors')

const providerDetails = Symbol('internal provider details')
type ProviderDetails = {
  body: Record<string, unknown>
  error: Record<string, unknown>
  headers: Record<string, string>
  nonJsonProxy413?: boolean
}
type InternalError = SerializedError & { [providerDetails]: ProviderDetails }

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

function contentTypeOf(headers: Record<string, string> | undefined): string | undefined {
  const header = Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'content-type')
  return header?.[1].split(';', 1)[0].trim().toLowerCase()
}

function isJsonContentType(mediaType: string): boolean {
  return mediaType === 'application/json' || mediaType.endsWith('+json')
}

function isNonJsonProxy413Error(api: unknown): boolean {
  if (!APICallError.isInstance(api) || api.statusCode !== 413 || api.data !== undefined) return false
  const body = api.responseBody?.trim()
  if (body) {
    try {
      JSON.parse(body)
      return false
    } catch {
      return true
    }
  }
  const mediaType = contentTypeOf(api.responseHeaders)
  return !!mediaType && !isJsonContentType(mediaType)
}

function isUpstreamDnsError(error: unknown): boolean {
  error = getTerminalModelError(error)
  for (let depth = 0; depth < 8 && error && typeof error === 'object'; depth++) {
    const current = record(error)
    if (!current) return false
    if (typeof current.status === 'number' || typeof current.statusCode === 'number') return false
    if (current.errorSource === 'local') return false
    if (
      current.code === 'ENOTFOUND' ||
      current.code === 'EAI_AGAIN' ||
      (typeof current.message === 'string' && /^net::ERR_NAME_NOT_RESOLVED(?:$|\s)/.test(current.message))
    )
      return true
    error = current.cause
  }
  return false
}

/** Classify transport failures before serialization discards their cause. */
export function providerGatewayError(error: unknown, fallback: SerializedError, internal = false): SerializedError {
  if (
    typeof fallback.status !== 'number' &&
    typeof fallback.statusCode !== 'number' &&
    fallback.errorSource !== 'local' &&
    (!fallback.providerErrorCategory ||
      fallback.providerErrorCategory === 'unknown' ||
      fallback.providerErrorCategory === 'network') &&
    isUpstreamDnsError(error ?? fallback)
  ) {
    return {
      name: 'UpstreamDnsError',
      message: 'Upstream DNS resolution failed',
      stack: null,
      statusCode: 502,
      code: 'upstream_dns_error'
    }
  }
  return internal ? internalGatewayError(error, fallback) : fallback
}

/** Retain provider response details only for authenticated in-process runtime requests. */
export function internalGatewayError(error: unknown, fallback: SerializedError): SerializedError {
  error = getTerminalModelError(error)
  if (TypeValidationError.isInstance(error)) {
    const providerError = extractProviderErrorFromValidationValue(error.value)
    if (providerError) {
      const errorBody: Record<string, unknown> = {
        ...(providerError.type && { type: providerError.type }),
        ...(providerError.code !== undefined && { code: providerError.code }),
        message: providerError.message
      }
      return {
        ...fallback,
        ...(providerError.status !== undefined && { statusCode: providerError.status }),
        message: providerError.message,
        ...(providerError.category !== 'unknown' && { providerErrorCategory: providerError.category }),
        [providerDetails]: { body: { error: errorBody }, error: errorBody, headers: {} }
      }
    }
  }
  if (!(error instanceof Error) && !APICallError.isInstance(error)) return fallback
  const api = APICallError.isInstance(error) ? error : undefined
  const nonJsonProxy413 = isNonJsonProxy413Error(api)
  let body: Record<string, unknown>
  if (nonJsonProxy413) {
    body = { message: PROXY_413_ERROR_MESSAGE }
  } else {
    try {
      body = record(JSON.parse(api?.responseBody ?? '')) ?? {}
    } catch {
      body = record(api?.data) ?? (api?.responseBody ? { message: api.responseBody } : {})
    }
  }
  const cause = error.cause instanceof Error ? error.cause : undefined
  const causeCode = record(cause)?.code
  const headers = Object.fromEntries(
    Object.entries(api?.responseHeaders ?? {}).filter(([name]) =>
      /^(retry-after|request-id|x-request-id|(?:x-|anthropic-)?ratelimit-[a-z0-9-]+)$/i.test(name)
    )
  )
  const detail = {
    ...(causeCode !== undefined && { code: causeCode }),
    ...(record(body.error) ?? body),
    ...(cause && {
      cause: { name: cause.name, message: cause.message, ...(typeof causeCode === 'string' && { code: causeCode }) }
    })
  }
  return {
    ...fallback,
    ...(api?.statusCode !== undefined && { statusCode: api.statusCode }),
    message: nonJsonProxy413 ? PROXY_413_ERROR_MESSAGE : error.message,
    [providerDetails]: { body, error: detail, headers, ...(nonJsonProxy413 && { nonJsonProxy413 }) }
  }
}

function detailsOf(error: unknown): ProviderDetails | undefined {
  return error !== null && typeof error === 'object' ? (error as InternalError)[providerDetails] : undefined
}

/** Preserve the HTTP dialect's error semantics without encoding a response body. */
export function objectGatewayError(error: unknown, fallback: SerializedError, format: OutputFormat): Error {
  error = getTerminalModelError(error)
  if (UnsupportedFunctionalityError.isInstance(error)) return error
  const status = extractError(error).status
  const retained = {
    ...providerGatewayError(error, fallback, true),
    ...(status !== undefined && { statusCode: status })
  }
  const { statusCode, errorResponse } =
    format === 'anthropic'
      ? transformAnthropicError(retained)
      : format === 'gemini'
        ? transformGoogleError(retained)
        : transformOpenAiError(retained)
  return Object.assign(new Error(errorResponse.error.message), {
    status: statusCode,
    error: errorResponse,
    headers: new Headers(detailsOf(retained)?.headers)
  })
}

type GatewayErrorContext = Parameters<ErrorHandler<{ DATA_API: DataApiError }>>[0]

const messageOf = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback

/** Map an HTTP status to the provider-dialect error `type`. */
const typeForStatus = (status: number): string => {
  if (status === 401 || status === 403) return 'authentication_error'
  if (status === 404) return 'not_found_error'
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'server_error'
  return 'invalid_request_error'
}

/** Anthropic dialect envelope. */
const anthropicEnvelope = (type: string, message: string) => ({ type: 'error' as const, error: { type, message } })

/** OpenAI dialect envelope. */
const openaiEnvelope = (type: string, message: string, code: string) => ({ error: { message, type, code } })

/** Cherry REST envelope — mirrors the v2 `DataApiError` vocabulary. */
const restEnvelope = (code: string, message: string, details?: Record<string, unknown>) => ({
  error: { code, message, ...(details ? { details } : {}) }
})

/**
 * JSON-RPC 2.0 error envelope for the MCP proxy. Not typed as the SDK's
 * `JSONRPCErrorResponse`: that type declares `id?: string | number`, while the SDK's own
 * Streamable HTTP transport writes `id: null` for errors with no request to attribute
 * them to. The wire shape a client sees is what has to match, so it wins over the type.
 */
export const MCP_TRANSPORT_ERROR = -32000

export const jsonRpcEnvelope = (code: ProtocolErrorCode | typeof MCP_TRANSPORT_ERROR, message: string) => ({
  jsonrpc: JSONRPC_VERSION,
  error: { code, message },
  id: null
})

/** Google (Gemini) dialect envelope: `{ error: { code, message, status } }`. */
export const googleEnvelope = (httpStatus: number, message: string) => ({
  error: { code: httpStatus, message, status: googleStatusName(httpStatus) }
})

/** Map an HTTP status to the Google canonical `status` string. */
function googleStatusName(status: number): string {
  switch (status) {
    case 400:
      return 'INVALID_ARGUMENT'
    case 401:
      return 'UNAUTHENTICATED'
    case 403:
      return 'PERMISSION_DENIED'
    case 404:
      return 'NOT_FOUND'
    case 429:
      return 'RESOURCE_EXHAUSTED'
    case 500:
      return 'INTERNAL'
    case 503:
      return 'UNAVAILABLE'
    case 504:
      return 'DEADLINE_EXCEEDED'
    default:
      return status >= 500 ? 'INTERNAL' : 'INVALID_ARGUMENT'
  }
}

/**
 * Best-effort `{ status, message, type, name, code }` from any thrown value — a real `Error`,
 * an OpenAI / AI-SDK error, or a `SerializedError` plain object (carrying
 * `statusCode` / `message`, as produced by `AiStreamManager.onError` and thrown by
 * `processMessage`). Reads only status/message/type/name/code; the AI-SDK `APICallError`
 * extras (`stack`, `url`, `requestBodyValues`, `responseBody`, `responseHeaders`)
 * are intentionally ignored so they never reach the client.
 */
function extractError(error: unknown): {
  status?: number
  message?: string
  type?: string
  name?: string
  code?: string
  category?: string
  errorSource?: string
} {
  if (error === null || typeof error !== 'object') return {}
  const e = error as {
    name?: unknown
    code?: unknown
    status?: unknown
    statusCode?: unknown
    message?: unknown
    providerErrorCategory?: unknown
    errorSource?: unknown
    error?: { type?: unknown; message?: unknown }
  }
  // Prefer `status` (HTTP libs / OpenAI APIError), then `statusCode` (AI-SDK APICallError / SerializedError).
  const status = typeof e.status === 'number' ? e.status : typeof e.statusCode === 'number' ? e.statusCode : undefined
  // Prefer a structured provider message, then the error's own `message`.
  const message =
    typeof e.error?.message === 'string' ? e.error.message : typeof e.message === 'string' ? e.message : undefined
  const type = typeof e.error?.type === 'string' ? e.error.type : undefined
  const name = typeof e.name === 'string' ? e.name : undefined
  const code = typeof e.code === 'string' ? e.code : undefined
  const category = typeof e.providerErrorCategory === 'string' ? e.providerErrorCategory : undefined
  const errorSource = typeof e.errorSource === 'string' ? e.errorSource : undefined
  return { status, message, type, name, code, category, errorSource }
}

/**
 * Resolve the client-facing message. Provider errors (those carrying a real HTTP
 * status) surface their own message — that's the v1 passthrough behaviour, and the
 * message is not the leak this guards against (the AI-SDK extras are, and those are
 * dropped in `extractError`). Unexpected internal errors (no status) are gated
 * behind `isDev` so internal detail never ships to clients in production.
 */
function safeMessage(status: number | undefined, message: string | undefined): string {
  const fallback = 'Internal server error'
  if (status !== undefined) return message && message.length > 0 ? message : fallback
  return isDev && message && message.length > 0 ? message : fallback
}

function publicContextOverflowMessage(message: string | undefined): string {
  const detail =
    getSafeProviderErrorMessage({ message: redactSecretTokens(message ?? '') }) || 'Context length exceeded'
  return `context_length_exceeded: ${detail}`
}

function normalizeProviderError(error: unknown): {
  statusCode: number
  message: string
  type?: string
  category?: string
} {
  const extracted = extractError(error)
  const details = detailsOf(error)
  const { status, name, code, category, errorSource } = extracted
  const message = typeof details?.error.message === 'string' ? details.error.message : extracted.message
  const type = typeof details?.error.type === 'string' ? details.error.type : extracted.type
  if (status !== undefined)
    return {
      statusCode: status >= 200 && status < 300 ? 502 : status,
      message:
        !details && status === 400 && category === 'context_length'
          ? publicContextOverflowMessage(message)
          : safeMessage(status, message),
      type,
      category
    }
  if (name === 'AI_InvalidArgumentError' || UnsupportedFunctionalityError.isInstance(error)) {
    return { statusCode: 400, message: getSafeProviderErrorMessage({ message }) || 'Invalid request parameters', type }
  }
  if (
    name === 'TimeoutError' ||
    message === 'Upstream idle timeout exceeded' ||
    message === 'Stream idle timeout exceeded' ||
    message === 'Idle timeout exceeded'
  ) {
    return { statusCode: 504, message: 'Upstream request timed out', type }
  }
  if (name === 'AbortError' || name === 'ResponseAborted' || code === 'ABORT_ERR') {
    return { statusCode: 504, message: 'Upstream stream aborted', type }
  }
  // Surface upstream malformed response payloads as 502 Bad Gateway instead of local 500.
  if (errorSource !== 'local' && name === 'AI_InvalidResponseDataError') {
    return {
      statusCode: 502,
      message: details && message ? message : 'Upstream provider returned malformed response data',
      type
    }
  }
  if (errorSource !== 'local' && category === 'context_length') {
    return {
      statusCode: 400,
      message: details
        ? getSafeProviderErrorMessage({ message }) || 'Context length exceeded'
        : publicContextOverflowMessage(message),
      type,
      category
    }
  }
  return { statusCode: 500, message: details && message ? message : safeMessage(undefined, message), type }
}

/** Anthropic error `type` for a status (the Anthropic vocabulary uses `api_error` for 5xx). */
const anthropicTypeForStatus = (status: number): string => {
  if (status === 401 || status === 403) return 'authentication_error'
  if (status === 404) return 'not_found_error'
  if (status === 413) return 'request_too_large'
  if (status === 429) return 'rate_limit_error'
  if (status >= 500) return 'api_error'
  return 'invalid_request_error'
}

// vLLM: https://github.com/vllm-project/vllm/blob/b5b9f7982cc82a2925e6f83cbe2e9b39aaf7fb47/vllm/renderers/params.py#L544-L548
// llama.cpp: https://github.com/ggml-org/llama.cpp/blob/65758d01f5eee145e71e3e903d930574cb5d523e/tools/server/server-context.cpp#L4041-L4043
// CherryAI default model: "The input (N tokens) is longer than the model's context length (M tokens)".
const overflowLimit = /(?:maximum context length is|available context size \(|context length \()\s*([\d,]+) tokens/i
const overflowRequest =
  /(?:resulted in|you requested|request has|contains(?: at least)?|request \(|input \()\s*([\d,]+) (?:input )?tokens/i

// Claude Code sizes an overflow (and its reactive compaction) only from Anthropic's `N tokens > M` wording.
function anthropicOverflowMessage(message: string): string {
  const limit = Number(overflowLimit.exec(message)?.[1].replaceAll(',', ''))
  const requested = Number(overflowRequest.exec(message)?.[1].replaceAll(',', ''))
  return requested > limit
    ? `Prompt is too long: ${requested} tokens > ${limit} maximum. ${message}`
    : `Prompt is too long: ${message}`
}

/**
 * Shape an unknown provider/runtime error into the Anthropic error envelope.
 * Inlined from the former `MessagesService`. Status-driven so it correctly maps the
 * `SerializedError` plain objects `processMessage` now throws (which carry
 * `statusCode`, not `status`) instead of flattening every provider error to 500.
 */
function transformAnthropicError(
  error: unknown,
  options?: { adaptNonJsonProxy413?: boolean }
): {
  statusCode: number
  errorResponse: { type: 'error'; error: { type: string; message: string; requestId?: string } }
} {
  const { statusCode, message, type, category } = normalizeProviderError(error)
  const details = detailsOf(error)
  const errorType = type ?? anthropicTypeForStatus(statusCode)
  const clientMessage =
    details &&
    statusCode === 400 &&
    category === 'context_length' &&
    !message.toLowerCase().includes('prompt is too long')
      ? anthropicOverflowMessage(message)
      : message
  const requestId =
    error !== null && typeof error === 'object' && typeof (error as { request_id?: unknown }).request_id === 'string'
      ? (error as { request_id: string }).request_id
      : undefined
  if (options?.adaptNonJsonProxy413 === true && details?.nonJsonProxy413 === true && statusCode === 413) {
    return {
      statusCode: 400,
      errorResponse: {
        type: 'error',
        error: { type: 'invalid_request_error', message: PROXY_413_ERROR_MESSAGE, ...(requestId && { requestId }) }
      }
    }
  }
  return {
    statusCode,
    errorResponse: {
      ...details?.body,
      type: 'error',
      error: { ...details?.error, type: errorType, message: clientMessage, ...(requestId && { requestId }) }
    }
  }
}

/** OpenAI error `{ type, code }` for a status. */
const openaiTypeAndCodeForStatus = (status: number): { type: string; code: string } => {
  if (status === 401) return { type: 'authentication_error', code: 'invalid_api_key' }
  if (status === 403) return { type: 'forbidden_error', code: 'forbidden' }
  if (status === 404) return { type: 'not_found_error', code: 'not_found' }
  if (status === 429) return { type: 'rate_limit_error', code: 'rate_limit_exceeded' }
  if (status >= 500) return { type: 'server_error', code: 'internal_error' }
  return { type: 'invalid_request_error', code: 'bad_request' }
}

/**
 * Shape an unknown provider/runtime error into the OpenAI error envelope (used by
 * `/v1/chat` and `/v1/responses`). Replaces the former `ResponsesService.transformError`:
 * status-driven rather than `instanceof OpenAI.APIError` + message regex, so it
 * correctly maps the `SerializedError` plain objects `processMessage` now throws.
 */
function transformOpenAiError(error: unknown): {
  statusCode: number
  errorResponse: { error: { message: string; type: string; code: string | null } }
} {
  const { statusCode, message, category } = normalizeProviderError(error)
  const dns = extractError(error).code === 'upstream_dns_error' && statusCode === 502
  const details = detailsOf(error)
  // OpenAI's own quota code: clients such as Pi treat it as final instead of retrying a rate limit.
  const { type, code } = dns
    ? { type: 'server_error', code: 'upstream_dns_error' }
    : category === 'quota'
      ? { type: 'insufficient_quota', code: 'insufficient_quota' }
      : statusCode === 400 && category === 'context_length'
        ? { type: 'invalid_request_error', code: 'context_length_exceeded' }
        : openaiTypeAndCodeForStatus(statusCode)
  return {
    statusCode,
    errorResponse: {
      ...details?.body,
      error: {
        ...details?.error,
        message,
        type: typeof details?.error.type === 'string' ? details.error.type : type,
        code: typeof details?.error.code === 'string' || details?.error.code === null ? details.error.code : code
      }
    }
  }
}

/**
 * Shape an unknown provider/runtime error into the Google (Gemini) error envelope
 * (used by `/v1beta`). Status-driven, mirroring the other transformers, so it maps
 * the `SerializedError` plain objects `processMessage` throws (which carry
 * `statusCode`, not `status`) correctly instead of flattening everything to 500.
 */
function transformGoogleError(error: unknown): {
  statusCode: number
  errorResponse: { error: { code: number; message: string; status: string } }
} {
  const { statusCode, message } = normalizeProviderError(error)
  const details = detailsOf(error)
  return {
    statusCode,
    errorResponse: {
      ...details?.body,
      error: {
        ...details?.error,
        ...(typeof details?.error.code === 'string' && { provider_code: details.error.code }),
        ...googleEnvelope(statusCode, message).error
      }
    }
  }
}

/**
 * Build a per-dialect SSE error frame for a terminal stream error or idle-timeout.
 * Reuses the same envelopes the HTTP handlers emit (message/type only — never the
 * AI-SDK error extras), so the streaming and non-streaming error shapes match and
 * neither leaks `stack` / `url` / request/response bodies to the client.
 */
export function buildStreamErrorFrame(outputFormat: OutputFormat, error: unknown): string {
  if (outputFormat === 'anthropic') {
    const { errorResponse } = transformAnthropicError(error, { adaptNonJsonProxy413: true })
    return `event: error\ndata: ${JSON.stringify(errorResponse)}\n\n`
  }
  if (outputFormat === 'gemini') {
    // Gemini SSE delivers a mid-stream error as a plain `data:` frame carrying the
    // standard error envelope (no named event).
    const { errorResponse } = transformGoogleError(error)
    return `data: ${JSON.stringify(errorResponse)}\n\n`
  }
  const { errorResponse } = transformOpenAiError(error)
  if (outputFormat === 'openai-responses') {
    // Responses streams use named events; `type: 'error'` is the event discriminator,
    // distinct from the OpenAI error `type` (carried as part of the message envelope).
    const { message, code } = errorResponse.error
    const details = detailsOf(error)
    return `event: error\ndata: ${JSON.stringify({ ...details?.body, type: 'error', code, message, ...(details && { error: errorResponse.error }) })}\n\n`
  }
  return `data: ${JSON.stringify(errorResponse)}\n\n`
}

/**
 * Anthropic-dialect error handler (`/v1/messages`). Shapes built-in failures and
 * `DataApiError`s into the Anthropic envelope; delegates provider/runtime errors
 * to `transformAnthropicError`.
 */
export function anthropicErrorHandler({ code, error, status }: GatewayErrorContext) {
  if (code === 'VALIDATION') {
    const issue = error instanceof ValidationError ? error.all[0] : undefined
    const message = issue ? `${issue.path}: ${issue.message}` : 'Invalid request parameters'
    return status(400, anthropicEnvelope('invalid_request_error', message))
  }
  if (code === 'NOT_FOUND') {
    return status(404, anthropicEnvelope('not_found_error', 'Not found'))
  }
  if (code === 'PARSE') {
    return status(400, anthropicEnvelope('invalid_request_error', 'Malformed request body'))
  }
  if (error instanceof DataApiError) {
    return status(error.status, anthropicEnvelope(typeForStatus(error.status), error.message))
  }

  logger.error('API gateway request error', { code, error })
  const { statusCode, errorResponse } = transformAnthropicError(error, { adaptNonJsonProxy413: true })
  return status(statusCode, errorResponse)
}

/**
 * OpenAI-dialect error handler (`/v1/chat`, `/v1/responses`). Shapes built-in
 * failures and `DataApiError`s into the OpenAI envelope; delegates
 * provider/runtime errors to `transformOpenAiError`.
 */
export function openaiErrorHandler({ code, error, status }: GatewayErrorContext) {
  if (code === 'VALIDATION') {
    return status(
      400,
      openaiEnvelope('invalid_request_error', messageOf(error, 'Invalid request parameters'), 'invalid_parameters')
    )
  }
  if (code === 'NOT_FOUND') {
    return status(404, openaiEnvelope('not_found_error', 'Not found', 'not_found'))
  }
  if (code === 'PARSE') {
    return status(400, openaiEnvelope('invalid_request_error', 'Malformed request body', 'parse_error'))
  }
  if (error instanceof DataApiError) {
    return status(error.status, openaiEnvelope(typeForStatus(error.status), error.message, error.code.toLowerCase()))
  }

  logger.error('API gateway request error', { code, error })
  const { statusCode, errorResponse } = transformOpenAiError(error)
  return status(statusCode, errorResponse)
}

/**
 * Google-dialect error handler (`/v1beta`). Shapes built-in failures and
 * `DataApiError`s into the Google envelope; delegates provider/runtime errors to
 * `transformGoogleError`.
 */
export function googleErrorHandler({ code, error, status }: GatewayErrorContext) {
  if (code === 'VALIDATION') {
    return status(400, googleEnvelope(400, messageOf(error, 'Invalid request parameters')))
  }
  if (code === 'NOT_FOUND') {
    return status(404, googleEnvelope(404, 'Not found'))
  }
  if (code === 'PARSE') {
    return status(400, googleEnvelope(400, 'Malformed request body'))
  }
  if (error instanceof DataApiError) {
    return status(error.status, googleEnvelope(error.status, error.message))
  }

  logger.error('API gateway request error', { code, error })
  const { statusCode, errorResponse } = transformGoogleError(error)
  return status(statusCode, errorResponse)
}

/**
 * Cherry REST error handler — for Cherry's own endpoints (`knowledge-bases`,
 * `models`) and the app-level fallback (`/health`, `/`, unmatched routes). Speaks
 * the same `{ error: { code, message, details? } }` vocabulary as the v2 data
 * layer (`ProtocolErrorCode` / `ERROR_STATUS_MAP`), so there is no provider delegate.
 */
export function restErrorHandler({ code, error, status }: GatewayErrorContext) {
  if (error instanceof DataApiError) {
    return status(error.status, restEnvelope(error.code, error.message, error.details as Record<string, unknown>))
  }
  if (code === 'VALIDATION') {
    return status(422, restEnvelope('VALIDATION_ERROR', messageOf(error, 'Invalid request parameters')))
  }
  if (code === 'NOT_FOUND') {
    return status(404, restEnvelope('NOT_FOUND', 'Not found'))
  }
  if (code === 'PARSE') {
    return status(400, restEnvelope('BAD_REQUEST', 'Malformed request body'))
  }

  // Preserve classified HTTP status from errors that carry it (e.g. idle timeout → 504).
  const explicitStatus = (error as { status?: number })?.status
  if (explicitStatus && explicitStatus >= 500 && explicitStatus !== 500) {
    const statusCode = explicitStatus
    return status(
      statusCode,
      restEnvelope(
        statusCode >= 503 ? 'SERVICE_UNAVAILABLE' : 'INTERNAL_SERVER_ERROR',
        isDev
          ? messageOf(error, `Server error ${statusCode}`)
          : statusCode === 504
            ? 'Upstream idle timeout exceeded'
            : 'Internal server error'
      )
    )
  }

  logger.error('API gateway request error', { code, error })
  // Don't leak raw internal error messages to clients in production.
  return status(
    500,
    restEnvelope('INTERNAL_SERVER_ERROR', isDev ? messageOf(error, 'Internal server error') : 'Internal server error')
  )
}

/**
 * MCP proxy dialect (`POST /v1/mcps/:id/mcp`). The peer is an MCP transport, not a REST
 * client, so a framework-level failure it never reaches the route for — a body Elysia
 * could not parse, an unknown server id — must still arrive as JSON-RPC.
 *
 * `MCP_TRANSPORT_ERROR` for the resource failures: `ProtocolErrorCode` names -32000
 * `ConnectionClosed`, which is not what happened, and it is the code both the SDK's
 * transport and this route's 403/405 responders already use for a transport-level refusal.
 */
function mcpErrorHandler({ code, error, status }: GatewayErrorContext) {
  if (code === 'PARSE') {
    return status(400, jsonRpcEnvelope(ProtocolErrorCode.ParseError, 'Parse error'))
  }
  if (code === 'VALIDATION') {
    return status(400, jsonRpcEnvelope(ProtocolErrorCode.InvalidRequest, messageOf(error, 'Invalid Request')))
  }
  if (code === 'NOT_FOUND') {
    return status(404, jsonRpcEnvelope(MCP_TRANSPORT_ERROR, 'Not found'))
  }
  if (error instanceof DataApiError) {
    return status(error.status, jsonRpcEnvelope(MCP_TRANSPORT_ERROR, error.message))
  }

  logger.error('API gateway request error', { code, error })
  return status(
    500,
    jsonRpcEnvelope(ProtocolErrorCode.InternalError, isDev ? messageOf(error, 'Internal error') : 'Internal error')
  )
}

/** Only the JSON-RPC proxy leaf speaks MCP; `/v1/mcps` and `/v1/mcps/:id` stay REST. */
const MCP_PROXY_PATH = /^\/v1\/mcps\/[^/]+\/mcp$/

/** Select the response dialect from the request path. */
function dialectForPath(request: Request): 'anthropic' | 'openai' | 'google' | 'mcp' | 'rest' {
  let pathname = ''
  try {
    pathname = new URL(request.url).pathname
  } catch {
    return 'rest'
  }
  if (pathname.startsWith('/v1/messages')) return 'anthropic'
  if (pathname === `/v1${GROK_SESSION_SUMMARY_PATH}/chat/completions`) return 'openai'
  if (pathname.startsWith('/v1/chat') || pathname.startsWith('/v1/responses')) return 'openai'
  if (pathname.startsWith('/v1beta')) return 'google'
  if (MCP_PROXY_PATH.test(pathname)) return 'mcp'
  return 'rest'
}

/**
 * Root `onError` for the whole app. Picks the dialect from the request path and
 * delegates to the matching handler. Registered once at the app level because
 * Elysia routes built-in/validation errors to the outermost handler — a scoped
 * per-group handler would be shadowed by this fallback.
 */
export function gatewayErrorHandler(ctx: GatewayErrorContext) {
  // Elysia wraps parser exceptions, including explicit HTTP responses, in ParseError.
  if (ctx.code === 'PARSE' && ctx.error.cause instanceof ElysiaCustomStatusResponse) {
    return ctx.error.cause
  }
  const details = detailsOf(ctx.error)
  if (details && ctx.set) Object.assign(ctx.set.headers, details.headers)
  switch (dialectForPath(ctx.request)) {
    case 'anthropic':
      return anthropicErrorHandler(ctx)
    case 'openai':
      return openaiErrorHandler(ctx)
    case 'google':
      return googleErrorHandler(ctx)
    case 'mcp':
      return mcpErrorHandler(ctx)
    default:
      return restErrorHandler(ctx)
  }
}
