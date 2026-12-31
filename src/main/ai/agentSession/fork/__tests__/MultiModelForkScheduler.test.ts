import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { fauxAssistantMessage } from '@earendil-works/pi-ai'
import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { createDurableBackend, openDurableStorage } from '@main/ai/agentSession/durableNativeContext'
import { AgentSessionForkOperations } from '@main/ai/agentSession/fork/AgentSessionForkOperations'
import {
  MultiModelForkScheduler,
  type MultiModelForkSchedulerPorts
} from '@main/ai/agentSession/fork/MultiModelForkScheduler'
import { allocateDurableBackendTx } from '@main/ai/runtime/piDurable/durableContext'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { StreamListener } from '@main/ai/streamManager'
import type { MultiModelForkRunEvent } from '@shared/ai/multiModelFork'
import { ENDPOINT_TYPE, MODEL_CAPABILITY, type UniqueModelId } from '@shared/data/types/model'

function makeBasePorts(overrides: Partial<MultiModelForkSchedulerPorts> = {}): {
  ports: MultiModelForkSchedulerPorts
  forkCalls: Array<{ sourceSessionId: string; messageId: string; model?: UniqueModelId; name?: string }>
  siblingCalls: Array<{ modelId: UniqueModelId; name: string }>
  aborted: Array<{ sessionId: string; reason: string }>
} {
  const forkCalls: Array<{ sourceSessionId: string; messageId: string; model?: UniqueModelId; name?: string }> = []
  const siblingCalls: Array<{ modelId: UniqueModelId; name: string }> = []
  const aborted: Array<{ sessionId: string; reason: string }> = []
  let seq = 0

  const ports: MultiModelForkSchedulerPorts = {
    getSourceSession: () => ({
      id: 'source-session',
      agentId: 'agent-1',
      name: 'Source Session',
      workspace: { id: 'ws-1', type: 'user' }
    }),
    resolveHeadMessageId: () => 'anchor-msg-1',
    validateTargetModel: (modelId) => ({ displayName: modelId.split('::')[1] ?? modelId }),
    forkSession: async (sourceSessionId, messageId, options) => {
      forkCalls.push({ sourceSessionId, messageId, model: options.model, name: options.name })
      seq += 1
      return `fork-session-${seq}`
    },
    createSiblingSession: (_source, modelId, name) => {
      siblingCalls.push({ modelId, name })
      seq += 1
      return `sibling-session-${seq}`
    },
    startBranchTurn: async ({ sessionId, listeners }) => {
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener.onChunk({ type: 'text-delta', id: 'txt-1', delta: `reply from ${sessionId}` })
          void listener.onDone({ status: 'success' })
        }
      })
      return { mode: 'started' }
    },
    abortBranchTurn: (sessionId, reason) => {
      aborted.push({ sessionId, reason })
    },
    ...overrides
  }
  return { ports, forkCalls, siblingCalls, aborted }
}

