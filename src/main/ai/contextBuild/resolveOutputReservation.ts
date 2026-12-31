/**
 * How many tokens of the context window this request hands to the reply.
 *
 * Providers bill `input + max_tokens` against the window, so a request that
 * declares `max_tokens` has that much less room for its prompt. A request that
 * declares none reserves nothing: `buildAgentParams` deletes the field rather
 * than substituting a default, and the model simply generates into whatever the
 * prompt leaves behind. `undefined` therefore means "nothing is billed", not
 * "unknown" — see {@link resolveInputRoom}, which relies on that distinction.
 */
import { MIN_INPUT_ROOM_RATIO } from '@main/ai/constants'
import type { Assistant } from '@shared/data/types/assistant'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'

/**
 * Clamp a window-sized Anthropic default so the reservation leaves input room.
 * Catalogue rows where `maxOutputTokens` meets or exceeds `contextWindow` are
 * common; sending the raw ceiling then reserves the whole window for the reply
 * (and, on metered gateways such as OpenRouter, pre-authorises more credit
 * than the balance holds — #25536). Explicit user limits bypass this bound.
 */
export function boundAnthropicDefaultMaxOutputTokens(
  model: Pick<Model, 'maxOutputTokens' | 'contextWindow'>
): number | undefined {
  const ceiling = model.maxOutputTokens
  if (ceiling === undefined) return undefined
  const contextWindow = model.contextWindow
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow <= 0) return ceiling
  if (ceiling < contextWindow) return ceiling
  return Math.max(1, Math.floor(contextWindow * (1 - MIN_INPUT_ROOM_RATIO)))
}

/**
 * The `max_tokens` this request will put on the wire, or `undefined` when it
 * will send none. Precedence: explicit call override → custom parameter →
 * the assistant's own limit when enabled → the model's ceiling, but only on the
 * Anthropic endpoint, whose API requires the field. The Anthropic default is
 * window-bounded so a window-sized catalogue ceiling does not reserve the whole
 * window (or, on OpenRouter, more credit than the balance holds).
 */
export function resolveRequestedMaxOutputTokens(
  requestMaxOutputTokens: number | undefined,
  customMaxOutputTokens: unknown,
  assistant: Assistant | undefined,
  model: Model,
  endpointType: EndpointType | undefined
): number | undefined {
  if (requestMaxOutputTokens !== undefined) return requestMaxOutputTokens
  if (typeof customMaxOutputTokens === 'number') return customMaxOutputTokens

  const enableMaxTokens = assistant?.settings.enableMaxTokens ?? DEFAULT_ASSISTANT_SETTINGS.enableMaxTokens
  if (enableMaxTokens) return assistant?.settings.maxTokens ?? DEFAULT_ASSISTANT_SETTINGS.maxTokens

  if (endpointType !== ENDPOINT_TYPE.ANTHROPIC_MESSAGES) return undefined
  return boundAnthropicDefaultMaxOutputTokens(model)
}
