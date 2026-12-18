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
 * changes clear it via `clearForProvider`.
 *
 * This service is the single owner of the retained summaries and their
 * provider registry; Settings rows, recommendation ranking, and the model
 * selector only consume its results.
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

class CherryInAvailabilityService {
  /** Exact provider id per known summary — bulk clearing never parses ids. */
  private readonly providerIdByModelId = new Map<UniqueModelId, string>()

  createModelFingerprint(model: Model): string {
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
  createConnectionFingerprint(provider: Provider | undefined): string {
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

  read(modelId: UniqueModelId): CherryInAvailabilitySummary | undefined {
    const summary = cacheService.getCasual<CherryInAvailabilitySummary>(keyFor(modelId))
    if (summary) this.providerIdByModelId.set(modelId, summary.providerId)
    return summary
  }

  write(summary: CherryInAvailabilitySummary): void {
    const existing = this.read(summary.modelId)
    if (existing && existing.checkedAt > summary.checkedAt) return
    this.providerIdByModelId.set(summary.modelId, summary.providerId)
    cacheService.setCasual(keyFor(summary.modelId), summary)
  }

  clear(modelId: UniqueModelId): void {
    this.providerIdByModelId.delete(modelId)
    cacheService.deleteCasual(keyFor(modelId))
  }

  clearForProvider(providerId: string): void {
    for (const [modelId, knownProviderId] of [...this.providerIdByModelId]) {
      if (knownProviderId === providerId) {
        this.clear(modelId)
      }
    }
  }

  readValid(model: Model): CherryInAvailabilitySummary | undefined {
    const summary = this.read(model.id)
    if (!summary) return undefined
    if (summary.providerId !== model.providerId) return undefined
    if (summary.fingerprint !== this.createModelFingerprint(model)) return undefined
    return summary
  }
}

export const cherryInAvailabilityService = new CherryInAvailabilityService()
