import { useTranslation } from 'react-i18next'

import { useSharedCacheSelector } from '@data/hooks/useCache'
import { ERROR_KEYS } from '@renderer/components/interpretation/captionErrors'
import type { InterpretationModelChoice } from '@shared/ai/interpretation'
import type { UnsuitableReason } from '@shared/ai/modelSuitability'
import { LOCAL_MODEL_STATUS_CACHE_KEY } from '@shared/data/presets/localModel'

import type { SetupProblem } from './interpreterSetup'

/** These rule out every local model of the same kind, so they come before what speaks against one model. */
const COMPUTER_REASONS = [
  ['unsupported-platform', 'interpretation.settings.unusable_platform'],
  ['unsupported-architecture', 'interpretation.settings.unusable_processor'],
  ['unsupported-version', 'interpretation.settings.unusable_version']
] as const satisfies readonly (readonly [UnsuitableReason, string])[]

/**
 * Puts a problem into words. `models` are all models of the engine: a failed download or a model that cannot be used
 * here says more than the problem itself.
 */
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
    if (problem === 'unsupported') {
      const unusable = models.filter((model) => model.selected && model.unusable)
      const onComputer = COMPUTER_REASONS.find(([reason]) => unusable.some((model) => model.unusable?.includes(reason)))
      if (onComputer) return t(onComputer[1])
      if (unusable.length > 0)
        return t(
          unusable[0].unusable?.includes('segment-only')
            ? 'interpretation.settings.unusable_slow'
            : 'interpretation.settings.unusable_model',
          { name: unusable[0].name }
        )
    }
    return t(ERROR_KEYS[problem])
  }
}
