import { pathToFileURL } from 'node:url'

import type { McpServer, Server, Transport } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import {
  resolveAgentCapabilities,
  resolveAgentMcpToolExposure,
  resolveMountedMcpServers,
  resolveAutomationAccess
} from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { createMcpBridgeServer } from '@main/ai/mcp/createMcpBridgeServer'
import { createAgentMemoryServer } from '@main/ai/mcp/servers/agentMemory'
import { createAssistantServer } from '@main/ai/mcp/servers/assistant'
import { createAssistantFileToolsServer } from '@main/ai/mcp/servers/AssistantFileToolsServer'
import { createAutomationReplServer } from '@main/ai/mcp/servers/automationRepl'
import { createCherryToolsServer } from '@main/ai/mcp/servers/cherryBuiltinTools'
import { createDoctorServer } from '@main/ai/mcp/servers/doctor'
import { createMcpManagerServer } from '@main/ai/mcp/servers/mcpManager'
import { createSkillsServer } from '@main/ai/mcp/servers/skills'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import {
  genUiPlugin,
  browserPlugin,
  computerUsePlugin,
  isAutomationSurfaceEnabled,
  builtinAgentPlugins,
  isBuiltinEnabled,
  allowsMcpTool,
  resolveCherryMcp
} from '@main/services/plugins/builtinAgentPlugins'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { MCP_TASK_TOOL_NAMES } from '@shared/ai/builtinTools'
import { CHERRY_MCP_SERVER, buildRawMcpToolName } from '@shared/ai/tools/cherryToolIdentity'
import { type McpConnector, resolveMcpConnector } from '@shared/ai/tools/mcpConnector'
import { remoteSkillTools } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { McpServer as McpServerEntity } from '@shared/data/types/mcpServer'
import type { UniqueModelId } from '@shared/data/types/model'
import { BuiltinMcpServerNames, isInMemoryBuiltinMcpServer } from '@shared/utils/mcp'

import { resolveLinkedNotifyChannel, type LinkedChannelSnapshot, type NotifyChannel } from './linkedNotifyChannel'

const logger = loggerService.withContext('AgentMcpServers')

export interface AgentMcpServer {
  connector?: McpConnector
  id?: string
  name: string
  /** Serves this server over `transport`; closing the transport ends it. */
  connect(transport: Transport): Promise<unknown>
}

export type McpToolCallAuthorizer = (
  serverId: string,
  toolName: string,
  args: unknown,
  meta?: Readonly<Record<string, unknown>>,
  signal?: AbortSignal
) => void

/** One protocol instance per connection, so each runtime transport gets its own server. */
function serveAgentMcpServer(
  createServer: () => McpServer | Server,
  serverId?: string,
  authorizeCall?: McpToolCallAuthorizer
): AgentMcpServer['connect'] {
  return async (transport) =>
    serveStdio(
      () => {
        const instance = createServer()
        if (authorizeCall && serverId) {
          const protocol = 'server' in instance ? instance.server : instance
          protocol.use('tools/call', async (request, ctx, next) => {
            const params = request.params
            const name = typeof params?.name === 'string' ? params.name : ''
            const meta =
              params?._meta && typeof params._meta === 'object'
                ? (params._meta as Readonly<Record<string, unknown>>)
                : undefined
            authorizeCall(serverId, name, params?.arguments, meta, ctx.mcpReq.signal)
            return next(request, ctx)
          })
        }
        return instance
      },
      { transport }
    )
}

export type McpServerSnapshotMap = ReadonlyMap<string, McpServerEntity | undefined>
export { resolveLinkedNotifyChannel, type LinkedChannelSnapshot, type NotifyChannel } from './linkedNotifyChannel'

export interface AgentNotificationContext {
  // Channel binding changes which servers a session can mount, even when recipients stay the same.
  sourceChannel: NotifyChannel | null
  channels: readonly NotifyChannel[]
  allowAnyOwnedChannel: boolean
}

export type BuiltinMcpContext = ReturnType<typeof builtinMcpContext>

