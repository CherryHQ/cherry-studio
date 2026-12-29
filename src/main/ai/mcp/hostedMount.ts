import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { buildRawMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isHostedMcpServer } from '@shared/utils/mcp'

import { hostedRegistration } from './hostedMcp'

export type HostedMount = NonNullable<ReturnType<typeof bindHostedMount>>

/** Read identity from Main, never from the model, request metadata or a caller's cached Agent object. */
export function bindHostedMount(server: McpServer, sessionId: string) {
  const registration = hostedRegistration(server)
  if (!registration || !server.isActive) return
  const session = agentSessionService.getById(sessionId, { includeTaskReuse: true })
  const agentId = session.agentId
  if (!agentId || !agentService.getAgent(agentId)?.mcps?.includes(server.id)) return
  const workspacePath = getSessionWorkingDirectory(session)
  const { signal, key } = registration.mount(agentId)
  const live = () => {
    if (signal.aborted) return
    try {
      const latest = mcpServerService.getById(server.id)
      if (!latest.isActive || hostedRegistration(latest) !== registration) return
      const active = agentSessionService.getById(sessionId, { includeTaskReuse: true })
      if (
        active.agentId !== agentId ||
        active.workspaceId !== session.workspaceId ||
        active.environmentId !== session.environmentId ||
        getSessionWorkingDirectory(active) !== workspacePath
      )
        return
      const agent = agentService.getAgent(agentId)
      if (!agent?.mcps?.includes(server.id)) return
      const disabled = new Set(agent.disabledTools ?? [])
      return (name: string) =>
        !isAgentMcpToolDisabled(buildRawMcpToolName(server.id, name), disabled, server.id) &&
        mcpToolService.resolveExternal(latest, { name }).enabled
    } catch {
      return
    }
  }
  if (!live()) return
  return {
    key,
    registration,
    live,
    current: (name: string) => live()?.(name) === true,
    serverId: server.id,
    scope: { pluginId: registration.pluginId, agentId, sessionId, workspacePath, signal }
  }
}

/** A subagent shares a runtime but has no selection of its own in the parent session. */
export function hostedApproval(
  target: { serverId: string; name: string } | undefined,
  sessionId: string | undefined,
  child: boolean
) {
  if (!target) return
  let server: McpServer
  try {
    server = mcpServerService.getById(target.serverId)
  } catch {
    // The external tool policy already rejects missing servers.
    return
  }
  if (!isHostedMcpServer(server)) return
  const mount = !child && sessionId ? bindHostedMount(server, sessionId) : undefined
  return { key: mount?.key, valid: () => !!mount?.current(target.name) }
}
