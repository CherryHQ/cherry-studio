import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type { DynamicToolUIPart } from 'ai'

import { runtimeId } from '@cherrystudio/agent-runtime'
import {
  CodexRestoreError,
  CodexThreadReloadRequired,
  CodexSession,
  type CodexSessionEvent,
  type CodexSubagentStatus,
  type CodexThreadRestore
} from '@cherrystudio/agent-runtime-codex'
import { codexCli } from '@cherrystudio/agent-runtime-codex/cli'
import { projectCodexToolCall } from '@cherrystudio/agent-runtime-codex/tools'
import { selectedPermissionMode } from '@cherrystudio/agent-runtime/cli'
import {
  getCanonicalToolDisplayTitle,
  patchCanonicalTerminalDelta,
  stripCanonicalToolOutput,
  type CanonicalToolCall,
  type ToolTerminalDelta
} from '@cherrystudio/agent-runtime/tools'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { TASK_RUN_RESULT_JSON_SCHEMA } from '@main/ai/agents/taskRunResult'
import { resolveGatewayCapabilityTier } from '@main/ai/mcp/gateway/metaTools'
import { CHERRY_GATEWAY_SERVER_NAME } from '@main/ai/mcp/gateway/types'
import type { AttachedLocalSkillDescriptor } from '@main/ai/mcp/servers/localAgentSkillsServer'
import {
  AGENT_PROXY_BYPASS_KEYS,
  AGENT_PROXY_ENDPOINT_KEYS,
  getActiveAgentProxyValues,
  mergeAgentLoopbackProxyBypass
} from '@main/services/proxy/agentProxyEnvironment'
import { getProxyEnvironment } from '@main/services/proxy/proxyEnv'
import { projectBuiltinToolCall } from '@main/utils/builtinToolAdapter'
import type { AgentSessionBackgroundTask } from '@shared/ai/agentSessionBackgroundTasks'
import type { AgentGoalStatus } from '@shared/ai/agentSessionGoal'
import type { LocalAgentRuntime, LocalAgentSessionInfo } from '@shared/ai/localAgent'
import { LocalAgentTurnUsageSchema } from '@shared/ai/localAgentUsage'
import { NativeQuestionReplySchema } from '@shared/ai/nativeInteraction'
import { buildCherryProviderMetadata, type AgentTaskEventPartData } from '@shared/data/types/uiParts'
import { clampSurrogateBoundary } from '@shared/utils/text'

import type { LocalAgentProfileSignatures, LocalLaunchTarget } from '../../agentSession/localContext'
import { CODEX_PROVIDER } from '../cli/launchBinding'
import { desktopRuntimePool } from '../desktopRuntimePool'
import { LocalAgentSessionRestoreError } from '../LocalAgentSessionRestoreError'
import { LocalConnection, type LocalSource } from '../LocalConnection'
import { localContent } from '../localContent'
import {
  IDENTITY_RESYNC_SENTINEL,
  isHostBrowserControlAllowed,
  isHostBrowserControlReadOnly
} from '../LocalSessionCapabilityHost'
import { buildStdioHttpMcpShimConfig } from '../stdioHttpMcpShim'
import type { AgentRuntimeUserInput, AgentRuntimeInput, AgentRuntimeConnectInput, RuntimeSlashCommand } from '../types'
import { resolveCodexLaunch } from './codexLaunch'
import { codexProcessHost } from './processHost'

const gatewayTokenEnv = 'CHERRY_MCP_GATEWAY_TOKEN'
const STDIO_SHIM_TOKEN_ENV = 'CHERRY_MCP_TOKEN'
const PROXY_ALL_NORMALIZED_KEYS = new Set(
  [...AGENT_PROXY_ENDPOINT_KEYS, ...AGENT_PROXY_BYPASS_KEYS].map((k) => k.toLowerCase())
)

function collectProcessProxyEnv(platform: NodeJS.Platform): Record<string, string> {
  if (platform !== 'win32') return getProxyEnvironment()
  const collected: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string' && value.trim() !== '' && PROXY_ALL_NORMALIZED_KEYS.has(key.toLowerCase())) {
      collected[key] = value
    }
  }
  return collected
}

export function prepareCodexGatewayProxy(
  launchEnv: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform
): { env: Record<string, string>; useStdioFallback: boolean } {
  const processProxyEnv = collectProcessProxyEnv(platform)
  const launchNormalizedKeys =
    platform === 'win32' ? new Set(Object.keys(launchEnv).map((key) => key.toLowerCase())) : undefined

  // Explicit keys in launchEnv (including empty-string clears like ALL_PROXY: '') take precedence.
  const effectiveEnv: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(processProxyEnv)) {
    const overridden =
      platform === 'win32' ? launchNormalizedKeys!.has(key.toLowerCase()) : Object.hasOwn(launchEnv, key)
    if (!overridden) effectiveEnv[key] = value
  }
  for (const [key, value] of Object.entries(launchEnv)) {
    effectiveEnv[key] = value
  }

  const hasAnyProxy = getActiveAgentProxyValues(effectiveEnv, AGENT_PROXY_ENDPOINT_KEYS, { platform }).length > 0
  const socksProxies = getActiveAgentProxyValues(effectiveEnv, ['SOCKS_PROXY', 'socks_proxy'], { platform })
  const allProxies = getActiveAgentProxyValues(effectiveEnv, ['ALL_PROXY', 'all_proxy'], { platform })
  const httpProxies = getActiveAgentProxyValues(effectiveEnv, ['HTTP_PROXY', 'http_proxy'], { platform })
  // Cherry's buildNodeProxyEnvironment sets ALL_PROXY alongside HTTP_PROXY for plain HTTP proxies.
  // Only fall back to the proxy-cleared stdio shim for SOCKS proxies or bare ALL_PROXY without HTTP_PROXY.
  const useStdioFallback =
    socksProxies.length > 0 ||
    allProxies.some((value) => /^socks/i.test(value.trim())) ||
    (allProxies.length > 0 && httpProxies.length === 0)

  const env: Record<string, string> = { ...launchEnv }
  if (hasAnyProxy) {
    const merged = mergeAgentLoopbackProxyBypass(effectiveEnv, { platform })
    if (typeof merged.NO_PROXY === 'string') env.NO_PROXY = merged.NO_PROXY
    if (typeof merged.no_proxy === 'string') env.no_proxy = merged.no_proxy
  }
  return { env, useStdioFallback }
}

