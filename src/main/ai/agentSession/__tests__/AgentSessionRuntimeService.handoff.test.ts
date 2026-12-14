import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { attachAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { prepareDurableBranch } from '@main/ai/runtime/piDurable/durableContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeEvent } from '@main/ai/runtime/types'
import type { StartRuntimeTurnInput } from '@main/ai/streamManager/AiStreamManager'
import { agentChatContextProvider } from '@main/ai/streamManager/context/AgentChatContextProvider'
import { pipeMessageStream } from '@main/ai/streamManager/pipeMessageStream'
import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
import { BaseService } from '@main/core/lifecycle/BaseService'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import type { MessageSnapshot } from '@shared/data/types/message'
import { IpcChannel } from '@shared/IpcChannel'
import { AsyncEventQueue } from '@shared/utils/async'

import { AgentLifecycleService } from '../../agents/AgentLifecycleService'
import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'

const dbh = setupTestDatabase()
beforeEach(() => {
  BaseService.resetInstances()
  runtimeDriverRegistry.clearForTest()
  MockApplicationUtils.resetServices()
})

const snapshot: MessageSnapshot = {
  id: 'agent',
  name: 'Original author',
  emoji: 'A',
  model: { id: 'model', name: 'Model', provider: 'test' }
}

async function fixture(opts: { headless?: boolean; redirect?: boolean; recovery?: boolean } = {}) {
  dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', orderKey: 'a0' }).run()
  dbh.db
    .insert(userModelTable)
    .values({
      id: 'test::model',
      providerId: 'test',
      modelId: 'model',
      name: 'Model',
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentTable)
    .values({ id: 'agent', type: 'pi-durable', name: 'Agent', instructions: '', model: 'test::model', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'workspace', name: 'Workspace', path: '/test', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'root', agentId: 'agent', workspaceId: 'workspace', name: 'Root', orderKey: 'a0' })
    .run()
  const context = prepareDurableBranch('root')
  const user = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'User request B' }] } }
  })
  const replyB = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'assistant', status: 'pending', data: { parts: [] }, messageSnapshot: snapshot }
  })
  const suspended = Promise.withResolvers<void>()
  const starts: StartRuntimeTurnInput[] = []
  const failures: unknown[] = []
  const sent: string[] = []
  const teardown: string[] = []
  const closeGate = Promise.withResolvers<void>()
  let blockClose = false
  let blockTrace = false
  let blockPersistence = false
  const traceGate = Promise.withResolvers<void>()
  const traceEntered = Promise.withResolvers<void>()
  const persistenceGate = Promise.withResolvers<void>()
  const persistenceEntered = Promise.withResolvers<void>()
  const loops = new Map<string, { done: Promise<void>; listeners: StartRuntimeTurnInput['listeners'] }>()
  MockApplicationUtils.setService('AiStreamManager', {
    getInteractionWindow: () => undefined,
    drainRuntimeReply: async (_topic: string, id: string) => {
      await loops.get(id)?.done
    },
    suspendUnadmittedRuntimeTurn: async () => {
      for (const loop of loops.values()) loop.listeners = []
      await Promise.all([suspended.promise, ...[...loops.values()].map((loop) => loop.done)])
    },
    startRuntimeTurn: (input: StartRuntimeTurnInput) => starts.push(input),
    broadcastTopicError: (_topic: string, _model: string, error: unknown) => failures.push(error),
    terminateHeldTopicStream: (_topic: string, _model: string, error: unknown) => failures.push(error),
    abort: () => {}
  })
  const queue = new AsyncEventQueue<{ event: AgentRuntimeEvent; consumed: () => void }>()
  const emit = (event: AgentRuntimeEvent) => new Promise<void>((consumed) => queue.push({ event, consumed }))
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    validateSession: () => {},
    connect: async () => ({
      contextId: context.id,
      events: {
        async *[Symbol.asyncIterator]() {
          for await (const next of queue) {
            try {
              yield next.event
            } finally {
              next.consumed()
            }
          }
        }
      },
      send: async (input) => {
        sent.push(input.message.id)
      },
      ...(opts.redirect && {
        threadInput: {
          steer: {
            whenIdle: 'reject',
            submit: async ({ inputId }) => ({ status: 'acknowledged', inputId, facts: ['accepted', 'queued'] })
          }
        }
      }),
      refreshTraceContext: async () => {
        if (blockTrace) {
          traceEntered.resolve()
          await traceGate.promise
        }
      },
      stopTask: async (taskId) => {
        teardown.push(`stop ${taskId}`)
        return true
      },
      close: async () => {
        teardown.push('close')
        if (blockClose) await closeGate.promise
        queue.close()
      },
      // Pi Durable rebuilds on a model change.
      reconcile: async ({ modelId }) => (modelId === 'test::model' ? 'current' : 'rebuild'),
      retainWhileIdle: true
    })
  })
  const service = new AgentSessionRuntimeService()
  const handle = opts.recovery
    ? undefined!
    : service.beginTurn({
        sessionId: 'root',
        topicId: 'agent-session:root',
        agentId: 'agent',
        agentType: 'pi-durable',
        modelId: 'test::model',
        assistantMessageId: replyB.id,
        traceId: 'a'.repeat(32),
        userMessage: user,
        headless: opts.headless,
        messageSnapshot: snapshot
      })
  await service['ensureSessionConnection']('root')
  await emit({ type: 'supported-commands', commands: [] })
  onTestFinished(async () => {
    suspended.resolve()
    closeGate.resolve()
    traceGate.resolve()
    persistenceGate.resolve()
    dbh.sqlite.exec('DROP TRIGGER IF EXISTS fail_reply')
    await service.closeSession('root')
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })
  function open(input: Pick<StartRuntimeTurnInput, 'request' | 'abortController' | 'listeners'>) {
    const runtime = input.request.runtime
    if (runtime?.kind !== 'agent-session' || !input.abortController) throw new Error('Expected agent reply')
    const source = service.openTurnStream({
      sessionId: 'root',
      turnId: runtime.turnId,
      signal: input.abortController.signal
    })
    if (source.kind !== 'messages') throw new Error('Expected message stream')
    const done = pipeMessageStream(
      source,
      input.abortController.signal,
      { id: input.request.messageId!, role: 'assistant' },
      () => {},
      () => {},
      () => {}
    )
    const loop = { done: Promise.resolve(), listeners: input.listeners }
    const settled = (async () => {
      const result = await done
      if (blockPersistence) {
        persistenceEntered.resolve()
        await persistenceGate.promise
      }
      if (result.threw) {
        const failed = {
          status: 'error' as const,
          finalMessage: result.finalMessage,
          error: { name: 'Error', message: 'Reply preparation failed', stack: '' }
        }
        for (const listener of loop.listeners) await listener.onError?.(failed)
      } else {
        for (const listener of loop.listeners)
          await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
      }
      return result
    })()
    loop.done = settled.then(() => undefined)
    loops.set(input.request.messageId!, loop)
    return () => settled
  }

  const openB = () =>
    open({
      request: {
        conversation: { id: 'root', topicId: 'agent-session:root' },
        trigger: 'submit-message',
        messageId: replyB.id,
        runtime: { kind: 'agent-session', sessionId: 'root', turnId: handle.turnId }
      },
      abortController: handle.abortController,
      listeners: handle.listeners
    })
  const project = (id: string, text: string, calls: readonly string[] = []) =>
    emit({
      type: 'message-projection',
      projection: {
        contextId: context.id,
        messages: [
          {
            id,
            role: 'assistant',
            parts: [
              { type: 'text', text, state: 'done' },
              ...calls.map((toolCallId) => ({
                type: 'dynamic-tool' as const,
                toolName: 'Agent',
                toolCallId,
                state: 'input-available' as const,
                input: { run_in_background: true }
              }))
            ]
          }
        ],
        live: [id],
        removed: [],
        replaces: {}
      }
    })
  const record = (responseId: string) => {
    const capture = service.getActiveUsageContext('root', responseId)?.recordInvocation
    if (!capture) throw new Error('Expected usage capture')
    capture({
      requestId: responseId,
      context: createAiUsageCaptureContext({
        providerId: 'test',
        modelId: 'model',
        credentialReceipt: { attribution: 'explicit', id: 'test-key', masked: '****', label: 'Test' },
        pricing: { input: { perMillionTokens: 1, currency: 'USD' }, output: { perMillionTokens: 2, currency: 'USD' } },
        capturedAt: '2026-11-05T00:00:00Z'
      }),
      modality: 'language',
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      completedAt: 1234
    })
  }
  return {
    service,
    handle,
    replyB,
    context,
    user,
    emit,
    project,
    record,
    suspended,
    starts,
    failures,
    sent,
    teardown,
    open,
    openB,
    closeGate,
    traceGate,
    traceEntered: traceEntered.promise,
    blockTrace: () => {
      blockTrace = true
    },
    persistenceGate,
    persistenceEntered: persistenceEntered.promise,
    blockPersistence: () => {
      blockPersistence = true
    },
    blockClose: () => {
      blockClose = true
    }
  }
}

