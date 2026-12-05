import { isContextOverflowMessage } from '@cherrystudio/ai-core/contextOverflow'

// Single source of error-text recognition. Main classifies subprocess stderr, the renderer
// classifies provider responses; both must agree on precedence (region before 403, quota
// before 429, feature timeouts before generic network).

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
  'busy',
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

/**
 * Recover an HTTP status from free text. Only for sources without a structured status
 * (CLI stderr, stored job errors); callers holding a real status field must pass that instead.
 * The number must sit in HTTP syntax (`HTTP 429`, `API Error: 403`, `Request rejected (429)`,
 * `API error (401)`, a leading `403:` or a leading `Error code: 400`), so durations are ignored.
 */
export function extractHttpStatus(text: string): number | undefined {
  const match =
    /(?:\bHTTP(?:\/\d+(?:\.\d+)?)?\s+|\bAPI Error:\s*)([45]\d{2})\b|\b(?:Request rejected|API error) \(([45]\d{2})\)|^\s*(?:([45]\d{2}):|Error code:\s*([45]\d{2})(?=\s|:|$))/i.exec(
      text
    )
  return match ? Number(match[1] ?? match[2] ?? match[3] ?? match[4]) : undefined
}

/** Recover only a provider-request 400 prefix, never a status mentioned inside its diagnostic. */
export function extractProviderRequestStatus(text: string): 400 | undefined {
  return /^\s*(?:400:|HTTP(?:\/\d+(?:\.\d+)?)?\s+400\b|API Error:\s*400\b|Error code:\s*400(?=\s|:|$)|(?:Request rejected|API error) \(400\))/i.test(
    text
  )
    ? 400
    : undefined
}

export function isIncompleteMaxOutputTokensError(error: unknown): error is { message: string } {
  if (!error || typeof error !== 'object' || !('message' in error) || typeof error.message !== 'string') return false
  const { status, statusCode, providerErrorCategory } = error as Record<string, unknown>
  if (providerErrorCategory != null && providerErrorCategory !== 'unknown') return false
  const hasStatus = [status, statusCode].some(
    (value) => typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim()))
  )
  if (hasStatus) return false

  const message = error.message.trim().replace(/^error:\s*/i, '')
  return (
    /^(?:response\s+)?incomplete\s*:\s*max_output_tokens\.?$/i.test(message) ||
    /^(?:incomplete\s+response\s+returned|response\s+incomplete)\s*(?:[,:(]\s*)?reason\s*[:=]\s*max_output_tokens\)?\.?$/i.test(
      message
    )
  )
}

// Groq's entitlement response links to billing; the host confines this exception
// so other providers keep the existing billing classification.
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

/**
 * OpenRouter pre-authorises `input + max_tokens` at the output price and
 * rejects with 402 when the remaining credit covers fewer output tokens than
 * requested, e.g. "This request requires more credits, or fewer max_tokens.
 * You requested up to 65536 tokens, but can only afford 64571."
 * Returns the requested/affordable pair so callers can retry with the
 * affordable budget and surface both numbers instead of a generic
 * "quota exhausted" message (#25536).
 */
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
  // The harness service has its own startup failure family; these are runtime-local, never network.
  // Config-class failures (not installed, model disabled, user-cancelled) are deliberately NOT
  // matched: retry/restart guidance would mislead there.
  return (
    msg.includes('deepseek harness startup timed out') ||
    msg.includes('deepseek harness web ui is unavailable') ||
    msg.includes('deepseek harness exited before it was ready') ||
    msg.includes('deepseek harness failed during startup')
  )
}

