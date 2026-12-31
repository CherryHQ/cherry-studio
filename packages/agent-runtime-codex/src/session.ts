import * as z from 'zod'

import {
  createResourcePool,
  type PlacementRequest,
  formatRuntimeCommand,
  runtimeId,
  type InputId,
  type OperationResult,
  type RuntimeCapabilities,
  type RuntimeCommandInvocation,
  type SubmitResult
} from '@cherrystudio/agent-runtime'

import { codexRequestHandlers, type RequestScope, type InteractionHost } from './approvals'
import {
  CodexRequestError,
  type CodexAppServerClient,
  type CodexClientHandlers,
  type CodexIncomingRequest,
  type CodexRequestParams,
  type CodexServerCall
} from './appServerClient'
import { findCodexCommand, type CodexCommand, type CommandDefinition } from './commands'
import {
  chatArgs,
  CODEX_TURN_MODE_PARAMS,
  isMissingRollout,
  openThread,
  UNATTENDED_TURN_MODE,
  type CodexMode,
  type OpenThread,
  type SessionOptions
} from './configuration'
import { CodexControls, goalControls } from './controls'
import {
  launchCodexAppServer,
  type CodexAppServerConnection,
  type CodexLaunch,
  type CodexProcessHost
} from './launcher'
import { type CodexThreadGoal, goalSchema } from './responses'
import { CodexSkills } from './skills'
import { subtractTokens, tokenUsageUpdate, turnUsage, type TokenCounts } from './usage'

export { codexCommandCatalog } from './commands'

type ItemText = { itemId: string; phase?: string; kind: 'agentMessage' | 'plan' }
export type CodexSubagentStatus = 'running' | 'completed' | 'failed' | 'interrupted'
export type CodexSessionEvent =
  | { type: 'thread-changed'; threadId: string; preservesHistory?: boolean }
  | { type: 'thread-reverted'; threadId: string; beforeTurnId?: string }
  | { type: 'goal-status'; goal: CodexThreadGoal | null }
  | { type: 'text'; text: string }
  | (ItemText & ({ type: 'text-open' } | { type: 'text-append' | 'text-finish'; text: string }))
  | { type: 'plan'; turnId: string; steps: { step: string; status: 'pending' | 'inProgress' | 'completed' }[] }
  | { type: 'native-start'; threadId: string; interactive?: true }
  | { type: 'native-finish' }
  | { type: 'steer-boundary'; inputIds: string[] }
  | { type: 'tool'; itemId: string; name: string; input: unknown }
  | { type: 'tool-output-delta'; itemId: string; delta: string }
  | { type: 'tool-result'; itemId: string; output: unknown; failed: boolean }
  | {
      type: 'subagent-update'
      threadId: string
      parentToolCallId?: string
      title?: string
      prompt?: string
      model?: string
      status: CodexSubagentStatus
      message?: string
    }
  | { type: 'subagent-item'; threadId: string; item: Record<string, unknown>; complete: boolean }
  | { type: 'subagent-text-delta'; threadId: string; itemId: string; kind: 'agentMessage' | 'reasoning'; delta: string }
  | { type: 'finished'; error?: Error; reason: 'stop' | 'cancelled' }
  | { type: 'disconnected'; error: Error }
  | { type: 'options-changed' }
  | { type: 'session-title'; title: string }
  | { type: 'supported-commands'; commands: CodexCommand[] }
  | { type: 'compaction-start' }
  | { type: 'compaction-complete' }
  | { type: 'compaction-error'; error: string }
  | {
      type: 'usage'
      threadId: string
      model?: string
      usage: ReturnType<typeof turnUsage>
      lastRequest: { turnId: string; inputTokens: number; modelContextWindow?: number }
    }

interface SessionHost extends InteractionHost {
  connect(args: string[], handlers: CodexClientHandlers): CodexAppServerConnection
  emit(event: CodexSessionEvent): void
}
type Content = { type: 'text'; text: string } | { type: 'image'; mimeType: string; data: string }
type CommandFeedback = { text?: string }
type ActiveTurn = {
  id?: string
  controller: AbortController
  nativeStarted?: boolean
  expectsStart?: boolean
  commandFeedback?: CommandFeedback
  interruptRequested?: boolean
  steers?: Map<InputId, { dispatched: boolean; settle(result: SubmitResult): void }>
  pendingPrefix?: { inputId?: string; onPlaced: (turnId: string) => void }
  manualCompaction?: {
    settle(result: OperationResult<void>): void
    itemId?: string
    completed?: true
  }
  compacting: boolean
  unattendedDenial?: Error
  usageBaseline?: TokenCounts
  approvalItems: Map<string, Record<string, unknown>>
  runningCommands?: Map<string, Record<string, unknown>>
}

const nativeItem = z.looseObject({ id: z.string(), type: z.string() })
const completedTurn = z.object({
  id: z.string().optional(),
  status: z.string(),
  error: z.object({ message: z.string() }).nullish()
})
const CODEX_TOOL_ITEM_TYPES = new Set([
  'commandExecution',
  'fileChange',
  'mcpToolCall',
  'dynamicToolCall',
  'webSearch',
  'imageView',
  'collabAgentToolCall'
])
const SUBAGENT_POLL_INTERVAL_MS = 900

type ChildThreadState = {
  threadId: string
  parentToolCallId?: string
  ownedByActivityTool?: boolean
  activityToolCompleted?: boolean
  title?: string
  prompt?: string
  model?: string
  status: CodexSubagentStatus
  message?: string
  seenItems: Map<string, string>
  polling?: ReturnType<typeof setInterval>
  reading?: boolean
  hydratePending?: boolean
}

function mapCollabAgentStatus(status: unknown): CodexSubagentStatus {
  switch (status) {
    case 'completed':
    case 'shutdown':
      return 'completed'
    case 'interrupted':
      return 'interrupted'
    case 'errored':
    case 'notFound':
      return 'failed'
    default:
      return 'running'
  }
}

export class CodexSession {
  private closing = false
  private readonly requests = new Map<string | number, AbortController>()
  private readonly childThreads = new Map<string, ChildThreadState>()
  private readonly detachedCommands = new Map<string, Record<string, unknown>>()
  private turn?: ActiveTurn
  private lastUsage?: TokenCounts
  private modeOverride?: CodexMode
  private effortOverride?: string
  private controls = new CodexControls()
  private controlDiscovery?: Promise<void>
  private pendingLocalRevert?: { readonly threadId: string; readonly beforeTurnId: string; notificationSeen: boolean }
  private pendingLocalRevertAck?: { readonly threadId: string; readonly beforeTurnId: string }
  private commandsObserved = false
  private readonly skills: CodexSkills
  private constructor(
    private readonly client: CodexAppServerClient,
    private readonly options: SessionOptions,
    private readonly thread: OpenThread,
    private readonly host: Omit<SessionHost, 'connect'>,
    private readonly closeTransport: CodexAppServerConnection['close'],
    private readonly assertAvailable: (id: string) => void,
    private readonly shared: boolean
  ) {
    this.skills = new CodexSkills(client, options.cwd)
  }

