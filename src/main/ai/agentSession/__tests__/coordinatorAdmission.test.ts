import { insertAgentSessionMessages, seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { Emitter } from '@main/core/lifecycle/event'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { createUniqueModelId } from '@shared/data/types/model'

import { AgentSessionDeliveryService } from '../AgentSessionDeliveryService'
import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { onCoordinatorEvent } from '../coordinatorEvents'
import { coordinatorService } from '../CoordinatorService'

const input = (text: string) => ({ userMessageParts: [{ type: 'text' as const, text }] })
const subscriber = { id: 'owner', isAlive: () => true, onChunk() {}, onError() {}, onDone() {}, onPaused() {} }

describe('coordinator admission through Main', () => {
  const dbh = setupTestDatabase()
  let sessionId: string
  let manager: AiStreamManager
  let delivery: AgentSessionDeliveryService
  let runtime: AgentSessionRuntimeService
  const launched: Parameters<AgentSessionRuntimeService['beginTurn']>[0][] = []
  let busy = false
  const idle = new Emitter<{ sessionId: string }>()
  beforeEach(async () => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      validateSession: async () => {},
      connect: async () => {
        throw Error('unexpected connection')
      }
    })
    const model = createUniqueModelId('pa-provider', 'model')
    dbh.db.insert(userProviderTable).values({ providerId: 'pa-provider', name: 'PA', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: model,
        providerId: 'pa-provider',
        modelId: 'model',
        name: 'model',
        orderKey: 'a0',
        capabilities: [],
        supportsStreaming: true
      })
      .run()
    const binding = pa.ensureGlobal()
    sessionId = binding.mainSessionId
    agentService.updateAgent(binding.agentId, { model })
    launched.length = 0
    busy = false
    manager = new AiStreamManager()
    runtime = new AgentSessionRuntimeService()
    MockApplicationUtils.setService('AiStreamManager', manager)
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    vi.spyOn(runtime, 'prepareBranch').mockResolvedValue(undefined)
    vi.spyOn(runtime, 'isSessionBusy').mockImplementation(() => busy)
    vi.spyOn(runtime, 'beginTurn').mockImplementation((turn) => {
      launched.push(turn)
      busy = true
      return { turnId: turn.assistantMessageId, listeners: [], abortController: new AbortController() }
    })
    vi.spyOn(manager, 'send').mockReturnValue({ mode: 'started', activeExecutions: [] })
    vi.spyOn(runtime, 'onRuntimeIdle').mockImplementation(idle.event)
    await manager._doInit()
    delivery = new AgentSessionDeliveryService()
    MockApplicationUtils.setService('AgentSessionDeliveryService', delivery)
    await delivery._doInit()
  })
  afterEach(async () => {
    await delivery?._doStop()
    await manager?._doStop()
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
    BaseService.resetInstances()
  })

  function workerResult() {
    const workerId = crypto.randomUUID()
    const requestId = crypto.randomUUID()
    const replyId = crypto.randomUUID()
    const sender = { agentId: pa.getGlobalBinding()!.agentId, sessionId }
    const receiver = { agentId: 'worker-agent', sessionId: workerId }
    dbh.db
      .insert(agentTable)
      .values({ id: receiver.agentId, type: 'pi-durable', name: 'Worker', instructions: '', orderKey: 'a1' })
      .run()
    dbh.db.transaction((tx) =>
      sessions.createTx(
        tx,
        workerId,
        { agentId: receiver.agentId, name: 'Worker', workspace: { type: 'system' } },
        { type: 'conversation', purpose: 'worker' }
      )
    )
    insertAgentSessionMessages(dbh.db, {
      id: requestId,
      sessionId: workerId,
      role: 'user',
      status: 'success',
      data: { ...parts('A job'), deliveryReplyAnchor: seedSessionRoot(dbh.db, sessionId) },
      deliveryStatus: 'accepted',
      deliverySenderSessionId: sessionId,
      delivery: {
        version: 1,
        sender,
        receiver,
        replyPolicy: 'completion',
        sourceMessageId: null,
        outcome: null,
        error: null,
        statusAt: new Date().toISOString()
      }
    })
    insertAgentSessionMessages(dbh.db, {
      id: replyId,
      parentId: requestId,
      sessionId: workerId,
      role: 'assistant',
      data: parts('Done'),
      status: 'success'
    })
    messages.linkReply(workerId, [requestId], replyId)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, workerId, requestId, replyId))
    return messages.finalizeSessionDelivery({
      requestSessionId: workerId,
      requestMessageId: requestId,
      assistantMessageId: replyId,
      outcome: 'success'
    })!
  }
  function parts(text: string) {
    return { parts: input(text).userMessageParts }
  }

  it('gives two ordered user messages priority while terminal persistence blocks a receipt, then claims the receipt once', async () => {
    const receipt = workerResult()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(manager, 'whenTerminalDispatchSettled').mockImplementationOnce(() => {
      entered.resolve()
      return release.promise
    })
    const enqueue = vi.spyOn(runtime, 'enqueueUserMessage').mockImplementation(() => {})
    delivery.kick(sessionId)
    await entered.promise
    const first = coordinatorService.submit(input('Please send it'), subscriber)
    const second = coordinatorService.submit({ ...input('Wait'), followUp: true }, subscriber)
    delivery.kick(sessionId)
    release.resolve()
    await Promise.all([first, second])
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.data.parts)).toEqual([input('Please send it').userMessageParts])
    expect(enqueue).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({ data: expect.objectContaining(parts('Wait')) }),
      expect.objectContaining({ followUp: true, coordinatorInput: true })
    )
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('accepted')
    const queued = enqueue.mock.calls[0][1]
    expect(messages.getPendingCoordinatorInput(sessionId)?.id).toBe(queued.id)
    messages.linkReply(sessionId, [queued.id], launched[0].assistantMessageId)
    busy = false
    idle.fire({ sessionId })
    idle.fire({ sessionId })
    await delivery.drainSessionQueues([sessionId])
    expect(launched).toHaveLength(2)
    expect(launched[1]).toMatchObject({ headless: true, userMessage: { id: receipt.id }, trustedNotifyChannels: [] })
    expect(launched[1].autoApproveHeadlessTools).not.toBe(true)
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('delivering')
  })

  it('never grants an ordinary stream a coordinator turn or publishes a rejected input', async () => {
    const seen: string[] = []
    const observer = onCoordinatorEvent((e) => {
      if (e.kind === 'input') seen.push(e.ref)
    })
    try {
      await expect(
        manager.dispatch(subscriber, {
          trigger: 'submit-message',
          topicId: buildAgentSessionTopicId(sessionId),
          ...input('direct')
        })
      ).rejects.toThrow()
      expect(seen).toEqual([])
      await coordinatorService.submit(input('hello'), subscriber)
      expect(seen).toEqual([launched[0].userMessage?.id])
      expect(messages.getSessionMessage(sessionId, seen[0]).data.parts).toEqual(parts('hello').parts)
    } finally {
      observer.dispose()
    }
  })

  it.each([false, true])('recovers an unbound busy input only once after restart (follow-up %s)', async (followUp) => {
    const saved = messages.saveMessage({
      sessionId,
      coordinatorInput: { followUp, fastMode: true },
      ...(followUp ? { stageFollowup: true } : {}),
      message: { role: 'user', status: 'success', data: parts('resume once') }
    })
    expect(saved.data).not.toHaveProperty('coordinatorInput')
    vi.spyOn(runtime, 'whenStartupRecoverySettles').mockResolvedValue()
    await delivery._doAllReady()
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((turn) => turn.userMessage?.id)).toEqual([saved.id])
    expect(launched[0].fastMode).toBe(true)
    expect(messages.isStagedFollowup(sessionId, saved.id)).toBe(false)
    expect(messages.replyTo(sessionId, saved.id)?.id).toBe(launched[0].assistantMessageId)
    busy = false
    delivery.kick(sessionId)
    await delivery.drainSessionQueues([sessionId])
    expect(launched).toHaveLength(1)
  })

  it('rechecks priority after async branch preparation, before claiming the receipt', async () => {
    const receipt = workerResult()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
    })
    delivery.kick(sessionId)
    await entered.promise
    const first = coordinatorService.submit(input('Change the report'), subscriber)
    release.resolve()
    await first
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.data.parts)).toEqual([parts('Change the report').parts])
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('accepted')
  })

  it('does not consume a receipt on a different selected branch', async () => {
    const receipt = workerResult()
    const other = messages.saveMessage({
      sessionId,
      parentId: seedSessionRoot(dbh.db, sessionId),
      message: { role: 'user', data: parts('Different branch') }
    })
    messages.selectBranch(sessionId, other.id)
    delivery.kick(sessionId)
    await delivery.drainSessionQueues([sessionId])
    expect(launched).toHaveLength(0)
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('accepted')
    messages.selectBranch(sessionId, receipt.id)
    delivery.kick(sessionId)
    await delivery.drainSessionQueues([sessionId])
    expect(launched.map((t) => t.userMessage?.id)).toEqual([receipt.id])
  })

  it('does not run a stale stored revision if the input changed while the branch was being prepared', async () => {
    const queued = messages.saveMessage({
      sessionId,
      coordinatorInput: {},
      message: { role: 'user', data: parts('previous revision') }
    })
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      dbh.sqlite.prepare('UPDATE agent_session_message SET updated_at = updated_at + 1 WHERE id = ?').run(queued.id)
    })
    await expect(coordinatorService.recover(sessionId, subscriber)).rejects.toThrow()
    expect(launched).toHaveLength(0)
    expect(messages.getPendingCoordinatorInput(sessionId)?.id).toEqual(queued.id)
  })

  it('rechecks the worker identity inside the receipt claim after async validation', async () => {
    const receipt = workerResult()
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      dbh.sqlite
        .prepare('UPDATE agent_session SET deleted_at = ? WHERE id = ?')
        .run(1, receipt.delivery!.sender.sessionId)
    })
    delivery.kick(sessionId)
    await delivery.drainSessionQueues([sessionId])
    expect(launched).toHaveLength(0)
    expect(messages.getSessionMessage(sessionId, receipt.id).delivery?.status).toBe('failed')
    expect(messages.replyTo(sessionId, receipt.id)).toBeUndefined()
  })

  it('never replays a user-looking row without a Main admission, even across two startup checks', async () => {
    const manual = messages.saveMessage({
      sessionId,
      message: { role: 'user', data: { ...parts('other'), ...{ coordinatorInput: { followUp: false } } } }
    })
    expect(messages.getPendingCoordinatorInput(sessionId, manual.id)).toBeUndefined()
    expect(await coordinatorService.recover(sessionId, subscriber)).toBe(false)
    expect(await coordinatorService.recover(sessionId, subscriber)).toBe(false)
    expect(launched).toHaveLength(0)
  })

  it('does not grant a suspended or revoked input after the terminal lock opens', async () => {
    const pause = manager.pause('coordinator test')
    try {
      expect(await coordinatorService.submit(input('paused'), subscriber)).toMatchObject({
        mode: 'blocked',
        reason: 'paused'
      })
    } finally {
      pause.dispose()
    }
    vi.mocked(runtime.prepareBranch).mockImplementationOnce(async () => {
      dbh.sqlite.prepare('UPDATE agent_session SET deleted_at = ? WHERE id = ?').run(1, sessionId)
    })
    await expect(coordinatorService.submit(input('stale'), subscriber)).rejects.toThrow()
    expect(launched).toHaveLength(0)
    expect(
      dbh.sqlite
        .prepare("SELECT count(*) n FROM agent_session_message WHERE session_id=? AND role='user'")
        .get(sessionId)
    ).toEqual({ n: 0 })
  })
})
