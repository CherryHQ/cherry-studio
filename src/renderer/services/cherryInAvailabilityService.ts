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
  /**
   * Connection fingerprint captured when the probe ran. Validated on read
   * (when the caller supplies the current provider) so an endpoint/header/
   * auth edit made while Settings for this provider was unmounted still
   * invalidates the summary — in-memory `clearForProvider` alone only fires
   * while a Settings hook is mounted to observe the change.
   */
  connectionFingerprint?: string
  /**
   * Credential fingerprint of the set the probe ran under (identity, key,
   * enabled state and label of every entry). Validated on read against the
   * service-tracked current fingerprint for the provider, so evidence
   * collected before a key was added/enabled/removed stays invalid even when
   * no mounted hook observed the transition (remount, overlapped preparation,
   * or an already-invalidated epoch reused by the preparation guard).
   */
  credentialFingerprint?: string
  errorText?: string
  status?: number
  providerErrorCategory?: string
}

/** Structural view of the provider fields that decide what a probe hits. */
export interface CherryInConnectionFingerprintInput {
  endpointConfigs?: Provider['endpointConfigs']
  defaultChatEndpoint?: Provider['defaultChatEndpoint']
  authType?: Provider['authType']
  authMethods?: Provider['authMethods']
  fastMode?: Provider['fastMode']
  settings?: {
    extraHeaders?: Provider['settings']['extraHeaders']
    apiVersion?: Provider['settings']['apiVersion']
    timeout?: Provider['settings']['timeout']
    isAuthed?: Provider['settings']['isAuthed']
  }
}

const keyFor = (modelId: UniqueModelId) => `cherryin-model-availability.${modelId}`

class CherryInAvailabilityService {
  /** Exact provider id per known summary — bulk clearing never parses ids. */
  private readonly providerIdByModelId = new Map<UniqueModelId, string>()
  /**
   * Latest credential fingerprint observed per provider. The credential hook
   * registers the rendered/prepared set on mount and on every change; reads
   * reject summaries recorded under a different set. Kept on the singleton so
   * it survives the hook remounting (provider switch away and back).
   */
  private readonly credentialFingerprintByProvider = new Map<string, string>()

  setCurrentCredentialFingerprint(providerId: string, fingerprint: string): void {
    this.credentialFingerprintByProvider.set(providerId, fingerprint)
  }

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
      supportsStreaming: model.supportsStreaming ?? null,
      // Chat eligibility and Fast transport decide whether/how a probe or a
      // request is dispatched at all; custom parameters ride along on real
      // requests, so editing any of them invalidates prior evidence.
      supportsChat: model.supportsChat ?? null,
      supportsFastMode: model.supportsFastMode ?? null,
      customParameters: model.customParameters ?? null,
      parameterSupport: model.parameterSupport ?? null
    })
  }

  /**
   * Effective connection fingerprint for availability invalidation. Covers every
   * endpoint override (primary, Anthropic, secondary Google/image drafts) plus
   * custom headers and the API version — all of which change what a probe or a
   * request actually hits. Credential identity/enabled state is tracked
   * separately via `credentialChangeVersion`. Only the user-owned endpoint
   * fields (`baseUrl`, `dialect`) are hashed, in sorted endpoint order, so
   * the same provider read through different runtime merges fingerprints
   * identically (a summary written from Settings must validate in the
   * selector).
   */
  createConnectionFingerprint(provider: CherryInConnectionFingerprintInput | Provider | null | undefined): string {
    const endpointOverrides = provider?.endpointConfigs
      ? Object.entries(provider.endpointConfigs)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([endpointType, config]) => [
            endpointType,
            { baseUrl: config?.baseUrl ?? null, dialect: config?.dialect ?? null }
          ])
      : null
    return JSON.stringify({
      endpointOverrides,
      extraHeaders: provider?.settings?.extraHeaders ?? null,
      apiVersion: provider?.settings?.apiVersion ?? null,
      timeout: provider?.settings?.timeout ?? null,
      isAuthed: provider?.settings?.isAuthed ?? null,
      authType: provider?.authType ?? null,
      authMethods: provider?.authMethods ?? null,
      fastMode: provider?.fastMode ?? null,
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

  readValid(
    model: Model,
    provider?: CherryInConnectionFingerprintInput | Provider | null
  ): CherryInAvailabilitySummary | undefined {
    const summary = this.read(model.id)
    if (!summary) return undefined
    if (summary.providerId !== model.providerId) return undefined
    if (summary.fingerprint !== this.createModelFingerprint(model)) return undefined
    // Summaries recorded with a connection fingerprint are only valid for
    // that connection: an endpoint/header/auth edit made while no Settings
    // hook was mounted to clear them still invalidates on read. Summaries
    // without one (older callers) keep the model-fingerprint-only check.
    if (
      provider &&
      summary.connectionFingerprint != null &&
      summary.connectionFingerprint !== this.createConnectionFingerprint(provider)
    ) {
      return undefined
    }
    // Summaries recorded with a credential fingerprint are only valid for
    // that credential set. The current set is tracked by the credential hook
    // (mount, rendered changes, preparation) — when it is known and differs,
    // the evidence predates the current keys (e.g. a working key added while
    // the key-list refresh failed or a preparation overlapped) and must not
    // keep the model disabled. Summaries without one keep prior behavior.
    if (summary.credentialFingerprint != null) {
      const current = this.credentialFingerprintByProvider.get(summary.providerId)
      if (current != null && current !== summary.credentialFingerprint) return undefined
    }
    return summary
  }
}

export const cherryInAvailabilityService = new CherryInAvailabilityService()
