import { useTranslation } from 'react-i18next'

import { useSharedCacheSelector } from '@data/hooks/useCache'
import { ERROR_KEYS } from '@renderer/components/interpretation/captionErrors'
import type { InterpretationModelChoice } from '@shared/ai/interpretation'
import { LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

import type { SetupProblem } from './interpreterSetup'

/** Puts a problem into words. A failed download of the engine's models is named, as the reason for a missing model. */
export function useProblemText(models: readonly InterpretationModelChoice[]) {
  const { t, i18n } = useTranslation()
  const failed = useSharedCacheSelector([LOCAL_MODEL_STATUS_CACHE_KEY], ([statuses]) =>
    models
      .filter(({ selected, bundleId }) => selected && statuses?.[bundleId]?.status === 'error')
      .map(({ name }) => name)
  )
  return (problem: SetupProblem) => {
    if (problem === 'no_engine') return t('interpretation.settings.no_engine')
    if (problem === 'engine_not_chosen') return t('interpretation.settings.engine_not_chosen')
    if (problem === 'model_required' && failed.length > 0)
      return t('interpretation.settings.download_failed', {
        name: new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(failed)
      })
    return t(ERROR_KEYS[problem])
  }
}
