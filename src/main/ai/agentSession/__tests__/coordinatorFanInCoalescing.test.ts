import { setupTestDatabase } from '@test-helpers/db'
import { publishToUser } from '@test-helpers/db/coordinatorPublication'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { Emitter } from '@main/core/lifecycle/event'
import type { AgentSessionDeliveryOutcome } from '@shared/ai/agentSessionDelivery'

import { AgentSessionDeliveryService } from '../AgentSessionDeliveryService'
import { dispatchWork, type WorkReceipt } from '../coordinatorDispatch'
import { COORDINATOR_FANIN_HOLD_MS, coordinatorService } from '../CoordinatorService'

describe('coordinator fan-in coalescing and covered sibling settlement', () => {
  const dbh = setupTestDatabase()
  let host: ReturnType<typeof seedCoordinatorTurn>
  let delivery: AgentSessionDeliveryService | undefined

  beforeEach(() => {
    BaseService.resetInstances()
    host = seedCoordinatorTurn(dbh.db)
    dbh.db
      .insert(agentTable)
      .values({
        id: 'assistant',
        model: seedCoordinatorTargetModel(dbh.db),
        type: 'pi-durable',
        configuration: { builtin_role: 'assistant' },
        name: 'Cherry Assistant',
        instructions: '',
        orderKey: 'a2'
      })
      .run()
  })

  afterEach(async () => {
    await delivery?._doStop()
    delivery = undefined
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
    BaseService.resetInstances()
  })

  function input(id: string, text = 'Run parallel tasks') {
    const turn = host.next(id, text)
    publications.recordInputTx(dbh.db, turn.sessionId, id)
    return turn
  }

  function startWorker(work: WorkReceipt) {
    const reply = messages.saveMessage({
      sessionId: work.sessionId,
      parentId: work.deliveryId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    messages.linkReply(work.sessionId, [work.deliveryId], reply.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, work.sessionId, work.deliveryId, reply.id))
    return reply
  }

  function finishWorker(work: WorkReceipt, outcome: AgentSessionDeliveryOutcome = 'success', text = 'Done') {
    const existing = messages.getSessionMessage(work.sessionId, work.deliveryId)
    let replyId = existing.delivery?.turnRef
    if (!replyId) {
      const reply = messages.saveMessage({
        sessionId: work.sessionId,
        parentId: work.deliveryId,
        message: {
          role: 'assistant',
          status: outcome === 'success' ? 'success' : outcome === 'interrupted' ? 'paused' : 'error',
          data: { parts: [{ type: 'text', text }] }
        }
      })
      messages.linkReply(work.sessionId, [work.deliveryId], reply.id)
      dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, work.sessionId, work.deliveryId, reply.id))
      replyId = reply.id
    } else {
      dbh.db
        .update(agentSessionMessageTable)
        .set({
          status: outcome === 'success' ? 'success' : outcome === 'interrupted' ? 'paused' : 'error'
        })
        .where(eq(agentSessionMessageTable.id, replyId))
        .run()
    }
    const receipt = messages.finalizeSessionDelivery({
      requestSessionId: work.sessionId,
      requestMessageId: work.deliveryId,
      assistantMessageId: replyId,
      outcome
    })!
    messages.selectBranch(host.sessionId, receipt.id)
    return receipt
  }

  it('holds a successful receipt up to 15s while an unblocked sibling is delivering and releases when sibling finishes or timer expires', async () => {
    const turn = input('req-fanin')
    const work1 = await dispatchWork(turn, { message: 'Task 1' })
    const work2 = await dispatchWork(turn, { message: 'Task 2' })
    startWorker(work2)

    const receipt1 = finishWorker(work1, 'success', 'Result 1')
    const createdAt = Date.parse(receipt1.createdAt)
    const accepted = messages.listAcceptedSessionDeliveriesTx(dbh.db, host.sessionId)

    expect(coordinatorService.nextReceiptTx(dbh.db, host.sessionId, accepted, createdAt + 1_000)).toBeUndefined()
    expect(coordinatorService.nextHeldReceiptWakeDelayMsTx(dbh.db, host.sessionId, accepted, createdAt + 1_000)).toBe(
      COORDINATOR_FANIN_HOLD_MS - 1_000
    )

    // Once 15s elapses, the hold releases immediately.
    expect(
      coordinatorService.nextReceiptTx(dbh.db, host.sessionId, accepted, createdAt + COORDINATOR_FANIN_HOLD_MS)?.id
    ).toBe(receipt1.id)
    expect(
      coordinatorService.nextHeldReceiptWakeDelayMsTx(
        dbh.db,
        host.sessionId,
        accepted,
        createdAt + COORDINATOR_FANIN_HOLD_MS
      )
    ).toBeUndefined()

    // Finishing sibling #2 before 15s also releases receipt #1 immediately.
    finishWorker(work2, 'success', 'Result 2')
    const acceptedBoth = messages.listAcceptedSessionDeliveriesTx(dbh.db, host.sessionId)
    expect(coordinatorService.nextReceiptTx(dbh.db, host.sessionId, acceptedBoth, createdAt + 1_000)?.id).toBe(
      receipt1.id
    )
    expect(
      coordinatorService.nextHeldReceiptWakeDelayMsTx(dbh.db, host.sessionId, acceptedBoth, createdAt + 1_000)
    ).toBeUndefined()
  })

  it('does not hold a failed receipt or wait on a sibling blocked on approval', async () => {
    // 1. Failed receipt #1 fails fast even while sibling #2 is actively delivering.
    const turnFailed = input('req-fail-fast')
    const failWork1 = await dispatchWork(turnFailed, { message: 'Failing task' })
    const runningWork2 = await dispatchWork(turnFailed, { message: 'Slow sibling' })
    startWorker(runningWork2)

    const failedReceipt = finishWorker(failWork1, 'failed', 'Boom')
    const failedAt = Date.parse(failedReceipt.createdAt)
    const acceptedFailed = messages.listAcceptedSessionDeliveriesTx(dbh.db, host.sessionId)
    expect(coordinatorService.siblingFanInHoldUntilTx(dbh.db, host.sessionId, failedReceipt, failedAt + 100)).toBe(
      undefined
    )
    expect(coordinatorService.nextReceiptTx(dbh.db, host.sessionId, acceptedFailed, failedAt + 100)?.id).toBe(
      failedReceipt.id
    )
    // Clean up failed receipt so it does not compete in the next sub-scenario.
    dbh.db
      .update(agentSessionMessageTable)
      .set({ deliveryStatus: 'consumed', deliveryTurnRef: null })
      .where(eq(agentSessionMessageTable.id, failedReceipt.id))
      .run()

    // 2. Sibling #2 blocked on pendingWorkInteraction does not hold successful receipt #1.
    const turnBlocked = input('req-blocked-sibling')
    const fastWork = await dispatchWork(turnBlocked, { message: 'Fast task' })
    const blockedWork = await dispatchWork(turnBlocked, { message: 'Needs approval' })
    const blockedReply = startWorker(blockedWork)
    const receipt = finishWorker(fastWork, 'success', 'Fast result')
    const createdAt = Date.parse(receipt.createdAt)

    const prevRuntime = application.get('AgentSessionRuntimeService')
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      ...prevRuntime,
      pendingWorkInteraction: (id: string) => (id === blockedWork.deliveryId ? 'approval' : undefined)
    })

    const acceptedBlocked = messages.listAcceptedSessionDeliveriesTx(dbh.db, host.sessionId)
    expect(coordinatorService.nextReceiptTx(dbh.db, host.sessionId, acceptedBlocked, createdAt + 100)?.id).toBe(
      receipt.id
    )

    // 3. Sibling #2 marked approvalUnavailable also does not hold receipt #1.
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      ...prevRuntime,
      pendingWorkInteraction: () => undefined
    })
    expect(coordinatorService.nextReceiptTx(dbh.db, host.sessionId, acceptedBlocked, createdAt + 100)).toBeUndefined()
    expect(messages.markApprovalUnavailableTx(dbh.db, blockedWork.deliveryId, blockedReply.id)).toBe(true)
    expect(coordinatorService.nextReceiptTx(dbh.db, host.sessionId, acceptedBlocked, createdAt + 100)?.id).toBe(
      receipt.id
    )
  })

  it('auto-settles covered sibling receipts on primary turn completion while leaving uncovered siblings accepted', async () => {
    const turnTerminal = new Emitter<{
      sessionId: string
      assistantMessageId: string
      status: 'success' | 'paused' | 'error'
      boundary?: string
      userCancelled?: boolean
    }>()
    const runtimeIdle = new Emitter<{ sessionId: string }>()
    const prevRuntime = application.get('AgentSessionRuntimeService')
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      ...prevRuntime,
      onTurnTerminal: turnTerminal.event,
      onRuntimeIdle: runtimeIdle.event,
      isSessionBusy: () => true,
      isDeliverySettlementPending: () => false
    })
    MockApplicationUtils.setService('AiStreamManager', {
      isWriteQuiesced: false,
      hasLiveStream: () => true,
      withDispatchLock: async (_topic: string, run: () => Promise<void>) => run()
    })

    delivery = new AgentSessionDeliveryService()
    MockApplicationUtils.setService('AgentSessionDeliveryService', delivery)
    await delivery._doInit()
    vi.spyOn(delivery, 'kick').mockImplementation(() => {})

    // Scenario A: primary receipt #1 covers BOTH work1 and work2 -> receipt #2 auto-consumed.
    const turnA = input('req-covered')
    const work1 = await dispatchWork(turnA, { message: 'Part A' })
    const work2 = await dispatchWork(turnA, { message: 'Part B' })
    const receipt1 = finishWorker(work1, 'success', 'Output A')
    const receipt2 = finishWorker(work2, 'success', 'Output B')

    const primaryTurnA = host.receive(receipt1.id)
    await publishToUser(primaryTurnA, {
      message: 'Combined report for A and B',
      covered_delivery_ids: [work1.deliveryId, work2.deliveryId]
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({ status: 'success' })
      .where(eq(agentSessionMessageTable.id, primaryTurnA.turnRef))
      .run()

    turnTerminal.fire({
      sessionId: host.sessionId,
      assistantMessageId: primaryTurnA.turnRef,
      status: 'success'
    })
    await delivery.drainInFlight({ timeoutMs: 2_000 })

    const updatedReceipt1 = messages.getSessionMessage(host.sessionId, receipt1.id)
    const updatedReceipt2 = messages.getSessionMessage(host.sessionId, receipt2.id)
    expect(updatedReceipt1.delivery?.status).toBe('consumed')
    expect(updatedReceipt2.delivery?.status).toBe('consumed')
    expect(updatedReceipt2.replyId).toBe(primaryTurnA.turnRef)
    expect(updatedReceipt2.delivery?.turnRef).toBeNull()
    expect(publications.work(work2.workRef)).toMatchObject({ status: 'completed' })
    expect(publications.work(work2.workRef).blocker).toBeUndefined()

    // Scenario B: primary receipt #3 covers ONLY work3 -> receipt #4 stays accepted.
    const turnB = input('req-uncovered')
    const work3 = await dispatchWork(turnB, { message: 'Part C' })
    const work4 = await dispatchWork(turnB, { message: 'Part D' })
    const receipt3 = finishWorker(work3, 'success', 'Output C')
    const receipt4 = finishWorker(work4, 'success', 'Output D')

    const primaryTurnB = host.receive(receipt3.id)
    await publishToUser(primaryTurnB, {
      message: 'Report for C only',
      covered_delivery_ids: [work3.deliveryId]
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({ status: 'success' })
      .where(eq(agentSessionMessageTable.id, primaryTurnB.turnRef))
      .run()

    turnTerminal.fire({
      sessionId: host.sessionId,
      assistantMessageId: primaryTurnB.turnRef,
      status: 'success'
    })
    await delivery.drainInFlight({ timeoutMs: 2_000 })

    expect(messages.getSessionMessage(host.sessionId, receipt3.id).delivery?.status).toBe('consumed')
    expect(messages.getSessionMessage(host.sessionId, receipt4.id).delivery?.status).toBe('accepted')
  })

  it('arms a wake timer in AgentSessionDeliveryService for a held receipt and re-kicks once the hold expires', async () => {
    const turnTerminal = new Emitter<{
      sessionId: string
      assistantMessageId: string
      status: 'success' | 'paused' | 'error'
      boundary?: string
      userCancelled?: boolean
    }>()
    const runtimeIdle = new Emitter<{ sessionId: string }>()
    const prevRuntime = application.get('AgentSessionRuntimeService')
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      ...prevRuntime,
      onTurnTerminal: turnTerminal.event,
      onRuntimeIdle: runtimeIdle.event,
      isSessionBusy: () => false,
      isDeliverySettlementPending: () => false,
      resumeCoordinatorInput: () => {},
      hasPendingCoordinatorInput: () => false
    })
    MockApplicationUtils.setService('AiStreamManager', {
      isWriteQuiesced: false,
      hasLiveStream: () => false,
      hasPendingSessionUser: () => false,
      withDispatchLock: async (_topic: string, run: () => Promise<void>) => run()
    })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      delivery = new AgentSessionDeliveryService()
      MockApplicationUtils.setService('AgentSessionDeliveryService', delivery)
      await delivery._doInit()

      const originalKick = delivery.kick.bind(delivery)
      const kickedSessions: Array<string | undefined> = []
      let intercept = true
      vi.spyOn(delivery, 'kick').mockImplementation((sessionId?: string) => {
        if (intercept) return
        kickedSessions.push(sessionId)
        if (kickedSessions.length === 1) originalKick(sessionId)
      })

      const turn = input('req-timer')
      const work1 = await dispatchWork(turn, { message: 'Fast timer task' })
      const work2 = await dispatchWork(turn, { message: 'Slow timer sibling' })
      startWorker(work2)
      finishWorker(work1, 'success', 'Fast result')

      intercept = false
      delivery.kick(host.sessionId)
      await delivery.drainSessionQueues([host.sessionId])
      expect(kickedSessions).toEqual([host.sessionId])

      await vi.advanceTimersByTimeAsync(COORDINATOR_FANIN_HOLD_MS - 1_000)
      expect(kickedSessions).toEqual([host.sessionId])

      await vi.advanceTimersByTimeAsync(1_500)
      expect(kickedSessions).toEqual([host.sessionId, host.sessionId])
    } finally {
      vi.useRealTimers()
    }
  })

  it('persists permissionModeOverride on coordinator deliveries when provided', async () => {
    const turn = input('req-perm')
    const work = await dispatchWork(turn, { message: 'Initial work' })
    const followup = dbh.db.transaction((tx) =>
      messages.acceptCoordinatorDeliveryTx(tx, {
        senderAgentId: host.agentId,
        senderSessionId: host.sessionId,
        senderMessageId: turn.turnRef,
        receiverSessionId: work.sessionId,
        receiverPurpose: 'worker',
        permissionModeOverride: 'acceptEdits',
        content: 'Continue with edit permission'
      })
    )
    expect(followup.delivery?.permissionModeOverride).toBe('acceptEdits')
  })
})