function buildCodexStdioShimConfig(url: string, token: string | undefined, approvedTools: readonly string[]) {
  const shim = buildStdioHttpMcpShimConfig(url, token, { useScriptFile: true })
  return {
    name: CHERRY_GATEWAY_SERVER_NAME,
    command: shim.command,
    args: shim.args,
    env: Object.fromEntries(shim.env.map(({ name, value }) => [name, value])),
    ...(token === undefined ? { envVars: [STDIO_SHIM_TOKEN_ENV] } : {}),
    approvedTools
  }
}

export interface CodexConnectionOptions {
  systemPrompt?: string | { mode: 'append' | 'override'; text: string }
  knowledgeBaseIds?: readonly string[]
  attachedSkills?: readonly AttachedLocalSkillDescriptor[]
  useSkillBridge?: boolean
  profileSignatures?: LocalAgentProfileSignatures
}

type CodexToolState = {
  name: string
  rawInput: Record<string, unknown>
  liveOutput: string
}

type CodexSubagentEntry = {
  threadId: string
  parentToolCallId?: string
  title?: string
  prompt?: string
  model?: string
  status: CodexSubagentStatus
  message?: string
  lastToolName?: string
  activeText?: string
  publishedStarted?: boolean
  handoffSent?: boolean
  lastAssistantText?: string
}

