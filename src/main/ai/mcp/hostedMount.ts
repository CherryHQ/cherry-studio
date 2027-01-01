import { pathToFileURL } from 'node:url'

import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { MCP_EVENTS_WATCH_TOOL_NAME } from '@shared/ai/builtinTools'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { remoteSkillTools } from '@shared/ai/tools/mcpSourcePolicy'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isHostedMcpServer } from '@shared/utils/mcp'

import { McpConfigurationError } from './failureFacts'
import { hostedRegistration } from './hostedMcp'

export type HostedMount = NonNullable<ReturnType<typeof bindHostedMount>>
export type HostedAgent = NonNullable<ReturnType<typeof bindHostedAgent>>

/** Agent watches can run without an open session or a working directory. */
export function bindHostedAgent(server: McpServer, agentId: string) {
  const registration = hostedRegistration(server)
  if (!registration || !server.isActive || !agentService.getAgent(agentId)?.mcps?.includes(server.id)) return
  const { signal, key } = registration.mount(agentId)
  const live = () => {
    if (signal.aborted) return
    try {
      const latest = mcpServerService.getById(server.id)
      if (!latest.isActive || hostedRegistration(latest) !== registration) return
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
  return { key, registration, live, serverId: server.id, scope: { pluginId: registration.pluginId, agentId, signal } }
}

/** Read identity from Main, never from the model, request metadata or a caller's cached Agent object. */
export function bindHostedMount(server: McpServer, sessionId: string, expectedAgentId?: string) {
  const session = agentSessionService.getById(sessionId, { includeTaskReuse: true })
  if (!session.agentId || (expectedAgentId !== undefined && session.agentId !== expectedAgentId)) return
  const agent = bindHostedAgent(server, session.agentId)
  if (!agent) return
  const workspacePath = getSessionWorkingDirectory(session)
  const live = () => {
    if (agent.scope.signal.aborted) return
    try {
      const active = agentSessionService.getById(sessionId, { includeTaskReuse: true })
      if (
        active.agentId === session.agentId &&
        active.workspaceId === session.workspaceId &&
        active.environmentId === session.environmentId &&
        getSessionWorkingDirectory(active) === workspacePath
      )
        return agent.live()
      return
    } catch {
      return
    }
  }
  return {
    ...agent,
    live,
    current: (name: string) => live()?.(name) === true,
    get roots() {
      return workspacePath ? [{ uri: pathToFileURL(workspacePath).href }] : []
    },
    scope: { ...agent.scope, sessionId, workspacePath }
  }
}

/** Only Main can supply a live mount. A session ID in an interaction context confers no access. */
export function mountedSignal(server: McpServer, mount?: HostedAgent, signal?: AbortSignal) {
  if (!isHostedMcpServer(server) && !mount) return signal
  if (!mount || mount.serverId !== server.id || !mount.live())
    throw new McpConfigurationError('Hosted MCP requires an Agent mount')
  return signal ? AbortSignal.any([signal, mount.scope.signal]) : mount.scope.signal
}

/** Each call, including a delegated one, must stay bound to the owning session's live mount. */
export function hostedApproval(
  target: { serverId: string; name: string } | undefined,
  sessionId: string | undefined,
  toolName: string,
  input?: Readonly<Record<string, unknown>>
) {
  const local = !target && parseFunctionCallToolName(toolName)
  const source =
    local &&
    local.serverPart === CHERRY_MCP_SERVER.EXTENSIONS &&
    (local.toolPart === remoteSkillTools.load ||
      local.toolPart === remoteSkillTools.read ||
      local.toolPart === MCP_EVENTS_WATCH_TOOL_NAME)
  const serverId = source ? input?.server_id : target?.serverId
  if (typeof serverId !== 'string') return
  let server: McpServer
  try {
    server = mcpServerService.getById(serverId)
  } catch {
    // The external tool policy already rejects missing servers.
    return
  }
  if (!isHostedMcpServer(server)) return
  const mount = sessionId ? bindHostedMount(server, sessionId) : undefined
  return { key: mount?.key, valid: () => !!(target ? mount?.current(target.name) : mount?.live()) }
}
