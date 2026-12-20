import type { ModelWithStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { HealthStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { isModelCompletelyFailed } from '@renderer/pages/settings/ProviderSettings/utils/healthCheck'
import {
  cherryInAvailabilityService,
  type CherryInConnectionFingerprintInput
} from '@renderer/services/cherryInAvailabilityService'
import { healthCheckErrorToDisplayString } from '@renderer/services/modelHealthCheck'
import {
  getCherryInStructuredStatus,
  getCherryInTerminalError,
  isCherryInModelTarget
} from '@renderer/utils/cherryInModelAvailability'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

export interface CherryInAvailabilitySyncOptions {
  /**
   * False when the probe covered only a subset of the enabled credentials
   * (e.g. a single-key retry while other keys are enabled). A partial failure
   * must not disable the model because ordinary requests fall back across
   * enabled keys; the previous completed evidence is retained instead. A pass
   * always proves availability, so it is recorded regardless of coverage.
   */
  allEnabledCredentialsChecked?: boolean
  /** Connection fingerprint captured by the caller; defaults to the provider's. */
  connectionFingerprint?: string
  /**
   * Credential fingerprint of the refreshed set the probe actually used.
   * Recorded on the summary and registered as the provider's current set, so
   * reads reject evidence collected under a previous credential set even if
   * the transition was never observed by a mounted hook.
   */
  credentialFingerprint?: string
}

/**
 * Mirrors a Settings check result into the persistent CherryIN summary.
 * `checking`/`skipped` rows never probed, so they retain completed evidence
 * instead of erasing it (an interrupted recheck must not make a failed model
 * selectable). Partial successes (some key passed) are recorded as `ok` so the
 * model stays selectable; only completely failed rows probed across every
 * enabled credential are recorded as `failed` with structured evidence.
 */
export function syncCherryInAvailability(
  status: ModelWithStatus,
  provider?: (Pick<Provider, 'id' | 'presetProviderId'> & CherryInConnectionFingerprintInput) | Provider | null,
  options?: CherryInAvailabilitySyncOptions
): void {
  if (!isCherryInModelTarget(status.model, provider)) return
  if (status.kind === 'skipped' || status.kind === 'checking') {
    return
  }
  const checkedAt = status.checkedAt ?? Date.now()
  const fingerprint = cherryInAvailabilityService.createModelFingerprint(status.model)
  // Capture the connection the probe ran under so later reads can reject
  // evidence recorded before an endpoint/header/auth edit, even when that
  // edit happened while no Settings hook was mounted to clear summaries.
  const connectionFingerprint =
    options?.connectionFingerprint ?? cherryInAvailabilityService.createConnectionFingerprint(provider ?? undefined)
  const credentialFingerprint = options?.credentialFingerprint
  if (credentialFingerprint != null) {
    cherryInAvailabilityService.setCurrentCredentialFingerprint(status.model.providerId, credentialFingerprint)
  }
  if (status.kind === 'ok' || !isModelCompletelyFailed(status)) {
    cherryInAvailabilityService.write({
      modelId: status.model.id,
      providerId: status.model.providerId,
      kind: 'ok',
      checkedAt,
      fingerprint,
      connectionFingerprint,
      credentialFingerprint
    })
    return
  }
  if (options?.allEnabledCredentialsChecked === false) {
    return
  }
  const firstFailed = status.keyResults.find((key) => key.kind === 'failed')?.error ?? status.error
  const terminal = getCherryInTerminalError(firstFailed) ?? firstFailed
  const { status: statusCode, providerErrorCategory } = getCherryInStructuredStatus(terminal ?? firstFailed)
  const errorText =
    healthCheckErrorToDisplayString(
      (terminal as Parameters<typeof healthCheckErrorToDisplayString>[0]) ?? firstFailed
    ) || undefined
  cherryInAvailabilityService.write({
    modelId: status.model.id,
    providerId: status.model.providerId,
    kind: 'failed',
    checkedAt,
    fingerprint,
    connectionFingerprint,
    credentialFingerprint,
    errorText,
    status: statusCode,
    providerErrorCategory
  })
}

/**
 * Credential-free fallback for Settings rows when the volatile row result is
 * gone (e.g. after switching providers and returning, which drops the
 * volatile cache while the selector still disables the model from the
 * persistent summary). Carries no per-key diagnostics — only the summary's
 * error text and the actual probe timestamp. Lives in the pages layer so
 * shared presentation buckets never import page-level check types.
 */
export function getCherryInFallbackStatus(
  model: Model,
  provider?: (Pick<Provider, 'id' | 'presetProviderId'> & CherryInConnectionFingerprintInput) | Provider | null
): ModelWithStatus | undefined {
  if (!isCherryInModelTarget(model, provider)) return undefined
  const summary = cherryInAvailabilityService.readValid(model, provider ?? undefined)
  if (!summary || summary.kind !== 'failed') return undefined
  // Preserve the summary's structured evidence so the popover classifies the
  // same way as the selector: the aggregate display text alone loses the HTTP
  // status and provider category (e.g. a 503 "model unavailable" would degrade
  // from temporary to unknown).
  const error =
    summary.errorText != null
      ? {
          name: 'CherryInAvailabilityError',
          message: summary.errorText,
          stack: null,
          ...(summary.status != null ? { statusCode: summary.status } : {}),
          ...(summary.providerErrorCategory != null ? { providerErrorCategory: summary.providerErrorCategory } : {})
        }
      : undefined
  return {
    kind: 'failed',
    model,
    status: HealthStatus.FAILED,
    keyResults: [],
    checking: false,
    error,
    checkedAt: summary.checkedAt,
    allEnabledCredentialsChecked: true
  }
}