function assistantRows() {
  return dbh.db
    .select()
    .from(agentSessionMessageTable)
    .all()
    .filter((row) => row.role === 'assistant')
}

function texts(id: string) {
  return messages
    .getSessionMessage('root', id)
    .data.parts?.filter((part) => part.type === 'text')
    .map((part) => part.text)
}

function failReplyWrites() {
  dbh.sqlite.exec(
    "CREATE TRIGGER fail_reply BEFORE INSERT ON agent_session_message WHEN NEW.role = 'assistant' AND NOT EXISTS (SELECT 1 FROM agent_session_message WHERE id = NEW.id) BEGIN SELECT RAISE(ABORT, 'reply insert rejected'); END"
  )
}

it('delivers turn statistics before the first body without loading the root projection from SQLite', async () => {
  const f = await fixture()
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  const readContext = vi.spyOn(contexts, 'context')
  onTestFinished(() => readContext.mockRestore())
  await f.emit({ type: 'message-metadata', messageMetadata: { stats: { outputTokens: 5 } } })
  expect(readContext).not.toHaveBeenCalled()
  await f.emit({ type: 'turn-complete' })
  expect((await finish()).finalMessage?.metadata?.stats?.outputTokens).toBe(5)
})

it('preserves wake content received before stream attachment and after the last background task ends', async () => {
  const f = await fixture()
  const finish = f.openB()
  await f.project('launch', 'Delegated review', ['spawn'])
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'turn-complete' })
  await finish()

  await f.emit({
    type: 'autonomous-turn-state',
    state: 'started',
    origin: { kind: 'background-work' },
    sourceToolCallIds: ['spawn']
  })
  await f.emit({
    type: 'message-projection',
    projection: {
      contextId: f.context.id,
      messages: [{ id: 'report', role: 'assistant', parts: [] }],
      live: ['report'],
      replaces: {},
      removed: []
    }
  })
  const address = {
    contextId: f.context.id,
    ref: {
      id: runtimeId<'item'>('report'),
      session: { backendId: runtimeId<'backend'>('backend'), id: runtimeId<'thread'>('thread') }
    },
    part: 0
  }
  await f.emit({ ...address, type: 'message.text-open', kind: 'text' })
  await f.emit({ ...address, type: 'message.text-append', text: 'First' })
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  const finishWake = f.open(f.starts[0])
  await f.emit({ ...address, type: 'message.text-append', text: ' second' })
  await f.emit({ type: 'background-work-state', active: false })
  await f.emit({ ...address, type: 'message.text-append', text: ' last' })
  await f.emit({ ...address, type: 'message.text-finish' })
  await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
  await f.emit({ type: 'turn-complete' })
  const { finalMessage } = await finishWake()
  const report = { type: 'text', text: 'First second last', state: 'done' }
  const wake = f.starts[0].request.messageId!
  expect(wake).not.toBe(f.replyB.id)
  expect(finalMessage?.parts).toContainEqual(report)
  expect(messages.getSessionMessage('root', wake).data.parts).toContainEqual(report)
  expect(messages.getSessionMessage('root', f.replyB.id).data.parts).not.toContainEqual(report)
  expect(f.sent).toEqual([f.user.id])
})

it.each([false, true])(
  'opens its own row for a command notification without resending input or losing earlier charges (persistence blocked: %s)',
  async (blocked) => {
    const f = await fixture()
    const finish = f.openB()
    await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
    await f.project('command-launch', 'Command started', ['shell-call'])
    await f.emit({ type: 'response-start', responseId: 'command-launch-response' })
    f.record('command-launch-response')
    await f.emit({ type: 'background-work-state', active: true })
    if (blocked) f.blockPersistence()
    await f.emit({ type: 'turn-complete' })
    if (blocked) await f.persistenceEntered
    else {
      await finish()
      expect(f.service.isSessionBusy('root')).toBe(false)
    }
    await f.emit({
      type: 'autonomous-turn-state',
      state: 'started',
      origin: { kind: 'background-work' },
      sourceToolCallIds: ['shell-call']
    })
    f.persistenceGate.resolve()
    await finish()
    await vi.waitFor(() => expect(f.starts).toHaveLength(1))
    const wake = f.starts[0].request.messageId!
    expect(wake).not.toBe(f.replyB.id)
    expect(texts(f.replyB.id)).toEqual(['Command started'])
    const finishWake = f.open(f.starts[0])
    await f.project('command-summary', 'Command finished')
    expect(texts(wake)).toEqual(['Command finished'])
    await f.emit({ type: 'response-start', responseId: 'command-summary-response' })
    f.record('command-summary-response')
    f.record('command-summary-response')
    await f.emit({ type: 'turn-complete' })
    await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
    await finishWake()
    expect(assistantRows().map((row) => [row.id, row.parentId])).toEqual([
      [f.replyB.id, f.user.id],
      [wake, f.replyB.id]
    ])
    expect(texts(f.replyB.id)).toEqual(['Command started'])
    expect(texts(wake)).toEqual(['Command finished'])
    const charges = dbh.db.select().from(aiUsageRecordTable).all()
    expect(charges.map((row) => [row.requestId, row.messageId]).sort()).toEqual([
      ['command-launch-response', f.replyB.id],
      ['command-summary-response', wake]
    ])
    expect(messages.getSessionMessage('root', f.replyB.id).messageSnapshot).toEqual(snapshot)
    expect(messages.getSessionMessage('root', wake).messageSnapshot).toEqual(snapshot)
    expect(f.sent).toEqual([f.user.id])
  }
)

