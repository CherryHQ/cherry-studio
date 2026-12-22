import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'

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
import type { TerminalViewFrame, GhosttyTheme, TerminalResourceView, TerminalViewLayout } from '@shared/types/terminal'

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
import {
  DEFAULT_MAX_SHELL_WAKEUP_ATTEMPTS,
  DEFAULT_SHELL_COMPLETION_BATCH_SIZE,
  DEFAULT_SHELL_WAKEUP_RETRY_DELAY_MS,
  isQualifyingShellWakeupOutcome,
  isShellStateFinal,
  isTerminalShellWakeupState,
  shellWakeupOwnerKey,
  toShellCompletionItem,
  type ActiveShellCompletionClaim,
  type IdleShellWakeupClaim,
  type ShellClaimToken,
  type ShellCompletionItem,
  type ShellWakeupDeliveryState,
  type ShellWakeupFilter,
  type ShellWakeupLaunchBinding,
  type ShellWakeupOwner
} from './shellCompletion'
import { TerminalCapture } from './TerminalCapture'

const logger = loggerService.withContext('TerminalService')
const MAX_MATCHER_PATTERN_LENGTH = 512
const MAX_MATCHER_BUFFER_CHARS = 16 * 1024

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

interface TerminalOutputMatcher {
  pattern: string
  regex: RegExp
  resourceId?: string
  conversationId?: string
  lineBuffers: Map<string, string>
  emit: (payload: {
    resourceId: string
    conversationId: string
    pattern: string
    line: string
    source: 'stdout' | 'stderr' | 'terminal'
  }) => void
}
const definition = defineUtilityProcess<TerminalHostContract, TerminalHostInit>({
  id: 'terminal.host',
  entry: 'terminal-host',
  cancellation: 'cooperative'
})
const limits = { maxFrameBytes: 64 * 1024, maxBufferedBytes: 256 * 1024, maxBufferedFrames: 8, maxPendingWrites: 2 }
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
class HostCapacityError extends Error {}
interface ShellWakeupRecord {
  readonly owner: ShellWakeupOwner
  readonly ownerKey: string
  readonly toolCallId: string
  state: ShellWakeupDeliveryState
  attempts: number
  takenOver: boolean
  batchId?: string
  submissionId?: string
  tokenNonce?: string
  ownerGeneration?: number
  completedAt?: number
}
interface ShellWakeupOwnerState {
  owner: ShellWakeupOwner
  generation: number
  inFlight?: {
    route: 'active' | 'idle'
    token: ShellClaimToken
    batchId: string
    submissionId?: string
    attempt: number
    executionIds: TerminalResourceId[]
    ambiguous?: boolean
    admitted?: boolean
  }
  retryBatch?: {
    batchId: string
    submissionId: string
    attempt: number
    executionIds: TerminalResourceId[]
    retryAt: number
  }
}
interface Execution {
  completion?: 'pending' | 'claimed' | 'delivered' | 'discarded'
  passiveClaimNonce?: string
  receiptPublished?: boolean
  wakeup?: ShellWakeupRecord
  reservation?: { context: TerminalLease['context']; turnId: string; cancelled: boolean }
  ref: TerminalResourceRef
  kind: TerminalLaunch['kind']
  state?: TerminalResourceState
  toolCallId?: string
  toolTaskId?: string
  usageId?: string
  output: TerminalCapture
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
  wakeupOwners: Map<string, ShellWakeupOwnerState>
  host?: Host
}

