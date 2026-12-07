import { pathToFileURL } from 'node:url'

import type { McpServer, Server, Transport } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { resolveAgentCapabilities, resolveAgentMcpToolExposure } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { createMcpBridgeServer } from '@main/ai/mcp/createMcpBridgeServer'
import { createAgentMemoryServer } from '@main/ai/mcp/servers/agentMemory'
import { createAssistantServer } from '@main/ai/mcp/servers/assistant'
import { createAssistantFileToolsServer } from '@main/ai/mcp/servers/AssistantFileToolsServer'
import { createAutomationReplServer } from '@main/ai/mcp/servers/automationRepl'
import { createCherryToolsServer } from '@main/ai/mcp/servers/cherryBuiltinTools'
import { createDoctorServer } from '@main/ai/mcp/servers/doctor'
import { createMcpManagerServer } from '@main/ai/mcp/servers/mcpManager'
import { createSkillsServer } from '@main/ai/mcp/servers/skills'
import type { AgentMcpToolVisibilityPredicate, McpToolVisibilityPredicate } from '@main/ai/mcp/toolVisibility'
import { CHERRY_MCP_SERVER } from '@main/ai/toolApproval/builtinToolPolicy'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { McpServer as McpServerEntity } from '@shared/data/types/mcpServer'
import type { UniqueModelId } from '@shared/data/types/model'
import { BuiltinMcpServerNames, isInMemoryBuiltinMcpServer } from '@shared/utils/mcp'

import { resolveLinkedNotifyChannel, type LinkedChannelSnapshot, type NotifyChannel } from './linkedNotifyChannel'

const logger = loggerService.withContext('AgentMcpServers')

export interface AgentMcpServer {
  id?: string
  name: string
  /** Serves this server over `transport`; closing the transport ends it. */
  connect(transport: Transport): Promise<unknown>
}

/** One protocol instance per connection, so each runtime transport gets its own server. */
function serveAgentMcpServer(createServer: () => McpServer | Server): AgentMcpServer['connect'] {
  return async (transport) => serveStdio(createServer, { transport })
}

export type McpServerSnapshotMap = ReadonlyMap<string, McpServerEntity | undefined>
export { resolveLinkedNotifyChannel, type LinkedChannelSnapshot, type NotifyChannel } from './linkedNotifyChannel'

export interface AgentNotificationContext {
  /**
   * Never read directly — it is hashed into the connection rebuild signature so that binding or
   * unbinding a Session's channel rebuilds the connection (channel-linked sessions mount a
   * different MCP server set). Dropping it silently strands a session on the wrong tool surface.
   */
  sourceChannel: NotifyChannel | null
  channels: readonly NotifyChannel[]
  allowAnyOwnedChannel: boolean
}