it.each(['before-admission', 'after-admission'] as const)(
  'keeps two user replies across a background notification %s and opens a third row for it',
  async (boundary) => {
    const f = await fixture()
    const finishFirst = f.openB()
    await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
    await f.project('first-answer', 'FIRST_STARTED', ['shell-call'])
    await f.emit({ type: 'turn-complete' })
    await finishFirst()
    const user = messages.saveMessage({
      sessionId: 'root',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Second input' }] } }
    })
    const reply = messages.saveMessage({
      sessionId: 'root',
      message: { role: 'assistant', status: 'pending', data: { parts: [] }, messageSnapshot: snapshot }
    })
    const handle = f.service.beginTurn({
      sessionId: 'root',
      topicId: 'agent-session:root',
      agentId: 'agent',
      agentType: 'pi-durable',
      modelId: 'test::model',
      assistantMessageId: reply.id,
      userMessage: user,
      messageSnapshot: snapshot
    })
    if (boundary === 'after-admission') {
      const finishSecond = f.open({
        request: {
          conversation: { id: 'root', topicId: 'agent-session:root' },
          trigger: 'submit-message',
          messageId: reply.id,
          runtime: { kind: 'agent-session', sessionId: 'root', turnId: handle.turnId }
        },
        abortController: handle.abortController,
        listeners: handle.listeners
      })
      await vi.waitFor(() => expect(f.sent).toEqual([f.user.id, user.id]))
      await f.project('second-answer', 'SECOND_ANSWER')
      await f.emit({ type: 'turn-complete' })
      await finishSecond()
    }
    await f.emit({
      type: 'autonomous-turn-state',
      state: 'started',
      origin: { kind: 'background-work' },
      sourceToolCallIds: ['shell-call']
    })
    f.suspended.resolve()
    await vi.waitFor(() => expect(f.starts).toHaveLength(1))
    const wake = f.starts[0].request.messageId!
    expect([f.replyB.id, reply.id]).not.toContain(wake)
    const finishWake = f.open(f.starts[0])
    await f.project('completion', 'BACKGROUND_FINISHED')
    await f.emit({ type: 'turn-complete' })
    await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
    await finishWake()
    if (boundary === 'before-admission') {
      await vi.waitFor(() => expect(f.starts).toHaveLength(2))
      expect(f.starts[1].request.messageId).toBe(reply.id)
      const finishSecond = f.open(f.starts[1])
      await vi.waitFor(() => expect(f.sent).toEqual([f.user.id, user.id]))
      await f.project('second-answer', 'SECOND_ANSWER')
      await f.emit({ type: 'turn-complete' })
      await finishSecond()
    }
    expect(texts(f.replyB.id)).toEqual(['FIRST_STARTED'])
    expect(texts(reply.id)).toEqual(['SECOND_ANSWER'])
    expect(texts(wake)).toEqual(['BACKGROUND_FINISHED'])
    expect(assistantRows().find((row) => row.id === wake)?.parentId).toBe(reply.id)
    expect(dbh.db.select().from(agentSessionTable).get()?.activeNodeId).toBe(wake)
    expect(f.sent).toEqual([f.user.id, user.id])
    expect(f.service.isSessionBusy('root')).toBe(false)
  }
)

it.each([false, true])(
  'persists launch, progress and final background summaries in one headless reply (resident command: %s)',
  async (commandRemains) => {
    const f = await fixture({ headless: true })
    const finish = f.openB()
    await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
    await f.project('launch', 'Delegated review', ['spawn-a', 'spawn-b'])
    await f.emit({ type: 'response-start', responseId: 'launch-response' })
    f.record('launch-response')
    await f.emit({ type: 'background-work-state', active: true })
    await f.emit({ type: 'background-results', result: { status: 'confirmed', value: ['spawn-a', 'spawn-b'] } })
    await f.emit({ type: 'turn-complete' })
    expect(f.service.isSessionBusy('root')).toBe(true)
    for (const [index, call] of ['spawn-a', 'spawn-b'].entries()) {
      await f.emit({
        type: 'autonomous-turn-state',
        state: 'started',
        origin: { kind: 'background-work' },
        sourceToolCallIds: [call]
      })
      await f.project(`summary-${index}`, index === 0 ? 'First reviewer finished' : 'Final summary')
      await f.emit({ type: 'response-start', responseId: `summary-response-${index}` })
      f.record(`summary-response-${index}`)
      f.record(`summary-response-${index}`)
      await f.emit({ type: 'turn-complete' })
      expect(f.service.isSessionBusy('root')).toBe(true)
      await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
      await f.emit({
        type: 'background-results',
        result: { status: 'confirmed', value: index === 0 ? ['spawn-b'] : [] }
      })
      if (index === 0) expect(f.service.isSessionBusy('root')).toBe(true)
    }
    await f.emit({ type: 'background-work-state', active: commandRemains })
    await finish()
    const replies = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .all()
      .filter((row) => row.role === 'assistant')
    expect(replies.map((row) => row.id)).toEqual([f.replyB.id])
    expect(
      messages
        .getSessionMessage('root', f.replyB.id)
        .data.parts?.filter((part) => part.type === 'text')
        .map((part) => part.text)
    ).toEqual(['Delegated review', 'First reviewer finished', 'Final summary'])
    const charges = dbh.db.select().from(aiUsageRecordTable).all()
    expect(charges.map((charge) => charge.requestId).sort()).toEqual([
      'launch-response',
      'summary-response-0',
      'summary-response-1'
    ])
    expect(charges.every((charge) => charge.messageId === f.replyB.id)).toBe(true)
    expect(f.starts).toEqual([])
    expect(f.failures).toEqual([])
    expect(f.service.isSessionBusy('root')).toBe(false)
  }
)