type CodexSubagentFlow = {
  source: LocalSource
  parentToolCallId: string
  contentPart?: { type: 'text' | 'reasoning'; part: number; itemId: string }
  tools: Map<string, { part: number }>
  seenTextItems: Set<string>
  seenReasoningItems: Set<string>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function truncateText(text: string | undefined, max = 96): string | undefined {
  if (!text) return undefined
  const collapsed = text.replace(/\s+/g, ' ').trim()
  if (!collapsed) return undefined
  return collapsed.length > max ? `${collapsed.slice(0, clampSurrogateBoundary(collapsed, max - 1))}…` : collapsed
}

function mapCodexSubagentTaskStatus(status: CodexSubagentStatus): AgentTaskEventPartData['status'] {
  switch (status) {
    case 'running':
      return 'in_progress'
    case 'completed':
      return 'completed'
    case 'failed':
      return 'error'
    case 'interrupted':
      return 'stopped'
  }
}

function resolveCodexApprovalToolName(title: string, input: Record<string, unknown>, trackedToolName?: string): string {
  if (trackedToolName) return trackedToolName
  if (typeof input.type === 'string' && input.type.trim()) return input.type.trim()
  if (title === 'Codex: Command') return 'commandExecution'
  if (title === 'Codex: File change') return 'fileChange'
  return title
}

function buildCodexCanonicalTool(
  itemId: string,
  name: string,
  rawInput: unknown,
  options?: {
    output?: unknown
    failed?: boolean
    complete?: boolean
    liveOutput?: string
    resolveGatewayToolDisplayInfo?: (
      wireName: string
    ) => { readonly serverName?: string; readonly toolName?: string; readonly displayName?: string } | undefined
  }
): CanonicalToolCall | undefined {
  return (
    projectBuiltinToolCall(name, rawInput, options?.output, {
      resolveGatewayToolDisplayInfo: options?.resolveGatewayToolDisplayInfo
    }) ?? projectCodexToolCall(itemId, name, rawInput, options)
  )
}

function appendedOutput(itemId: string, append: string): ToolTerminalDelta {
  return { toolCallId: itemId, terminalId: itemId, drop: 0, append, truncated: false }
}

function buildDynamicToolPart(
  toolCallId: string,
  toolName: string,
  rawInput: unknown,
  canonicalTool: CanonicalToolCall | undefined,
  options: { output?: unknown; failed: boolean; complete: boolean; parentToolCallId?: string }
): DynamicToolUIPart {
  const isTerminal = options.complete || canonicalTool?.status === 'completed' || canonicalTool?.status === 'failed'
  const storedCanonicalTool = isTerminal && canonicalTool ? stripCanonicalToolOutput(canonicalTool) : canonicalTool
  const callProviderMetadata =
    storedCanonicalTool || options.parentToolCallId
      ? buildCherryProviderMetadata({
          ...(storedCanonicalTool && { canonicalTool: storedCanonicalTool }),
          ...(options.parentToolCallId && { parentToolCallId: options.parentToolCallId })
        })
      : undefined
  if (isTerminal) {
    const resolvedOutput = options.output ?? canonicalTool?.output ?? canonicalTool?.status
    return options.failed || canonicalTool?.status === 'failed'
      ? {
          type: 'dynamic-tool',
          toolCallId,
          toolName,
          state: 'output-error',
          input: rawInput,
          errorText: typeof resolvedOutput === 'string' ? resolvedOutput : JSON.stringify(resolvedOutput),
          ...(callProviderMetadata && { callProviderMetadata })
        }
      : {
          type: 'dynamic-tool',
          toolCallId,
          toolName,
          state: 'output-available',
          input: rawInput,
          output: resolvedOutput,
          ...(callProviderMetadata && { callProviderMetadata })
        }
  }
  return {
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state: 'input-available',
    input: rawInput,
    ...(callProviderMetadata && { callProviderMetadata })
  }
}

const acquireCodex = desktopRuntimePool<{ pool: ReturnType<typeof CodexSession.launchPool>; retire(): void }>()

export class CodexSessionHost extends LocalConnection {
  private readonly textItems = new Map<
    string,
    { part: number; source: LocalSource; streamed: boolean; phase?: string; kind: 'agentMessage' | 'plan' }
  >()
  private readonly codexTools = new Map<string, CodexToolState>()
  private readonly detachedTools = new Map<string, { part: number; source: LocalSource; state: CodexToolState }>()
  private readonly subagents = new Map<string, CodexSubagentEntry>()
  private readonly subagentFlows = new Map<string, CodexSubagentFlow>()
  private readonly pendingSubagentEvents = new Map<
    string,
    Extract<CodexSessionEvent, { type: 'subagent-item' | 'subagent-text-delta' }>[]
  >()
  private publishedBackgroundTasks: AgentSessionBackgroundTask[] = []
  private readonly publishedDetachedTasks = new Map<string, AgentSessionBackgroundTask>()
  private readonly failedDetachedTaskIds = new Set<string>()
  private publishedBackgroundWorkActive = false
  private callbacks?: Pick<AgentRuntimeConnectInput, 'onSteerInjected'>
  private branchHead?: string
  private commandHead?: string
  private planPart?: number
  private releasePool?: () => Promise<void>
  private session?: CodexSession
  private modelBinding?: { dispose(): Promise<void> }
  private readonly identityTurns: Array<{ readonly turnId: string; readonly hash: string }> = []
  private readonly skillsTurns: Array<{ readonly turnId: string; readonly hash: string }> = []
  private readonly approvedGatewayToolNames = new Set<string>()
  private startedFreshThread = false
  private lastRevertedKey?: string
  private readonly options: CodexConnectionOptions

  constructor(
    sessionId: string,
    agentId: string,
    config: LocalAgentRuntime,
    target: LocalLaunchTarget,
    headless = false,
    options: CodexConnectionOptions = {}
  ) {
    super(sessionId, agentId, config, target, headless, options.profileSignatures)
    this.options = options
    this.configureSkillsWithPersistence(options.attachedSkills, Boolean(options.useSkillBridge))
  }

  private resolveGatewayToolDisplayInfo = (wireName: string) =>
    this.capabilityHost.lease?.resolveToolDisplayInfo(wireName)

  protected override async onGatewayToolsHotReloaded(): Promise<'current' | 'rebuild'> {
    const lease = this.capabilityHost.lease
    if (!lease) return 'current'
    const latest = await lease.listApprovedToolNames()
    return latest.some((name) => !this.approvedGatewayToolNames.has(name)) ? 'rebuild' : 'current'
  }

  override get localSessionInfo(): LocalAgentSessionInfo {
    return this.session?.info ?? super.localSessionInfo
  }

  private async launch(...[launch, options, host]: Parameters<typeof CodexSession.launch>) {
    const gatewayLease = this.capabilityHost.lease
    const approvedTools = gatewayLease ? await gatewayLease.listApprovedToolNames() : []
    this.approvedGatewayToolNames.clear()
    for (const toolName of approvedTools) this.approvedGatewayToolNames.add(toolName)
    const proxy = gatewayLease ? prepareCodexGatewayProxy(launch.env) : undefined
    const effectiveLaunch = proxy ? { ...launch, env: proxy.env } : launch
    const isolated = Boolean(
      this.headless || this.modelBinding || this.config.executableOverride || launch.executableOverride
    )
    const mcp =
      gatewayLease &&
      (proxy?.useStdioFallback
        ? buildCodexStdioShimConfig(gatewayLease.url, isolated ? undefined : gatewayLease.token, approvedTools)
        : {
            name: CHERRY_GATEWAY_SERVER_NAME,
            url: gatewayLease.url,
            approvedTools
          })
    if (isolated) {
      if (!gatewayLease || !mcp) return CodexSession.launch(effectiveLaunch, options, host)
      if ('command' in mcp) {
        return CodexSession.launch(
          { ...effectiveLaunch, env: { ...effectiveLaunch.env, [STDIO_SHIM_TOKEN_ENV]: gatewayLease.token } },
          { ...options, mcp },
          host
        )
      }
      return CodexSession.launch(
        { ...effectiveLaunch, env: { ...effectiveLaunch.env, [gatewayTokenEnv]: gatewayLease.token } },
        { ...options, mcp: { ...mcp, tokenEnv: gatewayTokenEnv } },
        host
      )
    }
    const threadMcp =
      gatewayLease && mcp ? ('command' in mcp ? mcp : { ...mcp, headers: { ...gatewayLease.headers } }) : undefined
    const lease = await acquireCodex({ agentId: this.agentId, launch: effectiveLaunch }, async (retire) => ({
      resource: {
        pool: CodexSession.launchPool(effectiveLaunch, { headless: false, placement: 'shared' }, codexProcessHost),
        retire
      },
      // Codex owns the server lease for each open thread.
      close: async () => {}
    }))
    this.releasePool = lease.release
    try {
      return await lease.resource.pool.open(
        { ...options, threadMcp },
        {
          ...host,
          emit: (event) => {
            if (event.type === 'disconnected') {
              lease.resource.retire()
              void lease.release()
            }
            host.emit(event)
          }
        }
      )
    } catch (error) {
      await lease.release()
      if (error instanceof CodexThreadReloadRequired) {
        options.signal.throwIfAborted()
        return CodexSession.launch(effectiveLaunch, { ...options, threadMcp }, host)
      }
      throw error
    }
  }

  async start(cwd: string, restore?: CodexThreadRestore | string, branchHead?: string): Promise<this> {
    this.branchHead = branchHead
    const signal = this.abort.signal
    try {
      const { modelBinding, ...launch } = await resolveCodexLaunch(this.config, cwd, signal, 'chat', this.sessionId)
      this.modelBinding = modelBinding
      signal.throwIfAborted()
      await this.capabilityHost.acquireGateway({
        sessionId: this.sessionId,
        agentId: this.agentId,
        headless: this.headless,
        signal,
        turnSignal: () => (this.active ? this.turnAbort.signal : AbortSignal.abort()),
        permissionMode: () => selectedPermissionMode(this.localSessionInfo.mode),
        selectedKnowledgeBaseIds: this.options.knowledgeBaseIds,
        isBrowserAllowed: () => !this.headless && isHostBrowserControlAllowed(this.config),
        isBrowserReadOnly: () =>
          isHostBrowserControlReadOnly(this.config, selectedPermissionMode(this.localSessionInfo.mode)),
        attachedSkills: this.options.attachedSkills,
        includeSkillBridge: Boolean(this.options.useSkillBridge),
        capabilityTier: resolveGatewayCapabilityTier(codexCli)
      })
      const developerInstructions =
        typeof this.options.systemPrompt === 'string' ? this.options.systemPrompt : this.options.systemPrompt?.text
      this.session = await this.launch(
        launch,
        {
          restore: typeof restore === 'string' ? { threadId: restore, kind: 'required' } : restore,
          model: modelBinding?.model ?? this.config.nativeModel,
          ...(modelBinding && { modelProvider: CODEX_PROVIDER }),
          ...(developerInstructions?.trim() && { developerInstructions }),
          headless: this.headless,
          signal,
          // A task run ends with a schema-checked result instead of free text.
          ...(agentTaskRunService.isRunSession(this.sessionId) && {
            outputSchema: TASK_RUN_RESULT_JSON_SCHEMA
          })
        },
        {
          ...codexProcessHost,
          approve: async ({ itemId, title, input, options }, approvalSignal) => {
            const tracked = this.codexTools.get(itemId)
            const toolName = resolveCodexApprovalToolName(title, input, tracked?.name)
            const requested = buildCodexCanonicalTool(itemId, toolName, input, {
              resolveGatewayToolDisplayInfo: this.resolveGatewayToolDisplayInfo
            })
            // The approval replaces the whole card, and later chunks only append to it.
            const canonicalTool =
              requested && tracked?.liveOutput
                ? (patchCanonicalTerminalDelta(requested, appendedOutput(itemId, tracked.liveOutput)) ?? requested)
                : requested
            const decision = await this.approve(itemId, title, input, approvalSignal, {
              approval: {
                options,
                ...((title === 'Codex: Command' || title === 'Codex: File change') && { denialDelivery: 'steer' })
              },
              ...(canonicalTool && { canonicalTool })
            })
            const optionId = decision.updatedInput?.localPermissionOption
            return { approved: decision.approved, optionId: typeof optionId === 'string' ? optionId : undefined }
          },
          form: (message, schema, signal) => this.elicit(message, schema, 'Codex', signal),
          question: async (id, native, signal) => {
            const questions = native.map(({ id, question, header, options }) => ({
              id,
              question,
              header,
              options: options ?? [],
              multiSelect: false
            }))
            const input = { questions, responseMode: 'native-request' }
            const turn = this.turnAbort.signal
            const answer = await this.approve(id, 'AskUserQuestion', input, signal, {
              canonicalTool: {
                kind: 'ask_user_question',
                rawName: 'AskUserQuestion',
                questions,
                responseMode: 'native-request'
              }
            })
            const reply =
              answer.approved && !signal.aborted
                ? NativeQuestionReplySchema.safeParse(answer.updatedInput).data
                : undefined
            if (this.active && !turn.aborted)
              this.result(id, { ...input, answers: reply ? answer.updatedInput?.answers : {} })
            return reply?.action === 'submit' ? reply.selections : []
          },
          emit: (event) => this.receive(event)
        }
      )
      signal.throwIfAborted()
      this.identityTurns.length = 0
      this.skillsTurns.length = 0
      this.lastRevertedKey = undefined
      this.startedFreshThread = !this.injectedIdentityHash && !this.capabilityHost.currentDeliveredIdentityHash
      this.publishResumeToken(this.session.id)
      return this
    } catch (error) {
      await this.close()
      if (error instanceof CodexRestoreError) throw new LocalAgentSessionRestoreError(error.message)
      throw error
    }
  }

  private receive(event: CodexSessionEvent) {
    switch (event.type) {
      case 'options-changed':
        if (this.session) this.events.push({ type: 'local-session-info', info: this.session.info })
        return
      case 'thread-changed':
        this.lastRevertedKey = undefined
        this.identityTurns.length = 0
        this.skillsTurns.length = 0
        this.startedFreshThread = !event.preservesHistory
        if (this.commandHead) {
          try {
            this.branchHead = this.switchLocalContext(this.commandHead, event.threadId, {
              preservesHistory: event.preservesHistory
            })
          } catch (error) {
            void this.close()
            throw error
          }
          return
        }
        return this.publishResumeToken(event.threadId, { preservesHistory: event.preservesHistory })
      case 'thread-reverted': {
        if (event.beforeTurnId) {
          const revertKey = `${event.threadId}:${event.beforeTurnId}`
          if (this.lastRevertedKey === revertKey) return
          this.lastRevertedKey = revertKey
        } else {
          this.lastRevertedKey = undefined
        }
        this.handleThreadReverted(event.beforeTurnId)
        return
      }
      case 'goal-status': {
        const contextId = this.contextId
        if (!contextId) return
        const { goal } = event
        const status: AgentGoalStatus | null = goal && {
          id: `${goal.threadId}:${goal.createdAt ?? goal.objective}`,
          objective: goal.objective,
          phase:
            goal.status === 'active' || goal.status === 'paused' || goal.status === 'complete'
              ? goal.status
              : 'blocked',
          canResume: goal.status === 'paused' || goal.status === 'blocked' || goal.status === 'usageLimited',
          tokensUsed: goal.tokensUsed,
          ...(goal.tokenBudget != null && { budget: { tokens: goal.tokenBudget } }),
          ...((goal.status === 'usageLimited' || goal.status === 'budgetLimited') && {
            lastStop: { code: goal.status }
          })
        }
        this.events.push({ type: 'goal-status', contextId, status })
        return
      }
      case 'native-start': {
        const anchor = this.branchHead ?? agentSessionMessageService.captureHead(this.sessionId)
        if (!this.claimLocalContext(anchor, event.threadId)) return
        this.events.push({
          type: 'autonomous-turn-state',
          state: 'started',
          origin: { kind: 'native-turn' },
          interactive: event.interactive
        })
        this.begin(anchor, event.threadId)
        return
      }
      case 'native-finish':
        this.events.push({ type: 'autonomous-turn-state', state: 'finished' })
        return
      case 'plan': {
        const entries = event.steps.map(({ step, status }) => ({
          content: step,
          status: status === 'inProgress' ? ('in_progress' as const) : status,
          priority: 'medium' as const
        }))
        this.planPart = this.putData({ type: 'data-agent-plan', id: event.turnId, data: { entries } }, this.planPart)
        return
      }
      case 'text-open':
      case 'text-append':
      case 'text-finish':
        return this.nativeText(event)
      case 'steer-boundary':
        this.branchHead = event.inputIds.at(-1) ?? this.branchHead
        this.callbacks?.onSteerInjected?.(event.inputIds)
        if (this.contextId)
          for (const id of event.inputIds)
            this.events.push({
              type: 'input-state',
              contextId: this.contextId,
              input: { inputId: runtimeId(id), facts: ['accepted', 'placed'] }
            })
        this.events.push({ type: event.type, inputIds: event.inputIds })
        this.planPart = undefined
        this.continueSource()
        return
      case 'text':
        return this.content(event.text)
      case 'tool': {
        const rawInput = isPlainRecord(event.input) ? event.input : {}
        // Completion repeats this event, and its result can omit the output that already streamed.
        const liveOutput = this.codexTools.get(event.itemId)?.liveOutput ?? ''
        this.codexTools.set(event.itemId, { name: event.name, rawInput, liveOutput })
        const canonicalTool = buildCodexCanonicalTool(event.itemId, event.name, event.input, {
          resolveGatewayToolDisplayInfo: this.resolveGatewayToolDisplayInfo
        })
        return this.tool(
          event.itemId,
          event.name,
          event.input,
          false,
          canonicalTool ? buildCherryProviderMetadata({ canonicalTool }) : undefined
        )
      }
      case 'tool-output-delta': {
        const toolState = this.codexTools.get(event.itemId)
        if (!toolState) {
          const detached = this.detachedTools.get(event.itemId)
          if (!detached) return
          detached.state.liveOutput += event.delta
          this.editPart(
            { type: 'put', part: detached.part, value: this.buildDetachedCodexToolPart(event.itemId, detached.state) },
            detached.source
          )
          return
        }
        toolState.liveOutput += event.delta
        const slot = this.tools.get(event.itemId)
        if (!slot) return
        this.events.push({
          type: 'local-tool-terminal',
          contextId: slot.source.contextId,
          itemId: slot.source.ref.id,
          part: slot.part,
          delta: appendedOutput(event.itemId, event.delta)
        })
        return
      }
      case 'tool-result': {
        const toolState = this.codexTools.get(event.itemId)
        if (!toolState) {
          const detached = this.detachedTools.get(event.itemId)
          if (!detached) return
          this.detachedTools.delete(event.itemId)
          if (event.failed) this.failedDetachedTaskIds.add(event.itemId)
          else this.failedDetachedTaskIds.delete(event.itemId)
          this.editPart(
            {
              type: 'put',
              part: detached.part,
              value: this.buildDetachedCodexToolPart(event.itemId, detached.state, {
                output: event.output,
                failed: event.failed,
                complete: true
              })
            },
            detached.source
          )
          this.publishBackgroundTasks()
          return
        }
        this.codexTools.delete(event.itemId)
        const rawItem = isPlainRecord(event.output) ? event.output : toolState.rawInput
        const canonicalTool = buildCodexCanonicalTool(event.itemId, toolState.name, rawItem ?? toolState.rawInput, {
          output: event.output,
          failed: event.failed,
          complete: true,
          liveOutput: toolState.liveOutput,
          resolveGatewayToolDisplayInfo: this.resolveGatewayToolDisplayInfo
        })
        if (canonicalTool) {
          const resultOutput = canonicalTool.output ?? event.output
          this.tool(
            event.itemId,
            toolState.name,
            toolState.rawInput,
            true,
            buildCherryProviderMetadata({ canonicalTool: stripCanonicalToolOutput(canonicalTool) })
          )
          return this.result(event.itemId, resultOutput, event.failed)
        }
        return this.result(event.itemId, event.output, event.failed)
      }
      case 'subagent-update':
        return this.handleSubagentUpdate(event)
      case 'subagent-item':
        return this.handleSubagentItem(event)
      case 'subagent-text-delta':
        return this.handleSubagentTextDelta(event)
      case 'finished':
        this.planPart = undefined
        if (event.reason !== 'cancelled') {
          for (const [itemId, state] of this.codexTools) {
            if (state.name !== 'commandExecution') continue
            const slot = this.tools.get(itemId)
            if (slot) this.detachedTools.set(itemId, { part: slot.part, source: slot.source, state })
          }
        }
        this.codexTools.clear()
        this.closeAllSubagentFlows()
        for (const [itemId, slot] of this.textItems)
          this.editPart(
            {
              type: 'finish',
              part: slot.part,
              providerMetadata: { codex: { itemId, ...(slot.phase && { phase: slot.phase }), kind: slot.kind } }
            },
            slot.source
          )
        this.textItems.clear()
        this.finish(event.error, event.reason)
        this.publishBackgroundTasks()
        return
      case 'disconnected':
        return this.dispose()
      case 'usage': {
        const model = event.model ?? this.localSessionInfo.activeModel?.id ?? this.config.nativeModel ?? ''
        const summary = LocalAgentTurnUsageSchema.safeParse({
          nativeSessionId: event.threadId,
          model: model || null,
          usage: event.usage,
          reportedAt: Date.now(),
          correlation: this.modelBinding ? 'gateway' : 'unknown'
        })
        if (summary.success) this.events.push({ type: 'local-turn-usage', summary: summary.data })
        const { modelContextWindow, turnId, inputTokens } = event.lastRequest
        this.events.push({
          type: 'context-usage',
          result: {
            status: 'confirmed',
            value: {
              model,
              revision: `${model}:${turnId}`,
              ...(modelContextWindow !== undefined && { contextWindow: modelContextWindow }),
              basis: 'last-request',
              used: { tokens: inputTokens, precision: 'reported' }
            }
          }
        })
        return
      }
      case 'compaction-start':
      case 'compaction-complete':
      case 'compaction-error':
      case 'session-title':
      case 'supported-commands':
        this.events.push(event)
        return
      default:
        event satisfies never
    }
  }

  private buildDetachedCodexToolPart(
    itemId: string,
    state: CodexToolState,
    options?: { output?: unknown; failed?: boolean; complete?: boolean }
  ): DynamicToolUIPart {
    const rawItem = isPlainRecord(options?.output) ? options.output : state.rawInput
    const canonicalTool = buildCodexCanonicalTool(itemId, state.name, rawItem, {
      output: options?.output,
      failed: options?.failed,
      complete: options?.complete,
      liveOutput: state.liveOutput,
      resolveGatewayToolDisplayInfo: this.resolveGatewayToolDisplayInfo
    })
    return buildDynamicToolPart(itemId, state.name, state.rawInput, canonicalTool, {
      output: options?.output,
      failed: Boolean(options?.failed),
      complete: Boolean(options?.complete)
    })
  }

  private publishBackgroundTasks() {
    const tasks: AgentSessionBackgroundTask[] = []
    const nextDetachedTasks = new Map<string, AgentSessionBackgroundTask>()
    for (const subagent of this.subagents.values()) {
      if (subagent.status !== 'running') continue
      tasks.push({
        id: subagent.threadId,
        type: 'subagent',
        description: subagent.title ?? subagent.prompt ?? subagent.threadId,
        ...(subagent.parentToolCallId && { toolCallId: subagent.parentToolCallId })
      })
    }
    for (const [itemId, detached] of this.detachedTools) {
      const canonical = buildCodexCanonicalTool(itemId, detached.state.name, detached.state.rawInput, {
        liveOutput: detached.state.liveOutput,
        resolveGatewayToolDisplayInfo: this.resolveGatewayToolDisplayInfo
      })
      const command =
        isPlainRecord(detached.state.rawInput) && typeof detached.state.rawInput.command === 'string'
          ? detached.state.rawInput.command.trim()
          : undefined
      const task: AgentSessionBackgroundTask = {
        id: itemId,
        type: 'local_bash',
        description: (canonical && getCanonicalToolDisplayTitle(canonical)) || command || itemId,
        toolCallId: itemId
      }
      tasks.push(task)
      nextDetachedTasks.set(itemId, task)
    }
    if (!isDeepStrictEqual(tasks, this.publishedBackgroundTasks)) {
      this.publishedBackgroundTasks = tasks
      this.events.push({ type: 'background-tasks', tasks })
    }
    for (const [itemId, next] of nextDetachedTasks) {
      const prev = this.publishedDetachedTasks.get(itemId)
      if (!prev) {
        this.events.push({
          type: 'background-task-event',
          data: {
            event: 'started',
            taskId: itemId,
            toolUseId: itemId,
            taskType: 'local_bash',
            title: next.description,
            activeText: next.description,
            status: 'in_progress',
            isBackgrounded: true,
            canStop: false
          }
        })
      }
    }
    for (const [itemId, prev] of this.publishedDetachedTasks) {
      if (nextDetachedTasks.has(itemId)) continue
      const failed = this.failedDetachedTaskIds.delete(itemId)
      this.events.push({
        type: 'background-task-event',
        data: {
          event: 'notification',
          taskId: itemId,
          toolUseId: itemId,
          taskType: 'local_bash',
          title: prev.description,
          status: failed ? 'error' : 'completed',
          isBackgrounded: true,
          canStop: false
        }
      })
    }
    this.publishedDetachedTasks.clear()
    for (const [itemId, task] of nextDetachedTasks) this.publishedDetachedTasks.set(itemId, task)
    const active = tasks.length > 0
    if (active !== this.publishedBackgroundWorkActive) {
      this.publishedBackgroundWorkActive = active
      this.events.push({ type: 'background-work-state', active, awaitingReply: false })
    }
  }

  private publishSubagentEvent(entry: CodexSubagentEntry, eventKind?: AgentTaskEventPartData['event']) {
    const status = mapCodexSubagentTaskStatus(entry.status)
    const event =
      eventKind ?? (!entry.publishedStarted ? 'started' : status === 'in_progress' ? 'updated' : 'notification')
    entry.publishedStarted = true
    const title = entry.title ?? truncateText(entry.prompt, 96) ?? entry.threadId
    this.events.push({
      type: 'background-task-event',
      data: {
        event,
        taskId: entry.threadId,
        taskType: 'subagent',
        ...(entry.model && { subagentType: entry.model }),
        ...(entry.parentToolCallId && { toolUseId: entry.parentToolCallId }),
        title,
        ...(entry.activeText && { activeText: entry.activeText }),
        ...(entry.message && { summary: entry.message }),
        ...(entry.prompt && { prompt: entry.prompt }),
        ...(entry.lastToolName && { lastToolName: entry.lastToolName }),
        status,
        isBackgrounded: true,
        canStop: false
      }
    })
  }

  private getOrOpenSubagentFlow(threadId: string, parentToolCallId: string): CodexSubagentFlow | undefined {
    const existing = this.subagentFlows.get(threadId)
    if (existing) return existing
    if (!this.contextId) return undefined
    const source = this.openSource({ toolCallId: parentToolCallId, detached: true })
    const flow: CodexSubagentFlow = {
      source,
      parentToolCallId,
      tools: new Map(),
      seenTextItems: new Set(),
      seenReasoningItems: new Set()
    }
    this.subagentFlows.set(threadId, flow)
    return flow
  }

  private closeSubagentFlowContent(flow: CodexSubagentFlow) {
    if (!flow.contentPart) return
    this.editPart({ type: 'finish', part: flow.contentPart.part }, flow.source)
    flow.contentPart = undefined
  }

  private closeAllSubagentFlows() {
    for (const flow of this.subagentFlows.values()) this.closeSubagentFlowContent(flow)
  }

  private clearSubagentState(includeDetached = false) {
    this.closeAllSubagentFlows()
    this.subagents.clear()
    this.subagentFlows.clear()
    this.pendingSubagentEvents.clear()
    if (includeDetached) {
      this.detachedTools.clear()
      this.failedDetachedTaskIds.clear()
    }
    this.publishBackgroundTasks()
  }

  private emitSubagentSessionMessage(
    flow: CodexSubagentFlow,
    messageId: string,
    senderSessionId: string,
    recipientSessionId: string,
    text: string,
    meta?: { senderTitle?: string; recipientTitle?: string; direction?: 'incoming' | 'outgoing' | 'peer' }
  ) {
    const trimmed = text.trim()
    if (!trimmed) return
    this.closeSubagentFlowContent(flow)
    const part = flow.source.nextPart++
    this.editPart(
      {
        type: 'open',
        kind: 'text',
        part,
        providerMetadata: {
          cherry: {
            parentToolCallId: flow.parentToolCallId,
            subagentMessage: {
              messageId,
              senderSessionId,
              recipientSessionId,
              ...(meta?.direction && { direction: meta.direction }),
              ...(meta?.senderTitle && { senderTitle: meta.senderTitle }),
              ...(meta?.recipientTitle && { recipientTitle: meta.recipientTitle })
            }
          }
        }
      },
      flow.source
    )
    this.editPart({ type: 'append', part, text: trimmed }, flow.source)
    this.editPart({ type: 'finish', part }, flow.source)
  }

  private handleSubagentUpdate(event: Extract<CodexSessionEvent, { type: 'subagent-update' }>) {
    const existing = this.subagents.get(event.threadId)
    const entry: CodexSubagentEntry = existing ?? { threadId: event.threadId, status: event.status }
    if (event.parentToolCallId && !entry.parentToolCallId) entry.parentToolCallId = event.parentToolCallId
    entry.parentToolCallId ??= `subagent:${event.threadId}`
    if (event.title) entry.title = event.title
    if (event.prompt) entry.prompt = event.prompt
    if (event.model) entry.model = event.model
    entry.status = event.status
    if (event.status !== 'running') entry.activeText = undefined
    if (event.message) entry.message = event.message
    this.subagents.set(event.threadId, entry)

    this.publishBackgroundTasks()
    this.publishSubagentEvent(entry)

    if (!entry.parentToolCallId) return
    const flow = this.getOrOpenSubagentFlow(entry.threadId, entry.parentToolCallId)
    if (!flow) return

    const rootThreadId = this.session?.id ?? 'main'
    if (entry.prompt && !entry.handoffSent) {
      entry.handoffSent = true
      this.emitSubagentSessionMessage(flow, `${entry.threadId}:handoff`, rootThreadId, entry.threadId, entry.prompt, {
        recipientTitle: entry.title,
        direction: 'outgoing'
      })
    }

    const pending = this.pendingSubagentEvents.get(entry.threadId)
    if (pending) {
      this.pendingSubagentEvents.delete(entry.threadId)
      for (const itemEvent of pending) {
        if (itemEvent.type === 'subagent-item') this.handleSubagentItem(itemEvent)
        else this.handleSubagentTextDelta(itemEvent)
      }
    }

    if (entry.status !== 'running') {
      this.closeSubagentFlowContent(flow)
      if (entry.message && entry.message.trim() !== entry.lastAssistantText?.trim()) {
        entry.lastAssistantText = entry.message
        this.emitSubagentSessionMessage(flow, `${entry.threadId}:result`, entry.threadId, rootThreadId, entry.message, {
          senderTitle: entry.title,
          direction: 'incoming'
        })
      }
    }
  }

  private handleSubagentTextDelta(event: Extract<CodexSessionEvent, { type: 'subagent-text-delta' }>) {
    const entry = this.subagents.get(event.threadId)
    const flow = entry?.parentToolCallId
      ? this.getOrOpenSubagentFlow(event.threadId, entry.parentToolCallId)
      : undefined
    if (!flow) {
      const queue = this.pendingSubagentEvents.get(event.threadId) ?? []
      queue.push(event)
      this.pendingSubagentEvents.set(event.threadId, queue)
      return
    }
    const kind = event.kind === 'reasoning' ? 'reasoning' : 'text'
    if (kind === 'reasoning') flow.seenReasoningItems.add(event.itemId)
    else flow.seenTextItems.add(event.itemId)
    if (flow.contentPart && (flow.contentPart.itemId !== event.itemId || flow.contentPart.type !== kind)) {
      this.closeSubagentFlowContent(flow)
    }
    if (!flow.contentPart) {
      const part = flow.source.nextPart++
      flow.contentPart = { type: kind, part, itemId: event.itemId }
      this.editPart(
        { type: 'open', kind, part, providerMetadata: { cherry: { parentToolCallId: flow.parentToolCallId } } },
        flow.source
      )
    }
    this.editPart({ type: 'append', part: flow.contentPart.part, text: event.delta }, flow.source)
  }

  private handleSubagentItem(event: Extract<CodexSessionEvent, { type: 'subagent-item' }>) {
    const entry = this.subagents.get(event.threadId)
    const flow = entry?.parentToolCallId
      ? this.getOrOpenSubagentFlow(event.threadId, entry.parentToolCallId)
      : undefined
    if (!entry || !flow) {
      const queue = this.pendingSubagentEvents.get(event.threadId) ?? []
      queue.push(event)
      this.pendingSubagentEvents.set(event.threadId, queue)
      return
    }
    const { item, complete } = event
    const type = typeof item.type === 'string' ? item.type : ''
    const itemId = typeof item.id === 'string' ? item.id : randomUUID()
    const rootThreadId = this.session?.id ?? 'main'

    if (type === 'userMessage') {
      const rawContent = Array.isArray(item.content) ? item.content : []
      const text = rawContent
        .map((part) => (isPlainRecord(part) && typeof part.text === 'string' ? part.text : ''))
        .filter(Boolean)
        .join('\n')
      if (text && !entry.handoffSent) {
        entry.handoffSent = true
        entry.prompt ??= text
        this.emitSubagentSessionMessage(flow, itemId, rootThreadId, entry.threadId, text)
      }
      return
    }

    if (type === 'reasoning') {
      const summary = Array.isArray(item.summary)
        ? item.summary.filter((line): line is string => typeof line === 'string' && line.length > 0)
        : []
      const body = Array.isArray(item.content)
        ? item.content.filter((line): line is string => typeof line === 'string' && line.length > 0)
        : []
      const text = [...summary, ...body].join('\n').trim()
      if (flow.contentPart?.itemId === itemId) {
        if (complete) this.closeSubagentFlowContent(flow)
        return
      }
      if (!flow.seenReasoningItems.has(itemId) && text) {
        this.closeSubagentFlowContent(flow)
        flow.seenReasoningItems.add(itemId)
        const part = flow.source.nextPart++
        flow.contentPart = { type: 'reasoning', part, itemId }
        this.editPart(
          {
            type: 'open',
            kind: 'reasoning',
            part,
            providerMetadata: { cherry: { parentToolCallId: flow.parentToolCallId } }
          },
          flow.source
        )
        this.editPart({ type: 'append', part, text }, flow.source)
        if (complete) this.closeSubagentFlowContent(flow)
      }
      return
    }

    if (type === 'agentMessage') {
      const text = typeof item.text === 'string' ? item.text : ''
      if (text) entry.lastAssistantText = text
      if (flow.contentPart?.itemId === itemId) {
        if (complete) this.closeSubagentFlowContent(flow)
        return
      }
      if (!flow.seenTextItems.has(itemId) && text.trim()) {
        this.closeSubagentFlowContent(flow)
        flow.seenTextItems.add(itemId)
        const part = flow.source.nextPart++
        flow.contentPart = { type: 'text', part, itemId }
        this.editPart(
          {
            type: 'open',
            kind: 'text',
            part,
            providerMetadata: { cherry: { parentToolCallId: flow.parentToolCallId } }
          },
          flow.source
        )
        this.editPart({ type: 'append', part, text }, flow.source)
        if (complete) this.closeSubagentFlowContent(flow)
      }
      return
    }

    const failed = item.status === 'failed' || item.status === 'declined' || item.success === false
    const scopedId = `${event.threadId}:${itemId}`
    const canonicalTool = buildCodexCanonicalTool(scopedId, type, item, {
      output: complete ? item : undefined,
      failed,
      complete,
      resolveGatewayToolDisplayInfo: this.resolveGatewayToolDisplayInfo
    })
    if (!canonicalTool) return
    this.closeSubagentFlowContent(flow)
    const slot = flow.tools.get(itemId)
    const part = slot?.part ?? flow.source.nextPart++
    if (!slot) flow.tools.set(itemId, { part })
    this.editPart(
      {
        type: 'put',
        part,
        value: buildDynamicToolPart(scopedId, type, item, canonicalTool, {
          output: complete ? item : undefined,
          failed,
          complete,
          parentToolCallId: flow.parentToolCallId
        })
      },
      flow.source
    )
    const title = getCanonicalToolDisplayTitle(canonicalTool)
    if (title) {
      entry.lastToolName = title
      entry.activeText = title
      this.publishSubagentEvent(entry, 'progress')
    }
  }

  private nativeText(event: Extract<CodexSessionEvent, { type: 'text-open' | 'text-append' | 'text-finish' }>) {
    if (!this.active) return
    let slot = this.textItems.get(event.itemId)
    const phase = event.phase ?? slot?.phase
    const providerMetadata = { codex: { itemId: event.itemId, kind: event.kind, ...(phase && { phase }) } }
    if (!slot) {
      slot = { part: this.source.nextPart++, source: this.source, streamed: false, phase, kind: event.kind }
      this.textItems.set(event.itemId, slot)
      this.editPart({ type: 'open', kind: 'text', part: slot.part, providerMetadata }, slot.source)
    }
    slot.phase = phase
    if (event.type === 'text-open') return
    if (event.type === 'text-append') {
      slot.streamed = true
      this.editPart({ type: 'append', part: slot.part, text: event.text }, slot.source)
      return
    }
    if (event.kind === 'plan' && slot.streamed)
      this.editPart(
        { type: 'correct', kind: 'text', part: slot.part, text: event.text, state: 'done', providerMetadata },
        slot.source
      )
    else {
      if (!slot.streamed && event.text)
        this.editPart({ type: 'append', part: slot.part, text: event.text }, slot.source)
      this.editPart({ type: 'finish', part: slot.part, providerMetadata }, slot.source)
    }
    this.textItems.delete(event.itemId)
  }

  bindInputs(callbacks: Pick<AgentRuntimeConnectInput, 'onSteerInjected'>) {
    this.callbacks = callbacks
  }

  get threadInput(): AgentRuntimeInput | undefined {
    const session = this.session
    if (!session || !this.active || !this.contextId || this.headless) return
    return {
      steer: {
        whenIdle: 'reject',
        submit: async ({ inputId, ...input }) => {
          const expanded = await this.capabilityHost.expandPrompt(input.message)
          return session.steer(inputId, () => localContent({ ...input, message: expanded }, session.info.images))
        }
      }
    }
  }

  get compact() {
    const session = this.session
    return session && !this.headless ? () => session.compact() : undefined
  }

  private get connected() {
    if (!this.session) throw new Error('Codex session is unavailable')
    return this.session
  }

  override async getSupportedCommands(refresh?: boolean) {
    return this.session?.listCommands(refresh) ?? null
  }

  async setMode(configId: string, value: string) {
    const info = this.connected.setMode(configId, value)
    this.events.push({ type: 'local-session-info', info })
    return info
  }
  async setThoughtLevel(configId: string, value: string) {
    const info = this.connected.setThoughtLevel(configId, value)
    this.events.push({ type: 'local-session-info', info })
    return info
  }
  async send(input: AgentRuntimeUserInput) {
    const session = this.connected
    const [expanded, identityUpdate] = await Promise.all([
      this.capabilityHost.expandPrompt(input.message),
      this.capabilityHost.prepareTurnIdentityUpdate()
    ])
    const skillsUpdate = this.capabilityHost.prepareTurnSkillsUpdate()
    const prefixBlocks = [identityUpdate?.block, skillsUpdate?.block]
      .filter((text): text is string => Boolean(text))
      .map((text) => ({ type: 'text' as const, text }))
    const baseContent = await localContent({ ...input, message: expanded }, session.info.images)
    this.clearSubagentState()
    this.codexTools.clear()
    this.begin(input)
    this.branchHead = input.message.id
    this.lastRevertedKey = undefined
    try {
      await session.send(baseContent, input.message.id, {
        ...(prefixBlocks.length > 0 && {
          prefixContent: prefixBlocks,
          onPrefixPlaced: (turnId) => {
            if (identityUpdate) {
              identityUpdate.commit()
              this.identityTurns.push({ turnId, hash: identityUpdate.hash })
            }
            if (skillsUpdate) {
              skillsUpdate.commit()
              this.skillsTurns.push({ turnId, hash: skillsUpdate.hash })
            }
          }
        })
      })
    } catch (error) {
      this.finish(error)
    }
  }

  async executeCommand({ command, args, requestId, branchHead }: RuntimeSlashCommand) {
    return this.runSlashCommand(command.name, args, requestId, branchHead)
  }

  async runSlashCommand(name: string, args: string, requestId: string, branchHead: string) {
    if (this.commandHead) throw new Error('Codex is running another slash command')
    const session = this.connected
    if (name === 'goal' && args && !this.contextId && !this.claimLocalContext(branchHead, session.id))
      throw new Error('The selected branch no longer matches the Codex thread')
    this.branchHead = branchHead
    this.commandHead = branchHead
    try {
      const text = await session.executeCommand({ name, args, inputId: runtimeId(requestId) })
      return text ? { severity: 'info' as const, title: text } : undefined
    } finally {
      this.commandHead = undefined
    }
  }
  protected async stop() {
    void this.session?.interrupt().catch(() => {})
    if (this.active) await this.waitForTurn()
    await this.session?.close()
    await this.releasePool?.()
    this.clearSubagentState(true)
  }
  private handleThreadReverted(beforeTurnId?: string): void {
    const currentIdentityHash = this.capabilityHost.currentDeliveredIdentityHash ?? this.injectedIdentityHash
    if (currentIdentityHash) {
      const revertIndex = beforeTurnId ? this.identityTurns.findIndex((entry) => entry.turnId === beforeTurnId) : -1
      let nextHash: string | undefined
      if (revertIndex >= 0) {
        this.identityTurns.splice(revertIndex)
        const surviving = this.identityTurns.at(-1)
        nextHash = surviving ? surviving.hash : this.startedFreshThread ? undefined : IDENTITY_RESYNC_SENTINEL
      } else {
        this.identityTurns.length = 0
        this.startedFreshThread = false
        nextHash = IDENTITY_RESYNC_SENTINEL
      }
      this.capabilityHost.syncIdentityState(nextHash)
      this.setPersistedIdentityHash(nextHash)
    }
    const currentSkillsHash = this.capabilityHost.currentDeliveredSkillsHash ?? this.injectedSkillsHash
    if (currentSkillsHash) {
      const revertIndex = beforeTurnId ? this.skillsTurns.findIndex((entry) => entry.turnId === beforeTurnId) : -1
      let nextHash: string | undefined
      if (revertIndex >= 0) {
        this.skillsTurns.splice(revertIndex)
        const surviving = this.skillsTurns.at(-1)
        nextHash = surviving ? surviving.hash : this.startedFreshThread ? undefined : IDENTITY_RESYNC_SENTINEL
      } else {
        this.skillsTurns.length = 0
        this.startedFreshThread = false
        nextHash = IDENTITY_RESYNC_SENTINEL
      }
      this.capabilityHost.syncSkillsState(nextHash)
      this.setPersistedSkillsHash(nextHash)
    }
  }

  protected override dispose() {
    this.identityTurns.length = 0
    this.skillsTurns.length = 0
    this.approvedGatewayToolNames.clear()
    this.lastRevertedKey = undefined
    this.clearSubagentState(true)
    this.codexTools.clear()
    void this.capabilityHost.dispose().catch(() => {})
    void this.modelBinding?.dispose().catch(() => {})
    this.modelBinding = undefined
    super.dispose()
  }
}
