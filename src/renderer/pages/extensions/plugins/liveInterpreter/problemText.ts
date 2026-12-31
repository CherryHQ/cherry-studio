import { ERROR_KEYS } from '@renderer/components/interpretation/captionErrors'

import type { SetupProblem } from './interpreterSetup'

export function problemKey(problem: SetupProblem): string {
  if (problem === 'no_engine') return 'interpretation.settings.no_engine'
  if (problem === 'engine_not_chosen') return 'interpretation.settings.engine_not_chosen'
  return ERROR_KEYS[problem]
}
