import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { prepareDurableBranch, reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeEvent } from '@main/ai/runtime/types'
import type { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { createUniqueModelId } from '@shared/data/types/model'
import { AsyncEventQueue, KeyedMutex } from '@shared/utils/async'

import { AgentSessionDeliveryService } from '../AgentSessionDeliveryService'
import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { dispatchWork } from '../coordinatorDispatch'

const modelId = createUniqueModelId('branch-provider', 'branch-model')

describe('durable delivery native branch admission', () => {
  const dbh = setupTestDatabase()
  let runtime: AgentSessionRuntimeService
  const closed: string[] = []
  const consumed: string[] = []
  let completion: Promise<string> | undefined
  let closeBarrier: (() => Promise<void>) | undefined

  beforeEach(() => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    closed.length = 0
    consumed.length = 0
    completion = undefined
    closeBarrier = undefined
    runtime = new AgentSessionRuntimeService()
    const lock = new KeyedMutex()
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
    MockApplicationUtils.setService('AgentWorkspaceStorageService', {
      acquireUsage: async () => crypto.randomUUID(),
      releaseUsage: async () => {},
      markUsageUnconfirmed() {}
    })
    MockApplicationUtils.setService('AiStreamManager', {
      isWriteQuiesced: false,
      withDispatchLock: (topic: string, operation: () => Promise<void>) => lock.runExclusive(topic, operation),
      whenTerminalDispatchSettled: async () => {},
      hasLiveStream: () => false,
      hasUnsettledTopicWork: () => false,
      terminateHeldTopicStream: () => {},
      send: (input: Parameters<AiStreamManager['send']>[0]) => {
        const request = input.models[0].request.runtime!
        if (request.kind !== 'agent-session') throw new Error('Expected an agent session')
        const source = runtime.openTurnStream({ ...request, signal: new AbortController().signal })
        if (source.kind !== 'messages') throw new Error('Expected message projections')
        completion = (async () => {
          for await (const event of source.stream) {
            if (event.type === 'error') throw event.error
          }
          const entries = source.readParts()
          runtime.markTurnTerminal(request.sessionId, 'success')
          return entries.flatMap(({ payload: part }) => (part.type === 'text' ? [part.text] : [])).join('')
        })()
      }
    })
    runtimeDriverRegistry.register({
      type: 'pi-durable',
      validateSession: async () => {},
      connect: async ({ sessionId, branchHead, resumeToken }) => {
        const branch = resumeToken ?? 'missing-history'
        const context = prepareDurableBranch(sessionId, branchHead, resumeToken)
        const events = new AsyncEventQueue<AgentRuntimeEvent>()
        return {
          events,
          contextId: context.id,
          reconcile: async () => 'current' as const,
          send: () => {
            consumed.push(branch)
            events.push({
              type: 'message-projection',
              projection: {
                contextId: context.id,
                messages: [
                  {
                    id: 'reply',
                    role: 'assistant',
                    parts: [{ type: 'text', text: `history:${branch}`, state: 'done' }]
                  }
                ],
                live: ['reply'],
                removed: [],
                replaces: {}
              }
            })
            events.push({ type: 'turn-complete' })
          },
          close: async () => {
            await closeBarrier?.()
            closed.push(branch)
            events.close()
          }
        }
      }
    })
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'branch-provider', name: 'Branch', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: modelId,
        providerId: 'branch-provider',
        modelId: 'branch-model',
        name: 'Branch',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent', type: 'pi-durable', name: 'Agent', instructions: 'test', model: modelId, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'work', type: 'user', name: 'Work', path: '/tmp', orderKey: 'a0' })
      .run()
    for (const id of ['source', 'target'])
      dbh.db
        .insert(agentSessionTable)
        .values({ id, agentId: 'agent', workspaceId: 'work', name: id, orderKey: id })
        .run()
  })

  afterEach(async () => {
    closeBarrier = undefined
    vi.restoreAllMocks()
    await runtime.closeSession('target')
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
    BaseService.resetInstances()
  })

  async function prepare(managed = false) {
    const root = messages.captureHead('target')
    const a = messages.saveMessage({
      sessionId: 'target',
      parentId: root,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'A history' }] } }
    })
    application.get('DbService').withWriteTx((tx) => {
      const ctxA = reserveDurableBranchTx(tx, 'target', a.id, 'native-A')
      agentSessionContextService.activateContextTx(tx, ctxA.id, 'native-A', { supersedeSession: false })
    })
    await runtime['ensureSessionConnection']('target')
    expect(runtime.getExecutionHead('target')).toBe(a.id)
    const b = messages.saveMessage({
      sessionId: 'target',
      parentId: root,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'B history' }] } }
    })
    application.get('DbService').withWriteTx((tx) => {
      const ctxB = reserveDurableBranchTx(tx, 'target', b.id, 'native-B')
      agentSessionContextService.activateContextTx(tx, ctxB.id, 'native-B', { supersedeSession: false })
    })
    messages.selectBranch('target', b.id)
    const delivery = managed
      ? await sendToSelectedBranch()
      : messages.acceptSessionDelivery({
          senderAgentId: 'agent',
          senderSessionId: 'source',
          receiverSessionId: 'target',
          content: 'Continue B'
        })
    expect(messages.sharesBranch('target', b.id, delivery.id)).toBe(true)
    expect(messages.sharesBranch('target', a.id, delivery.id)).toBe(false)
    messages.selectBranch('target', a.id)
    return { delivery, b }
  }

  async function sendToSelectedBranch() {
    const manager = application.get('AiStreamManager')
    const host = seedCoordinatorTurn(dbh.db)
    try {
      const receipt = await dispatchWork(host.next('pa-turn', 'Continue B'), {
        message: 'Continue B',
        target_session_id: 'target'
      })
      return messages.getSessionMessage('target', receipt.deliveryId)
    } finally {
      MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
      MockApplicationUtils.setService('AiStreamManager', manager)
    }
  }

  it('binds PA delivery to the user-selected branch and grants no implicit background tool approvals', async () => {
    const { delivery, b } = await prepare(true)
    const begin = vi.spyOn(runtime, 'beginTurn')
    const service = new AgentSessionDeliveryService()
    service.kick('target')
    await service.drainSessionQueues(['target'])
    expect(await completion).toBe('history:native-B')
    expect(begin.mock.calls[0][0].autoApproveHeadlessTools).not.toBe(true)
    expect(begin.mock.calls[0][0].trustedNotifyChannels).toEqual([])
    const claimed = messages.getSessionMessage('target', delivery.id)
    expect(messages.sharesBranch('target', b.id, claimed.delivery!.turnRef!)).toBe(true)
  })

  it('rechecks session availability while claiming after a branch switch raced with archival', async () => {
    const { delivery } = await prepare(true)
    const closing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    closeBarrier = async () => {
      closing.resolve()
      await release.promise
    }
    const service = new AgentSessionDeliveryService()
    service.kick('target')
    await closing.promise
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, 'target')).run()
    release.resolve()
    await service.drainSessionQueues(['target'])
    expect(consumed).toEqual([])
    const request = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, delivery.id))
      .get()
    expect(request).toMatchObject({ deliveryStatus: 'failed', replyId: null })
  })

  it('replaces an idle A connection with B history despite a later UI selection of A', async () => {
    const { delivery, b } = await prepare()
    const service = new AgentSessionDeliveryService()
    service.kick('target')
    await service.drainSessionQueues(['target'])
    expect(await completion).toBe('history:native-B')
    expect(consumed).toEqual(['native-B'])
    expect(closed).toContain('native-A')
    const claimed = messages.getSessionMessage('target', delivery.id)
    expect(claimed.delivery?.status).toBe('delivering')
    expect(messages.sharesBranch('target', b.id, claimed.delivery!.turnRef!)).toBe(true)
  })

  it('does not claim or run a delivery cancelled while the old connection closes', async () => {
    const { delivery } = await prepare()
    const closing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    closeBarrier = async () => {
      closing.resolve()
      await release.promise
    }
    const service = new AgentSessionDeliveryService()
    service.kick('target')
    await closing.promise
    messages.failSessionDelivery(delivery, { code: 'CANCELLED', message: 'cancelled during branch switch' })
    release.resolve()
    await service.drainSessionQueues(['target'])
    expect(consumed).toEqual([])
    expect(messages.getSessionMessage('target', delivery.id).delivery?.status).toBe('failed')
    expect(completion).toBeUndefined()
  })

  it('keeps B history when a concurrent command requests the closing branch A while its old connection closes', async () => {
    const { delivery, b } = await prepare()
    const closing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    closeBarrier = async () => {
      closing.resolve()
      await release.promise
    }
    const service = new AgentSessionDeliveryService()
    service.kick('target')
    await closing.promise
    await expect(runtime['ensureSessionConnection']('target')).rejects.toThrow('busy')
    release.resolve()
    await service.drainSessionQueues(['target'])

    expect(await completion).toBe('history:native-B')
    expect(consumed).toEqual(['native-B'])
    const claimed = messages.getSessionMessage('target', delivery.id)
    expect(claimed.delivery?.status).toBe('delivering')
    expect(messages.sharesBranch('target', b.id, claimed.delivery!.turnRef!)).toBe(true)
  })
})
