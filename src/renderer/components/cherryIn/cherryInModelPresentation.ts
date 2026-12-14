import type { TFunction } from 'i18next'

import {
  classifyCherryInUnavailable,
  isCherryInProviderId,
  type CherryInUnavailableReason
} from '@renderer/utils/cherryInModelAvailability'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { readValidCherryInAvailability } from './cherryInAvailabilityCache'

const REASON_I18N_KEYS: Record<CherryInUnavailableReason, string> = {
  retired: 'settings.models.check.unavailable.retired',
  free_tier_changed: 'settings.models.check.unavailable.free_tier_changed',
  temporary: 'settings.models.check.unavailable.temporary',
  unsupported: 'settings.models.check.unavailable.unsupported',
  unknown: 'settings.models.check.unavailable.unknown'
}

/**
 * CherryIN unavailable presentation for the model selector.
 * Keeps the stale model visible but not selectable, with an evidence-backed
 * reason. Unknown states stay unknown; free availability is never promised.
 *
 * Reads the persistent availability summary (survives Settings navigation,
 * reconciled by checkedAt, invalidated on model fingerprint changes) instead
 * of the volatile batch-check cache cleared on unmount. Partial successes stay
 * selectable; only completely failed or deprecated rows are disabled.
 */
export function getCherryInSelectorPresentation(
  model: Model,
  _provider: Provider,
  t: TFunction
): { disabled: boolean; description: string } | undefined {
  if (!isCherryInProviderId(model.providerId)) return undefined
  if (!model.isDeprecated) {
    const summary = readValidCherryInAvailability(model)
    if (!summary || summary.kind !== 'failed') return undefined
    const reason = classifyCherryInUnavailable({
      errorText: summary.errorText,
      status: summary.status,
      providerErrorCategory: summary.providerErrorCategory,
      isDeprecated: model.isDeprecated,
      hasReplaceWith: Boolean(model.replaceWith)
    })
    return {
      disabled: true,
      description: t(REASON_I18N_KEYS[reason])
    }
  }

  const reason = classifyCherryInUnavailable({
    isDeprecated: model.isDeprecated,
    hasReplaceWith: Boolean(model.replaceWith)
  })
  return {
    disabled: true,
    description: t(REASON_I18N_KEYS[reason])
  }
}