it('settles an interactive launching reply and opens one bottom row per background result', async () => {
  const f = await fixture()
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Delegated review', ['spawn-a', 'spawn-b'])
  await f.emit({ type: 'response-start', responseId: 'launch-response' })
  f.record('launch-response')
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'background-results', result: { status: 'confirmed', value: ['spawn-a', 'spawn-b'] } })
  await f.emit({ type: 'turn-complete' })
  await finish()
  expect(f.service.isSessionBusy('root')).toBe(false)
  const wakes: string[] = []
  for (const [index, call] of ['spawn-a', 'spawn-b'].entries()) {
    await f.emit({
      type: 'autonomous-turn-state',
      state: 'started',
      origin: { kind: 'background-work' },
      sourceToolCallIds: [call]
    })
    await vi.waitFor(() => expect(f.starts).toHaveLength(index + 1))
    const finishWake = f.open(f.starts[index])
    await f.project(`summary-${index}`, index === 0 ? 'First reviewer finished' : 'Final summary')
    await f.emit({ type: 'response-start', responseId: `summary-response-${index}` })
    f.record(`summary-response-${index}`)
    await f.emit({ type: 'turn-complete' })
    await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
    await f.emit({ type: 'background-results', result: { status: 'confirmed', value: index === 0 ? ['spawn-b'] : [] } })
    await finishWake()
    wakes.push(f.starts[index].request.messageId!)
  }
  await f.emit({ type: 'background-work-state', active: false })
  expect(texts(f.replyB.id)).toEqual(['Delegated review'])
  expect(wakes.map(texts)).toEqual([['First reviewer finished'], ['Final summary']])
  expect(assistantRows().map((row) => [row.id, row.parentId])).toEqual([
    [f.replyB.id, f.user.id],
    [wakes[0], f.replyB.id],
    [wakes[1], wakes[0]]
  ])
  expect(assistantRows().map((row) => row.data.turnOrigin)).toEqual([
    undefined,
    { kind: 'background-work' },
    { kind: 'background-work' }
  ])
  expect(dbh.db.select().from(agentSessionTable).get()?.activeNodeId).toBe(wakes[1])
  const charges = dbh.db.select().from(aiUsageRecordTable).all()
  expect(charges.map((charge) => [charge.requestId, charge.messageId]).sort()).toEqual([
    ['launch-response', f.replyB.id],
    ['summary-response-0', wakes[0]],
    ['summary-response-1', wakes[1]]
  ])
  expect(f.failures).toEqual([])
  expect(f.sent).toEqual([f.user.id])
  expect(f.service.isSessionBusy('root')).toBe(false)
})

function addOtherModel() {
  dbh.db
    .insert(userModelTable)
    .values({
      id: 'test::other',
      providerId: 'test',
      modelId: 'other',
      name: 'Other',
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a1'
    })
    .run()
}

it('records the waking connection model on a background result row while a model change waits for its rebuild', async () => {
  const f = await fixture()
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Delegated review', ['spawn-a'])
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'background-results', result: { status: 'confirmed', value: ['spawn-a'] } })
  await f.emit({ type: 'turn-complete' })
  await finish()

  addOtherModel()
  dbh.db.update(agentTable).set({ model: 'test::other' }).where(eq(agentTable.id, 'agent')).run()
  await f.service['handleAgentUpdated']('agent', { model: 'test::other' }, agentService.getAgent('agent')!)

  await f.emit({
    type: 'autonomous-turn-state',
    state: 'started',
    origin: { kind: 'background-work' },
    sourceToolCallIds: ['spawn-a']
  })
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  const finishWake = f.open(f.starts[0])
  await f.project('summary', 'Reviewer finished')
  await f.emit({ type: 'turn-complete' })
  await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
  await finishWake()

  const wake = messages.getSessionMessage('root', f.starts[0].request.messageId!)
  expect(texts(wake.id)).toEqual(['Reviewer finished'])
  expect(wake.modelId).toBe('test::model')
  expect(wake.messageSnapshot).toEqual(snapshot)
})

it('starts a message sent after a model switch at once on the connection background work holds and records its model', async () => {
  const f = await fixture()
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Delegated review', ['spawn-a'])
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'turn-complete' })
  await finish()

  addOtherModel()
  dbh.db.update(agentSessionTable).set({ model: 'test::other' }).where(eq(agentSessionTable.id, 'root')).run()
  MockApplicationUtils.setService('AgentSessionRuntimeService', f.service)
  const subscriber = {
    id: 'test:subscriber',
    onChunk: () => {},
    onDone: () => {},
    onPaused: () => {},
    onError: () => {},
    isAlive: () => true
  }
  const prepared = await agentChatContextProvider.prepareAgentSessionDispatch(
    subscriber,
    {
      topicId: 'agent-session:root',
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'Follow-up' }]
    },
    {}
  )
  const [followup] = prepared.models
  const replyId = followup.request.messageId!
  expect(messages.getSessionMessage('root', replyId)).toMatchObject({
    modelId: 'test::model',
    messageSnapshot: { model: snapshot.model }
  })

  const finishFollowup = f.open({
    request: followup.request,
    abortController: followup.abortController,
    listeners: prepared.listeners
  })
  // The rebuild would end the background work, so the held connection takes the message at once.
  await vi.waitFor(() => expect(f.sent).toHaveLength(2))
  // A message queued behind it runs on the same held connection.
  await agentChatContextProvider.prepareAgentSessionDispatch(
    subscriber,
    {
      topicId: 'agent-session:root',
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'Queued' }],
      followUp: true
    },
    {}
  )
  await f.project('followup', 'Answered on the launch model')
  await f.emit({ type: 'turn-complete' })
  await finishFollowup()

  const reply = messages.getSessionMessage('root', replyId)
  expect(texts(reply.id)).toEqual(['Answered on the launch model'])
  expect(reply).toMatchObject({ status: 'success', modelId: 'test::model', messageSnapshot: { model: snapshot.model } })
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  expect(messages.getSessionMessage('root', f.starts[0].request.messageId!)).toMatchObject({
    modelId: 'test::model',
    messageSnapshot: { model: snapshot.model }
  })
  expect(f.failures).toEqual([])
})

it('archives a session with a running background task by stopping the task before closing', async () => {
  const f = await fixture()
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Delegated review', ['spawn-a'])
  await f.emit({ type: 'background-tasks', tasks: [{ id: 'task-a', type: 'agent', description: 'Review' }] })
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'turn-complete' })
  await finish()
  MockApplicationUtils.setService('AgentSessionRuntimeService', f.service)
  MockApplicationUtils.setService('AgentSessionDeliveryService', { kick: () => {} })
  MockApplicationUtils.setService('ClaudeCodeWarmQueryManager', { close: async () => {} })
  const streams = application.get('AiStreamManager')
  MockApplicationUtils.setService('AiStreamManager', {
    ...streams,
    withDispatchLock: (_topicId: string, operation: () => Promise<unknown>) => operation(),
    hasUnsettledTopicWork: () => false
  })

  await expect(new AgentLifecycleService().archiveSessions(['root'])).resolves.toEqual({ deletedIds: ['root'] })

  expect(f.teardown).toEqual(['stop task-a', 'close'])
  expect(f.service.inspect('root')).toBeUndefined()
  expect(
    dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'root')).get()?.deletedAt
  ).not.toBeNull()
})