  static launch(
    launch: CodexLaunch,
    options: Omit<SessionOptions, 'cwd'>,
    host: Omit<SessionHost, 'connect'> & CodexProcessHost
  ) {
    return CodexSession.open(
      { ...options, cwd: launch.cwd },
      { ...host, connect: (args, handlers) => launchCodexAppServer(launch, host, handlers, args) }
    )
  }

  static launchPool(
    launch: CodexLaunch,
    options: Pick<SessionOptions, 'headless' | 'mcp'> & { placement?: PlacementRequest },
    host: CodexProcessHost
  ) {
    return CodexSession.createPool({
      ...options,
      cwd: launch.cwd,
      connect: (args, handlers) => launchCodexAppServer(launch, host, handlers, args)
    })
  }

  static async open(options: SessionOptions, host: SessionHost) {
    return CodexSession.createPool({
      cwd: options.cwd,
      headless: options.headless,
      mcp: options.mcp,
      mcps: options.mcps,
      connect: (args, handlers) => host.connect(args, handlers)
    }).open(options, host)
  }

  /** Scope a pool to one installation, environment, workspace and MCP configuration. */
  static createPool(
    config: Pick<SessionOptions, 'cwd' | 'headless' | 'mcp' | 'mcps'> &
      Pick<SessionHost, 'connect'> & { placement?: PlacementRequest }
  ) {
    const { cwd, headless } = config
    const mcp = config.mcp && { ...config.mcp, approvedTools: [...config.mcp.approvedTools] }
    const mcps = config.mcps?.map((entry) => ({ ...entry, approvedTools: [...entry.approvedTools] }))
    const fixed = { cwd, headless, mcp, mcps }
    const shared = config.placement === 'shared'
    function start() {
      const sessions = new Set<CodexSession>()
      const transport = new AbortController()
      function owner(id: unknown) {
        if (typeof id !== 'string') return
        for (const session of sessions) if (session.id === id) return session
      }
      const server = config.connect(chatArgs(fixed), {
        requests: codexRequestHandlers(async (call, apply) => {
          const session = owner(call.params.threadId)
          if (!session) throw new CodexRequestError('Thread is not bound', -32602)
          return session.handleRequest(call, apply)
        }),
        onNotification(call) {
          const id = call.params.threadId
          const target = owner(id)
          if (target) return target.notify(call)
          for (const session of sessions) {
            if (!shared || call.method === 'skills/changed' || (typeof id === 'string' && session.childThreads.has(id)))
              session.notify(call)
          }
        },
        onDisconnect(error) {
          transport.abort(error)
          for (const session of sessions) {
            session.finish(error)
            session.host.emit({ type: 'disconnected', error })
          }
        }
      })
      // The caller may cancel before its acquisition resumes.
      void server.ready.catch(() => {})
      return {
        ownership: 'owned' as const,
        resource: { server, sessions, owner, signal: transport.signal, hasThreadMcp: false },
        close: () => server.close()
      }
    }
    const pool = createResourcePool(config.placement ?? 'auto', 'isolated', { shared: start, isolated: start })
    return {
      placement: pool.placement,
      async open(options: Omit<SessionOptions, keyof typeof fixed>, host: Omit<SessionHost, 'connect'>) {
        options.signal.throwIfAborted()
        const lease = await pool.acquire()
        const { server, sessions, owner, signal: disconnected } = lease.resource
        let session: CodexSession | undefined
        const lifetime = new AbortController()
        const signal = AbortSignal.any([options.signal, lifetime.signal, disconnected])
        const close = () => {
          if (session) sessions.delete(session)
          lifetime.abort()
          return lease.release()
        }
        const cancelled = Promise.withResolvers<never>()
        const cancel = () => cancelled.reject(signal.reason)
        signal.addEventListener('abort', cancel, { once: true })
        try {
          signal.throwIfAborted()
          const client = await Promise.race([server.ready, cancelled.promise])
          if (options.threadMcp || options.threadMcps?.length) lease.resource.hasThreadMcp = true
          const scope = { ...options, ...fixed, signal, checkLoadedThread: shared && lease.resource.hasThreadMcp }
          function assertAvailable(id: string) {
            const current = owner(id)
            if (current && current !== session) throw new Error('Codex thread already bound')
          }
          if (options.restore) assertAvailable(options.restore.threadId)
          await Promise.race([
            openThread(client, scope, (thread) => {
              signal.throwIfAborted()
              assertAvailable(thread.id)
              if (session?.id === thread.id) {
                Object.assign(session.thread, thread)
                return
              }
              if (session) sessions.delete(session)
              session = new CodexSession(client, scope, thread, host, close, assertAvailable, shared)
              sessions.add(session)
            }),
            cancelled.promise
          ])
          signal.throwIfAborted()
          if (!session) throw new Error('Codex did not bind a thread')
          void session.loadControls()
          return session
        } catch (error) {
          await close().catch(() => {})
          throw error
        } finally {
          signal.removeEventListener('abort', cancel)
        }
      }
    }
  }

  get id() {
    return this.thread.id
  }
  get info() {
    const info = this.thread.info
    return {
      ...info,
      mode: this.controls.collaboration === 'plan' ? { ...info.mode, currentValue: 'readOnly' as const } : info.mode
    }
  }

