import { resolveGlobalContextSettings } from '@main/ai/contextBuild/resolveRequestContextSettings'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { resolveEffectiveContextSettings } from '@shared/utils/contextSettings'

export function taskCompactionPercent(
  session: AgentSessionEntity & { isTaskReuseTarget?: boolean },
  agent?: Pick<AgentEntity, 'configuration'>
) {
  if (!session.isTaskReuseTarget) return undefined
  const effective = resolveEffectiveContextSettings(
    resolveGlobalContextSettings(),
    agent?.configuration?.context_settings
  )
  if (!effective.enabled || !effective.compress.enabled) return undefined
  return effective.compress.thresholdPercent
}