export function isProxyErrorMessage(message: string): boolean {
  const msg = message.toLowerCase()
  // A failed proxy tunnel carries no `proxy` token (Chromium `ERR_TUNNEL_CONNECTION_FAILED`).
  if (msg.includes('err_tunnel_connection_failed')) {
    return true
  }
  // Underscore→space would split ERR_MANDATORY_PROXY_* into "err mandatory proxy".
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

export function isDashScopeModerationError(msg: string): boolean {
  return (
    /\binput text data may contain inappropriate content\b/.test(msg) ||
    /(?:^|"(?:code|type)\\?"\s*:\s*\\?")data_inspection_failed(?=$|\\?")/m.test(msg)
  )
}

/**
 * Agent-session busy rejections (host or native). These mean "the previous turn
 * is still running" — not a network interruption. Must win over the generic
 * `stream`/`network` transport buckets.
 *
 * Matches the external agent runtime's `RequestError -32600 / turn.agent_busy`
 * ("another turn is already in progress") as well as host-side busy guards
 * ("session is still busy", "still generating", "unavailable or busy").
 */
export function isBusyErrorMessage(message: string): boolean {
  const msg = message.toLowerCase()
  return (
    msg.includes('turn.agent_busy') ||
    msg.includes('agent_busy') ||
    msg.includes('another turn is already in progress') ||
    msg.includes('turn is already in progress') ||
    msg.includes('turn is still running') ||
    msg.includes('session is still busy') ||
    msg.includes('session still busy') ||
    msg.includes('conversation is still busy') ||
    msg.includes('conversation is still generating') ||
    msg.includes('still generating') ||
    msg.includes('unavailable or busy') ||
    msg.includes('is still busy') ||
    msg.includes('a turn is already active') ||
    msg.includes('turn already active')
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

  // A structured HTTP status outranks message-only category signals.
  if (status !== undefined && status >= 500 && status < 600) {
    return 'server'
  }

  const msg = (text ?? '').toLowerCase()

  // The SDK includes the tool input after this prefix, where arbitrary text can resemble other errors
  // (e.g. a truncated AskUserQuestion payload containing "connection reset"). Match the diagnostic
  // anywhere: diagnostics may wrap it with a localized stream banner ("响应传输中断… (Invalid input…)")
  // or an AI SDK RetryError prefix ("Failed after N attempts. Last error: Invalid input…").
  // Keeping this before transport branches distinguishes truncated tool output from a network
  // interruption (#25401).
  if (status === undefined && /invalid input for tool [^\r\n]+?: json parsing failed:/u.test(msg)) {
    return 'parse'
  }

  // Geo-block responses often use HTTP 403, so region signals must win over auth.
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

  // Client-refusal gateways reject third-party clients with auth-flavored wording that names
  // the CLIENT, not the key ("unauthorized client detected, contact support" — #21376). The
  // server is refusing this client outright, so claiming the key is invalid sends users off
  // regenerating working keys. A key MENTION under a client policy ("this api key does not
  // permit third-party clients") is still a refusal; only explicit invalidity phrases/codes
  // keep the auth bucket, so this sits before the generic auth branch and yields to them.
  if (
    msg.includes('unauthorized client') &&
    !msg.includes('invalid_api_key') &&
    !msg.includes('invalid api key') &&
    !msg.includes('api key is invalid') &&
    !msg.includes('incorrect api key')
  ) {
    return 'permission'
  }

  // Auth errors (401). 403 is handled below: a refused request is often unrelated to key
  // validity, so claiming the key is invalid sends users off regenerating working keys.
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

  // Model or local provider not found (404 / local DataApiError without HTTP status)
  if (
    status === 404 ||
    msg.includes('model_not_found') ||
    /model\b.{0,80}(?:not found|does not exist|unavailable|no access)/.test(msg) ||
    (status === undefined && /\bprovider with id '.+?' not found\b/s.test(msg))
  ) {
    return 'model'
  }

  // Explicit billing signals win over the HTTP 429 rate-limit default.
  if (status === 402 || isQuotaExhaustionMessage(msg)) return 'quota'
  if (isGroqServiceTierPermissionErrorMessage(msg)) return 'permission'
  if (isQuotaErrorMessage(msg)) return 'quota'

  // 403 = the request was refused, cause unspecified. Kept below region/model/quota because
  // those more specific causes also ship as 403.
  if (status === 403 || msg.includes('forbidden')) {
    return 'permission'
  }

  // Invalid inline image payloads are request errors; only a real 429 may carry rate-limit wording.
  if (status !== 429 && /inlinedata.{0,80}not valid base64|image\/[a-z0-9.+-]+ inlinedata is not valid/.test(msg)) {
    return 'bad_request'
  }

  // Rate limit (429 / "too many requests")
  if (status === 429 || /rate[_ -]?limit/.test(msg) || msg.includes('too many requests')) {
    return 'rate_limit'
  }

  // oMLX can reject prefill within the model's context window when the memory budget is exhausted.
  if (
    (status === undefined || status === 400) &&
    (msg.includes('omlx prefill memory guard rejected this prompt:') ||
      /(?:^|\n|"(?:code|omlx_code)"\s*:\s*")prefill_memory_exceeded(?=\n|$|")/.test(msg))
  ) {
    return 'prefill_memory'
  }

  // Context length exceeded
  if (isContextOverflowMessage(msg)) {
    return 'context_length'
  }

  // Payload too large (413)
  if (
    status === 413 ||
    /(?<!\bresponse\s+(?:body\s+)?)\bpayload (?:is )?too large/.test(msg) ||
    msg.includes('request entity too large') ||
    /request decoded media exceeds vllm_max_media_request_decode_bytes[.=]/.test(msg) ||
    msg.includes('failed to buffer the request body: length limit exceeded')
  ) {
    return 'payload'
  }

  // Content filter signals are provider-specific and do not consistently use HTTP 400.
  if (
    msg.includes('content_filter') ||
    msg.includes('content_policy') ||
    msg.includes('content_policy_violation') ||
    /safety(?![_ ]?settings?\b)/.test(msg) ||
    // Bare `safety_settings` / `safety settings` usually names a rejected request field;
    // match only explicit request/response block declarations (optional reason or request id).
    /\b(?:request|response) was blocked due to safety[_ ]settings(?:\.?(?:$|"\s*[,}]| \(request id:)|:)/m.test(msg) ||
    msg.includes('prohibited_content') ||
    msg.includes('responsible_ai') ||
    msg.includes('output_blocked') ||
    isDashScopeModerationError(msg) ||
    msg.includes('finishreason: safety') ||
    msg.includes('"safety"') ||
    msg.includes('recitation') ||
    msg.includes('blocked by safety') ||
    msg.includes('inappropriate input/output rejected for security reasons') ||
    /\bcontent exists risk\b/.test(msg) ||
    /\bblocked by (?:our |the )?content filter(?:ing)?\b/.test(msg)
  ) {
    return 'content'
  }

  // Feature-specific timeouts must win over generic network classification.
  if (isMcpErrorMessage(msg)) {
    return 'mcp'
  }

  if (isDshErrorMessage(msg)) {
    return 'dsh'
  }

  if (msg.includes('ocr') || msg.includes('recognition failed') || msg.includes('engine not initialized')) {
    return 'ocr'
  }

  // Agent-session busy must win over transport buckets: a busy rejection means
  // the previous turn is still running, not a network interruption.
  if (isBusyErrorMessage(msg)) {
    return 'busy'
  }

  // Require a transport-failure phrase instead of matching every mention of streaming.
  // Chromium codes use underscores, so they never match the space phrases above.
  // `ERR_CONNECTION_ABORTED` is intentionally not here: an aborted connection is a
  // `network` transport failure, classified with the timeout/failure codes below.
  if (
    msg.includes('econnreset') ||
    msg.includes('connection reset') ||
    msg.includes('err_connection_reset') ||
    msg.includes('err_connection_closed') ||
    /err_http2_[a-z0-9_]+/.test(msg) ||
    msg.includes('stream interrupted') ||
    msg.includes('stream closed') ||
    msg.includes('stream aborted') ||
    msg.includes('stream ended unexpectedly') ||
    msg.includes('premature close')
  ) {
    return 'stream'
  }

  // TLS certificate failures. Both vocabularies land here — Chromium's `net::ERR_CERT_*`
  // / `ERR_SSL_*` (Electron `net.fetch`, i.e. every provider request) and Node's OpenSSL
  // codes (undici, `https.Agent`) — and they must be checked before the generic transport
  // branch below, which matches the `fetch failed` wrapper both stacks wrap them in. In
  // practice this is an intercepting proxy or a corporate root CA missing from the trust
  // store, so the proxy settings page is the recovery path.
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

  // Network errors. Chromium `net::ERR_*` codes use underscores, matching the
  // anchors the diagnostics scanner already recognizes (see network.ts).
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

  // Proxy / SSL certificate errors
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

  // Embedded Claude Code runtime camel-case connection codes follow the proxy branch
  // so proxy evidence keeps winning.
  if (
    msg.includes('connectionrefused') ||
    msg.includes('connectionreset') ||
    msg.includes('hostunreachable') ||
    msg.includes('connectionaborted')
  ) {
    return 'network'
  }

  // Server errors (5xx / overloaded)
  if (
    msg.includes('overloaded') ||
    msg.includes('overload') ||
    msg.includes('service unavailable') ||
    msg.includes('internal server error')
  ) {
    return 'server'
  }

  // Require a model-specific phrase so deprecated parameters do not look like retired models.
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

  // Knowledge base / embedding
  if (msg.includes('embedding') || msg.includes('vectorize') || msg.includes('knowledge base')) {
    return 'knowledge'
  }

  // Response parse errors. A "failed to parse" that names the REQUEST is the upstream
  // rejecting our payload ("Failed to parse request body" — #22164), not a malformed AI
  // response, so it falls through to the request-failure branch instead.
  const requestParseFailure = msg.includes('failed to parse') && msg.includes('request')

  if (
    msg.includes('unexpected token') ||
    msg.includes('failed to process successful response') ||
    msg.includes('api returned an empty or malformed response') ||
    msg.includes('invalid response') ||
    msg.includes('parse error') ||
    (!requestParseFailure && msg.includes('failed to parse')) ||
    msg.includes('json parse') ||
    // Upstream "Invalid JSON payload received" (e.g. Google field rejections) is a request error, not a response parse failure.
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

  // Recover only a provider-request marker; HTTP codes inside a validation diagnostic name other resources.
  // Without structured status, the provider's invalid_request_error type remains a request rejection.
  const recoveredStatus = status ?? extractProviderRequestStatus(text ?? '')
  return recoveredStatus === 400 || (recoveredStatus === undefined && msg.includes('invalid_request_error'))
    ? 'bad_request'
    : 'unknown'
}