describe('MultiModelForkScheduler', () => {
  it('validates models and source session before creating any fork or sibling session', async () => {
    const { ports, forkCalls, siblingCalls } = makeBasePorts({
      validateTargetModel: (modelId) => {
        if (modelId === 'cli::bad') throw new Error('Target model is disabled or not routable')
        return { displayName: modelId }
      }
    })
    const scheduler = new MultiModelForkScheduler(ports)

    await expect(
      scheduler.start({
        sourceSessionId: 'source-session',
        models: [],
        userParts: [{ type: 'text', text: 'hi' }]
      })
    ).rejects.toThrow('at least one target model')

    await expect(
      scheduler.start({
        sourceSessionId: 'source-session',
        models: ['wire::m1', 'wire::m1'],
        userParts: [{ type: 'text', text: 'hi' }]
      })
    ).rejects.toThrow('distinct target models')

    await expect(
      scheduler.start({
        sourceSessionId: 'source-session',
        models: ['wire::m1', 'cli::bad'],
        userParts: [{ type: 'text', text: 'hi' }]
      })
    ).rejects.toThrow('disabled or not routable')

    expect(forkCalls).toHaveLength(0)
    expect(siblingCalls).toHaveLength(0)
    expect(scheduler.activeCount).toBe(0)
  })

  it('bounds concurrency to maxConcurrency and preserves branch order and chunks', async () => {
    let active = 0
    let maxSeen = 0
    const pendingListeners = new Map<string, { listener: StreamListener; release: () => void }>()
    const events: MultiModelForkRunEvent[] = []
    let activityTicks = 0

    const { ports, forkCalls } = makeBasePorts({
      onActivityChanged: () => {
        activityTicks += 1
      },
      startBranchTurn: async ({ sessionId, listeners }) => {
        active += 1
        maxSeen = Math.max(maxSeen, active)
        await new Promise<void>((resolve) => {
          pendingListeners.set(sessionId, {
            listener: listeners[0],
            release: () => {
              listeners[0].onChunk({ type: 'text-delta', id: 't1', delta: `delta:${sessionId}` })
              void listeners[0].onDone({
                status: 'success',
                finalMessage: {
                  id: `msg-${sessionId}`,
                  role: 'assistant',
                  parts: [{ type: 'text', text: `final:${sessionId}` }]
                }
              })
              active -= 1
              resolve()
            }
          })
          queueMicrotask(() => pendingListeners.get(sessionId)?.release())
        })
        return { mode: 'started' }
      }
    })

    const scheduler = new MultiModelForkScheduler(ports)
    const handle = await scheduler.start({
      sourceSessionId: 'source-session',
      models: ['wire::a', 'wire::b', 'wire::c', 'wire::d'],
      maxConcurrency: 2,
      userParts: [{ type: 'text', text: 'compare' }],
      onEvent: (event) => events.push(event)
    })

    const snapshot = await handle.completion
    expect(maxSeen).toBeLessThanOrEqual(2)
    expect(forkCalls).toHaveLength(4)
    expect(snapshot.status).toBe('completed')
    expect(snapshot.branches.map((branch) => branch.status)).toEqual([
      'completed',
      'completed',
      'completed',
      'completed'
    ])
    expect(snapshot.branches.map((branch) => branch.replyText)).toEqual([
      'final:fork-session-1',
      'final:fork-session-2',
      'final:fork-session-3',
      'final:fork-session-4'
    ])
    expect(events.some((event) => event.type === 'branch-chunk')).toBe(true)
    expect(events.at(-1)?.type).toBe('run-completed')
    expect(scheduler.activeCount).toBe(0)
    expect(activityTicks).toBeGreaterThanOrEqual(2)
  })

  it('cancels a single branch without interrupting sibling branches', async () => {
    const branchControllers = new Map<string, StreamListener>()
    const startedGate = Promise.withResolvers<void>()
    let startedCount = 0

    const { ports, aborted } = makeBasePorts({
      startBranchTurn: async ({ sessionId, listeners }) => {
        branchControllers.set(sessionId, listeners[0])
        startedCount += 1
        if (startedCount === 3) startedGate.resolve()
        return { mode: 'started' }
      },
      abortBranchTurn: (sessionId, reason) => {
        aborted.push({ sessionId, reason })
        void branchControllers.get(sessionId)?.onPaused({ status: 'paused', reason })
      }
    })

    const scheduler = new MultiModelForkScheduler(ports)
    const handle = await scheduler.start({
      sourceSessionId: 'source-session',
      models: ['wire::m0', 'wire::m1', 'wire::m2'],
      userParts: [{ type: 'text', text: 'race' }]
    })

    await startedGate.promise
    expect(await handle.cancelBranch({ index: 1 })).toBe(true)
    expect(aborted).toEqual([{ sessionId: 'fork-session-2', reason: 'multi-model-branch-cancelled' }])

    branchControllers.get('fork-session-1')?.onChunk({ type: 'text-delta', id: 't', delta: 'ok-0' })
    void branchControllers.get('fork-session-1')?.onDone({ status: 'success' })
    branchControllers.get('fork-session-3')?.onChunk({ type: 'text-delta', id: 't', delta: 'ok-2' })
    void branchControllers.get('fork-session-3')?.onDone({ status: 'success' })

    const snapshot = await handle.completion
    expect(snapshot.status).toBe('completed')
    expect(snapshot.branches.map((branch) => branch.status)).toEqual(['completed', 'aborted', 'completed'])
    expect(snapshot.branches[0].replyText).toBe('ok-0')
    expect(snapshot.branches[2].replyText).toBe('ok-2')
  })

  it('isolates fork and stream failures into partial_error while sibling branches finish', async () => {
    let seq = 0
    const { ports } = makeBasePorts({
      forkSession: async (_sourceSessionId, _messageId, options) => {
        seq += 1
        if (options.model === 'wire::fork-fail') throw new Error('native fork failed')
        return `fork-session-${seq}`
      },
      startBranchTurn: async ({ sessionId, listeners }) => {
        queueMicrotask(() => {
          if (sessionId === 'fork-session-2') {
            void listeners[0].onError({ status: 'error', error: { name: 'Error', message: 'upstream 502', stack: '' } })
            return
          }
          listeners[0].onChunk({ type: 'text-delta', id: 't1', delta: `ok:${sessionId}` })
          void listeners[0].onDone({ status: 'success' })
        })
        return { mode: 'started' }
      }
    })

    const scheduler = new MultiModelForkScheduler(ports)
    const handle = await scheduler.start({
      sourceSessionId: 'source-session',
      models: ['wire::fork-fail', 'wire::stream-fail', 'wire::healthy'],
      userParts: [{ type: 'text', text: 'resilience' }]
    })

    const snapshot = await handle.completion
    expect(snapshot.status).toBe('partial_error')
    expect(snapshot.branches[0]).toMatchObject({ status: 'error', error: 'native fork failed' })
    expect(snapshot.branches[1]).toMatchObject({ status: 'error', error: 'upstream 502' })
    expect(snapshot.branches[2]).toMatchObject({ status: 'completed', replyText: 'ok:fork-session-3' })
  })

  it('aborts queued and running branches on cancelAll and drains activeCount to zero', async () => {
    const branchControllers = new Map<string, StreamListener>()
    const firstStarted = Promise.withResolvers<void>()

    const { ports } = makeBasePorts({
      startBranchTurn: async ({ sessionId, listeners }) => {
        branchControllers.set(sessionId, listeners[0])
        firstStarted.resolve()
        return { mode: 'started' }
      },
      abortBranchTurn: (sessionId, reason) => {
        void branchControllers.get(sessionId)?.onPaused({ status: 'paused', reason })
      }
    })

    const scheduler = new MultiModelForkScheduler(ports)
    const handle = await scheduler.start({
      sourceSessionId: 'source-session',
      models: ['wire::m0', 'wire::m1', 'wire::m2'],
      maxConcurrency: 1,
      userParts: [{ type: 'text', text: 'stop all' }]
    })

    await firstStarted.promise
    await scheduler.cancelAll('source-session')

    const snapshot = await handle.completion
    expect(snapshot.status).toBe('aborted')
    expect(snapshot.branches.every((branch) => branch.status === 'aborted')).toBe(true)
    expect(scheduler.activeCount).toBe(0)
  })

  it('opens sibling sessions on empty Turn-1 conversations when no anchor message exists', async () => {
    const { ports, forkCalls, siblingCalls } = makeBasePorts({
      resolveHeadMessageId: () => null
    })

    const scheduler = new MultiModelForkScheduler(ports)
    const handle = await scheduler.start({
      sourceSessionId: 'source-session',
      models: ['wire::fast', 'wire::smart'],
      userParts: [{ type: 'text', text: 'turn 1 prompt' }]
    })

    const snapshot = await handle.completion
    expect(snapshot.anchorMessageId).toBeNull()
    expect(forkCalls).toHaveLength(0)
    expect(siblingCalls).toEqual([
      { modelId: 'wire::fast', name: 'Source Session · fast' },
      { modelId: 'wire::smart', name: 'Source Session · smart' }
    ])
    expect(snapshot.branches.map((branch) => branch.sessionId)).toEqual(['sibling-session-1', 'sibling-session-2'])
  })
})

