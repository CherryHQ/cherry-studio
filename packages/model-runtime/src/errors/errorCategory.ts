import { isContextOverflowMessage } from './contextOverflow'

export const ERROR_CATEGORIES = [
  'auth',
  'bad_request',
  'permission',
  'region',
  'model',
  'quota',
  'rate_limit',
  'context_length',
  'prefill_memory',
  'payload',
  'network',
  'proxy',
  'stream',
  'content',
  'server',
  'deprecated',
  'knowledge',
  'ocr',
  'mcp',
  'dsh',
  'parse',
  'unknown'
] as const

export type ErrorCategory = (typeof ERROR_CATEGORIES)[number]

const CATEGORY_NAMES: ReadonlySet<string> = new Set(ERROR_CATEGORIES)

export function isErrorCategory(value: unknown): value is ErrorCategory {
  return typeof value === 'string' && CATEGORY_NAMES.has(value)
}

export function extractHttpStatus(text: string): number | undefined {
  const match =
    /(?:\bHTTP(?:\/\d+(?:\.\d+)?)?\s+|\bAPI Error:\s*)([45]\d{2})\b|\b(?:Request rejected|API error) \(([45]\d{2})\)|^\s*([45]\d{2}):/i.exec(
      text
    )
  return match ? Number(match[1] ?? match[2] ?? match[3]) : undefined
}

export function isGroqServiceTierPermissionErrorMessage(message: string): boolean {
  const msg = message.toLowerCase()
  return (
    msg.includes('console.groq.com') &&
    /\bservice_tier\s+[a-z0-9_-]+\s+is\s+not\s+available\s+for\s+this\s+org\b/.test(msg)
  )
}

function isQuotaExhaustionMessage(message: string): boolean {
  return (
    message.includes('quota') ||
    message.includes('insufficient_balance') ||
    message.includes('insufficient balance') ||
    message.includes('insufficient_credit') ||
    message.includes('insufficient credit') ||
    message.includes('credit balance is running low') ||
    message.includes('billing_hard_limit_reached') ||
    message.includes('requires more credits') ||
    message.includes('fewer max_tokens') ||
    message.includes('fewer max tokens') ||
    message.includes('can only afford') ||
    message.includes('余额不足')
  )
}

export function parseInsufficientCreditMaxTokens(text: string): { requested: number; affordable: number } | undefined {
  const msg = text.toLowerCase()
  if (!msg.includes('requires more credits') && !msg.includes('can only afford')) return undefined
  const match = /you requested up to\s+(\d+)[\s\S]{0,120}?can only afford\s+(\d+)/i.exec(text)
  if (!match) return undefined
  const requested = Number(match[1])
  const affordable = Number(match[2])
  if (!Number.isSafeInteger(requested) || !Number.isSafeInteger(affordable) || requested <= 0 || affordable < 0)
    return undefined
  return { requested, affordable }
}

export function isQuotaErrorMessage(message: string): boolean {
  const msg = message.toLowerCase()
  return isQuotaExhaustionMessage(msg) || msg.includes('billing') || msg.includes('payment')
}

export function isMcpErrorMessage(message: string): boolean {
  const msg = message.toLowerCase()

  // Tool-schema normalization errors mention MCP tool ids (mcp__server__tool) but are
  // request-validation failures, not connection failures (#26754).
  if (msg.includes('cannot be removed safely') || msg.includes('has an invalid maxlength')) {
    return false
  }

  if (
    msg.includes('mcp server') ||
    msg.includes('mcp connection') ||
    msg.includes('mcp error') ||
    msg.includes('mcp timeout') ||
    msg.includes('mcp transport') ||
    msg.includes('mcp client') ||
    msg.startsWith('mcp:') ||
    msg.startsWith('[mcp]')
  ) {
    return true
  }

  // Bare tool ids appear in unrelated errors; require failure semantics.
  if (!msg.includes('mcp_')) return false
  return (
    msg.includes('fail') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('connection') ||
    msg.includes('transport') ||
    msg.includes('unavailable') ||
    msg.includes('disconnected') ||
    msg.includes('refused') ||
    msg.includes('reset') ||
    msg.includes('closed') ||
    msg.includes('not connected') ||
    msg.includes('error')
  )
}

export function isDshErrorMessage(message: string): boolean {
  const msg = message.toLowerCase()
  return (
    msg.includes('deepseek harness startup timed out') ||
    msg.includes('deepseek harness web ui is unavailable') ||
    msg.includes('deepseek harness exited before it was ready') ||
    msg.includes('deepseek harness failed during startup')
  )
}

