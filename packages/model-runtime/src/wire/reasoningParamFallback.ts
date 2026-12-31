import type { FetchFunction } from '@ai-sdk/provider-utils'

import { noopLogger, type RuntimeLogger } from '../host'

const REASONING_BODY_KEYS = ['reasoning_effort', 'reasoning'] as const
const STRUCTURED_PARAM_PATTERN = /^reasoning(?:_effort)?(?:\.[A-Za-z_]\w*|\[\d+\])*$/
const MODEL_SUBJECT_PATTERN =
  /\bmodel(?:\s+(?:with\s+)?(?:id|name)\s*[:=]?|\s*=?)\s*["'`]?reasoning(?:_effort)?["'`]?(?=\s|[.,:;]|$)/i
const MESSAGE_REJECTION_PATTERN =
  /(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\s+(?:(?:request\s+)?(?:argument|parameter|field)(?:\s+(?:supplied|named))?\s*:?\s*)?["'`]?reasoning(?:_effort|\.effort)?["'`]?(?!\s+model\b)(?=\s|[.,:;]|$)|(?:(?<!\w)(["'`])reasoning(?:_effort|\.effort)?\1|(?:^|\s)reasoning(?:_effort|\.effort)?)\s+(?:(?:(?:request\s+)?(?:argument|parameter)|field)\s+|value\s+["'`][^"'`\r\n]+["'`]\s+)?(?:is\s+)?(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\b|(?:^|[\s"'`])reasoning(?:_effort|\.effort)?["'`]?\s+does not support\s+(?:["'`][^"'`\r\n]+["'`]|null\b)/i

function isReasoningMessage(message: string): boolean {
  const matchingMessage = message
    .replace(/“(reasoning(?:_effort|\.effort)?)”(?=\s+(?:(?:request\s+)?(?:argument|parameter)|field)\s+)/gi, '"$1"')
    .replace(/‘(reasoning(?:_effort|\.effort)?)’(?=\s+(?:(?:request\s+)?(?:argument|parameter)|field)\s+)/gi, "'$1'")
  const rejection = MESSAGE_REJECTION_PATTERN.exec(matchingMessage)
  if (!rejection) return false
  const explicitParameterRejection =
    /(?:unrecognized|unknown|invalid|unsupported|unexpected|not supported|not permitted)\s+(?:request\s+)?(?:argument|parameter|field)(?:\s+(?:supplied|named))?\s*:?\s*["'`]?reasoning(?:_effort|\.effort)?["'`]?(?!\s+model\b)(?=\s|[.,:;]|$)/i
  if (explicitParameterRejection.test(matchingMessage)) return true
  const modelSubject = MODEL_SUBJECT_PATTERN.exec(matchingMessage)
  return !modelSubject || rejection.index < modelSubject.index
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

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
  const errorField = record?.error
  const detail =
    (errorField && typeof errorField === 'object' && !Array.isArray(errorField)) || nonEmptyString(errorField)
      ? errorField
      : record

  if (typeof detail === 'string') return isReasoningMessage(detail)

  if (detail && typeof detail === 'object') {
    const obj = detail as Record<string, unknown>
    const param = nonEmptyString(obj.param) ?? nonEmptyString(obj.parameter)
    if (param !== undefined) return STRUCTURED_PARAM_PATTERN.test(param)
    if (obj.code === 'invalid_reasoning_effort') return true
    const message = nonEmptyString(obj.message) ?? nonEmptyString(obj.detail)
    if (message !== undefined) return isReasoningMessage(message)
  }

  return isReasoningMessage(errorText)
}

function stripReasoningFields(body: BodyInit | null | undefined): { body: string; stripped: string[] } | null {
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
  return { body: JSON.stringify(record), stripped: present }
}

/** Wraps a provider fetch with a one-shot retry stripping rejected reasoning parameters (#24593). */
export function withReasoningParamFallback(
  baseFetch: FetchFunction,
  logger: RuntimeLogger = noopLogger
): FetchFunction {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await baseFetch(input, init)
    if (response.status !== 400) return response

    const stripped = stripReasoningFields(init?.body)
    if (stripped === null) return response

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
    return baseFetch(input, { ...init, body: stripped.body })
  }
}
