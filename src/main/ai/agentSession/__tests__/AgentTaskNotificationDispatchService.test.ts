import { randomUUID } from 'node:crypto'

import { defaultServiceInstances } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AgentTaskNotificationDispatchService } from '@main/ai/agentSession/AgentTaskNotificationDispatchService'
import type { IdleShellWakeupClaim, ShellWakeupOwner } from '@main/ai/agentSession/shellCompletion'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { terminalConversationId, terminalResourceId } from '@main/services/terminal/contracts'
import { KeyedMutex } from '@shared/utils/async'

const mocks = vi.hoisted(() => ({
  terminalListeners: new Set<(event: any) => void>(),
  idleListeners: new Set<(event: any) => void>(),
  shellReadyListeners: new Set<(owner: ShellWakeupOwner) => void>(),
  listPendingShellWakeupSessions: vi.fn<() => string[]>(),
  peekNextShellWakeupOwner: vi.fn(),
  nextShellWakeupRetryDelayMs: vi.fn(),
  listInFlightIdleShellClaims: vi.fn<() => IdleShellWakeupClaim[]>(),
  claimIdleShellWakeups: vi.fn(),
  confirmIdleShellClaimAdmitted: vi.fn(),
  markIdleShellClaimAmbiguous: vi.fn(),
  acknowledgeShellClaim: vi.fn(),
  releaseIdleShellClaimUnadmitted: vi.fn(),
  failIdleShellClaim: vi.fn(),
  cancelShellWakeups: vi.fn(),
  invalidateShellWakeups: vi.fn(),
  validateShellTaskOwner: vi.fn(),
  lookupShellTaskContinuation: vi.fn(),
  admitShellTaskContinuation: vi.fn(),
  runtimeBusy: vi.fn(),
  hasLiveStream: vi.fn(),
  whenTerminalDispatchSettled: vi.fn(),
  withDispatchLock: vi.fn(),
  isWriteQuiesced: false,
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => mocks.logger }
}))

vi.mock('@data/services/AgentSessionMessageService', () => ({
  AgentSessionDeliveryRoutingError: class extends Error {},
  agentSessionMessageService: {
    listAcceptedSessionDeliveries: () => [],
    listRecoverableSessionDeliveries: () => [],
    findDeliveringSessionDeliveryByTurnRef: () => undefined,
    getSessionMessage: () => {
      throw new Error('unexpected')
    }
  }
}))

vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: { getSubscribedChannels: () => [] }
}))

vi.mock('@main/ai/agentSession/recoverSessionDeliveries', () => ({
  durableDeliveryTarget: () => undefined,
  recoverSessionDeliveries: () => []
}))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) => {
      if (name === 'AgentSessionRuntimeService') {
        return {
          getSessionBusyState: (sessionId: string) =>
            mocks.runtimeBusy(sessionId)
              ? { busy: true, reason: 'foreground_busy' as const }
              : { busy: false as const },
          isSessionBusy: mocks.runtimeBusy,
          isShellWakeBlocked: mocks.runtimeBusy,
          whenStartupRecoverySettles: async () => {},
          validateShellTaskOwner: mocks.validateShellTaskOwner,
          lookupShellTaskContinuation: mocks.lookupShellTaskContinuation,
          admitShellTaskContinuation: mocks.admitShellTaskContinuation,
          onTurnTerminal: (listener: (event: any) => void) => {
            mocks.terminalListeners.add(listener)
            return { dispose: () => mocks.terminalListeners.delete(listener) }
          },
          onRuntimeIdle: (listener: (event: any) => void) => {
            mocks.idleListeners.add(listener)
            return { dispose: () => mocks.idleListeners.delete(listener) }
          }
        }
      }
      if (name === 'AgentSessionDeliveryService') return delivery
      if (name === 'AgentTaskNotificationService') {
        return {
          onShellCompletionReady: (listener: (owner: ShellWakeupOwner) => void) => {
            mocks.shellReadyListeners.add(listener)
            return { dispose: () => mocks.shellReadyListeners.delete(listener) }
          },
          listPendingShellWakeupSessions: mocks.listPendingShellWakeupSessions,
          peekNextShellWakeupOwner: mocks.peekNextShellWakeupOwner,
          nextShellWakeupRetryDelayMs: mocks.nextShellWakeupRetryDelayMs,
          listInFlightIdleShellClaims: mocks.listInFlightIdleShellClaims,
          claimIdleShellWakeups: mocks.claimIdleShellWakeups,
          confirmIdleShellClaimAdmitted: mocks.confirmIdleShellClaimAdmitted,
          markIdleShellClaimAmbiguous: mocks.markIdleShellClaimAmbiguous,
          acknowledgeShellClaim: mocks.acknowledgeShellClaim,
          releaseIdleShellClaimUnadmitted: mocks.releaseIdleShellClaimUnadmitted,
          failIdleShellClaim: mocks.failIdleShellClaim,
          cancelShellWakeups: mocks.cancelShellWakeups,
          invalidateShellWakeups: mocks.invalidateShellWakeups
        }
      }
      if (name === 'AiStreamManager') {
        return {
          get isWriteQuiesced() {
            return mocks.isWriteQuiesced
          },
          hasLiveStream: mocks.hasLiveStream,
          whenTerminalDispatchSettled: mocks.whenTerminalDispatchSettled,
          withDispatchLock: mocks.withDispatchLock
        }
      }
      return (defaultServiceInstances as Record<string, unknown>)[name]
    })
  }
}))

