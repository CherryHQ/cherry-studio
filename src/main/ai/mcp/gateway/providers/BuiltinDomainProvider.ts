import type { CallToolResult, McpServer } from '@modelcontextprotocol/server'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { ensureAgentDataDirectory } from '@main/ai/agents/agentDataDirectory'
import { resolveAgentCapabilities } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { builtinMcpContext } from '@main/ai/agents/builtin/builtinMcpContext'
import { createExtensionsServer } from '@main/ai/mcp/servers/extensionsServer'
import { createFilesServer } from '@main/ai/mcp/servers/filesServer'
import { createGenUiServer } from '@main/ai/mcp/servers/genUiServer'
import { createImageGenerationServer } from '@main/ai/mcp/servers/imageGenerationServer'
import { createKnowledgeServer } from '@main/ai/mcp/servers/knowledgeServer'
import { createSchedulesServer } from '@main/ai/mcp/servers/schedulesServer'
import { createWebSearchServer } from '@main/ai/mcp/servers/webSearchServer'
import { createWorkspaceServer } from '@main/ai/mcp/servers/workspaceServer'
import { resolveAgentNotificationContext } from '@main/ai/runtime/agentMcpServers'
import { isLocalHeadlessBuiltinToolExposed, type LocalLeasedMcpTarget } from '@main/ai/toolApproval/mcpApproval'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { MCP_TASK_TOOL_NAMES } from '@shared/ai/builtinTools'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { remoteSkillTools } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'

import type {
  GatewayCallContext,
  GatewayEvalContext,
  GatewayInstructionSection,
  GatewayToolDescriptor,
  SessionMcpCapabilityProvider
} from '../types'
import { callInProcessTool, connectInProcessMcpServer, listInProcessTools } from './inProcessMcpProvider'

const logger = loggerService.withContext('BuiltinDomainProvider')
const REMOTE_SKILL_TOOL_SET = new Set<string>(Object.values(remoteSkillTools))
const MCP_TASK_TOOL_SET = new Set<string>(MCP_TASK_TOOL_NAMES)

function canonicalWirePrefix(serverId: string): string {
  return serverId.replaceAll('-', '_')
}

function toWorkspaceSource(session: AgentSessionEntity): AgentSessionWorkspaceSource {
  return session.workspace.type === AGENT_WORKSPACE_TYPE.USER
    ? { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: session.workspaceId }
    : { type: AGENT_WORKSPACE_TYPE.SYSTEM }
}

interface MountedDomain {
  readonly serverId: string
  readonly wirePrefix: string
  readonly target: LocalLeasedMcpTarget
  readonly allowedTools: ReadonlySet<string>
  readonly connection: Awaited<ReturnType<typeof connectInProcessMcpServer>>
}

export interface BuiltinDomainProviderInput {
  readonly sessionId: string
  readonly agentId: string
  readonly headless: boolean
  readonly selectedKnowledgeBaseIds: readonly string[]
  readonly getSelectedKnowledgeBaseIds?: () => readonly string[]
}

function normalizeIds(ids: readonly string[]): string[] {
  return [...new Set(ids)].sort()
}

/**
 * Compute which built-in domains and tools should mount for a local agent:
 * all local agents expose the unified Cherry built-in domains (`workspace`, `schedules`, `files`,
 * `web-search`, `image-generation`, non-headless `gen-ui`, `extensions` excluding remote MCP skills
 * owned by `RemoteMcpSkillsProvider`, plus `knowledge` when bound or selected), filtered by `disabledTools`.
 */