describe('AgentSessionForkOperations multi-model concurrent fork with Pi Durable', () => {
  const dbh = setupTestDatabase()
  let directory: string
  let previousDriver: ReturnType<typeof runtimeDriverRegistry.getAgentSessionDriver>

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'multi-model-pi-fork-'))
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      if (key === 'feature.agents.durable.stores') return path.join(directory, 'durable', filename ?? '')
      if (key === 'feature.agents.forks') return path.join(directory, 'forks', filename ?? '')
      if (key === 'feature.agents.system_workspaces') return path.join(directory, 'system-ws', filename ?? '')
      return path.join(directory, key, filename ?? '')
    })
    previousDriver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')
    runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
  })

  afterEach(async () => {
    runtimeDriverRegistry.clearForTest()
    if (previousDriver) runtimeDriverRegistry.register(previousDriver)
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  it('forks three concurrent model-pinned sessions from one Pi Durable checkpoint with distinct native threads', async () => {
    dbh.db
      .insert(userProviderTable)
      .values([
        {
          providerId: 'wire',
          name: 'Wire Provider',
          isEnabled: true,
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://wire.test/v1' } },
          orderKey: 'a0'
        }
      ])
      .run()
    dbh.db
      .insert(userModelTable)
      .values([
        {
          id: 'wire::model-a',
          providerId: 'wire',
          modelId: 'model-a',
          name: 'Model A',
          capabilities: [],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a0'
        },
        {
          id: 'wire::model-b',
          providerId: 'wire',
          modelId: 'model-b',
          name: 'Model B',
          capabilities: [],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a1'
        },
        {
          id: 'wire::model-c',
          providerId: 'wire',
          modelId: 'model-c',
          name: 'Model C',
          capabilities: [],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a2'
        },
        {
          id: 'wire::embed',
          providerId: 'wire',
          modelId: 'embed',
          name: 'Embed',
          capabilities: [MODEL_CAPABILITY.EMBEDDING],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a3'
        }
      ])
      .run()

    const agentId = randomUUID()
    const workspaceId = randomUUID()
    const sourceSessionId = randomUUID()
    const answerMessageId = randomUUID()

    dbh.db
      .insert(agentTable)
      .values({
        id: agentId,
        type: 'pi-durable',
        model: 'wire::model-a',
        name: 'Agent',
        instructions: '',
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Workspace', path: directory, type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sourceSessionId, agentId, workspaceId, model: 'wire::model-a', name: 'Topic', orderKey: 'a0' })
      .run()

    const store = dbh.db.transaction((tx) => allocateDurableBackendTx(tx))
    const boundStore = await createDurableBackend(store.id)
    const storage = await openDurableStorage(boundStore)
    let nativeThreadId: string
    let entryId: string
    try {
      const [{ createSession }, { BACKGROUND_CONTEXT }] = await Promise.all([
        import('@earendil-works/pi-durable'),
        import('@earendil-works/chord/context')
      ])
      const durable = createSession(storage)
      try {
        const committed = await durable.commit(async (tx) => {
          const conv = await tx.createConversation({ ownership: { kind: 'ownerless' } })
          const entry = await tx.appendEntry(conv.id, {
            kind: 'pi.assistant',
            model: [fauxAssistantMessage('Checkpoint reply')]
          })
          return { convId: String(conv.id), entryId: String(entry.id) }
        }, BACKGROUND_CONTEXT)
        nativeThreadId = committed.convId
        entryId = committed.entryId
      } finally {
        await durable.close(BACKGROUND_CONTEXT)
      }
    } finally {
      await storage.close({ abortSignal: new AbortController().signal, deadline: undefined } as never)
    }

    const sourceCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId: sourceSessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: store.id,
      nativeThreadId,
      status: 'active'
    })
    agentSessionMessageService.saveMessage({
      sessionId: sourceSessionId,
      nativeContextId: sourceCtx.id,
      nativeThreadId,
      runtimeAnchor: {
        checkpoint: { runtime: 'pi-durable', backendId: store.id, conversationId: nativeThreadId, entryId }
      },
      message: {
        id: answerMessageId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Checkpoint reply' }] }
      }
    })

    const ops = new AgentSessionForkOperations()
    await expect(ops.fork(sourceSessionId, answerMessageId, { model: 'wire::embed', distinct: true })).rejects.toThrow(
      'disabled or not routable'
    )

    const [forkA, forkB, forkC] = await Promise.all([
      ops.fork(sourceSessionId, answerMessageId, { model: 'wire::model-a', name: 'Branch A', distinct: true }),
      ops.fork(sourceSessionId, answerMessageId, { model: 'wire::model-b', name: 'Branch B', distinct: true }),
      ops.fork(sourceSessionId, answerMessageId, { model: 'wire::model-c', distinct: true })
    ])

    expect(new Set([forkA, forkB, forkC]).size).toBe(3)
    expect(agentSessionService.getById(forkA)).toMatchObject({ model: 'wire::model-a', name: 'Branch A' })
    expect(agentSessionService.getById(forkB)).toMatchObject({ model: 'wire::model-b', name: 'Branch B' })
    expect(agentSessionService.getById(forkC).model).toBe('wire::model-c')

    const forkedContexts = [forkA, forkB, forkC].map((id) =>
      dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, id)).get()!
    )
    expect(forkedContexts.every((ctx) => ctx.durableStoreId === store.id)).toBe(true)
    expect(new Set(forkedContexts.map((ctx) => ctx.nativeThreadId)).size).toBe(3)
  })
})