import { AgentSessionDeliveryService } from '../AgentSessionDeliveryService'

let delivery: AgentSessionDeliveryService
describe('AgentTaskNotificationDispatchService', () => {
  const sessionId = terminalConversationId.parse('session-1')
  const owner: ShellWakeupOwner = {
    sessionId,
    contextId: 'ctx-1',
    nativeThreadId: '1',
    replyId: 'reply-1'
  }
  const makeClaim = (overrides?: Partial<IdleShellWakeupClaim>): IdleShellWakeupClaim => ({
    token: {
      conversationId: sessionId,
      route: 'idle',
      batchId: 'batch-1',
      attempt: 1,
      nonce: 'nonce-1',
      ownerKey: 'key-1',
      ownerGeneration: 0
    },
    owner,
    batchId: 'batch-1',
    submissionId: 'shell-task:batch-1',
    attempt: 1,
    maxAttempts: 3,
    tasks: [
      {
        executionId: terminalResourceId.parse(randomUUID()),
        toolCallId: 'tool-1',
        outputCursor: 12,
        cleanup: 'confirmed',
        process: { kind: 'exited', exitCode: 0, signal: null }
      }
    ],
    ...overrides
  })

  let dispatcher: AgentTaskNotificationDispatchService
  let service: AgentSessionDeliveryService
  let mutex: KeyedMutex

  beforeEach(async () => {
    BaseService.resetInstances()
    vi.clearAllMocks()
    mocks.terminalListeners.clear()
    mocks.idleListeners.clear()
    mocks.shellReadyListeners.clear()
    mocks.isWriteQuiesced = false
    mutex = new KeyedMutex()

    mocks.listPendingShellWakeupSessions.mockReturnValue([])
    mocks.peekNextShellWakeupOwner.mockReturnValue(undefined)
    mocks.nextShellWakeupRetryDelayMs.mockReturnValue(undefined)
    mocks.listInFlightIdleShellClaims.mockReturnValue([])
    mocks.claimIdleShellWakeups.mockReturnValue(undefined)
    mocks.runtimeBusy.mockReturnValue(false)
    mocks.hasLiveStream.mockReturnValue(false)
    mocks.whenTerminalDispatchSettled.mockResolvedValue(undefined)
    mocks.withDispatchLock.mockImplementation((key: string, fn: () => Promise<unknown>) => mutex.runExclusive(key, fn))
    mocks.validateShellTaskOwner.mockReturnValue({ valid: true, context: { id: 'ctx-1' } })

    service = new AgentSessionDeliveryService()
    delivery = service
    dispatcher = new AgentTaskNotificationDispatchService()
    await service._doInit()
    await dispatcher._doInit()
    await service._doAllReady()
  })

  afterEach(async () => {
    if (dispatcher.isReady) await dispatcher._doStop()
    if (service.isReady) await service._doStop()
    vi.useRealTimers()
  })

  it('subscribes before scanning, defers during write quiescence, rescans on resume, and unsubscribes first on shutdown', async () => {
    const claim = makeClaim()
    const hold = service.pause('backup-restore')
    mocks.listPendingShellWakeupSessions.mockReturnValue([sessionId])
    mocks.peekNextShellWakeupOwner.mockReturnValue(owner)
    mocks.claimIdleShellWakeups.mockReturnValue(claim)
    mocks.admitShellTaskContinuation.mockResolvedValue({ status: 'admitted', nativeSubmissionId: 'sub-1' })

    // Completion signal during quiescence must defer admission.
    for (const listener of mocks.shellReadyListeners) listener(owner)
    await service.drainSessionQueues([sessionId])
    expect(mocks.admitShellTaskContinuation).not.toHaveBeenCalled()

    // Releasing pause hold rescans pending sessions and dispatches once.
    mocks.peekNextShellWakeupOwner.mockReturnValueOnce(owner).mockReturnValue(undefined)
    hold.dispose()
    await service.drainSessionQueues([sessionId])
    expect(mocks.admitShellTaskContinuation).toHaveBeenCalledTimes(1)
    expect(mocks.confirmIdleShellClaimAdmitted).toHaveBeenCalledWith(claim.token)

    // Shutdown unsubscribes immediately before waiting.
    await dispatcher._doStop()
    await service._doStop()
    expect(mocks.shellReadyListeners.size).toBe(0)
    expect(mocks.terminalListeners.size).toBe(0)
    expect(mocks.idleListeners.size).toBe(0)
  })

  it('ignores row-roll and userCancelled turn-terminal events, and kicks on real settlement', async () => {
    mocks.peekNextShellWakeupOwner.mockReturnValue(owner)
    mocks.claimIdleShellWakeups.mockReturnValue(makeClaim())
    mocks.admitShellTaskContinuation.mockResolvedValue({ status: 'admitted', nativeSubmissionId: 'sub-1' })

    for (const listener of mocks.terminalListeners) {
      listener({ sessionId, assistantMessageId: 'a1', status: 'success', boundary: 'row-roll' })
      listener({ sessionId, assistantMessageId: 'a1', status: 'paused', boundary: 'turn', userCancelled: true })
    }
    await service.drainSessionQueues([sessionId])
    expect(mocks.admitShellTaskContinuation).not.toHaveBeenCalled()

    for (const listener of mocks.terminalListeners) {
      listener({ sessionId, assistantMessageId: 'a1', status: 'success', boundary: 'turn' })
    }
    await service.drainSessionQueues([sessionId])
    expect(mocks.admitShellTaskContinuation).toHaveBeenCalledTimes(1)
  })

  it('resumes idle dispatch after restart and stops on a stale acknowledgement', async () => {
    await dispatcher._doStop()
    await dispatcher._doInit()
    const claim = makeClaim()
    mocks.listInFlightIdleShellClaims.mockReturnValueOnce([claim])
    mocks.lookupShellTaskContinuation.mockResolvedValueOnce({ status: 'accepted' })
    mocks.acknowledgeShellClaim.mockReturnValueOnce(false)
    for (const listener of mocks.shellReadyListeners) listener(owner)
    await service.drainSessionQueues([sessionId])
    expect(mocks.acknowledgeShellClaim).toHaveBeenCalledWith(claim.token)
    expect(mocks.peekNextShellWakeupOwner).not.toHaveBeenCalled()
  })

  it('holds ambiguous admissions without releasing and reconciles them via lookup before retrying or acknowledging', async () => {
    const claim = makeClaim()
    mocks.peekNextShellWakeupOwner.mockReturnValueOnce(owner).mockReturnValue(undefined)
    mocks.claimIdleShellWakeups.mockReturnValueOnce(claim)
    mocks.admitShellTaskContinuation.mockResolvedValueOnce({ status: 'ambiguous', message: 'ipc timeout' })

    service.kick(sessionId)
    await service.drainSessionQueues([sessionId])
    expect(mocks.markIdleShellClaimAmbiguous).toHaveBeenCalledWith(claim.token)
    expect(mocks.releaseIdleShellClaimUnadmitted).not.toHaveBeenCalled()

    // Next kick sees the ambiguous in-flight claim and looks up submission status first.
    mocks.listInFlightIdleShellClaims.mockReturnValueOnce([{ ...claim, ambiguous: true }]).mockReturnValue([])
    mocks.lookupShellTaskContinuation.mockResolvedValueOnce({ status: 'accepted' })

    service.kick(sessionId)
    await service.drainSessionQueues([sessionId])
    expect(mocks.lookupShellTaskContinuation).toHaveBeenCalledWith(owner, claim.submissionId)
    expect(mocks.acknowledgeShellClaim).toHaveBeenCalledWith(claim.token)
    expect(mocks.claimIdleShellWakeups).toHaveBeenCalledTimes(1)
  })

  it('invalidates stale owners and releases unadmitted claims when a concurrent turn makes the session busy', async () => {
    const claim = makeClaim()
    // Case 1: busy on admission releases claim without consuming budget.
    mocks.peekNextShellWakeupOwner.mockReturnValueOnce(owner)
    mocks.claimIdleShellWakeups.mockReturnValueOnce(claim)
    mocks.admitShellTaskContinuation.mockResolvedValueOnce({ status: 'busy' })
    mocks.runtimeBusy.mockReturnValueOnce(false).mockReturnValueOnce(true)

    service.kick(sessionId)
    await service.drainSessionQueues([sessionId])
    expect(mocks.releaseIdleShellClaimUnadmitted).toHaveBeenCalledWith(claim.token)
    expect(mocks.failIdleShellClaim).not.toHaveBeenCalled()

    // Case 2: invalid owner invalidates wakeups for that owner and loops to next.
    mocks.runtimeBusy.mockReturnValue(false)
    mocks.peekNextShellWakeupOwner.mockReturnValueOnce(owner).mockReturnValue(undefined)
    mocks.validateShellTaskOwner.mockReturnValueOnce({ valid: false })

    service.kick(sessionId)
    await service.drainSessionQueues([sessionId])
    expect(mocks.invalidateShellWakeups).toHaveBeenCalledWith({
      conversationId: sessionId,
      contextId: owner.contextId,
      replyId: owner.replyId
    })
  })
})
