import { loggerService } from '@logger'

const logger = loggerService.withContext('aiCore.utils.reasoningParamFallback')

/**
 * Graceful fallback for OpenAI-compatible endpoints that reject reasoning
 * parameters (#24593).
 *
 * Cherry Studio sends `reasoning_effort` (chat-completions format) or
 * `reasoning` (responses format) whenever the resolved reasoning invocation
 * calls for it, but some custom OpenAI-compatible gateways do not implement
 * those fields and answer the whole turn with `400 Invalid reasoning_effort`.
 * When that happens the request body is known, the rejection names the
 * parameter, and the turn has already failed — so the wrapper retries the
 * same request exactly once with the reasoning fields removed and lets the
 * endpoint answer without them.
 *
 * Safety properties:
 *   - Only fires on HTTP 400 classified as blaming a reasoning parameter AND
 *     a request body that actually carries one; every other response is
 *     returned untouched, preserving the original error text for the
 *     diagnosis layer.
 *   - Retries at most once: if the stripped request is rejected too, that
 *     second response is returned as-is.
 *   - Non-400 responses return before the request body is parsed, so the
 *     success path pays no parse/serialize cost.
 *   - Non-JSON or non-string bodies (model listing GETs, multipart uploads)
 *     are never inspected or rewritten.
 *   - The fallback warning never logs the request URL: custom gateways can
 *     carry tenant tokens in the path or query, and string metadata persists.
 */

/** Request-body fields stripped on fallback: chat format and responses format. */
const REASONING_BODY_KEYS = ['reasoning_effort', 'reasoning'] as const

/** Structured error fields naming the rejected parameter (OpenAI-style envelopes). */
const STRUCTURED_PARAM_PATTERN = /^reasoning(?:_effort)?(?:\.[A-Za-z_]\w*|\[\d+\])*$/