  async close() {
    this.closing = true
    // A shared backend survives detachment. Keep routing pending approvals until settlement.
    if (this.shared && this.turn) {
      const { signal } = this.turn.controller
      if (!signal.aborted)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
    this.clearChildThreads()
    this.detachedCommands.clear()
    this.pendingLocalRevert = undefined
    this.pendingLocalRevertAck = undefined
    this.finish(undefined, 'stop', false)
    return this.closeTransport()
  }

  private loadControls() {
    return (this.controlDiscovery ??= this.discoverControls())
  }
  private async discoverControls() {
    const controls = this.controls
    controls.collaboration ??=
      this.thread.collaboration ?? (this.thread.info.mode.currentValue === 'readOnly' ? 'plan' : undefined)
    if (this.options.headless || !this.client.atLeast(172)) return
    const threadId = this.id
    await controls.discover(this.client, threadId, this.thread.info.activeModel?.id)
    if (controls === this.controls && controls.goals && !this.options.signal.aborted)
      await this.goalCommand('').catch(() => {
        controls.goals = false
      })
    if (controls !== this.controls || this.options.signal.aborted) return
    this.host.emit({ type: 'options-changed' })
  }

  private goalCommand(args: string) {
    const { controls, id } = this
    return controls.goalCommand(this.client, id, args, (goal) => {
      if (controls === this.controls && !this.options.signal.aborted) this.host.emit({ type: 'goal-status', goal })
    })
  }

  async listCommands(refresh?: boolean): Promise<CodexCommand[]> {
    if (this.options.headless) return []
    this.commandsObserved = true
    await this.loadControls()
    return [...CodexSession.listBuiltinCommands(this), ...(await this.listSkillCommands(refresh))]
  }

  private async listSkillCommands(refresh?: boolean): Promise<CodexCommand[]> {
    const skills = await this.skills.list(refresh)
    const commands: CodexCommand[] = []
    for (const { name, description } of skills.values()) {
      if (!this.command(name)) commands.push({ name, description, argumentHint: '', builtin: false, skill: true })
    }
    return commands
  }

  setMode(id: string, value: string) {
    this.requireIdle()
    const { mode } = this.thread.info
    const option = mode.options.find((o) => o.value === value)
    if (id !== mode.id || !option) throw new Error('This session option is no longer available')
    this.selectMode(option.value)
    return this.info
  }

  private selectMode(value: CodexMode) {
    this.controls.collaboration = value === 'readOnly' ? 'plan' : 'default'
    if (value === 'readOnly') return
    this.modeOverride = value
    this.thread.info = { ...this.thread.info, mode: { ...this.thread.info.mode, currentValue: value } }
  }

  setThoughtLevel(id: string, value: string) {
    this.requireIdle()
    const { thoughtLevel } = this.thread.info
    if (!thoughtLevel || id !== thoughtLevel.id || !thoughtLevel.options.some((o) => o.value === value))
      throw new Error('This session option is no longer available')
    this.effortOverride = value === 'default' ? undefined : value
    this.thread.info = { ...this.thread.info, thoughtLevel: { ...thoughtLevel, currentValue: value } }
    return this.info
  }
  private requireIdle() {
    if (this.closing || this.options.signal.aborted || this.turn)
      throw new Error('Codex session is unavailable or busy')
  }

  private async handleRequest<T>(call: CodexIncomingRequest, apply: (scope: RequestScope) => Promise<T>) {
    const { threadId, turnId } = call.params
    const turn = this.turn
    if (
      threadId !== this.id ||
      !turn ||
      (turnId == null ? call.method !== 'mcpServer/elicitation/request' : turnId !== turn.id)
    )
      throw new CodexRequestError('Unknown thread or turn', -32602)
    if (this.options.headless) {
      turn.unattendedDenial ??= new Error('The local agent requested approval or user input during a scheduled task')
    }
    if (this.requests.has(call.id)) throw new CodexRequestError('Duplicate server request ID', -32600)
    const controller = new AbortController()
    this.requests.set(call.id, controller)
    try {
      return await apply({
        headless: this.options.headless,
        fullAccess: this.controls.collaboration !== 'plan' && this.thread.info.mode.currentValue === 'fullAccess',
        knownItems: turn.approvalItems,
        signal: AbortSignal.any([this.options.signal, turn.controller.signal, controller.signal]),
        host: this.host
      })
    } finally {
      this.requests.delete(call.id)
    }
  }

  private notify({ method, params }: CodexServerCall) {
    if (method === 'skills/changed') {
      this.skills.invalidate()
      if (this.commandsObserved)
        void this.listCommands().then((commands) => {
          if (!this.options.signal.aborted) this.host.emit({ type: 'supported-commands', commands })
        })
      return
    }
    if (typeof params.threadId === 'string' && this.childThreads.has(params.threadId)) {
      this.notifyChildThread(params.threadId, method, params)
      return
    }
    if (params.threadId !== undefined && params.threadId !== this.id) return
    if (method === 'thread/goal/updated' || method === 'thread/goal/cleared') {
      if (params.threadId !== this.id || !this.controls.goals || this.options.signal.aborted) return
      if (method === 'thread/goal/cleared') this.host.emit({ type: 'goal-status', goal: null })
      else {
        const result = goalSchema.safeParse(params.goal)
        if (result.success && result.data.threadId === this.id)
          this.host.emit({ type: 'goal-status', goal: result.data })
      }
      return
    }
    if (method === 'serverRequest/resolved') {
      if (params.threadId === this.id && (typeof params.requestId === 'string' || typeof params.requestId === 'number'))
        this.requests.get(params.requestId)?.abort()
      return
    }
    if (method === 'thread/reverted') {
      if (params.threadId === this.id) {
        const beforeTurnId = typeof params.beforeTurnId === 'string' ? params.beforeTurnId : undefined
        if (
          this.pendingLocalRevert?.threadId === this.id &&
          (!beforeTurnId || beforeTurnId === this.pendingLocalRevert.beforeTurnId)
        ) {
          this.pendingLocalRevert.notificationSeen = true
          return
        }
        if (
          this.pendingLocalRevertAck?.threadId === this.id &&
          (!beforeTurnId || beforeTurnId === this.pendingLocalRevertAck.beforeTurnId)
        ) {
          this.pendingLocalRevertAck = undefined
          return
        }
        this.host.emit({ type: 'thread-reverted', threadId: this.id, ...(beforeTurnId && { beforeTurnId }) })
      }
      return
    }
    if (method === 'turn/started' && params.threadId === this.id) {
      const { id } = z.object({ id: z.string() }).parse(params.turn)
      if (!this.turn?.expectsStart && !this.turn?.id) {
        if (this.options.headless || this.options.signal.aborted) return
        if (this.turn) this.finish()
        this.turn = {
          id,
          nativeStarted: true,
          controller: new AbortController(),
          compacting: false,
          approvalItems: new Map()
        }
        this.host.emit({ type: 'native-start', threadId: this.id })
      } else if (this.turn && !this.turn.id) this.bindTurn(this.turn, id)
      return
    }
    if (method === 'item/commandExecution/outputDelta') {
      if (
        typeof params.itemId === 'string' &&
        typeof params.delta === 'string' &&
        params.delta &&
        this.detachedCommands.has(params.itemId)
      ) {
        this.host.emit({ type: 'tool-output-delta', itemId: params.itemId, delta: params.delta })
        return
      }
    }
    if (method === 'item/completed') {
      const parsed = nativeItem.safeParse(params.item)
      if (parsed.success && parsed.data.type === 'commandExecution' && this.detachedCommands.delete(parsed.data.id)) {
        const failed = parsed.data.status === 'failed' || parsed.data.status === 'declined'
        this.host.emit({ type: 'tool-result', itemId: parsed.data.id, output: parsed.data, failed })
        return
      }
    }
    const turn = this.turn
    if (!turn || (params.turnId !== undefined && params.turnId !== turn.id)) return
    if (turn.manualCompaction) {
      this.observeManualCompaction(turn, method, params)
      return
    }
    switch (method) {
      case 'item/agentMessage/delta':
      case 'item/plan/delta':
        if (typeof params.itemId === 'string' && typeof params.delta === 'string' && params.delta)
          this.host.emit({
            type: 'text-append',
            itemId: params.itemId,
            kind: method === 'item/plan/delta' ? 'plan' : 'agentMessage',
            text: params.delta
          })
        break
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
        if (typeof params.itemId === 'string' && typeof params.delta === 'string' && params.delta)
          this.host.emit({ type: 'tool-output-delta', itemId: params.itemId, delta: params.delta })
        break
      case 'turn/plan/updated': {
        const plan = z
          .array(z.object({ step: z.string(), status: z.enum(['pending', 'inProgress', 'completed']) }))
          .safeParse(params.plan)
        if (turn.id && plan.success) this.host.emit({ type: 'plan', turnId: turn.id, steps: plan.data })
        break
      }
      case 'thread/tokenUsage/updated': {
        if (!turn.id || params.turnId !== turn.id) return
        const parsed = tokenUsageUpdate.safeParse(params.tokenUsage)
        if (!parsed.success) return
        const { total, last, modelContextWindow } = parsed.data
        this.lastUsage = total
        turn.usageBaseline ??= subtractTokens(total, last)
        this.host.emit({
          type: 'usage',
          threadId: this.id,
          model: this.thread.info.activeModel?.id,
          usage: turnUsage(total, turn.usageBaseline),
          lastRequest: {
            turnId: turn.id,
            inputTokens: last.inputTokens,
            modelContextWindow:
              modelContextWindow && modelContextWindow > 0 ? modelContextWindow : this.thread.modelContextWindow
          }
        })
        break
      }
      case 'item/started':
      case 'item/completed': {
        const item = nativeItem.parse(params.item)
        const complete = method === 'item/completed'
        if (item.type === 'userMessage' && params.turnId === turn.id && typeof turn.id === 'string') {
          if (
            turn.pendingPrefix &&
            (turn.pendingPrefix.inputId === undefined
              ? item.clientId == null
              : item.clientId === turn.pendingPrefix.inputId)
          ) {
            const { onPlaced } = turn.pendingPrefix
            turn.pendingPrefix = undefined
            onPlaced(turn.id)
          }
          if (!complete && typeof item.clientId === 'string') {
            const inputId = runtimeId<'input'>(item.clientId)
            const receipt = turn.steers?.get(inputId)
            if (receipt?.dispatched) {
              turn.steers?.delete(inputId)
              this.host.emit({ type: 'steer-boundary', inputIds: [inputId] })
              receipt.settle({ status: 'acknowledged', inputId, facts: ['accepted', 'placed'] })
              return
            }
          }
        }
        if (item.type === 'agentMessage' || item.type === 'plan') {
          const identity = {
            itemId: item.id,
            kind: item.type,
            phase: typeof item.phase === 'string' ? item.phase : undefined
          } as const
          this.host.emit(
            complete
              ? { type: 'text-finish', ...identity, text: typeof item.text === 'string' ? item.text : '' }
              : { type: 'text-open', ...identity }
          )
          return
        }
        if (item.type === 'contextCompaction') {
          this.compaction(turn, !complete)
          if (complete) this.host.emit({ type: 'text', text: 'Conversation context compacted.' })
          return
        }
        if (item.type === 'subAgentActivity') {
          this.observeSubAgentActivity(item)
          return
        }
        if (complete) turn.approvalItems.delete(item.id)
        else if (item.type === 'commandExecution' || item.type === 'fileChange') turn.approvalItems.set(item.id, item)
        if (item.type === 'commandExecution') {
          if (complete) turn.runningCommands?.delete(item.id)
          else (turn.runningCommands ??= new Map()).set(item.id, item)
        }
        if (!CODEX_TOOL_ITEM_TYPES.has(item.type)) return
        const failed =
          item.status === 'failed' ||
          item.status === 'declined' ||
          (item.type === 'dynamicToolCall' && item.success === false)
        const allMcps = [
          ...(this.options.threadMcp ? [this.options.threadMcp] : []),
          ...(this.options.threadMcps ?? []),
          ...(this.options.mcp ? [this.options.mcp] : []),
          ...(this.options.mcps ?? [])
        ]
        const mcp = item.type === 'mcpToolCall' ? allMcps.find((entry) => entry.name === item.server) : undefined
        if (mcp && item.type === 'mcpToolCall' && item.server === mcp.name && typeof item.tool === 'string') {
          const input =
            item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments) ? item.arguments : {}
          this.host.emit({ type: 'tool', itemId: item.id, name: `mcp__${mcp.name}__${item.tool}`, input })
          if (complete)
            this.host.emit({
              type: 'tool-result',
              itemId: item.id,
              output: (failed ? (item.error ?? item.result) : item.result) ?? item,
              failed
            })
        } else {
          this.host.emit({ type: 'tool', itemId: item.id, name: item.type, input: item })
          if (item.type === 'collabAgentToolCall') this.observeCollabToolCall(item)
          if (complete) this.host.emit({ type: 'tool-result', itemId: item.id, output: item, failed })
        }
        break
      }
      case 'thread/compacted':
        this.compaction(turn, false)
        break
      case 'turn/completed': {
        const event = completedTurn.parse(params.turn)
        if (event.id && event.id !== turn.id) return
        if (turn.compacting && event.status === 'failed')
          this.host.emit({ type: 'compaction-error', error: event.error?.message ?? 'Codex compaction failed' })
        else this.compaction(turn, false)
        this.finish(
          event.status === 'failed' ? new Error(event.error?.message ?? 'Codex turn failed') : undefined,
          event.status === 'interrupted' ? 'cancelled' : 'stop'
        )
        break
      }
      case 'error':
        if (params.willRetry !== true)
          this.finish(new Error(z.object({ message: z.string() }).parse(params.error).message))
    }
  }

