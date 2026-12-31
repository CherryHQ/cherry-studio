import { pathToFileURL } from 'node:url'

import type { McpServer, Server, Transport } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { type BuiltinMcpContext, resolveBuiltinMcpExposure } from '@main/ai/agents/builtin/builtinMcpContext'
import { createMcpBridgeServer } from '@main/ai/mcp/createMcpBridgeServer'
import { bindHostedMount } from '@main/ai/mcp/hostedMount'
import { createAppServer } from '@main/ai/mcp/servers/appServer'
import { createAutomationReplServer } from '@main/ai/mcp/servers/automationRepl'
import { createExtensionsServer } from '@main/ai/mcp/servers/extensionsServer'
import { createFilesServer } from '@main/ai/mcp/servers/filesServer'
import { createGenUiServer } from '@main/ai/mcp/servers/genUiServer'
import { createImageGenerationServer } from '@main/ai/mcp/servers/imageGenerationServer'
import { createKnowledgeServer } from '@main/ai/mcp/servers/knowledgeServer'
import { createSchedulesServer } from '@main/ai/mcp/servers/schedulesServer'
import { createWebSearchServer } from '@main/ai/mcp/servers/webSearchServer'
import { createWorkspaceServer } from '@main/ai/mcp/servers/workspaceServer'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { CHERRY_MCP_SERVER, type CherryMcpServerId } from '@shared/ai/tools/cherryToolIdentity'
import { type McpConnector, resolveMcpConnector } from '@shared/ai/tools/mcpConnector'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { McpServer as McpServerEntity } from '@shared/data/types/mcpServer'
import type { UniqueModelId } from '@shared/data/types/model'
import {
  BuiltinMcpServerNames,
  isBrowserMcpServer,
  isHostedMcpServer,
  isInMemoryBuiltinMcpServer
} from '@shared/utils/mcp'

import {
  type AgentNotificationContext,
  resolveLinkedNotifyChannel,
  type LinkedChannelSnapshot
} from './linkedNotifyChannel'

const logger = loggerService.withContext('AgentMcpServers')

