import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { classifyErrorCategory, isErrorCategory } from '@shared/utils/errorCategory'
import {
  isEmbeddingModel,
  isFreeModel,
  isGenerateAudioModel,
  isGenerateImageModel,
  isGenerateVideoModel,
  isNonChatModel,
  isRerankModel,
  isSpeechToTextModel
} from '@shared/utils/model'
import { matchesPreset } from '@shared/utils/provider'

export const CHERRYIN_PROVIDER_ID = 'cherryin'

export type CherryInUnavailableReason = 'retired' | 'free_tier_changed' | 'temporary' | 'unknown'

export interface CherryInUnavailableInput {
  errorText?: string
  status?: number
  providerErrorCategory?: string
  isDeprecated?: boolean
  hasReplaceWith?: boolean
}

export function isCherryInProviderId(providerId: string): boolean {
  return providerId === CHERRYIN_PROVIDER_ID
}

export function isCherryInProviderRecord(
  provider: Pick<Provider, 'id' | 'presetProviderId'> | null | undefined
): boolean {
  return provider != null && matchesPreset(provider, CHERRYIN_PROVIDER_ID)
}

/**
 * Preset-aware CherryIN target check. Duplicated CherryIN instances keep their
 * runtime `providerId` but retain `presetProviderId: 'cherryin'` (see
 * `ProviderEditorDrawer` duplication), so gating on the exact runtime id alone
 * would bypass guidance, selector disabling and summary publication for copies.
 */
export function isCherryInModelTarget(
  model: Pick<Model, 'providerId'>,
  provider?: Pick<Provider, 'id' | 'presetProviderId'> | null
): boolean {
  if (model.providerId === CHERRYIN_PROVIDER_ID) return true
  return isCherryInProviderRecord(provider)
}

/**
 * Strip clauses that cannot evidence retirement before signal matching:
 * - Scoped availability ("is no longer available to/for/on/from new/free
 *   users") describes access limits, not removal: the provider response for
 *   such wording says the models "are not deprecated". Only the scoped
 *   clause is dropped, so an independent unscoped statement can still count.
 * - Negated lifecycle words ("is not retired", "are not deprecated") must
 *   never read as their affirmative counterparts.
 */
function stripNonRetirementClauses(msg: string): string {
  return msg
    .replace(/\bno\s+longer\s+(?:available|supported|exists)\s+(?:to|for|in|on|among|within|from|by)\b[^;.\n]*/g, '')
    .replace(
      /\b(?:is|are|was|were|has\s+been|have\s+been|will\s+be)\s+(?:not|never)\s+(?:retired|deprecated|discontinued|sunset|decommissioned|removed)\b/g,
      ''
    )
    .replace(/\b(?:not|never)\s+(?:retired|deprecated|discontinued|sunset|decommissioned|removed)\b/g, '')
}

function hasRetiredSignal(text: string): boolean {
  const msg = stripNonRetirementClauses(text.toLowerCase())
  // Retirement wording must name the model as its subject. An unconditional
  // substring (the previous `includes('retired')`) misfires on parameter
  // lifecycle errors such as "top_p has been retired for this model" and on
  // unrelated subjects ("key has been retired"). A bare `deprecated` has the
  // same problem for parameter deprecations, so require the model-specific
  // phrase — the same guard the shared `deprecated` taxonomy applies.
  if (
    /\bmodel(?:\s+(?:`[^`\r\n]+`|'[^'\r\n]+'|"[^"\r\n]+"|[^\s`'",;]+))?\s+(?:has\s+been|have\s+been|is|are|was|were|will\s+be)\s+(?:retired|deprecated|discontinued|sunset|decommissioned)\b/.test(
      msg
    )
  ) {
    return true
  }
  // Removal/unsupported wording must apply specifically to the model itself.
  // A free `model` + `no longer supported` check misfires on parameter errors
  // such as "top_p is no longer supported for this model" (bad_request): there
  // the model phrase trails the parameter complaint instead of leading it.
  return /\bmodel(?:\s+(?:`[^`\r\n]+`|'[^'\r\n]+'|"[^"\r\n]+"|[^\s`'",;]+))?\s+(?:has\s+been\s+removed|have\s+been\s+removed|is\s+no\s+longer\s+(?:available|supported)|are\s+no\s+longer\s+(?:available|supported)|was\s+removed|were\s+removed|has\s+been\s+discontinued|is\s+discontinued|no\s+longer\s+exists)\b/.test(
    msg
  )
}

function hasFreeTierSignal(text: string): boolean {
  const msg = text
    .toLowerCase()
    .replace(/\b(?:not|never|non[-\s]|no\s+)(?:free|trial)\b/g, '')
    .replace(/\bnon[-\s]?(?:free|trial)\b/g, '')
  // Word-ish match: "free-tier"/":free"/"free_tier" count, but "freedom" or
  // "freelance" in an unrelated quota message must not earn the claim.
  return /free(?![a-z])/.test(msg) || /trial(?![a-z])/.test(msg)
}

