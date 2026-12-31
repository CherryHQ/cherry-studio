import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import type * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import { type CherryInternalEventPublisher, internalEventRegistry } from '@main/ai/mcp/events/internalEventRegistry'
import { BaseService, DependsOn, Emitter, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { defineUtilityProcess } from '@main/core/utilityProcess/defineUtilityProcess'
import type { UtilityProcessInstance } from '@main/core/utilityProcess/types'
import { findExecutableInEnv, autoDiscoverGitBash } from '@main/utils/commandResolver'
import { getRawShellEnv } from '@main/utils/shellEnv'
import type { terminalViewAction } from '@shared/ipc/schemas/terminal'
import type { WindowId } from '@shared/ipc/types'
import {
  isIdleUserTerminal,
  type TerminalViewFrame,
  type GhosttyTheme,
  type TerminalResourceView,
  type TerminalViewLayout
} from '@shared/types/terminal'

import {
  terminalConversationId,
  terminalGeneration,
  terminalLaunch,
  terminalOperationId,
  terminalResourceId,
  type TerminalCommand,
  type TerminalContext,
  type TerminalConversationId,
  type TerminalHostContract,
  type TerminalHostIdentity,
  type TerminalHostInit,
  type TerminalLaunch,
  type TerminalMutation,
  type TerminalReceipt,
  type TerminalResourceId,
  snapshotTerminalResource,
  type TerminalResourceState,
  type TerminalRetention
} from './contracts'
import { TerminalCapture, type TerminalOutputSource } from './TerminalCapture'

const logger = loggerService.withContext('TerminalService')
const MAX_MATCHER_PATTERN_LENGTH = 512
const MAX_MATCHER_BUFFER_CHARS = 16 * 1024
// Completed captures are bounded independently per conversation and globally; active, waiting,
// cleanup-unconfirmed and viewed executions keep their suffix until they settle.
const MAX_RETAINED_COMPLETED_OUTPUTS = 512
const MAX_RETAINED_COMPLETED_OUTPUTS_PER_CONVERSATION = 64
const MAX_RETAINED_SCREEN_BYTES = 32 * 1024 * 1024

declare module '@main/ai/mcp/events/internalEventRegistry' {
  interface CherryInternalEventRegistry {
    'terminal.exited': {
      resourceId: string
      conversationId: string
      exitCode?: number | null
      signal?: number | string | null
    }
    'terminal.output_matched': {
      resourceId: string
      conversationId: string
      pattern: string
      line: string
      source: 'stdout' | 'stderr' | 'terminal'
    }
  }
}

interface TerminalMatcherStreamState {
  decoder: StringDecoder
  remainder: string
}

interface TerminalOutputMatcher {
  pattern: string
  regex: RegExp
  resourceId?: string
  conversationId?: string
  streamStates: Map<string, Map<TerminalOutputSource, TerminalMatcherStreamState>>
  emit: (payload: {
    resourceId: string
    conversationId: string
    pattern: string
    line: string
    source: TerminalOutputSource
  }) => void
}
const definition = defineUtilityProcess<TerminalHostContract, TerminalHostInit>({
  id: 'terminal.host',
  entry: 'terminal-host',
  cancellation: 'cooperative'
})
const limits = { maxFrameBytes: 64 * 1024, maxBufferedBytes: 256 * 1024, maxBufferedFrames: 8, maxPendingWrites: 2 }
// Allow the five-second scope close deadline plus time for the final IPC reply.
const recoverySealTimeoutMs = 5500
/**
 * @quirk terminal-host-idle-grace: Keep idle ready Hosts warm for 15s via unref'd timer before retiring
 * @why Immediate recycle caused consecutive Agent Bash pipe calls to spawn ~32 terminal.host utility processes per minute
 * @revisit Utility-process spawn cost becomes negligible or Agent Bash shares a lower-overhead transport
 */
const DEFAULT_HOST_IDLE_GRACE_MS = 15_000
const userTerminalContextId = 'user-terminal'
export interface TerminalLease {
  conversationId: TerminalConversationId
  context: TerminalContext
  workspaceRevision: number
}
export interface TerminalResourceRef {
  host: TerminalHostIdentity
  id: TerminalResourceId
}
interface Execution {
  reservation?: { context: TerminalLease['context']; turnId: string; cancelled: boolean }
  ref: TerminalResourceRef
  kind: TerminalLaunch['kind']
  state?: TerminalResourceState
  toolCallId?: string
  toolTaskId?: string
  usageId?: string
  output: TerminalCapture
  activeWaits: number
  completedOrder?: number
  ready: Promise<TerminalReceipt>
  onOutput?: (data: Uint8Array, truncated: boolean, source: 'stdout' | 'stderr' | 'terminal') => void
  outputError?: unknown
  screen?: TerminalViewFrame[]
}
interface Binding {
  signature: string
  execution: Execution
}
interface Host {
  identity: TerminalHostIdentity
  instance: UtilityProcessInstance<TerminalHostContract>
  ready: Promise<void>
  sequence: number
  admissionRevision: number
  pending: number
  resources: Set<TerminalResourceId>
  phase: 'starting' | 'ready' | 'closing' | 'lost'
  observer: AbortController
  retirement?: Promise<void>
  idleTimer?: ReturnType<typeof setTimeout>
}
interface Conversation {
  id: TerminalConversationId
  sealed: boolean
  revision: number
  workspaceRevision: number
  changingWorkspace: boolean
  admissions: number
  preparations: Set<Promise<void>>
  contexts: Map<string, TerminalContext>
  bindings: Map<string, Binding>
  mutations: Map<string, { signature: string; receipt?: Promise<TerminalReceipt> }>
  settledMutations: string[]
  executions: Map<TerminalResourceId, Execution>
  host?: Host
}

export interface TerminalServiceOptions {
  maxRetainedCompletedOutputs?: number
  maxRetainedCompletedOutputsPerConversation?: number
  hostIdleGraceMs?: number
}

@Injectable('TerminalService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['UtilityProcessManager', 'AgentWorkspaceStorageService'])
export class TerminalService extends BaseService {
  private readonly maxRetainedCompletedOutputs: number
  private readonly maxRetainedCompletedOutputsPerConversation: number
  private readonly hostIdleGraceMs: number
  private readonly changes = new Emitter<TerminalConversationId>()
  readonly onDidChange = this.changes.event
  private readonly resourceStates = new Emitter<TerminalResourceState>()
  readonly onResourceState = this.resourceStates.event
  private readonly closedConversations = new Emitter<TerminalConversationId>()
  readonly onConversationClosed = this.closedConversations.event
  private readonly views = new Map<
    string,
    {
      owner: WindowId
      ref: TerminalResourceRef
      pending: boolean
      lastOperation: number
      offset: number
      notify: boolean
    }
  >()
  private readonly controllingViews = new Map<TerminalResourceId, string>()
  private readonly windows = new Set<WindowId>()
  private readonly conversations = new Map<TerminalConversationId, Conversation>()
  private readonly hosts = new Set<Host>()
  private readonly outputMatchers = new Set<TerminalOutputMatcher>()
  private terminalExitedPublisher?: CherryInternalEventPublisher<{
    resourceId: string
    conversationId: string
    exitCode?: number | null
    signal?: number | string | null
  }>
  private accepting = true
  private nextContextRevision = 0
  private pending = 0
  private screenBytes = 0
  private completedOutputSequence = 0

  constructor(options: TerminalServiceOptions = {}) {
    super()
    this.maxRetainedCompletedOutputs = options.maxRetainedCompletedOutputs ?? MAX_RETAINED_COMPLETED_OUTPUTS
    this.maxRetainedCompletedOutputsPerConversation =
      options.maxRetainedCompletedOutputsPerConversation ?? MAX_RETAINED_COMPLETED_OUTPUTS_PER_CONVERSATION
    this.hostIdleGraceMs = Math.max(0, options.hostIdleGraceMs ?? DEFAULT_HOST_IDLE_GRACE_MS)
  }

  protected override onDestroy() {
    this.changes.dispose()
    this.resourceStates.dispose()
    this.closedConversations.dispose()
  }

  protected onInit(): void {
    application.get('UtilityProcessManager').register(definition)
    this.accepting = true
    this.terminalExitedPublisher = internalEventRegistry.registerEvent({
      name: 'terminal.exited',
      title: 'Terminal Command Exited',
      description: 'Emitted when a managed terminal execution exits with an exit code or signal.',
      delivery: ['push', 'poll'],
      defaultPollIntervalMs: 2_000
    })
    this.registerDisposable(this.terminalExitedPublisher)
    this.registerDisposable(
      internalEventRegistry.registerEventSource(
        {
          name: 'terminal.output_matched',
          title: 'Terminal Output Matched',
          description: 'Emitted when live terminal output matches a regular expression pattern.',
          delivery: ['push'],
          inputSchema: {
            type: 'object',
            properties: {
              pattern: { type: 'string', description: 'JavaScript regular expression matched against output lines.' },
              resourceId: { type: 'string', description: 'Optional terminal resource ID filter.' },
              conversationId: { type: 'string', description: 'Optional conversation ID filter.' }
            },
            required: ['pattern'],
            additionalProperties: false
          }
        },
        {
          validateArguments: (args) => this.validateOutputMatcherArguments(args),
          activate: (args, emit) => this.activateOutputMatcher(args, emit)
        }
      )
    )
  }

  private validateOutputMatcherArguments(args: Record<string, unknown> | undefined): void {
    if (!args || typeof args.pattern !== 'string' || args.pattern.length === 0) {
      throw new Error('terminal.output_matched requires a non-empty string "pattern" argument')
    }
    if (args.pattern.length > MAX_MATCHER_PATTERN_LENGTH) {
      throw new Error(`terminal.output_matched "pattern" exceeds ${MAX_MATCHER_PATTERN_LENGTH} characters`)
    }
    new RegExp(args.pattern)
    if (args.resourceId !== undefined && typeof args.resourceId !== 'string') {
      throw new Error('terminal.output_matched argument "resourceId" must be a string')
    }
    if (args.conversationId !== undefined && typeof args.conversationId !== 'string') {
      throw new Error('terminal.output_matched argument "conversationId" must be a string')
    }
  }

  private activateOutputMatcher(
    args: Record<string, unknown> | undefined,
    emit: TerminalOutputMatcher['emit']
  ): { dispose(): void } {
    this.validateOutputMatcherArguments(args)
    const pattern = args!.pattern as string
    const matcher: TerminalOutputMatcher = {
      pattern,
      regex: new RegExp(pattern),
      ...(typeof args?.resourceId === 'string' ? { resourceId: args.resourceId } : {}),
      ...(typeof args?.conversationId === 'string' ? { conversationId: args.conversationId } : {}),
      streamStates: new Map(),
      emit
    }
    this.outputMatchers.add(matcher)
    return {
      dispose: () => {
        this.outputMatchers.delete(matcher)
        matcher.streamStates.clear()
      }
    }
  }

  /** Match streamed terminal output chunks against active demand-driven MCP matchers. */
  public processTerminalOutputForMatchers(
    resourceId: string,
    conversationId: string,
    chunk: Uint8Array,
    source: TerminalOutputSource
  ): void {
    if (this.outputMatchers.size === 0 || chunk.length === 0) return
    const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    for (const matcher of [...this.outputMatchers]) {
      if (matcher.resourceId && matcher.resourceId !== resourceId) continue
      if (matcher.conversationId && matcher.conversationId !== conversationId) continue
      let bySource = matcher.streamStates.get(resourceId)
      if (!bySource) {
        bySource = new Map()
        matcher.streamStates.set(resourceId, bySource)
      }
      let state = bySource.get(source)
      if (!state) {
        state = { decoder: new StringDecoder('utf8'), remainder: '' }
        bySource.set(source, state)
      }
      const text = state.decoder.write(bytes)
      if (!text) continue
      const combined = state.remainder + text
      const lines = combined.split('\n')
      let remainder = lines.pop() ?? ''
      if (remainder.length > MAX_MATCHER_BUFFER_CHARS) {
        remainder = remainder.slice(-MAX_MATCHER_BUFFER_CHARS)
      }
      state.remainder = remainder
      for (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        matcher.regex.lastIndex = 0
        if (matcher.regex.test(line)) {
          matcher.emit({ resourceId, conversationId, pattern: matcher.pattern, line, source })
        }
      }
    }
  }

  /** Flush any trailing unterminated buffered line when a terminal execution exits. */
  public flushTerminalOutputMatchers(resourceId: string, conversationId: string): void {
    if (this.outputMatchers.size === 0) return
    for (const matcher of [...this.outputMatchers]) {
      if (matcher.resourceId && matcher.resourceId !== resourceId) continue
      if (matcher.conversationId && matcher.conversationId !== conversationId) continue
      const bySource = matcher.streamStates.get(resourceId)
      if (!bySource) continue
      matcher.streamStates.delete(resourceId)
      for (const [source, state] of bySource) {
        const remaining = state.remainder + state.decoder.end()
        if (!remaining) continue
        const line = remaining.endsWith('\r') ? remaining.slice(0, -1) : remaining
        matcher.regex.lastIndex = 0
        if (matcher.regex.test(line)) {
          matcher.emit({ resourceId, conversationId, pattern: matcher.pattern, line, source })
        }
      }
    }
  }

  async createUserTerminal(
    conversationId: string,
    cwd: string,
    shell: 'default' | 'posix' | 'bash' | 'powershell',
    replayKey: string,
    workspaceRevision: number,
    prepare: () => Promise<void>
  ): Promise<TerminalReceipt> {
    const conversation = this.conversation(conversationId)
    if (!this.accepting || conversation.sealed) return { kind: 'rejected', reason: 'closing' }
    if (workspaceRevision !== conversation.workspaceRevision) return { kind: 'rejected', reason: 'stale_context' }
    const preparation = Promise.withResolvers<void>()
    conversation.preparations.add(preparation.promise)
    let usageId: string | undefined
    try {
      usageId = await application.get('AgentWorkspaceStorageService').acquireUsage({
        sessionId: conversationId,
        cwd,
        owner: { kind: 'preparation', operationId: replayKey }
      })
      if (!this.accepting || conversation.sealed) return { kind: 'rejected', reason: 'closing' }
      if (workspaceRevision !== conversation.workspaceRevision) return { kind: 'rejected', reason: 'stale_context' }
      await prepare()
      if (!this.accepting || conversation.sealed) return { kind: 'rejected', reason: 'closing' }
      if (workspaceRevision !== conversation.workspaceRevision) return { kind: 'rejected', reason: 'stale_context' }
      const lease = await this.attachRuntime({
        conversationId,
        contextId: userTerminalContextId,
        bindingId: userTerminalContextId
      })
      lease.workspaceRevision = workspaceRevision
      const env = await getRawShellEnv()
      const defaultShell =
        env.SHELL ||
        process.env.SHELL ||
        (process.platform === 'win32' ? 'powershell' : process.platform === 'darwin' ? 'zsh' : 'bash')
      const defaultShellName = path
        .basename(defaultShell)
        .replace(/\.exe$/i, '')
        .toLowerCase()
      const requested =
        shell === 'default'
          ? defaultShell
          : shell === 'posix'
            ? defaultShellName === 'bash' || defaultShellName === 'zsh'
              ? defaultShell
              : 'bash'
            : shell
      const file =
        requested === 'bash'
          ? process.platform === 'win32'
            ? (autoDiscoverGitBash() ?? (await findExecutableInEnv('bash', { env })))
            : await findExecutableInEnv('bash', { env })
          : requested === 'powershell'
            ? ((await findExecutableInEnv('pwsh', { env })) ?? (await findExecutableInEnv('powershell', { env })))
            : path.isAbsolute(requested)
              ? requested
              : await findExecutableInEnv(requested, { env })
      if (!this.accepting || conversation.sealed) return { kind: 'rejected', reason: 'closing' }
      if (!file) throw new Error('Terminal shell is unavailable')
      const name = path
        .basename(file)
        .replace(/\.exe$/i, '')
        .toLowerCase()
      const flavor =
        name === 'bash' || name === 'zsh' ? name : name === 'pwsh' || name === 'powershell' ? 'powershell' : 'other'
      const receipt = await this.start({
        lease,
        replayKey,
        turnId: replayKey,
        launch: { kind: 'pty', shell: flavor, file, args: ['-l'], cwd, env, cols: 80, rows: 24 }
      })
      if (receipt.kind !== 'resource') return receipt
      return this.mutate(
        { host: receipt.resource.host, id: receipt.resource.id },
        {
          kind: 'control',
          id: receipt.resource.id,
          actor: { kind: 'user' },
          controlRevision: receipt.resource.controlRevision,
          target: { kind: 'user' }
        },
        `create-user:${replayKey}`
      )
    } finally {
      if (usageId) application.get('AgentWorkspaceStorageService').releaseUsage(usageId)
      conversation.preparations.delete(preparation.promise)
      preparation.resolve()
      if (conversation.host) void this.recycle(conversation, conversation.host)
    }
  }

  private changed(conversationId: TerminalConversationId, resourceId?: TerminalResourceId): void {
    this.changes.fire(conversationId)
    for (const [viewId, view] of this.views) {
      if (!view.notify || view.ref.host.conversationId !== conversationId) continue
      if (resourceId && view.ref.id !== resourceId) continue
      view.notify = false
      application.get('IpcApiService').send(view.owner, 'terminal.view.changed', { viewId })
    }
  }

  private conversation(value: string): Conversation {
    const id = terminalConversationId.parse(value)
    let conversation = this.conversations.get(id)
    if (!conversation) {
      if (!this.accepting) throw new Error('Terminal conversation is closed')
      conversation = {
        id,
        sealed: false,
        revision: 0,
        workspaceRevision: 0,
        changingWorkspace: false,
        admissions: 0,
        preparations: new Set(),
        contexts: new Map(),
        bindings: new Map(),
        mutations: new Map(),
        settledMutations: [],
        executions: new Map()
      }
      this.conversations.set(id, conversation)
    }
    return conversation
  }

  async attachRuntime(input: { conversationId: string; contextId: string; bindingId: string }): Promise<TerminalLease> {
    const conversation = this.conversation(input.conversationId)
    if (!this.accepting || conversation.sealed) throw new Error('Terminal conversation is closed')
    if (!input.contextId || input.contextId.length > 512 || !input.bindingId || input.bindingId.length > 512)
      throw new Error('Invalid terminal context')
    const previous = conversation.contexts.get(input.contextId)
    if (!previous && conversation.contexts.size >= 32) throw new Error('Terminal context capacity exceeded')
    const context =
      previous?.bindingId === input.bindingId
        ? previous
        : { contextId: input.contextId, bindingId: input.bindingId, revision: this.nextContextRevision++ }
    conversation.contexts.set(context.contextId, context)
    if (context !== previous) this.changed(conversation.id)
    if (conversation.host && conversation.host.phase !== 'closing' && conversation.host.phase !== 'lost') {
      const host = conversation.host
      await host.ready
      await this.command(conversation, host, { kind: 'bind', context })
    }
    return {
      conversationId: conversation.id,
      context: { ...context },
      workspaceRevision: conversation.workspaceRevision
    }
  }

  workspaceRevision(conversationId: string): number {
    return this.conversation(conversationId).workspaceRevision
  }

  async changeWorkspace<T>(conversationId: string, commit: () => T): Promise<T> {
    const conversation = this.conversations.get(terminalConversationId.parse(conversationId))
    if (!conversation) return commit()
    if (conversation.sealed || conversation.changingWorkspace) throw new Error('Terminal admission is unavailable')
    conversation.changingWorkspace = true
    try {
      const host = conversation.host
      conversation.revision++
      if (host && host.phase !== 'lost' && host.phase !== 'closing') {
        this.cancelIdleRetirement(host)
        host.pending++
        try {
          await host.ready
          await host.instance.request('advanceAdmission', {
            host: host.identity,
            admissionRevision: conversation.revision
          })
          host.admissionRevision = conversation.revision
        } finally {
          host.pending--
          void this.recycle(conversation, host)
        }
      }
      const result = commit()
      conversation.workspaceRevision++
      return result
    } finally {
      conversation.changingWorkspace = false
    }
  }

  private valid(conversation: Conversation, lease: TerminalLease): boolean {
    const context = conversation.contexts.get(lease.context.contextId)
    return (
      context !== undefined &&
      context.bindingId === lease.context.bindingId &&
      context.revision === lease.context.revision
    )
  }

  async releaseRuntime(lease: TerminalLease): Promise<void> {
    const conversation = this.conversations.get(lease.conversationId)
    if (!conversation || !this.valid(conversation, lease)) return
    const nextRevision = this.nextContextRevision++
    conversation.contexts.set(lease.context.contextId, { ...lease.context, revision: nextRevision })
    this.changed(conversation.id)
    const host = conversation.host
    if (host && host.phase !== 'closing' && host.phase !== 'lost') {
      await host.ready
      await this.command(conversation, host, {
        kind: 'release-context',
        context: lease.context,
        nextRevision
      })
    }
  }

  start(input: {
    lease: TerminalLease
    replayKey: string
    toolCallId?: string
    toolTaskId?: string
    turnId: string
    launch: TerminalLaunch
    background?: boolean
    onReserved?: (id: TerminalResourceId) => void
    signal?: AbortSignal
    onOutput?: Execution['onOutput']
  }): Promise<TerminalReceipt> {
    const conversation = this.conversations.get(input.lease.conversationId)
    if (!conversation) return Promise.resolve({ kind: 'rejected', reason: 'stale_context' })
    const launch = terminalLaunch.parse(input.launch)
    const retention: TerminalRetention =
      launch.kind === 'pty' || input.background ? { kind: 'session' } : { kind: 'turn', turnId: input.turnId }
    if (input.background && launch.shell !== 'bash') throw new Error('PowerShell background execution is not enabled')
    if (!input.replayKey || input.replayKey.length > 512 || input.turnId.length > 512)
      throw new Error('Invalid terminal execution identity')
    input.signal?.throwIfAborted()
    const key = JSON.stringify([input.lease.context, input.replayKey])
    const signature = createHash('sha256').update(JSON.stringify({ launch, retention })).digest('hex')
    const known = conversation.bindings.get(key)
    if (known)
      return known.signature === signature
        ? known.execution.ready
        : Promise.resolve({ kind: 'rejected', reason: 'identity_conflict' })
    if (!this.accepting || conversation.sealed) return Promise.resolve({ kind: 'rejected', reason: 'closing' })
    if (
      conversation.changingWorkspace ||
      input.lease.workspaceRevision !== conversation.workspaceRevision ||
      !this.valid(conversation, input.lease)
    )
      return Promise.resolve({ kind: 'rejected', reason: 'stale_context' })
    if (this.pending >= 32 || conversation.admissions >= 8)
      return Promise.resolve({ kind: 'rejected', reason: 'capacity_exceeded' })
    const id = terminalResourceId.parse(randomUUID())
    const completion = Promise.withResolvers<TerminalReceipt>()
    const execution: Execution = {
      ref: { id, host: { conversationId: conversation.id, generation: terminalGeneration.parse(randomUUID()) } },
      kind: launch.kind,
      ...(retention.kind === 'turn' && {
        reservation: { context: input.lease.context, turnId: retention.turnId, cancelled: false }
      }),
      ...(launch.kind === 'pipe' && { toolCallId: input.toolCallId ?? input.replayKey, toolTaskId: input.toolTaskId }),
      output: new TerminalCapture(64 * 1024),
      activeWaits: 0,
      ready: completion.promise,
      onOutput: input.onOutput
    }
    input.onReserved?.(id)
    conversation.executions.set(id, execution)
    conversation.bindings.set(key, { signature, execution })
    this.pending++
    conversation.admissions++
    let dispatched = false
    void (async () => {
      let host: Host | undefined
      try {
        host = await this.ensureHost(conversation)
        execution.ref.host = host.identity
        execution.state = {
          id,
          host: host.identity,
          kind: launch.kind,
          shell: launch.shell,
          context: input.lease.context,
          process: { kind: 'starting' },
          cleanup: 'none',
          retention,
          cancelRevision: 0,
          control: { kind: 'agent', context: input.lease.context },
          controlRevision: 0,
          revision: -1,
          outputCursor: 0
        }
        host.resources.add(id)
        const cancelled = () =>
          input.signal?.aborted ||
          execution.reservation?.cancelled ||
          conversation.sealed ||
          conversation.changingWorkspace ||
          input.lease.workspaceRevision !== conversation.workspaceRevision ||
          !this.valid(conversation, input.lease)
        if (cancelled()) {
          host.resources.delete(id)
          return { kind: 'rejected', reason: 'stale_context' } as const
        }
        execution.usageId = await application.get('AgentWorkspaceStorageService').acquireUsage({
          sessionId: conversation.id,
          cwd: launch.cwd,
          owner: { kind: 'terminal', resourceId: id, generation: host.identity.generation }
        })
        if (cancelled()) {
          host.resources.delete(id)
          application.get('AgentWorkspaceStorageService').releaseUsage(execution.usageId)
          return { kind: 'rejected', reason: 'stale_context' } as const
        }
        execution.reservation = undefined
        const receipt = await this.command(
          conversation,
          host,
          { kind: 'start', id, context: input.lease.context, retention, launch },
          () => {
            dispatched = true
          }
        )
        if (receipt.kind === 'rejected' && receipt.reason !== 'outcome_unknown') {
          host.resources.delete(id)
          application.get('AgentWorkspaceStorageService').releaseUsage(execution.usageId)
        }
        this.updateUsage(execution)
        return receipt
      } catch (error) {
        if (!dispatched) {
          host?.resources.delete(id)
          if (execution.usageId) application.get('AgentWorkspaceStorageService').releaseUsage(execution.usageId)
        } else if (execution.usageId) {
          application.get('AgentWorkspaceStorageService').markUsageUnconfirmed(execution.usageId)
        }
        logger.warn('Terminal launch could not be confirmed', {
          error,
          conversationId: conversation.id,
          resourceId: id
        })
        return { kind: 'rejected', reason: dispatched ? 'outcome_unknown' : 'admission_unavailable' } as const
      } finally {
        this.pending--
        conversation.admissions--
        if (host) void this.recycle(conversation, host)
      }
    })().then((receipt) => {
      if (receipt.kind === 'resource' && (!execution.state || execution.state.revision <= receipt.resource.revision))
        execution.state = receipt.resource
      if (receipt.kind === 'resource' && execution.state) this.resourceStates.fire(execution.state)
      if (receipt.kind === 'rejected' && (!dispatched || receipt.reason !== 'outcome_unknown'))
        conversation.executions.delete(id)
      completion.resolve(receipt)
      this.changed(conversation.id, id)
    })
    return completion.promise
  }

  mutate(
    ref: TerminalResourceRef,
    command: Exclude<TerminalCommand, { kind: 'bind' | 'release-context' | 'start' }>,
    replayKey?: string
  ): Promise<TerminalReceipt> {
    if (!replayKey || command.kind === 'stop') return this.performMutation(ref, command)
    const conversation = this.conversations.get(ref.host.conversationId)
    const execution = conversation?.executions.get(ref.id)
    if (!conversation || !execution || execution.ref.host.generation !== ref.host.generation)
      return Promise.resolve({ kind: 'rejected', reason: 'stale_generation' })
    const { mutations, settledMutations } = conversation
    const key = JSON.stringify([ref.host.generation, ref.id, replayKey])
    const signature = createHash('sha256').update(JSON.stringify(command)).digest('hex')
    const known = mutations.get(key)
    if (known)
      return known.signature === signature
        ? (known.receipt ?? Promise.resolve({ kind: 'rejected', reason: 'outcome_unknown' }))
        : Promise.resolve({ kind: 'rejected', reason: 'identity_conflict' })
    const completion = Promise.withResolvers<TerminalReceipt>()
    mutations.set(key, { signature, receipt: completion.promise })
    void this.performMutation(ref, command)
      .then(completion.resolve, completion.reject)
      .then(() => {
        // Keep recent replies for transport retries. Older identities still fence duplicate execution.
        settledMutations.push(key)
        if (settledMutations.length > 32) delete mutations.get(settledMutations.shift()!)!.receipt
      })
    return completion.promise
  }

  private async performMutation(
    ref: TerminalResourceRef,
    command: Exclude<TerminalCommand, { kind: 'bind' | 'release-context' | 'start' }>
  ): Promise<TerminalReceipt> {
    const conversation = this.conversations.get(ref.host.conversationId)
    const host = this.liveHost(ref)
    if (!conversation || !host || command.id !== ref.id) return { kind: 'rejected', reason: 'stale_generation' }
    if (
      command.kind !== 'stop' &&
      (host.pending >= 8 || [...this.hosts].reduce((count, item) => count + item.pending, 0) >= 32)
    )
      return { kind: 'rejected', reason: 'capacity_exceeded' }
    return this.command(conversation, host, command)
  }

  async stopTurn(lease: TerminalLease, turnId: string): Promise<void> {
    const conversation = this.conversations.get(lease.conversationId)
    if (!conversation || !this.valid(conversation, lease)) return
    for (const execution of conversation.executions.values()) {
      const pending = execution.reservation
      if (
        pending &&
        pending.turnId === turnId &&
        pending.context.contextId === lease.context.contextId &&
        pending.context.revision === lease.context.revision
      )
        pending.cancelled = true
    }
    await Promise.all(
      this.list(lease.conversationId)
        .filter(
          (state) =>
            !conversation.executions.get(state.id)?.reservation &&
            state.kind === 'pipe' &&
            state.context.contextId === lease.context.contextId &&
            state.retention.kind === 'turn' &&
            state.retention.turnId === turnId
        )
        .map((state) =>
          this.mutate(
            { host: state.host, id: state.id },
            {
              kind: 'stop',
              id: state.id,
              actor: { kind: 'agent', context: lease.context },
              cancelRevision: state.cancelRevision,
              controlRevision: state.controlRevision,
              reason: 'agent_stop'
            }
          )
        )
    )
  }

  listForLease(lease: TerminalLease) {
    const conversation = this.conversations.get(lease.conversationId)
    if (!conversation || conversation.sealed || !this.valid(conversation, lease)) return []
    return this.list(lease.conversationId).filter((item) => item.context.contextId === lease.context.contextId)
  }

  list(conversationId: TerminalConversationId): TerminalResourceState[] {
    return [...(this.conversations.get(conversationId)?.executions.values() ?? [])].flatMap((execution) =>
      execution.state
        ? [snapshotTerminalResource(execution.screen ? { ...execution.state, screenAvailable: true } : execution.state)]
        : []
    )
  }

  hasActiveResources(conversationId: string): boolean {
    const conversation = this.conversations.get(terminalConversationId.parse(conversationId))
    return Boolean(
      conversation &&
      (conversation.preparations.size ||
        conversation.admissions ||
        [...conversation.executions.values()].some((item) => item.state?.cleanup !== 'confirmed'))
    )
  }

  listForView(
    conversationId: TerminalConversationId,
    selectedId?: string,
    call?: { toolCallId: string; toolTaskId: string }
  ) {
    const executions = this.conversations.get(conversationId)?.executions
    const all: TerminalResourceView[] = []
    for (const execution of executions?.values() ?? []) {
      const { state, toolCallId, toolTaskId } = execution
      if (!state || (call && (toolCallId !== call.toolCallId || toolTaskId !== call.toolTaskId))) continue
      all.push({
        ...snapshotTerminalResource(execution.screen ? { ...state, screenAvailable: true } : state),
        toolCallId,
        toolTaskId
      })
    }
    const priority = [
      ...all.filter((item) => item.id === selectedId),
      ...all.filter((item) => item.cleanup !== 'confirmed'),
      ...all.toReversed()
    ]
    const retained = new Set<string>()
    let bytes = 0
    for (const item of priority) {
      if (retained.has(item.id)) continue
      const size = Buffer.byteLength(JSON.stringify(item))
      if (retained.size >= 32 || bytes + size > 60 * 1024) break
      retained.add(item.id)
      bytes += size
    }
    return { resources: all.filter((item) => retained.has(item.id)), truncated: retained.size < all.length }
  }

  read(ref: TerminalResourceRef, cursor = 0, limit = 60 * 1024, commandEnd?: number) {
    const execution = this.conversations.get(ref.host.conversationId)?.executions.get(ref.id)
    if (!execution || execution.ref.host.generation !== ref.host.generation)
      throw new Error('Unknown terminal resource')
    return execution.output.read(cursor, limit, commandEnd)
  }

  readText(ref: TerminalResourceRef, cursor = 0, limit = 60 * 1024, commandEnd?: number) {
    const read = this.read(ref, cursor, limit, commandEnd)
    const state = this.conversations.get(ref.host.conversationId)?.executions.get(ref.id)?.state
    const final = state?.cleanup === 'confirmed' || state?.process.kind === 'lost'
    let length = read.data.length
    if (length && (read.next < read.end || !final)) {
      let start = length - 1
      while (start > 0 && (read.data[start] & 0xc0) === 0x80 && length - start < 4) start--
      const lead = read.data[start]
      const width =
        lead >= 0xf0 && lead <= 0xf4 ? 4 : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xc2 && lead <= 0xdf ? 2 : 1
      if (length - start < width) length = start
    }
    return {
      start: read.start,
      next: read.start + length,
      end: read.end,
      truncated: read.truncated,
      output: Buffer.from(read.data.subarray(0, length)).toString('utf8')
    }
  }

  detachOutput(ref: TerminalResourceRef): void {
    const execution = this.conversations.get(ref.host.conversationId)?.executions.get(ref.id)
    if (execution?.ref.host.generation === ref.host.generation) execution.onOutput = undefined
  }

  async wait(
    ref: TerminalResourceRef,
    options: {
      signal?: AbortSignal
      budgetMs?: number
      commandId?: string
      foreground?: boolean
      promoteAt?: number
      deadlineAt?: number
      prompt?: boolean
    },
    output?: (data: Uint8Array, truncated: boolean) => void
  ) {
    let cursor = 0
    let promoteAt = options.promoteAt ?? Infinity
    let promoted = false
    const end = options.budgetMs === undefined ? Infinity : Date.now() + options.budgetMs
    let wake = () => {}
    const subscription = this.onDidChange((id) => {
      if (id === ref.host.conversationId) wake()
    })
    const aborted = () => wake()
    options.signal?.addEventListener('abort', aborted)
    const tracked = this.conversations.get(ref.host.conversationId)?.executions.get(ref.id)
    if (tracked?.ref.host.generation === ref.host.generation) tracked.activeWaits++
    try {
      while (true) {
        const changed = Promise.withResolvers<void>()
        wake = () => changed.resolve()
        const execution = this.conversations.get(ref.host.conversationId)?.executions.get(ref.id)
        if (!execution?.state || execution.ref.host.generation !== ref.host.generation)
          throw new Error('Terminal execution is unavailable')
        const resource = snapshotTerminalResource(execution.state)
        if (execution.outputError) throw execution.outputError
        const read = this.read(ref, cursor)
        cursor = read.next
        if (read.data.length || read.truncated) output?.(read.data, read.truncated)
        if (cursor < read.end) continue
        if (resource.stopReason === 'deadline' && resource.cleanup === 'unconfirmed')
          return { status: 'timeout_unconfirmed' as const, resource }
        if (options.prompt && resource.shellFacts?.kind === 'prompt') return { status: 'ended' as const, resource }
        if (resource.control.kind === 'user' || resource.control.kind === 'unassigned')
          return { status: 'control_transferred' as const, resource }
        if (
          resource.process.kind === 'exited' ||
          resource.process.kind === 'lost' ||
          resource.process.kind === 'not_started'
        )
          if (
            cursor >= resource.outputCursor &&
            (resource.kind === 'pty' || resource.cleanup === 'confirmed' || resource.cleanup === 'unconfirmed')
          )
            return { status: 'ended' as const, resource }
        if (options.commandId && resource.command?.id === options.commandId && resource.command.status !== 'running')
          return { status: 'ended' as const, resource }
        if (options.signal?.aborted) {
          if (resource.kind === 'pipe' && resource.retention.kind === 'turn')
            await this.stopTurn(
              {
                conversationId: ref.host.conversationId,
                context: resource.context,
                workspaceRevision: this.workspaceRevision(ref.host.conversationId)
              },
              resource.retention.turnId
            )
          return { status: 'cancelled' as const, resource }
        }
        const now = Date.now()
        const live = resource.process.kind === 'running' || resource.process.kind === 'starting'
        const expired = options.deadlineAt !== undefined && now >= options.deadlineAt
        if (options.foreground && live && !expired && resource.retention.kind === 'session') {
          return { status: 'running' as const, resource, cursor, promoted }
        }
        if (now >= end) return { status: 'running' as const, resource, cursor, promoted }
        if (now >= promoteAt) {
          promoteAt = Infinity
          if (live && !expired && resource.retention.kind === 'turn') {
            const receipt = await this.mutate(ref, {
              kind: 'promote',
              id: ref.id,
              context: resource.context,
              cancelRevision: resource.cancelRevision
            })
            if (receipt.kind === 'rejected') {
              // Host has already started stopping. Output can delay its closing snapshot in Main.
              if (receipt.reason === 'closing') continue
              const current = execution.state
              if (
                current?.retention.kind === 'turn' &&
                current.control.kind === 'agent' &&
                (current.process.kind === 'running' || current.process.kind === 'starting')
              ) {
                throw new Error(`Background promotion rejected: ${receipt.reason}`)
              }
            } else promoted = true
            // Re-read after the Host decision so concurrent exit, takeover and output win over a stale snapshot.
            continue
          }
        }
        const timer = setTimeout(wake, Math.min(1000, Math.max(1, Math.min(end, promoteAt) - now)))
        try {
          await changed.promise
        } finally {
          clearTimeout(timer)
        }
      }
    } finally {
      subscription.dispose()
      options.signal?.removeEventListener('abort', aborted)
      if (tracked) {
        tracked.activeWaits = Math.max(0, tracked.activeWaits - 1)
        this.evictCompletedOutputs()
      }
    }
  }

  openView(ref: TerminalResourceRef, owner: WindowId): string {
    if (
      !this.list(ref.host.conversationId).some(
        (item) => item.id === ref.id && item.host.generation === ref.host.generation
      )
    )
      throw new Error('Unknown terminal resource')
    if (this.views.size >= 32 || [...this.views.values()].filter((view) => view.ref.id === ref.id).length >= 4)
      throw new Error('Terminal view capacity exceeded')
    const window = application.get('WindowManager').getWindow(owner)
    if (!window || window.isDestroyed()) throw new Error('Terminal view requires an app window')
    if (!this.windows.has(owner)) {
      this.windows.add(owner)
      const detach = () => {
        for (const [id, view] of this.views)
          if (view.owner === owner)
            void this.closeView(id, owner).catch((error: unknown) =>
              logger.warn('Failed to detach closed terminal view', { error })
            )
      }
      const contents = window.webContents
      const navigating = (_event: unknown, _url: string, sameDocument: boolean, mainFrame: boolean) => {
        if (mainFrame && !sameDocument) detach()
      }
      const closed = () => {
        this.windows.delete(owner)
        detach()
      }
      contents?.on('render-process-gone', detach)
      contents?.on('did-start-navigation', navigating)
      window.once('closed', closed)
      this.registerDisposable(() => {
        window.removeListener('closed', closed)
        contents?.removeListener('render-process-gone', detach)
        contents?.removeListener('did-start-navigation', navigating)
      })
    }
    const id = randomUUID()
    this.views.set(id, { owner, ref, pending: false, lastOperation: 0, offset: 0, notify: false })
    return id
  }

  private agentConnected(resource: TerminalResourceState): boolean {
    const agent = resource.claimedContext ?? resource.context
    const context = this.conversations.get(resource.host.conversationId)?.contexts.get(agent.contextId)
    return (
      agent.contextId !== userTerminalContextId &&
      context?.bindingId === agent.bindingId &&
      context.revision === agent.revision
    )
  }

  private ownedView(viewId: string, owner: WindowId) {
    const view = this.views.get(viewId)
    if (!view || view.owner !== owner) throw new Error('Stale terminal view')
    return view
  }

  async viewFrame(
    viewId: string,
    owner: WindowId,
    rowStart: number,
    offset: number,
    revision: number | null,
    theme?: GhosttyTheme,
    layout?: TerminalViewLayout
  ): Promise<TerminalViewFrame> {
    const view = this.ownedView(viewId, owner)
    if (view.pending) throw new Error('Terminal view request is already pending')
    view.pending = true
    // Asked for before the Host takes its snapshot, so a change during this read still reaches the window.
    if (rowStart === 0) view.notify = true
    try {
      const conversation = this.conversations.get(view.ref.host.conversationId)
      const execution = conversation?.executions.get(view.ref.id)
      if (execution?.screen) {
        const frame = execution.screen.find((item) => item.rowStart === rowStart)
        if (!frame) throw new Error('Invalid retained terminal screen cursor')
        return {
          ...frame,
          viewId,
          controlling: false,
          agentConnected: false,
          resource: snapshotTerminalResource(execution.state!),
          snapshot: { ...frame.snapshot, cursorVisible: false }
        }
      }
      const host = this.liveHost(view.ref)
      if (!host) throw new Error('Terminal Host is unavailable')
      const frame = await host.instance.request('view', {
        ...view.ref,
        viewId,
        rowStart,
        offset,
        revision,
        theme,
        layout
      })
      view.offset = frame.scrollOffset
      const latest = execution?.state
      if (latest && latest.revision > frame.resource.revision) frame.resource = snapshotTerminalResource(latest)
      if (
        this.views.get(viewId) === view &&
        frame.resource.process.kind === 'running' &&
        frame.resource.cleanup === 'none' &&
        !this.controllingViews.has(view.ref.id)
      ) {
        if (frame.resource.control.kind === 'user') this.controllingViews.set(view.ref.id, viewId)
        else if (frame.resource.control.kind === 'unassigned' && !this.agentConnected(frame.resource)) {
          const receipt = await this.viewCommand(viewId, owner, {
            kind: 'control',
            id: view.ref.id,
            actor: { kind: 'user' },
            controlRevision: frame.resource.controlRevision,
            target: { kind: 'user' }
          })
          if (receipt.kind === 'resource') frame.resource = receipt.resource
        }
      }
      return {
        ...frame,
        controlling: this.controllingViews.get(view.ref.id) === viewId,
        agentConnected: this.agentConnected(frame.resource)
      }
    } finally {
      view.pending = false
    }
  }

  private async viewCommand(
    viewId: string,
    owner: WindowId,
    command: Exclude<TerminalCommand, { kind: 'bind' | 'release-context' | 'start' | 'promote' | 'shell-command' }>
  ) {
    const view = this.ownedView(viewId, owner)
    if (command.id !== view.ref.id || !('actor' in command) || command.actor.kind !== 'user')
      throw new Error('Invalid terminal view command')
    if (
      ['resize', 'key', 'paste', 'mouse', 'wheel', 'focus', 'input', 'rerun'].includes(command.kind) &&
      this.controllingViews.get(command.id) !== viewId
    )
      return { kind: 'rejected' as const, reason: 'stale_control' as const }
    if ((command.kind === 'mouse' || command.kind === 'wheel') && view.offset !== 0)
      return { kind: 'rejected' as const, reason: 'stale_control' as const }
    const result = await this.performMutation(view.ref, command)
    if (result.kind === 'resource' && command.kind === 'control' && this.views.get(viewId) === view) {
      if (result.resource.control.kind === 'user') this.controllingViews.set(command.id, viewId)
      else this.controllingViews.delete(command.id)
    }
    return result
  }

  async userAction(
    viewId: string,
    owner: WindowId,
    operationId: number,
    controlRevision: number,
    action: z.infer<typeof terminalViewAction>
  ): Promise<TerminalReceipt> {
    const view = this.ownedView(viewId, owner)
    if (operationId <= view.lastOperation) return { kind: 'rejected' as const, reason: 'stale_control' as const }
    view.lastOperation = operationId
    const state = this.list(view.ref.host.conversationId).find((item) => item.id === view.ref.id)
    if (!state) throw new Error('Unknown terminal resource')
    const common = { id: state.id, actor: { kind: 'user' as const }, controlRevision }
    if (action.kind === 'return-control' && !this.agentConnected(state))
      return { kind: 'rejected', reason: 'stale_context' }
    if (action.kind === 'take-control' || action.kind === 'return-control')
      return this.viewCommand(viewId, owner, {
        ...common,
        kind: 'control',
        target: { kind: action.kind === 'take-control' ? 'user' : 'unassigned' }
      })
    if (action.kind === 'stop')
      return this.viewCommand(viewId, owner, {
        ...common,
        kind: 'stop',
        cancelRevision: state.cancelRevision,
        reason: 'user'
      })
    return this.viewCommand(viewId, owner, { ...action, ...common })
  }

  async runUserCommand(
    ref: TerminalResourceRef,
    owner: WindowId,
    input: { command: string; operationId: string; waitForPromptMs?: number }
  ): Promise<TerminalReceipt> {
    if (!input.command || input.command.includes('\0') || Buffer.byteLength(input.command) > 32 * 1024) {
      return { kind: 'rejected', reason: 'unsupported' }
    }
    const deadline = Date.now() + (input.waitForPromptMs ?? 0)
    const tracked = this.conversations.get(ref.host.conversationId)?.executions.get(ref.id)
    const counted = tracked?.ref.host.generation === ref.host.generation ? tracked : undefined
    if (counted) counted.activeWaits++
    let attempt = 0
    try {
      while (true) {
        const controller = this.controllingViews.get(ref.id)
        if (controller && this.views.get(controller)?.owner !== owner) {
          return { kind: 'rejected', reason: 'busy' }
        }
        const conversation = this.conversations.get(ref.host.conversationId)
        const execution = conversation?.executions.get(ref.id)
        if (!conversation || !execution?.state || execution.ref.host.generation !== ref.host.generation) {
          return { kind: 'rejected', reason: 'stale_generation' }
        }
        if (!this.liveHost(ref)) {
          return { kind: 'rejected', reason: 'stale_generation' }
        }
        const state = snapshotTerminalResource(execution.state)
        if (state.kind !== 'pty' || state.shell === 'other') {
          return { kind: 'rejected', reason: 'unsupported' }
        }
        if (state.cleanup !== 'none' || (state.process.kind !== 'starting' && state.process.kind !== 'running')) {
          return { kind: 'rejected', reason: 'closing' }
        }
        if (state.control.kind !== 'user') {
          return { kind: 'rejected', reason: 'stale_control' }
        }
        if (state.editor?.kind === 'dirty') {
          return { kind: 'rejected', reason: 'busy' }
        }
        let retriedOnSameRevision = false
        if (isIdleUserTerminal(state) && state.shellFacts?.kind === 'prompt' && state.editor?.kind === 'empty') {
          const attemptedRevision = state.revision
          const receipt = await this.mutate(
            ref,
            {
              kind: 'shell-command',
              id: ref.id,
              actor: { kind: 'user' },
              controlRevision: state.controlRevision,
              promptRevision: state.shellFacts.revision,
              draftRevision: state.editor.revision,
              commandId: `user:${input.operationId}`,
              data: input.command
            },
            attempt === 0 ? `run-user:${input.operationId}` : `run-user:${input.operationId}:${attempt}`
          )
          if (receipt.kind === 'resource') return receipt
          if (
            receipt.kind !== 'rejected' ||
            (receipt.reason !== 'stale_control' && receipt.reason !== 'busy') ||
            Date.now() >= deadline
          ) {
            return receipt
          }
          attempt++
          // Re-check immediately if state already moved while the mutation was in flight.
          if (execution.state && execution.state.revision !== attemptedRevision) continue
          retriedOnSameRevision = true
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          return { kind: 'rejected', reason: 'busy' }
        }
        const waitMs = retriedOnSameRevision ? Math.min(remaining, 100) : remaining
        await new Promise<void>((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            subscription.dispose()
            resolve()
          }
          const timer = setTimeout(finish, waitMs)
          const subscription = this.onDidChange((id) => {
            if (id === ref.host.conversationId) finish()
          })
        })
      }
    } finally {
      if (counted) counted.activeWaits--
    }
  }

  private liveHost(ref: TerminalResourceRef): Host | null {
    const host = this.conversations.get(ref.host.conversationId)?.host
    if (
      !host ||
      host.phase !== 'ready' ||
      host.identity.generation !== ref.host.generation ||
      !host.resources.has(ref.id)
    )
      return null
    return host
  }

  private viewHost(viewId: string, owner: WindowId) {
    const view = this.ownedView(viewId, owner)
    return { host: this.liveHost(view.ref), ref: { ...view.ref, viewId } }
  }

  async listBlocks(
    viewId: string,
    owner: WindowId,
    input: Omit<TerminalHostContract['methods']['listBlocks']['input'], 'host' | 'id' | 'viewId'>
  ): Promise<TerminalHostContract['methods']['listBlocks']['output']> {
    const { host, ref } = this.viewHost(viewId, owner)
    if (!host)
      return input.cursor || (input.expectedIndexRevision !== null && input.expectedIndexRevision !== 0)
        ? { kind: 'stale' }
        : { kind: 'blocks', indexRevision: 0, blocks: [], cursor: null }
    return host.instance.request('listBlocks', { ...ref, ...input })
  }
  async readBlock(
    viewId: string,
    owner: WindowId,
    input: Omit<TerminalHostContract['methods']['readBlock']['input'], 'host' | 'id' | 'viewId'>
  ): Promise<TerminalHostContract['methods']['readBlock']['output']> {
    const { host, ref } = this.viewHost(viewId, owner)
    if (!host) return { kind: 'unavailable' }
    return host.instance.request('readBlock', { ...ref, ...input })
  }
  async setSearch(
    viewId: string,
    owner: WindowId,
    input: Omit<TerminalHostContract['methods']['setSearch']['input'], 'host' | 'id' | 'viewId'>
  ): Promise<TerminalHostContract['methods']['setSearch']['output']> {
    const { host, ref } = this.viewHost(viewId, owner)
    if (!host)
      return {
        queryRevision: input.queryRevision,
        resultRevision: 0,
        status: 'unavailable',
        count: 0,
        selected: null,
        matches: [],
        highlightsLimited: false,
        partial: false
      }
    return host.instance.request('setSearch', { ...ref, ...input })
  }
  async navigateSearch(
    viewId: string,
    owner: WindowId,
    input: Omit<TerminalHostContract['methods']['navigateSearch']['input'], 'host' | 'id' | 'viewId'>
  ) {
    const { host, ref } = this.viewHost(viewId, owner)
    if (!host) return null
    return host.instance.request('navigateSearch', { ...ref, ...input })
  }
  async closeSearch(viewId: string, owner: WindowId, queryRevision: number) {
    const { host, ref } = this.viewHost(viewId, owner)
    return host?.instance.request('closeSearch', { ...ref, queryRevision })
  }

  async closeView(viewId: string, owner: WindowId): Promise<void> {
    const view = this.ownedView(viewId, owner)
    this.views.delete(viewId)
    if (this.controllingViews.get(view.ref.id) === viewId) {
      this.controllingViews.delete(view.ref.id)
      this.changed(view.ref.host.conversationId, view.ref.id)
    }
    const host = this.liveHost(view.ref)
    if (host) await host.instance.request('detachView', { ...view.ref, viewId })
    this.evictCompletedOutputs()
  }

  async viewLink(
    viewId: string,
    owner: WindowId,
    input: { revision: number; geometryEpoch: number; x: number; y: number }
  ): Promise<string | null> {
    const view = this.ownedView(viewId, owner)
    const host = this.liveHost(view.ref)
    if (!host) return null
    return host.instance.request('link', { ...view.ref, viewId, ...input })
  }

  private markOutputCompleteIfReady(execution: Execution): void {
    if (execution.completedOrder !== undefined || execution.output.isReleased) return
    const state = execution.state
    if (state?.cleanup !== 'confirmed' || state.outputCursor !== execution.output.cursor) return
    execution.completedOrder = ++this.completedOutputSequence
    this.evictCompletedOutputs()
  }

  private evictCompletedOutputs(): void {
    const protectedIds = new Set<string>()
    for (const view of this.views.values()) protectedIds.add(view.ref.id)
    const candidates: Execution[] = []
    let total = 0
    for (const conversation of this.conversations.values()) {
      const conversationCandidates: Execution[] = []
      for (const execution of conversation.executions.values()) {
        if (execution.completedOrder === undefined || execution.output.isReleased) continue
        total++
        conversationCandidates.push(execution)
      }
      conversationCandidates.sort((a, b) => a.completedOrder! - b.completedOrder!)
      let excess = conversationCandidates.length - this.maxRetainedCompletedOutputsPerConversation
      for (const execution of conversationCandidates) {
        if (excess <= 0) break
        if (execution.activeWaits > 0 || protectedIds.has(execution.ref.id)) continue
        execution.output.release()
        excess--
        total--
      }
      for (const execution of conversationCandidates) if (!execution.output.isReleased) candidates.push(execution)
    }
    if (total <= this.maxRetainedCompletedOutputs) return
    candidates.sort((a, b) => a.completedOrder! - b.completedOrder!)
    let excess = total - this.maxRetainedCompletedOutputs
    for (const execution of candidates) {
      if (excess <= 0) break
      if (execution.output.isReleased || execution.activeWaits > 0 || protectedIds.has(execution.ref.id)) continue
      execution.output.release()
      excess--
    }
  }

  private updateUsage(execution: Execution): void {
    if (!execution.usageId) return
    const facts = execution.state?.shellFacts
    if (facts?.kind === 'prompt' && facts.cwd)
      application.get('AgentWorkspaceStorageService').observeUsageCwd(execution.usageId, facts.cwd)
    if (execution.state?.cleanup === 'unconfirmed' || execution.state?.process.kind === 'lost')
      application.get('AgentWorkspaceStorageService').markUsageUnconfirmed(execution.usageId)
    if (execution.state?.cleanup !== 'confirmed') return
    application.get('AgentWorkspaceStorageService').releaseUsage(execution.usageId)
    execution.usageId = undefined
  }

  private async command(
    conversation: Conversation,
    host: Host,
    command: TerminalCommand,
    onDispatch?: () => void
  ): Promise<TerminalReceipt> {
    const admissionRevision = conversation.revision
    host.pending++
    this.cancelIdleRetirement(host)
    try {
      if ((command.kind === 'bind' || command.kind === 'start') && host.admissionRevision !== admissionRevision) {
        await host.instance.request('advanceAdmission', { host: host.identity, admissionRevision })
        host.admissionRevision = Math.max(host.admissionRevision, admissionRevision)
      }
      const sequence = ++host.sequence
      const mutation: TerminalMutation = {
        host: host.identity,
        admissionRevision,
        operation: { id: terminalOperationId.parse(`${host.identity.generation}:${sequence}`), sequence },
        command
      }
      // Admission can fail before the Host sees a start. Only a sent mutation can leave a process behind.
      if (command.kind === 'start') host.observer.signal.throwIfAborted()
      onDispatch?.()
      let receipt: TerminalReceipt
      try {
        receipt = await host.instance.request('mutate', mutation)
      } catch {
        host.observer.signal.throwIfAborted()
        const outcome = await host.instance.request('operation', { host: host.identity, id: mutation.operation.id })
        if (outcome.kind !== 'settled') return { kind: 'rejected', reason: 'outcome_unknown' }
        receipt = outcome.receipt
      }
      if (receipt.kind === 'resource') {
        const execution = conversation.executions.get(receipt.resource.id)
        if (execution && (!execution.state || execution.state.revision <= receipt.resource.revision))
          execution.state = receipt.resource
        if (execution) {
          this.updateUsage(execution)
          if (execution.state) this.resourceStates.fire(execution.state)
        }
        this.changed(conversation.id, receipt.resource.id)
      }
      return receipt
    } finally {
      host.pending--
      void this.recycle(conversation, host)
    }
  }

  private async ensureHost(conversation: Conversation): Promise<Host> {
    while (conversation.host) {
      const previous = conversation.host
      if (previous.phase === 'closing' || previous.phase === 'lost') {
        previous.retirement ??= this.retire(conversation, previous)
        await previous.retirement
        if (conversation.host === previous) throw new Error('Previous terminal Host exit remains unconfirmed')
      } else {
        await previous.ready
        if (conversation.host === previous && previous.phase === 'ready') {
          this.cancelIdleRetirement(previous)
          return previous
        }
      }
    }
    if (!this.accepting || conversation.sealed) throw new Error('Terminal conversation is closed')
    const stale = [...this.hosts].filter(
      (item) => (item.phase === 'lost' || item.phase === 'closing') && !item.retirement
    )
    if (stale.length) {
      await Promise.all(
        stale.map(
          (item) => (item.retirement = this.retire(this.conversations.get(item.identity.conversationId)!, item))
        )
      )
      if (conversation.host) return this.ensureHost(conversation)
      if (!this.accepting || conversation.sealed) throw new Error('Terminal conversation is closed')
    }
    const identity = { conversationId: conversation.id, generation: terminalGeneration.parse(randomUUID()) }
    const instance = application.get('UtilityProcessManager').createInstance(definition, {
      restart: 'never',
      createInitData: () => ({
        host: identity,
        admissionRevision: conversation.revision,
        helperFile: application.getPath('feature.terminal.scope_helper_file'),
        ghosttyDirectory: application.getPath('feature.terminal.ghostty'),
        integrationDirectory: application.getPath('feature.terminal.integration')
      })
    })
    const host: Host = {
      identity,
      instance,
      ready: Promise.resolve(),
      sequence: 0,
      admissionRevision: conversation.revision,
      pending: 0,
      resources: new Set(),
      phase: 'starting',
      observer: new AbortController()
    }
    conversation.host = host
    this.hosts.add(host)
    const deadline = Promise.withResolvers<never>()
    const timer = setTimeout(() => deadline.reject(new Error('Terminal Host startup timed out')), 10_000)
    const handshake = async () => {
      const actual = await instance.request('identity', undefined, { signal: host.observer.signal })
      host.observer.signal.throwIfAborted()
      if (actual.generation !== identity.generation || actual.conversationId !== identity.conversationId)
        throw new Error('Terminal Host identity mismatch')
      const stream = await instance.openStream('observe', identity, {
        signal: host.observer.signal,
        input: limits,
        output: limits
      })
      void stream.completed.catch(() => {})
      void (async () => {
        try {
          for await (const frame of stream.output) {
            const id = terminalResourceId.parse(frame.metadata.id)
            const execution = conversation.executions.get(id)
            if (!execution || execution.ref.host.generation !== identity.generation || conversation.host !== host)
              continue
            if (frame.metadata.kind === 'output' && frame.payload) {
              const start = Number(frame.metadata.start)
              const gap = start !== execution.output.cursor || frame.metadata.truncated === true
              if (start !== execution.output.cursor) execution.output.reset(start)
              const outputSource =
                frame.metadata.source === 'stderr'
                  ? 'stderr'
                  : frame.metadata.source === 'stdout'
                    ? 'stdout'
                    : 'terminal'
              execution.output.append(frame.payload, outputSource)
              this.markOutputCompleteIfReady(execution)
              this.processTerminalOutputForMatchers(id, conversation.id, frame.payload, outputSource)
              try {
                execution.onOutput?.(frame.payload, gap, outputSource)
              } catch (error) {
                execution.outputError = error
                execution.onOutput = undefined
              }
            } else if (frame.metadata.kind === 'state' && frame.payload) {
              const state = JSON.parse(Buffer.from(frame.payload).toString('utf8')) as TerminalResourceState
              if (state.host.generation !== identity.generation || state.id !== id)
                throw new Error('Terminal observation identity mismatch')
              const prevProcessKind = execution.state?.process.kind
              if (!execution.state || execution.state.revision <= state.revision) execution.state = state
              if (prevProcessKind !== 'exited' && state.process.kind === 'exited') {
                this.flushTerminalOutputMatchers(id, conversation.id)
                this.terminalExitedPublisher?.emit({
                  resourceId: id,
                  conversationId: conversation.id,
                  exitCode: state.process.exitCode,
                  signal: state.process.signal
                })
              }
              this.updateUsage(execution)
              if (execution.state) this.resourceStates.fire(execution.state)
              if (state.cleanup === 'confirmed' && state.outputCursor === execution.output.cursor) {
                if (state.kind === 'pty' && state.screenAvailable !== false && !execution.screen) {
                  try {
                    const frames: TerminalViewFrame[] = []
                    let rowStart = 0
                    let bytes = 0
                    while (true) {
                      const frame = await instance.request('view', {
                        host: identity,
                        id,
                        viewId: 'retained-final',
                        rowStart,
                        offset: 0,
                        revision: frames[0]?.revision ?? null
                      })
                      bytes += Buffer.byteLength(JSON.stringify(frame))
                      if (bytes > 1024 * 1024 || this.screenBytes + bytes > MAX_RETAINED_SCREEN_BYTES)
                        throw new Error('Retained terminal screen capacity exceeded')
                      frames.push(frame)
                      if (frame.complete) break
                      rowStart += frame.rowIndices.length
                    }
                    execution.screen = frames
                    this.screenBytes += bytes
                  } catch (error) {
                    logger.warn('Final terminal screen could not be retained', { error, resourceId: id })
                  }
                  execution.state = { ...state, screenAvailable: Boolean(execution.screen) }
                }
                if (await instance.request('release', { host: identity, id })) {
                  host.resources.delete(id)
                  void this.recycle(conversation, host)
                }
                this.markOutputCompleteIfReady(execution)
              }
            }
            this.changed(conversation.id, id)
          }
          if (host.phase === 'ready') throw new Error('Terminal observation ended unexpectedly')
        } catch (error) {
          if (!host.observer.signal.aborted) this.lost(conversation, host, error)
        }
      })()
      for (const context of conversation.contexts.values()) {
        host.observer.signal.throwIfAborted()
        const result = await this.command(conversation, host, { kind: 'bind', context })
        if (result.kind !== 'context') throw new Error('Terminal Host binding failed')
      }
      host.observer.signal.throwIfAborted()
      if (host.phase === 'starting') host.phase = 'ready'
    }
    host.ready = Promise.race([handshake(), deadline.promise])
      .finally(() => clearTimeout(timer))
      .catch((error: unknown) => {
        this.lost(conversation, host, error)
        throw error
      })
    await host.ready
    return host
  }

  private lost(conversation: Conversation, host: Host, error: unknown): void {
    if (host.phase === 'closing' || host.phase === 'lost') return
    this.cancelIdleRetirement(host)
    host.phase = 'lost'
    for (const id of host.resources) {
      const execution = conversation.executions.get(id)
      if (execution?.state?.cleanup === 'confirmed') continue
      if (execution?.state)
        execution.state = {
          ...execution.state,
          process:
            execution.state.process.kind === 'exited'
              ? execution.state.process
              : { kind: 'lost', message: 'Terminal Host disconnected' },
          cleanup: 'unconfirmed',
          revision: execution.state.revision + 1
        }
    }
    for (const execution of conversation.executions.values()) {
      this.updateUsage(execution)
      if (execution.state) this.resourceStates.fire(execution.state)
    }
    logger.error('Terminal Host observation lost', { error, host: host.identity })
    this.changed(conversation.id)
    host.retirement = this.retire(conversation, host, true)
  }

  private async recoverCleanup(conversation: Conversation, host: Host): Promise<void> {
    // The observation stream can fail while the original Host can still confirm cleanup.
    try {
      const states = await host.instance.request(
        'seal',
        { host: host.identity, admissionRevision: conversation.revision },
        { signal: AbortSignal.timeout(recoverySealTimeoutMs) }
      )
      for (const state of states) {
        if (
          state.cleanup !== 'confirmed' ||
          state.host.conversationId !== conversation.id ||
          state.host.generation !== host.identity.generation ||
          !host.resources.has(state.id)
        )
          continue
        const execution = conversation.executions.get(state.id)
        if (
          !execution?.state ||
          execution.ref.host.generation !== host.identity.generation ||
          execution.state.cleanup !== 'unconfirmed'
        )
          continue

        // Sealing cannot recover missing output or the command result.
        execution.state = {
          ...execution.state,
          cleanup: 'confirmed',
          revision: Math.max(execution.state.revision, state.revision) + 1
        }
        this.updateUsage(execution)
        this.markOutputCompleteIfReady(execution)
        this.resourceStates.fire(execution.state)
      }
      this.changed(conversation.id)
    } catch (error) {
      logger.warn('Could not confirm cleanup before terminal Host retirement', { error, host: host.identity })
    }
  }

  private cancelIdleRetirement(host: Host): void {
    if (!host.idleTimer) return
    clearTimeout(host.idleTimer)
    host.idleTimer = undefined
  }

  private scheduleIdleRetirement(conversation: Conversation, host: Host): void {
    this.cancelIdleRetirement(host)
    const timer = setTimeout(() => {
      if (host.idleTimer !== timer) return
      host.idleTimer = undefined
      void this.recycle(conversation, host, true)
    }, this.hostIdleGraceMs)
    timer.unref?.()
    host.idleTimer = timer
  }

  private async recycle(conversation: Conversation, host: Host, immediate = false): Promise<void> {
    if (host.phase !== 'ready') return
    if (host.resources.size || host.pending || conversation.admissions || conversation.preparations.size) {
      this.cancelIdleRetirement(host)
      return
    }
    if (!immediate && !conversation.sealed && this.hostIdleGraceMs > 0) {
      this.scheduleIdleRetirement(conversation, host)
      return
    }
    this.cancelIdleRetirement(host)
    host.phase = 'closing'
    host.retirement = this.retire(conversation, host)
    await host.retirement
  }

  private async retire(conversation: Conversation, host: Host, recover = false): Promise<void> {
    this.cancelIdleRetirement(host)
    host.observer.abort()
    if (recover && host.resources.size) await this.recoverCleanup(conversation, host)
    try {
      await host.instance.stop()
      await host.instance.dispose()
      this.hosts.delete(host)
      if (conversation.host === host) conversation.host = undefined
    } catch (error) {
      host.retirement = undefined
      logger.error('Terminal Host exit remains unconfirmed', { error, host: host.identity })
    }
  }

  async prepareReopenConversation(conversationId: TerminalConversationId): Promise<void> {
    const conversation = this.conversations.get(conversationId)
    if (!conversation?.sealed) return
    if (this.hasActiveResources(conversationId)) throw new Error('Terminal cleanup remains unconfirmed')
    const host = conversation.host
    if (host) {
      this.cancelIdleRetirement(host)
      if (host.resources.size) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            listener.dispose()
            reject(new Error('Terminal output drain remains pending'))
          }, 5000)
          const listener = this.onDidChange((id) => {
            if (id === conversationId && !host.resources.size) {
              clearTimeout(timer)
              listener.dispose()
              resolve()
            }
          })
        })
      }
      await this.recycle(conversation, host, true)
      await host.retirement
      if (conversation.host === host) throw new Error('Terminal Host exit remains unconfirmed')
    }
  }

  async reopenConversation(conversationId: TerminalConversationId): Promise<void> {
    await this.prepareReopenConversation(conversationId)
    const conversation = this.conversations.get(conversationId)
    if (!conversation?.sealed) return
    for (const [id, context] of conversation.contexts)
      conversation.contexts.set(id, { ...context, revision: this.nextContextRevision++ })
    conversation.revision++
    conversation.sealed = false
  }

  async closeConversation(conversationId: TerminalConversationId): Promise<TerminalResourceState[]> {
    const conversation = this.conversations.get(conversationId)
    if (!conversation) return []
    conversation.sealed = true
    this.closedConversations.fire(conversationId)
    conversation.revision++
    const host = conversation.host
    if (host) this.cancelIdleRetirement(host)
    if (host && host.phase !== 'lost' && host.phase !== 'closing') {
      try {
        await host.ready
        const states = await host.instance.request('seal', {
          host: host.identity,
          admissionRevision: conversation.revision
        })
        for (const state of states) {
          const execution = conversation.executions.get(state.id)
          if (
            execution &&
            execution.ref.host.generation === host.identity.generation &&
            (!execution.state || execution.state.revision <= state.revision)
          ) {
            execution.state = state
            this.updateUsage(execution)
            this.markOutputCompleteIfReady(execution)
          }
        }
      } catch (error) {
        this.lost(conversation, host, error)
      }
    }
    await Promise.all(conversation.preparations)
    await Promise.all([...conversation.executions.values()].map((execution) => execution.ready))
    const remainingHost = conversation.host
    if (remainingHost?.phase === 'ready') await this.recycle(conversation, remainingHost, true)
    else if (remainingHost?.retirement) await remainingHost.retirement
    if (
      !conversation.host &&
      !conversation.bindings.size &&
      !conversation.executions.size &&
      this.conversations.get(conversationId) === conversation
    )
      this.conversations.delete(conversationId)
    return this.list(conversationId)
  }

  protected async onStop(): Promise<void> {
    this.accepting = false
    this.outputMatchers.clear()
    this.terminalExitedPublisher = undefined
    await Promise.all([...this.conversations.keys()].map((id) => this.closeConversation(id)))
    const uncertain = [...this.conversations.values()]
      .flatMap((conversation) => [...conversation.executions.values()])
      .filter((execution) => execution.state?.cleanup !== 'confirmed')
    if (uncertain.length) logger.error('Terminal shutdown has unconfirmed scopes', { count: uncertain.length })
    await Promise.all(
      [...this.hosts].map((host) => {
        const conversation = this.conversations.get(host.identity.conversationId)!
        return this.retire(conversation, host)
      })
    )
  }
}
