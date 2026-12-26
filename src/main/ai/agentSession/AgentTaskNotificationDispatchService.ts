import { application } from '@application'
import { DEFAULT_SHELL_WAKEUP_RETRY_DELAY_MS } from '@main/ai/agentSession/shellCompletion'
import { BaseService, DependsOn, type Disposable, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { terminalConversationId } from '@main/services/terminal/contracts'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'

@Injectable('AgentTaskNotificationDispatchService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'AgentTaskNotificationService',
  'AgentSessionDeliveryService',
  'AgentSessionRuntimeService',
  'AiStreamManager'
])
export class AgentTaskNotificationDispatchService extends BaseService {
  private isShuttingDown = false
  private subscriptions: Disposable[] = []
  private readonly shellRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()

  protected override onInit() {
    this.isShuttingDown = false
    const delivery = application.get('AgentSessionDeliveryService')
    const tasks = application.get('AgentTaskNotificationService')
    this.subscriptions = [
      tasks.onShellCompletionReady((owner) => delivery.kick(owner.sessionId)),
      delivery.registerIdleWork({
        pendingSessions: () => tasks.listPendingShellWakeupSessions(),
        dispatch: (id) => this.dispatchShellWakeup(id)
      })
    ]
  }

  protected override onStop() {
    this.isShuttingDown = true
    for (const sub of this.subscriptions.splice(0)) sub.dispose()
    for (const timer of this.shellRetryTimers.values()) clearTimeout(timer)
    this.shellRetryTimers.clear()
  }

  private scheduleShellRetry(sessionId: string, retryAt: number): void {
    if (this.isShuttingDown) return
    const existing = this.shellRetryTimers.get(sessionId)
    if (existing) clearTimeout(existing)
    const delay = Math.max(0, retryAt - Date.now())
    const timer = setTimeout(() => {
      this.shellRetryTimers.delete(sessionId)
      application.get('AgentSessionDeliveryService').kick(sessionId)
    }, delay)
    timer.unref?.()
    this.shellRetryTimers.set(sessionId, timer)
  }

  private async dispatchShellWakeup(sessionId: string): Promise<'idle' | 'blocked' | 'started' | 'continue'> {
    const tasks = application.get('AgentTaskNotificationService')
    const conversationId = terminalConversationId.parse(sessionId)
    const manager = application.get('AiStreamManager')
    const runtime = application.get('AgentSessionRuntimeService')
    const topicId = buildAgentSessionTopicId(sessionId)
    let outcome: 'idle' | 'blocked' | 'started' | 'continue' = 'idle'

    await manager.withDispatchLock(topicId, async () => {
      await manager.whenTerminalDispatchSettled(topicId)
      if (
        this.isShuttingDown ||
        application.get('AgentSessionDeliveryService').isWriteQuiesced ||
        manager.isWriteQuiesced
      ) {
        if (!this.isShuttingDown) this.scheduleShellRetry(sessionId, Date.now() + DEFAULT_SHELL_WAKEUP_RETRY_DELAY_MS)
        outcome = 'blocked'
        return
      }
      if (manager.hasLiveStream(topicId) || runtime.getSessionBusyState(sessionId, { scope: 'foreground' }).busy) {
        outcome = 'blocked'
        return
      }

      // Reconcile any unacknowledged in-flight idle claim before claiming another batch.
      const inFlightClaims = tasks.listInFlightIdleShellClaims(conversationId)
      if (inFlightClaims.length > 0) {
        const claim = inFlightClaims[0]
        const lookup = await runtime.lookupShellTaskContinuation(claim.owner, claim.submissionId)
        if (lookup.status === 'accepted') {
          outcome = tasks.acknowledgeShellClaim(claim.token) ? 'continue' : 'blocked'
          return
        }
        if (lookup.status === 'in_flight') {
          outcome = 'blocked'
          return
        }
        if (lookup.status === 'cancelled') {
          tasks.cancelShellWakeups({
            conversationId,
            contextId: claim.owner.contextId,
            replyId: claim.owner.replyId
          })
          outcome = 'continue'
          return
        }
        if (lookup.status === 'invalid_owner') {
          tasks.invalidateShellWakeups({
            conversationId,
            contextId: claim.owner.contextId,
            replyId: claim.owner.replyId
          })
          outcome = 'continue'
          return
        }
        if (lookup.status === 'not_found') {
          tasks.releaseIdleShellClaimUnadmitted(claim.token)
          outcome = 'continue'
          return
        }
        const failed = tasks.failIdleShellClaim(claim.token, { retryable: true })
        if (failed.status === 'retry_pending') this.scheduleShellRetry(sessionId, failed.retryAt)
        outcome = failed.status === 'exhausted' ? 'continue' : 'blocked'
        return
      }

      const owner = tasks.peekNextShellWakeupOwner(conversationId)
      if (!owner) {
        const retryDelay = tasks.nextShellWakeupRetryDelayMs(conversationId)
        if (retryDelay !== undefined) this.scheduleShellRetry(sessionId, Date.now() + retryDelay)
        outcome = 'idle'
        return
      }

      const validation = runtime.validateShellTaskOwner(owner)
      if (!validation.valid) {
        tasks.invalidateShellWakeups({
          conversationId,
          contextId: owner.contextId,
          replyId: owner.replyId
        })
        outcome = 'continue'
        return
      }

      const claim = tasks.claimIdleShellWakeups(conversationId, owner)
      if (!claim) {
        outcome = 'blocked'
        return
      }

      const result = await runtime.admitShellTaskContinuation(claim)
      if (result.status === 'admitted' || result.status === 'in_flight') {
        tasks.confirmIdleShellClaimAdmitted(claim.token)
        outcome = 'started'
        return
      }
      if (result.status === 'already_accepted') {
        outcome = tasks.acknowledgeShellClaim(claim.token) ? 'continue' : 'blocked'
        return
      }
      if (result.status === 'busy') {
        tasks.releaseIdleShellClaimUnadmitted(claim.token)
        if (!runtime.getSessionBusyState(sessionId, { scope: 'foreground' }).busy && !manager.hasLiveStream(topicId)) {
          this.scheduleShellRetry(sessionId, Date.now() + 50)
        }
        outcome = 'blocked'
        return
      }
      if (result.status === 'cancelled') {
        tasks.cancelShellWakeups({
          conversationId,
          contextId: owner.contextId,
          replyId: owner.replyId
        })
        outcome = 'continue'
        return
      }
      if (result.status === 'invalid_owner') {
        tasks.invalidateShellWakeups({
          conversationId,
          contextId: owner.contextId,
          replyId: owner.replyId
        })
        outcome = 'continue'
        return
      }
      if (result.status === 'ambiguous') {
        tasks.markIdleShellClaimAmbiguous(claim.token)
        this.scheduleShellRetry(sessionId, Date.now() + DEFAULT_SHELL_WAKEUP_RETRY_DELAY_MS)
        outcome = 'blocked'
        return
      }
      if (result.status === 'rejected' && result.code === 'closed') {
        tasks.releaseIdleShellClaimUnadmitted(claim.token)
        outcome = 'blocked'
        return
      }
      const failed = tasks.failIdleShellClaim(claim.token, { retryable: true })
      if (failed.status === 'retry_pending') this.scheduleShellRetry(sessionId, failed.retryAt)
      outcome = failed.status === 'exhausted' ? 'continue' : 'blocked'
    })

    return outcome
  }
}