// Rebuild only for contributions visible to this session. Approval is read again on each call.
export function builtinMcpContext(
  agent: AgentEntity,
  knowledgeBaseIds: readonly string[],
  notification: AgentNotificationContext
) {
  const channelLinked = notification.sourceChannel !== null
  const options = {
    channelLinked,
    browserEnabled: isAutomationSurfaceEnabled(browserPlugin),
    computerUseEnabled: isAutomationSurfaceEnabled(computerUsePlugin)
  }
  const mounted = resolveMountedMcpServers(agent, options)
  const automation = resolveAutomationAccess(agent, options)
  const exposure = resolveAgentMcpToolExposure(agent, {
    channelLinked,
    genUiEnabled: application.get('PreferenceService').get(genUiPlugin.preference)
  })
  const cherry = resolveCherryMcp(
    { ...exposure, disabledTools: agent.disabledTools },
    resolveAgentCapabilities(agent).allKnowledgeBases || knowledgeBaseIds.length > 0,
    notification.channels.length > 0
  )
  const tools = { ...cherry.tools }
  const visible = new Set(
    Object.values(tools)
      .flat()
      .map((name) => buildRawMcpToolName(CHERRY_MCP_SERVER.CHERRY_TOOLS, name))
  )
  for (const plugin of builtinAgentPlugins) {
    if ('surface' in plugin && !automation[plugin.surface]) continue
    for (const server of plugin.mcpServers) {
      if (server.name === CHERRY_MCP_SERVER.CHERRY_TOOLS || !mounted.has(server.name) || !isBuiltinEnabled(plugin.id))
        continue
      const names = server.tools.filter(
        (name) =>
          allowsMcpTool(plugin, server, name, agent.disabledTools) &&
          (server.name !== CHERRY_MCP_SERVER.ASSISTANT || exposure.hostTools?.some((tool) => tool === name))
      )
      if (names.length) tools[plugin.id + '/' + server.key] = names
      for (const name of names) visible.add(buildRawMcpToolName(server.name, name))
    }
  }
  for (const name of MCP_TASK_TOOL_NAMES) visible.add(buildRawMcpToolName(CHERRY_MCP_SERVER.CHERRY_TOOLS, name))
  if (mounted.has(CHERRY_MCP_SERVER.SKILLS)) {
    for (const name of Object.values(remoteSkillTools)) visible.add(buildRawMcpToolName(CHERRY_MCP_SERVER.SKILLS, name))
  }
  return {
    visible,
    mounted,
    notification,
    exposure,
    cherry,
    facts: { tools, instructions: cherry.instructions },
    allowsTool: (server: string, name: string) => visible.has(buildRawMcpToolName(server, name))
  }
}