@Injectable('TerminalService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['UtilityProcessManager', 'AgentWorkspaceStorageService'])
export class TerminalService extends BaseService {
  private readonly changes = new Emitter<TerminalConversationId>()
  readonly onDidChange = this.changes.event
  private readonly shellCompletions = new Emitter<ShellWakeupOwner>()
  readonly onShellCompletionReady = this.shellCompletions.event
  private readonly views = new Map<
    string,
    { owner: WindowId; ref: TerminalResourceRef; pending: boolean; lastOperation: number; offset: number }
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
  private bindingCount = 0
  private pending = 0
  private screenBytes = 0

  protected onInit(): void {
    this.registerDisposable(this.changes)
    this.registerDisposable(this.shellCompletions)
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
      lineBuffers: new Map(),
      emit
    }
    this.outputMatchers.add(matcher)
    return {
      dispose: () => {
        this.outputMatchers.delete(matcher)
        matcher.lineBuffers.clear()
      }
    }
  }

  /** Match streamed terminal output chunks against active demand-driven MCP matchers. */
  public processTerminalOutputForMatchers(
    resourceId: string,
    conversationId: string,
    chunk: Uint8Array,
    source: 'stdout' | 'stderr' | 'terminal'
  ): void {
    if (this.outputMatchers.size === 0 || chunk.length === 0) return
    const text = Buffer.from(chunk).toString('utf8')
    for (const matcher of [...this.outputMatchers]) {
      if (matcher.resourceId && matcher.resourceId !== resourceId) continue
      if (matcher.conversationId && matcher.conversationId !== conversationId) continue
      const combined = (matcher.lineBuffers.get(resourceId) ?? '') + text
      const lines = combined.split('\n')
      let remainder = lines.pop() ?? ''
      if (remainder.length > MAX_MATCHER_BUFFER_CHARS) {
        remainder = remainder.slice(-MAX_MATCHER_BUFFER_CHARS)
      }
      if (remainder.length > 0) matcher.lineBuffers.set(resourceId, remainder)
      else matcher.lineBuffers.delete(resourceId)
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
      const remaining = matcher.lineBuffers.get(resourceId)
      matcher.lineBuffers.delete(resourceId)
      if (!remaining) continue
      const line = remaining.endsWith('\r') ? remaining.slice(0, -1) : remaining
      matcher.regex.lastIndex = 0
      if (matcher.regex.test(line)) {
        matcher.emit({ resourceId, conversationId, pattern: matcher.pattern, line, source: 'terminal' })
      }
    }
  }

  async createUserTerminal(
    conversationId: string,
    cwd: string,
    shell: 'default' | 'bash' | 'powershell',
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
      const requested =
        shell === 'default'
          ? env.SHELL ||
            process.env.SHELL ||
            (process.platform === 'win32' ? 'powershell' : process.platform === 'darwin' ? 'zsh' : 'bash')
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

  private conversation(value: string): Conversation {
    const id = terminalConversationId.parse(value)
    let conversation = this.conversations.get(id)
    if (!conversation) {
      if (!this.accepting || this.conversations.size >= 1024) throw new Error('Terminal conversation capacity exceeded')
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
        executions: new Map(),
        wakeupOwners: new Map()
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
        await host.ready
        await host.instance.request('advanceAdmission', {
          host: host.identity,
          admissionRevision: conversation.revision
        })
        host.admissionRevision = conversation.revision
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
    wakeup?: ShellWakeupLaunchBinding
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
    const active = [...conversation.executions.values()].filter((item) => item.state?.cleanup !== 'confirmed')
    const globalPipes = [...this.conversations.values()].reduce(
      (count, item) =>
        count +
        [...item.executions.values()].filter(
          (execution) => execution.kind === 'pipe' && execution.state?.cleanup !== 'confirmed'
        ).length,
      0
    )
    if (
      conversation.bindings.size + conversation.mutations.size >= 1024 ||
      this.bindingCount >= 4096 ||
      active.filter((item) => item.kind === launch.kind).length >= 4 ||
      (launch.kind === 'pipe' && globalPipes >= 16) ||
      this.pending >= 32 ||
      conversation.admissions >= 8
    )
      return Promise.resolve({ kind: 'rejected', reason: 'capacity_exceeded' })
    const id = terminalResourceId.parse(randomUUID())
    const completion = Promise.withResolvers<TerminalReceipt>()
    const wakeupBinding = launch.kind === 'pipe' && launch.shell === 'bash' && input.wakeup ? input.wakeup : undefined
    let wakeup: ShellWakeupRecord | undefined
    if (wakeupBinding) {
      const owner: ShellWakeupOwner = {
        sessionId: conversation.id,
        contextId: wakeupBinding.contextId,
        nativeThreadId: wakeupBinding.nativeThreadId,
        replyId: wakeupBinding.replyId
      }
      const ownerKey = shellWakeupOwnerKey(owner)
      if (!conversation.wakeupOwners.has(ownerKey)) {
        conversation.wakeupOwners.set(ownerKey, { owner, generation: 0 })
      }
      wakeup = {
        owner,
        ownerKey,
        toolCallId: wakeupBinding.toolCallId,
        state: 'running',
        attempts: 0,
        takenOver: false
      }
    }
    const execution: Execution = {
      ref: { id, host: { conversationId: conversation.id, generation: terminalGeneration.parse(randomUUID()) } },
      kind: launch.kind,
      ...(wakeup && { wakeup }),
      ...(retention.kind === 'turn' && {
        reservation: { context: input.lease.context, turnId: retention.turnId, cancelled: false }
      }),
      ...(launch.kind === 'pipe' && { toolCallId: input.toolCallId ?? input.replayKey, toolTaskId: input.toolTaskId }),
      output: new TerminalCapture(64 * 1024),
      ready: completion.promise,
      onOutput: input.onOutput
    }
    conversation.executions.set(id, execution)
    conversation.bindings.set(key, { signature, execution })
    this.bindingCount++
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
        dispatched = true
        const receipt = await this.command(conversation, host, {
          kind: 'start',
          id,
          context: input.lease.context,
          retention,
          launch
        })
        if (receipt.kind === 'rejected' && receipt.reason !== 'outcome_unknown') {
          host.resources.delete(id)
          application.get('AgentWorkspaceStorageService').releaseUsage(execution.usageId)
        }
        this.updateUsage(execution)
        return receipt
      } catch (error) {
        if (error instanceof HostCapacityError) return { kind: 'rejected', reason: 'capacity_exceeded' } as const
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
      if (receipt.kind === 'resource') this.reconcileShellCompletion(conversation, execution)
      if (receipt.kind === 'rejected' && (!dispatched || receipt.reason !== 'outcome_unknown'))
        conversation.executions.delete(id)
      completion.resolve(receipt)
      this.changes.fire(conversation.id)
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
    if (mutations.size + conversation.bindings.size >= 1024 || this.bindingCount >= 4096)
      return Promise.resolve({ kind: 'rejected', reason: 'capacity_exceeded' })
    const completion = Promise.withResolvers<TerminalReceipt>()
    mutations.set(key, { signature, receipt: completion.promise })
    this.bindingCount++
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
    const host = conversation?.host
    if (
      !conversation ||
      !host ||
      host.identity.generation !== ref.host.generation ||
      host.phase !== 'ready' ||
      command.id !== ref.id
    )
      return { kind: 'rejected', reason: 'stale_generation' }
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

  publishShellReceipt(ref: TerminalResourceRef): void {
    const conversation = this.conversations.get(ref.host.conversationId)
    const execution = conversation?.executions.get(ref.id)
    if (!conversation || !execution || execution.ref.host.generation !== ref.host.generation) return
    if (execution.kind !== 'pipe' || execution.receiptPublished) return
    execution.receiptPublished = true
    if (!conversation.sealed && execution.completion === undefined) execution.completion = 'pending'
    this.reconcileShellCompletion(conversation, execution)
  }

  private reconcileShellCompletion(conversation: Conversation, execution: Execution): void {
    if (execution.kind !== 'pipe') return
    const state = execution.state
    if (!state) return
    const wakeup = execution.wakeup
    if (wakeup && state.control.kind === 'user' && !isTerminalShellWakeupState(wakeup.state)) {
      wakeup.takenOver = true
      this.cancelSingleExecutionWakeup(conversation, execution)
      return
    }
    if (!isShellStateFinal(state)) return
    if (wakeup && !isTerminalShellWakeupState(wakeup.state)) {
      if (conversation.sealed || !isQualifyingShellWakeupOutcome(state)) {
        this.cancelSingleExecutionWakeup(conversation, execution)
      } else if (execution.receiptPublished && wakeup.state === 'running' && !wakeup.takenOver) {
        wakeup.state = 'pending'
        wakeup.completedAt = Date.now()
        this.shellCompletions.fire(wakeup.owner)
      }
    }
    if (execution.receiptPublished && !conversation.sealed && execution.completion === undefined) {
      execution.completion = 'pending'
    }
  }

  private cancelSingleExecutionWakeup(conversation: Conversation, execution: Execution): void {
    const wakeup = execution.wakeup
    if (!wakeup || isTerminalShellWakeupState(wakeup.state)) return
    const ownerState = conversation.wakeupOwners.get(wakeup.ownerKey)
    wakeup.state = 'cancelled'
    wakeup.tokenNonce = undefined
    if (ownerState) {
      ownerState.generation++
      if (ownerState.inFlight?.executionIds.includes(execution.ref.id)) {
        ownerState.inFlight.executionIds = ownerState.inFlight.executionIds.filter((id) => id !== execution.ref.id)
        if (ownerState.inFlight.executionIds.length === 0) ownerState.inFlight = undefined
      }
      if (ownerState.retryBatch?.executionIds.includes(execution.ref.id)) {
        ownerState.retryBatch.executionIds = ownerState.retryBatch.executionIds.filter((id) => id !== execution.ref.id)
        if (ownerState.retryBatch.executionIds.length === 0) ownerState.retryBatch = undefined
      }
    }
  }

  private hasPendingWakeupForOwner(conversation: Conversation, ownerKey: string): boolean {
    if (conversation.sealed) return false
    for (const execution of conversation.executions.values()) {
      if (execution.wakeup?.ownerKey === ownerKey && execution.wakeup.state === 'pending') return true
    }
    return false
  }

  private notifyOwnerIfPending(conversation: Conversation, ownerState: ShellWakeupOwnerState): void {
    if (conversation.sealed || ownerState.inFlight || ownerState.retryBatch) return
    if (this.hasPendingWakeupForOwner(conversation, shellWakeupOwnerKey(ownerState.owner))) {
      this.shellCompletions.fire(ownerState.owner)
    }
  }

  claimActiveShellCompletions(
    conversationId: TerminalConversationId,
    thread: string,
    options?: { maxBatchSize?: number }
  ): ActiveShellCompletionClaim | undefined {
    const conversation = this.conversations.get(conversationId)
    if (!conversation || conversation.sealed) return undefined
    const maxBatchSize = options?.maxBatchSize ?? DEFAULT_SHELL_COMPLETION_BATCH_SIZE
    const batchId = randomUUID()
    const nonce = randomUUID()
    const token: ShellClaimToken = {
      conversationId,
      route: 'active',
      batchId,
      attempt: 1,
      nonce
    }
    const tasks: ShellCompletionItem[] = []
    const claimedByOwner = new Map<string, TerminalResourceId[]>()

    for (const execution of conversation.executions.values()) {
      if (tasks.length >= maxBatchSize) break
      const state = execution.state
      if (!state || state.context.contextId !== thread || !isShellStateFinal(state)) continue
      const wakeup = execution.wakeup
      if (wakeup) {
        if (wakeup.state === 'pending') {
          const ownerState = conversation.wakeupOwners.get(wakeup.ownerKey)
          if (!ownerState || ownerState.inFlight || ownerState.retryBatch) continue
          const list = claimedByOwner.get(wakeup.ownerKey) ?? []
          list.push(execution.ref.id)
          claimedByOwner.set(wakeup.ownerKey, list)
          wakeup.state = 'active_request'
          wakeup.attempts++
          wakeup.batchId = batchId
          wakeup.tokenNonce = nonce
          wakeup.ownerGeneration = ownerState.generation
          execution.completion = 'claimed'
          execution.passiveClaimNonce = nonce
          tasks.push(toShellCompletionItem(state, wakeup.toolCallId))
          continue
        }
        // Wake-cancelled or exhausted tasks still preserve ordinary same-thread passive reporting unless discarded.
        if ((wakeup.state === 'cancelled' || wakeup.state === 'exhausted') && execution.completion === 'pending') {
          execution.completion = 'claimed'
          execution.passiveClaimNonce = nonce
          tasks.push(toShellCompletionItem(state, wakeup.toolCallId))
        }
        continue
      }
      if (execution.completion === 'pending') {
        execution.completion = 'claimed'
        execution.passiveClaimNonce = nonce
        tasks.push(toShellCompletionItem(state, execution.toolCallId))
      }
    }

    if (tasks.length === 0) return undefined
    for (const [ownerKey, executionIds] of claimedByOwner) {
      const ownerState = conversation.wakeupOwners.get(ownerKey)
      if (!ownerState) continue
      ownerState.inFlight = {
        route: 'active',
        token: { ...token, ownerKey, ownerGeneration: ownerState.generation },
        batchId,
        attempt: 1,
        executionIds
      }
    }
    return { token, tasks }
  }

  peekNextShellWakeupOwner(conversationId: TerminalConversationId, now = Date.now()): ShellWakeupOwner | undefined {
    const conversation = this.conversations.get(conversationId)
    if (!conversation || conversation.sealed || !this.accepting) return undefined
    for (const ownerState of conversation.wakeupOwners.values()) {
      if (ownerState.inFlight) continue
      if (ownerState.retryBatch) {
        if (now >= ownerState.retryBatch.retryAt) return ownerState.owner
        continue
      }
      if (this.hasPendingWakeupForOwner(conversation, shellWakeupOwnerKey(ownerState.owner))) {
        return ownerState.owner
      }
    }
    return undefined
  }

  listPendingShellWakeupSessions(now = Date.now()): TerminalConversationId[] {
    const sessions: TerminalConversationId[] = []
    for (const [id, conversation] of this.conversations) {
      if (conversation.sealed) continue
      let needsCheck = false
      for (const ownerState of conversation.wakeupOwners.values()) {
        if (ownerState.inFlight?.route === 'idle') {
          needsCheck = true
          break
        }
        if (ownerState.retryBatch && now >= ownerState.retryBatch.retryAt) {
          needsCheck = true
          break
        }
        if (
          !ownerState.inFlight &&
          this.hasPendingWakeupForOwner(conversation, shellWakeupOwnerKey(ownerState.owner))
        ) {
          needsCheck = true
          break
        }
      }
      if (needsCheck) sessions.push(id)
    }
    return sessions
  }

  nextShellWakeupRetryDelayMs(conversationId: TerminalConversationId, now = Date.now()): number | undefined {
    const conversation = this.conversations.get(conversationId)
    if (!conversation || conversation.sealed) return undefined
    let earliest: number | undefined
    for (const ownerState of conversation.wakeupOwners.values()) {
      if (!ownerState.retryBatch || ownerState.inFlight) continue
      const delay = Math.max(0, ownerState.retryBatch.retryAt - now)
      earliest = earliest === undefined ? delay : Math.min(earliest, delay)
    }
    return earliest
  }

  listInFlightIdleShellClaims(conversationId: TerminalConversationId): IdleShellWakeupClaim[] {
    const conversation = this.conversations.get(conversationId)
    if (!conversation || conversation.sealed) return []
    const claims: IdleShellWakeupClaim[] = []
    for (const ownerState of conversation.wakeupOwners.values()) {
      const inFlight = ownerState.inFlight
      if (!inFlight || inFlight.route !== 'idle' || !inFlight.submissionId) continue
      const tasks: ShellCompletionItem[] = []
      for (const execId of inFlight.executionIds) {
        const exec = conversation.executions.get(execId)
        if (exec?.state && exec.wakeup?.state === 'idle_continuation') {
          tasks.push(toShellCompletionItem(exec.state, exec.wakeup.toolCallId))
        }
      }
      claims.push({
        token: inFlight.token,
        owner: ownerState.owner,
        batchId: inFlight.batchId,
        submissionId: inFlight.submissionId,
        attempt: inFlight.attempt,
        maxAttempts: DEFAULT_MAX_SHELL_WAKEUP_ATTEMPTS,
        tasks,
        ambiguous: inFlight.ambiguous,
        admitted: inFlight.admitted
      })
    }
    return claims
  }

  findIdleShellClaimBySubmission(
    conversationId: TerminalConversationId,
    submissionId: string
  ): IdleShellWakeupClaim | undefined {
    return this.listInFlightIdleShellClaims(conversationId).find((claim) => claim.submissionId === submissionId)
  }

  claimIdleShellWakeups(
    conversationId: TerminalConversationId,
    owner: ShellWakeupOwner,
    options?: { maxBatchSize?: number; maxAttempts?: number; now?: number }
  ): IdleShellWakeupClaim | undefined {
    const conversation = this.conversations.get(conversationId)
    if (!conversation || conversation.sealed || !this.accepting) return undefined
    const ownerKey = shellWakeupOwnerKey(owner)
    const ownerState = conversation.wakeupOwners.get(ownerKey)
    if (!ownerState || ownerState.inFlight) return undefined
    const now = options?.now ?? Date.now()
    const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_SHELL_WAKEUP_ATTEMPTS

    if (ownerState.retryBatch) {
      if (now < ownerState.retryBatch.retryAt) return undefined
      const retry = ownerState.retryBatch
      const liveIds = retry.executionIds.filter(
        (id) => conversation.executions.get(id)?.wakeup?.state === 'retry_pending'
      )
      ownerState.retryBatch = undefined
      if (liveIds.length > 0) {
        const attempt = retry.attempt + 1
        const nonce = randomUUID()
        const token: ShellClaimToken = {
          conversationId,
          route: 'idle',
          batchId: retry.batchId,
          attempt,
          nonce,
          ownerKey,
          ownerGeneration: ownerState.generation
        }
        const tasks: ShellCompletionItem[] = []
        for (const id of liveIds) {
          const execution = conversation.executions.get(id)!
          const wakeup = execution.wakeup!
          wakeup.state = 'idle_continuation'
          wakeup.attempts = attempt
          wakeup.tokenNonce = nonce
          wakeup.ownerGeneration = ownerState.generation
          tasks.push(toShellCompletionItem(execution.state!, wakeup.toolCallId))
        }
        ownerState.inFlight = {
          route: 'idle',
          token,
          batchId: retry.batchId,
          submissionId: retry.submissionId,
          attempt,
          executionIds: liveIds,
          admitted: true
        }
        return {
          token,
          owner: ownerState.owner,
          batchId: retry.batchId,
          submissionId: retry.submissionId,
          attempt,
          maxAttempts,
          tasks,
          admitted: true
        }
      }
    }

    const maxBatchSize = options?.maxBatchSize ?? DEFAULT_SHELL_COMPLETION_BATCH_SIZE
    const candidates = [...conversation.executions.values()]
      .filter(
        (execution) =>
          execution.wakeup?.ownerKey === ownerKey && execution.wakeup.state === 'pending' && execution.state
      )
      .sort((a, b) => (a.wakeup!.completedAt ?? 0) - (b.wakeup!.completedAt ?? 0))
      .slice(0, maxBatchSize)
    if (candidates.length === 0) return undefined

    const batchId = randomUUID()
    const submissionId = `shell-task:${batchId}`
    const nonce = randomUUID()
    const token: ShellClaimToken = {
      conversationId,
      route: 'idle',
      batchId,
      attempt: 1,
      nonce,
      ownerKey,
      ownerGeneration: ownerState.generation
    }
    const executionIds: TerminalResourceId[] = []
    const tasks: ShellCompletionItem[] = []
    for (const execution of candidates) {
      const wakeup = execution.wakeup!
      wakeup.state = 'idle_continuation'
      wakeup.attempts = 1
      wakeup.batchId = batchId
      wakeup.submissionId = submissionId
      wakeup.tokenNonce = nonce
      wakeup.ownerGeneration = ownerState.generation
      executionIds.push(execution.ref.id)
      tasks.push(toShellCompletionItem(execution.state!, wakeup.toolCallId))
    }
    ownerState.inFlight = {
      route: 'idle',
      token,
      batchId,
      submissionId,
      attempt: 1,
      executionIds,
      admitted: false
    }
    return {
      token,
      owner: ownerState.owner,
      batchId,
      submissionId,
      attempt: 1,
      maxAttempts,
      tasks,
      admitted: false
    }
  }

  confirmIdleShellClaimAdmitted(token: ShellClaimToken): boolean {
    const ownerState = this.matchingIdleOwnerState(token)
    if (!ownerState?.inFlight) return false
    ownerState.inFlight.admitted = true
    ownerState.inFlight.ambiguous = false
    return true
  }

  markIdleShellClaimAmbiguous(token: ShellClaimToken): boolean {
    const ownerState = this.matchingIdleOwnerState(token)
    if (!ownerState?.inFlight) return false
    ownerState.inFlight.ambiguous = true
    return true
  }

  private matchingIdleOwnerState(token: ShellClaimToken): ShellWakeupOwnerState | undefined {
    if (token.route !== 'idle' || !token.ownerKey) return undefined
    const conversation = this.conversations.get(token.conversationId)
    const ownerState = conversation?.wakeupOwners.get(token.ownerKey)
    if (
      !ownerState?.inFlight ||
      ownerState.inFlight.route !== 'idle' ||
      ownerState.inFlight.token.nonce !== token.nonce ||
      ownerState.generation !== token.ownerGeneration
    ) {
      return undefined
    }
    return ownerState
  }

  acknowledgeShellClaim(token: ShellClaimToken): boolean {
    const conversation = this.conversations.get(token.conversationId)
    if (!conversation) return false
    let acknowledged = false
    const touchedOwners = new Set<ShellWakeupOwnerState>()

    if (token.route === 'idle') {
      const ownerState = this.matchingIdleOwnerState(token)
      if (!ownerState?.inFlight) return false
      for (const id of ownerState.inFlight.executionIds) {
        const execution = conversation.executions.get(id)
        const wakeup = execution?.wakeup
        if (
          !execution ||
          !wakeup ||
          wakeup.state !== 'idle_continuation' ||
          wakeup.tokenNonce !== token.nonce ||
          wakeup.ownerGeneration !== ownerState.generation
        ) {
          continue
        }
        wakeup.state = 'acknowledged'
        wakeup.tokenNonce = undefined
        execution.completion = 'delivered'
        execution.passiveClaimNonce = undefined
        acknowledged = true
      }
      ownerState.inFlight = undefined
      if (ownerState.retryBatch?.batchId === token.batchId) ownerState.retryBatch = undefined
      touchedOwners.add(ownerState)
    } else {
      for (const execution of conversation.executions.values()) {
        const wakeup = execution.wakeup
        if (wakeup && wakeup.state === 'active_request' && wakeup.tokenNonce === token.nonce) {
          const ownerState = conversation.wakeupOwners.get(wakeup.ownerKey)
          if (
            ownerState &&
            ownerState.generation === wakeup.ownerGeneration &&
            ownerState.inFlight?.token.nonce === token.nonce
          ) {
            wakeup.state = 'acknowledged'
            wakeup.tokenNonce = undefined
            execution.completion = 'delivered'
            execution.passiveClaimNonce = undefined
            acknowledged = true
            touchedOwners.add(ownerState)
          }
        } else if (execution.completion === 'claimed' && execution.passiveClaimNonce === token.nonce) {
          execution.completion = 'delivered'
          execution.passiveClaimNonce = undefined
          acknowledged = true
        }
      }
      for (const ownerState of touchedOwners) {
        if (ownerState.inFlight?.token.nonce === token.nonce) ownerState.inFlight = undefined
      }
    }

    for (const ownerState of touchedOwners) this.notifyOwnerIfPending(conversation, ownerState)
    return acknowledged
  }

  releaseActiveShellClaim(
    token: ShellClaimToken,
    options?: { consumeBudget?: boolean; maxAttempts?: number }
  ): boolean {
    if (token.route !== 'active') return false
    const conversation = this.conversations.get(token.conversationId)
    if (!conversation) return false
    const consumeBudget = options?.consumeBudget !== false
    const maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_SHELL_WAKEUP_ATTEMPTS
    let released = false
    const touchedOwners = new Set<ShellWakeupOwnerState>()

    for (const execution of conversation.executions.values()) {
      const wakeup = execution.wakeup
      if (wakeup && wakeup.state === 'active_request' && wakeup.tokenNonce === token.nonce) {
        const ownerState = conversation.wakeupOwners.get(wakeup.ownerKey)
        if (
          ownerState &&
          ownerState.generation === wakeup.ownerGeneration &&
          ownerState.inFlight?.token.nonce === token.nonce
        ) {
          wakeup.tokenNonce = undefined
          if (consumeBudget && wakeup.attempts >= maxAttempts) {
            wakeup.state = 'exhausted'
          } else {
            wakeup.state = 'pending'
          }
          if (execution.completion === 'claimed') execution.completion = 'pending'
          execution.passiveClaimNonce = undefined
          released = true
          touchedOwners.add(ownerState)
        }
      } else if (execution.completion === 'claimed' && execution.passiveClaimNonce === token.nonce) {
        execution.completion = 'pending'
        execution.passiveClaimNonce = undefined
        released = true
      }
    }
    for (const ownerState of touchedOwners) {
      if (ownerState.inFlight?.token.nonce === token.nonce) ownerState.inFlight = undefined
      this.notifyOwnerIfPending(conversation, ownerState)
    }
    return released
  }

  releaseIdleShellClaimUnadmitted(token: ShellClaimToken, now = Date.now()): boolean {
    const conversation = this.conversations.get(token.conversationId)
    const ownerState = this.matchingIdleOwnerState(token)
    if (!conversation || !ownerState?.inFlight) return false
    const inFlight = ownerState.inFlight
    ownerState.inFlight = undefined

    if (inFlight.admitted && inFlight.submissionId) {
      const liveIds: TerminalResourceId[] = []
      for (const id of inFlight.executionIds) {
        const execution = conversation.executions.get(id)
        const wakeup = execution?.wakeup
        if (!wakeup || wakeup.state !== 'idle_continuation' || wakeup.tokenNonce !== token.nonce) continue
        wakeup.state = 'retry_pending'
        wakeup.attempts = Math.max(1, inFlight.attempt - 1)
        wakeup.tokenNonce = undefined
        liveIds.push(id)
      }
      if (liveIds.length > 0) {
        ownerState.retryBatch = {
          batchId: inFlight.batchId,
          submissionId: inFlight.submissionId,
          attempt: Math.max(1, inFlight.attempt - 1),
          executionIds: liveIds,
          retryAt: now
        }
      }
      return true
    }

    for (const id of inFlight.executionIds) {
      const execution = conversation.executions.get(id)
      const wakeup = execution?.wakeup
      if (!wakeup || wakeup.state !== 'idle_continuation' || wakeup.tokenNonce !== token.nonce) continue
      wakeup.state = 'pending'
      wakeup.attempts = 0
      wakeup.batchId = undefined
      wakeup.submissionId = undefined
      wakeup.tokenNonce = undefined
    }
    return true
  }

  failIdleShellClaim(
    token: ShellClaimToken,
    options: { retryable: boolean; retryDelayMs?: number; maxAttempts?: number; now?: number }
  ): { status: 'ignored' | 'exhausted' } | { status: 'retry_pending'; retryAt: number } {
    const conversation = this.conversations.get(token.conversationId)
    const ownerState = this.matchingIdleOwnerState(token)
    if (!conversation || !ownerState?.inFlight) return { status: 'ignored' }
    const inFlight = ownerState.inFlight
    ownerState.inFlight = undefined
    const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_SHELL_WAKEUP_ATTEMPTS
    const now = options.now ?? Date.now()

    if (options.retryable && inFlight.attempt < maxAttempts && inFlight.submissionId) {
      const retryAt = now + (options.retryDelayMs ?? DEFAULT_SHELL_WAKEUP_RETRY_DELAY_MS)
      const liveIds: TerminalResourceId[] = []
      for (const id of inFlight.executionIds) {
        const execution = conversation.executions.get(id)
        const wakeup = execution?.wakeup
        if (!wakeup || wakeup.state !== 'idle_continuation' || wakeup.tokenNonce !== token.nonce) continue
        wakeup.state = 'retry_pending'
        wakeup.tokenNonce = undefined
        liveIds.push(id)
      }
      if (liveIds.length > 0) {
        ownerState.retryBatch = {
          batchId: inFlight.batchId,
          submissionId: inFlight.submissionId,
          attempt: inFlight.attempt,
          executionIds: liveIds,
          retryAt
        }
        return { status: 'retry_pending', retryAt }
      }
    }

    for (const id of inFlight.executionIds) {
      const execution = conversation.executions.get(id)
      const wakeup = execution?.wakeup
      if (!wakeup || wakeup.state !== 'idle_continuation' || wakeup.tokenNonce !== token.nonce) continue
      wakeup.state = 'exhausted'
      wakeup.tokenNonce = undefined
    }
    if (ownerState.retryBatch?.batchId === inFlight.batchId) ownerState.retryBatch = undefined
    this.notifyOwnerIfPending(conversation, ownerState)
    return { status: 'exhausted' }
  }

  cancelShellWakeups(filter: ShellWakeupFilter): number {
    return this.suppressShellWakeups(filter, false)
  }

  invalidateShellWakeups(filter: ShellWakeupFilter): number {
    return this.suppressShellWakeups(filter, true)
  }

  private suppressShellWakeups(filter: ShellWakeupFilter, discardPassive: boolean): number {
    const conversation = this.conversations.get(filter.conversationId)
    if (!conversation) return 0
    let count = 0
    const matchesOwner = (owner: ShellWakeupOwner) => {
      if (filter.contextId !== undefined && owner.contextId !== filter.contextId) return false
      if (filter.exceptContextId !== undefined && owner.contextId === filter.exceptContextId) return false
      if (filter.replyId !== undefined && owner.replyId !== filter.replyId) return false
      return true
    }

    for (const execution of conversation.executions.values()) {
      if (filter.executionId !== undefined && execution.ref.id !== filter.executionId) continue
      const wakeup = execution.wakeup
      if (wakeup && matchesOwner(wakeup.owner)) {
        if (!isTerminalShellWakeupState(wakeup.state)) {
          wakeup.state = 'cancelled'
          wakeup.tokenNonce = undefined
          count++
        }
        if (discardPassive) {
          execution.completion = 'discarded'
          execution.passiveClaimNonce = undefined
        } else if (execution.completion === 'claimed') {
          execution.completion = 'pending'
          execution.passiveClaimNonce = undefined
        }
      } else if (
        discardPassive &&
        execution.kind === 'pipe' &&
        filter.contextId === undefined &&
        filter.exceptContextId === undefined &&
        filter.replyId === undefined
      ) {
        execution.completion = 'discarded'
        execution.passiveClaimNonce = undefined
      }
    }

    for (const ownerState of conversation.wakeupOwners.values()) {
      if (!matchesOwner(ownerState.owner)) continue
      if (filter.executionId !== undefined) {
        if (ownerState.inFlight?.executionIds.includes(filter.executionId)) {
          ownerState.generation++
          ownerState.inFlight.executionIds = ownerState.inFlight.executionIds.filter((id) => id !== filter.executionId)
          if (ownerState.inFlight.executionIds.length === 0) ownerState.inFlight = undefined
        }
        if (ownerState.retryBatch?.executionIds.includes(filter.executionId)) {
          ownerState.retryBatch.executionIds = ownerState.retryBatch.executionIds.filter(
            (id) => id !== filter.executionId
          )
          if (ownerState.retryBatch.executionIds.length === 0) ownerState.retryBatch = undefined
        }
      } else {
        ownerState.generation++
        ownerState.inFlight = undefined
        ownerState.retryBatch = undefined
      }
    }
    return count
  }

  getShellWakeupState(
    conversationId: TerminalConversationId,
    executionId: TerminalResourceId
  ): ShellWakeupDeliveryState | undefined {
    return this.conversations.get(conversationId)?.executions.get(executionId)?.wakeup?.state
  }

  pendingShellCompletions(conversationId: TerminalConversationId, thread: string) {
    const conversation = this.conversations.get(conversationId)
    if (!conversation || conversation.sealed) return []
    const updates: ShellCompletionItem[] = []
    for (const execution of conversation.executions.values()) {
      const state = execution.state
      if (execution.completion !== 'pending' || !state || state.context.contextId !== thread) continue
      if (state.cleanup !== 'confirmed' && state.cleanup !== 'unconfirmed') continue
      updates.push(toShellCompletionItem(state, execution.wakeup?.toolCallId ?? execution.toolCallId))
    }
    return updates
  }

  acknowledgeShellCompletions(
    conversationId: TerminalConversationId,
    thread: string,
    tasks: readonly { executionId: TerminalResourceId }[]
  ) {
    const conversation = this.conversations.get(conversationId)
    for (const { executionId } of tasks) {
      const execution = conversation?.executions.get(executionId)
      if (execution?.completion === 'pending' && execution.state?.context.contextId === thread) {
        execution.completion = 'delivered'
        if (execution.wakeup?.state === 'pending') execution.wakeup.state = 'acknowledged'
      }
    }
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
    this.views.set(id, { owner, ref, pending: false, lastOperation: 0, offset: 0 })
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
      const host = conversation?.host
      if (!host || host.identity.generation !== view.ref.host.generation || host.phase !== 'ready')
        throw new Error('Terminal Host is unavailable')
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

  private viewHost(viewId: string, owner: WindowId) {
    const view = this.ownedView(viewId, owner)
    const host = this.conversations.get(view.ref.host.conversationId)?.host
    return {
      host: host?.phase === 'ready' && host.identity.generation === view.ref.host.generation ? host : null,
      ref: { ...view.ref, viewId }
    }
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
    if (this.controllingViews.get(view.ref.id) === viewId) this.controllingViews.delete(view.ref.id)
    const host = this.conversations.get(view.ref.host.conversationId)?.host
    if (host?.identity.generation === view.ref.host.generation && host.phase === 'ready')
      await host.instance.request('detachView', { ...view.ref, viewId })
  }

  async viewLink(
    viewId: string,
    owner: WindowId,
    input: { revision: number; geometryEpoch: number; x: number; y: number }
  ): Promise<string | null> {
    const view = this.ownedView(viewId, owner)
    const host = this.conversations.get(view.ref.host.conversationId)?.host
    if (!host || host.phase !== 'ready' || host.identity.generation !== view.ref.host.generation) return null
    return host.instance.request('link', { ...view.ref, viewId, ...input })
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

  private async command(conversation: Conversation, host: Host, command: TerminalCommand): Promise<TerminalReceipt> {
    const admissionRevision = conversation.revision
    host.pending++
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
          this.reconcileShellCompletion(conversation, execution)
        }
        this.changes.fire(conversation.id)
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
        if (conversation.host === previous && previous.phase === 'ready') return previous
      }
    }
    if (!this.accepting || conversation.sealed) throw new Error('Terminal conversation is closed')
    if (this.hosts.size >= 8) {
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
    }
    if (this.hosts.size >= 8) throw new HostCapacityError('Terminal Host capacity exceeded')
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
              execution.output.append(frame.payload)
              const outputSource =
                frame.metadata.source === 'stderr'
                  ? 'stderr'
                  : frame.metadata.source === 'stdout'
                    ? 'stdout'
                    : 'terminal'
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
              this.reconcileShellCompletion(conversation, execution)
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
                      if (bytes > 1024 * 1024 || this.screenBytes + bytes > 32 * 1024 * 1024)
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
              }
            }
            this.changes.fire(conversation.id)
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
      this.reconcileShellCompletion(conversation, execution)
    }
    logger.error('Terminal Host lost; cleanup remains unconfirmed', { error, host: host.identity })
    this.changes.fire(conversation.id)
    host.retirement = this.retire(conversation, host)
  }

  private async recycle(conversation: Conversation, host: Host): Promise<void> {
    if (
      host.phase !== 'ready' ||
      host.resources.size ||
      host.pending ||
      conversation.admissions ||
      conversation.preparations.size
    )
      return
    host.phase = 'closing'
    host.retirement = this.retire(conversation, host)
    await host.retirement
  }

  private async retire(conversation: Conversation, host: Host): Promise<void> {
    host.observer.abort()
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
      await this.recycle(conversation, host)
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
    this.invalidateShellWakeups({ conversationId })
    conversation.revision++
    const host = conversation.host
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
          }
        }
      } catch (error) {
        this.lost(conversation, host, error)
      }
    }
    await Promise.all(conversation.preparations)
    await Promise.all([...conversation.executions.values()].map((execution) => execution.ready))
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
