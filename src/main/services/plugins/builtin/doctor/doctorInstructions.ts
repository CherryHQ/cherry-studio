import { getAppLanguage } from '@main/i18n'

import chinese from '../../../../../../resources/builtin-agents/cherry-assistant/.claude/skills/cherry-doctor/references/diagnosis-zh.md?raw'
import english from '../../../../../../resources/builtin-agents/cherry-assistant/.claude/skills/cherry-doctor/references/diagnosis.md?raw'

// Doctor cannot read arbitrary files. Supply its bundled procedure without granting filesystem access.
export function doctorInstructions() {
  return (getAppLanguage().startsWith('zh') ? chinese : english).trim()
}