  private notifyChildThread(threadId: string, method: string, params: Record<string, unknown>) {
    const child = this.childThreads.get(threadId)
    if (!child) return
    if (
      method === 'item/agentMessage/delta' ||
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/reasoning/textDelta'
    ) {
      if (typeof params.itemId === 'string' && typeof params.delta === 'string' && params.delta) {
        this.host.emit({
          type: 'subagent-text-delta',
          threadId,
          itemId: params.itemId,
          kind: method === 'item/agentMessage/delta' ? 'agentMessage' : 'reasoning',
          delta: params.delta
        })
      }
      return
    }
    if (method === 'item/started' || method === 'item/completed') {
      const parsed = nativeItem.safeParse(params.item)
      if (!parsed.success) return
      const complete = method === 'item/completed'
      const snapshot = `${complete ? 'done' : 'live'}:${JSON.stringify(parsed.data)}`
      if (child.seenItems.get(parsed.data.id) === snapshot) return
      child.seenItems.set(parsed.data.id, snapshot)
      this.host.emit({ type: 'subagent-item', threadId, item: parsed.data, complete })
      return
    }
    if (method === 'turn/completed') {
      void this.hydrateChildThread(threadId)
    }
  }

  private ensureChildThread(threadId: string): ChildThreadState {
    let child = this.childThreads.get(threadId)
    if (!child) {
      child = { threadId, status: 'running', seenItems: new Map() }
      this.childThreads.set(threadId, child)
    }
    return child
  }

  private startChildThreadPolling(child: ChildThreadState) {
    if (child.status !== 'running') {
      if (child.polling) {
        clearInterval(child.polling)
        child.polling = undefined
      }
      void this.hydrateChildThread(child.threadId)
      return
    }
    if (!child.polling && !this.options.signal.aborted) {
      child.polling = setInterval(() => {
        void this.hydrateChildThread(child.threadId, false)
      }, SUBAGENT_POLL_INTERVAL_MS)
      child.polling.unref?.()
    }
    void this.hydrateChildThread(child.threadId)
  }

  private async hydrateChildThread(threadId: string, queueIfReading = true) {
    const child = this.childThreads.get(threadId)
    if (!child || this.options.signal.aborted) return
    if (child.reading) {
      if (queueIfReading) child.hydratePending = true
      return
    }
    child.reading = true
    try {
      do {
        child.hydratePending = false
        try {
          const { thread } = await this.client.request('thread/read', { threadId, includeTurns: true })
          if (this.options.signal.aborted || this.childThreads.get(threadId) !== child) return
          for (const turn of thread.turns) {
            const turnDone = turn.status !== undefined && turn.status !== 'inProgress'
            for (const item of turn.items) {
              const itemStatus = typeof item.status === 'string' ? item.status : undefined
              const complete = turnDone || (itemStatus !== undefined && itemStatus !== 'inProgress')
              const snapshot = `${complete ? 'done' : 'live'}:${JSON.stringify(item)}`
              if (child.seenItems.get(item.id) === snapshot) continue
              child.seenItems.set(item.id, snapshot)
              this.host.emit({ type: 'subagent-item', threadId, item, complete })
            }
          }
        } catch {
          // Child threads may not have materialized a rollout immediately on creation.
        }
      } while (child.hydratePending && !this.options.signal.aborted && this.childThreads.get(threadId) === child)
    } finally {
      child.reading = false
    }
  }

