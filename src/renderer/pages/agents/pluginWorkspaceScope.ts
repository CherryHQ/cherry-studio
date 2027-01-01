import type { AgentSessionScope } from '@cherrystudio/protocol/domain/agent-session'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'

/** Badges and panels must agree on the same project and active environment without exposing host metadata. */
export function resolvePluginWorkspaceScope({
  workspaceType,
  workspaceId,
  workspacePath,
  environment
}: {
  workspaceType?: AgentWorkspaceType
  workspaceId?: string
  workspacePath?: string
  environment?: AgentSessionEntity['environment']
}): Pick<AgentSessionScope, 'workspaceId' | 'workspacePath' | 'environment'> {
  if (workspaceType === AGENT_WORKSPACE_TYPE.SYSTEM) {
    return { workspaceId: null, workspacePath: null, environment: null }
  }
  return {
    workspaceId: workspaceId ?? null,
    workspacePath: workspacePath ?? null,
    environment:
      environment && !environment.releasedAt
        ? {
            id: environment.id,
            name: environment.name,
            path: environment.path,
            pluginId: environment.pluginId,
            provisionerId: environment.provisionerId
          }
        : null
  }
}
