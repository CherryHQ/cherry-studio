import { isContextOverflowMessage } from '@cherrystudio/ai-core/contextOverflow'

// Single source of error-text recognition. Main classifies subprocess stderr, the renderer
// classifies provider responses; both must agree on precedence (region before 403, quota
// before 429, feature timeouts before generic network).

const LOCAL_MEMORY_EXHAUSTION_RE =
  /too large for the available (?:vram|ram|resources)\b|\b(?:not enough|insufficient)\s+(?:vram|memory to (?:load|fit|run))\b|\bout of video memory\b|\b(?:cuda|vulkan|metal|hip|rocm|ggml|gpu)\s+out of memory\b|\b(?:vk::outofdevicememoryerror|error_out_of_device_memory|cudaerrormemoryallocation)\b|\bfailed to allocate\b.{0,60}\b(?:buffer|memory|vram|kv cache)\b/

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
  'insufficient_resources',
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

/** Recover only a leading HTTP 5xx status prefix, never a status mentioned inside prose. */
export function extractProviderServerStatus(text: string): number | undefined {
  const match =
    /^\s*(?:(5\d{2}):|HTTP(?:\/\d+(?:\.\d+)?)?\s+(5\d{2})\b|API Error:\s*(5\d{2})\b|Error code:\s*(5\d{2})(?=\s|:|$)|(?:Request rejected|API error) \((5\d{2})\))/i.exec(
      text
    )
  return match ? Number(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]) : undefined
}

const CHROMIUM_RESOURCE_ERROR_CODE_RE = /^net::ERR_(?:INSUFFICIENT_RESOURCES|OUT_OF_MEMORY)$/
const GATEWAY_500_ENVELOPE_RE = /^\s*500:\s*(\{[\s\S]*\})\s*$/

export function isChromiumResourceErrorCode(text: string): boolean {
  return CHROMIUM_RESOURCE_ERROR_CODE_RE.test(text)
}