/** Keep model-subject diagnostics intact even when a model's name equals a field. */
const MODEL_SUBJECT_PATTERN =
  /\bmodel(?:\s+(?:with\s+)?(?:id|name)\s*[:=]?|\s*=?)\s*["'`]?reasoning(?:_effort)?["'`]?(?=\s|[.,:;]|$)/i

/** Message-only rejection must identify the complete field or its effort value. */
const MESSAGE_REJECTION_PATTERN =
  /(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\s+(?:(?:request\s+)?(?:argument|parameter|field)(?:\s+(?:supplied|named))?\s*:?\s*)?["'`]?reasoning(?:_effort|\.effort)?["'`]?(?!\s+model\b)(?=\s|[.,:;]|$)|(?:(?<!\w)(["'`])reasoning(?:_effort|\.effort)?\1|(?:^|\s)reasoning(?:_effort|\.effort)?)\s+(?:(?:(?:request\s+)?(?:argument|parameter)|field)\s+|value\s+["'`][^"'`\r\n]+["'`]\s+)?(?:is\s+)?(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\b|(?:^|[\s"'`])reasoning(?:_effort|\.effort)?["'`]?\s+does not support\s+(?:["'`][^"'`\r\n]+["'`]|null\b)/i

const QUOTE_PAIRS = new Map([
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’']
])

const MAX_ENVELOPE_DEPTH = 6

// Cache nested pairs so unmatched outer quotes never force a rescan of the remaining text.
function findQuoteEnd(
  text: string,
  openIndex: number,
  ends: Map<number, number>,
  budget: { remaining: number }
): number {
  const open = text[openIndex]
  const close = QUOTE_PAIRS.get(open)
  if (!close) return -1
  const single = open === "'" || open === '‘'
  if (single && openIndex > 0 && /\w/.test(text[openIndex - 1])) return -1

  if (!ends.has(openIndex)) {
    // Treat balanced JSON inside quotes as opaque, even under a gateway prefix.
    // Unwrapping it could mistake an echoed value for an upstream rejection.
    let start = openIndex + 1
    while (start < text.length && /\s/.test(text[start])) start++
    if (isJsonCandidate(text, start)) {
      const end = findJsonContainerEnd(text, start, budget)
      if (end !== -1) {
        let after = end + 1
        while (after < text.length && /\s/.test(text[after])) after++
        if (text[after] === close) {
          ends.set(openIndex, after)
          return after
        }
      }
    }
    const stack = [openIndex]
    for (let j = openIndex + 1; j < text.length; j++) {
      if (text[j] === '\\' && j + 1 < text.length) {
        j++
        continue
      }
      if (text[j] === close) {
        if (single && /\w/.test(text[j - 1]) && /\w/.test(text[j + 1] ?? '')) continue
        ends.set(stack.pop()!, j)
        if (!stack.length) break
      } else if (text[j] === open && !(single && /\w/.test(text[j - 1]))) {
        stack.push(j)
      }
    }
    for (const unmatched of stack) ends.set(unmatched, -1)
  }

  return ends.get(openIndex)!
}

function maskQuotedMultiWordSpans(message: string): string | undefined {
  const budget = { remaining: Math.max(message.length * 2, 1024) }
  const ends = new Map<number, number>()
  let result = ''
  let start = 0
  for (let i = 0; i < message.length; i++) {
    const open = message[i]
    if (open === '\\' && i + 1 < message.length) {
      i++
      continue
    }
    const end = findQuoteEnd(message, i, ends, budget)
    if (budget.remaining <= 0) return undefined
    if (end === -1) continue
    if (/\s/.test(message.slice(i + 1, end))) {
      result += message.slice(start, i + 1) + '_'
      start = end
    }
    i = end
  }
  return result + message.slice(start)
}

function isReasoningMessage(message: string, remainingKeys: ReadonlySet<string>): boolean {
  // Only unwrap a complete upstream diagnostic with a quoted field, never an echoed value or JSON.
  const upstream = /^Upstream error: "('[\w.]+' [a-z ]+)\.?"$/i.exec(message)?.[1]
  const sanitizedMessage = maskQuotedMultiWordSpans(upstream ?? message)
  if (!sanitizedMessage || blamesNonReasoningParam(sanitizedMessage, remainingKeys, false)) return false
  const matchingMessage = sanitizedMessage
    .replace(/“(reasoning(?:_effort|\.effort)?)”(?=\s+(?:(?:request\s+)?(?:argument|parameter)|field)\s+)/gi, '"$1"')
    .replace(/‘(reasoning(?:_effort|\.effort)?)’(?=\s+(?:(?:request\s+)?(?:argument|parameter)|field)\s+)/gi, "'$1'")
  const rejection = MESSAGE_REJECTION_PATTERN.exec(matchingMessage)
  if (!rejection || (upstream && rejection[0] !== matchingMessage)) return false
  // An explicit parameter subject can follow a model-ID context prefix.
  const explicitParameterRejection =
    /(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\s+(?:request\s+)?(?:argument|parameter|field)(?:\s+(?:supplied|named))?\s*:?\s*["'`]?reasoning(?:_effort|\.effort)?["'`]?(?!\s+model\b)(?=\s|[.,:;]|$)/i
  if (explicitParameterRejection.test(matchingMessage)) return true
  const modelSubject = MODEL_SUBJECT_PATTERN.exec(matchingMessage)
  return !modelSubject || rejection.index < modelSubject.index
}

// Keep matches on one line so separate fragments around JSON cannot form a diagnostic.
const rejected = /(?:invalid|unsupported|unknown|unexpected|unrecognized|disallowed)/.source
const predicate = String.raw`[ \t]+(?:is[ \t]+)?(?:${rejected}|not[ \t]+(?:supported|permitted|allowed)|required)\b`
const field = /(?:parameter|argument|field)/.source
const label = String.raw`(?:request[ \t]+)?${field}`
const paramName = /(?<![\w.[\]-])(["'`“‘]?)(\w+(?:[.\-/]\w+|\[(?:["']?[\w-]+["']?)\])*)["'`”’]?(?![\w/[\]-]|\.\w)/
  .source
const paramToken = new RegExp(paramName, 'g')
const aspectFor =
  /(?:value|type|schema|format|input|option|content)(?:[ \t]+(?!for\b)[^ \t\r\n]+)?[ \t]+for[ \t]+(?:the[ \t]+)?(?:request[ \t]+)?/
    .source
const explicitRejections = [
  new RegExp(
    String.raw`\b(?:${rejected}|missing(?:[ \t]+required)?)[ \t]+(?:${aspectFor}(?:${field}(?:[ \t]*:[ \t]*|[ \t]+))?|${label}(?:[ \t]+(?:supplied|named|value|name))?(?:[ \t]*:[ \t]*|[ \t]+))${paramName}`,
    'gi'
  ),
  new RegExp(String.raw`\b(?:${rejected}|missing(?:[ \t]+required)?)[ \t]+${paramName}[ \t]+${label}\b`, 'gi'),
  new RegExp(String.raw`\bmissing[ \t]+required[ \t]+${paramName}`, 'gi'),
  new RegExp(String.raw`${paramName}[ \t]+${label}${predicate}`, 'gi'),
  new RegExp(String.raw`\b${label}[ \t]+${paramName}${predicate}`, 'gi')
]
const bareRejections = [
  new RegExp(
    String.raw`\b(?:${rejected}|missing)[ \t]+${paramName}(?=$|[^\w \t]|[ \t]+(?:value|for|in|of|on|at|with)\b)`,
    'gi'
  ),
  new RegExp(`${paramName}${predicate}`, 'gi')
]

function blamesNonReasoningParam(
  message: string,
  remainingKeys: ReadonlySet<string>,
  checkModelSubject: boolean
): boolean {
  if (checkModelSubject && MODEL_SUBJECT_PATTERN.test(message)) return true

  for (const pattern of explicitRejections) {
    for (const [, quote, param] of message.matchAll(pattern)) {
      if (
        !quote &&
        /^(?:for|in|of|on|at|with|by|the|a|an|this|that|value|name|error|is|request|parameter|argument|field|supplied|named)$/i.test(
          param
        )
      )
        continue
      if (!STRUCTURED_PARAM_PATTERN.test(param.toLowerCase())) return true
    }
  }
  // A surviving request key makes the rejection ambiguous regardless of the validation wording.
  for (const [, quote, param] of message.matchAll(paramToken)) {
    const path = param.toLowerCase()
    if (STRUCTURED_PARAM_PATTERN.test(path)) continue
    const root = path.replace(/^body\./, '').split(/[.[]/, 1)[0]
    if (!remainingKeys.has(root)) continue
    if (root !== 'model' || quote || path !== root) return true
  }

  // Bare "model" can provide context unless the diagnostic rejects it directly.
  for (const pattern of bareRejections) {
    for (const [, , param] of message.matchAll(pattern)) {
      const path = param.toLowerCase()
      if (!STRUCTURED_PARAM_PATTERN.test(path) && remainingKeys.has(path.split(/[.[]/, 1)[0])) return true
    }
  }
  return false
}

const JSON_CANDIDATE_PATTERN = /\{\s*"|\[\s*\{/y

function isJsonCandidate(text: string, start: number): boolean {
  if (text[start] !== '{' && text[start] !== '[') return false
  JSON_CANDIDATE_PATTERN.lastIndex = start
  return JSON_CANDIDATE_PATTERN.test(text)
}

function findJsonContainerEnd(text: string, start: number, budget: { remaining: number }): number {
  const limit = Math.min(text.length, start + budget.remaining)
  let depth = 0
  let quoted = false
  for (let i = start; i < limit; i++) {
    const char = text[i]
    if (quoted && char === '\\') i++
    else if (char === '"') quoted = !quoted
    else if (!quoted && (char === '{' || char === '[')) depth++
    else if (!quoted && (char === '}' || char === ']') && --depth === 0) {
      budget.remaining -= i + 1 - start
      return i
    }
  }
  budget.remaining -= limit - start
  return -1
}

function isErrorObject(value: unknown): boolean {
  return (
    !!value &&
    typeof value === 'object' &&
    ['error', 'errors', 'detail', 'param', 'parameter', 'message', 'msg'].some((key) => Object.hasOwn(value, key))
  )
}

function scanEmbeddedJsonEnvelopes(text: string) {
  const envelopes: unknown[] = []
  const ends = new Map<number, number>()
  const budget = { remaining: Math.max(text.length * 2, 1024) }
  let attempts = 0
  const surrounding: string[] = []
  let segStart = 0
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++
      continue
    }
    const quoteEnd = findQuoteEnd(text, i, ends, budget)
    if (budget.remaining <= 0) return { envelopes, surrounding, aborted: true }
    if (quoteEnd !== -1) {
      i = quoteEnd
      continue
    }
    if (!isJsonCandidate(text, i)) continue

    // An incomplete scan could miss a second, unrelated rejection.
    if (++attempts > 8) return { envelopes, surrounding, aborted: true }
    const end = findJsonContainerEnd(text, i, budget)
    if (budget.remaining <= 0) return { envelopes, surrounding, aborted: true }
    if (end === -1) continue
    let value: unknown
    try {
      value = JSON.parse(text.slice(i, end + 1))
    } catch {
      continue
    }
    surrounding.push(text.slice(segStart, i))
    segStart = end + 1
    if (Array.isArray(value) ? value.length > 0 && value.every(isErrorObject) : isErrorObject(value)) {
      envelopes.push(value)
    }
    i = end
  }
  surrounding.push(text.slice(segStart))
  return { envelopes, surrounding, aborted: false }
}

function isReasoningText(text: string, depth: number, remainingKeys: ReadonlySet<string>): boolean {
  if (depth < MAX_ENVELOPE_DEPTH && (text.includes('{') || text.includes('['))) {
    const { envelopes, surrounding, aborted } = scanEmbeddedJsonEnvelopes(text)
    if (aborted) return false
    if (envelopes.length > 0) {
      const context = maskQuotedMultiWordSpans(surrounding.join('\n'))
      if (context === undefined || blamesNonReasoningParam(context, remainingKeys, true)) return false
      return envelopes.every((env) => isReasoningEnvelope(env, depth + 1, remainingKeys))
    }
  }
  return isReasoningMessage(text, remainingKeys)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * Classifies a 400 body as rejecting a reasoning parameter. Structured
 * envelopes win: when the provider names the rejected parameter (`error.param`
 * / `error.parameter`), only a path rooted at a reasoning field qualifies, so a
 * 400 blaming `model` is preserved even when the model id itself contains the
 * word. Message-only envelopes qualify when rejection wording directly identifies
 * the complete field as its subject.
 */
function isReasoningRejection(errorText: string, remainingKeys: ReadonlySet<string>): boolean {
  let envelope: unknown
  try {
    envelope = JSON.parse(errorText)
  } catch {
    return isReasoningText(errorText, 0, remainingKeys)
  }
  return isReasoningEnvelope(envelope, 0, remainingKeys)
}

function isReasoningEnvelope(value: unknown, depth: number, remainingKeys: ReadonlySet<string>): boolean {
  if (depth > MAX_ENVELOPE_DEPTH) return false
  if (typeof value === 'string') return isReasoningText(value, depth, remainingKeys)
  if (Array.isArray(value)) {
    // A mixed validation failure would still fail after stripping reasoning fields.
    return value.length > 0 && value.every((entry) => isReasoningEnvelope(entry, depth + 1, remainingKeys))
  }
  if (!value || typeof value !== 'object') return false

  const obj = value as Record<string, unknown>
  const error = obj.error
  if (Array.isArray(error) ? error.length > 0 : (error && typeof error === 'object') || nonEmptyString(error)) {
    return isReasoningEnvelope(error, depth + 1, remainingKeys)
  }

  const param = nonEmptyString(obj.param) ?? nonEmptyString(obj.parameter)
  if (param !== undefined) return STRUCTURED_PARAM_PATTERN.test(param)

  // A validation location can rule out reasoning, but the diagnostic must still name the rejection.
  if (Array.isArray(obj.loc)) {
    const [source] = obj.loc
    if (['query', 'path', 'header', 'cookie'].includes(source)) return false
    const segments = source === 'body' ? obj.loc.slice(1) : obj.loc
    let locParam = ''
    for (const segment of segments) {
      if (typeof segment === 'number') locParam += `[${segment}]`
      else if (typeof segment === 'string' && segment) locParam += locParam ? `.${segment}` : segment
      else return false
    }
    if (locParam && !STRUCTURED_PARAM_PATTERN.test(locParam)) return false
  }

  // Only inspect diagnostic fields. Values such as FastAPI's input can echo arbitrary request text.
  const message = nonEmptyString(obj.message) ?? nonEmptyString(obj.detail) ?? nonEmptyString(obj.msg)
  if (message !== undefined) return isReasoningText(message, depth, remainingKeys)
  if (Array.isArray(obj.detail)) return isReasoningEnvelope(obj.detail, depth + 1, remainingKeys)
  if (Array.isArray(obj.errors)) return isReasoningEnvelope(obj.errors, depth + 1, remainingKeys)
  return false
}

/**
 * Reads the JSON request body and reports whether it carries a reasoning
 * field, returning the stripped serialization and the removed keys when it
 * does. Returns null when the body is absent, not a string, not JSON, or has
 * no reasoning field.
 * The stripped body also drops `reasoning.encrypted_content` from `include`.
 */
function stripReasoningFields(
  body: BodyInit | null | undefined
): { body: string; stripped: string[]; remainingKeys: ReadonlySet<string> } | null {
  if (typeof body !== 'string') return null

  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null

  const record = parsed as Record<string, unknown>
  const present = REASONING_BODY_KEYS.filter((key) => key in record)
  if (present.length === 0) return null

  for (const key of present) delete record[key]
  if (Array.isArray(record.include)) {
    const remaining = record.include.filter((entry) => entry !== 'reasoning.encrypted_content')
    if (remaining.length !== record.include.length) {
      if (remaining.length > 0) record.include = remaining
      else delete record.include
    }
  }
  const remainingKeys = new Set(Object.keys(record).map((key) => key.toLowerCase()))
  return { body: JSON.stringify(record), stripped: present, remainingKeys }
}

/**
 * Wraps a provider fetch with the one-shot reasoning-parameter fallback. The
 * wrapped fetch is otherwise identical: same input, same init, same response
 * object for every request that does not hit the fallback path.
 */
export function withReasoningParamFallback(baseFetch: FetchLike): FetchLike {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await baseFetch(input, init)
    if (response.status !== 400) return response

    const stripped = stripReasoningFields(init?.body)
    if (stripped === null) return response

    // Inspect a clone so an unrelated 400 keeps its body for the caller.
    let errorText: string
    try {
      errorText = await response.clone().text()
    } catch {
      return response
    }
    if (!isReasoningRejection(errorText, stripped.remainingKeys)) return response

    logger.warn('Endpoint rejected reasoning parameters; retrying once without them', {
      status: response.status,
      strippedKeys: stripped.stripped
    })
    return baseFetch(input, { ...init, body: stripped.body })
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
