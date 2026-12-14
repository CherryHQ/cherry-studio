import type { TFunction } from 'i18next'

import { cacheService } from '@data/CacheService'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import {
  classifyCherryInUnavailable,
  isCherryInProviderId,
  type CherryInUnavailableReason
} from '@shared/utils/cherryInModelAvailability'

const REASON_I18N_KEYS: Record<CherryInUnavailableReason, string> = {
  retired: 'settings.models.check.unavailable.retired',
  free_tier_changed: 'settings.models.check.unavailable.free_tier_changed',
  temporary: 'settings.models.check.unavailable.temporary',
  unsupported: 'settings.models.check.unavailable.unsupported',
  unknown: 'settings.models.check.unavailable.unknown'
}

// Must stay in sync with `modelHealthStatusCache.keyFor` in ProviderSettings.
// Read through the data-layer cache directly so this shared presentation
// helper does not import the pages layer (renderer layering rules).
function readCherryInFailedStatus(modelId: UniqueModelId):
  | {
      kind: 'failed'
      keyResults: readonly { kind: string; error?: { message?: unknown } }[]
      error?: { message?: unknown }
    }
  | undefined {
  const status = cacheService.getCasual<{ kind?: string }>(`model-health-status.${modelId}`)
  if (!status || status.kind !== 'failed') return undefined
  return status as {
    kind: 'failed'
    keyResults: readonly { kind: string; error?: { message?: unknown } }[]
    error?: { message?: unknown }
  }
}

/**
 * CherryIN unavailable presentation for the model selector.
 * Keeps the stale model visible but not selectable, with an evidence-backed
 * reason. Unknown states stay unknown; free availability is never promised.
 */
export function getCherryInSelectorPresentation(
  model: Model,
  _provider: Provider,
  t: TFunction
): { disabled: boolean; description: string } | undefined {
  if (!isCherryInProviderId(model.providerId)) return undefined
  const status = readCherryInFailedStatus(model.id)
  const isFailed = status?.kind === 'failed'
  if (!model.isDeprecated && !isFailed) return undefined

  const firstError = status?.keyResults.find((key) => key.kind === 'failed')?.error ?? status?.error
  const rawText =
    firstError && typeof firstError === 'object' && 'message' in firstError ? String(firstError.message ?? '') : ''
  const reason = classifyCherryInUnavailable({
    errorText: rawText,
    isDeprecated: model.isDeprecated,
    hasReplaceWith: Boolean(model.replaceWith),
    providerReachable: true
  })
  return {
    disabled: true,
    description: t(REASON_I18N_KEYS[reason])
  }
}
