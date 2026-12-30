import { application } from '@application'
import type { DbOrTx } from '@data/db/types'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { AgentSessionDeliveryRoutingError, agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { CreateAgentSessionInput } from '@data/services/AgentSessionService'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { declarationsTx } from '@data/services/assistantDeclarations'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { hasHandledEventWakeDelivery, recordPaEventSubscriptionReceipt } from '@data/services/paQuietHours'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { loggerService } from '@logger'
import { reconcilePaQuietHoursRuntime } from '@main/ai/agents/paQuietHoursRuntime'
import {
  finishManagedScheduleTurn,
  reconcileManagedScheduleTurn,
  registerDueForScheduleTarget,
  startManagedScheduleTurn
} from '@main/ai/agents/paScheduleAdmission'
import { ownerScheduleWakeTargetsTx } from '@main/ai/agents/paScheduleAwareness'
import { reconcilePaHandoffs } from '@main/ai/agents/paScheduleRecovery'
import { flushScheduledPublications, settleReadyPaReminder } from '@main/ai/agents/paScheduleSettlement'
import { reconcileOwnerScheduleWake } from '@main/ai/agents/paScheduleWake'
import { isAgentSessionWorkspaceError } from '@main/ai/runtime/agentSessionWorkspace'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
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
import { reconcileAssignments } from './coordinatorAssignmentRecovery'
import { onCoordinatorEvent, publishCoordinatorDelivery, publishCoordinatorEvent } from './coordinatorEvents'
import { isScheduledCandidateSource } from './coordinatorScheduler'
import { coordinatorService } from './CoordinatorService'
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

interface SessionIdleWork {
  pendingSessions(): readonly string[]
  dispatch(sessionId: string): Promise<'idle' | 'blocked' | 'started' | 'continue'>
}

@Injectable('AgentSessionDeliveryService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['AgentSessionRuntimeService', 'AiStreamManager'])
export class AgentSessionDeliveryService extends BaseService {
  private readonly pauseHolds = new Set<symbol>()
  private readonly kicks = new Map<string, Promise<void>>()
  private readonly pendingKicks = new Set<string>()
  private readonly inFlight = new Map<Promise<void>, string>()
  private readonly fanInTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly suppressedSessionIds = new Set<string>()
  private idleWork?: SessionIdleWork
  private readonly shutdownUnsubscribers: Disposable[] = []
  private isShuttingDown = false
  private recoveryReady = false

  registerIdleWork(work: SessionIdleWork): Disposable {
    if (this.idleWork) throw new Error('Session idle work already registered')
    this.idleWork = work
    for (const id of work.pendingSessions()) this.kick(id)
    return {
      dispose: () => {
        if (this.idleWork === work) this.idleWork = undefined
      }
    }
  }

  protected override onInit(): void {
    this.isShuttingDown = false
    this.recoveryReady = false
    const runtime = application.get('AgentSessionRuntimeService')
    const trackSubscription = (disposable: Disposable | undefined) => {
      if (!disposable) return
      this.shutdownUnsubscribers.push(disposable)
      this.registerDisposable(disposable)
    }
    trackSubscription(
      runtime.onTurnTerminal((event) => {
        if (event.boundary === 'row-roll') return
        if (finishManagedScheduleTurn(event)) return
        this.track(`terminal:${event.assistantMessageId}`, this.handleTurnTerminal(event))
        if (!event.userCancelled) this.kick(event.sessionId)
      })
    )
    trackSubscription(
      onCoordinatorEvent((event) => {
        if (event.kind === 'resumed') {
          this.kick()
          return
        }
        if (event.kind === 'idle') publications.notify()
        this.kick(event.sessionId)
      })
    )
    trackSubscription(
      personalAssistantService.onWorkAccessChanged(({ resumed }) => {
        if (resumed) publishCoordinatorEvent({ kind: 'resumed' })
      })
    )
    trackSubscription(
      runtime.onRuntimeIdle(({ sessionId }) => {
        if (personalAssistantService.getCoordinatorBinding(sessionId))
          publishCoordinatorEvent({ kind: 'idle', sessionId })
        else this.kick(sessionId)
      })
    )
    if (typeof agentService.onAgentUpdated === 'function') {
      trackSubscription(
        agentService.onAgentUpdated(({ agentId, updates }) => {
          if (this.isShuttingDown || this.isWriteQuiesced || !updates.configuration) return
          const db = application.getExisting('DbService')
          if (!db) return
          const global = personalAssistantService.getGlobalBindingTx(db.getDb(), 'empty')
          if (global?.agentId === agentId) reconcilePaQuietHoursRuntime()
        })
      )
    }
    const power = application.getExisting('PowerService')
    if (power?.onResume) {
      trackSubscription(
        power.onResume(() => {
          if (!this.isShuttingDown && !this.isWriteQuiesced) reconcilePaQuietHoursRuntime()
        })
      )
    }
    for (const sessionId of recoverSessionDeliveries()) this.suppressedSessionIds.add(sessionId)
  }

  protected override async onAllReady(): Promise<void> {
    await application.get('AgentSessionRuntimeService').whenStartupRecoverySettles()
    if (this.isShuttingDown) return
    this.recoveryReady = true
    reconcilePaQuietHoursRuntime()
    await this.sweepAssignments()
    this.registerInterval(() => {
      if (this.isShuttingDown || this.isWriteQuiesced) return
      try {
        if (
          !application.get('AiStreamManager').isWriteQuiesced &&
          !application.get('JobManager').isOwnedScheduleRecoverySuspended
        ) {
          reconcilePaHandoffs()
          reconcilePaQuietHoursRuntime()
        }
      } catch (error) {
        logger.error('Could not reconcile scheduled task handoffs', { error })
      }
      this.track('reconcile-assignments', this.sweepAssignments())
    }, DELIVERY_RETRY_SWEEP_MS)
  }

  private async sweepAssignments(sessionId?: string) {
    if (this.isShuttingDown || this.isWriteQuiesced || !this.recoveryReady) return
    try {
      await reconcileAssignments(sessionId)
    } catch (error) {
      logger.error('Could not reconcile open project assignments', { error })
    }
    if (!sessionId) this.kick()
  }

  protected override async onStop(): Promise<void> {
    this.isShuttingDown = true
    this.clearFanInTimer()
    for (const disposable of this.shutdownUnsubscribers.splice(0)) disposable.dispose()
    await this.waitForInFlight()
  }

  private clearFanInTimer(sessionId?: string): void {
    if (sessionId !== undefined) {
      const existing = this.fanInTimers.get(sessionId)
      if (existing) {
        clearTimeout(existing)
        this.fanInTimers.delete(sessionId)
      }
      return
    }
    for (const timer of this.fanInTimers.values()) clearTimeout(timer)
    this.fanInTimers.clear()
  }

  private syncFanInTimer(sessionId: string, delayMs: number | undefined): void {
    this.clearFanInTimer(sessionId)
    if (delayMs === undefined || this.isShuttingDown) return
    const timer = setTimeout(() => {
      if (this.fanInTimers.get(sessionId) === timer) this.fanInTimers.delete(sessionId)
      this.kick(sessionId)
    }, delayMs)
    this.fanInTimers.set(sessionId, timer)
  }

  accept(input: AcceptSessionDeliveryInput): AgentSessionMessageEntity {
    this.assertWritesAvailable()
    const message = agentSessionMessageService.acceptSessionDelivery({
      ...input,
      senderMessageId: application.get('AgentSessionRuntimeService').getExecutionHead(input.senderSessionId)
    })
    publishCoordinatorDelivery('input', message)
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
    publishCoordinatorDelivery('input', created.message)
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
        for (const coordinator of personalAssistantService.listCoordinatorSessionIds())
          this.suppressedSessionIds.add(coordinator)
        for (const pendingId of this.idleWork?.pendingSessions() ?? []) {
          this.suppressedSessionIds.add(pendingId)
        }
      }
      return
    }

    if (!sessionId) {
      const targets = new Set<string>([
        ...agentSessionMessageService.listRecoverableSessionDeliveries().map((message) => message.sessionId),
        ...(this.idleWork?.pendingSessions() ?? [])
      ])
      for (const coordinator of personalAssistantService.listCoordinatorSessionIds()) targets.add(coordinator)
      const db = application.get('DbService').getDb()
      for (const target of agentTaskRunService.listManagedRunTargetsTx(db)) targets.add(target)
      for (const target of agentTaskRunService.pendingManagedReportTargetsTx(db)) targets.add(target)
      for (const target of ownerScheduleWakeTargetsTx(db)) targets.add(target)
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
        const sessionIds = new Set<string>([...this.suppressedSessionIds, ...(this.idleWork?.pendingSessions() ?? [])])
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

  // A terminal event can kick the next delivery while deletion waits for the topic lock to drain.
  private deletingSession(sessionId: string): boolean {
    return application.getExisting('AgentLifecycleService')?.isDeletingWorkspaceSession(sessionId) === true
  }

  private async runSessionQueue(sessionId: string): Promise<void> {
    let revalidatedRequestId: string | undefined
    while (!this.isShuttingDown && !this.isWriteQuiesced && !this.deletingSession(sessionId)) {
      const manager = application.get('AiStreamManager')
      const runtime = application.get('AgentSessionRuntimeService')
      if (manager.isWriteQuiesced) {
        this.suppressedSessionIds.add(sessionId)
        return
      }
      const schedulesReady = this.recoveryReady
      if (schedulesReady) {
        if (!runtime.isSessionBusy(sessionId) && !manager.hasLiveStream(buildAgentSessionTopicId(sessionId))) {
          await registerDueForScheduleTarget(sessionId)
        }
        if (this.deletingSession(sessionId)) return
        settleReadyPaReminder(sessionId)
        flushScheduledPublications(sessionId)
      }
      if ((await this.reconcileCompletedDelivery(sessionId)) || this.deletingSession(sessionId)) return
      const subscriber = new AgentSessionDeliverySubscriber(sessionId)
      if (schedulesReady) {
        const canReplay = (tx: DbOrTx) =>
          !this.isShuttingDown &&
          !this.isWriteQuiesced &&
          !manager.isWriteQuiesced &&
          !this.deletingSession(sessionId) &&
          !coordinatorService.hasPriorityUserTx(tx, sessionId)
        if (await reconcileManagedScheduleTurn(sessionId, subscriber, canReplay)) return
        if (await reconcileOwnerScheduleWake(sessionId, subscriber, canReplay)) return
        if (this.deletingSession(sessionId)) return
      }
      if ((await coordinatorService.recover(sessionId, subscriber)) || this.deletingSession(sessionId)) return
      const db = application.get('DbService').getDb()
      const next = this.nextAcceptedDeliveryTx(db, sessionId)
      if (!next) {
        const delay = personalAssistantService.getCoordinatorBindingTx(db, sessionId)
          ? coordinatorService.nextHeldReceiptWakeDelayMsTx(
              db,
              sessionId,
              agentSessionMessageService.listAcceptedSessionDeliveriesTx(db, sessionId)
            )
          : undefined
        this.syncFanInTimer(sessionId, delay)
      } else {
        this.clearFanInTimer(sessionId)
      }
      const choice = coordinatorService.nextBackgroundInputTx(db, sessionId, next)
      if (choice && isScheduledCandidateSource(choice.source)) {
        if (!schedulesReady) return
        await startManagedScheduleTurn({
          sessionId,
          runId: choice.ref,
          subscriber: new AgentSessionDeliverySubscriber(choice.ref),
          stillNext: (tx) => {
            if (
              this.isShuttingDown ||
              this.isWriteQuiesced ||
              manager.isWriteQuiesced ||
              this.deletingSession(sessionId)
            )
              return false
            const current = coordinatorService.nextBackgroundInputTx(
              tx,
              sessionId,
              this.nextAcceptedDeliveryTx(tx, sessionId)
            )
            return isScheduledCandidateSource(current?.source) && current?.ref === choice.ref
          }
        })
        return
      }
      if (choice?.source === 'user') return
      if (!next) {
        const idleOutcome = await this.idleWork?.dispatch(sessionId)
        if (idleOutcome === 'continue') continue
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

  private nextAcceptedDeliveryTx(tx: DbOrTx, sessionId: string) {
    const accepted = agentSessionMessageService.listAcceptedSessionDeliveriesTx(tx, sessionId)
    if (!accepted.length) return
    const coordinated = personalAssistantService.getCoordinatorBindingTx(tx, sessionId)
    return coordinated ? coordinatorService.nextReceiptTx(tx, sessionId, accepted) : accepted[0]
  }

  /** The user's composer queue keeps priority over accepted cross-Session deliveries. */
  private hasRunnableComposerFollowups(sessionId: string): boolean {
    return application.get('ComposerFollowupQueueService').hasRunnableItemsForSession(sessionId)
  }

  private async dispatchOne(
    message: AgentSessionMessageEntity
  ): Promise<'blocked' | 'started' | 'settled' | 'revalidate' | 'stale'> {
    const manager = application.get('AiStreamManager')
    const runtime = application.get('AgentSessionRuntimeService')
    const topicId = buildAgentSessionTopicId(message.sessionId)
    let outcome: 'blocked' | 'started' | 'settled' | 'revalidate' | 'stale' = 'stale'

    const canDispatch = () => {
      if (this.deletingSession(message.sessionId)) return false
      if (this.isShuttingDown || this.isWriteQuiesced || manager.isWriteQuiesced) {
        this.suppressedSessionIds.add(message.sessionId)
        return false
      }
      return (
        !manager.hasLiveStream(topicId) &&
        !runtime.isSessionBusy(message.sessionId) &&
        !this.hasRunnableComposerFollowups(message.sessionId)
      )
    }

    await manager.withDispatchLock(topicId, async () => {
      // The idle kick lands mid-dispatch; admitting before it settles evicts the stream and skips
      // its terminal lifecycle (see startAgentSessionRun).
      await manager.whenTerminalDispatchSettled(topicId)

      if (!canDispatch()) {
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
      if (coordinatorService.hasWaitingUser(message.sessionId)) {
        outcome = 'blocked'
        return
      }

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
        if (current.delivery?.coordinated && isDataApiError(error) && error.code === ErrorCode.RESOURCE_LOCKED) {
          outcome = 'blocked'
          return
        }
        this.failBeforeStart(current, error)
        outcome = 'settled'
        return
      }

      // Validation crosses an async boundary. Backup pause, lifecycle stop, or another writer may
      // have changed admission state while the driver was validating the target.
      if (!canDispatch()) {
        outcome = 'blocked'
        return
      }

      if (validated.coordinatorReceipt && !coordinatorService.allowsReceipt(current, validated.parentMessageId)) {
        outcome = 'blocked'
        return
      }
      try {
        await runtime.prepareBranch(current.sessionId, current.id)
      } catch (error) {
        if (runtime.isSessionBusy(message.sessionId) || this.hasRunnableComposerFollowups(message.sessionId)) {
          outcome = 'blocked'
          return
        }
        if (current.delivery?.coordinated && isDataApiError(error) && error.code === ErrorCode.RESOURCE_LOCKED) {
          outcome = 'blocked'
          return
        }
        this.failBeforeStart(current, error)
        outcome = 'settled'
        return
      }
      if (!canDispatch()) {
        outcome = 'blocked'
        return
      }

      if (validated.coordinatorReceipt && !coordinatorService.allowsReceipt(current, validated.parentMessageId)) {
        outcome = 'blocked'
        return
      }
      let persisted
      try {
        persisted = application.get('DbService').withWriteTx((tx) => {
          const selected = coordinatorService.nextBackgroundInputTx(tx, current.sessionId, current)
          if (selected && selected.source !== 'user_work' && selected.source !== 'scheduled_delivery') {
            if (isScheduledCandidateSource(selected.source)) this.pendingKicks.add(current.sessionId)
            throw new DeliveryClaimLostError('Another input has priority')
          }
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
        if (current.delivery?.coordinated && isDataApiError(error) && error.code === ErrorCode.RESOURCE_LOCKED) {
          outcome = 'blocked'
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
            lifecycle: prepared.lifecycle,
            ...((validated.coordinatorReceipt || current.delivery.coordinated) && { privateConversationTurn: true })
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
          [],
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
        if (result) publishCoordinatorDelivery('receipt', result)
        outcome = 'settled'
      }
    })
    return outcome
  }

  /** A run's report reaches the task's channels as the relay reply. Each listener settles with the
   *  relay turn, so a queued follow-up that inherits it sends nothing. */
  private relayChannelListeners(message: AgentSessionMessageEntity): StreamListener[] {
    const run = message.delivery?.scheduledRun
    if (!run || agentTaskRunService.getManagedRunTx(application.get('DbService').getDb(), run.runId)) return []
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
    if (result) publishCoordinatorDelivery('receipt', result)
    if (message.delivery?.wakeupKind === 'mcp-events' && message.delivery.eventSubscriptionId) {
      try {
        const dbService = application.get('DbService')
        if (!hasHandledEventWakeDelivery(dbService, message.id)) {
          recordPaEventSubscriptionReceipt(
            dbService,
            message.delivery.eventSubscriptionId,
            'failed',
            Date.now(),
            message.id
          )
        }
      } catch {
        // Receipt bookkeeping must not affect delivery failure settlement.
      }
    }
  }

  private recordTerminalEventWakeReceipt(
    sessionId: string,
    request: AgentSessionMessageEntity,
    status: 'success' | 'paused' | 'error'
  ): void {
    if (request.delivery?.wakeupKind !== 'mcp-events' || !request.delivery.eventSubscriptionId) return
    try {
      const dbService = application.get('DbService')
      if (hasHandledEventWakeDelivery(dbService, request.id)) return
      const subId = request.delivery.eventSubscriptionId
      if (status === 'error') {
        recordPaEventSubscriptionReceipt(dbService, subId, 'failed', Date.now(), request.id)
      } else if (status === 'success' && declarationsTx(dbService.getDb(), sessionId, [request.id]).length === 0) {
        recordPaEventSubscriptionReceipt(dbService, subId, 'no_change', Date.now(), request.id)
      }
    } catch {
      // Receipt bookkeeping must not affect delivery terminal settlement.
    }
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
    if (result) publishCoordinatorDelivery('receipt', result)
    this.recordTerminalEventWakeReceipt(event.sessionId, request, event.status)
    if (request.delivery?.coordinated && request.delivery.inReplyTo) {
      this.settleCoveredSiblingReceipts(event.sessionId, request.delivery.inReplyTo, event.assistantMessageId)
    }
    if (request.delivery?.coordinated && request.delivery.replyPolicy === 'none')
      await this.sweepAssignments(event.sessionId)
  }

  private settleCoveredSiblingReceipts(sessionId: string, primaryDeliveryId: string, assistantMessageId: string): void {
    const consumedIds = application.get('DbService').withWriteTx((tx) => {
      const work = assistantWorkService.byDeliveryTx(tx, primaryDeliveryId)
      if (!work || work.ownerSessionId !== sessionId) return []
      const accepted = agentSessionMessageService.listAcceptedSessionDeliveriesTx(tx, sessionId)
      const consumed: string[] = []
      for (const receipt of accepted) {
        const siblingDeliveryId = receipt.delivery?.coordinated ? receipt.delivery.inReplyTo : null
        if (!siblingDeliveryId || siblingDeliveryId === work.deliveryId) continue
        const siblingWork = assistantWorkService.byDeliveryTx(tx, siblingDeliveryId)
        if (
          !siblingWork ||
          siblingWork.ownerSessionId !== work.ownerSessionId ||
          siblingWork.sourceId !== work.sourceId ||
          siblingWork.parentDeliveryId !== work.parentDeliveryId
        ) {
          continue
        }
        if (!publications.isWorkDeliveredTx(tx, siblingWork)) continue
        if (agentSessionMessageService.consumeCoveredSiblingReceiptTx(tx, sessionId, receipt.id, assistantMessageId)) {
          consumed.push(receipt.id)
        }
      }
      return consumed
    })
    if (consumedIds.length > 0) {
      agentSessionMessageService.publishDeliveryProjections(sessionId, consumedIds)
    }
  }

  private async reconcileCompletedDelivery(sessionId: string): Promise<boolean> {
    const delivering = agentSessionMessageService
      .listRecoverableSessionDeliveries(sessionId)
      .find((message) => message.delivery?.status === 'delivering')
    if (!delivering?.delivery?.turnRef) return false
    const runtime = application.get('AgentSessionRuntimeService')
    if (runtime.isDeliverySettlementPending(sessionId, delivering.delivery.turnRef)) return true

    let assistant: AgentSessionMessageEntity
    try {
      assistant = agentSessionMessageService.getSessionMessage(sessionId, delivering.delivery.turnRef)
    } catch (error) {
      if (isDataApiError(error) && error.code === ErrorCode.NOT_FOUND) {
        const result = agentSessionMessageService.failSessionDelivery(delivering, {
          code: 'DELIVERY_TURN_DELETED',
          message: 'The delivery turn was deleted before it could be finalized'
        })
        if (result) publishCoordinatorDelivery('receipt', result)
        return false
      }
      throw error
    }
    const target =
      assistant.status === 'pending' || assistant.status === 'paused' ? durableDeliveryTarget(delivering) : undefined
    if (target || assistant.status === 'pending') {
      const topicId = buildAgentSessionTopicId(sessionId)
      const manager = application.get('AiStreamManager')
      if (
        runtime.isSessionBusy(sessionId) ||
        manager.hasLiveStream(topicId) ||
        manager.hasTerminalPersistenceInFlight(topicId)
      ) {
        return true
      }
      if (target) {
        if (!target.threadId) return true
        await runtime.recoverPendingReplies({ sessionId, runId: assistant.id, deliveryInputId: delivering.id })
        // Native recovery emits the terminal event only after proving and committing the outcome.
        return agentSessionMessageService.findDeliveringSessionDeliveryByTurnRef(assistant.id) !== null
      }
      agentSessionMessageService.markAssistantMessageTerminalError(sessionId, assistant.id)
      assistant = agentSessionMessageService.getSessionMessage(sessionId, assistant.id)
      if (assistant.status === 'pending') return true
    }

    const result = agentSessionMessageService.finalizeSessionDelivery({
      requestSessionId: sessionId,
      requestMessageId: delivering.id,
      assistantMessageId: assistant.id,
      outcome: assistant.status === 'success' ? 'success' : assistant.status === 'paused' ? 'interrupted' : 'failed'
    })
    if (result) publishCoordinatorDelivery('receipt', result)
    this.recordTerminalEventWakeReceipt(
      sessionId,
      delivering,
      assistant.status === 'success' ? 'success' : assistant.status === 'paused' ? 'paused' : 'error'
    )
    if (delivering.delivery?.coordinated && delivering.delivery.inReplyTo) {
      this.settleCoveredSiblingReceipts(sessionId, delivering.delivery.inReplyTo, assistant.id)
    }
    return false
  }
}