  private observeCollabToolCall(item: Record<string, unknown>) {
    const tool = typeof item.tool === 'string' ? item.tool : undefined
    const prompt = typeof item.prompt === 'string' && item.prompt.trim() ? item.prompt.trim() : undefined
    const model = typeof item.model === 'string' && item.model.trim() ? item.model.trim() : undefined
    const receiverIds = Array.isArray(item.receiverThreadIds)
      ? item.receiverThreadIds.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : []
    const states =
      item.agentsStates && typeof item.agentsStates === 'object' && !Array.isArray(item.agentsStates)
        ? (item.agentsStates as Record<string, unknown>)
        : {}
    const targets = new Set([...receiverIds, ...Object.keys(states)])
    for (const threadId of targets) {
      if (threadId === this.id) continue
      const child = this.ensureChildThread(threadId)
      if (
        !child.parentToolCallId ||
        (!child.ownedByActivityTool && (child.parentToolCallId.startsWith('subagent:') || tool === 'spawnAgent'))
      ) {
        child.parentToolCallId = String(item.id)
      }
      if (prompt && !child.prompt) child.prompt = prompt
      if (model && !child.model) child.model = model
      const state = states[threadId]
      if (state && typeof state === 'object' && !Array.isArray(state)) {
        const record = state as { status?: unknown; message?: unknown }
        if (record.status !== undefined) child.status = mapCollabAgentStatus(record.status)
        if (typeof record.message === 'string' && record.message.trim()) child.message = record.message.trim()
      }
      this.host.emit({
        type: 'subagent-update',
        threadId,
        ...(child.parentToolCallId && { parentToolCallId: child.parentToolCallId }),
        ...(child.title && { title: child.title }),
        ...(child.prompt && { prompt: child.prompt }),
        ...(child.model && { model: child.model }),
        status: child.status,
        ...(child.message && { message: child.message })
      })
      this.startChildThreadPolling(child)
    }
  }

  private observeSubAgentActivity(item: Record<string, unknown>) {
    const threadId = typeof item.agentThreadId === 'string' ? item.agentThreadId : undefined
    if (!threadId || threadId === this.id) return
    const child = this.ensureChildThread(threadId)
    const itemId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : undefined
    const agentPath = typeof item.agentPath === 'string' ? item.agentPath.trim() : undefined
    const pathTitle = agentPath ? agentPath.split('/').filter(Boolean).pop() || agentPath : undefined
    if (pathTitle) child.title = pathTitle
    if (typeof item.model === 'string' && item.model.trim()) child.model = item.model.trim()
    switch (item.kind) {
      case 'completed':
        child.status = 'completed'
        break
      case 'interrupted':
        child.status = 'interrupted'
        break
      case 'started':
        if (itemId && !child.ownedByActivityTool && child.parentToolCallId?.startsWith('subagent:')) {
          child.parentToolCallId = itemId
        }
        if (child.status !== 'completed' && child.status !== 'failed') child.status = 'running'
        break
      case 'interacted':
        if (child.status !== 'completed' && child.status !== 'failed') child.status = 'running'
        break
    }
    const ownerId = itemId ?? `subagent:${threadId}`
    if (!child.parentToolCallId) {
      child.parentToolCallId = ownerId
      child.ownedByActivityTool = true
      this.host.emit({
        type: 'tool',
        itemId: ownerId,
        name: 'subAgentActivity',
        input: { ...item, id: ownerId }
      })
    }
    this.host.emit({
      type: 'subagent-update',
      threadId,
      ...(child.parentToolCallId && { parentToolCallId: child.parentToolCallId }),
      ...(child.title && { title: child.title }),
      ...(child.prompt && { prompt: child.prompt }),
      ...(child.model && { model: child.model }),
      status: child.status,
      ...(child.message && { message: child.message })
    })
    if (
      child.ownedByActivityTool &&
      !child.activityToolCompleted &&
      (item.kind === 'completed' || item.kind === 'interrupted')
    ) {
      child.activityToolCompleted = true
      this.host.emit({
        type: 'tool-result',
        itemId: child.parentToolCallId,
        output: {
          ...item,
          id: child.parentToolCallId,
          ...(child.title && { title: child.title }),
          ...(child.model && { model: child.model }),
          status: child.status
        },
        failed: item.kind === 'interrupted'
      })
    }
    this.startChildThreadPolling(child)
  }

  private stopChildPolling() {
    for (const child of this.childThreads.values()) {
      if (child.polling) {
        clearInterval(child.polling)
        child.polling = undefined
      }
    }
  }

  private clearChildThreads() {
    this.stopChildPolling()
    this.childThreads.clear()
  }

  private compaction(turn: ActiveTurn, active: boolean) {
    if (turn.compacting === active) return
    turn.compacting = active
    this.host.emit({ type: active ? 'compaction-start' : 'compaction-complete' })
  }

  private finish(error?: Error, reason: 'stop' | 'cancelled' = 'stop', publish = true) {
    const turn = this.turn
    if (!turn) return
    this.turn = undefined
    this.stopChildPolling()
    if (reason === 'cancelled') turn.interruptRequested = true
    if (turn.runningCommands?.size) {
      if (reason !== 'cancelled' && !this.options.signal.aborted) {
        for (const [itemId, item] of turn.runningCommands) this.detachedCommands.set(itemId, item)
      }
      turn.runningCommands.clear()
    }
    for (const [inputId, steer] of turn.steers ?? [])
      steer.settle(
        steer.dispatched
          ? {
              status: 'unknown',
              inputId,
              error: { operation: 'steer', code: 'missing-echo', message: 'Codex did not confirm input delivery' }
            }
          : endedSteer(turn, inputId)
      )
    turn.steers?.clear()
    turn.controller.abort()
    if (turn.manualCompaction) {
      turn.manualCompaction.settle({
        status: 'unknown',
        error: {
          operation: 'compact',
          code: 'missing-receipt',
          message: error?.message ?? 'Codex compaction ended without confirmation'
        }
      })
      return
    }
    if (!publish) return
    this.host.emit({
      type: 'finished',
      error: error ?? (reason === 'stop' ? turn.unattendedDenial : undefined),
      reason
    })
    if (turn.nativeStarted) this.host.emit({ type: 'native-finish' })
  }

