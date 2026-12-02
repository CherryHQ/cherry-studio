import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentSessionHandlers } from '@data/api/handlers/agentSessions'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { ClaudeForkCheckpointSchema } from '@main/ai/runtime/claudeCode/forkCheckpoint'
import { prepareDurableBranch, reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { DurableForkCheckpointSchema } from '@main/ai/runtime/piDurable/forkCheckpoint'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeEvent } from '@main/ai/runtime/types'
import type { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { createUniqueModelId } from '@shared/data/types/model'
import { AsyncEventQueue, KeyedMutex } from '@shared/utils/async'

import { AgentSessionDeliveryService } from '../AgentSessionDeliveryService'
import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { AgentSessionForkOperations } from '../fork/AgentSessionForkOperations'
import { readHistoryActions } from '../fork/readHistoryActions'

const modelId = createUniqueModelId('branch-provider', 'branch-model')

describe('durable delivery native branch admission', () => {
  const dbh = setupTestDatabase()
  let runtime: AgentSessionRuntimeService
  const closed: string[] = []
  const consumed: string[] = []
  const submittedHistory: unknown[] = []
  let completion: Promise<string> | undefined
  let closeBarrier: (() => Promise<void>) | undefined

  beforeEach(() => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    closed.length = 0
    consumed.length = 0
    submittedHistory.length = 0
    completion = undefined
    closeBarrier = undefined
    runtime = new AgentSessionRuntimeService()
    const lock = new KeyedMutex()
    MockApplicationUtils.setService('AgentSessionRuntimeService', runtime)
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
        const context = prepareDurableBranch(sessionId, branchHead)
        const events = new AsyncEventQueue<AgentRuntimeEvent>()
        return {
          events,
          contextId: context.id,
          reconcile: async () => 'current' as const,
          send: (input) => {
            consumed.push(branch)
            submittedHistory.push(input.context)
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
    dbh.db.insert(userProviderTable).values({ providerId: 'branch-provider', name: 'Branch', orderKey: 'a0' }).run()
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
    await runtime.closeSession('target')
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
    BaseService.resetInstances()
  })

  async function prepare() {
    const root = messages.captureHead('target')
    const a = messages.saveMessage({
      sessionId: 'target',
      parentId: root,
      runtimeResumeToken: 'native-A',
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'A history' }] } }
    })
    application.get('DbService').withWriteTx((tx) => reserveDurableBranchTx(tx, 'target', a.id, 'native-A'))
    await runtime['ensureSessionConnection']('target')
    expect(runtime.getExecutionHead('target')).toBe(a.id)
    const b = messages.saveMessage({
      sessionId: 'target',
      parentId: root,
      runtimeResumeToken: 'native-B',
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'B history' }] } }
    })
    application.get('DbService').withWriteTx((tx) => reserveDurableBranchTx(tx, 'target', b.id, 'native-B'))
    messages.selectBranch('target', b.id)
    const delivery = messages.acceptSessionDelivery({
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

  it('delivers without CONCURRENT_MODIFICATION when branch runtime differs from the assigned agent type', async () => {
    const claudeUsed: string[] = []
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'rebound', agentId: 'agent', workspaceId: 'work', name: 'Rebound', orderKey: 'a1' })
      .run()
    // Branch owns a live claude-code context while the assigned Agent row is pi-durable.
    const claudeContext = prepareClaudeBranch('rebound', '/tmp/claude', 'claude-native-1')
    runtimeDriverRegistry.register({
      type: 'claude-code',
      validateSession: async () => {},
      connect: async ({ sessionId, resumeToken }) => {
        const events = new AsyncEventQueue<AgentRuntimeEvent>()
        return {
          events,
          contextId: claudeContext.id,
          reconcile: async () => 'current' as const,
          send: () => {
            claudeUsed.push(`${sessionId}:${resumeToken ?? ''}`)
            events.push({
              type: 'message-projection',
              projection: {
                contextId: claudeContext.id,
                messages: [
                  {
                    id: 'claude-reply',
                    role: 'assistant',
                    parts: [{ type: 'text', text: 'delivered-via-claude', state: 'done' }]
                  }
                ],
                live: ['claude-reply'],
                removed: [],
                replaces: {}
              }
            })
            events.push({ type: 'turn-complete' })
          },
          close: async () => {
            events.close()
          }
        }
      }
    })
    const delivery = messages.acceptSessionDelivery({
      senderAgentId: 'agent',
      senderSessionId: 'source',
      receiverSessionId: 'rebound',
      content: 'Deliver to rebound Claude session'
    })

    const service = new AgentSessionDeliveryService()
    service.kick('rebound')
    await service.drainSessionQueues(['rebound'])

    expect(await completion).toBe('delivered-via-claude')
    expect(claudeUsed).toEqual(['rebound:'])
    expect(messages.getSessionMessage('rebound', delivery.id).delivery?.status).toBe('delivering')
    await runtime.closeSession('rebound')
  })

  it('switches an existing Claude session to Durable and includes the old branch in the next turn', async () => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'claude', type: 'claude-code', name: 'Claude', instructions: '', model: modelId, orderKey: 'a1' })
      .run()
    dbh.db.update(agentSessionTable).set({ agentId: 'claude' }).where(eq(agentSessionTable.id, 'target')).run()
    const oldContext = prepareClaudeBranch('target', '/tmp/claude', 'claude-thread')
    const oldUser = messages.saveMessage({
      sessionId: 'target',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Remember the old order' }] } }
    })
    const oldReply = messages.saveMessage({
      sessionId: 'target',
      runtimeResumeToken: 'claude-thread',
      runtimeAnchor: {
        checkpoint: {
          runtime: 'claude-code',
          runtimeSessionId: 'claude-thread',
          messageUuid: '27dfc8ae-8680-4efa-96b0-04f8e8996214',
          configDir: '/tmp/claude'
        }
      },
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Order is alpha-42' }] } }
    })
    runtimeDriverRegistry.register({
      type: 'claude-code',
      validateSession: async () => {},
      isForkCheckpoint: (checkpoint) => ClaudeForkCheckpointSchema.safeParse(checkpoint).success,
      fork: async () => {
        throw new Error('Old thread must not fork')
      },
      connect: async () => {
        const events = new AsyncEventQueue<AgentRuntimeEvent>()
        return {
          events,
          contextId: oldContext.id,
          reconcile: async () => 'current' as const,
          send: () => {
            throw new Error('Old thread must not receive the new turn')
          },
          close: async () => {
            closed.push('claude-thread')
            events.close()
          }
        }
      }
    })
    await runtime['ensureSessionConnection']('target')
    MockApplicationUtils.setService('AgentLifecycleService', new AgentLifecycleService())
    MockApplicationUtils.setService('ClaudeCodeWarmQueryManager', { close: async () => {} })
    const patch = (agentId: string) =>
      agentSessionHandlers['/agent-sessions/:sessionId'].PATCH({
        params: { sessionId: 'target' },
        body: { agentId }
      })
    await expect(patch('agent')).resolves.toMatchObject({ id: 'target', agentId: 'agent' })
    expect(closed).toContain('claude-thread')

    messages.acceptSessionDelivery({
      senderAgentId: 'agent',
      senderSessionId: 'source',
      receiverSessionId: 'target',
      content: 'What was the order?'
    })
    const delivery = new AgentSessionDeliveryService()
    delivery.kick('target')
    await delivery.drainSessionQueues(['target'])
    expect(await completion).toBe('history:missing-history')
    expect(JSON.stringify(submittedHistory[0])).toContain('Order is alpha-42')

    await expect(patch('claude')).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
    const actions = readHistoryActions('target', [oldUser.id, oldReply.id])
    expect(actions.get(oldUser.id)?.edit).toBe('invalid_target')
    runtimeDriverRegistry.register({
      ...runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!,
      type: 'pi-durable',
      isForkCheckpoint: (checkpoint) => DurableForkCheckpointSchema.safeParse(checkpoint).success,
      fork: async () => {
        throw new Error('Old thread must not fork')
      }
    })
    const oldActions = readHistoryActions('target', [oldReply.id])
    expect(oldActions.get(oldReply.id)?.fork).toBe('legacy_history')
    await expect(new AgentSessionForkOperations().fork('target', oldReply.id)).rejects.toMatchObject({
      reason: 'legacy_history'
    })
  })
})
