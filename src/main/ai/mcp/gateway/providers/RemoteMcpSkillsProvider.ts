import { type CallToolResult, McpServer } from '@modelcontextprotocol/server'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { mcpServerService } from '@data/services/McpServerService'
import { loggerService } from '@logger'
import { bindHostedMount } from '@main/ai/mcp/hostedMount'
import { resolveMcpRequestOptions } from '@main/ai/mcp/mcpRequestOptions'
import { registerRemoteMcpSkills } from '@main/ai/mcp/servers/skills'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { remoteSkillTools } from '@shared/ai/tools/mcpSourcePolicy'
import { isBrowserMcpServer, isHostedMcpServer } from '@shared/utils/mcp'

import type {
  GatewayCallContext,
  GatewayEvalContext,
  GatewayToolDescriptor,
  SessionMcpCapabilityProvider
} from '../types'
import { callInProcessTool, connectInProcessMcpServer, listInProcessTools } from './inProcessMcpProvider'

const logger = loggerService.withContext('RemoteMcpSkillsProvider')
const REMOTE_SKILL_TOOL_SET = new Set<string>(Object.values(remoteSkillTools))

export interface RemoteMcpSkillsProviderInput {
  readonly sessionId: string
  readonly agentId: string
}

/**
 * Exposes `list_mcp_skills`, `load_mcp_skill`, and `read_mcp_skill_file` on demand when any
 * attached active external MCP server publishes enabled MCP skill resources, without mounting
 * the full `extensions` domain.
 */
export class RemoteMcpSkillsProvider implements SessionMcpCapabilityProvider {
  readonly id = 'remote-mcp-skills'
  private readonly skillPresenceByServer = new Map<string, boolean>()
  private readonly activeProbeControllers = new Set<AbortController>()
  private generation = 0
  private connection?: Awaited<ReturnType<typeof connectInProcessMcpServer>>
  private connectInFlight?: Promise<void>
  private disposed = false

  constructor(private readonly input: RemoteMcpSkillsProviderInput) {}

  private abortActiveProbes(reason: Error): void {
    for (const controller of this.activeProbeControllers) {
      controller.abort(reason)
    }
    this.activeProbeControllers.clear()
  }

  private resolveAttachedExternalServers(options?: { readonly bindHosted?: boolean }) {
    const agent = agentService.getAgent(this.input.agentId)
    if (!agent?.mcps?.length) return []
    const bindHosted = options?.bindHosted !== false
    const result: Array<{
      id: string
      isHosted: boolean
      timeoutMs: number
      mount?: ReturnType<typeof bindHostedMount>
    }> = []
    const seen = new Set<string>()
    for (const entry of agent.mcps) {
      const server = mcpServerService.findByIdOrName(entry)
      if (!server || !server.isActive || isBrowserMcpServer(server) || seen.has(server.id)) continue
      seen.add(server.id)
      const isHosted = isHostedMcpServer(server)
      const timeoutMs = resolveMcpRequestOptions(server).timeout
      if (isHosted && !bindHosted) {
        result.push({ id: server.id, isHosted, timeoutMs })
        continue
      }
      const mount = isHosted ? bindHostedMount(server, this.input.sessionId, this.input.agentId) : undefined
      if (isHosted && !mount) continue
      result.push({ id: server.id, isHosted, timeoutMs, mount })
    }
    return result
  }

  hasPotentialTools(): boolean {
    return this.resolveAttachedExternalServers({ bindHosted: false }).length > 0
  }

  private async hasAnyRemoteSkills(): Promise<boolean> {
    const catalog = application.getExisting('McpCatalogService')
    if (!catalog || typeof catalog.listSkills !== 'function') return false
    const servers = this.resolveAttachedExternalServers()
    if (servers.length === 0) return false

    const activeIds = new Set(servers.map((s) => s.id))
    for (const cachedId of this.skillPresenceByServer.keys()) {
      if (!activeIds.has(cachedId)) this.skillPresenceByServer.delete(cachedId)
    }

    const startGen = this.generation
    let found = false
    await Promise.all(
      servers.map(async (server) => {
        const cached = this.skillPresenceByServer.get(server.id)
        if (cached !== undefined) {
          if (cached) found = true
          return
        }
        const probeController = new AbortController()
        this.activeProbeControllers.add(probeController)
        const startedAt = Date.now()
        const timer = setTimeout(() => {
          probeController.abort(new Error(`Remote MCP skill probe timed out after ${server.timeoutMs}ms`))
        }, server.timeoutMs)
        timer.unref?.()
        try {
          const skills = await catalog.listSkills(server.id, probeController.signal, false, server.mount)
          if (this.disposed || startGen !== this.generation) return
          const hasSkills = skills.length > 0
          this.skillPresenceByServer.set(server.id, hasSkills)
          if (hasSkills) found = true
        } catch (error) {
          const meta = {
            agentId: this.input.agentId,
            serverId: server.id,
            timeoutMs: server.timeoutMs,
            elapsedMs: Date.now() - startedAt,
            aborted: probeController.signal.aborted,
            abortReason: probeController.signal.reason,
            error
          }
          if (this.disposed || startGen !== this.generation) {
            logger.debug('Remote MCP skill probe cancelled', meta)
          } else {
            logger.warn('Remote MCP skill probe failed', meta)
          }
          // Leave uncached so transient errors or cold-starting servers can succeed on retry.
        } finally {
          clearTimeout(timer)
          this.activeProbeControllers.delete(probeController)
        }
      })
    )
    if (this.disposed || startGen !== this.generation) return false
    return found
  }