it('opens the editor while a background task runs, and edits or reassigns only after the work is stopped', async () => {
  const f = await fixture()
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Delegated review', ['spawn-a'])
  await f.emit({ type: 'background-tasks', tasks: [{ id: 'task-a', type: 'agent', description: 'Review' }] })
  await f.emit({ type: 'background-work-state', active: true })
  MockApplicationUtils.setService('ClaudeCodeWarmQueryManager', { close: async () => {} })
  // Stopping must not close the connection under a running turn.
  await expect(f.service.stopBackgroundWork('root')).rejects.toMatchObject({ reason: 'busy' })
  expect(f.teardown).toEqual([])
  await f.emit({ type: 'turn-complete' })
  await finish()
  dbh.db
    .insert(agentTable)
    .values({ id: 'other', type: 'pi-durable', name: 'Other', instructions: '', model: 'test::model', orderKey: 'a1' })
    .run()
  vi.spyOn(application, 'isReady').mockReturnValue(true)
  MockApplicationUtils.setService('AgentSessionRuntimeService', f.service)
  const lifecycle = new AgentLifecycleService()
  const driver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')!
  runtimeDriverRegistry.register({ ...driver, isForkCheckpoint: () => true, fork: async () => ({}) as never })

  const draft = await f.service.getEditTarget('root', f.user.id)
  expect(draft).toMatchObject({ messageId: f.user.id })
  expect(() => f.service.assertSessionEditable('root')).toThrow(expect.objectContaining({ reason: 'busy' }))
  await expect(lifecycle.reassignSession('root', { agentId: 'other' })).rejects.toMatchObject({
    code: 'RESOURCE_LOCKED'
  })
  // A history change the editor did not see still rejects the edit, before any task is stopped.
  await expect(
    f.service.stopBackgroundWorkForEdit('root', { messageId: f.user.id, version: 'stale' })
  ).rejects.toMatchObject({ reason: 'history_changed' })
  expect(f.teardown).toEqual([])

  await f.service.stopBackgroundWorkForEdit('root', draft)

  expect(f.teardown).toEqual(['stop task-a', 'close'])
  expect(() => f.service.assertSessionEditable('root')).not.toThrow()
  await expect(lifecycle.reassignSession('root', { agentId: 'other' })).resolves.toMatchObject({ agentId: 'other' })
})

it('keeps a background task running after its launching row is deleted and opens its result at the bottom', async () => {
  const f = await fixture()
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Delegated review', ['spawn'])
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'turn-complete' })
  await finish()
  messages.deleteSessionMessage('root', f.replyB.id)

  await f.emit({
    type: 'background-task-event',
    data: { event: 'notification', taskId: 'task', toolUseId: 'spawn', status: 'completed', isBackgrounded: true }
  })
  await f.emit({
    type: 'autonomous-turn-state',
    state: 'started',
    origin: { kind: 'background-work' },
    sourceToolCallIds: ['spawn']
  })
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  const finishWake = f.open(f.starts[0])
  await f.project('summary', 'Review finished')
  await f.emit({ type: 'turn-complete' })
  await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
  await finishWake()
  const wake = f.starts[0].request.messageId!
  expect(assistantRows().map((row) => [row.id, row.parentId])).toEqual([[wake, f.user.id]])
  expect(texts(wake)).toEqual(['Review finished'])
  expect(f.failures).toEqual([])
})

// A headless background wake never creates a second product reply, even when native provenance is incomplete.
it.each([undefined, ['previous-call'], ['current-call', 'previous-call']])(
  'keeps a notification with sources %j in the existing admitted headless reply',
  async (sourceToolCallIds) => {
    const f = await fixture({ headless: true })
    const finish = f.openB()
    await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
    await f.project('current-launch', 'CURRENT_LAUNCH', ['current-call'])
    await f.emit({ type: 'background-results', result: { status: 'confirmed', value: ['current-call'] } })
    await f.emit({ type: 'turn-complete' })
    await f.emit({
      type: 'autonomous-turn-state',
      state: 'started',
      origin: { kind: 'background-work' },
      sourceToolCallIds
    })
    await f.project('notification-summary', 'NOTIFICATION_SUMMARY')
    await f.emit({ type: 'background-results', result: { status: 'confirmed', value: [] } })
    await f.emit({ type: 'turn-complete' })
    await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
    await finish()
    expect(
      messages
        .getSessionMessage('root', f.replyB.id)
        .data.parts?.filter((part) => part.type === 'text')
        .map((part) => part.text)
    ).toEqual(['CURRENT_LAUNCH', 'NOTIFICATION_SUMMARY'])
    expect(
      dbh.db
        .select()
        .from(agentSessionMessageTable)
        .all()
        .filter((row) => row.role === 'assistant')
        .map((row) => row.id)
    ).toEqual([f.replyB.id])
    expect(f.starts).toEqual([])
    expect(f.sent).toEqual([f.user.id])
    expect(f.service.isSessionBusy('root')).toBe(false)
  }
)

// A failed autonomous placeholder must neither discard its facts nor lend them to the waiting user.
it.each([
  ['before-failure', false],
  ['after-failure', false],
  ['before-failure', true],
  ['after-failure', true]
] as const)(
  'retains content and usage arriving %s until the autonomous reply drains (admitted: %s)',
  async (arrival, admitted) => {
    const f = await fixture({ headless: true })
    if (admitted) {
      f.openB()
      await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
    }
    await f.emit({ type: 'autonomous-turn-state', state: 'started', origin: { kind: 'goal-round', round: 1 } })
    const facts = async () => {
      await f.project('native-A', 'AUTONOMOUS_A_ONLY')
      f.record('response-A')
      await f.emit({ type: 'response-start', responseId: 'response-A' })
    }
    if (arrival === 'before-failure') await facts()
    failReplyWrites()
    f.suspended.resolve()
    await vi.waitFor(() => expect(f.failures).toHaveLength(1))
    if (arrival === 'after-failure') await facts()
    expect(f.starts).toHaveLength(0)
    expect(f.sent).toEqual(admitted ? [f.user.id] : [])
    expect(
      dbh.db.select().from(aiUsageRecordTable).where(eq(aiUsageRecordTable.requestId, 'response-A')).get()
    ).toMatchObject({ messageId: null, totalTokens: 120 })
    dbh.sqlite.exec('DROP TRIGGER fail_reply')
    await f.emit({ type: 'turn-complete' })
    expect(f.starts).toHaveLength(0)
    await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
    await vi.waitFor(() => expect(f.starts).toHaveLength(1))
    const replyA = f.starts[0].request.messageId!
    expect(replyA).not.toBe(f.replyB.id)
    await f.open(f.starts[0])()
    await vi.waitFor(() => expect(f.starts).toHaveLength(2))
    expect(f.starts[1].request.messageId).toBe(f.replyB.id)
    expect(f.service.getInteractionState('root').currentTurn).toBe('headless')
    expect(messages.getSessionMessage('root', replyA).messageSnapshot).toEqual(snapshot)
    expect(messages.getSessionMessage('root', f.replyB.id).messageSnapshot).toEqual(snapshot)
    const finishB = f.open(f.starts[1])
    await f.project('native-B', 'USER_B_ONLY')
    await f.emit({ type: 'turn-complete' })
    await finishB()
    expect(JSON.stringify(messages.getSessionMessage('root', replyA).data.parts)).toContain('AUTONOMOUS_A_ONLY')
    expect(messages.getSessionMessage('root', replyA).status).toBe('error')
    expect(JSON.stringify(messages.getSessionMessage('root', f.replyB.id).data.parts)).not.toContain(
      'AUTONOMOUS_A_ONLY'
    )
    expect(JSON.stringify(messages.getSessionMessage('root', f.replyB.id).data.parts)).toContain('USER_B_ONLY')
    expect(
      dbh.db.select().from(aiUsageRecordTable).where(eq(aiUsageRecordTable.requestId, 'response-A')).get()
    ).toMatchObject({ messageId: replyA, totalTokens: 120 })
    expect(f.sent).toEqual([f.user.id])
  }
)

