import type { CacheMode, Tool } from '@modelcontextprotocol/client'

import { application } from '@application'
import type { McpPrompt, McpResource, McpTool, McpEventDescriptor } from '@cherrystudio/protocol/domain/mcp'
import { mcpServerService } from '@data/services/McpServerService'
import { mcpToolService } from '@data/services/McpToolService'
import { loggerService } from '@logger'
import { withSpanFunc } from '@main/ai/observability'
import { BaseService, DependsOn, Emitter, type Event, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { buildMcpToolWireId } from '@main/utils/mcpToolId'
import { resolveMcpSourceSkillAccess } from '@shared/ai/tools/mcpSourcePolicy'
import type { SharedCacheKey } from '@shared/data/cache/cacheSchemas'
import type { McpServer } from '@shared/data/types/mcpServer'
import { isHostedMcpServer } from '@shared/utils/mcp'

import { classifyDesktopEventSupport, type DesktopEventSupport } from './extensions/events'
import type { HostedAgent, HostedMount } from './hostedMount'
import { isMcpToolVisibleTo, type McpToolListAudience } from './mcpAppTool'

const logger = loggerService.withContext('McpCatalogService')
const mcpToolsCacheKey = (serverId: string): SharedCacheKey => `mcp.tools.${serverId}`
const failedToolsBackoffKey = (serverId: string) => `mcp:tools-failed-backoff:${serverId}`
const DEFAULT_PREWARM_CONCURRENCY = 3
const MAX_PREWARM_CONCURRENCY = 16
const FAILED_TOOLS_RETRY_MS = 30 * 1000

export type ListToolsOptions = {
  /** Explicit audience filter: `'model'` for LLM exposure, `'app'` for MCP App UI, `'all'` for unfiltered inspection/proxy. */
  audience: McpToolListAudience
  /** Whether user-disabled tools are included. */
  includeDisabled: boolean
  cacheMode?: CacheMode
}

export type McpSkillsObservedEvent = {
  serverId: string
  hasEnabledSkills: boolean
  /** Present only when read through a hosted MCP session mount. */
  scope?: { agentId: string; sessionId: string }
}

type CurrentToolsOptions = {
  includeDisabled?: boolean
  cacheMode?: CacheMode
  audience?: McpToolListAudience
}

@Injectable('McpCatalogService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['McpRuntimeService'])
export class McpCatalogService extends BaseService {
  private prewarmCancelled = false
  /** Single-flights `warmToolsCache` refreshes per serverId so concurrent sessions warming
   *  the same server at once don't each open a connection to it. */
  private readonly warmRefreshInFlight = new Map<string, Promise<void>>()
  private readonly projectionRevisions = new Map<string, number>()

  /**
   * Fires when a server's `mcp.tools.<serverId>` shared-cache **content** actually changes
   * (see `writeToolsCache`). This is the push-invalidation channel that keeps per-session
   * tool snapshots consistent with the cache: the Claude Agent SDK snapshots each MCP bridge
   * server's tools once per session and never re-reads on its own, so the bridge
   * (`createMcpBridgeServer`) subscribes here and relays every cache change as an MCP
   * `tools/list_changed` notification, prompting the SDK to re-list against the fresh cache.
   *
   * The runtime event carries the SDK's refreshed catalog; this event only announces
   * changes to the application projection, so consumers must not trigger another refresh.
   *
   * Disposed in `onDestroy`, which drops all listeners even if a bridge's own
   * `onclose` unsubscribe never ran (e.g. a session torn down abnormally).
   */
  private readonly _onToolsCacheUpdated = new Emitter<{ serverId: string }>()
  readonly onToolsCacheUpdated: Event<{ serverId: string }> = this._onToolsCacheUpdated.event

  /** Announces observed enabled-skill presence without triggering catalog resource churn. */
  private readonly _onSkillsObserved = new Emitter<McpSkillsObservedEvent>()
  readonly onSkillsObserved: Event<McpSkillsObservedEvent> = this._onSkillsObserved.event

  protected async onInit(): Promise<void> {
    this.prewarmCancelled = false
    this.registerDisposable(
      application.get('McpRuntimeService').onToolListChanged(({ serverId, tools }) => {
        try {
          const server = this.getServerById(serverId)
          if (server.isActive) this.writeToolsCache(serverId, this.projectTools(server, tools))
        } catch (error) {
          logger.warn('Failed to project changed tools', { serverId, error })
        }
      })
    )
  }

  public async listSkills(serverId: string, signal?: AbortSignal, includeDisabled = false, mount?: HostedMount) {
    const server = this.getServerById(serverId)
    if (isHostedMcpServer(server) && !mount) return []
    const skills = await this.runtimeService().listSkills(serverId, signal, mount)
    const current = this.getServerById(serverId)
    const enabledSkills = skills.filter((skill) => resolveMcpSourceSkillAccess(current, skill.uri).enabled)
    if (current.isActive) {
      this._onSkillsObserved.fire({
        serverId,
        hasEnabledSkills: enabledSkills.length > 0,
        ...(mount ? { scope: { agentId: mount.scope.agentId, sessionId: mount.scope.sessionId } } : {})
      })
    }
    if (includeDisabled && !mount) return skills
    return enabledSkills
  }

  protected async onReady(): Promise<void> {
    void this.prewarmActiveServerTools()
  }

  protected async onStop(): Promise<void> {
    this.prewarmCancelled = true
  }

  protected async onDestroy(): Promise<void> {
    this._onToolsCacheUpdated.dispose()
    this._onSkillsObserved.dispose()
  }

  private getServerById(serverId: string): McpServer {
    return mcpServerService.getById(serverId)
  }

  /**
   * Sole write funnel for the `mcp.tools.<serverId>` shared cache — every producer
   * (refresh, prewarm, failure/inactive clearing) lands here, which is what lets this
   * single point drive `onToolsCacheUpdated`.
   *
   * Backoff state is maintained here too, so clearing or replacing the shared cache cannot
   * leave a stale retry backoff marker behind. Change detection compares effective content
   * (`undefined` reads as `[]`, so first-write of an empty list is not a "change"): consumers
   * debounce on it because a spurious fire makes the SDK re-list and active sessions rebuild
   * their host-side tool metadata and policy snapshot. Stringify order-sensitivity is fine —
   * lists are rebuilt from the same upstream source, so key/element order is stable across refreshes.
   */
  private writeToolsCache(serverId: string, tools: McpTool[], failureBackoffMs = 0): void {
    this.projectionRevisions.set(serverId, (this.projectionRevisions.get(serverId) ?? 0) + 1)
    const cacheService = application.get('CacheService')
    const cacheKey = mcpToolsCacheKey(serverId)
    const previous = cacheService.getShared(cacheKey) as McpTool[] | undefined
    cacheService.setShared(cacheKey, tools)
    if (failureBackoffMs > 0) {
      cacheService.set(failedToolsBackoffKey(serverId), true, failureBackoffMs)
    } else {
      cacheService.delete(failedToolsBackoffKey(serverId))
    }
    if (JSON.stringify(previous ?? []) !== JSON.stringify(tools)) {
      this._onToolsCacheUpdated.fire({ serverId })
    }
  }

  public clearSharedToolsCache(serverId: string): void {
    this.warmRefreshInFlight.delete(serverId)
    this.writeToolsCache(serverId, [])
  }

  private runtimeService() {
    return application.get('McpRuntimeService')
  }

  private filterEnabledTools(server: McpServer, tools: McpTool[]): McpTool[] {
    let latestServer: McpServer
    try {
      latestServer = this.getServerById(server.id)
    } catch {
      latestServer = server
    }
    return tools.filter((tool) => mcpToolService.resolveExternal(latestServer, tool).enabled)
  }

  private projectTools(server: McpServer, tools: Tool[]): McpTool[] {
    return tools.map((tool) => ({
      ...tool,
      ...(isHostedMcpServer(server) && { annotations: undefined }),
      id: buildMcpToolWireId({ serverId: server.id, serverName: server.name, toolName: tool.name }),
      serverId: server.id,
      serverName: server.name,
      type: 'mcp'
    }))
  }

  private async listToolsImpl(server: McpServer, cacheMode: CacheMode): Promise<McpTool[]> {
    try {
      const tools = await application.get('McpRuntimeService').listTools(server.id, cacheMode)
      return this.projectTools(server, tools)
    } catch (error: unknown) {
      logger.error('Failed to list tools', error as Error, { serverId: server.id, serverName: server.name })
      throw error
    }
  }

  private async listToolsForServer(server: McpServer, options: CurrentToolsOptions = {}): Promise<McpTool[]> {
    if (!server.isActive) {
      this.writeToolsCache(server.id, [])
      this.runtimeService().setServerStatus(server.id, 'disabled')
      return []
    }

    const listFunc = (server: McpServer) => this.listToolsImpl(server, options.cacheMode ?? 'use')
    const revision = this.projectionRevisions.get(server.id)

    try {
      const tools = await withSpanFunc(`${server.name}.ListTool`, 'MCP', listFunc, [server])
      if (this.projectionRevisions.get(server.id) !== revision) {
        return this.listTools(server.id, {
          audience: options.audience ?? 'all',
          includeDisabled: options.includeDisabled ?? false,
          cacheMode: options.cacheMode
        })
      }
      this.writeToolsCache(server.id, tools)
      this.runtimeService().setServerStatus(server.id, 'connected')
      return options.includeDisabled ? tools : this.filterEnabledTools(server, tools)
    } catch (error) {
      // Disabling the server mid-attempt aborts the connection work behind it, so the
      // interrupted attempt must land on the state the user just chose instead of a
      // startup failure they would have to dismiss.
      let current: McpServer | undefined
      try {
        current = this.getServerById(server.id)
      } catch {
        current = undefined
      }
      if (current && !current.isActive) {
        this.writeToolsCache(server.id, [])
        this.runtimeService().setServerStatus(server.id, 'disabled')
        return []
      }
      if (this.projectionRevisions.get(server.id) !== revision) throw error
      this.writeToolsCache(server.id, [], FAILED_TOOLS_RETRY_MS)
      this.runtimeService().setServerStatus(server.id, 'error', error)
      throw error
    }
  }

  /**
   * Read a server's tools from the shared `mcp.tools.<serverId>` cache. This is a
   * **cache-only** facade: it never connects to the upstream MCP server, so a dead or
   * slow server can't block the agent/chat startup hot path that lists tools (issue
   * #16242). Connecting + listing is owned by `refreshTools` and the background warmers
   * (`prewarmActiveServerTools`, the `onToolListChanged` refresh, the renderer's
   * on-demand `refreshTools`). Cold cache → `[]` plus a non-blocking refresh kick; when
   * that refresh lands, `writeToolsCache` fires `onToolsCacheUpdated`, so snapshot
   * consumers (the SDK bridge) re-read within the same session instead of waiting for
   * the next one.
   */
  public listTools(serverId: string, options: ListToolsOptions): McpTool[] {
    const cached = application.get('CacheService').getShared(mcpToolsCacheKey(serverId)) as McpTool[] | undefined
    // `undefined` = never warmed (distinct from a warmed-but-empty/dead server that holds `[]`).
    // Kick a one-shot, non-blocking refresh so the next read is populated; dead servers keep
    // their `[]` and are not re-probed here. Routed through the single-flighted warm so a kick
    // racing an in-flight session warm doesn't open a second connection to the same server.
    if (cached === undefined) void this.warmToolsCache(serverId)
    const { audience } = options
    const tools =
      audience === 'all' ? (cached ?? []) : (cached ?? []).filter((tool) => isMcpToolVisibleTo(tool, audience))
    if (options.includeDisabled || tools.length === 0) return tools
    let server: McpServer | undefined
    try {
      server = this.getServerById(serverId)
    } catch {
      server = undefined
    }
    return server ? tools.filter((tool) => mcpToolService.resolveExternal(server, tool).enabled) : tools
  }

  /**
   * Fill an empty snapshot; list_changed keeps a populated one fresh, and failed reads back off.
   *
   * WARNING: Awaiting this method directly can block up to `MCP_CONNECT_TIMEOUT_FLOOR_MS` (3 min)
   * when an upstream server is cold or unreachable. Session/turn startup paths under `src/main/ai/`
   * must use `warmAgentMcpToolCatalogs(mcpIds, { timeoutMs })` and handle pending servers lazily
   * (enforced by Oxlint rule `mcp-warm/no-direct-warm-tools-cache`).
   */
  public async warmToolsCache(serverId: string): Promise<void> {
    const cached = application.get('CacheService').getShared(mcpToolsCacheKey(serverId)) as McpTool[] | undefined
    if (cached !== undefined && cached.length > 0) return
    if (application.get('CacheService').has(failedToolsBackoffKey(serverId))) {
      logger.debug('Skipping MCP tools warm during retry backoff', { serverId })
      return
    }
    let refresh = this.warmRefreshInFlight.get(serverId)
    if (!refresh) {
      refresh = this.getCurrentTools(serverId, { includeDisabled: true })
        .then(() => undefined)
        .catch((error) => {
          logger.warn('Failed to warm tools cache', { serverId, error })
        })
        .finally(() => {
          if (this.warmRefreshInFlight.get(serverId) === refresh) this.warmRefreshInFlight.delete(serverId)
        })
      this.warmRefreshInFlight.set(serverId, refresh)
    }
    await refresh
  }

  // Protocol freshness stays with the connection's SDK cache.
  public async listResources(serverId: string, signal?: AbortSignal, mount?: HostedMount): Promise<McpResource[]> {
    return this.runtimeService().listResources(serverId, 'use', signal, mount)
  }

  public async listResourceTemplates(serverId: string, signal?: AbortSignal, mount?: HostedMount) {
    return this.runtimeService().listResourceTemplates(serverId, 'use', signal, mount)
  }

  public async listPrompts(serverId: string, signal?: AbortSignal, mount?: HostedMount): Promise<McpPrompt[]> {
    return this.runtimeService().listPrompts(serverId, 'use', mount, signal)
  }

  public async listEvents(
    serverId: string,
    signal?: AbortSignal,
    mount?: HostedAgent
  ): Promise<Array<McpEventDescriptor & { desktopSupport: DesktopEventSupport }>> {
    const events = await this.runtimeService().listEvents(serverId, signal, mount)
    return events.map((event) => ({
      ...event,
      desktopSupport: classifyDesktopEventSupport(event)
    }))
  }

  public async refreshTools(serverId: string): Promise<void> {
    await this.getCurrentTools(serverId, { includeDisabled: true, cacheMode: 'refresh' })
  }

  public async getCurrentTools(serverId: string, options: CurrentToolsOptions = {}): Promise<McpTool[]> {
    return this.listToolsForServer(this.getServerById(serverId), options)
  }

  private async prewarmActiveServerTools(): Promise<void> {
    if (application.getExisting('VaultService')?.canAccessSecrets === false) return
    try {
      const { items: servers } = mcpServerService.list({ isActive: true })
      const configured = Number(process.env.CHERRY_MCP_PREWARM_CONCURRENCY)
      const concurrency =
        Number.isSafeInteger(configured) && configured > 0
          ? Math.min(configured, MAX_PREWARM_CONCURRENCY)
          : DEFAULT_PREWARM_CONCURRENCY

      // Claim a server before awaiting so a slow connection occupies only its own slot.
      let next = 0
      const worker = async () => {
        while (next < servers.length) {
          if (this.prewarmCancelled || this.isStopped || this.isDestroyed) return
          const server = servers[next++]
          if (isHostedMcpServer(server)) continue
          try {
            await this.listToolsForServer(server, { includeDisabled: true })
          } catch (error) {
            logger.warn('Failed to prewarm MCP tools catalog', {
              serverId: server.id,
              serverName: server.name,
              error
            })
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(concurrency, servers.length) }, worker))
    } catch (error) {
      logger.warn('Failed to load active MCP servers for tools prewarm', { error })
    }
  }
}
