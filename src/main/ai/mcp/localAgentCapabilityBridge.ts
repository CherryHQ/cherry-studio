import { pathToFileURL } from 'node:url'

import { type McpServer, Server } from '@modelcontextprotocol/server'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { ensureAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { builtinMcpContext } from '@main/ai/agents/builtin/builtinMcpContext'
import {
  DEFAULT_AGENT_MCP_WARM_TIMEOUT_MS,
  resolveAgentNotificationContext,
  warmAgentMcpToolCatalogs
} from '@main/ai/runtime/agentMcpServers'
import {
  approveLocalLeasedMcpTool,
  isLocalExternalMcpToolVisible,
  isLocalHeadlessBuiltinToolExposed,
  type LocalLeasedMcpTarget
} from '@main/ai/toolApproval/mcpApproval'
import type { ToolGuardInteractionState } from '@main/ai/toolApproval/toolGuards'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { BaseService } from '@main/core/lifecycle'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { McpServer as McpServerEntity } from '@shared/data/types/mcpServer'
import { isBrowserMcpServer, isHostedMcpServer } from '@shared/utils/mcp'

import { createMcpBridgeServer } from './createMcpBridgeServer'
import { bindHostedMount } from './hostedMount'
import { LOCAL_AGENT_AUTOMATION_SERVER_NAME } from './localAgentBrowserBridge'
import type { LocalAgentMcpServerLease } from './LocalAgentMcpBridgeService'
import { createExtensionsServer } from './servers/extensionsServer'
import { createFilesServer } from './servers/filesServer'
import { createGenUiServer } from './servers/genUiServer'
import { createImageGenerationServer } from './servers/imageGenerationServer'
import { createKnowledgeServer } from './servers/knowledgeServer'
import { type AttachedLocalSkillDescriptor, createLocalAgentSkillsServer } from './servers/localAgentSkillsServer'
import { createSchedulesServer } from './servers/schedulesServer'
import { createWebSearchServer } from './servers/webSearchServer'
import { createWorkspaceServer } from './servers/workspaceServer'

const logger = loggerService.withContext('LocalAgentCapabilityBridge')

export const LOCAL_AGENT_SKILLS_SERVER_NAME = 'cherry_skills'
export const LOCAL_LEASE_TOOLS_LIST_WARM_TIMEOUT_MS = 5_000

export interface LocalAgentCapabilityLeases {
  readonly leases: LocalAgentMcpServerLease[]
  dispose(): Promise<void>
}

function canonicalBuiltinWireName(serverId: string): string {
  return serverId.replaceAll('-', '_')
}

function sanitizeExternalServerName(raw: string, usedNames: Set<string>): string {
  const base =
    raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'server'
  const prefixed = base.startsWith('cherry_') ? base : `cherry_${base}`
  let candidate = prefixed.slice(0, 48)
  let suffix = 2
  while (usedNames.has(candidate)) {
    const tag = `_${suffix++}`
    candidate = prefixed.slice(0, 48 - tag.length) + tag
  }
  usedNames.add(candidate)
  return candidate
}

function toWorkspaceSource(session: AgentSessionEntity): AgentSessionWorkspaceSource {
  return session.workspace.type === AGENT_WORKSPACE_TYPE.USER
    ? { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: session.workspaceId }
    : { type: AGENT_WORKSPACE_TYPE.SYSTEM }
}

const EMPTY_LEASES: LocalAgentCapabilityLeases = {
  leases: [],
  dispose: async () => {}
}

/** Issue stateless HTTP MCP leases for a local Agent's built-in tools, attached MCP servers, and fallback skills bridge. */
export async function acquireLocalAgentCapabilityLeases({
  sessionId,
  agentId,
  headless,
  signal,
  selectedKnowledgeBaseIds = [],
  permissionMode = () => undefined,
  attachedSkills,
  includeSkillBridge
}: {
  sessionId: string
  agentId: string
  headless: boolean
  signal: AbortSignal
  selectedKnowledgeBaseIds?: readonly string[]
  permissionMode?: () => AgentPermissionMode | undefined
  attachedSkills?: readonly AttachedLocalSkillDescriptor[]
  includeSkillBridge: boolean
}): Promise<LocalAgentCapabilityLeases> {
  if (!agentId || !application.getExisting('DbService')) return EMPTY_LEASES
  const agent = agentService.getAgent(agentId)
  if (agent?.type !== 'local') return EMPTY_LEASES

  const bridge = application.getExisting('LocalAgentMcpBridgeService')
  if (!bridge || typeof bridge.issueServerLease !== 'function') return EMPTY_LEASES
  if (bridge instanceof BaseService && !bridge.isReady) return EMPTY_LEASES

  const leases: LocalAgentMcpServerLease[] = []
  const usedNames = new Set<string>([
    LOCAL_AGENT_AUTOMATION_SERVER_NAME,
    LOCAL_AGENT_SKILLS_SERVER_NAME,
    ...Object.values(CHERRY_MCP_SERVER).map(canonicalBuiltinWireName)
  ])
  const disposeAll = async () => {
    await Promise.allSettled(leases.map((lease) => lease.dispose()))
  }

  const resolveInteraction = (): ToolGuardInteractionState => {
    const runtime = application.getExisting('AgentSessionRuntimeService')
    if (runtime && typeof runtime.getInteractionState === 'function') {
      return runtime.getInteractionState(sessionId)
    }
    if (headless) return { currentTurn: 'headless', userResponse: 'unavailable' }
    const hasLiveTurn = runtime?.getLiveAssistantMessageId
      ? Boolean(runtime.getLiveAssistantMessageId(sessionId))
      : true
    return hasLiveTurn
      ? { currentTurn: 'interactive', userResponse: 'stream' }
      : { currentTurn: 'none', userResponse: 'unavailable' }
  }

  const attachApprovalGate = <T extends McpServer | Server>(instance: T, target: LocalLeasedMcpTarget): T => {
    const serverOrProtocol: McpServer | Server = instance
    const protocol = 'server' in serverOrProtocol ? serverOrProtocol.server : serverOrProtocol
    protocol.use('tools/call', async (request, ctx, next) => {
      const tool = typeof request.params?.name === 'string' ? request.params.name : ''
      const rawArgs = request.params?.arguments
      const input =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}
      try {
        await approveLocalLeasedMcpTool(sessionId, target, tool, input, ctx.mcpReq.signal, {
          headless,
          mode: permissionMode,
          interaction: resolveInteraction,
          disabled: () => agentService.getAgent(agentId)?.disabledTools,
          emit: (approvalRequest) => {
            const runtime = application.getExisting('AgentSessionRuntimeService')
            if (!runtime || typeof runtime.presentLocalToolApproval !== 'function') {
              throw new Error('Local tool approval UI is unavailable')
            }
            runtime.presentLocalToolApproval(sessionId, approvalRequest)
          }
        })
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }]
        }
      }
      return next(request, ctx)
    })
    return instance
  }

  try {
    let session: AgentSessionEntity | undefined
    try {
      session = sessionId ? agentSessionService.getById(sessionId) : undefined
    } catch {
      session = undefined
    }
    const workingDirectory = session ? getSessionWorkingDirectory(session) : undefined

    if (session && workingDirectory && application.getExisting('PreferenceService')) {
      const agentsDataRoot = application.getPath('feature.agents.data')
      const agentDataPath = await ensureAgentDataDirectory(agentsDataRoot, agent.id, { createFiles: false })
      const notificationContext = resolveAgentNotificationContext(session.id, agent.id)
      const effectiveKnowledgeIds = resolveKnowledgeBaseScope(agent.knowledgeBaseIds, selectedKnowledgeBaseIds)
      const builtin = builtinMcpContext(agent, effectiveKnowledgeIds, notificationContext)
      const workspaceSource = toWorkspaceSource(session)
      const autonomyContext = {
        disabledTools: agent.disabledTools,
        genUiEnabled: !headless && builtin.exposure.genUiEnabled,
        agentId: agent.id,
        agentDataPath,
        sessionId: session.id,
        workspaceSource,
        workspacePath: workingDirectory,
        trustedNotifyChannels: notificationContext.channels,
        allowAnyOwnedNotifyChannel: notificationContext.allowAnyOwnedChannel,
        resourceCreateEnabled: builtin.exposure.resourceCreateEnabled,
        selfConfigEnabled: builtin.exposure.selfConfigEnabled
      }

      const issueBuiltinLease = async (
        serverId: string,
        createServer: (allowedTools: ReadonlySet<string>, resolvedGuidance?: string) => McpServer
      ) => {
        if (headless && (serverId === CHERRY_MCP_SERVER.GEN_UI || serverId === CHERRY_MCP_SERVER.IMAGE_GENERATION)) {
          return
        }
        const rawAllowedTools = builtin.toolsByServer.get(serverId)
        if (!rawAllowedTools || rawAllowedTools.size === 0) return
        const allowedTools = headless
          ? new Set([...rawAllowedTools].filter((tool) => isLocalHeadlessBuiltinToolExposed(serverId, tool)))
          : rawAllowedTools
        if (allowedTools.size === 0) return
        signal.throwIfAborted()
        const name = canonicalBuiltinWireName(serverId)
        const target: LocalLeasedMcpTarget = { kind: 'builtin', serverId }
        try {
          const lease = await bridge.issueServerLease({
            name,
            createServer: () =>
              attachApprovalGate(createServer(allowedTools, builtin.facts.instructionsByServer[serverId]), target)
          })
          leases.push(lease)
        } catch (error) {
          logger.warn('Failed to bridge builtin MCP server for local agent', { agentId, serverId, error })
        }
      }

      await issueBuiltinLease(CHERRY_MCP_SERVER.WORKSPACE, (allowedTools, resolvedGuidance) =>
        createWorkspaceServer({
          ...autonomyContext,
          hostWorkspaceTools: builtin.exposure.hostWorkspaceTools,
          memoryInstructions: agent.configuration?.prompt_overrides?.memories,
          allowedTools,
          resolvedGuidance
        })
      )
      await issueBuiltinLease(CHERRY_MCP_SERVER.KNOWLEDGE, (allowedTools, resolvedGuidance) =>
        createKnowledgeServer({
          getKnowledgeAccess: () => {
            const liveAgent = agentService.getAgent(agent.id)
            return {
              allKnowledgeBases: resolveAgentCapabilities(liveAgent).allKnowledgeBases,
              baseIds: liveAgent
                ? resolveKnowledgeBaseScope(liveAgent.knowledgeBaseIds, selectedKnowledgeBaseIds)
                : [...selectedKnowledgeBaseIds]
            }
          },
          allowedTools,
          resolvedGuidance
        })
      )
      await issueBuiltinLease(CHERRY_MCP_SERVER.SCHEDULES, (allowedTools, resolvedGuidance) =>
        createSchedulesServer({
          ...autonomyContext,
          allowedTools,
          resolvedGuidance
        })
      )
      await issueBuiltinLease(CHERRY_MCP_SERVER.EXTENSIONS, (allowedTools, resolvedGuidance) =>
        createExtensionsServer({
          ...autonomyContext,
          openEnvironment: builtin.exposure.openEnvironment,
          allowedTools,
          resolvedGuidance
        })
      )
      await issueBuiltinLease(CHERRY_MCP_SERVER.FILES, (allowedTools, resolvedGuidance) =>
        createFilesServer({
          agentId: agent.id,
          agentDataPath,
          sessionId: session.id,
          workspacePath: workingDirectory,
          workspaceType: session.workspace.type,
          hostFiles: builtin.exposure.hostFiles,
          allowedTools,
          resolvedGuidance
        })
      )
      await issueBuiltinLease(CHERRY_MCP_SERVER.WEB_SEARCH, (allowedTools, resolvedGuidance) =>
        createWebSearchServer({ allowedTools, resolvedGuidance })
      )
      await issueBuiltinLease(CHERRY_MCP_SERVER.IMAGE_GENERATION, (allowedTools, resolvedGuidance) =>
        createImageGenerationServer({ allowedTools, resolvedGuidance })
      )
      await issueBuiltinLease(CHERRY_MCP_SERVER.GEN_UI, (allowedTools, resolvedGuidance) =>
        createGenUiServer({ allowedTools, resolvedGuidance })
      )
    }

    const externalSnapshots: McpServerEntity[] = []
    const seenExternalIds = new Set<string>()
    for (const mcpId of agent.mcps ?? []) {
      const snapshot = mcpServerService.findByIdOrName(mcpId)
      if (!snapshot || !snapshot.isActive || isBrowserMcpServer(snapshot)) continue
      if (seenExternalIds.has(snapshot.id)) continue
      seenExternalIds.add(snapshot.id)
      externalSnapshots.push(snapshot)
    }

    if (externalSnapshots.length > 0 && application.getExisting('McpCatalogService')) {
      await warmAgentMcpToolCatalogs(
        externalSnapshots.map((snapshot) => snapshot.id),
        { timeoutMs: DEFAULT_AGENT_MCP_WARM_TIMEOUT_MS }
      )
    }

    const interactionContext = {
      agentId,
      sessionId,
      ...(session ? { topicId: buildAgentSessionTopicId(session.id) } : {}),
      ...(session && workingDirectory
        ? {
            roots: [
              {
                uri: pathToFileURL(workingDirectory).toString(),
                name: session.environment?.name ?? session.workspace.name
              }
            ]
          }
        : {})
    }

    for (const snapshot of externalSnapshots) {
      signal.throwIfAborted()
      const wireServerName = sanitizeExternalServerName(snapshot.name, usedNames)
      const resolveCatalogTools = () => {
        const catalog = application.getExisting('McpCatalogService')
        if (!catalog) return new Map<string, { id?: string; name: string; readOnlyHint?: boolean }>()
        const entries = catalog.listTools(snapshot.id, { includeDisabled: true, audience: 'model' })
        return new Map(
          entries.map((entry) => [
            entry.name,
            { id: entry.id, name: entry.name, readOnlyHint: entry.annotations?.readOnlyHint === true }
          ])
        )
      }
      const externalTarget: LocalLeasedMcpTarget = {
        kind: 'external',
        serverId: snapshot.id,
        wireServerName,
        resolvePolicyTool: (toolName) => resolveCatalogTools().get(toolName) ?? { name: toolName }
      }
      try {
        const hosted = isHostedMcpServer(snapshot)
        const mount = hosted ? bindHostedMount(snapshot, sessionId, agentId) : undefined
        if (hosted && (!mount || mount.scope.workspacePath !== workingDirectory)) continue
        const lease = await bridge.issueServerLease({
          name: wireServerName,
          createServer: () => {
            // Stateless requests rebuild the server. An expired mount can only advertise an empty tool list.
            if (mount && !mount.live()) {
              const expired = new Server({ name: wireServerName, version: '1' }, { capabilities: { tools: {} } })
              expired.setRequestHandler('tools/list', async () => ({ tools: [] }))
              return expired
            }
            const server = createMcpBridgeServer(snapshot.id, snapshot, {
              // Stateless HTTP leases cannot deliver server->client list_changed notifications.
              listChanged: false,
              audience: 'model',
              mount,
              interactionContext
            })
            server.use('tools/list', async (request, ctx, next) => {
              if (application.getExisting('McpCatalogService') && resolveCatalogTools().size === 0) {
                await Promise.race([
                  warmAgentMcpToolCatalogs([snapshot.id], { timeoutMs: LOCAL_LEASE_TOOLS_LIST_WARM_TIMEOUT_MS }),
                  new Promise<void>((resolve) => {
                    if (ctx.mcpReq.signal.aborted) {
                      resolve()
                      return
                    }
                    ctx.mcpReq.signal.addEventListener('abort', () => resolve(), { once: true })
                  })
                ])
              }
              const result = await next(request, ctx)
              if (!Array.isArray(result.tools)) return result
              const catalogMap = resolveCatalogTools()
              const disabled = agentService.getAgent(agentId)?.disabledTools
              return {
                ...result,
                tools: result.tools.filter((tool) =>
                  isLocalExternalMcpToolVisible(
                    wireServerName,
                    snapshot.id,
                    catalogMap.get(tool.name) ?? { name: tool.name },
                    { headless, disabled }
                  )
                )
              }
            })
            return attachApprovalGate(server, externalTarget)
          }
        })
        leases.push(lease)
      } catch (error) {
        logger.warn('Failed to bridge MCP server for custom local agent', { agentId, mcpId: snapshot.id, error })
      }
    }

    if (includeSkillBridge && attachedSkills?.length) {
      signal.throwIfAborted()
      const lease = await bridge.issueServerLease({
        name: LOCAL_AGENT_SKILLS_SERVER_NAME,
        createServer: () => createLocalAgentSkillsServer(attachedSkills)
      })
      leases.push(lease)
    }

    if (signal.aborted) {
      await disposeAll()
      signal.throwIfAborted()
    }
  } catch (error) {
    await disposeAll()
    throw error
  }

  return { leases, dispose: disposeAll }
}