it('keeps ordinary content and usage attached to the original reply', async () => {
  const f = await fixture()
  const finish = f.openB()
  f.record('response-B')
  await f.emit({ type: 'response-start', responseId: 'response-B' })
  await f.project('native-B', 'USER_B_ONLY')
  await f.emit({ type: 'turn-complete' })
  await finish()
  expect(JSON.stringify(messages.getSessionMessage('root', f.replyB.id).data.parts)).toContain('USER_B_ONLY')
  expect(
    dbh.db.select().from(aiUsageRecordTable).where(eq(aiUsageRecordTable.requestId, 'response-B')).get()
  ).toMatchObject({ messageId: f.replyB.id, totalTokens: 120 })
})

it.each([false, true])(
  'persists compaction-only replies when completion precedes stream opening: %s',
  async (early) => {
    const f = await fixture()
    const anchor = {
      status: 'done' as const,
      phase: 'agent-session' as const,
      trigger: 'manual' as const,
      completedAt: '2026-11-06T00:00:00.000Z'
    }
    let finish = early ? undefined : f.openB()
    await f.emit({ type: 'compaction-start', trigger: 'manual' })
    await f.emit({ type: 'compaction-complete', anchor })
    finish ??= f.openB()
    await f.emit({ type: 'turn-complete' })
    await finish()
    expect(messages.getSessionMessage('root', f.replyB.id)).toMatchObject({
      status: 'success',
      data: { parts: [{ type: 'data-compaction-anchor', data: anchor }] }
    })
  }
)

it('waits for final observations before close persists a failed reply, and retries a failed close', async () => {
  const f = await fixture()
  await f.emit({ type: 'autonomous-turn-state', state: 'started', origin: { kind: 'goal-round', round: 1 } })
  failReplyWrites()
  f.suspended.resolve()
  await vi.waitFor(() => expect(f.failures).toHaveLength(1))
  f.blockClose()
  let closed = false
  const closing = f.service.closeSession('root').then(() => {
    closed = true
  })
  await f.project('native-A', 'FINAL_A_ONLY')
  expect(closed).toBe(false)
  f.closeGate.resolve()
  await closing
  expect(f.service.isSessionBusy('root')).toBe(true)
  const hold = f.service.pause('backup')
  await expect(f.service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: ['root'] })
  dbh.sqlite.exec('DROP TRIGGER fail_reply')
  await f.service.closeSession('root')
  await expect(f.service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: [] })
  hold.dispose()
  const replies = attachAgentSessionMessagePartsTx(
    dbh.db,
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.role, 'assistant')).all()
  )
  const a = replies.find((row) => row.id !== f.replyB.id)
  expect(a?.data.parts).toEqual([{ type: 'text', text: 'FINAL_A_ONLY', state: 'done' }])
  expect(JSON.stringify(replies.find((row) => row.id === f.replyB.id)?.data.parts)).not.toContain('FINAL_A_ONLY')
  expect(contexts.context(f.context.id).projectionState?.root?.sources['native-A']?.messageId).toBe(a?.id)
})

// A same-execution steer must not need a new assistant insert or reattach to deliver approval.
it('keeps steer output, early approval and usage on the original run without preparing another reply', async () => {
  const f = await fixture({ redirect: true })
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('native-B', 'BEFORE_STEER')
  const steer = messages.saveMessage({
    sessionId: 'root',
    message: {
      role: 'user',
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Steer S' }] }
    }
  })
  failReplyWrites()
  f.service.enqueueUserMessage('root', steer, { messageSnapshot: { ...snapshot, name: 'Edited' } })
  await f.emit({ type: 'steer-boundary', inputIds: [steer.id] })
  await f.emit({ type: 'tool-input-available', toolCallId: 's-tool', toolName: 'Bash', input: { command: 'pwd' } })
  await f.emit({
    type: 'tool-approval-request',
    request: {
      toolCallId: 's-tool',
      approvalId: 's-approval',
      toolName: 'Bash',
      input: { command: 'pwd' },
      presentation: 'stream'
    }
  })
  f.record('response-S')
  await f.emit({ type: 'response-start', responseId: 'response-S' })
  await f.project('native-S', 'AFTER_STEER')
  expect(messages.replyTo('root', steer.id)?.id).toBe(f.replyB.id)
  expect(f.failures).toEqual([])
  await f.emit({ type: 'turn-complete' })
  await finish()
  const saved = messages.getSessionMessage('root', f.replyB.id)
  expect(saved.status).toBe('success')
  expect(saved.messageSnapshot).toEqual(snapshot)
  expect(saved.data.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'AFTER_STEER' }))
  expect(saved.data.parts).toContainEqual(expect.objectContaining({ toolCallId: 's-tool' }))
  expect(contexts.context(f.context.id).projectionState?.root?.sources['native-S']?.messageId).toBe(f.replyB.id)
  expect(
    dbh.db.select().from(aiUsageRecordTable).where(eq(aiUsageRecordTable.requestId, 'response-S')).get()
  ).toMatchObject({ messageId: f.replyB.id, totalTokens: 120 })
  expect(
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.role, 'assistant')).all()
  ).toHaveLength(1)
  expect(f.starts).toEqual([])
})

it('keeps queued input unwritten through nested pause holds, then sends it once with its frozen author', async () => {
  const f = await fixture()
  const finishB = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  const user = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Follow-up' }] } }
  })
  f.service.enqueueUserMessage('root', user, { messageSnapshot: snapshot })
  const first = f.service.pause('first')
  const last = f.service.pause('backup')
  await f.emit({ type: 'turn-complete' })
  await finishB()
  await expect(f.service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: [] })
  expect(f.starts).toHaveLength(0)
  expect(
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.role, 'assistant')).all()
  ).toHaveLength(1)
  expect(f.service.isSessionBusy('root')).toBe(true)
  first.dispose()
  first.dispose()
  await Promise.resolve()
  expect(f.starts).toHaveLength(0)
  const observed = new Map<string, string>()
  MockApplicationUtils.setService('WindowManager', {
    broadcast(channel: IpcChannel, effects: DataApiDataChangeEffect[]) {
      if (channel !== IpcChannel.DataApi_DataChanged) return
      if (
        effects.some(
          (effect) =>
            effect.endpoint === '/agent-sessions/:sessionId/messages' &&
            effect.kind === 'membership' &&
            effect.routeParams?.sessionId === 'root'
        )
      ) {
        for (const row of messages.listSessionMessages('root', { deferToolOutputs: true }).items)
          observed.set(row.id, row.status)
      }
    }
  })
  last.dispose()
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  const reply = f.starts[0].request.messageId!
  expect(observed.get(reply)).toBe('pending')
  expect(messages.getSessionMessage('root', reply).messageSnapshot).toEqual(snapshot)
  expect(
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, reply)).get()?.parentId
  ).toBe(user.id)
  const finish = f.open(f.starts[0])
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id, user.id]))
  await f.project('native-follow-up', 'FOLLOW_UP_ONLY')
  await f.emit({ type: 'turn-complete' })
  await finish()
  expect(messages.getSessionMessage('root', reply).status).toBe('success')
  expect(f.service.isSessionBusy('root')).toBe(false)
})