/** Build the complete MCP server set exposed by an agent session, independent of runtime transport. */
export function buildAgentMcpServers(
  session: AgentSessionEntity,
  agent: AgentEntity,
  mountedServers: ReadonlySet<string>,
  mcpServerSnapshots?: McpServerSnapshotMap,
  linkedChannelSnapshot?: LinkedChannelSnapshot,
  agentDataPath = session.workspace.path,
  selectedKnowledgeBaseIds: readonly string[] = [],
  notificationContext = resolveAgentNotificationContext(session.id, agent.id, linkedChannelSnapshot),
  effectiveModelId?: UniqueModelId | null,
  isToolEnabled?: AgentMcpToolVisibilityPredicate
): Record<string, AgentMcpServer> {
  const modelId = effectiveModelId ?? session.model ?? agent.model ?? undefined
  const interactionContext = {
    sessionId: session.id,
    topicId: buildAgentSessionTopicId(session.id),
    model: modelId,
    roots: [{ uri: pathToFileURL(session.workspace.path).toString(), name: session.workspace.name }]
  }
  const bindToolFilter = (serverKey: string): McpToolVisibilityPredicate | undefined =>
    isToolEnabled ? (wireToolName) => isToolEnabled(serverKey, wireToolName) : undefined
  const servers: Record<string, AgentMcpServer> = {}
  const channelLinked =
    linkedChannelSnapshot === undefined ? notificationContext.sourceChannel !== null : linkedChannelSnapshot !== null
  const { hostTools, resourceCreateEnabled, selfConfigEnabled } = resolveAgentMcpToolExposure(agent, { channelLinked })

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
      if (!legacyServer) throw new Error(`MCP server not found: ${mcpId}`)
      servers[mcpId] = {
        id: legacyServer.id,
        name: mcpId,
        connect: serveAgentMcpServer(() =>
          createMcpBridgeServer(mcpId, legacyServer, {
            interactionContext,
            audience: 'model',
            isToolEnabled: bindToolFilter(mcpId)
          })
        )
      }
    } catch (error) {
      logger.error(`Failed to create MCP bridge for ${mcpId}`, { error })
    }
  }

  if (mountedServers.has(CHERRY_MCP_SERVER.AUTOMATION)) {
    servers.automation = {
      name: CHERRY_MCP_SERVER.AUTOMATION,
      connect: serveAgentMcpServer(() =>
        createAutomationReplServer(
          session.id,
          agent.id,
          isToolEnabled ? { isToolEnabled: bindToolFilter(CHERRY_MCP_SERVER.AUTOMATION) } : undefined
        )
      )
    }
  }

  const workspaceSource = toWorkspaceSource(session)
  servers['cherry-tools'] = {
    name: CHERRY_MCP_SERVER.CHERRY_TOOLS,
    connect: serveAgentMcpServer(() =>
      createCherryToolsServer({
        agentId: agent.id,
        agentDataPath,
        sessionId: session.id,
        workspaceSource,
        workspacePath: session.workspace.path,
        trustedNotifyChannels: notificationContext.channels,
        allowAnyOwnedNotifyChannel: notificationContext.allowAnyOwnedChannel,
        resourceCreateEnabled,
        selfConfigEnabled,
        isToolEnabled: bindToolFilter(CHERRY_MCP_SERVER.CHERRY_TOOLS),
        getKnowledgeAccess: () => {
          const liveAgent = agentService.getAgent(agent.id)
          return {
            allKnowledgeBases: resolveAgentCapabilities(liveAgent).allKnowledgeBases,
            baseIds: liveAgent ? resolveKnowledgeBaseScope(liveAgent.knowledgeBaseIds, selectedKnowledgeBaseIds) : []
          }
        }
      })
    )
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.AGENT_MEMORY)) {
    servers['agent-memory'] = {
      name: CHERRY_MCP_SERVER.AGENT_MEMORY,
      connect: serveAgentMcpServer(() =>
        createAgentMemoryServer({
          agentId: agent.id,
          agentDataPath,
          isToolEnabled: bindToolFilter(CHERRY_MCP_SERVER.AGENT_MEMORY)
        })
      )
    }
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.SKILLS)) {
    servers.skills = {
      name: CHERRY_MCP_SERVER.SKILLS,
      connect: serveAgentMcpServer(() =>
        createSkillsServer(agent.id, session.id, bindToolFilter(CHERRY_MCP_SERVER.SKILLS))
      )
    }
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.MCP_MANAGER)) {
    servers['mcp-manager'] = {
      name: CHERRY_MCP_SERVER.MCP_MANAGER,
      connect: serveAgentMcpServer(() =>
        createMcpManagerServer(agent.id, bindToolFilter(CHERRY_MCP_SERVER.MCP_MANAGER))
      )
    }
  }

  if (mountedServers.has(CHERRY_MCP_SERVER.ASSISTANT)) {
    servers.assistant = {
      name: CHERRY_MCP_SERVER.ASSISTANT,
      connect: serveAgentMcpServer(() =>
        createAssistantServer(modelId, hostTools, bindToolFilter(CHERRY_MCP_SERVER.ASSISTANT))
      )
    }
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.ASSISTANT_FILES)) {
    servers['assistant-files'] = {
      name: CHERRY_MCP_SERVER.ASSISTANT_FILES,
      connect: serveAgentMcpServer(() =>
        createAssistantFileToolsServer({
          sessionId: session.id,
          workspacePath: session.workspace.path,
          workspaceType: session.workspace.type,
          isToolEnabled: bindToolFilter(CHERRY_MCP_SERVER.ASSISTANT_FILES)
        })
      )
    }
  }
  if (mountedServers.has(CHERRY_MCP_SERVER.DOCTOR)) {
    servers.doctor = {
      name: CHERRY_MCP_SERVER.DOCTOR,
      connect: serveAgentMcpServer(() => createDoctorServer(session.id, bindToolFilter(CHERRY_MCP_SERVER.DOCTOR)))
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
