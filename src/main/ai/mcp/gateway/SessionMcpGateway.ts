import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'

import type { CodemodeSandbox, CodemodeStoreWrites } from '@earendil-works/pi-codemode'
import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  createMcpHandler,
  type ElicitRequest,
  type ElicitResult,
  type InputRequiredResult,
  isInitializeRequest,
  isInputRequiredResult,
  isLegacyRequest,
  type McpHttpHandler,
  Server,
  type ServerContext,
  type Tool,
  WebStandardStreamableHTTPServerTransport
} from '@modelcontextprotocol/server'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { loggerService } from '@logger'
import { stableStringify } from '@main/ai/mcp/tasks/taskFormatting'
import { approveLocalLeasedMcpTool } from '@main/ai/toolApproval/mcpApproval'
import type { ToolGuardInteractionState } from '@main/ai/toolApproval/toolGuards'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import { clampSurrogateBoundary } from '@shared/utils/text'

import { applyCodemodeStoreWrites, type GatewayCodemodeExecutionHooks, runGatewayCodemode } from './gatewayCodemode'
import {
  annotateAlwaysLoadMeta,
  buildGatewayCodemodeInstructions,
  DEFAULT_META_TOOL_THRESHOLD,
  GATEWAY_CODEMODE_NAME,
  GATEWAY_TOOL_INVOKE_NAME,
  GATEWAY_TOOL_INVOKE_TOOL,
  GATEWAY_TOOL_SEARCH_NAME,
  GATEWAY_TOOL_SEARCH_TOOL,
  type GatewayClientCapabilityTier,
  getGatewayCodemodeTool,
  isAlwaysLoadTool,
  prefixElicitationMessage,
  searchGatewayTools
} from './metaTools'
import { computeGatewayWireToolNameBudget, GatewayToolNameMapper } from './toolNameMapper'
import type {
  GatewayCallContext,
  GatewayEvalContext,
  GatewayInstructionSection,
  GatewayToolDescriptor,
  GatewayToolDisplayInfo,
  SessionMcpCapabilityProvider
} from './types'
import { CHERRY_GATEWAY_SERVER_NAME } from './types'

const logger = loggerService.withContext('SessionMcpGateway')
const LIST_CHANGED_DEBOUNCE_MS = 120
const MAX_HTTP_SESSIONS_PER_LEASE = 16
const SESSION_IDLE_TIMEOUT_MS = 30 * 60_000
const SESSION_SWEEP_INTERVAL_MS = 60_000
const MAX_SECTION_INSTRUCTIONS_CHARS = 250
const MAX_TOTAL_INSTRUCTIONS_CHARS = 2000

function truncateInstructionText(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (collapsed.length <= maxChars) return collapsed
  return `${collapsed.slice(0, clampSurrogateBoundary(collapsed, Math.max(0, maxChars - 1))).trimEnd()}…`
}

