import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { BaseService } from '@main/core/lifecycle/BaseService'

import { AgentSessionDeliveryService } from '../AgentSessionDeliveryService'
import { recoverSessionDeliveries } from '../recoverSessionDeliveries'

const dbh = setupTestDatabase()

beforeEach(() => {
  BaseService.resetInstances()
  dbh.db
    .insert(agentTable)
    .values({ id: 'agent', type: 'pi-durable', name: 'Agent', instructions: '', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'work', type: 'user', name: 'Work', path: '/tmp', orderKey: 'a0' })
    .run()
  for (const id of ['sender', 'target'])
    dbh.db.insert(agentSessionTable).values({ id, agentId: 'agent', workspaceId: 'work', name: id, orderKey: id }).run()
})

/** A delivery interrupted before dispatch or before the native receipt reached Main. */
function interruptedDelivery(dispatched: boolean, status: 'pending' | 'paused' = 'pending') {
  const branch = prepareDurableBranch('target')
  const context = contexts.activateContext(branch.id, '1', { supersedeSession: false }).activated
  const request = messages.acceptSessionDelivery({
    senderAgentId: 'agent',
    senderSessionId: 'sender',
    receiverSessionId: 'target',
    replyPolicy: 'completion',
    content: 'Delivered work'
  })
  const reply = messages.saveMessage({
    sessionId: 'target',
    parentId: request.id,
    message: { role: 'assistant', status, data: { parts: [{ type: 'text', text: 'Partial' }] } }
  })
  messages.transitionSessionDelivery('target', request.id, 'delivering', { expected: ['accepted'], turnRef: reply.id })
  if (dispatched)
    application.get('DbService').withWriteTx((tx) => messages.bindInputContextTx(tx, 'target', request.id, context.id))
  return { request, reply, context }
}

// AC6: Durable still owns an admitted input after an exit, so boot recovery must not end its reply.
it('retains a dispatched Durable delivery across a lost acknowledgement and an agent change', () => {
  const { request, reply } = interruptedDelivery(true)
  dbh.db.update(agentTable).set({ type: 'claude-code' }).run()

  recoverSessionDeliveries()

  expect(messages.getSessionMessage('target', reply.id).status).toBe('pending')
  expect(messages.getSessionMessage('target', request.id).delivery?.status).toBe('delivering')
})

// Durable has no record of an input it never admitted; waiting for its outcome would hang the delivery.
it('ends a Durable delivery turn whose input never reached the runtime', () => {
  const { request, reply } = interruptedDelivery(false)

  recoverSessionDeliveries()

  expect(messages.getSessionMessage('target', reply.id).status).toBe('error')
  expect(messages.getSessionMessage('target', request.id).delivery?.status).not.toBe('delivering')
})

it('ends a dispatched delivery whose native context was detached', () => {
  const { request, reply, context } = interruptedDelivery(true)
  application.get('DbService').withWriteTx((tx) => contexts.detachBranchTx(tx, context.id))

  recoverSessionDeliveries()
  expect(messages.getSessionMessage('target', reply.id).status).toBe('error')
  expect(messages.getSessionMessage('target', request.id).delivery?.status).not.toBe('delivering')
})

it.each(['pending', 'paused'] as const)(
  'keeps a delivery with a %s reply when its Durable target cannot reconnect',
  async (status) => {
    const { request, reply } = interruptedDelivery(true, status)
    const recoverPendingReplies = vi.fn(async () => {})
    dbh.db.update(agentTable).set({ type: 'claude-code' }).run()
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      onTurnTerminal: () => ({ dispose() {} }),
      onRuntimeIdle: () => ({ dispose() {} }),
      isDeliverySettlementPending: () => false,
      isSessionBusy: () => false,
      whenStartupRecoverySettles: async () => {},
      recoverPendingReplies
    })
    MockApplicationUtils.setService('AiStreamManager', {
      isWriteQuiesced: false,
      hasLiveStream: () => false,
      hasTerminalPersistenceInFlight: () => false
    })
    const service = new AgentSessionDeliveryService()
    onTestFinished(async () => {
      await service._doStop()
      MockApplicationUtils.resetServices()
    })

    await service._doInit()
    await service._doAllReady()

    await service.drainSessionQueues(['target'])
    expect(recoverPendingReplies).toHaveBeenCalledWith({
      sessionId: 'target',
      runId: reply.id,
      deliveryInputId: request.id
    })
    expect(messages.getSessionMessage('target', reply.id).status).toBe(status)
    expect(messages.getSessionMessage('target', request.id).delivery?.status).toBe('delivering')
    expect(
      messages.listSessionDeliveries({ sessionId: 'sender', requestId: request.id }).map((message) => message.id)
    ).toEqual([request.id])
  }
)
