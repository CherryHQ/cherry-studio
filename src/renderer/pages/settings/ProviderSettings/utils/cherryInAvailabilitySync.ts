import {
  clearCherryInAvailability,
  createCherryInModelFingerprint,
  writeCherryInAvailability
} from '@renderer/components/cherryIn/cherryInAvailabilityCache'
import type { ModelWithStatus } from '@renderer/pages/settings/ProviderSettings/types/healthCheck'
import { isModelCompletelyFailed } from '@renderer/pages/settings/ProviderSettings/utils/healthCheck'
import { healthCheckErrorToDisplayString } from '@renderer/services/modelHealthCheck'
import {
  getCherryInStructuredStatus,
  getCherryInTerminalError,
  isCherryInProviderId
} from '@renderer/utils/cherryInModelAvailability'

/**
 * Mirrors a Settings check result into the persistent CherryIN summary.
 * Skipped/checking rows clear prior evidence (no probe ran). Partial successes
 * (some key passed) are recorded as `ok` so the model stays selectable; only
 * completely failed rows are recorded as `failed` with structured evidence.
 */
export function syncCherryInAvailability(status: ModelWithStatus): void {
  if (!isCherryInProviderId(status.model.providerId)) return
  if (status.kind === 'skipped' || status.kind === 'checking') {
    clearCherryInAvailability(status.model.id)
    return
  }
  const checkedAt = status.checkedAt ?? Date.now()
  const fingerprint = createCherryInModelFingerprint(status.model)
  if (status.kind === 'ok' || !isModelCompletelyFailed(status)) {
    writeCherryInAvailability({
      modelId: status.model.id,
      providerId: status.model.providerId,
      kind: 'ok',
      checkedAt,
      fingerprint
    })
    return
  }
  const firstFailed = status.keyResults.find((key) => key.kind === 'failed')?.error ?? status.error
  const terminal = getCherryInTerminalError(firstFailed) ?? firstFailed
  const { status: statusCode, providerErrorCategory } = getCherryInStructuredStatus(terminal ?? firstFailed)
  const errorText =
    healthCheckErrorToDisplayString(
      (terminal as Parameters<typeof healthCheckErrorToDisplayString>[0]) ?? firstFailed
    ) || undefined
  writeCherryInAvailability({
    modelId: status.model.id,
    providerId: status.model.providerId,
    kind: 'failed',
    checkedAt,
    fingerprint,
    errorText,
    status: statusCode,
    providerErrorCategory
  })
}