/**
 * Evidence-backed classification for an unavailable CherryIN model.
 * Unknown provider states are returned as `unknown`, never guessed.
 *
 * Only explicit signals earn a specific reason:
 * - retired: deprecated/replaced metadata, the deprecated taxonomy,
 *   or an explicit retired/sunset/discontinued message.
 * - free_tier_changed: quota taxonomy plus an explicit free/trial signal.
 *   Paid balance exhaustion without a free signal stays unknown.
 * - temporary: server (including 5xx) or rate-limit taxonomy, where the
 *   provider demonstrably answered. Network/stream/proxy/auth failures stay
 *   unknown because reachability or ownership cannot be proven from text alone.
 *
 * Structured evidence outranks free-text signals, mirroring the shared
 * taxonomy's own precedence (5xx first, quota before deprecated): a 503 that
 * mentions a model stays `temporary`, and a quota failure stays quota-shaped,
 * even when the prose also contains retirement-like wording. Text retirement
 * signals only decide the remaining categories.
 *
 * There is deliberately no `unsupported` reason: skipped probes never enter
 * unavailable guidance on probe evidence alone, so no production evidence can
 * earn one. (Metadata-deprecated rows show the retired explanation even when
 * their probe was skipped, because deprecation needs no probe.)
 */
export function classifyCherryInUnavailable(input: CherryInUnavailableInput): CherryInUnavailableReason {
  if (input.isDeprecated || input.hasReplaceWith) return 'retired'

  const text = input.errorText ?? ''
  const category =
    input.providerErrorCategory && isErrorCategory(input.providerErrorCategory)
      ? input.providerErrorCategory
      : classifyErrorCategory({ text, status: input.status })

  if (category === 'deprecated') return 'retired'
  if (category === 'server' || category === 'rate_limit') {
    return 'temporary'
  }
  if (category === 'quota') {
    return hasFreeTierSignal(text) ? 'free_tier_changed' : 'unknown'
  }
  if (hasRetiredSignal(text)) return 'retired'
  return 'unknown'
}

/**
 * Terminal error for a SerializedError tree. RetryError wraps every attempt in
 * `errors` with the final failure in `lastError`; the terminal entry carries
 * the structured status/category that the aggregate display text discards.
 */
export function getCherryInTerminalError(error: unknown): Record<string, unknown> | undefined {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return undefined
  const record = error as Record<string, unknown>
  const lastError = record.lastError
  if (lastError && typeof lastError === 'object' && !Array.isArray(lastError)) {
    return getCherryInTerminalError(lastError) ?? (lastError as Record<string, unknown>)
  }
  return record
}

export function getCherryInStructuredStatus(error: unknown): {
  status?: number
  providerErrorCategory?: string
} {
  const terminal = getCherryInTerminalError(error)
  if (!terminal) return {}
  const status = typeof terminal.statusCode === 'number' ? terminal.statusCode : undefined
  const providerErrorCategory =
    typeof terminal.providerErrorCategory === 'string' ? terminal.providerErrorCategory : undefined
  return { status, providerErrorCategory }
}

export interface CherryInAlternativeInput {
  unavailable: Pick<Model, 'id' | 'providerId' | 'capabilities' | 'endpointTypes'>
  candidates: readonly Model[]
  failedModelIds?: ReadonlySet<string>
  limit?: number
}

function isSameCherryInOperation(a: Pick<Model, 'capabilities' | 'endpointTypes'>, b: Model): boolean {
  // Chat models share no special operation; every non-chat operation (embedding,
  // rerank, image/video/audio generation, speech-to-text) must match exactly so
  // an embedding model is never offered a reranker as a replacement.
  return (
    isEmbeddingModel(a as Model) === isEmbeddingModel(b) &&
    isRerankModel(a) === isRerankModel(b) &&
    isGenerateImageModel(a as Model) === isGenerateImageModel(b) &&
    isGenerateVideoModel(a as Model) === isGenerateVideoModel(b) &&
    isGenerateAudioModel(a as Model) === isGenerateAudioModel(b) &&
    isSpeechToTextModel(a as Model) === isSpeechToTextModel(b) &&
    isNonChatModel(a as Model) === isNonChatModel(b)
  )
}

/**
 * Compatible available alternatives in the same provider.
 * Never includes the unavailable model itself, hidden/disabled/deprecated rows,
 * rows already known-failed, or rows with a different operation.
 * Preserves caller config by only suggesting.
 */
export function findCompatibleCherryInAlternatives({
  unavailable,
  candidates,
  failedModelIds,
  limit = 3
}: CherryInAlternativeInput): Model[] {
  const scored = candidates.filter((candidate) => {
    if (candidate.id === unavailable.id) return false
    if (candidate.providerId !== unavailable.providerId) return false
    if (!candidate.isEnabled || candidate.isHidden || candidate.isDeprecated) return false
    if (failedModelIds?.has(candidate.id)) return false
    if (!isSameCherryInOperation(unavailable, candidate)) return false
    return true
  })

  scored.sort((a, b) => {
    const aFree = isFreeModel(a) ? 0 : 1
    const bFree = isFreeModel(b) ? 0 : 1
    if (aFree !== bFree) return aFree - bFree
    return a.name.localeCompare(b.name)
  })

  return scored.slice(0, limit)
}