export function isProxyErrorMessage(message: string): boolean {
  const msg = message.toLowerCase()
  if (msg.includes('err_tunnel_connection_failed')) {
    return true
  }
  if (/\berr(?:_[a-z0-9]+)*_proxy(?:_[a-z0-9]+)*\b/.test(msg)) {
    return true
  }

  const normalized = msg.replace(/_/g, ' ')

  return (
    normalized.includes('err proxy') ||
    normalized.includes('proxy connection') ||
    normalized.includes('proxy response') ||
    normalized.includes('proxy error') ||
    normalized.includes('proxy refused') ||
    normalized.includes('proxy rejected') ||
    normalized.includes('connection to proxies')
  )
}

export interface ErrorCategoryInput {
  /** Message, response body and provider data joined; case-insensitive. */
  text?: string
  status?: number
  finishReason?: string
}

export function classifyErrorCategory({ text, status, finishReason }: ErrorCategoryInput): ErrorCategory {
  switch (finishReason?.toLowerCase()) {
    case 'content-filter':
    case 'content_filter':
    case 'safety':
    case 'recitation':
      return 'content'
  }

  if (status !== undefined && status >= 500 && status < 600) {
    return 'server'
  }

  const msg = (text ?? '').toLowerCase()

  if (status === undefined && /invalid input for tool [^\r\n]+?: json parsing failed:/u.test(msg)) {
    return 'parse'
  }

  if (
    msg.includes('unsupported_country') ||
    msg.includes('country, region') ||
    msg.includes('country/region') ||
    msg.includes('region not supported') ||
    msg.includes('not available in your region') ||
    msg.includes('not available in your country') ||
    msg.includes('not available in your location') ||
    msg.includes('not available in your area') ||
    msg.includes('not available in your territory') ||
    (msg.includes('territory') && (status === 403 || msg.includes('unsupported')))
  ) {
    return 'region'
  }

  if (
    msg.includes('unauthorized client') &&
    !msg.includes('invalid_api_key') &&
    !msg.includes('invalid api key') &&
    !msg.includes('api key is invalid') &&
    !msg.includes('incorrect api key')
  ) {
    return 'permission'
  }

  if (
    status === 401 ||
    msg.includes('api key is missing') ||
    msg.includes('missing api key') ||
    msg.includes('no api key') ||
    msg.includes('api_key_missing') ||
    msg.includes('invalid_api_key') ||
    msg.includes('invalid api key') ||
    msg.includes('api key is invalid') ||
    msg.includes('incorrect api key') ||
    msg.includes('authentication') ||
    msg.includes('unauthorized') ||
    msg.includes('unauthorised') ||
    msg.includes('not logged in')
  ) {
    return 'auth'
  }

  if (
    status === 404 ||
    msg.includes('model_not_found') ||
    /model\b.{0,80}(?:not found|does not exist|unavailable|no access)/.test(msg) ||
    (status === undefined && /\bprovider with id '.+?' not found\b/s.test(msg))
  ) {
    return 'model'
  }

  if (status === 402 || isQuotaExhaustionMessage(msg)) return 'quota'
  if (isGroqServiceTierPermissionErrorMessage(msg)) return 'permission'
  if (isQuotaErrorMessage(msg)) return 'quota'

  if (status === 403 || msg.includes('forbidden')) {
    return 'permission'
  }

  if (status !== 429 && /inlinedata.{0,80}not valid base64|image\/[a-z0-9.+-]+ inlinedata is not valid/.test(msg)) {
    return 'bad_request'
  }

  if (status === 429 || /rate[_ -]?limit/.test(msg) || msg.includes('too many requests')) {
    return 'rate_limit'
  }

  if (
    (status === undefined || status === 400) &&
    (msg.includes('omlx prefill memory guard rejected this prompt:') ||
      /(?:^|\n|"(?:code|omlx_code)"\s*:\s*")prefill_memory_exceeded(?=\n|$|")/.test(msg))
  ) {
    return 'prefill_memory'
  }

  if (isContextOverflowMessage(msg)) {
    return 'context_length'
  }

  if (
    status === 413 ||
    /(?<!\bresponse\s+(?:body\s+)?)\bpayload (?:is )?too large/.test(msg) ||
    msg.includes('request entity too large') ||
    /request decoded media exceeds vllm_max_media_request_decode_bytes[.=]/.test(msg) ||
    msg.includes('failed to buffer the request body: length limit exceeded')
  ) {
    return 'payload'
  }

  if (
    msg.includes('content_filter') ||
    msg.includes('content_policy') ||
    msg.includes('content_policy_violation') ||
    /safety(?![_ ]?settings?\b)/.test(msg) ||
    /\bresponse was blocked due to safety[_ ]settings\.?(?:$|"\s*[,}]| \(request id:)/m.test(msg) ||
    msg.includes('prohibited_content') ||
    msg.includes('responsible_ai') ||
    msg.includes('output_blocked') ||
    msg.includes('finishreason: safety') ||
    msg.includes('"safety"') ||
    msg.includes('recitation') ||
    msg.includes('blocked by safety') ||
    /\bcontent exists risk\b/.test(msg) ||
    /\bblocked by (?:our |the )?content filter(?:ing)?\b/.test(msg)
  ) {
    return 'content'
  }

  if (isMcpErrorMessage(msg)) {
    return 'mcp'
  }

  if (isDshErrorMessage(msg)) {
    return 'dsh'
  }

  if (msg.includes('ocr') || msg.includes('recognition failed') || msg.includes('engine not initialized')) {
    return 'ocr'
  }

  if (
    msg.includes('econnreset') ||
    msg.includes('connection reset') ||
    msg.includes('err_connection_reset') ||
    msg.includes('err_connection_closed') ||
    msg.includes('stream interrupted') ||
    msg.includes('stream closed') ||
    msg.includes('stream aborted') ||
    msg.includes('stream ended unexpectedly') ||
    msg.includes('premature close')
  ) {
    return 'stream'
  }

  if (
    /err_(?:cert|ssl)_[a-z0-9_]+/.test(msg) ||
    msg.includes('self_signed_cert') ||
    msg.includes('cert_has_expired') ||
    msg.includes('cert_altname') ||
    msg.includes('certificate_verify_failed') ||
    msg.includes('self signed certificate') ||
    msg.includes('self-signed certificate') ||
    msg.includes('unable to verify the first certificate') ||
    msg.includes('certificate has expired')
  ) {
    return 'proxy'
  }

  if (
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('und_err_socket') ||
    msg.includes('err_incomplete_chunked_encoding') ||
    msg.includes('err_connection_closed') ||
    msg.includes('err_connection_reset') ||
    msg.includes('err_empty_response') ||
    msg.includes('etimedout') ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    msg.includes('network') ||
    msg.includes('fetch failed') ||
    msg.includes('enotfound') ||
    msg.includes('err_name_not_resolved') ||
    msg.includes('err_name_resolution_failed') ||
    msg.includes('err_internet_disconnected') ||
    msg.includes('err_network_changed') ||
    msg.includes('err_address_unreachable') ||
    msg.includes('enetunreach') ||
    msg.includes('ehostunreach') ||
    msg.includes('eai_again') ||
    msg.includes('err_connection_refused') ||
    msg.includes('err_connection_timed_out') ||
    msg.includes('err_connection_aborted') ||
    msg.includes('err_timed_out')
  ) {
    return 'network'
  }

  if (
    msg.includes('err_ssl_client_auth_cert_needed') ||
    isProxyErrorMessage(msg) ||
    msg.includes('socks') ||
    msg.includes('certificate') ||
    msg.includes('self-signed') ||
    msg.includes('unable_to_verify_leaf_signature')
  ) {
    return 'proxy'
  }

  if (
    msg.includes('connectionrefused') ||
    msg.includes('connectionreset') ||
    msg.includes('hostunreachable') ||
    msg.includes('connectionaborted')
  ) {
    return 'network'
  }

  if (
    msg.includes('overloaded') ||
    msg.includes('overload') ||
    msg.includes('service unavailable') ||
    msg.includes('internal server error')
  ) {
    return 'server'
  }

  if (
    /\bmodel(?:\s+(?:`[^`\r\n]+`|'[^'\r\n]+'|"[^"\r\n]+"|[^\s`'",;]+))?\s+(?:has\s+been|have\s+been|is|are|was|will\s+be)\s+deprecated\b/.test(
      msg
    ) ||
    msg.includes('model has been retired') ||
    msg.includes('model is retired') ||
    msg.includes('model has been sunset') ||
    msg.includes('decommission')
  ) {
    return 'deprecated'
  }

  if (msg.includes('embedding') || msg.includes('vectorize') || msg.includes('knowledge base')) {
    return 'knowledge'
  }

  const requestParseFailure = msg.includes('failed to parse') && msg.includes('request')

  if (
    msg.includes('unexpected token') ||
    msg.includes('failed to process successful response') ||
    msg.includes('api returned an empty or malformed response') ||
    msg.includes('invalid response') ||
    msg.includes('parse error') ||
    (!requestParseFailure && msg.includes('failed to parse')) ||
    msg.includes('json parse') ||
    (msg.includes('invalid json') && !msg.includes('invalid json payload received')) ||
    msg.includes('malformed json') ||
    msg.includes('invalid input: expected object, received undefined') ||
    msg.includes('type validation failed:') ||
    msg.includes("expected 'function.name' to be a string.") ||
    msg.includes("expected 'id' to be a string.") ||
    msg.includes('response stream ended without a finish reason.')
  ) {
    return 'parse'
  }

  return status === 400 || (status === undefined && msg.includes('invalid_request_error')) ? 'bad_request' : 'unknown'
}
