import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

export function resolveEffectiveSessionPermissionMode(
  session: Pick<AgentSessionEntity, 'permissionMode'> | undefined,
  agent: AgentEntity | null
) {
  return (agent?.type === 'local' ? session?.permissionMode : undefined) ?? agent?.configuration?.permission_mode
}
