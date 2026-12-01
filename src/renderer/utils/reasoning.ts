import type { TFunction } from 'i18next'

import type { ThinkingOption } from '@renderer/types/reasoning'

const EFFORT_LABEL_KEYS: Record<ThinkingOption, string> = {
  default: 'assistants.settings.reasoning_effort.default',
  none: 'assistants.settings.reasoning_effort.off',
  minimal: 'assistants.settings.reasoning_effort.minimal',
  low: 'assistants.settings.reasoning_effort.low',
  medium: 'assistants.settings.reasoning_effort.medium',
  high: 'assistants.settings.reasoning_effort.high',
  xhigh: 'assistants.settings.reasoning_effort.xhigh',
  max: 'assistants.settings.reasoning_effort.max',
  ultra: 'assistants.settings.reasoning_effort.ultra',
  auto: 'assistants.settings.reasoning_effort.auto'
}

const NATIVE_EFFORT_LABEL_KEYS = new Map<string, string>([
  ['Balanced', 'local_agents.config.balanced'],
  ['Deep', 'local_agents.config.deep'],
  ['On', 'local_agents.thinking_on'],
  ['On (default)', 'local_agents.thinking_on_default']
])

export function reasoningEffortLabel(value: string, t: TFunction, nativeName?: string) {
  if (Object.hasOwn(EFFORT_LABEL_KEYS, value)) return t(EFFORT_LABEL_KEYS[value as ThinkingOption])
  if (value === 'off') return t('assistants.settings.reasoning_effort.off')
  const name = nativeName ?? value
  const nativeKey = NATIVE_EFFORT_LABEL_KEYS.get(name)
  if (nativeKey) return t(nativeKey)
  if (value === 'on') return t('local_agents.thinking_on')
  return name
}