export function resolveLocalBuiltinDomainScope(
  agent: AgentEntity,
  selectedKnowledgeBaseIds: readonly string[],
  headless: boolean,
  notificationContext: ReturnType<typeof resolveAgentNotificationContext>,
  options?: { readonly structural?: boolean }
): Map<string, Set<string>> {
  const effectiveKnowledgeIds = resolveKnowledgeBaseScope(agent.knowledgeBaseIds, selectedKnowledgeBaseIds)
  const builtin = builtinMcpContext(agent, effectiveKnowledgeIds, notificationContext)
  const selected = new Map<string, Set<string>>()
  const sourceToolsByServer = options?.structural ? builtin.serverScopeByServer : builtin.toolsByServer

  const candidateServers = [
    CHERRY_MCP_SERVER.WORKSPACE,
    CHERRY_MCP_SERVER.SCHEDULES,
    CHERRY_MCP_SERVER.FILES,
    CHERRY_MCP_SERVER.WEB_SEARCH,
    CHERRY_MCP_SERVER.IMAGE_GENERATION,
    CHERRY_MCP_SERVER.GEN_UI,
    CHERRY_MCP_SERVER.EXTENSIONS,
    CHERRY_MCP_SERVER.KNOWLEDGE
  ]

  for (const serverId of candidateServers) {
    if (serverId === CHERRY_MCP_SERVER.KNOWLEDGE) {
      const hasExplicitKb = effectiveKnowledgeIds.length > 0 || resolveAgentCapabilities(agent).allKnowledgeBases
      if (!hasExplicitKb) continue
    }
    if (headless && serverId === CHERRY_MCP_SERVER.GEN_UI) continue

    const rawAllowed = sourceToolsByServer.get(serverId)
    if (!rawAllowed || rawAllowed.size === 0) continue

    const filtered = new Set<string>()
    for (const tool of rawAllowed) {
      if (serverId === CHERRY_MCP_SERVER.EXTENSIONS && REMOTE_SKILL_TOOL_SET.has(tool)) continue
      if (headless && !isLocalHeadlessBuiltinToolExposed(serverId, tool)) continue
      filtered.add(tool)
    }
    if (filtered.size > 0) selected.set(serverId, filtered)
  }

  // Keep zero-gateway behavior when every user-facing domain is disabled and only implicit `mcp_task_*` tools remain.
  const extensionsTools = selected.get(CHERRY_MCP_SERVER.EXTENSIONS)
  if (extensionsTools && selected.size === 1) {
    const hasNonTaskTool = [...extensionsTools].some((tool) => !MCP_TASK_TOOL_SET.has(tool))
    if (!hasNonTaskTool) selected.delete(CHERRY_MCP_SERVER.EXTENSIONS)
  }

  return selected
}

/**
 * Composable provider serving Cherry built-in domains inside the single `cherry_studio` gateway.
 * Reuses one in-process `McpServer` per mounted domain for the lifetime of the lease.
 */
export class BuiltinDomainProvider implements SessionMcpCapabilityProvider {
  readonly id = 'builtin-domains'
  private readonly mounted = new Map<string, MountedDomain>()
  private readonly mounting = new Map<string, Promise<void>>()
  private dynamicSelectedKnowledgeBaseIds?: readonly string[]
  private lastKnownSelectedKnowledgeBaseIds: readonly string[]
  private disposed = false

  constructor(private readonly input: BuiltinDomainProviderInput) {
    this.lastKnownSelectedKnowledgeBaseIds = normalizeIds(
      input.getSelectedKnowledgeBaseIds?.() ?? input.selectedKnowledgeBaseIds
    )
  }

  private resolveSelectedKnowledgeBaseIds(): readonly string[] {
    return (
      this.dynamicSelectedKnowledgeBaseIds ??
      this.input.getSelectedKnowledgeBaseIds?.() ??
      this.input.selectedKnowledgeBaseIds
    )
  }

  /** Update the admitted turn's ephemeral KB selection; returns true when the normalized list changed. */
  setSelectedKnowledgeBaseIds(ids: readonly string[]): boolean {
    const next = normalizeIds(ids)
    const prev = this.lastKnownSelectedKnowledgeBaseIds
    this.dynamicSelectedKnowledgeBaseIds = next
    this.lastKnownSelectedKnowledgeBaseIds = next
    return prev.length !== next.length || prev.some((id, index) => id !== next[index])
  }

  hasPotentialTools(): boolean {
    const agent = agentService.getAgent(this.input.agentId)
    if (!agent || agent.type !== 'local') return false
    const notification = resolveAgentNotificationContext(this.input.sessionId, this.input.agentId)
    const scope = resolveLocalBuiltinDomainScope(
      agent,
      this.resolveSelectedKnowledgeBaseIds(),
      this.input.headless,
      notification
    )
    return scope.size > 0
  }

