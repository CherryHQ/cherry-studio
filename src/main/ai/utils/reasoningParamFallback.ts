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
 *   - A successful retry is cached per endpoint, model, and value signature,
 *     so later matching requests strip up front without repeating the 400.
 *     The cache never stores URLs.
 *   - Non-400 responses return before the request body is parsed, so the
 *     success path pays no parse/serialize cost until a signature is cached.
 *   - Non-JSON or non-string bodies (model listing GETs, multipart uploads)
 *     are never inspected or rewritten.
 *   - The fallback warning never logs the request URL: custom gateways can
 *     carry tenant tokens in the path or query, and string metadata persists.
 */

/** Request-body fields stripped on fallback: chat format and responses format. */
const REASONING_BODY_KEYS = ['reasoning_effort', 'reasoning'] as const

/** Structured error fields naming the rejected parameter (OpenAI-style envelopes). */
const STRUCTURED_PARAM_PATTERN = /^(?:reasoning(?:_effort)?|output_config\.effort)(?:\.[A-Za-z_]\w*|\[\d+\])*$/

/** Keep model-subject diagnostics intact even when a model's name equals a field. */
const MODEL_SUBJECT_PATTERN =
  /\bmodel(?:\s+(?:with\s+)?(?:id|name)\s*[:=]?|\s*=?)\s*["'`]?reasoning(?:_effort)?["'`]?(?=\s|[.,:;]|$)/i

/** Message-only rejection must identify the complete field or its effort value. */
const MESSAGE_REJECTION_PATTERN =
  /(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\s+(?:(?:request\s+)?(?:argument|parameter|field)(?:\s+(?:supplied|named))?\s*:?\s*)?["'`]?(?:reasoning(?:_effort|\.effort)?|output_config\.effort)["'`]?(?!\s+model\b)(?=\s|[.,:;]|$)|(?:(?<!\w)(["'`])(?:reasoning(?:_effort|\.effort)?|output_config\.effort)\1|(?:^|\s)(?:reasoning(?:_effort|\.effort)?|output_config\.effort))\s+(?:(?:(?:request\s+)?(?:argument|parameter)|field)\s+|value\s+["'`][^"'`\r\n]+["'`]\s+)?(?:is\s+)?(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\b|(?:^|[\s"'`])(?:reasoning(?:_effort|\.effort)?|output_config\.effort)["'`]?\s+does not support\s+(?:["'`][^"'`\r\n]+["'`]|null\b)/i

/** Gateways that translate `reasoning_effort` to `output_config.effort` reject the translated value. */
const OUTPUT_CONFIG_EFFORT_VALUE_REJECTION_PATTERN =
  /(?:^|[\s"'`])output_config\.effort["'`]?\s*(?::\s*(?:input should be|value error|literal_error|extra inputs are not permitted|not a valid|must be|should be)|(?:is\s+|was\s+)?(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\b|does not support\b)|(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\s+(?:value\s*[:=]?\s*)?(?:for\s+|of\s+)?["'`]?output_config\.effort["'`]?(?=\s|[.,:;]|$)/i

function isReasoningMessage(message: string): boolean {
  const matchingMessage = message
    .replace(/“(reasoning(?:_effort|\.effort)?)”(?=\s+(?:(?:request\s+)?(?:argument|parameter)|field)\s+)/gi, '"$1"')
    .replace(/‘(reasoning(?:_effort|\.effort)?)’(?=\s+(?:(?:request\s+)?(?:argument|parameter)|field)\s+)/gi, "'$1'")
  if (OUTPUT_CONFIG_EFFORT_VALUE_REJECTION_PATTERN.test(matchingMessage)) return true
  const rejection = MESSAGE_REJECTION_PATTERN.exec(matchingMessage)
  if (!rejection) return false
  // An explicit parameter subject can follow a model-ID context prefix.
  const explicitParameterRejection =
    /(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\s+(?:request\s+)?(?:argument|parameter|field)(?:\s+(?:supplied|named))?\s*:?\s*["'`]?(?:reasoning(?:_effort|\.effort)?|output_config\.effort)["'`]?(?!\s+model\b)(?=\s|[.,:;]|$)/i
  if (explicitParameterRejection.test(matchingMessage)) return true
  const modelSubject = MODEL_SUBJECT_PATTERN.exec(matchingMessage)
  return !modelSubject || rejection.index < modelSubject.index
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function locBlamesReasoningField(loc: unknown): boolean {
  if (!Array.isArray(loc) || loc.length === 0) return false
  const last = loc[loc.length - 1]
  if (typeof last !== 'string') return false
  if (
    last === 'reasoning' ||
    last === 'reasoning_effort' ||
    last === 'reasoning.effort' ||
    last === 'output_config.effort'
  ) {
    return true
  }
  return loc.length >= 2 && loc[loc.length - 2] === 'output_config' && last === 'effort'
}

function detailEntryRejection(entry: unknown): boolean | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const loc = (entry as Record<string, unknown>).loc
  if (!Array.isArray(loc) || loc.length === 0) return undefined
  return locBlamesReasoningField(loc)
}

function detailRejection(details: unknown): boolean | undefined {
  if (Array.isArray(details)) {
    let sawLoc = false
    for (const entry of details) {
      const result = detailEntryRejection(entry)
      if (result === undefined) continue
      sawLoc = true
      if (result) return true
    }
    return sawLoc ? false : undefined
  }
  return detailEntryRejection(details)
}

/**
 * Classifies a 400 body as rejecting a reasoning parameter. Structured
 * envelopes win: when the provider names the rejected parameter (`error.param`
 * / `error.parameter`), only a path rooted at a reasoning field qualifies, so a
 * 400 blaming `model` is preserved even when the model id itself contains the
 * word. Message-only envelopes qualify when rejection wording directly identifies
 * the complete field as its subject.
 */
function isReasoningRejection(errorText: string): boolean {
  let envelope: unknown
  try {
    envelope = JSON.parse(errorText)
  } catch {
    envelope = undefined
  }

  const record =
    envelope && typeof envelope === 'object' && !Array.isArray(envelope)
      ? (envelope as Record<string, unknown>)
      : undefined
  if (record) {
    const recordDetailResult = detailRejection(record.detail)
    if (recordDetailResult !== undefined) return recordDetailResult
  }
  const errorField = record?.error
  const detail =
    (errorField && typeof errorField === 'object' && !Array.isArray(errorField)) || nonEmptyString(errorField)
      ? errorField
      : record

  if (typeof detail === 'string') {
    return isReasoningMessage(detail)
  }

  if (detail && typeof detail === 'object') {
    const obj = detail as Record<string, unknown>
    const param = nonEmptyString(obj.param) ?? nonEmptyString(obj.parameter)
    if (param !== undefined) return STRUCTURED_PARAM_PATTERN.test(param)
    if (obj.code === 'invalid_reasoning_effort') return true
    const detailArrayResult = detailRejection(obj.detail)
    if (detailArrayResult !== undefined) return detailArrayResult
    const message = nonEmptyString(obj.message) ?? nonEmptyString(obj.detail)
    if (message !== undefined) {
      return isReasoningMessage(message)
    }
  }

  return isReasoningMessage(errorText)
}

interface StrippedReasoningFields {
  body: string
  stripped: string[]
  model: string
  signature: string
}

function canonicalSignatureValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSignatureValue)
  if (value !== null && typeof value === 'object') {
    const recordValue = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(recordValue)
        .sort()
        .map((key) => [key, canonicalSignatureValue(recordValue[key])])
    )
  }
  return value
}