it('terminalizes a queued placeholder when preparation fails before native submission', async () => {
  const f = await fixture()
  const finishB = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  const user = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Follow-up' }] } }
  })
  f.service.enqueueUserMessage('root', user, { messageSnapshot: snapshot })
  f.blockTrace()
  await f.emit({ type: 'turn-complete' })
  await finishB()
  await f.traceEntered
  const reply = dbh.db
    .select()
    .from(agentSessionMessageTable)
    .where(eq(agentSessionMessageTable.role, 'assistant'))
    .all()
    .find((row) => row.id !== f.replyB.id)!
  expect(reply.status).toBe('pending')
  f.traceGate.reject(new Error('Trace setup failed'))
  await vi.waitFor(() => expect(f.failures).toHaveLength(1))
  await expect(f.service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: [] })
  expect(messages.getSessionMessage('root', reply.id).status).toBe('error')
  expect(messages.getSessionMessage('root', user.id).data.parts).toEqual([{ type: 'text', text: 'Follow-up' }])
  expect(f.sent).toEqual([f.user.id])
  expect(f.starts).toHaveLength(0)
  expect(f.service.isSessionBusy('root')).toBe(false)
})

it('suppresses an autonomous reply before writing its placeholder and drops the suppressed launch on close', async () => {
  const f = await fixture()
  const hold = f.service.pause('backup')
  await f.emit({ type: 'autonomous-turn-state', state: 'started', origin: { kind: 'goal-round', round: 1 } })
  f.suspended.resolve()
  await expect(f.service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: [] })
  expect(f.starts).toHaveLength(0)
  expect(
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.role, 'assistant')).all()
  ).toHaveLength(1)
  await f.project('native-A', 'CLOSED_DURING_PAUSE')
  await f.service.closeSession('root')
  hold.dispose()
  await Promise.resolve()
  expect(f.starts).toHaveLength(0)
  expect(f.sent).toEqual([])
  expect(f.service.hasBusySessions()).toBe(false)
  const replies = attachAgentSessionMessagePartsTx(
    dbh.db,
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.role, 'assistant')).all()
  )
  expect(replies.some((row) => JSON.stringify(row.data.parts).includes('CLOSED_DURING_PAUSE'))).toBe(true)
})

it('reports a blocked preparation as a straggler without aborting it, and fences its completion after close', async () => {
  const f = await fixture()
  f.blockTrace()
  await f.emit({ type: 'autonomous-turn-state', state: 'started', origin: { kind: 'goal-round', round: 1 } })
  f.suspended.resolve()
  await f.traceEntered
  const hold = f.service.pause('backup')
  await expect(f.service.drainInFlight({ timeoutMs: 20 })).resolves.toEqual({ stragglerIds: ['root'] })
  expect(f.service.isSessionBusy('root')).toBe(true)
  await f.service.closeSession('root')
  expect(
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.status, 'pending')).all()
  ).toEqual([])
  f.traceGate.resolve()
  await expect(f.service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: [] })
  hold.dispose()
  expect(f.starts).toHaveLength(0)
  expect(f.sent).toEqual([])
})

it('closes a reserved user reply before its stream opens without admitting the input', async () => {
  const f = await fixture()
  f.blockClose()
  const closing = f.service.closeSession('root')
  expect(() => f.openB()).toThrow('No active agent runtime turn')
  f.closeGate.resolve()
  await closing
  expect(messages.getSessionMessage('root', f.replyB.id).status).toBe('paused')
  expect(f.sent).toEqual([])
  expect(f.service.hasBusySessions()).toBe(false)
})

it('waits for both final native observations and blocked stream persistence before completing close', async () => {
  const f = await fixture()
  f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  f.blockClose()
  f.blockPersistence()
  const hold = f.service.pause('backup')
  let closed = false
  const closing = f.service.closeSession('root').then(() => {
    closed = true
  })
  await f.persistenceEntered
  await f.project('native-final', 'FINAL_OBSERVED_BODY')
  f.closeGate.resolve()
  await expect(f.service.drainInFlight({ timeoutMs: 20 })).resolves.toEqual({ stragglerIds: ['root'] })
  expect(closed).toBe(false)
  expect(f.service.hasBusySessions()).toBe(true)
  f.persistenceGate.resolve()
  await closing
  await expect(f.service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: [] })
  expect(messages.getSessionMessage('root', f.replyB.id).data.parts).toEqual([
    { type: 'text', text: 'FINAL_OBSERVED_BODY', state: 'done' }
  ])
  expect(contexts.context(f.context.id).projectionState?.root?.sources['native-final']?.messageId).toBe(f.replyB.id)
  expect(f.service.hasBusySessions()).toBe(false)
  hold.dispose()
})

it('retains a failed terminal write for retry and reports it to backup without resending input', async () => {
  const f = await fixture()
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('native-B', 'RECOVERABLE_FINAL_BODY')
  dbh.sqlite.exec(
    "CREATE TRIGGER fail_reply BEFORE UPDATE ON agent_session_message WHEN NEW.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'terminal write rejected'); END"
  )
  const rejected = expect(finish()).rejects.toThrow('Terminal persistence failed')
  await f.emit({ type: 'turn-complete' })
  await rejected
  const hold = f.service.pause('backup')
  await expect(f.service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: ['root'] })
  expect(f.service.isSessionBusy('root')).toBe(true)
  dbh.sqlite.exec('DROP TRIGGER fail_reply')
  await f.service.closeSession('root')
  await expect(f.service.drainInFlight({ timeoutMs: 100 })).resolves.toEqual({ stragglerIds: [] })
  expect(messages.getSessionMessage('root', f.replyB.id)).toMatchObject({
    status: 'error',
    data: { parts: [{ type: 'text', text: 'RECOVERABLE_FINAL_BODY', state: 'done' }] }
  })
  expect(f.sent).toEqual([f.user.id])
  hold.dispose()
})