export interface AgentMcpServer {
  connector?: McpConnector
  id?: string
  name: string
  /** Human-readable server name for namespace descriptions when `name` is an opaque ID. */
  displayName?: string
  /** Optional server description surfaced alongside pending/ready namespaces. */
  description?: string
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
  createServer: (modernTransport?: Transport) => McpServer | Server | Promise<Server>,
  serverId?: string,
  authorizeCall?: McpToolCallAuthorizer
): AgentMcpServer['connect'] {
  return async (transport) =>
    serveStdio(
      async ({ era }) => {
        const instance = await createServer(era === 'modern' ? transport : undefined)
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
export {
  type AgentNotificationContext,
  resolveLinkedNotifyChannel,
  type LinkedChannelSnapshot,
  type NotifyChannel
} from './linkedNotifyChannel'

/** Resolve effective user MCP server IDs from `configuration.mcp_mode` and `agent.mcps`. */
export function resolveAgentMcpServerIds(agent: Pick<AgentEntity, 'mcps' | 'configuration'>): string[] {
  const mode = agent.configuration?.mcp_mode
  if (mode === 'disabled') return []
  if (mode === 'auto') {
    const { items } = mcpServerService.list({ isActive: true })
    return items.filter((server) => !isBrowserMcpServer(server)).map((server) => server.id)
  }
  return agent.mcps ?? []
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
  authorizeCall?: McpToolCallAuthorizer,
  resolvedGuidanceByServer?: Readonly<Record<string, string>>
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
  const exposure = builtin?.exposure ?? resolveBuiltinMcpExposure(agent, channelLinked)

  const effectiveMcpIds =
    agent.configuration?.mcp_mode === 'disabled'
      ? []
      : mcpServerSnapshots && agent.configuration?.mcp_mode === 'auto'
        ? [...mcpServerSnapshots.keys()]
        : resolveAgentMcpServerIds(agent)

  const mountedMcpServerIds = new Map<string, string>()
  for (const mcpId of effectiveMcpIds) {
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
      const hosted = isHostedMcpServer(legacyServer)
      const mount = hosted ? bindHostedMount(legacyServer, session.id, agent.id) : undefined
      if (hosted && (legacyServer.id !== mcpId || !mount || mount.scope.workspacePath !== workingDirectory)) continue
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
        displayName: legacyServer.name,
        ...(legacyServer.description ? { description: legacyServer.description } : {}),
        connector: resolveMcpConnector(legacyServer),
        connect: serveAgentMcpServer(
          async (modernTransport) => {
            if (mount) {
              if (!mount.live()) throw new Error('Hosted MCP mount expired')
              if (!application.get('McpRuntimeService').getConnectedServerCapabilities(mcpId))
                await warmAgentMcpToolCatalogs([mcpId], { timeoutMs: DEFAULT_AGENT_MCP_WARM_TIMEOUT_MS })
            }
            return createMcpBridgeServer(mcpId, legacyServer, {
              interactionContext,
              audience: 'model',
              mount,
              modernTransport
            })
          },
          legacyServer.id,
          authorizeCall
        )
      }
    } catch (error) {
      logger.error(`Failed to create MCP bridge for ${mcpId}`, { error })
    }
  }

  const workspaceSource = toWorkspaceSource(session)
  const autonomyContext = {
    disabledTools: agent.disabledTools,
    genUiEnabled: exposure.genUiEnabled,
    agentId: agent.id,
    agentDataPath,
    sessionId: session.id,
    contextId,
    workspaceSource,
    workspacePath: workingDirectory,
    trustedNotifyChannels: notificationContext.channels,
    allowAnyOwnedNotifyChannel: notificationContext.allowAnyOwnedChannel,
    resourceCreateEnabled: exposure.resourceCreateEnabled,
    selfConfigEnabled: exposure.selfConfigEnabled
  }
  const serverGuidance = (serverId: string) =>
    resolvedGuidanceByServer?.[serverId] ??
    (serverId === CHERRY_MCP_SERVER.WORKSPACE && !resolvedGuidanceByServer ? resolvedGuidance : undefined)
  const allowedToolsFor = (serverId: string) => builtin?.serverScopeByServer.get(serverId)

  // Exhaustive across `CherryMcpServerId` so adding a new built-in domain server fails compilation until wired here.
  const builtinFactories: Readonly<Record<CherryMcpServerId, () => McpServer | Server>> = {
    [CHERRY_MCP_SERVER.AUTOMATION]: () => createAutomationReplServer(session.id, agent.id),
    [CHERRY_MCP_SERVER.WORKSPACE]: () =>
      createWorkspaceServer({
        ...autonomyContext,
        defaultModel: modelId,
        hostWorkspaceTools: exposure.hostWorkspaceTools,
        memoryInstructions: agent.configuration?.prompt_overrides?.memories,
        allowedTools: allowedToolsFor(CHERRY_MCP_SERVER.WORKSPACE),
        resolvedGuidance: serverGuidance(CHERRY_MCP_SERVER.WORKSPACE)
      }),
    [CHERRY_MCP_SERVER.KNOWLEDGE]: () =>
      createKnowledgeServer({
        getKnowledgeAccess: () => {
          const liveAgent = agentService.getAgent(agent.id)
          return {
            allKnowledgeBases: resolveAgentCapabilities(liveAgent).allKnowledgeBases,
            baseIds: liveAgent ? resolveKnowledgeBaseScope(liveAgent.knowledgeBaseIds, selectedKnowledgeBaseIds) : []
          }
        },
        allowedTools: allowedToolsFor(CHERRY_MCP_SERVER.KNOWLEDGE),
        resolvedGuidance: serverGuidance(CHERRY_MCP_SERVER.KNOWLEDGE)
      }),
    [CHERRY_MCP_SERVER.SCHEDULES]: () =>
      createSchedulesServer({
        ...autonomyContext,
        allowedTools: allowedToolsFor(CHERRY_MCP_SERVER.SCHEDULES),
        resolvedGuidance: serverGuidance(CHERRY_MCP_SERVER.SCHEDULES)
      }),
    [CHERRY_MCP_SERVER.EXTENSIONS]: () =>
      createExtensionsServer({
        ...autonomyContext,
        openEnvironment: exposure.openEnvironment,
        allowedTools: allowedToolsFor(CHERRY_MCP_SERVER.EXTENSIONS),
        resolvedGuidance: serverGuidance(CHERRY_MCP_SERVER.EXTENSIONS)
      }),
    [CHERRY_MCP_SERVER.FILES]: () =>
      createFilesServer({
        agentId: agent.id,
        agentDataPath,
        sessionId: session.id,
        workspacePath: workingDirectory,
        workspaceType: session.workspace.type,
        hostFiles: exposure.hostFiles,
        allowedTools: allowedToolsFor(CHERRY_MCP_SERVER.FILES),
        resolvedGuidance: serverGuidance(CHERRY_MCP_SERVER.FILES)
      }),
    [CHERRY_MCP_SERVER.APP]: () =>
      createAppServer({
        sessionId: session.id,
        hostAppTools: exposure.hostAppTools,
        doctor: exposure.doctor,
        redaction: exposure.redaction,
        allowedTools: allowedToolsFor(CHERRY_MCP_SERVER.APP),
        resolvedGuidance: serverGuidance(CHERRY_MCP_SERVER.APP)
      }),
    [CHERRY_MCP_SERVER.WEB_SEARCH]: () =>
      createWebSearchServer({
        allowedTools: allowedToolsFor(CHERRY_MCP_SERVER.WEB_SEARCH),
        resolvedGuidance: serverGuidance(CHERRY_MCP_SERVER.WEB_SEARCH)
      }),
    [CHERRY_MCP_SERVER.IMAGE_GENERATION]: () =>
      createImageGenerationServer({
        allowedTools: allowedToolsFor(CHERRY_MCP_SERVER.IMAGE_GENERATION),
        resolvedGuidance: serverGuidance(CHERRY_MCP_SERVER.IMAGE_GENERATION)
      }),
    [CHERRY_MCP_SERVER.GEN_UI]: () =>
      createGenUiServer({
        allowedTools: allowedToolsFor(CHERRY_MCP_SERVER.GEN_UI),
        resolvedGuidance: serverGuidance(CHERRY_MCP_SERVER.GEN_UI)
      })
  }

  for (const serverId of Object.values(CHERRY_MCP_SERVER)) {
    if (!mountedServers.has(serverId)) continue
    servers[serverId] = {
      name: serverId,
      connect: serveAgentMcpServer(builtinFactories[serverId], serverId, authorizeCall)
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

export const DEFAULT_AGENT_MCP_WARM_TIMEOUT_MS = 200
export const MAX_AGENT_MCP_WARM_TIMEOUT_MS = 10_000

export interface WarmAgentMcpCatalogsOptions {
  /** Maximum time in ms to wait for cold/slow MCP catalogs before returning pending server IDs (0..10_000). */
  timeoutMs: number
}

export interface WarmAgentMcpCatalogsResult {
  /** Resolved MCP server IDs whose warm did not settle before `timeoutMs`. */
  pendingServerIds: ReadonlySet<string>
  /** Single-flighted per-server warm promises that keep running past `timeoutMs`. */
  warmPromises: ReadonlyMap<string, Promise<void>>
  /** True when every resolvable server settled within `timeoutMs`. */
  completedInTime: boolean
}

/**
 * Warm configured catalogs with a mandatory latency cap before a runtime snapshots tool schemas.
 * Single-flighted and cache-respecting: warm caches return immediately, while slow or unreachable
 * servers continue in the background and are reported in `pendingServerIds` instead of stalling startup.
 */
export async function warmAgentMcpToolCatalogs(
  mcpIds: readonly string[],
  options: WarmAgentMcpCatalogsOptions
): Promise<WarmAgentMcpCatalogsResult> {
  const { timeoutMs } = options
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_AGENT_MCP_WARM_TIMEOUT_MS) {
    throw new RangeError(
      `warmAgentMcpToolCatalogs timeoutMs must be between 0 and ${MAX_AGENT_MCP_WARM_TIMEOUT_MS}ms (received ${String(timeoutMs)})`
    )
  }

  const catalog = application.get('McpCatalogService')
  const warmPromises = new Map<string, Promise<void>>()
  const settled = new Set<string>()

  for (const idOrName of mcpIds) {
    const server = mcpServerService.findByIdOrName(idOrName)
    if (!server) {
      logger.warn('Skipping unresolvable MCP server referenced by agent', { idOrName })
      continue
    }
    if (server.isActive === false || warmPromises.has(server.id)) continue
    const warm = Promise.resolve()
      .then(() => catalog.warmToolsCache(server.id))
      .then(
        () => {
          settled.add(server.id)
        },
        (error) => {
          settled.add(server.id)
          logger.warn('Failed to warm MCP tools cache', { serverId: server.id, error })
        }
      )
    warmPromises.set(server.id, warm)
  }

  if (warmPromises.size === 0) {
    return { pendingServerIds: new Set(), warmPromises, completedInTime: true }
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      Promise.all(warmPromises.values()),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }

  const pendingServerIds = new Set<string>()
  for (const serverId of warmPromises.keys()) {
    if (!settled.has(serverId)) pendingServerIds.add(serverId)
  }
  return {
    pendingServerIds,
    warmPromises,
    completedInTime: pendingServerIds.size === 0
  }
}