  private switchThread(turn: ActiveTurn, threadId: string, text: string, preservesHistory = false) {
    turn.controller.signal.throwIfAborted()
    this.assertAvailable(threadId)
    this.clearChildThreads()
    this.detachedCommands.clear()
    this.pendingLocalRevertAck = undefined
    this.thread.id = threadId
    this.thread.collaboration = undefined
    const collaboration = this.controls.collaboration
    this.controls = new CodexControls()
    this.controls.collaboration = collaboration
    this.controlDiscovery = undefined
    this.lastUsage = undefined
    this.host.emit({ type: 'thread-changed', threadId, ...(preservesHistory ? { preservesHistory: true } : {}) })
    if (turn.commandFeedback) turn.commandFeedback.text = text
    else this.host.emit({ type: 'text', text })
    this.finish()
  }

  private async refreshControlsAfterSwitch() {
    const threadId = this.id
    await this.loadControls()
    if (this.commandsObserved && threadId === this.id && !this.options.signal.aborted) {
      const commands = await this.listCommands()
      if (threadId === this.id && !this.options.signal.aborted) this.host.emit({ type: 'supported-commands', commands })
    }
  }

  private bindTurn(turn: ActiveTurn, id: string) {
    if (this.turn !== turn || turn.id) return
    turn.id = id
    if (turn.commandFeedback) {
      turn.nativeStarted = true
      this.host.emit({ type: 'native-start', threadId: this.id, interactive: true })
    }
    if (turn.interruptRequested) void this.interrupt().catch(() => {})
  }

  async steer(inputId: InputId, read: () => Promise<readonly Content[]>): Promise<SubmitResult> {
    const turn = this.turn
    if (
      !turn?.id ||
      this.options.signal.aborted ||
      this.options.headless ||
      turn.compacting ||
      turn.manualCompaction ||
      !this.client.atLeast(172)
    )
      return rejectedSteer(inputId, 'unavailable', 'Codex has no steerable turn')
    if (turn.interruptRequested) return endedSteer(turn, inputId)

    const steers = (turn.steers ??= new Map())
    if (steers.has(inputId))
      return {
        status: 'unknown',
        inputId,
        error: { operation: 'steer', code: 'duplicate-input', message: 'Codex already has this input' }
      }
    const receipt = Promise.withResolvers<SubmitResult>()
    const steer = { dispatched: false, settle: receipt.resolve }
    const expectedTurnId = turn.id
    steers.set(inputId, steer)
    const dispatch = async () => {
      try {
        const input = (await read()).map(toNativeInput)
        if (steers.get(inputId) !== steer) return
        if (this.turn !== turn || turn.interruptRequested || this.options.signal.aborted) {
          steers.delete(inputId)
          receipt.resolve(endedSteer(turn, inputId))
          return
        }
        steer.dispatched = true
        await this.client.request('turn/steer', {
          threadId: this.id,
          expectedTurnId,
          clientUserMessageId: inputId,
          input
        })
      } catch (error) {
        if (steers.get(inputId) !== steer) return
        if (!steer.dispatched) {
          steers.delete(inputId)
          receipt.resolve(
            rejectedSteer(inputId, 'not-dispatched', error instanceof Error ? error.message : String(error))
          )
          return
        }
        if (error instanceof CodexRequestError && (error.code === -32601 || error.code === -32602)) {
          steers.delete(inputId)
          receipt.resolve(rejectedSteer(inputId, 'refused', error.message))
        }
      }
    }
    void dispatch()
    return receipt.promise
  }

  async compact(): Promise<OperationResult<void>> {
    if (this.closing || this.turn || this.options.signal.aborted || this.options.headless)
      return {
        status: 'rejected',
        error: { operation: 'compact', code: 'unavailable', message: 'Codex is unavailable or busy' }
      }
    const turn: ActiveTurn = { controller: new AbortController(), compacting: false, approvalItems: new Map() }
    this.turn = turn
    try {
      return await this.runManualCompaction(turn)
    } finally {
      if (this.turn === turn) {
        this.turn = undefined
        turn.controller.abort()
      }
    }
  }

  private async runManualCompaction(turn: ActiveTurn): Promise<OperationResult<void>> {
    const terminal = Promise.withResolvers<OperationResult<void>>()
    turn.expectsStart = true
    turn.manualCompaction = { settle: terminal.resolve }
    void this.client.request('thread/compact/start', { threadId: this.id }).catch((error: unknown) => {
      const missing = isMissingRollout(error)
      const refused = error instanceof CodexRequestError && (error.code === -32601 || error.code === -32602)
      terminal.resolve({
        status: missing || refused ? 'rejected' : 'unknown',
        error: {
          operation: 'compact',
          code: missing ? 'empty-history' : refused ? 'refused' : 'missing-receipt',
          message: error instanceof Error ? error.message : String(error)
        }
      })
    })
    try {
      return await terminal.promise
    } finally {
      turn.manualCompaction = undefined
      turn.expectsStart = false
    }
  }

  private observeManualCompaction(turn: ActiveTurn, method: string, params: Record<string, unknown>): void {
    const operation = turn.manualCompaction
    if (!operation || params.threadId !== this.id) return
    if (method === 'error' && params.willRetry !== true) {
      const error = z.object({ message: z.string() }).parse(params.error)
      operation.settle({
        status: 'unknown',
        error: { operation: 'compact', code: 'native-error', message: error.message }
      })
      return
    }
    if (turn.id && params.turnId === turn.id && (method === 'item/started' || method === 'item/completed')) {
      const item = nativeItem.parse(params.item)
      if (item.type !== 'contextCompaction') return
      if (method === 'item/started') operation.itemId ??= item.id
      else if (operation.itemId === item.id) operation.completed = true
      return
    }
    if (method !== 'turn/completed') return
    const event = completedTurn.parse(params.turn)
    if (!turn.id || event.id !== turn.id) return
    if (event.status === 'completed' && operation.completed) {
      operation.settle({ status: 'confirmed', value: undefined })
    } else {
      const code =
        event.status === 'interrupted' ? 'cancelled' : event.status === 'failed' ? 'failed' : 'missing-receipt'
      operation.settle({
        status: code === 'missing-receipt' ? 'unknown' : 'rejected',
        error: { operation: 'compact', code, message: event.error?.message ?? 'Codex did not complete compaction' }
      })
    }
  }

  async executeCommand(command: RuntimeCommandInvocation): Promise<string | undefined> {
    const args = command.args.trim()
    if (command.name.toLowerCase() === 'goal' && goalControls.some((control) => control === args)) {
      const controls = this.controls
      await this.loadControls()
      this.options.signal.throwIfAborted()
      if (controls !== this.controls || !controls.goals) throw new Error('/goal is unavailable in this Codex session.')
      return this.goalCommand(args)
    }
    const feedback: CommandFeedback = {}
    await this.dispatch([{ type: 'text', text: formatRuntimeCommand(command) }], command.inputId, feedback)
    return feedback.text
  }

  async send(
    content: readonly Content[],
    inputId?: string,
    options?: { prefixContent?: readonly Content[]; onPrefixPlaced?: (turnId: string) => void }
  ) {
    await this.dispatch(content, inputId, undefined, options?.prefixContent, options?.onPrefixPlaced)
  }