/**
 * Reads the JSON request body and reports whether it carries a reasoning
 * field, returning the stripped serialization, removed keys, model id, and a
 * value signature for the removed fields. Returns null when the body is
 * absent, not a string, not JSON, or has no reasoning field.
 * The stripped body also drops `reasoning.encrypted_content` from `include`.
 */
function stripReasoningFields(body: BodyInit | null | undefined): StrippedReasoningFields | null {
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

  const model = typeof record.model === 'string' ? record.model : ''
  const signature = JSON.stringify(present.map((key) => [key, canonicalSignatureValue(record[key])]))
  for (const key of present) delete record[key]
  if (Array.isArray(record.include)) {
    const remaining = record.include.filter((entry) => entry !== 'reasoning.encrypted_content')
    if (remaining.length !== record.include.length) {
      if (remaining.length > 0) record.include = remaining
      else delete record.include
    }
  }
  return { body: JSON.stringify(record), stripped: present, model, signature }
}

const MAX_REJECTED_SIGNATURES = 64
const rejectedSignatures = new Map<string, true>()

function isRejectedSignature(key: string): boolean {
  if (!rejectedSignatures.has(key)) return false
  rejectedSignatures.delete(key)
  rejectedSignatures.set(key, true)
  return true
}

function rememberRejectedSignature(key: string): void {
  if (rejectedSignatures.has(key)) rejectedSignatures.delete(key)
  rejectedSignatures.set(key, true)
  while (rejectedSignatures.size > MAX_REJECTED_SIGNATURES) {
    const oldest = rejectedSignatures.keys().next().value
    if (oldest !== undefined) rejectedSignatures.delete(oldest)
  }
}

export function resetReasoningParamRejectionCache(): void {
  rejectedSignatures.clear()
}

function rejectionKey(input: RequestInfo | URL, stripped: StrippedReasoningFields): string | undefined {
  let url: URL
  try {
    url = new URL(input instanceof Request ? input.url : input.toString())
  } catch {
    return undefined
  }
  const endpoint = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  return `${endpoint}\0${stripped.model}\0${stripped.signature}`
}

/**
 * Wraps a provider fetch with the one-shot reasoning-parameter fallback. The
 * wrapped fetch is otherwise identical: same input, same init, same response
 * object for every request that does not hit the fallback path. A successful
 * retry is remembered per endpoint, model, and reasoning value signature so
 * later matching requests skip the rejected fields up front.
 */
export function withReasoningParamFallback(baseFetch: FetchLike): FetchLike {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const cachedStrip =
      rejectedSignatures.size > 0 && typeof init?.body === 'string' && init.body.includes('reasoning')
        ? stripReasoningFields(init.body)
        : null
    if (cachedStrip !== null) {
      const key = rejectionKey(input, cachedStrip)
      if (key !== undefined && isRejectedSignature(key)) {
        return baseFetch(input, { ...init, body: cachedStrip.body })
      }
    }

    const response = await baseFetch(input, init)
    if (response.status !== 400) return response

    const stripped = cachedStrip ?? stripReasoningFields(init?.body)
    if (stripped === null) return response

    // Inspect a clone so an unrelated 400 keeps its body for the caller.
    let errorText: string
    try {
      errorText = await response.clone().text()
    } catch {
      return response
    }
    if (!isReasoningRejection(errorText)) return response

    logger.warn('Endpoint rejected reasoning parameters; retrying once without them', {
      status: response.status,
      strippedKeys: stripped.stripped
    })
    const retry = await baseFetch(input, { ...init, body: stripped.body })
    if (retry.ok) {
      const key = rejectionKey(input, stripped)
      if (key !== undefined) rememberRejectedSignature(key)
    }
    return retry
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
