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
  /\bmodel(?:\s+(?:with\s+)?(?:id|name)\s*[:=]?|\s*=?)\s*["'`]?reasoning(?:_effort)?["'`]?(?=\s|[.,:;]|$)/gi

/** Message-only rejection must identify the complete field or its effort value. */
const MESSAGE_REJECTION_PATTERN =
  /(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\s+(?:(?:request\s+)?(?:argument|parameter|field)(?:\s+(?:supplied|named))?\s*:?\s*)?["'`]?reasoning(?:_effort|\.effort)?["'`]?(?!\s+model\b)(?=\s|[.,:;]|$)|(?:(?<!\w)(["'`])reasoning(?:_effort|\.effort)?\1|(?:^|\s)reasoning(?:_effort|\.effort)?)\s+(?:(?:(?:request\s+)?(?:argument|parameter)|field)\s+|value\s+["'`][^"'`\r\n]+["'`]\s+)?(?:is\s+)?(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\b|(?:^|[\s"'`])reasoning(?:_effort|\.effort)?["'`]?\s+does not support\s+(?:["'`][^"'`\r\n]+["'`]|null\b)/i

/** Explicit parameter/field/value subjects that remain valid after a model-ID context prefix. */
const EXPLICIT_PARAMETER_REJECTION_PATTERN =
  /(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\s+(?:request\s+)?(?:argument|parameter|field)(?:\s+(?:supplied|named))?\s*:?\s*["'`]?reasoning(?:_effort|\.effort)?["'`]?(?!\s+model\b)(?=\s|[.,:;]|$)|(?:^|[\s"'`])reasoning(?:_effort|\.effort)?["'`]?\s+(?:(?:request\s+)?parameter|field|value\s+["'`][^"'`\r\n]+["'`])\s+(?:is\s+)?(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\b/gi

const QUOTE_PAIRS = new Map([
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’']
])

const MAX_ENVELOPE_DEPTH = 8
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
    // Treat balanced JSON inside quotes as opaque so echoed JSON values never trigger fallback.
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

// Keep matches on one line so separate fragments around embedded JSON cannot form a diagnostic.
const REJECTED_WORD = /(?:invalid|unsupported|unknown|unexpected|unrecognized|disallowed)/.source
const PARAM_PREDICATE = String.raw`[ \t]+(?:is[ \t]+)?(?:${REJECTED_WORD}|not[ \t]+(?:supported|permitted|allowed)|required)\b`
const PARAM_FIELD = /(?:parameter|argument|field)/.source
const PARAM_LABEL = String.raw`(?:request[ \t]+)?${PARAM_FIELD}`
const PARAM_TOKEN = /(?<![\w.[\]-])(["'`“‘]?)(\w+(?:[.\-/]\w+|\[(?:["']?[\w-]+["']?)\])*)["'`”’]?(?![\w/[\]-]|\.\w)/
  .source
const ASPECT_FOR =
  /(?:value|type|schema|format|input|option|content)(?:[ \t]+(?!for\b)[^ \t\r\n]+)?[ \t]+for[ \t]+(?:the[ \t]+)?(?:request[ \t]+)?/
    .source
const EXPECTED_FOR = /expected[ \t]+(?:(?:a|an)[ \t]+)?[^ \t\r\n]+[ \t]+for[ \t]+(?:the[ \t]+)?(?:request[ \t]+)?/
  .source
const NON_PARAM_WORDS =
  /^(?:for|in|of|on|at|with|by|the|a|an|this|that|value|name|error|is|request|parameter|argument|field|supplied|named|result|response)$/i

const EXPLICIT_NON_REASONING_PATTERNS = [
  new RegExp(
    String.raw`\b(?:${REJECTED_WORD}|missing(?:[ \t]+required)?)[ \t]+(?:${ASPECT_FOR}(?:${PARAM_FIELD}(?:[ \t]*:[ \t]*|[ \t]+))?|${PARAM_LABEL}(?:[ \t]+(?:supplied|named|value|name))?(?:[ \t]*:[ \t]*|[ \t]+))${PARAM_TOKEN}`,
    'gi'
  ),
  new RegExp(String.raw`\b${EXPECTED_FOR}(?:${PARAM_FIELD}(?:[ \t]*:[ \t]*|[ \t]+))?${PARAM_TOKEN}`, 'gi'),
  new RegExp(
    String.raw`\b(?:${REJECTED_WORD}|missing(?:[ \t]+required)?)[ \t]+${PARAM_TOKEN}[ \t]+${PARAM_LABEL}\b`,
    'gi'
  ),
  new RegExp(String.raw`\bmissing[ \t]+required[ \t]+${PARAM_TOKEN}`, 'gi'),
  new RegExp(String.raw`${PARAM_TOKEN}[ \t]+${PARAM_LABEL}${PARAM_PREDICATE}`, 'gi'),
  new RegExp(String.raw`\b${PARAM_LABEL}[ \t]+${PARAM_TOKEN}${PARAM_PREDICATE}`, 'gi')
]

const BARE_NON_REASONING_PATTERNS = [
  new RegExp(
    String.raw`\b(?:${REJECTED_WORD}|missing|failed[ \t]+to[ \t]+parse)[ \t]+${PARAM_TOKEN}(?=$|[^\w \t]|[ \t]+(?:value|type|schema|format|input|option|content|syntax|structure|payload|for|in|of|on|at|with)\b)`,
    'gi'
  ),
  new RegExp(`${PARAM_TOKEN}(?:${PARAM_PREDICATE}|[ \t]+must[ \t]+be\\b)`, 'gi')
]

function normalizeParamPath(param: string): string {
  return param.toLowerCase().replace(/^body(?:\.|\[["']?([^"'\]]+)["']?\])/, '$1')
}

function blamesNonReasoningParam(
  message: string,
  remainingKeys: ReadonlySet<string>,
  checkModelSubject: boolean
): boolean {
  if (checkModelSubject && new RegExp(MODEL_SUBJECT_PATTERN.source, 'i').test(message)) return true

  for (const pattern of EXPLICIT_NON_REASONING_PATTERNS) {
    for (const [, quote, param] of message.matchAll(pattern)) {
      if (!quote && NON_PARAM_WORDS.test(param)) continue
      if (!STRUCTURED_PARAM_PATTERN.test(normalizeParamPath(param))) return true
    }
  }

  for (const pattern of BARE_NON_REASONING_PATTERNS) {
    for (const [, , param] of message.matchAll(pattern)) {
      const normalized = normalizeParamPath(param)
      const root = normalized.split(/[.[]/, 1)[0]
      if (!STRUCTURED_PARAM_PATTERN.test(normalized) && remainingKeys.has(root)) return true
    }
  }
  return false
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
  const rawEnvelopes: string[] = []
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
    if (budget.remaining <= 0) return { envelopes, rawEnvelopes, surrounding, aborted: true }
    if (quoteEnd !== -1) {
      i = quoteEnd
      continue
    }
    if (!isJsonCandidate(text, i)) continue

    // Fail closed when embedded JSON exceeds the scan limit so unrelated rejections are never missed.
    if (++attempts > 8) return { envelopes, rawEnvelopes, surrounding, aborted: true }
    const end = findJsonContainerEnd(text, i, budget)
    if (budget.remaining <= 0) return { envelopes, rawEnvelopes, surrounding, aborted: true }
    if (end === -1) continue
    const slice = text.slice(i, end + 1)
    let value: unknown
    try {
      value = JSON.parse(slice)
    } catch {
      continue
    }
    surrounding.push(text.slice(segStart, i))
    segStart = end + 1
    if (Array.isArray(value) ? value.length > 0 && value.every(isErrorObject) : isErrorObject(value)) {
      envelopes.push(value)
      rawEnvelopes.push(slice.trim(), JSON.stringify(value))
    }
    i = end
  }
  surrounding.push(text.slice(segStart))
  return { envelopes, rawEnvelopes, surrounding, aborted: false }
}

const QUOTED_DIAGNOSTIC_PREFIX =
  /^(?:(?:(?:upstream|provider|gateway|backend|api|proxy|remote|server|http(?:\/\d+(?:\.\d+)?)?\s+\d{3}|[45]\d{2})\s+)*(?:error|bad\s+request|failure|failed|message|detail|response)(?:\s+(?:from|by|at)\s+\w+)?(?:\s*\([^()\r\n]*\))?\s*[:-]\s*)?/i

function unwrapQuotedDiagnostic(text: string): string | undefined {
  const trimmed = text.trim()
  const prefixMatch = QUOTED_DIAGNOSTIC_PREFIX.exec(trimmed)
  const openIndex = prefixMatch?.[0].length ?? 0
  const open = trimmed[openIndex]
  if (!open || !QUOTE_PAIRS.has(open)) return undefined

  const closeIndex = findQuoteEnd(trimmed, openIndex, new Map(), { remaining: Math.max(trimmed.length * 2, 1024) })
  if (closeIndex === -1 || !/^[.\s]*$/.test(trimmed.slice(closeIndex + 1))) return undefined

  let inner = trimmed.slice(openIndex + 1, closeIndex)
  if (open === '"' || open === "'") {
    inner = inner.replace(new RegExp(String.raw`\\(${open}|\\)`, 'g'), '$1')
  }
  // Never unwrap serialized JSON echoed inside quotes as a plain diagnostic sentence.
  if (!inner.trim() || isJsonCandidate(inner.trimStart(), 0)) return undefined
  return inner
}

function isReasoningText(
  text: string,
  depth: number,
  remainingKeys: ReadonlySet<string>,
  remainingValues: ReadonlySet<string>
): boolean {
  if (depth < MAX_ENVELOPE_DEPTH && (text.includes('{') || text.includes('['))) {
    const { envelopes, rawEnvelopes, surrounding, aborted } = scanEmbeddedJsonEnvelopes(text)
    if (aborted) return false
    if (envelopes.length > 0) {
      if (rawEnvelopes.some((raw) => remainingValues.has(raw))) return false
      const context = maskQuotedMultiWordSpans(surrounding.join('\n'))
      if (context === undefined || blamesNonReasoningParam(context, remainingKeys, true)) return false
      return envelopes.every((env) => isReasoningEnvelope(env, depth + 1, remainingKeys, remainingValues))
    }
  }
  const unwrapped = unwrapQuotedDiagnostic(text)
  const sanitized = maskQuotedMultiWordSpans(unwrapped ?? text)
  if (!sanitized || blamesNonReasoningParam(sanitized, remainingKeys, false)) return false
  return isReasoningMessage(sanitized)
}

function isReasoningMessage(message: string): boolean {
  const matchingMessage = message
    .replace(/“(reasoning(?:_effort|\.effort)?)”(?=\s+(?:(?:request\s+)?(?:argument|parameter)|field)\s+)/gi, '"$1"')
    .replace(/‘(reasoning(?:_effort|\.effort)?)’(?=\s+(?:(?:request\s+)?(?:argument|parameter)|field)\s+)/gi, "'$1'")
  const rejection = MESSAGE_REJECTION_PATTERN.exec(matchingMessage)
  if (!rejection) return false
  const modelSubjects = Array.from(
    matchingMessage.matchAll(MODEL_SUBJECT_PATTERN),
    (match) => [match.index, match.index + match[0].length] as const
  )
  if (modelSubjects.length === 0) return true
  // An explicit parameter subject outside any model-ID phrase can follow a model context prefix.
  for (const match of matchingMessage.matchAll(EXPLICIT_PARAMETER_REJECTION_PATTERN)) {
    const start = match.index
    const end = start + match[0].length
    if (!modelSubjects.some(([subjectStart, subjectEnd]) => start < subjectEnd && subjectStart < end)) {
      return true
    }
  }
  return rejection.index < modelSubjects[0][0]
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
function isReasoningRejection(
  errorText: string,
  remainingKeys: ReadonlySet<string>,
  remainingValues: ReadonlySet<string>
): boolean {
  let envelope: unknown
  try {
    envelope = JSON.parse(errorText)
  } catch {
    return isReasoningText(errorText, 0, remainingKeys, remainingValues)
  }
  return isReasoningEnvelope(envelope, 0, remainingKeys, remainingValues)
}

function isReasoningEnvelope(
  value: unknown,
  depth: number,
  remainingKeys: ReadonlySet<string>,
  remainingValues: ReadonlySet<string>
): boolean {
  if (depth > MAX_ENVELOPE_DEPTH) return false
  if (typeof value === 'string') return isReasoningText(value, depth, remainingKeys, remainingValues)
  if (Array.isArray(value)) {
    // A mixed validation failure would still fail after stripping reasoning fields.
    return (
      value.length > 0 && value.every((entry) => isReasoningEnvelope(entry, depth + 1, remainingKeys, remainingValues))
    )
  }
  if (!value || typeof value !== 'object') return false

  const obj = value as Record<string, unknown>
  const error = obj.error
  if (Array.isArray(error) ? error.length > 0 : (error && typeof error === 'object') || nonEmptyString(error)) {
    return isReasoningEnvelope(error, depth + 1, remainingKeys, remainingValues)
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

  // Only inspect diagnostic fields; values such as FastAPI's input can echo arbitrary request text.
  const metadataRaw =
    obj.metadata && typeof obj.metadata === 'object' && !Array.isArray(obj.metadata)
      ? (obj.metadata as Record<string, unknown>).raw
      : undefined
  const checkMetadataRaw = (): boolean => {
    const rawText = nonEmptyString(metadataRaw)
    if (rawText !== undefined) return isReasoningText(rawText, depth + 1, remainingKeys, remainingValues)
    if (
      Array.isArray(metadataRaw)
        ? metadataRaw.length > 0 && metadataRaw.every(isErrorObject)
        : isErrorObject(metadataRaw)
    ) {
      if (remainingValues.has(JSON.stringify(metadataRaw))) return false
      return isReasoningEnvelope(metadataRaw, depth + 1, remainingKeys, remainingValues)
    }
    return false
  }
  const message = nonEmptyString(obj.message) ?? nonEmptyString(obj.detail) ?? nonEmptyString(obj.msg)
  if (message !== undefined) {
    if (isReasoningText(message, depth, remainingKeys, remainingValues)) return true
    if (metadataRaw !== undefined) {
      const sanitized = maskQuotedMultiWordSpans(message)
      if (!sanitized || blamesNonReasoningParam(sanitized, remainingKeys, true)) return false
      return checkMetadataRaw()
    }
    return false
  }
  if (metadataRaw !== undefined && checkMetadataRaw()) return true
  if (Array.isArray(obj.detail)) return isReasoningEnvelope(obj.detail, depth + 1, remainingKeys, remainingValues)
  if (Array.isArray(obj.errors)) return isReasoningEnvelope(obj.errors, depth + 1, remainingKeys, remainingValues)
  return false
}

/** Free-form prompt/message fields whose text must not suppress genuine upstream reasoning errors. */
const FREE_FORM_CONTENT_KEYS = new Set([
  'messages',
  'message',
  'instructions',
  'instruction',
  'input',
  'prompt',
  'prompts',
  'system',
  'system_instruction',
  'systeminstruction',
  'system_prompt',
  'systemprompt',
  'contents',
  'content'
])

function collectRemainingJsonValues(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || out.size >= 64) return
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || !isJsonCandidate(trimmed, 0)) return
    out.add(trimmed)
    try {
      out.add(JSON.stringify(JSON.parse(trimmed)))
    } catch {
      // Keep raw trimmed string when it is not valid JSON.
    }
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (out.size >= 64) return
      collectRemainingJsonValues(entry, out, depth + 1)
    }
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      if (out.size >= 64) return
      if (FREE_FORM_CONTENT_KEYS.has(key.toLowerCase())) continue
      collectRemainingJsonValues(entry, out, depth + 1)
    }
  }
}

/**
 * Reads the JSON request body and reports whether it carries a reasoning
 * field, returning the stripped serialization and the removed keys when it
 * does. Returns null when the body is absent, not a string, not JSON, or has
 * no reasoning field.
 * The stripped body also drops `reasoning.encrypted_content` from `include`.
 */
function stripReasoningFields(body: BodyInit | null | undefined): {
  body: string
  stripped: string[]
  remainingKeys: ReadonlySet<string>
  remainingValues: ReadonlySet<string>
} | null {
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
  const remainingValues = new Set<string>()
  collectRemainingJsonValues(record, remainingValues)
  return { body: JSON.stringify(record), stripped: present, remainingKeys, remainingValues }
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
    if (!isReasoningRejection(errorText, stripped.remainingKeys, stripped.remainingValues)) return response

    logger.warn('Endpoint rejected reasoning parameters; retrying once without them', {
      status: response.status,
      strippedKeys: stripped.stripped
    })
    return baseFetch(input, { ...init, body: stripped.body })
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
