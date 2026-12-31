import { resolveGlobalContextSettings } from '@main/ai/contextBuild/resolveRequestContextSettings'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { resolveEffectiveContextSettings } from '@shared/utils/contextSettings'

/**
 * The Context Management threshold for a session that is not a reused scheduled-task target.
 * pi-durable checks it before admitting a submission and compacts at that point; `undefined` keeps
 * the runtime's native policy in charge when context management or auto-compression is switched off.
 */
export function globalCompactionPercent(agent?: Pick<AgentEntity, 'configuration'>) {
  const effective = resolveEffectiveContextSettings(
    resolveGlobalContextSettings(),
    agent?.configuration?.context_settings
  )
  if (!effective.enabled || !effective.compress.enabled) return undefined
  return effective.compress.thresholdPercent
}

export function taskCompactionPercent(
  session: AgentSessionEntity & { isTaskReuseTarget?: boolean },
  agent?: Pick<AgentEntity, 'configuration'>
) {
  if (!session.isTaskReuseTarget) return undefined
  return globalCompactionPercent(agent)
}
