import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { AgentSessionDeliveryRoutingError, agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { CreateAgentSessionInput } from '@data/services/AgentSessionService'
import { loggerService } from '@logger'
import { isAgentSessionWorkspaceError } from '@main/ai/runtime/agentSessionWorkspace'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { terminalConversationId } from '@main/services/terminal/contracts'
import { DEFAULT_SHELL_WAKEUP_RETRY_DELAY_MS } from '@main/services/terminal/shellCompletion'
import type { AgentSessionScheduledRun, DeliveryPayload } from '@shared/ai/agentSessionDelivery'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { ErrorCode, isDataApiError } from '@shared/data/api/errors'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

import {
  agentChatContextProvider,
  ChannelAdapterListener,
  finalizeInterruptedParts,
  type StreamListener
} from '../streamManager'
import { durableDeliveryTarget, recoverSessionDeliveries } from './recoverSessionDeliveries'

const logger = loggerService.withContext('AgentSessionDeliveryService')
// Filesystem availability has no app event (for example, an external workspace volume remount).
// Keep this low-frequency fallback; move to path-specific events if the platform exposes them.
const DELIVERY_RETRY_SWEEP_MS = 60_000

class DeliveryClaimLostError extends Error {}

class AgentSessionDeliverySubscriber implements StreamListener {
  readonly id: string

  constructor(messageId: string) {
    this.id = `agent-delivery:${messageId}`
  }

  onChunk(): void {}
  onDone(): void {}
  onPaused(): void {}
  onError(): void {}
  isAlive(): boolean {
    return true
  }
}

export type AcceptSessionDeliveryInput = {
  senderAgentId: string
  senderSessionId: string
  receiverSessionId: string
  replyPolicy?: 'none' | 'completion'
  wakeupKind?: 'mcp-task' | 'mcp-events'
  autoApproveHeadlessTools?: boolean
  readonlyEventTurn?: boolean
  permissionModeOverride?: AgentPermissionMode
  beforePersist?: (tx: DbOrTx) => void
  onPersist?: (tx: DbOrTx, message: AgentSessionMessageEntity) => void
  /** Marks a scheduled task run's report; its relay turn streams to the task's channels. */
  scheduledRun?: AgentSessionScheduledRun
} & DeliveryPayload

export type CreateSessionDeliveryInput = {
  delegation?: true
  senderAgentId: string
  senderSessionId: string
  targetAgentId?: string
  sessionName: string
  workspace: CreateAgentSessionInput['workspace']
  environmentId?: string | null
  replyPolicy?: 'none' | 'completion'
  scheduledRun?: AgentSessionScheduledRun
} & DeliveryPayload

@Injectable('AgentSessionDeliveryService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['AgentSessionRuntimeService', 'AiStreamManager', 'TerminalService'])
export class AgentSessionDeliveryService extends BaseService {
  private readonly pauseHolds = new Set<symbol>()
  private readonly kicks = new Map<string, Promise<void>>()
  private readonly pendingKicks = new Set<string>()
  private readonly inFlight = new Map<Promise<void>, string>()
  private readonly suppressedSessionIds = new Set<string>()
  private readonly shellRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly shutdownUnsubscribers: Disposable[] = []
  private isShuttingDown = false

  protected override onInit(): void {
    this.isShuttingDown = false
    const runtime = application.get('AgentSessionRuntimeService')
    const terminal = application.get('TerminalService')
    const trackSubscription = (disposable: Disposable | undefined) => {
      if (!disposable) return
      this.shutdownUnsubscribers.push(disposable)
      this.registerDisposable(disposable)
    }
    trackSubscription(
      runtime.onTurnTerminal((event) => {
        if (event.boundary === 'row-roll') return
        this.track(`terminal:${event.assistantMessageId}`, this.handleTurnTerminal(event))
        if (!event.userCancelled) this.kick(event.sessionId)
      })
    )
    trackSubscription(runtime.onRuntimeIdle(({ sessionId }) => this.kick(sessionId)))
    trackSubscription(terminal.onShellCompletionReady?.((owner) => this.kick(owner.sessionId)))
    for (const sessionId of recoverSessionDeliveries()) this.suppressedSessionIds.add(sessionId)
    for (const sessionId of terminal.listPendingShellWakeupSessions?.() ?? []) this.suppressedSessionIds.add(sessionId)
  }

  protected override async onAllReady(): Promise<void> {
    await application.get('AgentSessionRuntimeService').whenStartupRecoverySettles()
    if (this.isShuttingDown) return
    this.registerInterval(() => this.kick(), DELIVERY_RETRY_SWEEP_MS)
    this.kick()
  }

  protected override async onStop(): Promise<void> {
    this.isShuttingDown = true
    for (const disposable of this.shutdownUnsubscribers.splice(0)) disposable.dispose()
    for (const timer of this.shellRetryTimers.values()) clearTimeout(timer)
    this.shellRetryTimers.clear()
    await this.waitForInFlight()
  }

  accept(input: AcceptSessionDeliveryInput): AgentSessionMessageEntity {
    this.assertWritesAvailable()
    const message = agentSessionMessageService.acceptSessionDelivery({
      ...input,
      senderMessageId: application.get('AgentSessionRuntimeService').getExecutionHead(input.senderSessionId)
    })
    this.kick(message.sessionId)
    return message
  }

  acceptWithNewSession(input: CreateSessionDeliveryInput): {
    session: AgentSessionEntity
    message: AgentSessionMessageEntity
  } {
    this.assertWritesAvailable()
    const created = agentSessionMessageService.createSessionWithDelivery({
      ...input,
      senderMessageId: application.get('AgentSessionRuntimeService').getExecutionHead(input.senderSessionId)
    })
    this.kick(created.message.sessionId)
    return created
  }

  kick(sessionId?: string): void {
    if (this.isShuttingDown) return
    if (this.isWriteQuiesced) {
      if (sessionId) this.suppressedSessionIds.add(sessionId)
      else {
        for (const message of agentSessionMessageService.listRecoverableSessionDeliveries()) {
          this.suppressedSessionIds.add(message.sessionId)
        }
        for (const shellSessionId of application.get('TerminalService').listPendingShellWakeupSessions?.() ?? []) {
          this.suppressedSessionIds.add(shellSessionId)
        }
      }
      return
    }

    if (!sessionId) {
      const targets = new Set<string>([
        ...agentSessionMessageService.listRecoverableSessionDeliveries().map((message) => message.sessionId),
        ...(application.get('TerminalService').listPendingShellWakeupSessions?.() ?? [])
      ])
      for (const targetSessionId of targets) {
        this.kick(targetSessionId)
      }
      return
    }
    if (this.kicks.has(sessionId)) {
      this.pendingKicks.add(sessionId)
      return
    }

    const work = Promise.resolve()
      .then(() => this.runSessionQueue(sessionId))
      .catch((error) => logger.error('Agent Session delivery kick failed', { sessionId, error }))
      .finally(() => {
        this.kicks.delete(sessionId)
        this.inFlight.delete(work)
        if (this.pendingKicks.delete(sessionId)) this.kick(sessionId)
      })
    this.kicks.set(sessionId, work)
    this.inFlight.set(work, `kick:${sessionId}`)
  }

  get isWriteQuiesced(): boolean {
    return this.pauseHolds.size > 0
  }

  pause(reason?: string): Disposable {
    const token = Symbol(reason)
    this.pauseHolds.add(token)
    logger.info('AgentSessionDeliveryService paused', { reason: reason ?? null, holds: this.pauseHolds.size })
    return {
      dispose: () => {
        if (!this.pauseHolds.delete(token)) return
        logger.info('AgentSessionDeliveryService pause hold released', {
          reason: reason ?? null,
          holds: this.pauseHolds.size
        })
        if (this.pauseHolds.size > 0 || this.isShuttingDown) return
        const sessionIds = new Set<string>([
          ...this.suppressedSessionIds,
          ...(application.get('TerminalService').listPendingShellWakeupSessions?.() ?? [])
        ])
        this.suppressedSessionIds.clear()
        if (sessionIds.size === 0) this.kick()
        else sessionIds.forEach((sessionId) => this.kick(sessionId))
      }
    }
  }

  async drainInFlight(opts: { timeoutMs: number }): Promise<{ stragglerIds: string[] }> {
    const deadline = Date.now() + opts.timeoutMs
    while (this.inFlight.size > 0 && Date.now() < deadline) {
      const snapshot = [...this.inFlight.keys()]
      const remaining = deadline - Date.now()
      await Promise.race([
        Promise.allSettled(snapshot),
        new Promise<void>((resolve) => setTimeout(resolve, Math.max(remaining, 0)))
      ])
    }
    return { stragglerIds: [...this.inFlight.values()] }
  }

  listActiveWork(): Array<{ id: string; summary: string }> {
    return [...this.inFlight.values()].map((id) => ({ id, summary: 'Agent Session delivery handoff' }))
  }

  private track(id: string, work: Promise<void>): void {
    this.inFlight.set(work, id)
    void work
      .catch((error) => logger.error('Tracked Agent Session delivery work failed', { id, error }))
      .finally(() => this.inFlight.delete(work))
  }

  private async waitForInFlight(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.keys()])
    }
  }

  async drainSessionQueues(sessionIds: readonly string[]): Promise<void> {
    for (;;) {
      const queues = sessionIds.flatMap((sessionId) => {
        const queue = this.kicks.get(sessionId)
        return queue ? [queue] : []
      })
      if (queues.length === 0) return
      await Promise.allSettled(queues)
    }
  }

  private assertWritesAvailable(): void {
    if (this.isShuttingDown || this.isWriteQuiesced || application.get('AiStreamManager').isWriteQuiesced) {
      throw new Error('Agent Session delivery writes are paused')
    }
  }

  private async runSessionQueue(sessionId: string): Promise<void> {
    let revalidatedRequestId: string | undefined
    while (!this.isShuttingDown && !this.isWriteQuiesced) {
      if (await this.reconcileCompletedDelivery(sessionId)) return
      const next = agentSessionMessageService.listAcceptedSessionDeliveries(sessionId)[0]
      if (!next) {
        const shellOutcome = await this.dispatchShellWakeup(sessionId)
        if (shellOutcome === 'continue') continue
        return
      }
      const outcome = await this.dispatchOne(next)
      if (outcome === 'settled') {
        revalidatedRequestId = undefined
        continue
      }
      // Validation crosses an async boundary, so one fresh snapshot retry is useful. Never spin on
      // one durable row: a deterministic mismatch must release backup/shutdown drains.
      if (outcome === 'revalidate' && revalidatedRequestId !== next.id) {
        revalidatedRequestId = next.id
        continue
      }
      return
    }
  }

  private scheduleShellRetry(sessionId: string, retryAt: number): void {
    if (this.isShuttingDown) return
    const existing = this.shellRetryTimers.get(sessionId)
    if (existing) clearTimeout(existing)
    const delay = Math.max(0, retryAt - Date.now())
    const timer = setTimeout(() => {
      this.shellRetryTimers.delete(sessionId)
      this.kick(sessionId)
    }, delay)
    timer.unref?.()
    this.shellRetryTimers.set(sessionId, timer)
  }

  private async dispatchShellWakeup(sessionId: string): Promise<'idle' | 'blocked' | 'started' | 'continue'> {
    const terminal = application.get('TerminalService')
    if (
      !terminal.peekNextShellWakeupOwner ||
      !terminal.claimIdleShellWakeups ||
      !terminal.listInFlightIdleShellClaims
    ) {
      return 'idle'
    }
    const conversationId = terminalConversationId.parse(sessionId)
    const manager = application.get('AiStreamManager')
    const runtime = application.get('AgentSessionRuntimeService')
    if (
      !runtime.validateShellTaskOwner ||
      !runtime.admitShellTaskContinuation ||
      !runtime.lookupShellTaskContinuation
    ) {
      return 'idle'
    }
    const topicId = buildAgentSessionTopicId(sessionId)
    let outcome: 'idle' | 'blocked' | 'started' | 'continue' = 'idle'

    await manager.withDispatchLock(topicId, async () => {
      await manager.whenTerminalDispatchSettled(topicId)
      if (this.isShuttingDown || this.isWriteQuiesced || manager.isWriteQuiesced) {
        this.suppressedSessionIds.add(sessionId)
        outcome = 'blocked'
        return
      }
      if (manager.hasLiveStream(topicId) || runtime.isSessionBusy(sessionId)) {
        outcome = 'blocked'
        return
      }

      // Reconcile any unacknowledged in-flight idle claim before claiming another batch.
      const inFlightClaims = terminal.listInFlightIdleShellClaims(conversationId)
      if (inFlightClaims.length > 0) {
        const claim = inFlightClaims[0]
        const lookup = await runtime.lookupShellTaskContinuation(claim.owner, claim.submissionId)
        if (lookup.status === 'accepted') {
          terminal.acknowledgeShellClaim(claim.token)
          outcome = 'continue'
          return
        }
        if (lookup.status === 'in_flight') {
          outcome = 'blocked'
          return
        }
        if (lookup.status === 'cancelled') {
          terminal.cancelShellWakeups({
            conversationId,
            contextId: claim.owner.contextId,
            replyId: claim.owner.replyId
          })
          outcome = 'continue'
          return
        }
        if (lookup.status === 'invalid_owner') {
          terminal.invalidateShellWakeups({
            conversationId,
            contextId: claim.owner.contextId,
            replyId: claim.owner.replyId
          })
          outcome = 'continue'
          return
        }
        if (lookup.status === 'not_found') {
          terminal.releaseIdleShellClaimUnadmitted(claim.token)
          outcome = 'continue'
          return
        }
        const failed = terminal.failIdleShellClaim(claim.token, { retryable: true })
        if (failed.status === 'retry_pending') this.scheduleShellRetry(sessionId, failed.retryAt)
        outcome = failed.status === 'exhausted' ? 'continue' : 'blocked'
        return
      }

      const owner = terminal.peekNextShellWakeupOwner(conversationId)
      if (!owner) {
        const retryDelay = terminal.nextShellWakeupRetryDelayMs?.(conversationId)
        if (retryDelay !== undefined) this.scheduleShellRetry(sessionId, Date.now() + retryDelay)
        outcome = 'idle'
        return
      }

      const validation = runtime.validateShellTaskOwner(owner)
      if (!validation.valid) {
        terminal.invalidateShellWakeups({
          conversationId,
          contextId: owner.contextId,
          replyId: owner.replyId
        })
        outcome = 'continue'
        return
      }

      const claim = terminal.claimIdleShellWakeups(conversationId, owner)
      if (!claim) {
        outcome = 'blocked'
        return
      }

      const result = await runtime.admitShellTaskContinuation(claim)
      if (result.status === 'admitted' || result.status === 'in_flight') {
        terminal.confirmIdleShellClaimAdmitted(claim.token)
        outcome = 'started'
        return
      }
      if (result.status === 'already_accepted') {
        terminal.acknowledgeShellClaim(claim.token)
        outcome = 'continue'
        return
      }
      if (result.status === 'busy') {
        terminal.releaseIdleShellClaimUnadmitted(claim.token)
        if (!runtime.isSessionBusy(sessionId) && !manager.hasLiveStream(topicId)) {
          this.scheduleShellRetry(sessionId, Date.now() + 50)
        }
        outcome = 'blocked'
        return
      }
      if (result.status === 'cancelled') {
        terminal.cancelShellWakeups({
          conversationId,
          contextId: owner.contextId,
          replyId: owner.replyId
        })
        outcome = 'continue'
        return
      }
      if (result.status === 'invalid_owner') {
        terminal.invalidateShellWakeups({
          conversationId,
          contextId: owner.contextId,
          replyId: owner.replyId
        })
        outcome = 'continue'
        return
      }
      if (result.status === 'ambiguous') {
        terminal.markIdleShellClaimAmbiguous(claim.token)
        this.scheduleShellRetry(sessionId, Date.now() + DEFAULT_SHELL_WAKEUP_RETRY_DELAY_MS)
        outcome = 'blocked'
        return
      }
      if (result.status === 'rejected' && result.code === 'closed') {
        terminal.releaseIdleShellClaimUnadmitted(claim.token)
        outcome = 'blocked'
        return
      }
      const failed = terminal.failIdleShellClaim(claim.token, { retryable: true })
      if (failed.status === 'retry_pending') this.scheduleShellRetry(sessionId, failed.retryAt)
      outcome = failed.status === 'exhausted' ? 'continue' : 'blocked'
    })

    return outcome
  }

  private async dispatchOne(
    message: AgentSessionMessageEntity
  ): Promise<'blocked' | 'started' | 'settled' | 'revalidate' | 'stale'> {
    const manager = application.get('AiStreamManager')
    const runtime = application.get('AgentSessionRuntimeService')
    const topicId = buildAgentSessionTopicId(message.sessionId)
    let outcome: 'blocked' | 'started' | 'settled' | 'revalidate' | 'stale' = 'stale'

    await manager.withDispatchLock(topicId, async () => {
      // The idle kick lands mid-dispatch; admitting before it settles evicts the stream and skips
      // its terminal lifecycle (see startAgentSessionRun).
      await manager.whenTerminalDispatchSettled(topicId)

      if (this.isShuttingDown || this.isWriteQuiesced || manager.isWriteQuiesced) {
        this.suppressedSessionIds.add(message.sessionId)
        outcome = 'blocked'
        return
      }
      if (manager.hasLiveStream(topicId) || runtime.isSessionBusy(message.sessionId)) {
        outcome = 'blocked'
        return
      }

      let current: AgentSessionMessageEntity
      try {
        current = agentSessionMessageService.getSessionMessage(message.sessionId, message.id)
      } catch (error) {
        if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) return
        throw error
      }
      if (current.delivery?.status !== 'accepted') return

      let validated
      try {
        validated = await agentChatContextProvider.validateDispatch({
          trigger: 'submit-message',
          topicId,
          userMessageParts: current.data.parts ?? [],
          headless: true,
          agentDeliveryMessage: current
        })
      } catch (error) {
        if (isAgentSessionWorkspaceError(error) && error.retryable) {
          logger.warn('Agent Session delivery target workspace is temporarily unavailable', {
            deliveryId: current.id,
            sessionId: current.sessionId,
            error
          })
          outcome = 'blocked'
          return
        }
        this.failBeforeStart(current, error)
        outcome = 'settled'
        return
      }

      // Validation crosses an async boundary. Backup pause, lifecycle stop, or another writer may
      // have changed admission state while the driver was validating the target.
      if (this.isShuttingDown || this.isWriteQuiesced || manager.isWriteQuiesced) {
        this.suppressedSessionIds.add(message.sessionId)
        outcome = 'blocked'
        return
      }
      if (manager.hasLiveStream(topicId) || runtime.isSessionBusy(message.sessionId)) {
        outcome = 'blocked'
        return
      }

      try {
        await runtime.prepareBranch(current.sessionId, current.id)
      } catch (error) {
        if (runtime.isSessionBusy(message.sessionId)) {
          outcome = 'blocked'
          return
        }
        this.failBeforeStart(current, error)
        outcome = 'settled'
        return
      }
      if (this.isShuttingDown || this.isWriteQuiesced || manager.isWriteQuiesced) {
        this.suppressedSessionIds.add(message.sessionId)
        outcome = 'blocked'
        return
      }
      if (manager.hasLiveStream(topicId) || runtime.isSessionBusy(message.sessionId)) {
        outcome = 'blocked'
        return
      }

      let persisted
      try {
        persisted = application.get('DbService').withWriteTx((tx) => {
          const prepared = agentChatContextProvider.persistDispatchTx(tx, validated, {
            id: validated.agentId,
            updatedAt: validated.agentUpdatedAt,
            model: validated.agentDefaultModel,
            type: validated.agentType
          })
          const claimed = agentSessionMessageService.claimSessionDeliveryTx(
            tx,
            current.sessionId,
            current.id,
            prepared.assistantMessageId
          )
          if (!claimed) throw new DeliveryClaimLostError(`Delivery ${current.id} lost its accepted claim`)
          return prepared
        })
      } catch (error) {
        if (error instanceof DeliveryClaimLostError) return
        if (isDataApiError(error) && error.code === ErrorCode.CONCURRENT_MODIFICATION) {
          outcome = 'revalidate'
          return
        }
        this.failBeforeStart(current, error)
        outcome = 'settled'
        return
      }

      agentSessionMessageService.publishDispatchChanges(current.sessionId, persisted.savedMessages)

      try {
        const prepared = agentChatContextProvider.activateDispatch(
          persisted,
          new AgentSessionDeliverySubscriber(current.id)
        )
        try {
          manager.send({
            topicId: prepared.topicId,
            models: prepared.models,
            listeners: [...prepared.listeners, ...this.relayChannelListeners(current)],
            siblingsGroupId: prepared.siblingsGroupId,
            lifecycle: prepared.lifecycle
          })
        } catch (error) {
          // send() launches before its final lifecycle callback. A callback failure can therefore
          // throw after ownership has crossed into a live stream; do not label that turn pre-start
          // failure or make it eligible for replay.
          if (!manager.hasLiveStream(prepared.topicId)) throw error
          logger.warn('Delivery send threw after runtime ownership handoff; keeping it delivering', error as Error, {
            requestId: current.id,
            sessionId: current.sessionId,
            assistantMessageId: persisted.assistantMessageId
          })
        }
        outcome = 'started'
      } catch (error) {
        await runtime.closeSession(current.sessionId)
        const assistant = persisted.savedMessages[1]
        agentSessionMessageService.resolveCrashOrphanedMessages(
          [
            {
              id: persisted.assistantMessageId,
              data: {
                ...assistant.data,
                parts: finalizeInterruptedParts(assistant.data.parts ?? [], 'error')
              }
            }
          ],
          [current.sessionId],
          'turn.interrupted'
        )
        const result = agentSessionMessageService.finalizeSessionDelivery({
          requestSessionId: current.sessionId,
          requestMessageId: current.id,
          assistantMessageId: persisted.assistantMessageId,
          outcome: 'interrupted'
        })
        logger.warn('Agent Session delivery turn handoff was interrupted', {
          deliveryId: current.id,
          assistantMessageId: persisted.assistantMessageId,
          error
        })
        if (result) this.kick(result.sessionId)
        outcome = 'settled'
      }
    })
    return outcome
  }

  /** A run's report reaches the task's channels as the relay reply. Each listener settles with the
   *  relay turn, so a queued follow-up that inherits it sends nothing. */
  private relayChannelListeners(message: AgentSessionMessageEntity): StreamListener[] {
    const run = message.delivery?.scheduledRun
    if (!run) return []
    const channels = agentChannelService
      .getSubscribedChannels(run.taskId)
      .filter((channel) => channel.agentId === message.delivery?.receiver.agentId)
    if (channels.length === 0) return []
    const channelManager = application.get('ChannelManager')
    return channels.flatMap((channel) => {
      const adapter = channelManager.getAdapter(channel.id)
      return adapter ? adapter.notifyChatIds.map((chatId) => new ChannelAdapterListener(adapter, chatId)) : []
    })
  }

  private failBeforeStart(message: AgentSessionMessageEntity, error: unknown): void {
    const deliveryError =
      error instanceof AgentSessionDeliveryRoutingError
        ? { code: error.code, message: error.message }
        : isAgentSessionWorkspaceError(error)
          ? { code: 'TARGET_UNAVAILABLE', message: error.message }
          : isDataApiError(error) && error.code === ErrorCode.NOT_FOUND
            ? { code: 'TARGET_UNAVAILABLE', message: error.message }
            : {
                code: 'INTERNAL_ERROR',
                message: error instanceof Error ? error.message : 'Internal Session delivery error'
              }
    const result = agentSessionMessageService.failSessionDelivery(message, deliveryError)
    logger.warn('Agent Session delivery admission failed', {
      deliveryId: message.id,
      code: deliveryError.code,
      error
    })
    if (result) this.kick(result.sessionId)
  }

  private async handleTurnTerminal(event: {
    sessionId: string
    assistantMessageId: string
    status: 'success' | 'paused' | 'error'
  }): Promise<void> {
    const request = agentSessionMessageService.findDeliveringSessionDeliveryByTurnRef(event.assistantMessageId)
    if (!request) return
    const result = agentSessionMessageService.finalizeSessionDelivery({
      requestSessionId: event.sessionId,
      requestMessageId: request.id,
      assistantMessageId: event.assistantMessageId,
      outcome: event.status === 'success' ? 'success' : event.status === 'paused' ? 'interrupted' : 'failed'
    })
    if (result) this.kick(result.sessionId)
  }

  private async reconcileCompletedDelivery(sessionId: string): Promise<boolean> {
    const delivering = agentSessionMessageService
      .listRecoverableSessionDeliveries(sessionId)
      .find((message) => message.delivery?.status === 'delivering')
    if (!delivering?.delivery?.turnRef) return false

    let assistant: AgentSessionMessageEntity
    try {
      assistant = agentSessionMessageService.getSessionMessage(sessionId, delivering.delivery.turnRef)
    } catch (error) {
      if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        const result = agentSessionMessageService.failSessionDelivery(delivering, {
          code: 'DELIVERY_TURN_DELETED',
          message: 'The delivery turn was deleted before it could be finalized'
        })
        if (result) this.kick(result.sessionId)
        return false
      }
      throw error
    }
    if (assistant.status === 'pending') {
      const topicId = buildAgentSessionTopicId(sessionId)
      const manager = application.get('AiStreamManager')
      if (
        application.get('AgentSessionRuntimeService').isSessionBusy(sessionId) ||
        manager.hasLiveStream(topicId) ||
        manager.hasTerminalPersistenceInFlight(topicId)
      ) {
        return true
      }
      const target = durableDeliveryTarget(delivering)
      if (target) {
        if (!target.threadId) return true
        await application
          .get('AgentSessionRuntimeService')
          .recoverPendingReplies({ sessionId, runId: assistant.id, deliveryInputId: delivering.id })
      } else {
        agentSessionMessageService.markAssistantMessageTerminalError(sessionId, assistant.id)
      }
      assistant = agentSessionMessageService.getSessionMessage(sessionId, assistant.id)
      if (assistant.status === 'pending') return true
    }

    const result = agentSessionMessageService.finalizeSessionDelivery({
      requestSessionId: sessionId,
      requestMessageId: delivering.id,
      assistantMessageId: assistant.id,
      outcome: assistant.status === 'success' ? 'success' : assistant.status === 'paused' ? 'interrupted' : 'failed'
    })
    if (result) this.kick(result.sessionId)
    return false
  }
}