  private async syncMountedDomains(): Promise<Map<string, Set<string>>> {
    const empty = new Map<string, Set<string>>()
    if (this.disposed) return empty

    const agent = agentService.getAgent(this.input.agentId)
    if (!agent || agent.type !== 'local') return empty
    if (!application.getExisting('PreferenceService')) return empty

    let session: AgentSessionEntity | undefined
    try {
      session = this.input.sessionId ? agentSessionService.getById(this.input.sessionId) : undefined
    } catch {
      session = undefined
    }
    const workingDirectory = session ? getSessionWorkingDirectory(session) : undefined
    if (!session || !workingDirectory) return empty

    const notification = resolveAgentNotificationContext(session.id, agent.id)
    const selectedKnowledgeBaseIds = this.resolveSelectedKnowledgeBaseIds()
    const effectiveKnowledgeIds = resolveKnowledgeBaseScope(agent.knowledgeBaseIds, selectedKnowledgeBaseIds)
    const scope = resolveLocalBuiltinDomainScope(agent, selectedKnowledgeBaseIds, this.input.headless, notification)
    if (scope.size === 0) return scope

    const missing = [...scope.keys()].filter((serverId) => !this.mounted.has(serverId))
    if (missing.length === 0) return scope
    // Mount with structural server scope so re-enabling initially disabled tools needs no remount.
    const structuralScope = resolveLocalBuiltinDomainScope(
      agent,
      selectedKnowledgeBaseIds,
      this.input.headless,
      notification,
      { structural: true }
    )

    const agentsDataRoot = application.getPath('feature.agents.data')
    const agentDataPath = await ensureAgentDataDirectory(agentsDataRoot, agent.id, { createFiles: false })
    const builtin = builtinMcpContext(agent, effectiveKnowledgeIds, notification)

    // Register structural tools regardless of initial disabledTools so re-enabling works without restart.
    const autonomyContext = {
      disabledTools: [] as string[],
      genUiEnabled: !this.input.headless && builtin.exposure.genUiEnabled,
      agentId: agent.id,
      agentDataPath,
      sessionId: session.id,
      workspaceSource: toWorkspaceSource(session),
      workspacePath: workingDirectory,
      trustedNotifyChannels: notification.channels,
      allowAnyOwnedNotifyChannel: notification.allowAnyOwnedChannel,
      resourceCreateEnabled: builtin.exposure.resourceCreateEnabled,
      selfConfigEnabled: builtin.exposure.selfConfigEnabled
    }

    const mountDomain = (
      serverId: string,
      factory: (allowedTools: ReadonlySet<string>, guidance?: string) => McpServer
    ): Promise<void> => {
      if (this.mounted.has(serverId)) return Promise.resolve()
      const existing = this.mounting.get(serverId)
      if (existing) return existing
      const allowedTools = structuralScope.get(serverId) ?? scope.get(serverId)
      if (!allowedTools || allowedTools.size === 0) return Promise.resolve()
      const task = (async () => {
        try {
          const connection = await connectInProcessMcpServer(serverId, () =>
            factory(allowedTools, builtin.facts.instructionsByServer[serverId])
          )
          if (this.disposed) {
            await connection.dispose()
            return
          }
          this.mounted.set(serverId, {
            serverId,
            wirePrefix: canonicalWirePrefix(serverId),
            target: { kind: 'builtin', serverId },
            allowedTools,
            connection
          })
        } catch (error) {
          logger.warn('Failed to mount built-in domain in Session MCP gateway', {
            agentId: agent.id,
            serverId,
            error
          })
        }
      })()
      this.mounting.set(serverId, task)
      void task.finally(() => {
        if (this.mounting.get(serverId) === task) this.mounting.delete(serverId)
      })
      return task
    }

    await Promise.all([
      mountDomain(CHERRY_MCP_SERVER.WORKSPACE, (allowedTools, resolvedGuidance) =>
        createWorkspaceServer({
          ...autonomyContext,
          hostWorkspaceTools: builtin.exposure.hostWorkspaceTools,
          memoryInstructions: agent.configuration?.prompt_overrides?.memories,
          allowedTools,
          resolvedGuidance
        })
      ),
      mountDomain(CHERRY_MCP_SERVER.KNOWLEDGE, (allowedTools, resolvedGuidance) =>
        createKnowledgeServer({
          getKnowledgeAccess: () => {
            const liveAgent = agentService.getAgent(agent.id)
            const currentSelected = this.resolveSelectedKnowledgeBaseIds()
            return {
              allKnowledgeBases: resolveAgentCapabilities(liveAgent).allKnowledgeBases,
              baseIds: liveAgent
                ? resolveKnowledgeBaseScope(liveAgent.knowledgeBaseIds, currentSelected)
                : [...currentSelected]
            }
          },
          allowedTools,
          resolvedGuidance
        })
      ),
      mountDomain(CHERRY_MCP_SERVER.SCHEDULES, (allowedTools, resolvedGuidance) =>
        createSchedulesServer({
          ...autonomyContext,
          allowedTools,
          resolvedGuidance
        })
      ),
      mountDomain(CHERRY_MCP_SERVER.FILES, (allowedTools, resolvedGuidance) =>
        createFilesServer({
          agentId: agent.id,
          agentDataPath,
          sessionId: session.id,
          workspacePath: workingDirectory,
          workspaceType: session.workspace.type,
          hostFiles: false,
          allowedTools,
          resolvedGuidance
        })
      ),
      mountDomain(CHERRY_MCP_SERVER.WEB_SEARCH, (allowedTools, resolvedGuidance) =>
        createWebSearchServer({ allowedTools, resolvedGuidance })
      ),
      mountDomain(CHERRY_MCP_SERVER.IMAGE_GENERATION, (allowedTools, resolvedGuidance) =>
        createImageGenerationServer({ allowedTools, resolvedGuidance })
      ),
      mountDomain(CHERRY_MCP_SERVER.GEN_UI, (allowedTools, resolvedGuidance) =>
        createGenUiServer({ allowedTools, resolvedGuidance })
      ),
      mountDomain(CHERRY_MCP_SERVER.EXTENSIONS, (allowedTools, resolvedGuidance) =>
        createExtensionsServer({
          ...autonomyContext,
          openEnvironment: builtin.exposure.openEnvironment,
          includeRemoteMcpSkills: false,
          allowedTools,
          resolvedGuidance
        })
      )
    ])
    return scope
  }

