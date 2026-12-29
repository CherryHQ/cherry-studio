import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'
import { isPlainObject } from 'es-toolkit'

import { resolveDeepSeekOutputBudget } from '@main/ai/provider/deepseekOutputBudget'
import { MAX_OUTPUT_TOKENS_WIRE_VALUE } from '@shared/utils/outputBudget'

import { getTerminalModelError } from '../../../utils/retryError'

const MAX_ERROR_LENGTH = 16 * 1024
const OUTPUT_TOKEN_KEYS = ['max_tokens', 'max_completion_tokens', 'max_output_tokens', 'maxOutputTokens']
const OUTPUT_TOKEN_NAME = /\b(?:max_(?:completion_|output_)?tokens|MaxTokens|maxOutputTokens|max output tokens)\b/gi
const CEILING_PATTERNS = [
  /^(?:value,\s*the valid range of max_tokens is|invalid,\s*should be in|should be|参数非法：限制数值范围)\s*\[\s*\d+\s*,\s*(\d+)\s*\]/i,
  /^must be between \d+ and (\d+)/i,
  /^(?:must be at most|is too large:\s*\d+\.\s*This model supports at most)\s+(\d+)/i,
  /^\(\s*at most\s+(\d+)(?:\s+tokens)?(?:\s+here)?\s*\)/i,
  /^(?:must be less than or equal to|\(\d+\):\s*Input should be less than or equal to|is limited to|\d+ exceeds this model's maximum output of|specified in the request are not valid:\s*integer above maximum value,\s*expected a value\s*<=)\s*[\x60'"]?(\d+)/i,
  /^=\s*\d+\s+cannot be greater than (?:max_model_len=max_total_tokens=)?(\d+)/i,
  /^:\s*\d+\s*>\s*(\d+),\s*which is the maximum allowed number of output tokens/i
]
const EXCLUSIVE_RANGE = /^value of \d+ but the supported range is from \d+ \(inclusive\) to (\d+) \(exclusive\)/i
const TOO_LARGE = /^(?:is too large\b|exceeds? the model's context limit\b)/i
/**
 * DeepSeek-style `u32` deserialization rejections carry no usable ceiling,
 * only the offending integer: "Failed to deserialize the JSON body ...:
 * max_tokens: invalid value: integer `9999998385071`, expected u32"
 * (#26372) or "expected u32" for `max_output_tokens` (#22504).
 */
const U32_DESERIALIZATION = /expected\s+u32/i

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function isJsonContainer(value: string): boolean {
  const first = value.trimStart()
  if (first.startsWith('{')) return first.slice(1).trimStart().startsWith('"')
  if (!first.startsWith('[')) return false
  const element = first.slice(1).trimStart()
  return (
    element.startsWith('{') ||
    element.startsWith('[') ||
    element.startsWith('"') ||
    /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*,/.test(element)
  )
}

function errorSegments(value: string): string[] {
  if (value.length <= MAX_ERROR_LENGTH) return [value]
  // Drop partial tokens/numbers cut by the window boundary so regexes never parse a digit prefix.
  const head = /^(?:\w|\.\d)/.test(value.slice(MAX_ERROR_LENGTH, MAX_ERROR_LENGTH + 2))
    ? value.slice(0, MAX_ERROR_LENGTH).replace(/\w+$/, '')
    : value.slice(0, MAX_ERROR_LENGTH)
  const tailStart = value.length - MAX_ERROR_LENGTH
  const tail = /(?:\w|\d\.)$/.test(value.slice(Math.max(0, tailStart - 2), tailStart))
    ? value.slice(tailStart).replace(/^\w+/, '')
    : value.slice(tailStart)
  return [head, tail]
}

function lowerBudget(
  errorBody: string,
  current: number,
  fallbackMessage: string,
  errorData?: unknown,
  allowU32Repair = true
): number | undefined {
  const json = (errorBody.length <= MAX_ERROR_LENGTH ? parseJson(errorBody) : undefined) ?? errorData
  const error = isPlainObject(json) ? (json.error ?? json) : json
  const messages = isPlainObject(error)
    ? [error.message, error.param, fallbackMessage]
    : json !== undefined || (errorBody.length > MAX_ERROR_LENGTH && isJsonContainer(errorBody))
      ? [error, fallbackMessage]
      : [errorBody, fallbackMessage]
  let explicitOverflow = false
  let u32Overflow = false
  for (const message of messages) {
    if (typeof message !== 'string') continue
    for (const text of errorSegments(message)) {
      for (const field of text.matchAll(OUTPUT_TOKEN_NAME)) {
        const detail = text
          .slice(field.index + field[0].length)
          .replace(/^[\x60'"]/, '')
          .trimStart()
        const exclusive = EXCLUSIVE_RANGE.exec(detail)
        const inclusive = CEILING_PATTERNS.map((pattern) => pattern.exec(detail)).find(Boolean)
        if (exclusive || inclusive) {
          const ceiling = exclusive ? Number(exclusive[1]) - 1 : Number(inclusive?.[1])
          return Number.isSafeInteger(ceiling) && ceiling > 0 && ceiling < current ? ceiling : undefined
        }
        explicitOverflow ||= TOO_LARGE.test(detail)
        // The u32 message names the rejected field but carries no ceiling — flag
        // it and fall through to the wire-maximum repair below.
        if (allowU32Repair && (U32_DESERIALIZATION.test(detail) || U32_DESERIALIZATION.test(text))) {
          u32Overflow = true
        }
      }
    }
  }
  if (u32Overflow && allowU32Repair) {
    // First repair step lands on the largest value the wire format accepts;
    // a provider/model ceiling (e.g. DeepSeek's `[1, 393216]`) surfaces on the
    // next attempt through the ceiling patterns above.
    if (current > MAX_OUTPUT_TOKENS_WIRE_VALUE) return MAX_OUTPUT_TOKENS_WIRE_VALUE
    return current > 1 ? Math.floor(current / 2) : undefined
  }
  return explicitOverflow && current > 1 ? Math.floor(current / 2) : undefined
}

export function outputTokenRetry(maxRetries: number): Retryable<LanguageModel> {
  return ({ current }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
    const error = getTerminalModelError(current.error)
    if (!APICallError.isInstance(error) || (error.statusCode !== 400 && error.statusCode !== 422)) return
    const body = error.requestBodyValues
    if (!isPlainObject(body)) return
    const providerOptions = current.options.providerOptions
    if (
      (body.max_completion_tokens != null && providerOptions?.openai?.maxCompletionTokens != null) ||
      (body.max_tokens != null &&
        Object.values(providerOptions ?? {}).some((options) => options?.max_completion_tokens != null))
    ) {
      return
    }

    const requested = OUTPUT_TOKEN_KEYS.map((key) => body[key]).filter((value) => value != null)
    if (isPlainObject(body.generationConfig) && body.generationConfig.maxOutputTokens != null) {
      requested.push(body.generationConfig.maxOutputTokens)
    }
    const [wireBudget] = requested
    const budget = current.options.maxOutputTokens
    const thinkingBudget =
      isPlainObject(body.thinking) && typeof body.thinking.budget_tokens === 'number' ? body.thinking.budget_tokens : 0
    // Replay only when changing the SDK option can lower the rejected request.
    if (
      requested.length !== 1 ||
      budget === undefined ||
      !Number.isSafeInteger(budget) ||
      typeof wireBudget !== 'number' ||
      wireBudget !== budget + thinkingBudget
    )
      return

    const rawErrorBody = error.responseBody ?? ''
    // DeepSeek's u32 repair is endpoint-scoped (official chat completions only):
    // a relay sharing the `deepseek-flash` model id must retain the provider's
    // original 422 instead of entering the generic wire-maximum loop (#26443).
    // That exclusion covers only the generic u32 step inside lowerBudget —
    // numeric-ceiling replies (e.g. HTTP 400 `cannot be greater than
    // max_model_len=max_total_tokens=300000`, #20240) still repair through the
    // ceiling patterns on compatible endpoints.
    const isDeepSeekMaxTokensRepair = body.max_tokens === budget && body.model === 'deepseek-flash'
    const providerCeiling = isDeepSeekMaxTokensRepair
      ? resolveDeepSeekOutputBudget(error, body.model, wireBudget, rawErrorBody.slice(0, MAX_ERROR_LENGTH))
      : undefined
    const next =
      providerCeiling ?? lowerBudget(rawErrorBody, wireBudget, error.message, error.data, !isDeepSeekMaxTokensRepair)
    if (next === undefined || next <= thinkingBudget) return
    return {
      model: current.model,
      options: { ...current.options, maxOutputTokens: next - thinkingBudget },
      maxAttempts: maxRetries + 1
    }
  }
}
