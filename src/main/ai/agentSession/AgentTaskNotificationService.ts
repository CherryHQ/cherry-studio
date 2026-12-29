import { randomUUID } from 'node:crypto'

import { application } from '@application'
import { BaseService, DependsOn, Emitter, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type {
  TerminalConversationId,
  TerminalResourceId,
  TerminalResourceState
} from '@main/services/terminal/contracts'
import type { TerminalResourceRef } from '@main/services/terminal/TerminalService'
import {
  AGENT_SESSION_SHELL_WAKEUPS_CACHE_KEY,
  type AgentSessionPendingShellWakeups
} from '@shared/ai/agentSessionShellWakeups'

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
  type ShellCompletionTaskMeta,
  type ShellWakeupDeliveryState,
  type ShellWakeupFilter,
  type ShellWakeupLaunchBinding,
  type ShellWakeupOwner
} from './shellCompletion'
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
  pending: Set<TerminalResourceId>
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

  id: TerminalResourceId
  state?: TerminalResourceState
  toolCallId?: string
  command?: string
  cwd?: string
  startedAt?: number
  completedAt?: number
  outputTail?: string
}
interface Conversation {
  executions: Map<TerminalResourceId, Execution>
  wakeupOwners: Map<string, ShellWakeupOwnerState>
}