  async listTools(ctx: GatewayEvalContext): Promise<readonly GatewayToolDescriptor[]> {
    const scope = await this.syncMountedDomains()
    if (this.disposed || scope.size === 0) return []
    const descriptors: GatewayToolDescriptor[] = []
    for (const [serverId, activeTools] of scope) {
      const domain = this.mounted.get(serverId)
      if (!domain) continue
      const tools = await listInProcessTools(domain.connection.client)
      for (const tool of tools) {
        if (!activeTools.has(tool.name)) continue
        if (ctx.headless && !isLocalHeadlessBuiltinToolExposed(domain.serverId, tool.name)) continue
        if (isAgentMcpToolDisabled(buildRawMcpToolName(domain.serverId, tool.name), ctx.disabledTools)) continue
        descriptors.push({
          canonicalKey: `${domain.serverId}/${tool.name}`,
          wirePrefix: domain.wirePrefix,
          rawToolName: tool.name,
          serverDisplayName: domain.serverId,
          displayName: tool.title ?? tool.name,
          target: domain.target,
          tool,
          providerId: this.id
        })
      }
    }
    return descriptors
  }

  async getInstructions(): Promise<readonly GatewayInstructionSection[] | undefined> {
    const scope = await this.syncMountedDomains()
    if (this.disposed || scope.size === 0) return undefined
    const sections: GatewayInstructionSection[] = []
    for (const serverId of [...scope.keys()].sort()) {
      const domain = this.mounted.get(serverId)
      const text = domain?.connection.client.getInstructions()?.trim()
      if (domain && text) sections.push({ label: domain.serverId, text })
    }
    return sections.length > 0 ? sections : undefined
  }

  async callTool(
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    ctx: GatewayCallContext
  ): Promise<CallToolResult> {
    const serverId = descriptor.target.kind === 'builtin' ? descriptor.target.serverId : undefined
    const domain = serverId ? this.mounted.get(serverId) : undefined
    if (!domain) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Built-in domain unavailable: ${descriptor.canonicalKey}` }]
      }
    }
    if (serverId === CHERRY_MCP_SERVER.KNOWLEDGE) {
      const liveAgent = agentService.getAgent(this.input.agentId)
      const currentSelected = this.resolveSelectedKnowledgeBaseIds()
      const effective = liveAgent
        ? resolveKnowledgeBaseScope(liveAgent.knowledgeBaseIds, currentSelected)
        : [...currentSelected]
      if (effective.length === 0 && !resolveAgentCapabilities(liveAgent).allKnowledgeBases) {
        return {
          isError: true,
          content: [{ type: 'text', text: 'No knowledge base is selected for this turn.' }]
        }
      }
    }
    return callInProcessTool(domain.connection.client, descriptor.rawToolName, args, ctx.signal, {
      onProgress: ctx.onProgress
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const list = [...this.mounted.values()]
    this.mounted.clear()
    await Promise.allSettled(list.map((domain) => domain.connection.dispose()))
  }
}