/** Build the complete MCP server set exposed by an agent session, independent of runtime transport. */
export function buildAgentMcpServers(
  session: AgentSessionEntity,
  agent: AgentEntity,
  mountedServers: ReadonlySet<string>,
  mcpServerSnapshots?: McpServerSnapshotMap,
  linkedChannelSnapshot?: LinkedChannelSnapshot,
  agentDataPath = getSessionWorkingDirectory(session),
  selectedKnowledgeBaseIds: readonly string[] = [],
  notificationContext = resolveAgentNotificationContext(session.id, agent.id, linkedChannelSnapshot),
  effectiveModelId?: UniqueModelId | null,
  contextId?: string,
  resolvedGuidance?: string,
  builtin?: BuiltinMcpContext,
  authorizeCall?: McpToolCallAuthorizer
): Record<string, AgentMcpServer> {
  const workingDirectory = getSessionWorkingDirectory(session)
  const modelId = effectiveModelId ?? session.model ?? agent.model ?? undefined
  const interactionContext = {
    agentId: agent.id,
    sessionId: session.id,
    topicId: buildAgentSessionTopicId(session.id),
    model: modelId,
    roots: [
      { uri: pathToFileURL(workingDirectory).toString(), name: session.environment?.name ?? session.workspace.name }
    ]
  }
  const servers: Record<string, AgentMcpServer> = {}
  const channelLinked =
    linkedChannelSnapshot === undefined ? notificationContext.sourceChannel !== null : linkedChannelSnapshot !== null
  const { hostTools, resourceCreateEnabled, selfConfigEnabled, genUiEnabled } =
    builtin?.exposure ??
    resolveAgentMcpToolExposure(agent, {
      channelLinked,
      genUiEnabled: application.get('PreferenceService').get(genUiPlugin.preference)
    })

  const mountedMcpServerIds = new Map<string, string>()
  for (const mcpId of agent.mcps ?? []) {
    try {
      const serverSnapshot = mcpServerSnapshots?.get(mcpId)
      const legacyServer = mcpServerSnapshots ? serverSnapshot : mcpServerService.findByIdOrName(mcpId)
      if (
        legacyServer &&
        isInMemoryBuiltinMcpServer(legacyServer) &&
        legacyServer.name === BuiltinMcpServerNames.browser
      )
        continue
      if (mcpServerSnapshots && !serverSnapshot) {
        throw new Error(`MCP server not found in request snapshot: ${mcpId}`)
      }
      if (legacyServer?.isActive === false) continue
      if (!legacyServer) throw new Error(`MCP server not found: ${mcpId}`)
      const existingMount = mountedMcpServerIds.get(legacyServer.id)
      if (existingMount !== undefined) {
        logger.warn('Skipping duplicate MCP server mount with the same server id', {
          serverId: legacyServer.id,
          mcpId,
          existingMount
        })
        continue
      }
      mountedMcpServerIds.set(legacyServer.id, mcpId)
      servers[mcpId] = {
        id: legacyServer.id,
        name: mcpId,
        connector: resolveMcpConnector(legacyServer),
        connect: serveAgentMcpServer(
          () => createMcpBridgeServer(mcpId, legacyServer, { interactionContext, audience: 'model' }),
          legacyServer.id,
          authorizeCall
        )
      }
    } catch (error) {
      logger.error(`Failed to create MCP bridge for ${mcpId}`, { error })
    }
  }

  if (mountedServers.has(CHERRY_MCP_SERVER.AUTOMATION)) {
    servers.automation = {
      name: CHERRY_MCP_SERVER.AUTOMATION,
      connect: serveAgentMcpServer(
        () => createAutomationReplServer(session.id, agent.id),
        CHERRY_MCP_SERVER.AUTOMATION,
        authorizeCall
      )
    }
  }

  const workspaceSource = toWorkspaceSource(session)
  servers['cherry-tools'] = {
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    connect: serveAgentMcpServer(
      () =>
        createCherryToolsServer({
          channelLinked,
          resolvedGuidance,
          resolvedMcp: builtin?.cherry,
          disabledTools: agent.disabledTools,
          agentId: agent.id,
          agentDataPath,
          sessionId: session.id,
          contextId,
          workspaceSource,
          workspacePath: workingDirectory,
          trustedNotifyChannels: notificationContext.channels,
          allowAnyOwnedNotifyChannel: notificationContext.allowAnyOwnedChannel,
          resourceCreateEnabled,
          selfConfigEnabled,
          genUiEnabled,
          getKnowledgeAccess: () => {
            const liveAgent = agentService.getAgent(agent.id)
            return {
              allKnowledgeBases: resolveAgentCapabilities(liveAgent).allKnowledgeBases,
              baseIds: liveAgent ? resolveKnowledgeBaseScope(liveAgent.knowledgeBaseIds, selectedKnowledgeBaseIds) : []
            }
          }
        }),
      CHERRY_MCP_SERVER.CHERRY_TOOLS,
      authorizeCall
    )
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.AGENT_MEMORY)) {
    servers['agent-memory'] = {
      name: CHERRY_MCP_SERVER.AGENT_MEMORY,
      connect: serveAgentMcpServer(
        () =>
          createAgentMemoryServer({
            agentId: agent.id,
            agentDataPath,
            instructions: agent.configuration?.prompt_overrides?.memories
          }),
        CHERRY_MCP_SERVER.AGENT_MEMORY,
        authorizeCall
      )
    }
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.SKILLS)) {
    servers.skills = {
      name: CHERRY_MCP_SERVER.SKILLS,
      connect: serveAgentMcpServer(
        () => createSkillsServer(agent.id, session.id),
        CHERRY_MCP_SERVER.SKILLS,
        authorizeCall
      )
    }
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.MCP_MANAGER)) {
    servers['mcp-manager'] = {
      name: CHERRY_MCP_SERVER.MCP_MANAGER,
      connect: serveAgentMcpServer(() => createMcpManagerServer(agent.id), CHERRY_MCP_SERVER.MCP_MANAGER, authorizeCall)
    }
  }

  if (mountedServers.has(CHERRY_MCP_SERVER.ASSISTANT)) {
    servers.assistant = {
      name: CHERRY_MCP_SERVER.ASSISTANT,
      connect: serveAgentMcpServer(
        () => createAssistantServer(modelId, hostTools),
        CHERRY_MCP_SERVER.ASSISTANT,
        authorizeCall
      )
    }
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.ASSISTANT_FILES)) {
    servers['assistant-files'] = {
      name: CHERRY_MCP_SERVER.ASSISTANT_FILES,
      connect: serveAgentMcpServer(
        () =>
          createAssistantFileToolsServer({
            sessionId: session.id,
            workspacePath: workingDirectory,
            workspaceType: session.workspace.type
          }),
        CHERRY_MCP_SERVER.ASSISTANT_FILES,
        authorizeCall
      )
    }
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.DOCTOR)) {
    servers.doctor = {
      name: CHERRY_MCP_SERVER.DOCTOR,
      connect: serveAgentMcpServer(() => createDoctorServer(session.id), CHERRY_MCP_SERVER.DOCTOR, authorizeCall)
    }
  }

  return servers
}

