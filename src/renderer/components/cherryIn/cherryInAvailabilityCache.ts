import { cacheService } from '@data/CacheService'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

/**
 * Persistent CherryIN availability summary shared by the Settings batch check,
 * the single-model connection check, and the model selector.
 *
 * Unlike `model-health-status.*` (volatile per-row diagnostics with credential
 * entries, cleared on unmount/provider switch), this summary survives
 * navigation, stores no credentials, reconciles by `checkedAt` (newer wins),
 * and invalidates when the model fingerprint changes. Credential/endpoint
 * changes clear it via `clearCherryInAvailabilitiesForProvider`.
 */

export interface CherryInAvailabilitySummary {
  modelId: UniqueModelId
  providerId: string
  /** `failed` means completely failed (no credential succeeded); partial success stays `ok`. */
  kind: 'failed' | 'ok'
  checkedAt: number
  fingerprint: string
  errorText?: string
  status?: number
  providerErrorCategory?: string
}

const keyFor = (modelId: UniqueModelId) => `cherryin-model-availability.${modelId}`
const knownIds = new Set<UniqueModelId>()

export function createCherryInModelFingerprint(model: Model): string {
  return JSON.stringify({
    providerId: model.providerId,
    apiModelId: model.apiModelId ?? '',
    capabilities: [...model.capabilities].sort(),
    inputModalities: [...(model.inputModalities ?? [])].sort(),
    outputModalities: [...(model.outputModalities ?? [])].sort(),
    endpointTypes: model.endpointTypes ?? [],
    // The request pipeline selects streaming vs non-streaming paths from this
    // flag, so a change must invalidate prior availability evidence.
    supportsStreaming: model.supportsStreaming ?? null
  })
}

/**
 * Effective connection fingerprint for availability invalidation. Covers every
 * endpoint override (primary, Anthropic, secondary Google/image drafts) plus
 * custom headers and the API version — all of which change what a probe or a
 * request actually hits. Credential identity/enabled state is tracked
 * separately via `credentialChangeVersion`.
 */
export function createCherryInConnectionFingerprint(provider: Provider | undefined): string {
  return JSON.stringify({
    endpointConfigs: provider?.endpointConfigs ?? null,
    extraHeaders: provider?.settings?.extraHeaders ?? null,
    apiVersion: provider?.settings?.apiVersion ?? null,
    authType: provider?.authType ?? null,
    // Models without explicit endpoint types resolve through the provider
    // default, so switching it changes what a probe or request actually hits.
    defaultChatEndpoint: provider?.defaultChatEndpoint ?? null
  })
}

export function readCherryInAvailability(modelId: UniqueModelId): CherryInAvailabilitySummary | undefined {
  return cacheService.getCasual<CherryInAvailabilitySummary>(keyFor(modelId))
}

export function writeCherryInAvailability(summary: CherryInAvailabilitySummary): void {
  const existing = readCherryInAvailability(summary.modelId)
  if (existing && existing.checkedAt > summary.checkedAt) return
  knownIds.add(summary.modelId)
  cacheService.setCasual(keyFor(summary.modelId), summary)
}

export function clearCherryInAvailability(modelId: UniqueModelId): void {
  knownIds.delete(modelId)
  cacheService.deleteCasual(keyFor(modelId))
}

export function clearCherryInAvailabilitiesForProvider(providerId: string): void {
  for (const modelId of [...knownIds]) {
    if (modelId.startsWith(`${providerId}::`)) {
      clearCherryInAvailability(modelId)
    }
  }
}

export function readValidCherryInAvailability(model: Model): CherryInAvailabilitySummary | undefined {
  const summary = readCherryInAvailability(model.id)
  if (!summary) return undefined
  if (summary.providerId !== model.providerId) return undefined
  if (summary.fingerprint !== createCherryInModelFingerprint(model)) return undefined
  return summary
}
