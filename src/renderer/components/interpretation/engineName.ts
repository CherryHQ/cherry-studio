import type { TFunction } from 'i18next'

import type { InterpretationEngineIdentity } from '@shared/ai/interpretation'

/** Real engines have proper names. The engines of a development build are named after what they show. */
export function engineName(engine: InterpretationEngineIdentity, t: TFunction): string {
  if (!engine.demo) return engine.name
  if (engine.demo === 'failure') return t('interpretation.settings.demo_failure')
  return t(engine.kind === 'cloud' ? 'interpretation.settings.demo_cloud' : 'interpretation.settings.demo_engine')
}
