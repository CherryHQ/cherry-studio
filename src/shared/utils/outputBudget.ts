/**
 * Output-token budget guards for provider wire values.
 *
 * DeepSeek (and compatible gateways) deserialize `max_tokens` /
 * `max_completion_tokens` / `max_output_tokens` into a `u32`, so any value
 * above `4294967295` is rejected with HTTP 422 before generation starts
 * (#26372). The same shape previously shipped `Number.MAX_SAFE_INTEGER` as
 * `max_output_tokens` on the Responses path (#22504).
 *
 * The assistant editor historically allowed up to `Number.MAX_SAFE_INTEGER`,
 * custom parameters accept arbitrary numbers, and catalog rows can carry
 * stale ceilings — so every layer that can put a number on the wire clamps
 * through here instead of trusting its input.
 */

/** Largest integer a `u32` provider field accepts. */
export const MAX_OUTPUT_TOKENS_WIRE_VALUE = 4294967295

function isUsableBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isUsableCeiling(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

/**
 * Provider-accepted ceiling for an output budget: the model's catalog
 * `maxOutputTokens` when it is a usable positive safe integer, otherwise the
 * `u32` wire maximum. Never returns an out-of-range value itself.
 */
export function resolveOutputBudgetCeiling(modelMaxOutputTokens?: unknown): number {
  if (!isUsableCeiling(modelMaxOutputTokens)) return MAX_OUTPUT_TOKENS_WIRE_VALUE
  return Math.min(modelMaxOutputTokens, MAX_OUTPUT_TOKENS_WIRE_VALUE)
}

/**
 * Clamp an output-token budget to what the provider accepts.
 * Returns `undefined` for missing/invalid/non-positive values so callers
 * omit the field and let the provider apply its default.
 */
export function clampOutputBudget(value: unknown, modelMaxOutputTokens?: unknown): number | undefined {
  if (!isUsableBudget(value)) return undefined
  const ceiling = resolveOutputBudgetCeiling(modelMaxOutputTokens)
  return value > ceiling ? ceiling : value
}

/**
 * Clamp a raw wire value when no model row is available (custom body
 * passthrough, fetch-level guard). Model-aware callers should prefer
 * {@link clampOutputBudget}.
 */
export function clampWireOutputBudget(value: unknown): number | undefined {
  if (!isUsableBudget(value)) return undefined
  return value > MAX_OUTPUT_TOKENS_WIRE_VALUE ? MAX_OUTPUT_TOKENS_WIRE_VALUE : value
}