  private async dispatch(
    content: readonly Content[],
    inputId?: string,
    commandFeedback?: CommandFeedback,
    prefixContent?: readonly Content[],
    onPrefixPlaced?: (turnId: string) => void
  ) {
    this.requireIdle()
    this.pendingLocalRevertAck = undefined
    const turn: ActiveTurn = {
      controller: new AbortController(),
      compacting: false,
      approvalItems: new Map(),
      commandFeedback
    }
    this.turn = turn
    const text =
      !this.options.headless && content.length === 1 && content[0]?.type === 'text' ? content[0].text.trim() : undefined
    try {
      let promptText: string | undefined
      let skillInput: Extract<CodexRequestParams['turn/start']['input'][number], { type: 'skill' }> | undefined
      const match = text?.match(/^\/(\S+)(?:\s+([\s\S]*))?$/)
      if (match) {
        const [, name, args = ''] = match
        const definition = findCodexCommand(CodexSession.registry, name)
        if (definition?.available) {
          await this.loadControls()
          if (this.turn !== turn) return
        }
        const command = definition?.available && !definition.available(this) ? undefined : definition
        if (command && (!args || command.argumentHint !== undefined)) {
          const result = await command.run(this, turn, args)
          if (this.turn !== turn) return
          if (typeof result === 'string') {
            if (commandFeedback) commandFeedback.text = result
            else this.host.emit({ type: 'text', text: result })
            this.finish()
            return
          }
          if ('running' in result) return
          promptText = result.prompt
        } else if (!command) {
          const skill = (await this.skills.list()).get(name)
          if (this.turn !== turn) return
          if (skill) {
            skillInput = { type: 'skill', name: skill.name, path: skill.path }
            promptText = args || `Use the ${skill.name} skill.`
          } else if (definition?.available) {
            if (commandFeedback) throw new Error(`/${name} is unavailable in this Codex session.`)
            this.host.emit({ type: 'text', text: `/${name} is unavailable in this Codex session.` })
            this.finish()
            return
          }
        }
      }
      if (commandFeedback && promptText === undefined) throw new Error('Codex slash command is unavailable')
      const input =
        promptText === undefined ? content.map(toNativeInput) : [toNativeInput({ type: 'text', text: promptText })]
      if (skillInput) input.unshift(skillInput)
      if (prefixContent?.length) input.unshift(...prefixContent.map(toNativeInput))
      if (this.controls.collaboration) {
        await this.loadControls()
        if (this.turn !== turn) return
      }
      if (prefixContent?.length && onPrefixPlaced) {
        turn.pendingPrefix = { inputId, onPlaced: onPrefixPlaced }
      }
      turn.expectsStart = true
      const effort = this.thread.info.thoughtLevel?.currentValue
      const mode = this.controls.collaboration === 'plan' ? 'readOnly' : this.modeOverride
      // The legacy workspace mode inherits Codex's startup reviewer after an explicit override.
      const approvalsReviewer =
        mode === 'workspace' && !this.options.headless ? this.thread.nativeApprovalsReviewer : undefined
      await this.client.request(
        'turn/start',
        {
          clientUserMessageId: inputId,
          ...this.controls.turnSettings(
            this.thread.info.activeModel?.id,
            this.effortOverride ?? (effort === 'default' ? undefined : effort)
          ),
          threadId: this.id,
          input,
          ...(this.options.headless ? UNATTENDED_TURN_MODE : mode ? CODEX_TURN_MODE_PARAMS[mode] : {}),
          ...(approvalsReviewer && { approvalsReviewer }),
          ...(this.effortOverride && { effort: this.effortOverride }),
          ...(this.options.outputSchema !== undefined &&
            !commandFeedback && { outputSchema: this.options.outputSchema })
        },
        ({ turn: native }) => {
          this.bindTurn(turn, native.id)
        }
      )
    } catch (error) {
      if (this.turn === turn) this.finish(error instanceof Error ? error : new Error(String(error)))
      if (commandFeedback && !turn.nativeStarted) throw error
    }
  }

  private static readonly registry: readonly CommandDefinition<CodexSession, ActiveTurn>[] = [
    {
      name: 'clear',
      aliases: ['new'],
      description: 'Start a new conversation with empty context',
      requiresIdle: true,
      async run(session, turn) {
        await session.client.request('thread/start', session.thread.params, ({ thread }) =>
          session.switchThread(turn, thread.id, 'Started a new conversation with empty context.')
        )
        void session.refreshControlsAfterSwitch()
        return { running: true }
      }
    },
    {
      name: 'compact',
      description: 'Free up context by summarizing the conversation so far',
      argumentHint: '',
      async run(session, turn) {
        session.compaction(turn, true)
        const result = await session.runManualCompaction(turn)
        if (result.status === 'confirmed' || result.error.code === 'empty-history') {
          session.compaction(turn, false)
          return result.status === 'confirmed'
            ? 'Conversation context compacted.'
            : 'Nothing to compact yet — send a message first.'
        }
        turn.compacting = false
        session.host.emit({ type: 'compaction-error', error: result.error.message })
        throw new Error(result.error.message)
      }
    },
    {
      name: 'usage',
      description: 'Show session token usage',
      run: (session) => session.describeUsage(false)
    },
    {
      name: 'status',
      description: 'Show current session configuration and token usage',
      run: (session) => session.describeUsage(true)
    },
    {
      name: 'review',
      description: 'Review current changes and find issues',
      argumentHint: '[instructions]',
      async run(session, turn, instructions) {
        turn.expectsStart = true
        await session.client.request(
          'review/start',
          {
            threadId: session.id,
            target: instructions ? { type: 'custom', instructions } : { type: 'uncommittedChanges' }
          },
          ({ turn: native }) => session.bindTurn(turn, native.id)
        )
        return { running: true }
      }
    },
    {
      name: 'diff',
      description: 'Show git diff or working tree status',
      async run(session) {
        const cwd = session.options.cwd
        const diff =
          (await session.client.request('gitDiffToRemote', { cwd }).catch(() => null))?.diff.trim() ||
          (
            await session.client
              .request('command/exec', { command: ['git', 'status', '--short'], cwd })
              .catch(() => null)
          )?.stdout.trim()
        return diff ? '```diff\n' + diff + '\n```' : 'No git diff reported.'
      }
    },
    {
      name: 'init',
      description: 'Create an AGENTS.md file with instructions for Codex',
      argumentHint: '[instructions]',
      submitAsMessage: true,
      run: (_session, _turn, args) => ({
        prompt:
          `Create or update an AGENTS.md file with project architecture, build/test commands, and conventions. ${args}`.trim()
      })
    },
    {
      name: 'mcp',
      description: 'List MCP tools and server status',
      async run(session) {
        const catalog = await session.client.request('mcpServerStatus/list', {}).catch(() => null)
        return (
          catalog?.data
            .map((s) => `- **${s.name}**: ${Object.keys(s.tools ?? {}).length} tools (${s.authStatus ?? 'ready'})`)
            .join('\n') || 'No MCP servers configured in Codex.'
        )
      }
    },
    {
      name: 'skills',
      description: 'List skills available to Codex in this workspace',
      async run(session) {
        const skills = await session.listSkillCommands()
        return (
          skills.map((s) => `- **/${s.name}**${s.description ? `: ${s.description}` : ''}`).join('\n') ||
          'No Codex skills discovered in this workspace.'
        )
      }
    },
    {
      name: 'plan',
      description: 'Enter Plan mode, or leave it with /plan off',
      argumentHint: '[task | off]',
      subcommands: ['off'],
      available: (session) => session.controls.plan,
      run(session, _turn, task) {
        const mode = session.thread.info.mode.currentValue
        session.selectMode(task === 'off' ? (mode === 'readOnly' ? 'workspace' : mode) : 'readOnly')
        session.host.emit({ type: 'options-changed' })
        return task === 'off' ? 'Left Plan mode.' : task ? { prompt: task } : 'Entered Plan mode.'
      }
    },
    {
      name: 'goal',
      description: 'Read, set, pause, resume or clear the thread goal',
      argumentHint: '[objective | pause | resume | clear]',
      goalStatus: true,
      subcommands: [...goalControls],
      available: (session) => session.controls.goals,
      run(session, _turn, args) {
        return session.goalCommand(args)
      }
    },
    {
      name: 'fork',
      description: 'Fork the current chat into a new thread',
      async run(session, turn) {
        try {
          await session.client.request(
            'thread/fork',
            {
              threadId: session.id,
              ...((session.options.threadMcp || session.options.threadMcps?.length) && {
                config: session.thread.params.config
              }),
              ...(session.client.atLeast(145) && { excludeTurns: true })
            },
            ({ thread }) => session.switchThread(turn, thread.id, `Forked into thread ${thread.id}.`, true)
          )
          void session.refreshControlsAfterSwitch()
          return { running: true }
        } catch (error) {
          if (!isMissingRollout(error)) throw error
          return 'Send at least one message before forking this conversation.'
        }
      }
    },
    {
      name: 'undo',
      description: 'Undo the last turn in the current thread',
      async run(session, turn) {
        const threadId = session.id
        const {
          data: [last]
        } = await session.client.request('thread/turns/list', {
          threadId,
          limit: 1,
          sortDirection: 'desc',
          itemsView: 'summary'
        })
        turn.controller.signal.throwIfAborted()
        if (!last) return 'No previous turn to undo in this session.'
        session.options.signal.throwIfAborted()
        if (session.id !== threadId || last.status === 'inProgress')
          throw new Error('Cannot undo an active or changed thread')
        session.pendingLocalRevertAck = undefined
        const localRevert = { threadId, beforeTurnId: last.id, notificationSeen: false }
        session.pendingLocalRevert = localRevert
        try {
          await session.client.request('thread/revert', { threadId, beforeTurnId: last.id }, () => {
            if (session.pendingLocalRevert === localRevert) session.pendingLocalRevert = undefined
            if (!localRevert.notificationSeen) {
              session.pendingLocalRevertAck = { threadId, beforeTurnId: last.id }
            }
            session.host.emit({ type: 'thread-reverted', threadId, beforeTurnId: last.id })
          })
        } catch (error) {
          if (session.pendingLocalRevert === localRevert) session.pendingLocalRevert = undefined
          if (localRevert.notificationSeen) {
            session.host.emit({ type: 'thread-reverted', threadId })
          }
          throw error
        }
        turn.controller.signal.throwIfAborted()
        return 'Reverted the last turn.'
      }
    },
    {
      name: 'rename',
      description: 'Rename the current thread',
      argumentHint: '<name>',
      async run(session, turn, name) {
        if (!name) return 'Usage: /rename <name>'
        await session.client.request('thread/name/set', { threadId: session.id, name }).catch((error) => {
          if (!isMissingRollout(error)) throw error
        })
        turn.controller.signal.throwIfAborted()
        session.host.emit({ type: 'session-title', title: name })
        return `Renamed thread to "${name}".`
      }
    }
  ]