it.each([false, true])(
  'retains a predecessor still persisting when autonomous work starts (write fails: %s)',
  async (fail) => {
    const f = await fixture()
    const finishB = f.openB()
    await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
    await f.project('native-B', 'PREDECESSOR_BODY')
    f.blockPersistence()
    const result = fail ? expect(finishB()).rejects.toThrow('Terminal persistence failed') : finishB()
    await f.emit({ type: 'turn-complete' })
    await f.persistenceEntered
    await f.emit({ type: 'autonomous-turn-state', state: 'started', origin: { kind: 'goal-round', round: 1 } })
    await f.project('native-A', 'AUTONOMOUS_BODY')
    expect(f.starts).toHaveLength(0)
    if (fail)
      dbh.sqlite.exec(
        "CREATE TRIGGER fail_reply BEFORE UPDATE ON agent_session_message WHEN NEW.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'terminal write rejected'); END"
      )
    f.persistenceGate.resolve()
    await result
    await f.emit({ type: 'turn-complete' })
    await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
    if (fail) {
      expect(f.starts).toHaveLength(0)
      dbh.sqlite.exec('DROP TRIGGER fail_reply')
      await f.service.closeSession('root')
    } else {
      await vi.waitFor(() => expect(f.starts).toHaveLength(1))
      await f.open(f.starts[0])()
      expect(f.starts).toHaveLength(1)
    }
    expect(messages.getSessionMessage('root', f.replyB.id).data.parts).toEqual([
      { type: 'text', text: 'PREDECESSOR_BODY', state: 'done' }
    ])
    const a = attachAgentSessionMessagePartsTx(dbh.db, dbh.db.select().from(agentSessionMessageTable).all()).find(
      (row) => row.role === 'assistant' && row.id !== f.replyB.id
    )
    expect(a?.data.parts).toEqual([{ type: 'text', text: 'AUTONOMOUS_BODY', state: 'done' }])
    expect(f.sent).toEqual([f.user.id])
    expect(f.service.isSessionBusy('root')).toBe(false)
  }
)

it('restores a reply from its bound input before any projection checkpoint exists', async () => {
  const f = await fixture({ recovery: true })
  dbh.db
    .update(agentSessionMessageTable)
    .set({ inputContextId: f.context.id })
    .where(eq(agentSessionMessageTable.id, f.user.id))
    .run()
  dbh.db
    .update(agentSessionMessageTable)
    .set({ parentId: f.user.id })
    .where(eq(agentSessionMessageTable.id, f.replyB.id))
    .run()
  await f.emit({
    type: 'autonomous-turn-state',
    state: 'started',
    origin: { kind: 'background-work' },
    recoveredInputId: f.user.id
  })
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  const finish = f.open(f.starts[0])
  await f.project('recovered-native-answer', 'RECOVERED_OUTPUT')
  await f.emit({ type: 'turn-complete' })
  await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
  await finish()
  expect(messages.getSessionMessage('root', f.replyB.id).data.parts).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'RECOVERED_OUTPUT' })])
  )
  // The recovered reply answers its own input, so it is not a background result.
  expect(messages.getSessionMessage('root', f.replyB.id).data.turnOrigin).toBeUndefined()
  expect(f.sent).toEqual([])
  expect(f.service.isSessionBusy('root')).toBe(false)
  const nextUser = messages.saveMessage({
    sessionId: 'root',
    parentId: f.replyB.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'continue' }] } }
  })
  const nextReply = messages.saveMessage({
    sessionId: 'root',
    parentId: nextUser.id,
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const next = f.service.beginTurn({
    sessionId: 'root',
    topicId: 'agent-session:root',
    agentId: 'agent',
    agentType: 'pi-durable',
    modelId: 'test::model',
    assistantMessageId: nextReply.id,
    traceId: 'a'.repeat(32),
    userMessage: nextUser,
    messageSnapshot: snapshot
  })
  const finishNext = f.open({
    request: {
      conversation: { id: 'root', topicId: 'agent-session:root' },
      trigger: 'submit-message',
      messageId: nextReply.id,
      runtime: { kind: 'agent-session', sessionId: 'root', turnId: next.turnId }
    },
    abortController: next.abortController,
    listeners: next.listeners
  })
  await vi.waitFor(() => expect(f.sent).toEqual([nextUser.id]))
  await f.project('next-answer', 'NEXT_OUTPUT')
  await f.emit({ type: 'turn-complete' })
  await finishNext()
  expect(messages.getSessionMessage('root', nextReply.id).data.parts).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: 'text', text: 'NEXT_OUTPUT' })])
  )
})

it('opens a distinct Run for an accepted input placed after native completion without resending it', async () => {
  const f = await fixture({ redirect: true })
  const firstDone = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  const next = messages.saveMessage({
    sessionId: 'root',
    parentId: f.replyB.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Next request' }] } }
  })
  f.service.enqueueUserMessage('root', next)
  await f.emit({ type: 'turn-complete' })
  await firstDone()
  const nextAnchor = { checkpoint: { runtime: 'pi-durable', runtimeSessionId: 'original', leafId: 'answer-B' } }
  await f.emit({ type: 'run-checkpoint', contextId: f.context.id, inputId: next.id, forkAnchor: nextAnchor })
  await f.emit({ type: 'run-started', inputIds: [next.id] })
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  const nextRunId = f.starts[0].request.messageId!
  expect(nextRunId).not.toBe(f.replyB.id)
  const nextDone = f.open(f.starts[0])
  const anchor = { checkpoint: { runtime: 'pi-durable', runtimeSessionId: 'original', leafId: 'answer-A' } }
  await f.emit({ type: 'run-checkpoint', contextId: 'another-context', inputId: f.user.id, forkAnchor: anchor })
  expect(contexts.readCheckpointTx(dbh.db, f.context.id, f.replyB.id)).toBeUndefined()
  await f.emit({ type: 'run-checkpoint', contextId: f.context.id, inputId: f.user.id, forkAnchor: anchor })
  expect(contexts.readCheckpointTx(dbh.db, f.context.id, f.replyB.id)).toEqual(anchor)
  expect(contexts.readCheckpointTx(dbh.db, f.context.id, nextRunId)).toBeUndefined()
  await f.project('next-answer', 'Next answer')
  await f.emit({ type: 'turn-complete' })
  await nextDone()
  expect(messages.replyTo('root', next.id)?.id).toBe(nextRunId)
  expect(messages.getSessionMessage('root', nextRunId)).toMatchObject({
    status: 'success',
    data: { parts: [{ type: 'text', text: 'Next answer', state: 'done' }] }
  })
  expect(contexts.readCheckpointTx(dbh.db, f.context.id, nextRunId)).toEqual(nextAnchor)
  expect(f.sent).toEqual([f.user.id])
})

// A precise native answer position must survive the later session-wide completion head.
it('saves an active Run checkpoint without terminating its stream or replacing it with the idle head', async () => {
  const f = await fixture()
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  const anchor = { checkpoint: { runtime: 'pi-durable', runtimeSessionId: 'original', leafId: 'exact-answer' } }
  const metadataWrite = vi.spyOn(messages, 'saveRunCheckpoint').mockImplementationOnce(() => {
    throw new Error('Metadata write unavailable')
  })
  onTestFinished(() => metadataWrite.mockRestore())
  await f.emit({ type: 'run-checkpoint', contextId: f.context.id, inputId: f.user.id, forkAnchor: anchor })
  expect(messages.getSessionMessage('root', f.replyB.id).status).toBe('pending')
  await f.project('answer', 'Final body')
  await f.emit({
    type: 'turn-complete',
    forkAnchor: { checkpoint: { runtime: 'pi-durable', leafId: 'later-idle-head' } }
  })
  await finish()
  const row = dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, f.replyB.id)).get()!
  expect(row.status).toBe('success')
  expect(contexts.readCheckpointTx(dbh.db, f.context.id, f.replyB.id)).toEqual(anchor)
})