export function extractGateway500ChromiumResourceError(text: string): string | undefined {
  const match = GATEWAY_500_ENVELOPE_RE.exec(text)
  if (!match) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(match[1])
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const envelope = parsed as Record<string, unknown>
  const errorObj = envelope.error
  if (!errorObj || typeof errorObj !== 'object' || Array.isArray(errorObj)) return undefined
  const error = errorObj as Record<string, unknown>
  if (typeof error.message !== 'string') return undefined
  const code = error.message.trim()
  if (!isChromiumResourceErrorCode(code)) return undefined

  const isOpenAi500 = error.type === 'server_error' && error.code === 'internal_error'
  const isAnthropic500 = envelope.type === 'error' && error.type === 'api_error'
  const isGemini500 = error.code === 500 && error.status === 'INTERNAL'
  return isOpenAi500 || isAnthropic500 || isGemini500 ? code : undefined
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

// A rate-limit response can name quota while stating that frequency is the actual cause (#23906).
// That statement outranks the Chinese phrases only; canonical English exhaustion still beats 429.
const RATE_LIMIT_STATEMENT = /rate[_ -]?limit|too many requests|频率过高|频率限制|过于频繁/i

function isQuotaExhaustionMessage(message: string): boolean {
  const chineseExhaustion =
    message.includes('余额不足') || message.includes('额度不足') || message.includes('预扣费额度失败')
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
    (chineseExhaustion && !RATE_LIMIT_STATEMENT.test(message))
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
  // Upgrade links in rate-limit responses do not establish an exhausted balance.
  const billingText = RATE_LIMIT_STATEMENT.test(msg) ? msg.replace(/https?:\/\/[^\s"'<>]+/g, '') : msg
  return isQuotaExhaustionMessage(msg) || billingText.includes('billing') || billingText.includes('payment')
}

// A provider that rejects the image data itself can still headline the error "too many requests".
// Only a real 429 may carry rate-limit wording; anything else here is a request error. Shared so the
// category and the diagnosis hints cannot drift apart again (#25923).
const INVALID_INLINE_IMAGE = /inlinedata.{0,80}not valid base64|image\/[a-z0-9.+-]+ inlinedata is not valid/

export function isInvalidInlineImageMessage(message: string, status?: number): boolean {
  return status !== 429 && INVALID_INLINE_IMAGE.test(message.toLowerCase())
}

const TOOL_SCHEMA_REJECTION_PATTERNS = [
  /\binvalid schema for function\b/i,
  /\bunsupported tool schema keyword\b/i,
  /\btools\[\d+\]\.function\.parameters\S*\s+contains unsupported field propertynames\b/i,
  /\bschema must have type ['"]object['"] and not have\b/i
] as const

export function isToolSchemaRejectionMessage(message: string): boolean {
  return TOOL_SCHEMA_REJECTION_PATTERNS.some((pattern) => pattern.test(message))
}

export function isMcpErrorMessage(message: string): boolean {
  const msg = message.toLowerCase()

  if (isToolSchemaRejectionMessage(msg)) {
    return false
  }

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

const QUOTE_PAIRS = new Map([
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’']
])

const JSON_ENVELOPE_PREFIX =
  /^\s*(?:data:[ \t]*|(?:(?:(?:compaction|summarization) failed|api error|error code|ai_apicallerror|error):\s*)*(?:http(?:\/\d+(?:\.\d+)?)?\s+)?[45]\d{2}(?:\s*[-:]\s*|\s+)|(?:ai_apicallerror|error):\s*)(?=[{[])/i

const VALIDATION_ADJECTIVES = '(?:invalid|unknown|unsupported|unexpected|unrecognized|disallowed|illegal|forbidden)'
const VALIDATION_NOUNS =
  '(?:request|input|body|json|schema|parameter|param|argument|arg|field|name|key|property|option|setting|value)'
const VALIDATION_TARGET = `(?:['"\`“‘]_['"\`”’]|[a-z0-9_.$[\\]-]+)`

const DIRECT_PARAMETER_QUOTE_PREFIX = new RegExp(
  `(?:^|[\\s(,;:/-])${VALIDATION_ADJECTIVES}\\s+(?:${VALIDATION_NOUNS}\\s+)+(?:(?:for|at|in|of|to)\\s+)?[:=]?\\s*$`,
  'i'
)

const ADJECTIVE_ONLY_QUOTE_PREFIX = new RegExp(`(?:^|[\\s(,;:/-])${VALIDATION_ADJECTIVES}\\s+$`, 'i')
const PARAMETER_NOUN_SUFFIX = new RegExp(`^\\s+(?:request\\s+)?${VALIDATION_NOUNS}\\b`, 'i')

const PARAMETER_TARGET_PREFIX = new RegExp(`(?:^|[\\s(,;:/-])${VALIDATION_NOUNS}\\s+$`, 'i')
const VALIDATION_TRAILING_SUFFIX = new RegExp(
  `^\\s+(?:is\\s+)?(?:${VALIDATION_ADJECTIVES}|not\\s+(?:valid|supported|allowed|recognized|found))\\b`,
  'i'
)

const PARAMETER_VALUE_DIAGNOSTIC_CLAUSE = new RegExp(
  `^\\s*(?:(?:api error|error(?: code)?|http(?:\\/\\d+(?:\\.\\d+)?)?)\\s*:?\\s*[45]?\\d{0,3}\\s*[-:]?\\s*)*(?:${VALIDATION_ADJECTIVES}\\s+(?:${VALIDATION_NOUNS}\\s+)+(?:(?:for|at|in|of|to)\\s+)?${VALIDATION_TARGET}(?:\\s*\\([^()\\r\\n]*\\))?|(?:${VALIDATION_NOUNS}\\s+(?:(?:for|of)\\s+)?)?${VALIDATION_TARGET}\\s+(?:is\\s+)?(?:${VALIDATION_ADJECTIVES}|not\\s+(?:valid|supported|allowed|recognized)))\\s*(?:[:：,=]\\s*|[:：]\\s*(?:['"\`“‘]_['"\`”’]\\s*,\\s*)+)$`,
  'i'
)

const VALUE_FOR_PARAMETER_CLAUSE = new RegExp(
  `^\\s*${VALIDATION_ADJECTIVES}\\s+(?:request\\s+)?value\\s+${VALIDATION_TARGET}\\s+(?:for|of|in|at)\\s+(?:${VALIDATION_NOUNS}\\s+)?$`,
  'i'
)

const ZH_PARAMETER_VALIDATION_CLAUSE = new RegExp(
  `^\\s*(?:参数(?:\\s*${VALIDATION_TARGET})?\\s*无效|无效(?:的)?参数(?:值)?)\\s*[:：]\\s*$`,
  'i'
)

const STRUCTURED_CODE_PARAM_COLON =
  /^\s*(?!(?:finish_?reason|reason|error|message|status|detail|warning)\b)[a-z_][a-z0-9_.$[\]-]*\s*[:：]\s*$/i
const STRUCTURED_CODE_VALUE_PREFIX =
  /(?:^|[\s(,;:])(?:received|got|actual|provided|given|input|param|parameter|field)\s*[:=]?\s*$/i

const PARAMETER_VALIDATION_DIAGNOSTIC_PATTERN = new RegExp(
  `\\b${VALIDATION_ADJECTIVES}\\s+(?:(?:request\\s+)?(?:value|parameter|param|argument|field|name)\\b|["'\`“‘][^\\s"'\`”’]+["'\`”’]\\s+value\\b)|\\b(?:invalid_value|invalid_parameter)\\b`,
  'i'
)

const PARAMETER_VALIDATION_CODE_PATTERN = /^(?:invalid_value|invalid_parameter)$/i

const SKIPPED_CONTENT_JSON_KEYS = new Set([
  'id',
  'request_id',
  'requestid',
  'model',
  'object',
  'param',
  'parameter',
  'loc',
  'input',
  'input_value',
  'value',
  'received',
  'actual',
  'requestbody',
  'requestbodyvalues'
])

const MAX_CONTENT_JSON_DEPTH = 5

function scanClauseStart(prefix: string, fromIndex: number): number {
  for (let i = fromIndex; i >= 0; i--) {
    const ch = prefix[i]
    if (ch === '\n' || ch === '\r' || ch === ';') {
      return i + 1
    }
    if (ch === '.' && (i === prefix.length - 1 || /\s/.test(prefix[i + 1])) && !(i > 0 && /\d/.test(prefix[i - 1]))) {
      return i + 1
    }
  }
  return 0
}

function currentDiagnosticClause(prefix: string): { clause: string; precedingPrefix: string } {
  const lineStart = Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r')) + 1
  if (prefix.slice(lineStart).trim().length > 0) {
    const clauseStart = scanClauseStart(prefix, prefix.length - 1)
    return { clause: prefix.slice(clauseStart), precedingPrefix: prefix.slice(0, clauseStart) }
  }
  // Preserve value-expectation context across line breaks after a value delimiter (e.g. ":\n  ").
  let lastNonWs = prefix.length - 1
  while (lastNonWs >= 0 && /\s/.test(prefix[lastNonWs])) lastNonWs--
  if (
    lastNonWs >= 0 &&
    (prefix[lastNonWs] === ':' || prefix[lastNonWs] === '：' || prefix[lastNonWs] === '=' || prefix[lastNonWs] === ',')
  ) {
    const clauseStart = scanClauseStart(prefix, lastNonWs)
    return { clause: prefix.slice(clauseStart), precedingPrefix: prefix.slice(0, clauseStart) }
  }
  return { clause: prefix.slice(lineStart), precedingPrefix: prefix.slice(0, lineStart) }
}

const VALUE_CONTINUATION_LABEL = /^\s*(?:received|got|actual|provided|given|input)\s*[:=]\s*$/i

function isParameterEchoQuote(
  clause: string,
  suffix: string,
  hasParameterValidationCode: boolean,
  precedingPrefix = ''
): boolean {
  if (DIRECT_PARAMETER_QUOTE_PREFIX.test(clause)) return true
  if (ADJECTIVE_ONLY_QUOTE_PREFIX.test(clause) && PARAMETER_NOUN_SUFFIX.test(suffix)) return true
  if (PARAMETER_TARGET_PREFIX.test(clause) && VALIDATION_TRAILING_SUFFIX.test(suffix)) return true
  if (
    PARAMETER_VALUE_DIAGNOSTIC_CLAUSE.test(clause) ||
    VALUE_FOR_PARAMETER_CLAUSE.test(clause) ||
    ZH_PARAMETER_VALIDATION_CLAUSE.test(clause)
  ) {
    return true
  }
  if (
    (hasParameterValidationCode || PARAMETER_VALIDATION_DIAGNOSTIC_PATTERN.test(clause)) &&
    STRUCTURED_CODE_VALUE_PREFIX.test(clause)
  ) {
    return true
  }
  if (VALUE_CONTINUATION_LABEL.test(clause)) {
    let prevEnd = precedingPrefix.length - 1
    while (prevEnd >= 0 && /\s/.test(precedingPrefix[prevEnd])) prevEnd--
    if (
      prevEnd >= 0 &&
      (precedingPrefix[prevEnd] === ';' ||
        (precedingPrefix[prevEnd] === '.' && !(prevEnd > 0 && /\d/.test(precedingPrefix[prevEnd - 1]))))
    ) {
      prevEnd--
    }
    while (prevEnd >= 0 && /\s/.test(precedingPrefix[prevEnd])) prevEnd--
    if (prevEnd >= 0) {
      const prevPrefix = precedingPrefix.slice(0, prevEnd + 1)
      const prevStart = scanClauseStart(prevPrefix, prevEnd)
      if (PARAMETER_VALIDATION_DIAGNOSTIC_PATTERN.test(prevPrefix.slice(prevStart))) {
        return true
      }
    }
  }
  return hasParameterValidationCode && STRUCTURED_CODE_PARAM_COLON.test(clause)
}

function maskParameterEchoQuotes(text: string, hasParameterValidationCode = false): string {
  // Cache nested quote matches so unmatched outer quotes never rescan the tail.
  const ends = new Map<number, number>()
  let result = ''
  let start = 0

  for (let i = 0; i < text.length; i++) {
    const open = text[i]
    if (open === '\\' && i + 1 < text.length) {
      i++
      continue
    }
    const close = QUOTE_PAIRS.get(open)
    if (!close) continue
    const single = open === "'" || open === '‘'
    if (single && i > 0 && /\w/.test(text[i - 1])) continue

    if (!ends.has(i)) {
      const stack = [i]
      for (let j = i + 1; j < text.length; j++) {
        if (text[j] === '\\' && j + 1 < text.length) {
          j++
          continue
        }
        if (text[j] === close) {
          if (single && /\w/.test(text[j - 1]) && /\w/.test(text[j + 1] ?? '')) continue
          const openIndex = stack.pop()
          if (openIndex !== undefined) ends.set(openIndex, j)
          if (!stack.length) break
        } else if (text[j] === open && !(single && /\w/.test(text[j - 1]))) {
          stack.push(j)
        }
      }
      for (const unmatched of stack) ends.set(unmatched, -1)
    }

    const end = ends.get(i) ?? -1
    if (end === -1) continue
    const { clause, precedingPrefix } = currentDiagnosticClause(result + text.slice(start, i))
    if (isParameterEchoQuote(clause, text.slice(end + 1), hasParameterValidationCode, precedingPrefix)) {
      result += `${text.slice(start, i + 1)}_${close}`
      start = end + 1
    }
    i = end
  }

  return result + text.slice(start)
}

function tryParseJsonEnvelope(text: string): { prefix: string; parsed: unknown } | undefined {
  const trimmed = text.trim()
  let prefix = ''
  let candidate = trimmed

  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    const match = JSON_ENVELOPE_PREFIX.exec(trimmed)
    if (!match) return undefined
    prefix = match[0]
    candidate = trimmed.slice(prefix.length)
  }

  if (!candidate.startsWith('{') && !candidate.startsWith('[')) return undefined
  try {
    return { prefix, parsed: JSON.parse(candidate) }
  } catch {
    return undefined
  }
}

interface ContentClassificationEvidence {
  prose: string
  unparsedProse: string
  structuredCodes: string[]
}

function collectJsonContentText(
  value: unknown,
  proseOut: string[],
  structuredCodes: string[],
  depth: number,
  hasParameterValidationCode: boolean,
  key?: string
): void {
  if (depth > MAX_CONTENT_JSON_DEPTH) return
  if (typeof value === 'string') {
    if (depth < MAX_CONTENT_JSON_DEPTH) {
      const nested = tryParseJsonEnvelope(value)
      if (nested) {
        const maskedPrefix = nested.prefix
          ? maskParameterEchoQuotes(nested.prefix, hasParameterValidationCode).trim()
          : ''
        if (maskedPrefix) proseOut.push(maskedPrefix)
        collectJsonContentText(nested.parsed, proseOut, structuredCodes, depth + 1, hasParameterValidationCode)
        return
      }
    }
    const masked = maskParameterEchoQuotes(value, hasParameterValidationCode)
    if (!masked) return
    if (key === 'code' || key === 'type') {
      structuredCodes.push(masked.trim())
      proseOut.push(`"${key}":"${masked}"`)
    } else {
      // Prevent embedded lines in decoded message fields from masquerading as standalone codes.
      proseOut.push(masked.replace(/^([ \t]*data_inspection_failed[ \t]*)$/gm, ': $1'))
    }
    return
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      collectJsonContentText(item, proseOut, structuredCodes, depth + 1, hasParameterValidationCode)
    }
    return
  }

  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const nextHasCode =
      hasParameterValidationCode ||
      [record.code, record.type].some(
        (entry) => typeof entry === 'string' && PARAMETER_VALIDATION_CODE_PATTERN.test(entry.trim())
      )
    for (const [entryKey, entryValue] of Object.entries(record)) {
      const lowerKey = entryKey.toLowerCase()
      if (SKIPPED_CONTENT_JSON_KEYS.has(lowerKey)) continue
      collectJsonContentText(entryValue, proseOut, structuredCodes, depth + 1, nextHasCode, lowerKey)
    }
  }
}

function analyzeContentClassificationText(
  msg: string,
  hasParameterValidationCode = false
): ContentClassificationEvidence {
  const whole = tryParseJsonEnvelope(msg)
  if (whole) {
    const proseOut: string[] = []
    const structuredCodes: string[] = []
    if (whole.prefix) proseOut.push(maskParameterEchoQuotes(whole.prefix, hasParameterValidationCode).trim())
    collectJsonContentText(whole.parsed, proseOut, structuredCodes, 0, hasParameterValidationCode)
    return {
      prose: proseOut.filter(Boolean).join('\n'),
      unparsedProse: '',
      structuredCodes
    }
  }

  if (!msg.includes('\n')) {
    const masked = maskParameterEchoQuotes(msg, hasParameterValidationCode)
    return { prose: masked, unparsedProse: masked, structuredCodes: [] }
  }

  const proseOut: string[] = []
  const unparsedOut: string[] = []
  const structuredCodes: string[] = []
  let proseLines: string[] = []
  const flushProse = () => {
    if (!proseLines.length) return
    const masked = maskParameterEchoQuotes(proseLines.join('\n'), hasParameterValidationCode)
    proseOut.push(masked)
    unparsedOut.push(masked)
    proseLines = []
  }

  for (const line of msg.split(/\r?\n/)) {
    const lineEnvelope = tryParseJsonEnvelope(line)
    if (lineEnvelope) {
      flushProse()
      if (lineEnvelope.prefix)
        proseOut.push(maskParameterEchoQuotes(lineEnvelope.prefix, hasParameterValidationCode).trim())
      collectJsonContentText(lineEnvelope.parsed, proseOut, structuredCodes, 0, hasParameterValidationCode)
    } else {
      proseLines.push(line)
    }
  }
  flushProse()

  return {
    prose: proseOut.filter(Boolean).join('\n'),
    unparsedProse: unparsedOut.filter(Boolean).join('\n'),
    structuredCodes
  }
}

function isDashScopeModerationEvidence(
  evidence: ContentClassificationEvidence,
  suppressUnparsedStandaloneCode: boolean
): boolean {
  if (/\binput (?:text )?data may contain inappropriate content\b/.test(evidence.prose)) {
    return true
  }
  if (evidence.structuredCodes.some((code) => code === 'data_inspection_failed' || code === 'datainspectionfailed')) {
    return true
  }
  // Only structured validation codes suppress standalone embedded data_inspection_failed text.
  return (
    !suppressUnparsedStandaloneCode &&
    /(?:^|"(?:code|type)\\?"\s*:\s*\\?")data_inspection_failed(?=$|\\?")/m.test(evidence.unparsedProse)
  )
}

export function isDashScopeModerationError(msg: string): boolean {
  return isDashScopeModerationEvidence(analyzeContentClassificationText(msg.toLowerCase()), false)
}

export interface ErrorCategoryInput {
  /** Message, response body and provider data joined; case-insensitive. */
  text?: string
  /** Structured provider `code`/`type` values, kept distinct from ordinary message text. */
  codes?: string
  status?: number
  finishReason?: string
}

// A retry or stream wrapper can precede the diagnostic. The remaining text is raw tool input.
export function getToolArgumentParseDiagnostic(text: string): string | undefined {
  return /invalid input for tool [a-z0-9_.-]+(?::[a-z0-9_.-]+)*: json parsing failed(?=:)/iu.exec(text)?.[0]
}

const TOOL_INPUT_HEADER_MARKER = 'invalid input for tool'
const TOOL_INPUT_HEADER_PREFIX_LIMIT = 512

// Linear bounded scan so large multiline errors never trigger regex backtracking.
function hasToolInputParseHeader(msg: string): boolean {
  const head = msg.slice(0, TOOL_INPUT_HEADER_PREFIX_LIMIT)
  const idx = head.indexOf(TOOL_INPUT_HEADER_MARKER)
  if (idx === -1) return false
  let cursor = idx - 1
  while (cursor >= 0 && (head[cursor] === ' ' || head[cursor] === '\t')) cursor -= 1
  if (
    cursor >= 0 &&
    head[cursor] !== ':' &&
    head[cursor] !== '(' &&
    head[cursor] !== '（' &&
    head[cursor] !== '"' &&
    head[cursor] !== '\n' &&
    head[cursor] !== '\r'
  )
    return false
  const afterMarker = head.slice(idx + TOOL_INPUT_HEADER_MARKER.length)
  if (!afterMarker.startsWith(' ') && !afterMarker.startsWith(':')) return false
  const lineEnd = afterMarker.search(/[\r\n]/)
  const headerLine = lineEnd === -1 ? afterMarker : afterMarker.slice(0, lineEnd)
  const searchStart = headerLine.startsWith(':') ? 0 : 1
  for (let colon = headerLine.indexOf(':', searchStart); colon !== -1; colon = headerLine.indexOf(':', colon + 1)) {
    if (searchStart > 0 && colon === 1) continue
    const reason = headerLine.slice(colon + 1).trimStart()
    for (const phrase of ['json parsing failed', 'type validation failed']) {
      if (!reason.startsWith(phrase)) continue
      const next = reason[phrase.length]
      if (next === undefined || !/[a-z0-9_]/.test(next)) return true
    }
  }
  return false
}

function isUnloadedModelMessage(text: string): boolean {
  if (!text.includes('is not loaded')) return false

  // Pi Durable can relay a status-prefixed JSON error with the model quotes escaped.
  let message: unknown = tryParseJsonEnvelope(text)?.parsed ?? text
  if (message && typeof message === 'object' && 'error' in message) message = message.error
  if (message && typeof message === 'object' && 'message' in message) message = message.message
  return typeof message === 'string' && /\bmodel (?:"[^"\r\n]+"|'[^'\r\n]+') is not loaded\b/.test(message)
}

export function classifyErrorCategory({ text, codes, status, finishReason }: ErrorCategoryInput): ErrorCategory {
  switch (finishReason?.toLowerCase()) {
    case 'content-filter':
    case 'content_filter':
    case 'safety':
    case 'recitation':
    case 'refusal':
      return 'content'
  }

  if ((status === undefined || status === 500) && text && extractGateway500ChromiumResourceError(text)) {
    return 'insufficient_resources'
  }

  const effectiveStatus = status ?? (text ? extractProviderServerStatus(text) : undefined)
  // A structured HTTP status (or leading 5xx response prefix) outranks message-only category signals.
  if (effectiveStatus !== undefined && effectiveStatus >= 500 && effectiveStatus < 600) {
    return 'server'
  }

  const rawText = (text ?? '').toLowerCase()
  const rawCodes = (codes ?? '').toLowerCase()
  const msg = rawCodes ? (rawText ? `${rawText}\n${rawCodes}` : rawCodes) : rawText
  const noHttpErrorStatus = status === undefined || (status >= 200 && status < 300)

  // AI SDK tool-input errors embed the raw model payload, whose text can match unrelated
  // keywords ("safety", "timeout", "unauthorized"); classify the header before prose rules.
  if (noHttpErrorStatus && hasToolInputParseHeader(msg)) {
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

  if (
    status === undefined &&
    !msg.includes('model_not_found') &&
    /\bupstream (?:model )?provider is temporarily unavailable\b/.test(msg)
  ) {
    return 'server'
  }

  // OpenAI Responses API returns HTTP 404 when a replayed item_reference id is missing or unstored.
  // Treat it as a request rejection rather than falsely reporting the model as unavailable (#30037).
  if ((status === undefined || status === 404) && /\bitem with id ['"][^'"]+['"] not found\b/.test(msg)) {
    return 'bad_request'
  }

  // Model or local provider not found (404 / local DataApiError without HTTP status)
  if (
    status === 404 ||
    msg.includes('model_not_found') ||
    msg.includes('模型不存在') ||
    /model\b.{0,80}(?:not found|does not exist|unavailable|no access)/.test(msg) ||
    (status === undefined && isUnloadedModelMessage(rawText)) ||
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
  if (isInvalidInlineImageMessage(msg, status)) {
    return 'bad_request'
  }

  // Rate limit (429 / "too many requests")
  if (status === 429 || /rate[_ -]?limit/.test(msg) || msg.includes('too many requests')) {
    return 'rate_limit'
  }

  /**
   * @quirk omlx-prefill-memory-safety-wording: oMLX memory-margin errors look like content blocks
   * @why Upstream oMLX wording includes "safety", tripping content-policy classifiers if unmatched
   * @revisit oMLX returns a distinct HTTP status or stops using "safety" in capacity diagnostics
   */
  if (
    (status === undefined || status === 400) &&
    (msg.includes('omlx prefill memory guard rejected this prompt:') ||
      /(?:^|\n|"(?:code|omlx_code)"\s*:\s*")prefill_memory_exceeded(?=\n|$|")/.test(msg) ||
      LOCAL_MEMORY_EXHAUSTION_RE.test(msg))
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
  const codeLines = rawCodes
    ? rawCodes
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : []
  const hasParameterCode = codeLines.some((line) => PARAMETER_VALIDATION_CODE_PATTERN.test(line))
  const contentEvidence = analyzeContentClassificationText(rawText, hasParameterCode)
  if (codeLines.length) contentEvidence.structuredCodes.push(...codeLines)
  const contentMsg = [contentEvidence.prose, ...codeLines].filter(Boolean).join('\n')
  if (
    contentMsg.includes('content_filter') ||
    contentMsg.includes('content_policy') ||
    contentMsg.includes('content_policy_violation') ||
    /safety(?![_ ]?settings?\b)/.test(contentMsg) ||
    // Bare `safety_settings` / `safety settings` usually names a rejected request field;
    // match only explicit request/response block declarations (optional reason or request id).
    /\b(?:request|response) was blocked due to safety[_ ]settings(?:\.?(?:$|"\s*[,}]| \(request id:)|:)/m.test(
      contentMsg
    ) ||
    contentMsg.includes('prohibited_content') ||
    contentMsg.includes('responsible_ai') ||
    contentMsg.includes('output_blocked') ||
    isDashScopeModerationEvidence(contentEvidence, hasParameterCode) ||
    contentMsg.includes('finishreason: safety') ||
    contentMsg.includes('"safety"') ||
    contentMsg.includes('recitation') ||
    contentMsg.includes('blocked by safety') ||
    /\bblocked by (?:an? |the )?(?:upstream )?moderation (?:rules?|policy)\b/.test(contentMsg) ||
    /(?:审核|審核)(?:规则|規則|策略)(?:拦截|攔截|阻止)/.test(contentMsg) ||
    contentMsg.includes('inappropriate input/output rejected for security reasons') ||
    /\bcontent exists risk\b/.test(contentMsg) ||
    /\bblocked by (?:our |the )?content filter(?:ing)?\b/.test(contentMsg)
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

  // Chromium network-stack resource exhaustion (distinct from connectivity/proxy issues).
  if (msg.includes('err_insufficient_resources') || msg.includes('net::err_out_of_memory')) {
    return 'insufficient_resources'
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

  // Server errors (5xx / overloaded / busy)
  if (
    msg.includes('overloaded') ||
    msg.includes('overload') ||
    msg.includes('service unavailable') ||
    msg.includes('internal server error') ||
    msg.includes('server is busy') ||
    msg.includes('server_busy') ||
    msg.includes('服务器繁忙')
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
    msg.includes('invalid json response') ||
    msg.includes('parse error') ||
    (!requestParseFailure && msg.includes('failed to parse')) ||
    msg.includes('json parse') ||
    (noHttpErrorStatus && msg.includes('json parsing failed')) ||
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