  private ensureConnected(): Promise<void> {
    if (this.connection || this.disposed) return Promise.resolve()
    if (this.connectInFlight) return this.connectInFlight
    const task = (async () => {
      const connection = await connectInProcessMcpServer('remote-mcp-skills', () => {
        const server = new McpServer({ name: 'cherry-remote-mcp-skills', version: '1.0.0' })
        registerRemoteMcpSkills(server, this.input.agentId, this.input.sessionId)
        return server
      })
      if (this.disposed) {
        await connection.dispose()
        return
      }
      this.connection = connection
    })()
    this.connectInFlight = task
    void task.finally(() => {
      if (this.connectInFlight === task) this.connectInFlight = undefined
    })
    return task
  }

  async listTools(ctx: GatewayEvalContext): Promise<readonly GatewayToolDescriptor[]> {
    if (this.disposed || !(await this.hasAnyRemoteSkills())) return []
    await this.ensureConnected()
    if (!this.connection || this.disposed) return []
    const tools = await listInProcessTools(this.connection.client)
    return tools
      .filter((tool) => {
        if (!REMOTE_SKILL_TOOL_SET.has(tool.name)) return false
        return !isAgentMcpToolDisabled(buildRawMcpToolName(CHERRY_MCP_SERVER.EXTENSIONS, tool.name), ctx.disabledTools)
      })
      .map((tool) => ({
        canonicalKey: `${CHERRY_MCP_SERVER.EXTENSIONS}/${tool.name}`,
        wirePrefix: CHERRY_MCP_SERVER.EXTENSIONS,
        rawToolName: tool.name,
        serverDisplayName: CHERRY_MCP_SERVER.EXTENSIONS,
        displayName: tool.title ?? tool.name,
        target: { kind: 'builtin' as const, serverId: CHERRY_MCP_SERVER.EXTENSIONS },
        tool,
        providerId: this.id
      }))
  }

  async callTool(
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    ctx: GatewayCallContext
  ): Promise<CallToolResult> {
    if (this.connectInFlight) await this.connectInFlight.catch(() => {})
    if (!this.connection) {
      return { isError: true, content: [{ type: 'text', text: 'Remote MCP skills are unavailable' }] }
    }
    return callInProcessTool(this.connection.client, descriptor.rawToolName, args, ctx.signal, {
      onProgress: ctx.onProgress
    })
  }

  subscribeChanges(onChanged: () => void): () => void {
    const cleanups: Array<() => void> = []
    const invalidateServer = (serverId: string) => {
      if (this.disposed) return
      if (
        this.skillPresenceByServer.has(serverId) ||
        this.resolveAttachedExternalServers({ bindHosted: false }).some((s) => s.id === serverId)
      ) {
        this.generation += 1
        this.skillPresenceByServer.delete(serverId)
        this.abortActiveProbes(new Error(`Remote MCP skill probe invalidated for server ${serverId}`))
        onChanged()
      }
    }
    const runtime = application.getExisting('McpRuntimeService')
    if (runtime?.onCatalogChanged) {
      const sub = runtime.onCatalogChanged(({ serverId, kind }) => {
        if (kind !== 'resources') return
        invalidateServer(serverId)
      })
      cleanups.push(() => sub.dispose())
    }
    const serverSub = mcpServerService.onChanged?.(({ serverId }) => {
      invalidateServer(serverId)
    })
    if (serverSub) cleanups.push(() => serverSub.dispose())
    const agentSub = agentService.onAgentUpdated?.((event) => {
      if (this.disposed) return
      if (event.agentId === this.input.agentId) {
        this.generation += 1
        this.skillPresenceByServer.clear()
        this.abortActiveProbes(new Error(`Remote MCP skill probe invalidated for agent ${this.input.agentId}`))
        onChanged()
      }
    })
    if (agentSub) cleanups.push(() => agentSub.dispose())
    return () => {
      for (const cleanup of cleanups) cleanup()
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.generation += 1
    this.abortActiveProbes(new Error('RemoteMcpSkillsProvider disposed'))
    this.skillPresenceByServer.clear()
    const connection = this.connection
    this.connection = undefined
    await connection?.dispose()
  }
}