function toWorkspaceSource(session: AgentSessionEntity): AgentSessionWorkspaceSource {
  switch (session.workspace.type) {
    case AGENT_WORKSPACE_TYPE.USER:
      return { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: session.workspaceId }
    case AGENT_WORKSPACE_TYPE.SYSTEM:
      return { type: AGENT_WORKSPACE_TYPE.SYSTEM }
    default: {
      const exhaustive: never = session.workspace.type
      throw new Error(`Unsupported workspace type: ${String(exhaustive)}`)
    }
  }
}

export function resolveAgentNotificationContext(
  sessionId: string,
  agentId: string,
  linkedChannelSnapshot?: LinkedChannelSnapshot
): AgentNotificationContext {
  const sourceChannel =
    linkedChannelSnapshot === undefined ? resolveSourceChannelSafely(sessionId, agentId) : linkedChannelSnapshot
  const turnChannels = application.get('AgentSessionRuntimeService').getTurnTrustedNotifyChannels(sessionId)
  const channels = [...(turnChannels ?? (sourceChannel ? [sourceChannel] : []))].sort(
    (left, right) => left.id.localeCompare(right.id) || left.type.localeCompare(right.type)
  )

  return {
    sourceChannel,
    channels,
    allowAnyOwnedChannel: turnChannels === undefined && sourceChannel !== null
  }
}

function resolveSourceChannelSafely(sessionId: string, agentId: string): LinkedChannelSnapshot {
  try {
    return resolveLinkedNotifyChannel(sessionId, agentId)
  } catch {
    return null
  }
}

/**
 * Warm configured catalogs before a runtime snapshots their tool schemas. Single-flighted and
 * cache-respecting, so a warm cache costs nothing and a dead server waits out its retry backoff.
 */
export async function warmAgentMcpToolCatalogs(mcpIds: readonly string[]): Promise<void> {
  const catalog = application.get('McpCatalogService')
  await Promise.allSettled(
    mcpIds.flatMap((idOrName) => {
      const server = mcpServerService.findByIdOrName(idOrName)
      if (!server) logger.warn('Skipping unresolvable MCP server referenced by agent', { idOrName })
      return server ? [catalog.warmToolsCache(server.id)] : []
    })
  )
}