  private command(name: string) {
    const command = findCodexCommand(CodexSession.registry, name)
    return command?.available && !command.available(this) ? undefined : command
  }

  static listBuiltinCommands(session?: CodexSession): CodexCommand[] {
    return CodexSession.registry
      .filter((cmd) => !cmd.available || (session && cmd.available(session)))
      .map(({ name, aliases, description, argumentHint, subcommands, goalStatus, requiresIdle, submitAsMessage }) => ({
        name,
        description,
        argumentHint: argumentHint ?? '',
        ...(aliases && { aliases: [...aliases] }),
        ...(subcommands && { subcommands: [...subcommands] }),
        ...(goalStatus && { goalStatus }),
        ...(requiresIdle && { requiresIdle }),
        ...(submitAsMessage && { submitAsMessage }),
        builtin: true
      }))
  }

  private async describeUsage(includeStatus: boolean) {
    const usage = await this.client.request('account/usage/read', { threadId: this.id }).catch(() => null)
    const total = this.lastUsage
    const lines = includeStatus ? [`Thread ID: ${this.id}`, `Working directory: ${this.options.cwd}`] : []
    if (this.thread.info.activeModel) lines.push('Model: ' + this.thread.info.activeModel.id)
    lines.push(
      total
        ? `Thread tokens: ${total.totalTokens} total (${total.inputTokens} input, ${total.outputTokens} output, ${total.cachedInputTokens} cached)`
        : usage
          ? `Usage: ${JSON.stringify(usage)}`
          : 'No token usage recorded for this session yet.'
    )
    return lines.join('\n')
  }

  async interrupt() {
    const turn = this.turn
    if (!turn) return
    if (!turn.id && !turn.expectsStart) {
      this.finish(undefined, 'cancelled')
      return
    }
    if (turn.interruptRequested && !turn.id) return
    turn.interruptRequested = true
    for (const [inputId, steer] of turn.steers ?? []) {
      if (steer.dispatched) continue
      turn.steers?.delete(inputId)
      steer.settle(endedSteer(turn, inputId))
    }
    if (turn.id) {
      /**
       * @quirk codex-approval-cancel-before-interrupt: Flush pending approval cancellation replies to stdio before turn/interrupt
       * @why Codex App Server can finish an interrupted turn and trigger process exit before async server-request cancellation replies are written
       * @revisit When Codex App Server drains outstanding server-request responses before acknowledging turn/interrupt
       */
      if (this.options.signal.aborted) await this.client.flushServerReplies(this.shared ? this.id : undefined)
      if (this.turn === turn) await this.client.request('turn/interrupt', { threadId: this.id, turnId: turn.id })
    }
  }
}

function rejectedSteer(inputId: InputId, code: string, message: string): SubmitResult {
  return { status: 'rejected', inputId, error: { operation: 'steer', code, message } }
}

function endedSteer(turn: ActiveTurn, inputId: InputId): SubmitResult {
  return turn.interruptRequested
    ? rejectedSteer(inputId, 'cancelled-before-dispatch', 'Codex stopped before dispatching the input')
    : rejectedSteer(inputId, 'turn-ended', 'The original Codex turn ended')
}

export const codexRuntimeCapabilities: RuntimeCapabilities = {
  mcpTransports: ['http', 'stdio'],
  resumeSemantics: { mcpServersMode: 'replace' }
}

export const listCodexBuiltinCommands = CodexSession.listBuiltinCommands
export type { CodexCommand } from './commands'

export {
  CodexThreadReloadRequired,
  CodexRestoreError,
  describeCodexModel,
  type CodexThreadRestore
} from './configuration'

function toNativeInput(part: Content): CodexRequestParams['turn/start']['input'][number] {
  return part.type === 'image'
    ? { type: 'image', url: `data:${part.mimeType};base64,${part.data}` }
    : { type: 'text', text: part.text, text_elements: [] }
}
