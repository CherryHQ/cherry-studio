import type { TFunction } from 'i18next'

import type { ThinkingOption } from '@renderer/types/reasoning'
import { deriveThinkingOptions } from '@shared/ai/reasoning'
import type { Model, ServiceTierSelection } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { resolveWebToolRoutes } from '@shared/utils/provider'

export const SERVICE_TIER_LABEL_KEYS: Record<ServiceTierSelection, string> = {
  standard: 'agent.speed.service_tier.standard',
  auto: 'agent.speed.service_tier.auto',
  fast: 'agent.speed.service_tier.fast',
  flex: 'agent.speed.service_tier.flex'
}

export const REASONING_EFFORT_ORDER: readonly ThinkingOption[] = [
  'default',
  'none',
  'auto',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra'
]

export function getOrderedThinkingOptions(model: Model): ThinkingOption[] {
  const declaredEfforts = new Set(deriveThinkingOptions(model) ?? [])
  return REASONING_EFFORT_ORDER.filter((effort) => declaredEfforts.has(effort))
}

/** Hide only effort-specific conflicts that cannot use the configured client search fallback. */
export function getUnavailableReasoningEfforts(
  model: Model,
  provider: Provider | undefined,
  options: Omit<Parameters<typeof resolveWebToolRoutes>[2], 'reasoningEffort'>
): ThinkingOption[] {
  return getOrderedThinkingOptions(model).filter((effort) => {
    if (effort === 'default') return false
    const routes = resolveWebToolRoutes(model, provider, { ...options, reasoningEffort: effort })
    return routes.webSearch === 'none' && routes.reasons?.webSearch === 'openai-minimal-reasoning'
  })
}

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

const NATIVE_EFFORT_LABEL_KEYS: Record<string, string> = {
  Balanced: 'local_agents.config.balanced',
  Deep: 'local_agents.config.deep',
  On: 'local_agents.thinking_on',
  'On (default)': 'local_agents.thinking_on_default'
}

export function reasoningEffortLabel(value: string, t: TFunction, nativeName?: string) {
  if (Object.hasOwn(EFFORT_LABEL_KEYS, value)) return t(EFFORT_LABEL_KEYS[value as ThinkingOption])
  if (value === 'off') return t('assistants.settings.reasoning_effort.off')
  const name = nativeName ?? value
  if (Object.hasOwn(NATIVE_EFFORT_LABEL_KEYS, name)) return t(NATIVE_EFFORT_LABEL_KEYS[name])
  if (value === 'on') return t('local_agents.thinking_on')
  return name
}
