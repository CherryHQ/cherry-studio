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
import { assistantDataService } from '@data/services/AssistantService'
import { loggerService } from '@logger'
import { MIN_INPUT_ROOM_RATIO } from '@main/ai/constants'
import { providerService } from '@main/data/services/ProviderService'
import type { Assistant } from '@shared/data/types/assistant'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { ENDPOINT_TYPE, type EndpointType, type Model } from '@shared/data/types/model'

import { resolveEffectiveEndpoint } from '../provider/endpoint'
import { getCustomParameters } from '../utils/reasoning'

const logger = loggerService.withContext('ai:outputReservation')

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
 * Raw custom wire fields that bill output tokens against the window.
 * `max_completion_tokens` first: when both chat-completions budgets land on the
 * body, the fetch merge keeps it over `max_tokens`.
 */
const RAW_MAX_OUTPUT_TOKEN_KEYS = ['max_completion_tokens', 'max_tokens', 'max_output_tokens'] as const

/**
 * Numeric output cap from raw custom wire fields. These bypass the AI-SDK
 * standard `maxOutputTokens` slot (`extractAiSdkStandardParams` routes them to
 * provider params) but `createCustomParamsFetch` still puts them on the wire,
 * so the reservation must count them as the custom parameter when no standard
 * one is set.
 */
export function resolveRawCustomMaxOutputTokens(
  providerParams: Record<string, unknown> | undefined
): number | undefined {
  if (!providerParams) return undefined
  for (const key of RAW_MAX_OUTPUT_TOKEN_KEYS) {
    const value = providerParams[key]
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  }
  return undefined
}

/**
 * Numeric output cap a model declares through its custom parameters: the
 * standard `maxOutputTokens` slot wins, else a raw wire field (see
 * {@link resolveRawCustomMaxOutputTokens}). This mirrors the extraction
 * `buildAgentParams` performs, so paths that run before request construction
 * (turn-start durable compaction) reserve the same room as the request the
 * in-loop hook later budgets against. Callers that already hold the resolved
 * request limit should prefer that instead of re-resolving from the model.
 */
export function resolveModelCustomMaxOutputTokens(model: Pick<Model, 'customParameters'>): number | undefined {
  const customParameters = getCustomParameters(model)
  if (typeof customParameters.maxOutputTokens === 'number') return customParameters.maxOutputTokens
  return resolveRawCustomMaxOutputTokens(customParameters)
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

/**
 * Reservation for a turn that may run against several models at once (the
 * multi-model compare path). Takes the LARGEST reservation while the caller
 * takes the smallest window, so the derived input room is conservative at both
 * ends. `undefined` only when no model would send `max_tokens`.
 *
 * Used by the durable compaction path, which runs before `buildAgentParams` and
 * so has to resolve the assistant, endpoint, and model custom limits itself. Both
 * lookups are synchronous (better-sqlite3); a missing row degrades to "no
 * reservation" rather than failing the turn.
 */
export function resolveOutputReservation(
  assistantId: string | undefined,
  models: readonly Model[]
): number | undefined {
  const assistant = loadAssistant(assistantId)
  let largest: number | undefined
  for (const model of models) {
    const reservation = resolveRequestedMaxOutputTokens(
      undefined,
      resolveModelCustomMaxOutputTokens(model),
      assistant,
      model,
      endpointTypeOf(model)
    )
    if (reservation !== undefined && (largest === undefined || reservation > largest)) largest = reservation
  }
  return largest
}

function loadAssistant(assistantId: string | undefined): Assistant | undefined {
  if (!assistantId) return undefined
  try {
    return assistantDataService.getById(assistantId)
  } catch {
    return undefined
  }
}

function endpointTypeOf(model: Model): EndpointType | undefined {
  try {
    return resolveEffectiveEndpoint(providerService.getByProviderId(model.providerId), model).endpointType
  } catch (error) {
    logger.warn('could not resolve endpoint for output reservation', { modelId: model.id, error })
    return undefined
  }
}