function taskMeta(execution: Execution): ShellCompletionTaskMeta {
  return {
    command: execution.command,
    cwd: execution.cwd,
    startedAt: execution.startedAt,
    completedAt: execution.completedAt,
    outputTail: execution.outputTail
  }
}
@Injectable('AgentTaskNotificationService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['TerminalService'])
export class AgentTaskNotificationService extends BaseService {
  private readonly conversations = new Map<TerminalConversationId, Conversation>()
  private readonly shellCompletions = new Emitter<ShellWakeupOwner>()
  readonly onShellCompletionReady = this.shellCompletions.event

  protected override onInit() {
    const terminal = application.get('TerminalService')
    this.registerDisposable(
      terminal.onResourceState((state) => {
        const conversation = this.conversations.get(state.host.conversationId)
        const execution = conversation?.executions.get(state.id)
        if (!conversation || !execution) return
        execution.state = state
        this.reconcileShellCompletion(conversation, execution)
      })
    )
    this.registerDisposable(
      terminal.onConversationClosed((conversationId) => this.invalidateShellWakeups({ conversationId }))
    )
  }

  protected override onDestroy() {
    this.shellCompletions.dispose()
    this.conversations.clear()
  }

  // Reserve before admission awaits the host so cancellation also fences a late receipt.
  trackShellTask(
    sessionId: TerminalConversationId,
    id: TerminalResourceId,
    toolCallId: string | undefined,
    wakeupBinding?: ShellWakeupLaunchBinding,
    launch?: { command?: string; cwd?: string }
  ) {
    let conversation = this.conversations.get(sessionId)
    if (!conversation) {
      conversation = { executions: new Map(), wakeupOwners: new Map() }
      this.conversations.set(sessionId, conversation)
    }
    let wakeup: ShellWakeupRecord | undefined
    if (wakeupBinding) {
      const owner: ShellWakeupOwner = {
        sessionId,
        contextId: wakeupBinding.contextId,
        nativeThreadId: wakeupBinding.nativeThreadId,
        replyId: wakeupBinding.replyId
      }
      const ownerKey = shellWakeupOwnerKey(owner)
      if (!conversation.wakeupOwners.has(ownerKey)) {
        conversation.wakeupOwners.set(ownerKey, { owner, generation: 0, pending: new Set() })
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

    conversation.executions.set(id, {
      id,
      toolCallId,
      wakeup,
      startedAt: Date.now(),
      ...(launch?.command ? { command: launch.command } : {}),
      ...(launch?.cwd ? { cwd: launch.cwd } : {})
    })
  }

  publishShellReceipt(ref: TerminalResourceRef): void {
    const conversation = this.conversations.get(ref.host.conversationId)
    const execution = conversation?.executions.get(ref.id)
    if (!conversation || !execution || execution.state?.host.generation !== ref.host.generation) return
    if (execution.receiptPublished) return
    execution.receiptPublished = true
    if (execution.completion === undefined) execution.completion = 'pending'
    this.reconcileShellCompletion(conversation, execution)
  }

  private reconcileShellCompletion(conversation: Conversation, execution: Execution): void {
    const state = execution.state
    if (!state) return
    const wakeup = execution.wakeup
    if (wakeup && state.control.kind === 'user' && !isTerminalShellWakeupState(wakeup.state)) {
      wakeup.takenOver = true
      this.cancelSingleExecutionWakeup(conversation, execution)
      return
    }
    if (!isShellStateFinal(state)) return
    if (execution.completedAt === undefined) {
      execution.completedAt = Date.now()
      execution.outputTail = this.readOutputTail(state)
    }
    if (wakeup && !isTerminalShellWakeupState(wakeup.state)) {
      if (!isQualifyingShellWakeupOutcome(state)) {
        this.cancelSingleExecutionWakeup(conversation, execution)
      } else if (execution.receiptPublished && wakeup.state === 'running' && !wakeup.takenOver) {
        wakeup.state = 'pending'
        conversation.wakeupOwners.get(wakeup.ownerKey)!.pending.add(execution.id)
        wakeup.completedAt = Date.now()
        this.shellCompletions.fire(wakeup.owner)
        this.syncPendingWakeupCache(state.host.conversationId)
      }
    }
  }

  /** Mirror the conversation's pending wakeups into the shared cache the queue dock renders. */
  private syncPendingWakeupCache(conversationId: TerminalConversationId): void {
    try {
      const cache = application.get('CacheService')
      const key = AGENT_SESSION_SHELL_WAKEUPS_CACHE_KEY(conversationId)
      const conversation = this.conversations.get(conversationId)
      const items: AgentSessionPendingShellWakeups = []
      if (conversation) {
        for (const ownerState of conversation.wakeupOwners.values()) {
          for (const id of ownerState.pending) {
            const execution = conversation.executions.get(id)
            if (!execution?.state || !isShellStateFinal(execution.state)) continue
            items.push({ id, ...(execution.command ? { command: execution.command } : {}) })
          }
        }
      }
      if (items.length > 0) cache.setShared(key, items)
      else cache.deleteShared(key)
    } catch {
      // Cache mirror is best-effort; it must never break the wake state machine.
    }
  }

  /** The last lines a finished task printed, ANSI-stripped and bounded, for the divider summary. */
  private readOutputTail(state: TerminalResourceState): string | undefined {
    try {
      const terminal = application.get('TerminalService')
      const ref = { host: state.host, id: state.id }
      const from = Math.max(0, state.outputCursor - 64 * 1024)
      const raw = terminal
        .readText(ref, from, 64 * 1024)
        .output
        // strip ANSI escape sequences
        // oxlint-disable-next-line no-control-regex -- ESC (0x1b) starts every ANSI escape sequence.
        .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
        .replace(/\r/g, '')
      const lines = raw
        .split('\n')
        .map((line) => line.replace(/\s+$/, ''))
        .filter((line) => line.trim().length > 0)
      if (!lines.length) return undefined
      const tail = lines.slice(-40).join('\n')
      return tail.length > 4000 ? tail.slice(-4000) : tail
    } catch {
      return undefined
    }
  }

  private cancelSingleExecutionWakeup(conversation: Conversation, execution: Execution): void {
    const wakeup = execution.wakeup
    if (!wakeup || isTerminalShellWakeupState(wakeup.state)) return
    const ownerState = conversation.wakeupOwners.get(wakeup.ownerKey)
    wakeup.state = 'cancelled'
    wakeup.tokenNonce = undefined
    if (ownerState) {
      ownerState.pending.delete(execution.id)
      if (ownerState.inFlight?.executionIds.includes(execution.id)) {
        ownerState.inFlight.executionIds = ownerState.inFlight.executionIds.filter((id) => id !== execution.id)
        if (ownerState.inFlight.executionIds.length === 0) ownerState.inFlight = undefined
      }
      if (ownerState.retryBatch?.executionIds.includes(execution.id)) {
        ownerState.retryBatch.executionIds = ownerState.retryBatch.executionIds.filter((id) => id !== execution.id)
        if (ownerState.retryBatch.executionIds.length === 0) ownerState.retryBatch = undefined
      }
    }
    const conversationId = execution.state?.host.conversationId
    if (conversationId) this.syncPendingWakeupCache(conversationId)
  }

  private notifyOwnerIfPending(ownerState: ShellWakeupOwnerState): void {
    this.syncPendingWakeupCache(ownerState.owner.sessionId)
    if (ownerState.inFlight || ownerState.retryBatch) return
    if (ownerState.pending.size > 0) {
      this.shellCompletions.fire(ownerState.owner)
    }
  }

  claimActiveShellCompletions(
    conversationId: TerminalConversationId,
    thread: string,
    options?: { maxBatchSize?: number; excludeWakeupPending?: boolean }
  ): ActiveShellCompletionClaim | undefined {
    const conversation = this.conversations.get(conversationId)
    if (!conversation) return undefined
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
          // Background-work wakes must land as their own turn (divider), never as an in-request
          // notice: leave pending wakeups to the idle-continuation delivery path.
          if (options?.excludeWakeupPending) continue
          const ownerState = conversation.wakeupOwners.get(wakeup.ownerKey)
          if (!ownerState || ownerState.inFlight || ownerState.retryBatch) continue
          const list = claimedByOwner.get(wakeup.ownerKey) ?? []
          list.push(execution.id)
          claimedByOwner.set(wakeup.ownerKey, list)
          ownerState.pending.delete(execution.id)
          wakeup.state = 'active_request'
          wakeup.attempts++
          wakeup.batchId = batchId
          wakeup.tokenNonce = nonce
          wakeup.ownerGeneration = ownerState.generation
          execution.completion = 'claimed'
          execution.passiveClaimNonce = nonce
          tasks.push(toShellCompletionItem(state, wakeup.toolCallId, taskMeta(execution)))
          continue
        }
        // Wake-cancelled or exhausted tasks still preserve ordinary same-thread passive reporting unless discarded.
        if ((wakeup.state === 'cancelled' || wakeup.state === 'exhausted') && execution.completion === 'pending') {
          execution.completion = 'claimed'
          execution.passiveClaimNonce = nonce
          tasks.push(toShellCompletionItem(state, wakeup.toolCallId, taskMeta(execution)))
        }
        continue
      }
      if (execution.completion === 'pending') {
        execution.completion = 'claimed'
        execution.passiveClaimNonce = nonce
        tasks.push(toShellCompletionItem(state, execution.toolCallId, taskMeta(execution)))
      }
    }

    if (tasks.length === 0) return undefined
    this.syncPendingWakeupCache(conversationId)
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
    if (!conversation) return undefined
    for (const ownerState of conversation.wakeupOwners.values()) {
      if (ownerState.inFlight) continue
      if (ownerState.retryBatch) {
        if (now >= ownerState.retryBatch.retryAt) return ownerState.owner
        continue
      }
      if (ownerState.pending.size > 0) {
        return ownerState.owner
      }
    }
    return undefined
  }

  listPendingShellWakeupSessions(now = Date.now()): TerminalConversationId[] {
    const sessions: TerminalConversationId[] = []
    for (const [id, conversation] of this.conversations) {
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
        if (!ownerState.inFlight && ownerState.pending.size > 0) {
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
    if (!conversation) return undefined
    let earliest: number | undefined
    for (const ownerState of conversation.wakeupOwners.values()) {
      if (!ownerState.retryBatch || ownerState.inFlight) continue
      const delay = Math.max(0, ownerState.retryBatch.retryAt - now)
      earliest = earliest === undefined ? delay : Math.min(earliest, delay)
    }
    return earliest
  }

  /** Whether this conversation still has a shell-task wake waiting to be delivered: a pending
   *  batch, an in-flight idle continuation, or a scheduled retry. */
  hasPendingShellWakeup(conversationId: TerminalConversationId): boolean {
    const conversation = this.conversations.get(conversationId)
    if (!conversation) return false
    for (const ownerState of conversation.wakeupOwners.values()) {
      if (ownerState.inFlight?.route === 'idle') return true
      if (ownerState.retryBatch) return true
      if (!ownerState.inFlight && ownerState.pending.size > 0) return true
    }
    return false
  }

  listInFlightIdleShellClaims(conversationId: TerminalConversationId): IdleShellWakeupClaim[] {
    const conversation = this.conversations.get(conversationId)
    if (!conversation) return []
    const claims: IdleShellWakeupClaim[] = []
    for (const ownerState of conversation.wakeupOwners.values()) {
      const inFlight = ownerState.inFlight
      if (!inFlight || inFlight.route !== 'idle' || !inFlight.submissionId) continue
      const tasks: ShellCompletionItem[] = []
      for (const execId of inFlight.executionIds) {
        const exec = conversation.executions.get(execId)
        if (exec?.state && exec.wakeup?.state === 'idle_continuation') {
          tasks.push(toShellCompletionItem(exec.state, exec.wakeup.toolCallId, taskMeta(exec)))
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
    if (!conversation) return undefined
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
          tasks.push(toShellCompletionItem(execution.state!, wakeup.toolCallId, taskMeta(execution)))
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
        this.syncPendingWakeupCache(conversationId)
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
    const candidates = [...ownerState.pending]
      .map((id) => conversation.executions.get(id)!)
      .filter(
        (execution) =>
          execution.wakeup?.ownerKey === ownerKey && execution.wakeup.state === 'pending' && execution.state
      )
      .sort((a, b) => (a.wakeup!.completedAt ?? 0) - (b.wakeup!.completedAt ?? 0))
      .filter((execution, _, items) => execution.wakeup!.attempts === items[0].wakeup!.attempts)
      .slice(0, maxBatchSize)
    if (candidates.length === 0) return undefined

    const attempt = candidates[0].wakeup!.attempts + 1
    const batchId = randomUUID()
    const submissionId = `shell-task:${batchId}`
    const nonce = randomUUID()
    const token: ShellClaimToken = {
      conversationId,
      route: 'idle',
      batchId,
      attempt,
      nonce,
      ownerKey,
      ownerGeneration: ownerState.generation
    }
    const executionIds: TerminalResourceId[] = []
    const tasks: ShellCompletionItem[] = []
    for (const execution of candidates) {
      const wakeup = execution.wakeup!
      wakeup.state = 'idle_continuation'
      ownerState.pending.delete(execution.id)
      wakeup.attempts = attempt
      wakeup.batchId = batchId
      wakeup.submissionId = submissionId
      wakeup.tokenNonce = nonce
      wakeup.ownerGeneration = ownerState.generation
      executionIds.push(execution.id)
      tasks.push(toShellCompletionItem(execution.state!, wakeup.toolCallId, taskMeta(execution)))
    }
    ownerState.inFlight = {
      route: 'idle',
      token,
      batchId,
      submissionId,
      attempt,
      executionIds,
      admitted: false
    }
    this.syncPendingWakeupCache(conversationId)
    return {
      token,
      owner: ownerState.owner,
      batchId,
      submissionId,
      attempt,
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

    for (const ownerState of touchedOwners) this.notifyOwnerIfPending(ownerState)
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
            if (!consumeBudget) wakeup.attempts--
            ownerState.pending.add(execution.id)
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
      this.notifyOwnerIfPending(ownerState)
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
      this.syncPendingWakeupCache(token.conversationId)
      return true
    }

    for (const id of inFlight.executionIds) {
      const execution = conversation.executions.get(id)
      const wakeup = execution?.wakeup
      if (!wakeup || wakeup.state !== 'idle_continuation' || wakeup.tokenNonce !== token.nonce) continue
      wakeup.state = 'pending'
      ownerState.pending.add(execution.id)
      wakeup.attempts--
      wakeup.batchId = undefined
      wakeup.submissionId = undefined
      wakeup.tokenNonce = undefined
    }
    this.syncPendingWakeupCache(token.conversationId)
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
        this.syncPendingWakeupCache(token.conversationId)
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
    this.notifyOwnerIfPending(ownerState)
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
      if (filter.executionId !== undefined && execution.id !== filter.executionId) continue
      const wakeup = execution.wakeup
      if (wakeup && matchesOwner(wakeup.owner)) {
        if (!isTerminalShellWakeupState(wakeup.state)) {
          conversation.wakeupOwners.get(wakeup.ownerKey)?.pending.delete(execution.id)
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
    this.syncPendingWakeupCache(filter.conversationId)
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
    if (!conversation) return []
    const updates: ShellCompletionItem[] = []
    for (const execution of conversation.executions.values()) {
      const state = execution.state
      if (execution.completion !== 'pending' || !state || state.context.contextId !== thread) continue
      if (state.cleanup !== 'confirmed' && state.cleanup !== 'unconfirmed') continue
      updates.push(
        toShellCompletionItem(state, execution.wakeup?.toolCallId ?? execution.toolCallId, taskMeta(execution))
      )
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
        if (execution.wakeup?.state === 'pending') {
          conversation?.wakeupOwners.get(execution.wakeup.ownerKey)?.pending.delete(execution.id)
          execution.wakeup.state = 'acknowledged'
        }
      }
    }
    this.syncPendingWakeupCache(conversationId)
  }
}