function aggregateInstructionSections(sections: readonly GatewayInstructionSection[]): string | undefined {
  if (sections.length === 0) return undefined
  const sorted = [...sections].sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
  const seen = new Set<string>()
  const lines: string[] = []
  let total = 0
  for (const section of sorted) {
    const body = truncateInstructionText(section.text, MAX_SECTION_INSTRUCTIONS_CHARS)
    if (!body) continue
    const dedupeKey = `${section.label}\0${body}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const line = `[${section.label}] ${body}`
    const separator = lines.length > 0 ? 2 : 0
    if (total + separator + line.length > MAX_TOTAL_INSTRUCTIONS_CHARS) {
      const remaining = MAX_TOTAL_INSTRUCTIONS_CHARS - total - separator
      if (remaining > section.label.length + 12) {
        lines.push(truncateInstructionText(line, remaining))
      }
      break
    }
    lines.push(line)
    total += separator + line.length
  }
  return lines.length > 0 ? lines.join('\n\n') : undefined
}

interface LiveHttpSession {
  readonly id: string
  readonly server: Server
  readonly transport: WebStandardStreamableHTTPServerTransport
  lastActivityAt: number
  activeSseCount: number
  activeRequestCount: number
}

function computeToolsDigest(tools: readonly Tool[]): string {
  return createHash('sha256').update(stableStringify(tools)).digest('hex')
}

function isInitializeBody(body: unknown): boolean {
  return Array.isArray(body) ? body.some(isInitializeRequest) : isInitializeRequest(body)
}

function isSubscriptionsListenBody(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const msg = body as { method?: unknown; params?: { notifications?: { toolsListChanged?: unknown } } }
  if (msg.method !== 'subscriptions/listen') return false
  return msg.params?.notifications?.toolsListChanged === true
}

async function isModernSubscriptionRequest(request: Request, parsedBody?: unknown): Promise<boolean> {
  if (request.method !== 'POST') return false
  if (parsedBody !== undefined) return isSubscriptionsListenBody(parsedBody)
  if (request.headers.get('mcp-method') !== 'subscriptions/listen') return false
  const cloned = await request
    .clone()
    .json()
    .catch(() => undefined)
  return isSubscriptionsListenBody(cloned)
}

function isDiscoveryMethodBody(body: unknown): boolean {
  if (Array.isArray(body)) return body.some(isDiscoveryMethodBody)
  if (!body || typeof body !== 'object') return false
  const method = (body as { method?: unknown }).method
  return method === 'server/discover' || method === 'initialize'
}

async function isModernDiscoveryRequest(request: Request, parsedBody?: unknown): Promise<boolean> {
  if (request.method !== 'POST') return false
  if (parsedBody !== undefined) return isDiscoveryMethodBody(parsedBody)
  const headerMethod = request.headers.get('mcp-method')
  if (headerMethod) return headerMethod === 'server/discover' || headerMethod === 'initialize'
  const cloned = await request
    .clone()
    .json()
    .catch(() => undefined)
  return isDiscoveryMethodBody(cloned)
}

interface ModernRequestContext {
  readonly callerKey: string
  readonly includeInstructions: boolean
}

export interface SessionMcpGatewayConfig {
  readonly leaseId: string
  readonly sessionId: string
  readonly agentId: string
  readonly headless: boolean
  readonly signal: AbortSignal
  readonly turnSignal?: () => AbortSignal
  readonly permissionMode: () => AgentPermissionMode | undefined
  readonly providers: readonly SessionMcpCapabilityProvider[]
  readonly interaction?: () => ToolGuardInteractionState
  readonly disabledTools?: () => readonly string[]
  readonly presentApproval?: (
    request: Parameters<ReturnType<typeof application.get<'AgentSessionRuntimeService'>>['presentLocalToolApproval']>[1]
  ) => void
  readonly wireServerName?: string
  readonly capabilityTier?: GatewayClientCapabilityTier
  readonly metaToolThreshold?: number
  readonly codemodeIdleTimeoutMs?: number
  readonly codemodeMaxTotalTimeoutMs?: number
  readonly sessionIdleTimeoutMs?: number
  readonly sessionSweepIntervalMs?: number
}

/**
 * Stateful, single-entry Streamable HTTP MCP gateway for one local Agent session.
 * Aggregates multiple composable capability providers under `cherry_studio`, enforces one
 * unified `tools/call` approval gate, tracks active GET SSE and modern `subscriptions/listen`
 * subscribers, and pushes `notifications/tools/list_changed` when underlying catalogs change.
 */
export class SessionMcpGateway {
  private readonly mapper: GatewayToolNameMapper
  private readonly providers: readonly SessionMcpCapabilityProvider[]
  private readonly providerById = new Map<string, SessionMcpCapabilityProvider>()
  private readonly sessions = new Map<string, LiveHttpSession>()
  private readonly subscriptions: Array<() => void> = []
  private readonly lastDescriptorsByProvider = new Map<string, readonly GatewayToolDescriptor[]>()
  private readonly modernHandler: McpHttpHandler
  private readonly modernContextStorage = new AsyncLocalStorage<ModernRequestContext>()
  private readonly sessionKeyStorage = new AsyncLocalStorage<string>()
  private readonly activeSandboxes = new Set<CodemodeSandbox>()
  private readonly codemodeStores = new Map<string, Record<string, unknown>>()
  private readonly capabilityTier: GatewayClientCapabilityTier
  private readonly metaToolThreshold: number
  private onDemandActive = false
  private hasCollectedInstructions = false
  private lastInstructionSections: GatewayInstructionSection[] = []
  private turnAbort = new AbortController()
  private evalInFlight?: Promise<Tool[]>
  private evalDirty = false
  private pendingAdmissions = 0
  private activeSseSubscribers = 0
  private changeTimer?: NodeJS.Timeout
  private sweepTimer?: NodeJS.Timeout
  private lastPublishedToolsDigest?: string
  private disposed = false
  private disposeTask?: Promise<void>
  private lastMappedTools: Array<{ wireName: string; descriptor: GatewayToolDescriptor }> = []

  constructor(private readonly config: SessionMcpGatewayConfig) {
    this.mapper = new GatewayToolNameMapper(
      config.wireServerName ? computeGatewayWireToolNameBudget(config.wireServerName) : undefined
    )
    this.capabilityTier = config.capabilityTier ?? 'flat'
    this.metaToolThreshold = config.metaToolThreshold ?? DEFAULT_META_TOOL_THRESHOLD
    this.providers = config.providers
    this.modernHandler = createMcpHandler(
      () =>
        this.createProtocolServer({
          includeInstructions: this.modernContextStorage.getStore()?.includeInstructions ?? true
        }),
      { legacy: 'reject' }
    )
    for (const provider of this.providers) {
      this.providerById.set(provider.id, provider)
      if (provider.subscribeChanges) {
        const unsub = provider.subscribeChanges(() => this.scheduleToolsChanged())
        this.subscriptions.push(unsub)
      }
    }
    const runtime = application.getExisting('AgentSessionRuntimeService')
    if (runtime) {
      const rotateTurn = () => {
        this.turnAbort.abort()
        this.turnAbort = new AbortController()
      }
      if (typeof runtime.onTurnTerminal === 'function') {
        const sub = runtime.onTurnTerminal((event) => {
          if (event.sessionId === this.config.sessionId && event.boundary !== 'row-roll') rotateTurn()
        })
        this.subscriptions.push(() => sub.dispose())
      }
      if (typeof runtime.onRuntimeIdle === 'function') {
        const sub = runtime.onRuntimeIdle((event) => {
          if (event.sessionId === this.config.sessionId && !runtime.getLiveAssistantMessageId(this.config.sessionId)) {
            rotateTurn()
          }
        })
        this.subscriptions.push(() => sub.dispose())
      }
    }
  }

  private evalContext(): GatewayEvalContext {
    const disabled = this.config.disabledTools
      ? this.config.disabledTools()
      : (agentService.getAgent(this.config.agentId)?.disabledTools ?? [])
    return {
      sessionId: this.config.sessionId,
      agentId: this.config.agentId,
      headless: this.config.headless,
      disabledTools: disabled
    }
  }

  private resolveInteraction(): ToolGuardInteractionState {
    if (this.config.interaction) return this.config.interaction()
    const runtime = application.getExisting('AgentSessionRuntimeService')
    if (!runtime) {
      return { currentTurn: 'none', userResponse: 'unavailable' }
    }
    return runtime.getInteractionState(this.config.sessionId)
  }

  private emitApproval(
    request: Parameters<ReturnType<typeof application.get<'AgentSessionRuntimeService'>>['presentLocalToolApproval']>[1]
  ): void {
    if (this.config.presentApproval) {
      this.config.presentApproval(request)
      return
    }
    const runtime = application.getExisting('AgentSessionRuntimeService')
    if (!runtime || typeof runtime.presentLocalToolApproval !== 'function') {
      throw new Error('Local tool approval UI is unavailable')
    }
    runtime.presentLocalToolApproval(this.config.sessionId, request)
  }

  private evaluateTools(): Promise<Tool[]> {
    if (this.evalInFlight) {
      this.evalDirty = true
      return this.evalInFlight
    }
    const taskRef: { current?: Promise<Tool[]> } = {}
    const run = async (): Promise<Tool[]> => {
      try {
        let latest: Tool[] = await this.buildExposedTools()
        do {
          this.evalDirty = false
          const ctx = this.evalContext()
          const results = await Promise.all(
            this.providers.map(async (provider) => {
              try {
                const descriptors = await provider.listTools(ctx)
                return { providerId: provider.id, descriptors, failed: false as const }
              } catch (error) {
                logger.warn('Session MCP provider listTools failed', {
                  leaseId: this.config.leaseId,
                  providerId: provider.id,
                  error
                })
                return {
                  providerId: provider.id,
                  descriptors: this.lastDescriptorsByProvider.get(provider.id) ?? [],
                  failed: true as const
                }
              }
            })
          )
          const flattened: GatewayToolDescriptor[] = []
          for (const result of results) {
            if (!result.failed) {
              this.lastDescriptorsByProvider.set(result.providerId, result.descriptors)
            }
            flattened.push(...result.descriptors)
          }
          const mapped = this.mapper.rebuild(flattened)
          this.lastMappedTools = mapped
          if (this.capabilityTier === 'on-demand' && mapped.length > this.metaToolThreshold) {
            this.onDemandActive = true
          }
          latest = await this.buildExposedTools()
        } while (this.evalDirty && !this.disposed)
        return latest
      } finally {
        if (this.evalInFlight === taskRef.current) this.evalInFlight = undefined
      }
    }
    const task = run()
    taskRef.current = task
    this.evalInFlight = task
    return task
  }

  private async buildExposedTools(): Promise<Tool[]> {
    const annotated = this.lastMappedTools.map(({ wireName, descriptor }) =>
      annotateAlwaysLoadMeta(descriptor, { ...descriptor.tool, name: wireName })
    )
    if (!this.onDemandActive) return annotated
    const codemodeTool = await getGatewayCodemodeTool()
    return [...annotated.filter(isAlwaysLoadTool), GATEWAY_TOOL_SEARCH_TOOL, GATEWAY_TOOL_INVOKE_TOOL, codemodeTool]
  }

  private updateCodemodeStore(storeKey: string, writes: CodemodeStoreWrites): void {
    const next = applyCodemodeStoreWrites(this.codemodeStores.get(storeKey), writes)
    this.codemodeStores.delete(storeKey)
    this.codemodeStores.set(storeKey, next)
    while (this.codemodeStores.size > MAX_HTTP_SESSIONS_PER_LEASE * 2) {
      const oldest = this.codemodeStores.keys().next().value
      if (oldest === undefined) break
      this.codemodeStores.delete(oldest)
    }
  }

  async listApprovedToolNames(): Promise<readonly string[]> {
    const tools = await this.evaluateTools()
    if (this.lastPublishedToolsDigest === undefined) {
      this.lastPublishedToolsDigest = computeToolsDigest(tools)
    }
    return tools.map((tool) => tool.name)
  }

  resolveToolDisplayInfo(wireName: string): GatewayToolDisplayInfo | undefined {
    return this.mapper.resolveDisplayInfo(wireName)
  }

  hasActiveSseSubscriber(): boolean {
    return this.activeSseSubscribers > 0
  }

  private scheduleToolsChanged(): void {
    if (this.disposed || this.changeTimer) return
    this.changeTimer = setTimeout(() => {
      this.changeTimer = undefined
      void this.notifyToolsChanged()
    }, LIST_CHANGED_DEBOUNCE_MS)
    this.changeTimer.unref?.()
  }

  async updateSelectedKnowledgeBaseIds(ids: readonly string[]): Promise<void> {
    if (this.disposed) return
    let changed = false
    for (const provider of this.providers) {
      const candidate = provider as { setSelectedKnowledgeBaseIds?: (next: readonly string[]) => boolean }
      if (typeof candidate.setSelectedKnowledgeBaseIds === 'function' && candidate.setSelectedKnowledgeBaseIds(ids)) {
        changed = true
      }
    }
    if (changed) await this.notifyToolsChanged()
  }

  async notifyToolsChanged(): Promise<void> {
    if (this.disposed) return
    const tools = await this.evaluateTools()
    const nextDigest = computeToolsDigest(tools)
    if (this.lastPublishedToolsDigest !== undefined && nextDigest === this.lastPublishedToolsDigest) {
      return
    }
    this.lastPublishedToolsDigest = nextDigest
    try {
      this.modernHandler.notify.toolsChanged()
    } catch (error) {
      logger.debug('Failed to notify modern tools/list_changed', {
        leaseId: this.config.leaseId,
        error
      })
    }
    const live = [...this.sessions.values()]
    await Promise.allSettled(
      live.map(async (session) => {
        try {
          await session.server.sendToolListChanged()
        } catch (error) {
          logger.debug('Failed to send tools/list_changed', {
            leaseId: this.config.leaseId,
            mcpSessionId: session.id,
            error
          })
        }
      })
    )
  }

  private async collectInstructionSections(): Promise<GatewayInstructionSection[]> {
    const ctx = this.evalContext()
    const collected: GatewayInstructionSection[] = []
    await Promise.all(
      this.providers.map(async (provider) => {
        if (!provider.getInstructions) return
        try {
          const sections = await provider.getInstructions(ctx)
          if (sections?.length) collected.push(...sections)
        } catch (error) {
          logger.debug('Session MCP provider getInstructions failed', {
            leaseId: this.config.leaseId,
            providerId: provider.id,
            error
          })
        }
      })
    )
    this.lastInstructionSections = collected
    this.hasCollectedInstructions = true
    return collected
  }

  private async collectInstructions(): Promise<string | undefined> {
    const collected = await this.collectInstructionSections()
    const aggregated = aggregateInstructionSections(collected)
    if (this.capabilityTier === 'on-demand') {
      await this.evaluateTools()
      if (this.onDemandActive) {
        const codemodeDirectory = await buildGatewayCodemodeInstructions(this.lastMappedTools, collected)
        if (codemodeDirectory) {
          return aggregated ? `${aggregated}\n\n${codemodeDirectory}` : codemodeDirectory
        }
      }
    }
    return aggregated
  }

  private async createProtocolServer(options?: { readonly includeInstructions?: boolean }): Promise<Server> {
    const instructions = options?.includeInstructions === false ? undefined : await this.collectInstructions()
    const server = new Server(
      { name: CHERRY_GATEWAY_SERVER_NAME, version: '1.0.0' },
      {
        capabilities: { tools: { listChanged: true } },
        ...(instructions ? { instructions } : {})
      }
    )

    server.setRequestHandler('tools/list', async () => {
      const tools = await this.evaluateTools()
      // Only seed digest on first read; never clobber an active change awaiting notifyToolsChanged().
      if (this.lastPublishedToolsDigest === undefined) {
        this.lastPublishedToolsDigest = computeToolsDigest(tools)
      }
      return { tools }
    })

    server.setRequestHandler('tools/call', async (request, ctx): Promise<CallToolResult | InputRequiredResult> => {
      const requestedName = typeof request.params?.name === 'string' ? request.params.name : ''
      const rawArgs = request.params?.arguments
      const args =
        rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}

      let evaluatedInCall = false
      if (
        (requestedName === GATEWAY_TOOL_SEARCH_NAME ||
          requestedName === GATEWAY_TOOL_INVOKE_NAME ||
          requestedName === GATEWAY_CODEMODE_NAME) &&
        !this.onDemandActive &&
        this.capabilityTier === 'on-demand'
      ) {
        await this.evaluateTools()
        evaluatedInCall = true
      }

      if (this.onDemandActive && requestedName === GATEWAY_TOOL_SEARCH_NAME) {
        if (!evaluatedInCall) await this.evaluateTools()
        const result = await searchGatewayTools(this.lastMappedTools, {
          query: typeof args.query === 'string' ? args.query : undefined,
          server: typeof args.server === 'string' ? args.server : undefined,
          namespace: typeof args.namespace === 'string' ? args.namespace : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
          includeSchema: args.includeSchema === true
        })
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
        }
      }

      if (this.onDemandActive && requestedName === GATEWAY_CODEMODE_NAME) {
        const code = typeof args.code === 'string' ? args.code : ''
        if (!code.trim()) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'codemode requires a non-empty `code` string.' }]
          }
        }
        if (!evaluatedInCall) await this.evaluateTools()
        if (!this.hasCollectedInstructions) await this.collectInstructionSections()
        const storeKey =
          this.sessionKeyStorage.getStore() ?? this.modernContextStorage.getStore()?.callerKey ?? '__lease__'
        const scriptSignals = [this.config.signal, ctx.mcpReq.signal, this.turnAbort.signal]
        if (this.config.turnSignal) scriptSignals.push(this.config.turnSignal())
        const scriptSignal = AbortSignal.any(scriptSignals)
        return runGatewayCodemode({
          code,
          mappedTools: this.lastMappedTools,
          instructionSections: this.lastInstructionSections,
          signal: scriptSignal,
          store: this.codemodeStores.get(storeKey),
          onStoreWrites: (writes) => this.updateCodemodeStore(storeKey, writes),
          idleTimeoutMs: this.config.codemodeIdleTimeoutMs,
          maxTotalTimeoutMs: this.config.codemodeMaxTotalTimeoutMs,
          registerSandbox: (sandbox) => {
            this.activeSandboxes.add(sandbox)
            return () => {
              this.activeSandboxes.delete(sandbox)
            }
          },
          executeTool: (entry, toolArgs, hooks) =>
            this.executeMappedTool(
              server,
              entry.wireName,
              entry.descriptor,
              toolArgs,
              request.params._meta?.progressToken,
              ctx,
              hooks
            )
        })
      }

      if (this.onDemandActive && requestedName === GATEWAY_TOOL_INVOKE_NAME) {
        const targetName = typeof args.name === 'string' ? args.name.trim() : ''
        if (!targetName) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'tool_invoke requires a non-empty `name` string.' }]
          }
        }
        const rawInvokeArgs = args.arguments !== undefined ? args.arguments : args.params
        if (
          rawInvokeArgs !== undefined &&
          (typeof rawInvokeArgs !== 'object' || rawInvokeArgs === null || Array.isArray(rawInvokeArgs))
        ) {
          return {
            isError: true,
            content: [{ type: 'text', text: 'tool_invoke `arguments` must be a JSON object.' }]
          }
        }
        const invokeArgs = (rawInvokeArgs as Record<string, unknown> | undefined) ?? {}
        let resolvedWire = targetName
        let descriptor = this.mapper.getByWireName(targetName)
        if (!descriptor) {
          const byCanonical = this.mapper.getWireName(targetName)
          if (byCanonical) {
            resolvedWire = byCanonical
            descriptor = this.mapper.getByWireName(byCanonical)
          }
        }
        if (!descriptor) {
          await this.evaluateTools()
          descriptor = this.mapper.getByWireName(targetName)
          if (!descriptor) {
            const byCanonical = this.mapper.getWireName(targetName)
            if (byCanonical) {
              resolvedWire = byCanonical
              descriptor = this.mapper.getByWireName(byCanonical)
            }
          }
        }
        if (!descriptor) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown gateway tool: ${targetName}` }]
          }
        }
        return this.executeMappedTool(
          server,
          resolvedWire,
          descriptor,
          invokeArgs,
          request.params._meta?.progressToken,
          ctx
        )
      }

      let descriptor = this.mapper.getByWireName(requestedName)
      if (!descriptor) {
        // Refresh once in case a catalog update raced with the client's call.
        await this.evaluateTools()
        descriptor = this.mapper.getByWireName(requestedName)
      }
      if (!descriptor) {
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown gateway tool: ${requestedName}` }]
        }
      }
      return this.executeMappedTool(server, requestedName, descriptor, args, request.params._meta?.progressToken, ctx)
    })

    return server
  }

  private async executeMappedTool(
    server: Server,
    wireName: string,
    descriptor: GatewayToolDescriptor,
    args: Record<string, unknown>,
    progressToken: string | number | undefined,
    ctx: ServerContext,
    hooks?: GatewayCodemodeExecutionHooks
  ): Promise<CallToolResult | InputRequiredResult> {
    const provider = this.providerById.get(descriptor.providerId)
    if (!provider) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Capability provider unavailable: ${descriptor.providerId}` }]
      }
    }

    const callTurnSignal = this.turnAbort.signal
    const evalCtx = this.evalContext()
    const prepared = provider.prepareCall?.(descriptor, args, evalCtx)
    if (prepared && 'error' in prepared) {
      return {
        isError: true,
        content: [{ type: 'text', text: prepared.error }]
      }
    }
    const requestSignals = [this.config.signal, ctx.mcpReq.signal, callTurnSignal]
    if (this.config.turnSignal) requestSignals.push(this.config.turnSignal())
    if (prepared?.bindingSignal) requestSignals.push(prepared.bindingSignal)
    if (hooks?.signal) requestSignals.push(hooks.signal)
    const signal = AbortSignal.any(requestSignals)

    // Skills provider targets are always read-only; run through unified approval gate for live disabledTools/mode.
    hooks?.onWaitStart()
    try {
      await approveLocalLeasedMcpTool(this.config.sessionId, descriptor.target, descriptor.rawToolName, args, signal, {
        headless: this.config.headless,
        mode: this.config.permissionMode,
        interaction: () => this.resolveInteraction(),
        disabled: () =>
          this.config.disabledTools
            ? this.config.disabledTools()
            : agentService.getAgent(this.config.agentId)?.disabledTools,
        emit: (approvalRequest) => this.emitApproval(approvalRequest),
        verifyBinding: prepared?.verifyBinding,
        displayInfo: this.resolveToolDisplayInfo(wireName)
      })
      signal.throwIfAborted()
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }]
      }
    } finally {
      hooks?.onWaitEnd()
    }

    const onProgress =
      progressToken === undefined && !hooks
        ? undefined
        : (progress: { progress: number; total?: number; message?: string }) => {
            hooks?.onActivity()
            if (progressToken === undefined) return
            ctx.mcpReq
              .notify({ method: 'notifications/progress', params: { ...progress, progressToken } })
              .catch((error) => logger.debug('Gateway progress notification dropped', { error }))
          }

    const rawElicitCaps = server.getClientCapabilities?.()?.elicitation
    const elicitForm = Boolean(
      rawElicitCaps && typeof rawElicitCaps === 'object' && 'form' in rawElicitCaps && rawElicitCaps.form
    )
    const elicitUrl = Boolean(
      rawElicitCaps && typeof rawElicitCaps === 'object' && 'url' in rawElicitCaps && rawElicitCaps.url
    )
    const elicitCapabilities =
      elicitForm || elicitUrl
        ? {
            ...(elicitForm ? { form: {} } : {}),
            ...(elicitUrl ? { url: {} } : {})
          }
        : undefined
    const elicitInput = elicitCapabilities
      ? async (serverName: string, req: ElicitRequest, elicitSignal: AbortSignal): Promise<ElicitResult> => {
          const reqMode = req.params.mode === 'url' ? 'url' : 'form'
          if ((reqMode === 'url' && !elicitCapabilities.url) || (reqMode === 'form' && !elicitCapabilities.form)) {
            return { action: 'decline' }
          }
          const prefixedParams = {
            ...req.params,
            message: prefixElicitationMessage(serverName, req.params.message)
          }
          hooks?.onWaitStart()
          try {
            return await server.elicitInput(prefixedParams, {
              signal: elicitSignal,
              relatedRequestId: ctx.mcpReq.id
            })
          } finally {
            hooks?.onWaitEnd()
          }
        }
      : undefined

    const envelopeCaps = ctx.mcpReq.envelope?.[CLIENT_CAPABILITIES_META_KEY] as Record<string, unknown> | undefined
    const inputResponses =
      ctx.mcpReq.inputResponses && typeof ctx.mcpReq.inputResponses === 'object' ? ctx.mcpReq.inputResponses : undefined
    const requestState = ctx.mcpReq.requestState?.()

    const onExternalWait = hooks
      ? () => {
          hooks.onWaitStart()
          let resumed = false
          return () => {
            if (resumed) return
            resumed = true
            hooks.onWaitEnd()
          }
        }
      : undefined

    const modernCallerKey = this.modernContextStorage.getStore()?.callerKey
    const callCtx: GatewayCallContext = {
      ...evalCtx,
      signal,
      interaction: () => this.resolveInteraction(),
      permissionMode: this.config.permissionMode,
      onProgress,
      ...(prepared?.binding !== undefined ? { binding: prepared.binding } : {}),
      ...(elicitInput ? { elicitInput } : {}),
      ...(elicitCapabilities ? { elicitCapabilities } : {}),
      ...(inputResponses !== undefined ? { inputResponses } : {}),
      ...(typeof requestState === 'string' ? { requestState } : {}),
      ...(envelopeCaps ? { clientCapabilities: envelopeCaps } : {}),
      ...(modernCallerKey ? { callerKey: modernCallerKey } : {}),
      ...(onExternalWait ? { onExternalWait } : {})
    }
    try {
      const result = await provider.callTool(descriptor, args, callCtx)
      if (isInputRequiredResult(result)) return result
      return result
    } catch (error) {
      return {
        isError: true,
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }]
      }
    }
  }

  private ensureSweeping(): void {
    if (this.disposed || this.sweepTimer) return
    const intervalMs = this.config.sessionSweepIntervalMs ?? SESSION_SWEEP_INTERVAL_MS
    this.sweepTimer = setInterval(() => void this.sweepIdleSessions(), intervalMs)
    this.sweepTimer.unref?.()
  }

  private async sweepIdleSessions(): Promise<void> {
    const deadline = Date.now() - (this.config.sessionIdleTimeoutMs ?? SESSION_IDLE_TIMEOUT_MS)
    const expired = [...this.sessions.values()].filter(
      (session) => session.activeSseCount === 0 && session.activeRequestCount === 0 && session.lastActivityAt < deadline
    )
    for (const session of expired) {
      this.sessions.delete(session.id)
      this.codemodeStores.delete(session.id)
    }
    await Promise.allSettled(expired.map((session) => session.server.close()))
    if (this.sessions.size === 0 && this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = undefined
    }
  }

  private evictIdleSessionsForAdmission(): void {
    const deadline = Date.now() - (this.config.sessionIdleTimeoutMs ?? SESSION_IDLE_TIMEOUT_MS)
    for (const [id, session] of this.sessions) {
      if (session.activeSseCount === 0 && session.activeRequestCount === 0 && session.lastActivityAt < deadline) {
        this.sessions.delete(id)
        this.codemodeStores.delete(id)
        void session.server.close().catch(() => {})
      }
    }
    while (this.sessions.size + this.pendingAdmissions >= MAX_HTTP_SESSIONS_PER_LEASE) {
      let oldestIdle: LiveHttpSession | undefined
      for (const session of this.sessions.values()) {
        if (session.activeSseCount !== 0 || session.activeRequestCount !== 0) continue
        if (!oldestIdle || session.lastActivityAt < oldestIdle.lastActivityAt) {
          oldestIdle = session
        }
      }
      if (!oldestIdle) break
      this.sessions.delete(oldestIdle.id)
      this.codemodeStores.delete(oldestIdle.id)
      void oldestIdle.server.close().catch(() => {})
    }
  }

  private trackInFlightRequestResponse(session: LiveHttpSession, response: Response): Response {
    const contentType = response.headers.get('content-type') ?? ''
    if (!response.body || !contentType.includes('text/event-stream')) {
      session.activeRequestCount = Math.max(0, session.activeRequestCount - 1)
      session.lastActivityAt = Date.now()
      return response
    }
    let released = false
    const release = () => {
      if (released) return
      released = true
      session.activeRequestCount = Math.max(0, session.activeRequestCount - 1)
      session.lastActivityAt = Date.now()
    }
    const reader = response.body.getReader()
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const pump = async () => {
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              controller.enqueue(value)
            }
            try {
              controller.close()
            } catch {
              // Already closed.
            }
          } catch (error) {
            try {
              controller.error(error)
            } catch {
              // Already closed.
            }
          } finally {
            release()
          }
        }
        void pump()
      },
      cancel: async (reason) => {
        release()
        await reader.cancel(reason).catch(() => {})
      }
    })
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    })
  }

  private trackSseResponse(
    request: Request,
    response: Response,
    options: { allowPostSubscription?: boolean; session?: LiveHttpSession } = {}
  ): Response {
    if (!response.body) return response
    if (request.method !== 'GET' && !options.allowPostSubscription) return response
    const contentType = response.headers.get('content-type') ?? ''
    if (!contentType.includes('text/event-stream')) return response

    if (request.signal.aborted) {
      void response.body.cancel().catch(() => {})
      return new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers })
    }

    this.activeSseSubscribers += 1
    if (options.session) options.session.activeSseCount += 1
    let decremented = false
    const release = () => {
      if (decremented) return
      decremented = true
      this.activeSseSubscribers = Math.max(0, this.activeSseSubscribers - 1)
      if (options.session) {
        options.session.activeSseCount = Math.max(0, options.session.activeSseCount - 1)
        options.session.lastActivityAt = Date.now()
      }
    }

    const reader = response.body.getReader()
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const onAbort = () => {
          release()
          void reader.cancel().catch(() => {})
          try {
            controller.close()
          } catch {
            // Stream already closed.
          }
        }
        if (request.signal.aborted) {
          onAbort()
          return
        }
        request.signal.addEventListener('abort', onAbort, { once: true })
        const pump = async () => {
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              controller.enqueue(value)
            }
            try {
              controller.close()
            } catch {
              // Already closed.
            }
          } catch (error) {
            try {
              controller.error(error)
            } catch {
              // Already closed.
            }
          } finally {
            request.signal.removeEventListener('abort', onAbort)
            release()
          }
        }
        void pump()
      },
      cancel: async (reason) => {
        release()
        await reader.cancel(reason).catch(() => {})
      }
    })

    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers
    })
  }

  async handleRequest(request: Request, parsedBody?: unknown): Promise<Response> {
    if (this.disposed) {
      return Response.json({ error: 'Session MCP gateway lease is closed' }, { status: 410 })
    }

    const mcpSessionId = request.headers.get('mcp-session-id')
    if (!mcpSessionId && !(await isLegacyRequest(request, parsedBody))) {
      const isModernSubscription = await isModernSubscriptionRequest(request, parsedBody)
      const includeInstructions = await isModernDiscoveryRequest(request, parsedBody)
      if (this.disposed) {
        return Response.json({ error: 'Session MCP gateway lease is closed' }, { status: 410 })
      }
      // Each lease requires a unique per-session Bearer token, so hashing auth + session isolates continuation state per caller.
      const callerKey = createHash('sha256')
        .update(`${request.headers.get('authorization') ?? ''}\0${request.headers.get('mcp-session-id') ?? ''}`)
        .digest('hex')
      const response = await this.modernContextStorage.run({ callerKey, includeInstructions }, () =>
        this.modernHandler.fetch(request, parsedBody !== undefined ? { parsedBody } : undefined)
      )
      return isModernSubscription ? this.trackSseResponse(request, response, { allowPostSubscription: true }) : response
    }
    if (mcpSessionId) {
      const existing = this.sessions.get(mcpSessionId)
      if (!existing) {
        return Response.json({ error: 'MCP session not found' }, { status: 404 })
      }
      existing.lastActivityAt = Date.now()
      if (request.method === 'GET') {
        const response = await existing.transport.handleRequest(request, {
          ...(parsedBody !== undefined ? { parsedBody } : {})
        })
        return this.trackSseResponse(request, response, { session: existing })
      }
      existing.activeRequestCount += 1
      try {
        const response = await this.sessionKeyStorage.run(mcpSessionId, () =>
          existing.transport.handleRequest(request, {
            ...(parsedBody !== undefined ? { parsedBody } : {})
          })
        )
        return this.trackInFlightRequestResponse(existing, response)
      } catch (error) {
        existing.activeRequestCount = Math.max(0, existing.activeRequestCount - 1)
        existing.lastActivityAt = Date.now()
        throw error
      }
    }

    if (request.method !== 'POST') {
      return Response.json({ error: 'Missing Mcp-Session-Id header' }, { status: 400 })
    }

    let effectiveBody = parsedBody
    if (effectiveBody === undefined) {
      let rawText: string
      try {
        rawText = await request.clone().text()
      } catch {
        return Response.json(
          { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null },
          { status: 400 }
        )
      }
      if (!rawText.trim()) {
        return Response.json(
          { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null },
          { status: 400 }
        )
      }
      try {
        effectiveBody = JSON.parse(rawText)
      } catch {
        return Response.json(
          { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null },
          { status: 400 }
        )
      }
    }
    if (this.disposed) {
      return Response.json({ error: 'Session MCP gateway lease is closed' }, { status: 410 })
    }
    if (!isInitializeBody(effectiveBody)) {
      return Response.json(
        { jsonrpc: '2.0', error: { code: -32000, message: 'Bad Request: Server not initialized' }, id: null },
        { status: 400 }
      )
    }

    this.evictIdleSessionsForAdmission()
    if (this.sessions.size + this.pendingAdmissions >= MAX_HTTP_SESSIONS_PER_LEASE) {
      return Response.json({ error: 'Too many HTTP sessions for this gateway lease' }, { status: 429 })
    }
    this.pendingAdmissions += 1

    let registeredId: string | undefined
    let server: Server | undefined
    try {
      server = await this.createProtocolServer()
      if (this.disposed) {
        await server.close().catch(() => {})
        return Response.json({ error: 'Session MCP gateway lease is closed' }, { status: 410 })
      }
      const createdServer = server
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: false,
        onsessioninitialized: (id) => {
          registeredId = id
          const session: LiveHttpSession = {
            id,
            server: createdServer,
            transport,
            lastActivityAt: Date.now(),
            activeSseCount: 0,
            activeRequestCount: 0
          }
          const send = transport.send.bind(transport)
          transport.send = async (message, options) => {
            session.lastActivityAt = Date.now()
            return send(message, options)
          }
          this.sessions.set(id, session)
          this.ensureSweeping()
        },
        onsessionclosed: (id) => {
          this.sessions.delete(id)
          this.codemodeStores.delete(id)
        }
      })

      await createdServer.connect(transport)
      const response = await transport.handleRequest(request, { parsedBody: effectiveBody })
      if (!registeredId) {
        await createdServer.close().catch(() => {})
      } else if (this.disposed) {
        const created = this.sessions.get(registeredId)
        this.sessions.delete(registeredId)
        await created?.server.close().catch(() => {})
      }
      return response
    } catch (error) {
      if (!registeredId) {
        await server?.close().catch(() => {})
      } else if (this.disposed) {
        const created = this.sessions.get(registeredId)
        this.sessions.delete(registeredId)
        await created?.server.close().catch(() => {})
      }
      throw error
    } finally {
      this.pendingAdmissions -= 1
    }
  }

  getMappedToolCount(): number {
    return this.lastMappedTools.length
  }

  dispose(): Promise<void> {
    if (this.disposeTask) return this.disposeTask
    this.disposed = true
    this.turnAbort.abort()
    if (this.changeTimer) {
      clearTimeout(this.changeTimer)
      this.changeTimer = undefined
    }
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = undefined
    }
    for (const unsub of this.subscriptions.splice(0)) {
      try {
        unsub()
      } catch {
        // Ignore listener teardown errors.
      }
    }
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    this.codemodeStores.clear()
    const sandboxes = [...this.activeSandboxes]
    this.activeSandboxes.clear()
    this.disposeTask = Promise.allSettled([
      ...sandboxes.map((sandbox) => sandbox.close()),
      this.modernHandler.close(),
      ...sessions.map((session) => session.server.close()),
      ...this.providers.map((provider) => provider.dispose?.())
    ]).then(() => undefined)
    return this.disposeTask
  }
}
