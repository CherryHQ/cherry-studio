import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'
import { isPlainObject } from 'es-toolkit'

import { parseInsufficientCreditMaxTokens } from '@shared/utils/errorCategory'

import { getTerminalModelError } from '../../../utils/retryError'
import { matchesOutputBudget } from './outputTokenRetry'

const MAX_ERROR_LENGTH = 16 * 1024
const OUTPUT_TOKEN_KEYS = ['max_tokens', 'max_completion_tokens', 'max_output_tokens', 'maxOutputTokens']

/**
 * OpenRouter 402 for a `max_tokens` reservation the remaining credit cannot
 * pre-authorise (#25536): "This request requires more credits, or fewer
 * max_tokens. You requested up to 65536 tokens, but can only afford 64571."
 *
 * The balance is not zero — retrying the same ceiling fails forever, but
 * retrying with the affordable budget lets the turn go through. Only this
 * explicit requested/affordable shape retries; a bare 402 (genuinely out of
 * credit) still surfaces as quota without another attempt.
 */
function affordableBudget(message: string, responseBody: string): number | undefined {
  const parsed = parseInsufficientCreditMaxTokens(`${message}\n${responseBody}`)
  return parsed?.affordable
}

function isNumberedInsufficientCredit(error: unknown): boolean {
  const terminal = getTerminalModelError(error)
  if (!APICallError.isInstance(terminal) || terminal.statusCode !== 402) return false
  return (
    parseInsufficientCreditMaxTokens(
      `${terminal.message}\n${(terminal.responseBody ?? '').slice(0, MAX_ERROR_LENGTH)}`
    ) !== undefined
  )
}

export function insufficientCreditRetry(maxRetries: number): Retryable<LanguageModel> {
  return ({ current, attempts }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
    const error = getTerminalModelError(current.error)
    if (!APICallError.isInstance(error) || error.statusCode !== 402) return

    const affordable = affordableBudget(error.message, (error.responseBody ?? '').slice(0, MAX_ERROR_LENGTH))
    if (affordable === undefined || !Number.isSafeInteger(affordable)) return
    if (affordable <= 0) return

    // One repair per model call: a second numbered 402 means the affordable
    // budget still did not cover the turn, so surface it without replaying.
    if (
      attempts.some(
        (attempt) =>
          attempt !== current &&
          attempt.model === current.model &&
          isErrorAttempt(attempt) &&
          isNumberedInsufficientCredit(attempt.error)
      )
    )
      return

    const body = error.requestBodyValues
    if (!isPlainObject(body)) return

    const thinkingBudget =
      isPlainObject(body.thinking) && typeof body.thinking.budget_tokens === 'number' ? body.thinking.budget_tokens : 0
    if (affordable <= thinkingBudget) return

    // A custom completion cap owns the wire: lowering maxOutputTokens cannot
    // change the rejected request (same guard as outputTokenRetry).
    const providerOptions = current.options.providerOptions
    if (
      (body.max_completion_tokens != null && providerOptions?.openai?.maxCompletionTokens != null) ||
      (body.max_tokens != null &&
        Object.values(providerOptions ?? {}).some((options) => options?.max_completion_tokens != null))
    )
      return

    const requested = OUTPUT_TOKEN_KEYS.map((key) => body[key]).filter((value) => value != null)
    if (isPlainObject(body.generationConfig) && body.generationConfig.maxOutputTokens != null) {
      requested.push(body.generationConfig.maxOutputTokens)
    }
    const [wireBudget] = requested
    const budget = current.options.maxOutputTokens

    // Default chat-completions requests omit the cap; pin the affordable one.
    if (requested.length === 0 && budget === undefined) {
      return {
        model: current.model,
        options: { ...current.options, maxOutputTokens: affordable - thinkingBudget },
        maxAttempts: maxRetries + 1
      }
    }

    // Only replay when changing the SDK option can lower the rejected request.
    if (
      requested.length !== 1 ||
      budget === undefined ||
      !Number.isSafeInteger(budget) ||
      typeof wireBudget !== 'number' ||
      !matchesOutputBudget(body.max_tokens, wireBudget, budget, thinkingBudget)
    )
      return

    if (affordable >= wireBudget) return
    return {
      model: current.model,
      options: { ...current.options, maxOutputTokens: affordable - thinkingBudget },
      maxAttempts: maxRetries + 1
    }
  }
}
