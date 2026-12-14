import type { Model } from '@shared/data/types/model'
import { classifyErrorCategory } from '@shared/utils/errorCategory'
import { isFreeModel, isNonChatModel } from '@shared/utils/model'

export const CHERRYIN_PROVIDER_ID = 'cherryin'

export type CherryInUnavailableReason = 'retired' | 'free_tier_changed' | 'temporary' | 'unsupported' | 'unknown'

export interface CherryInUnavailableInput {
  errorText?: string
  status?: number
  isDelisted?: boolean
  isDeprecated?: boolean
  hasReplaceWith?: boolean
  isSkippedUnsupported?: boolean
  providerReachable?: boolean
}

export function isCherryInProviderId(providerId: string): boolean {
  return providerId === CHERRYIN_PROVIDER_ID
}

function hasRetiredSignal(text: string): boolean {
  const msg = text.toLowerCase()
  return (
    msg.includes('retired') ||
    msg.includes('sunset') ||
    msg.includes('decommission') ||
    msg.includes('deprecated') ||
    msg.includes('has been removed') ||
    msg.includes('no longer available') ||
    msg.includes('no longer supported') ||
    msg.includes('discontinued')
  )
}

/**
 * Evidence-backed classification for an unavailable CherryIN model.
 * Unknown provider states are returned as `unknown`, never guessed.
 */
export function classifyCherryInUnavailable(input: CherryInUnavailableInput): CherryInUnavailableReason {
  if (input.isDelisted || input.isDeprecated || input.hasReplaceWith) return 'retired'
  if (input.isSkippedUnsupported) return 'unsupported'

  const text = input.errorText ?? ''
  const category = classifyErrorCategory({ text, status: input.status })

  if (category === 'quota') return 'free_tier_changed'
  if (category === 'deprecated') return 'retired'
  if (category === 'model') return 'retired'
  if (hasRetiredSignal(text)) return 'retired'
  if (category === 'server' || category === 'network' || category === 'stream' || category === 'proxy') {
    return 'temporary'
  }
  if (category === 'rate_limit') return 'temporary'
  if (category === 'auth' || category === 'permission' || category === 'region' || category === 'bad_request') {
    return 'unsupported'
  }
  return 'unknown'
}

export interface CherryInAlternativeInput {
  unavailable: Pick<Model, 'id' | 'providerId' | 'capabilities' | 'endpointTypes'>
  candidates: readonly Model[]
  failedModelIds?: ReadonlySet<string>
  limit?: number
}

/**
 * Compatible available alternatives in the same provider.
 * Never includes the unavailable model itself, hidden/disabled/deprecated rows,
 * or rows already known-failed. Preserves caller config by only suggesting.
 */
export function findCompatibleCherryInAlternatives({
  unavailable,
  candidates,
  failedModelIds,
  limit = 3
}: CherryInAlternativeInput): Model[] {
  const unavailableIsNonChat = isNonChatModel(unavailable as Model)
  const scored = candidates.filter((candidate) => {
    if (candidate.id === unavailable.id) return false
    if (candidate.providerId !== unavailable.providerId) return false
    if (!candidate.isEnabled || candidate.isHidden || candidate.isDeprecated) return false
    if (failedModelIds?.has(candidate.id)) return false
    if (isNonChatModel(candidate) !== unavailableIsNonChat) return false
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
