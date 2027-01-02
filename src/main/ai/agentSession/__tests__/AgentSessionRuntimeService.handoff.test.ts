import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { callKeyOf } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { attachAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { providerService } from '@data/services/ProviderService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { prepareDurableBranch, reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeCommand, AgentRuntimeConnectInput, AgentRuntimeEvent } from '@main/ai/runtime/types'
import type { StartRuntimeTurnInput } from '@main/ai/streamManager/AiStreamManager'
import { pipeMessageStream } from '@main/ai/streamManager/pipeMessageStream'
import { createPiInteractionPorts } from '@main/ai/toolApproval/piToolGate'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
import { BaseService } from '@main/core/lifecycle/BaseService'
import type * as ShellEnv from '@main/utils/shellEnv'
import { getShellEnv } from '@main/utils/shellEnv'
import {
  AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY,
  AGENT_SESSION_TASK_EVENTS_CACHE_KEY
} from '@shared/ai/agentSessionBackgroundTasks'
import { AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY } from '@shared/ai/agentSessionContextUsage'
import { AGENT_SESSION_COST_CACHE_KEY } from '@shared/ai/agentSessionCost'
import { AGENT_SESSION_FOLLOWUPS_CACHE_KEY } from '@shared/ai/agentSessionFollowups'
import { AGENT_SESSION_GOAL_CACHE_KEY } from '@shared/ai/agentSessionGoal'
import { AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY } from '@shared/ai/agentSessionRuntimeControls'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { DataApiDataChangeEffect } from '@shared/data/api/types'
import type { MessageSnapshot } from '@shared/data/types/message'
import { getContextHandoffPart } from '@shared/data/types/uiParts'
import { IpcChannel } from '@shared/IpcChannel'
import { AsyncEventQueue } from '@shared/utils/async'

import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { planSessionTransition, resolveBranchContextAllocationTx } from '../threadOwnership'

vi.mock('@main/utils/shellEnv', async (importOriginal) => {
  const actual = await importOriginal<typeof ShellEnv>()
  return {
    ...actual,
    getShellEnv: vi.fn(actual.getShellEnv)
  }
})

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
  const steered: string[] = []
  const stoppedTasks: string[] = []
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
    resolveToolApproval: vi.fn(),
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
      stopTask: async (taskId) => {
        stoppedTasks.push(taskId)
        return true
      },
      ...(opts.redirect && {
        threadInput: {
          steer: {
            whenIdle: 'reject',
            submit: async ({ inputId }) => {
              steered.push(inputId)
              return { status: 'acknowledged', inputId, facts: ['accepted', 'queued'] }
            }
          }
        }
      }),
      refreshTraceContext: async () => {
        if (blockTrace) {
          traceEntered.resolve()
          await traceGate.promise
        }
      },
      close: async () => {
        if (blockClose) await closeGate.promise
        queue.close()
      },
      reconcile: async () => 'current',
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
    steered,
    stoppedTasks,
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
  expect(finalMessage?.parts).toContainEqual(report)
  expect(messages.getSessionMessage('root', f.replyB.id).data.parts).toContainEqual(report)
  expect(f.sent).toEqual([f.user.id])
})

it.each([false, true])(
  'appends a command notification without resending input or losing earlier charges (persistence blocked: %s)',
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
    expect(f.starts[0].request.messageId).toBe(f.replyB.id)
    expect(
      messages
        .getSessionMessage('root', f.replyB.id)
        .data.parts?.some((part) => part.type === 'text' && part.text === 'Command started')
    ).toBe(true)
    const finishWake = f.open(f.starts[0])
    await f.project('command-summary', 'Command finished')
    expect(
      messages
        .getSessionMessage('root', f.replyB.id)
        .data.parts?.filter((part) => part.type === 'text')
        .map((part) => part.text)
    ).toEqual(['Command started', 'Command finished'])
    await f.emit({ type: 'response-start', responseId: 'command-summary-response' })
    f.record('command-summary-response')
    f.record('command-summary-response')
    await f.emit({ type: 'turn-complete' })
    await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
    await finishWake()
    const rows = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .all()
      .filter((row) => row.role === 'assistant')
    expect(rows.map((row) => row.id)).toEqual([f.replyB.id])
    expect(
      messages
        .getSessionMessage('root', f.replyB.id)
        .data.parts?.filter((part) => part.type === 'text')
        .map((part) => part.text)
    ).toEqual(['Command started', 'Command finished'])
    const charges = dbh.db.select().from(aiUsageRecordTable).all()
    expect(charges.map((row) => row.requestId).sort()).toEqual(['command-launch-response', 'command-summary-response'])
    expect(charges.every((row) => row.messageId === f.replyB.id)).toBe(true)
    expect(messages.getSessionMessage('root', f.replyB.id).messageSnapshot).toEqual(snapshot)
    expect(f.sent).toEqual([f.user.id])
  }
)

it.each(['before-admission', 'after-admission'] as const)(
  'keeps two user replies across a background notification %s without inserting a third reply',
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
    expect(f.starts[0].request.messageId).toBe(boundary === 'before-admission' ? f.replyB.id : reply.id)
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
    const text = (id: string) =>
      messages
        .getSessionMessage('root', id)
        .data.parts?.filter((part) => part.type === 'text')
        .map((part) => part.text)
    expect(text(f.replyB.id)).toEqual(
      boundary === 'before-admission' ? ['FIRST_STARTED', 'BACKGROUND_FINISHED'] : ['FIRST_STARTED']
    )
    expect(text(reply.id)).toEqual(
      boundary === 'after-admission' ? ['SECOND_ANSWER', 'BACKGROUND_FINISHED'] : ['SECOND_ANSWER']
    )
    expect(
      dbh.db
        .select()
        .from(agentSessionMessageTable)
        .all()
        .filter((row) => row.role === 'assistant')
    ).toHaveLength(2)
    expect(dbh.db.select().from(agentSessionTable).get()?.activeNodeId).toBe(reply.id)
    expect(f.sent).toEqual([f.user.id, user.id])
    expect(f.service.isSessionBusy('root')).toBe(false)
  }
)

// Interactive replies settle on foreground completion so users can keep chatting while background subagents run.
it('settles interactive reply with running background subagent, allows normal send and steer, and writes back cleanly', async () => {
  const f = await fixture({ redirect: true })
  const finishFirst = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Delegated deployment', ['spawn-a'])
  await f.emit({ type: 'response-start', responseId: 'launch-response' })
  f.record('launch-response')
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'background-results', result: { status: 'confirmed', value: ['spawn-a'] } })
  await f.emit({ type: 'turn-complete' })
  await finishFirst()

  expect(f.service.getSessionBusyState('root', { scope: 'foreground' })).toEqual({ busy: false })
  expect(f.service.isSessionBusy('root')).toBe(false)
  for (const scope of ['runtime', 'idle', 'archive'] as const) {
    expect(f.service.getSessionBusyState('root', { scope })).toEqual({ busy: true, reason: 'background_work' })
  }

  const user2 = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Check status' }] } }
  })
  const reply2 = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'assistant', status: 'pending', data: { parts: [] }, messageSnapshot: snapshot }
  })
  const handle2 = f.service.beginTurn({
    sessionId: 'root',
    topicId: 'agent-session:root',
    agentId: 'agent',
    agentType: 'pi-durable',
    modelId: 'test::model',
    assistantMessageId: reply2.id,
    userMessage: user2,
    messageSnapshot: snapshot
  })
  const finishSecond = f.open({
    request: {
      conversation: { id: 'root', topicId: 'agent-session:root' },
      trigger: 'submit-message',
      messageId: reply2.id,
      runtime: { kind: 'agent-session', sessionId: 'root', turnId: handle2.turnId }
    },
    abortController: handle2.abortController,
    listeners: handle2.listeners
  })
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id, user2.id]))
  expect(f.service.getSessionBusyState('root', { scope: 'foreground' })).toEqual({
    busy: true,
    reason: 'foreground_busy'
  })

  const steerUser = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Also check logs' }] } }
  })
  f.service.enqueueUserMessage('root', steerUser, { followUp: false })
  await vi.waitFor(() => expect(f.steered).toEqual([steerUser.id]))

  await f.project('second-answer', 'Still deploying')
  await f.emit({ type: 'response-start', responseId: 'second-response' })
  f.record('second-response')
  await f.emit({ type: 'turn-complete' })
  await finishSecond()

  expect(f.service.getSessionBusyState('root', { scope: 'foreground' })).toEqual({ busy: false })
  expect(f.service.getSessionBusyState('root', { scope: 'runtime' })).toEqual({
    busy: true,
    reason: 'background_work'
  })

  await f.emit({
    type: 'autonomous-turn-state',
    state: 'started',
    origin: { kind: 'background-work' },
    sourceToolCallIds: ['spawn-a']
  })
  await vi.waitFor(() => expect(f.starts).toHaveLength(1))
  expect(f.starts[0].request.messageId).toBe(reply2.id)
  const finishWake = f.open(f.starts[0])
  await f.project('deploy-done', 'Deployment finished')
  await f.emit({ type: 'response-start', responseId: 'deploy-summary-response' })
  f.record('deploy-summary-response')
  f.record('deploy-summary-response')
  await f.emit({ type: 'turn-complete' })
  await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
  await f.emit({ type: 'background-results', result: { status: 'confirmed', value: [] } })
  await f.emit({ type: 'background-work-state', active: false })
  await finishWake()

  const text = (id: string) =>
    messages
      .getSessionMessage('root', id)
      .data.parts?.filter((part) => part.type === 'text')
      .map((part) => part.text)
  expect(text(f.replyB.id)).toEqual(['Delegated deployment'])
  expect(text(reply2.id)).toEqual(['Still deploying', 'Deployment finished'])
  expect(
    dbh.db
      .select()
      .from(agentSessionMessageTable)
      .all()
      .filter((row) => row.role === 'assistant')
      .map((row) => row.id)
      .sort()
  ).toEqual([f.replyB.id, reply2.id].sort())
  const charges = dbh.db.select().from(aiUsageRecordTable).all()
  expect(charges.map((row) => row.requestId).sort()).toEqual([
    'deploy-summary-response',
    'launch-response',
    'second-response'
  ])
  expect(f.sent).toEqual([f.user.id, user2.id])
  for (const scope of ['foreground', 'runtime', 'idle', 'archive'] as const) {
    expect(f.service.getSessionBusyState('root', { scope })).toEqual({ busy: false })
  }
})

it('settles interactive reply and writes back staggered background subagents into the original reply', async () => {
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
  expect(f.service.getSessionBusyState('root', { scope: 'runtime' })).toEqual({
    busy: true,
    reason: 'background_work'
  })

  for (const [index, call] of ['spawn-a', 'spawn-b'].entries()) {
    await f.emit({
      type: 'autonomous-turn-state',
      state: 'started',
      origin: { kind: 'background-work' },
      sourceToolCallIds: [call]
    })
    await vi.waitFor(() => expect(f.starts).toHaveLength(index + 1))
    expect(f.starts[index].request.messageId).toBe(f.replyB.id)
    const finishWake = f.open(f.starts[index])
    await f.project(`summary-${index}`, index === 0 ? 'First reviewer finished' : 'Final summary')
    await f.emit({ type: 'response-start', responseId: `summary-response-${index}` })
    f.record(`summary-response-${index}`)
    f.record(`summary-response-${index}`)
    await f.emit({ type: 'turn-complete' })
    await f.emit({ type: 'autonomous-turn-state', state: 'finished' })
    await f.emit({
      type: 'background-results',
      result: { status: 'confirmed', value: index === 0 ? ['spawn-b'] : [] }
    })
    await finishWake()
    if (index === 0) {
      expect(f.service.isSessionBusy('root')).toBe(false)
      expect(f.service.getSessionBusyState('root', { scope: 'runtime' })).toEqual({
        busy: true,
        reason: 'background_work'
      })
    }
  }
  await f.emit({ type: 'background-work-state', active: false })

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
  expect(f.sent).toEqual([f.user.id])
  for (const scope of ['foreground', 'runtime', 'idle', 'archive'] as const) {
    expect(f.service.getSessionBusyState('root', { scope })).toEqual({ busy: false })
  }
})

it('recovers idle/archive readiness and notifies idle listeners when a background subagent is stopped', async () => {
  const f = await fixture()
  const onIdle = vi.fn()
  f.service.onRuntimeIdle(onIdle)
  const finish = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Delegated task', ['spawn-a'])
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'background-results', result: { status: 'confirmed', value: ['spawn-a'] } })
  await f.emit({ type: 'turn-complete' })
  await finish()

  expect(f.service.isSessionBusy('root')).toBe(false)
  expect(f.service.getSessionBusyState('root', { scope: 'idle' })).toEqual({ busy: true, reason: 'background_work' })
  expect(f.service.getSessionBusyState('root', { scope: 'archive' })).toEqual({ busy: true, reason: 'background_work' })
  onIdle.mockClear()

  await expect(f.service.stopBackgroundTask('root', 'task-a')).resolves.toBe(true)
  expect(f.stoppedTasks).toEqual(['task-a'])
  await f.emit({ type: 'background-results', result: { status: 'confirmed', value: [] } })
  await f.emit({ type: 'background-tasks', tasks: [] })
  await f.emit({ type: 'background-work-state', active: false })

  for (const scope of ['foreground', 'runtime', 'idle', 'archive'] as const) {
    expect(f.service.getSessionBusyState('root', { scope })).toEqual({ busy: false })
  }
  expect(onIdle).toHaveBeenCalledWith({ sessionId: 'root' })

  const user2 = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Next turn' }] } }
  })
  const reply2 = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'assistant', status: 'pending', data: { parts: [] }, messageSnapshot: snapshot }
  })
  const handle2 = f.service.beginTurn({
    sessionId: 'root',
    topicId: 'agent-session:root',
    agentId: 'agent',
    agentType: 'pi-durable',
    modelId: 'test::model',
    assistantMessageId: reply2.id,
    userMessage: user2,
    messageSnapshot: snapshot
  })
  f.open({
    request: {
      conversation: { id: 'root', topicId: 'agent-session:root' },
      trigger: 'submit-message',
      messageId: reply2.id,
      runtime: { kind: 'agent-session', sessionId: 'root', turnId: handle2.turnId }
    },
    abortController: handle2.abortController,
    listeners: handle2.listeners
  })
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id, user2.id]))
  await f.service.stopSession('root', 'user-requested')
  expect(f.service.isSessionBusy('root')).toBe(false)
})

function findToolParts(sessionId: string, toolCallId: string) {
  const rows = attachAgentSessionMessagePartsTx(
    dbh.db,
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.sessionId, sessionId)).all()
  )
  return rows.flatMap((row) =>
    (row.data.parts ?? [])
      .filter((part) => 'toolCallId' in part && part.toolCallId === toolCallId)
      .map((part) => ({ messageId: row.id, part }))
  )
}

function allApprovalRequestedParts(sessionId: string) {
  const rows = attachAgentSessionMessagePartsTx(
    dbh.db,
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.sessionId, sessionId)).all()
  )
  return rows.flatMap((row) =>
    (row.data.parts ?? []).filter((part) => 'state' in part && part.state === 'approval-requested')
  )
}

// F3: background child approvals requested while the parent streams must persist independently
// so approving them after foreground settlement updates SQLite instead of stranding the composer.
it('persists and clears a background child approval answered after parent foreground settlement', async () => {
  onTestFinished(() => {
    toolApprovalRegistry.clear('test-reset')
  })
  const f = await fixture()
  const finishParent = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Launching background worker', ['spawn-bg'])
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'background-results', result: { status: 'confirmed', value: ['spawn-bg'] } })
  expect(f.service.getInteractionState('root')).toEqual({ currentTurn: 'interactive', userResponse: 'stream' })

  const emittedRequests: Array<{ approvalId: string; presentation: string; delivered: Promise<void> }> = []
  const rootThread = runtimeId<'thread'>('root')
  const childThread = runtimeId<'thread'>('child-bg')
  const ports = createPiInteractionPorts({
    contextId: f.context.id,
    root: () => rootThread,
    approval: {
      sessionId: 'root',
      workspacePath: '/test',
      agentDataPath: '/test',
      additionalReadOnlyRoots: [],
      getPermissionMode: () => 'default',
      getInteractionState: () => f.service.getInteractionState('root'),
      isDisabled: () => false
    },
    toolCallIdentity: async () => ({ toolCallId: 'bg-write-1', parentToolCallId: 'spawn-bg' }),
    emit: (event) => {
      const delivered = f.emit(event)
      if (event.type === 'tool-approval-request') {
        emittedRequests.push({
          approvalId: event.request.approvalId,
          presentation: event.request.presentation,
          delivered
        })
      }
    }
  })

  const childAbort = new AbortController()
  const authPromise = ports.approvals.authorize(
    {
      thread: childThread,
      key: callKeyOf('bg-call-1'),
      tool: 'bash',
      args: { command: 'rm temp.txt' },
      nested: true,
      parentToolCallId: 'spawn-bg',
      signal: childAbort.signal
    },
    async () => false,
    async (compute) => compute()
  )

  await vi.waitFor(() => expect(toolApprovalRegistry.size()).toBe(1))
  await vi.waitFor(() => expect(emittedRequests).toHaveLength(1))
  await emittedRequests[0].delivered
  const { approvalId, presentation } = emittedRequests[0]
  if (presentation === 'message') {
    await vi.waitFor(() => expect(findToolParts('root', 'bg-write-1')).toHaveLength(1))
  }

  await f.emit({ type: 'turn-complete' })
  await finishParent()
  expect(f.service.getSessionBusyState('root', { scope: 'foreground' })).toEqual({ busy: false })
  expect(f.service.getSessionBusyState('root', { scope: 'runtime' })).toEqual({
    busy: true,
    reason: 'background_work'
  })

  const anchorId = findToolParts('root', 'bg-write-1')[0]?.messageId
  const response = f.service.respondToolApproval(approvalId, { approved: true }, anchorId, 'agent-session:root')
  expect(response).toEqual({ ok: true })
  await expect(authPromise).resolves.toMatchObject({ kind: 'granted' })
  expect(toolApprovalRegistry.size()).toBe(0)
  expect(allApprovalRequestedParts('root')).toHaveLength(0)
  expect(findToolParts('root', 'bg-write-1')).toEqual([
    expect.objectContaining({
      part: expect.objectContaining({
        toolCallId: 'bg-write-1',
        state: 'approval-responded',
        approval: expect.objectContaining({ id: approvalId, approved: true })
      })
    })
  ])
})

it('retires an unanswered background child approval when the child aborts after parent settlement', async () => {
  onTestFinished(() => {
    toolApprovalRegistry.clear('test-reset')
  })
  const f = await fixture()
  // fixture() skips onInit(), so wire the same onAborted listener registered there.
  const abortSub = toolApprovalRegistry.onAborted((aborted) => f.service['retireAbortedApprovalCard'](aborted))
  onTestFinished(() => abortSub.dispose())
  const finishParent = f.openB()
  await vi.waitFor(() => expect(f.sent).toEqual([f.user.id]))
  await f.project('launch', 'Launching background worker', ['spawn-bg'])
  await f.emit({ type: 'background-work-state', active: true })
  await f.emit({ type: 'background-results', result: { status: 'confirmed', value: ['spawn-bg'] } })

  const emittedRequests: Array<{ approvalId: string; presentation: string; delivered: Promise<void> }> = []
  const rootThread = runtimeId<'thread'>('root')
  const childThread = runtimeId<'thread'>('child-bg')
  const ports = createPiInteractionPorts({
    contextId: f.context.id,
    root: () => rootThread,
    approval: {
      sessionId: 'root',
      workspacePath: '/test',
      agentDataPath: '/test',
      additionalReadOnlyRoots: [],
      getPermissionMode: () => 'default',
      getInteractionState: () => f.service.getInteractionState('root'),
      isDisabled: () => false
    },
    toolCallIdentity: async () => ({ toolCallId: 'bg-write-abort', parentToolCallId: 'spawn-bg' }),
    emit: (event) => {
      const delivered = f.emit(event)
      if (event.type === 'tool-approval-request') {
        emittedRequests.push({
          approvalId: event.request.approvalId,
          presentation: event.request.presentation,
          delivered
        })
      }
    }
  })

  const childAbort = new AbortController()
  const authPromise = ports.approvals.authorize(
    {
      thread: childThread,
      key: callKeyOf('bg-call-abort'),
      tool: 'bash',
      args: { command: 'rm temp.txt' },
      nested: true,
      parentToolCallId: 'spawn-bg',
      signal: childAbort.signal
    },
    async () => false,
    async (compute) => compute()
  )

  await vi.waitFor(() => expect(toolApprovalRegistry.size()).toBe(1))
  await vi.waitFor(() => expect(emittedRequests).toHaveLength(1))
  await emittedRequests[0].delivered
  if (emittedRequests[0].presentation === 'message') {
    await vi.waitFor(() => expect(findToolParts('root', 'bg-write-abort')).toHaveLength(1))
  }

  await f.emit({ type: 'turn-complete' })
  await finishParent()

  childAbort.abort()
  await expect(authPromise).rejects.toThrow()
  await vi.waitFor(() => expect(toolApprovalRegistry.size()).toBe(0))
  expect(allApprovalRequestedParts('root')).toHaveLength(0)
  expect(findToolParts('root', 'bg-write-abort')).toEqual([
    expect.objectContaining({
      part: expect.objectContaining({
        toolCallId: 'bg-write-abort',
        state: 'output-error'
      })
    })
  ])
})

it.each([false, true])(
  'persists launch, progress and final background summaries in one reply (resident command: %s)',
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

// A background wake never creates a second product reply, even when native provenance is incomplete.
it.each([undefined, ['previous-call'], ['current-call', 'previous-call']])(
  'keeps a notification with sources %j in the existing admitted reply',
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
  expect(a?.data.parts).toEqual([
    { type: 'text', text: 'FINAL_A_ONLY', state: 'done' },
    expect.objectContaining({
      type: 'data-error',
      data: expect.objectContaining({ message: expect.stringContaining('reply insert rejected') })
    })
  ])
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
    data: {
      parts: [
        { type: 'text', text: 'RECOVERABLE_FINAL_BODY', state: 'done' },
        expect.objectContaining({
          type: 'data-error',
          data: expect.objectContaining({ message: expect.stringContaining('terminal write rejected') })
        })
      ]
    }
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
    expect(messages.getSessionMessage('root', f.replyB.id).data.parts).toEqual(
      fail
        ? [
            { type: 'text', text: 'PREDECESSOR_BODY', state: 'done' },
            expect.objectContaining({
              type: 'data-error',
              data: expect.objectContaining({ message: expect.stringContaining('terminal write rejected') })
            })
          ]
        : [{ type: 'text', text: 'PREDECESSOR_BODY', state: 'done' }]
    )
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
  await f.project('first-answer', 'First answer')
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

it('preserves warm connections on reassign, previews transitions read-only, dispatches delta on switch-back, and persists data-handoff', async () => {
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
    .values([
      {
        id: 'ag-pi-1',
        type: 'pi-durable',
        name: 'Pi One',
        instructions: '',
        model: 'test::model',
        configuration: { avatar: '🤖' },
        orderKey: 'a0'
      },
      {
        id: 'ag-cc',
        type: 'claude-code',
        name: 'Claude Two',
        instructions: '',
        model: 'test::model',
        configuration: { avatar: '🧠' },
        orderKey: 'a1'
      },
      {
        id: 'ag-pi-2',
        type: 'pi-durable',
        name: 'Pi Three',
        instructions: '',
        model: 'test::model',
        configuration: { avatar: '🚀' },
        orderKey: 'a2'
      }
    ])
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-switch', name: 'Workspace', path: '/test-switch', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'switch-session', agentId: 'ag-pi-1', workspaceId: 'ws-switch', name: 'Switch', orderKey: 'a0' })
    .run()

  const sentInputs: Array<{
    runtime: 'pi-durable' | 'claude-code'
    contextId: string
    input: Extract<AgentRuntimeCommand, { message: unknown }>
  }> = []
  let closeCount = 0

  function registerMockDriver(runtime: 'pi-durable' | 'claude-code') {
    runtimeDriverRegistry.register({
      type: runtime,
      validateSession: () => {},
      connect: async (req: AgentRuntimeConnectInput) => {
        const ctx =
          runtime === 'pi-durable'
            ? prepareDurableBranch(req.sessionId, req.branchHead)
            : prepareClaudeBranch(req.sessionId, '', undefined, req.branchHead)
        const queue = new AsyncEventQueue<{ event: AgentRuntimeEvent; consumed: () => void }>()
        const emit = (event: AgentRuntimeEvent) => new Promise<void>((consumed) => queue.push({ event, consumed }))
        let idle = true
        return {
          contextId: ctx.id,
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
            if (!('message' in input)) return
            idle = false
            sentInputs.push({ runtime, contextId: ctx.id, input })
            dbh.db
              .update(agentSessionMessageTable)
              .set({ inputContextId: ctx.id })
              .where(eq(agentSessionMessageTable.id, input.message.id))
              .run()
            if (contexts.context(ctx.id).status !== 'active') {
              contexts.activateContext(ctx.id, ctx.nativeThreadId ?? `native-${ctx.id}`, { supersedeSession: false })
            }
            void (async () => {
              await emit({
                type: 'message-projection',
                projection: {
                  contextId: ctx.id,
                  messages: [
                    {
                      id: `reply-${input.message.id}`,
                      role: 'assistant',
                      parts: [{ type: 'text', text: `${runtime} reply to ${input.message.id}`, state: 'done' }]
                    }
                  ],
                  live: [`reply-${input.message.id}`],
                  removed: [],
                  replaces: {}
                }
              })
              idle = true
              await emit({ type: 'turn-complete' })
            })()
          },
          close: async () => {
            closeCount += 1
            queue.close()
          },
          reconcile: async () => (idle ? 'current' : 'current'),
          retainWhileIdle: true
        }
      }
    })
  }
  registerMockDriver('pi-durable')
  registerMockDriver('claude-code')

  const starts: StartRuntimeTurnInput[] = []
  MockApplicationUtils.setService('AiStreamManager', {
    getInteractionWindow: () => undefined,
    drainRuntimeReply: async () => {},
    suspendUnadmittedRuntimeTurn: async () => {},
    startRuntimeTurn: (input: StartRuntimeTurnInput) => starts.push(input),
    broadcastTopicError: () => {},
    terminateHeldTopicStream: () => {},
    abort: () => {}
  })
  const cacheDeletes: string[] = []
  MockApplicationUtils.setService('CacheService', {
    getShared: () => undefined,
    setShared: () => {},
    deleteShared: (key: string) => cacheDeletes.push(key)
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', undefined)
  const service = new AgentSessionRuntimeService()
  MockApplicationUtils.setService('AgentSessionRuntimeService', service)
  vi.spyOn(agentSessionService, 'notifyReadModelChange').mockImplementation(() => {})
  const lifecycle = new AgentLifecycleService()

  onTestFinished(async () => {
    await service.closeSession('switch-session')
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })

  async function runTurn(agentId: string, agentType: 'pi-durable' | 'claude-code', text: string, snapName: string) {
    const snap: MessageSnapshot = { id: agentId, name: snapName, emoji: agentType === 'pi-durable' ? '🤖' : '🧠' }
    const user = messages.saveMessage({
      sessionId: 'switch-session',
      message: { role: 'user', status: 'success', messageSnapshot: snap, data: { parts: [{ type: 'text', text }] } }
    })
    const reply = messages.saveMessage({
      sessionId: 'switch-session',
      parentId: user.id,
      message: { role: 'assistant', status: 'pending', messageSnapshot: snap, data: { parts: [] } }
    })
    const turn = service.beginTurn({
      sessionId: 'switch-session',
      topicId: 'agent-session:switch-session',
      agentId,
      agentType,
      modelId: 'test::model',
      assistantMessageId: reply.id,
      userMessage: user,
      messageSnapshot: snap
    })
    const source = service.openTurnStream({
      sessionId: 'switch-session',
      turnId: turn.turnId,
      signal: turn.abortController.signal
    })
    if (source.kind !== 'messages') throw new Error('Expected message stream')
    const result = await pipeMessageStream(
      source,
      turn.abortController.signal,
      { id: reply.id, role: 'assistant' },
      () => {},
      () => {},
      () => {}
    )
    if (result.threw) throw new Error('Unexpected stream failure')
    for (const listener of turn.listeners) {
      await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
    }
    return { user, reply }
  }

  // 1. Empty session preview is 'none' and performs zero context mutations.
  await expect(service.getTransitionPreview('switch-session')).resolves.toEqual({ kind: 'none' })
  expect(dbh.db.select().from(agentSessionContextTable).all()).toHaveLength(0)

  // 2. First Pi turn activates H_Pi without a data-handoff part.
  const turn1 = await runTurn('ag-pi-1', 'pi-durable', 'First Pi prompt', 'Pi One')
  const hPiId = sentInputs[0].contextId
  expect(
    getContextHandoffPart(messages.getSessionMessage('switch-session', turn1.user.id).data.parts ?? [])
  ).toBeUndefined()
  expect(contexts.context(hPiId).status).toBe('active')

  // 3. Reassign to Claude without sending keeps Pi warm; preview shows full handoff.
  cacheDeletes.length = 0
  await lifecycle.reassignSession('switch-session', { agentId: 'ag-cc' })
  expect(closeCount).toBe(0)
  expect(cacheDeletes).toEqual([
    AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('switch-session'),
    AGENT_SESSION_GOAL_CACHE_KEY('switch-session'),
    AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY('switch-session'),
    AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY('switch-session'),
    AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY('switch-session'),
    AGENT_SESSION_TASK_EVENTS_CACHE_KEY('switch-session'),
    AGENT_SESSION_COST_CACHE_KEY('switch-session'),
    AGENT_SESSION_FOLLOWUPS_CACHE_KEY(buildAgentSessionTopicId('switch-session'))
  ])
  await expect(service.getTransitionPreview('switch-session')).resolves.toEqual({
    kind: 'full',
    fromAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' },
    toAgent: { id: 'ag-cc', name: 'Claude Two', type: 'claude-code', emoji: '🧠' }
  })

  // 4. Reassigning back before send keeps no-op preview and Pi connection alive (closeCount still 0).
  await lifecycle.reassignSession('switch-session', { agentId: 'ag-pi-1' })
  await expect(service.getTransitionPreview('switch-session')).resolves.toEqual({ kind: 'none' })
  expect(closeCount).toBe(0)

  // 5. Switch to Claude and send: closes incompatible Pi connection at cutover, injects full history, writes data-handoff(full).
  await lifecycle.reassignSession('switch-session', { agentId: 'ag-cc' })
  const turn2 = await runTurn('ag-cc', 'claude-code', 'Claude handoff turn', 'Claude Two')
  expect(closeCount).toBe(1)
  expect(JSON.stringify(sentInputs[1].input.context)).toContain('First Pi prompt')
  expect(
    getContextHandoffPart(messages.getSessionMessage('switch-session', turn2.user.id).data.parts ?? [])
  ).toMatchObject({
    type: 'data-handoff',
    data: { mode: 'full', fromAgent: { id: 'ag-pi-1' }, toAgent: { id: 'ag-cc' } }
  })
  expect(contexts.context(hPiId).status).toBe('active')

  // 6. Switch back to Pi One: preview shows delta=2, Turn 3 reuses H_Pi and injects ONLY Claude delta (not Turn 1).
  await lifecycle.reassignSession('switch-session', { agentId: 'ag-pi-1' })
  await expect(service.getTransitionPreview('switch-session')).resolves.toEqual({
    kind: 'delta',
    fromAgent: { id: 'ag-cc', name: 'Claude Two', type: 'claude-code', emoji: '🧠' },
    toAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' },
    deltaMessageCount: 2
  })
  const turn3 = await runTurn('ag-pi-1', 'pi-durable', 'Back on Pi', 'Pi One')
  expect(sentInputs[2].contextId).toBe(hPiId)
  const deltaSerialized = JSON.stringify(sentInputs[2].input.context)
  expect(deltaSerialized).toContain('Claude handoff turn')
  expect(deltaSerialized).not.toContain('First Pi prompt')
  expect(getContextHandoffPart(sentInputs[2].input.message.data.parts ?? [])).toBeUndefined()
  expect(
    getContextHandoffPart(messages.getSessionMessage('switch-session', turn3.user.id).data.parts ?? [])
  ).toMatchObject({
    type: 'data-handoff',
    data: { mode: 'delta', fromAgent: { id: 'ag-cc' }, toAgent: { id: 'ag-pi-1' }, deltaMessageCount: 2 }
  })

  // 7. Switch to another Pi Durable agent (ag-pi-2): preview is native_reuse and Turn 4 records native_reuse.
  await lifecycle.reassignSession('switch-session', { agentId: 'ag-pi-2' })
  await expect(service.getTransitionPreview('switch-session')).resolves.toEqual({
    kind: 'native_reuse',
    fromAgent: { id: 'ag-pi-1', name: 'Pi One', type: 'pi-durable', emoji: '🤖' },
    toAgent: { id: 'ag-pi-2', name: 'Pi Three', type: 'pi-durable', emoji: '🚀' }
  })
  const turn4 = await runTurn('ag-pi-2', 'pi-durable', 'Second Pi agent', 'Pi Three')
  expect(sentInputs[3].contextId).toBe(hPiId)
  expect(sentInputs[3].input.context).toBeUndefined()
  expect(
    getContextHandoffPart(messages.getSessionMessage('switch-session', turn4.user.id).data.parts ?? [])
  ).toMatchObject({
    type: 'data-handoff',
    data: { mode: 'native_reuse', fromAgent: { id: 'ag-pi-1' }, toAgent: { id: 'ag-pi-2' } }
  })
})

it('preserves lazy cutover on refreshSessionCommands after reassign, then cuts over cleanly on immediate runSlashCommand', async () => {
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
    .values([
      {
        id: 'ag-pi',
        type: 'pi-durable',
        name: 'Pi One',
        instructions: '',
        model: 'test::model',
        configuration: { avatar: '🤖' },
        orderKey: 'a0'
      },
      {
        id: 'ag-cc',
        type: 'claude-code',
        name: 'Claude Two',
        instructions: '',
        model: 'test::model',
        configuration: { avatar: '🧠' },
        orderKey: 'a1'
      }
    ])
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-slash', name: 'Workspace', path: '/test-slash', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'slash-session', agentId: 'ag-pi', workspaceId: 'ws-slash', name: 'Slash', orderKey: 'a0' })
    .run()

  let piCloseCount = 0
  let piGetSupportedCommandsCalls = 0
  const claudeConnectInputs: AgentRuntimeConnectInput[] = []
  const claudeExecutedCommands: Array<{ name: string; args: string }> = []

  function registerDriver(runtime: 'pi-durable' | 'claude-code') {
    runtimeDriverRegistry.register({
      type: runtime,
      validateSession: () => {},
      ...(runtime === 'claude-code'
        ? {
            commands: () => ({
              liveCatalog: 'query' as const,
              builtinCommands: [
                {
                  name: 'clear',
                  description: 'Start a new conversation with empty context',
                  argumentHint: '',
                  builtin: true
                }
              ]
            })
          }
        : {}),
      connect: async (req: AgentRuntimeConnectInput) => {
        if (runtime === 'claude-code') claudeConnectInputs.push(req)
        const ctx =
          runtime === 'pi-durable'
            ? prepareDurableBranch(req.sessionId, req.branchHead)
            : prepareClaudeBranch(req.sessionId, '', undefined, req.branchHead)
        const queue = new AsyncEventQueue<{ event: AgentRuntimeEvent; consumed: () => void }>()
        const emit = (event: AgentRuntimeEvent) => new Promise<void>((consumed) => queue.push({ event, consumed }))
        return {
          contextId: ctx.id,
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
          getSupportedCommands: async () => {
            if (runtime === 'pi-durable') {
              piGetSupportedCommandsCalls += 1
              return [{ name: 'pi-only-live', description: 'Pi live cmd', argumentHint: '', builtin: false }]
            }
            return [{ name: 'clear', description: 'Clear context', argumentHint: '', builtin: true }]
          },
          executeCommand: async ({ command, args }) => {
            if (runtime === 'claude-code') claudeExecutedCommands.push({ name: command.name, args })
            return { severity: 'info', title: `Ran /${command.name}` }
          },
          send: async (input) => {
            if (!('message' in input)) return
            dbh.db
              .update(agentSessionMessageTable)
              .set({ inputContextId: ctx.id })
              .where(eq(agentSessionMessageTable.id, input.message.id))
              .run()
            if (contexts.context(ctx.id).status !== 'active') {
              contexts.activateContext(ctx.id, ctx.nativeThreadId ?? `native-${ctx.id}`, { supersedeSession: false })
            }
            void (async () => {
              await emit({ type: 'resume-token', token: `${runtime}-resume-token` })
              await emit({
                type: 'message-projection',
                projection: {
                  contextId: ctx.id,
                  messages: [
                    {
                      id: `reply-${input.message.id}`,
                      role: 'assistant',
                      parts: [{ type: 'text', text: `${runtime} reply`, state: 'done' }]
                    }
                  ],
                  live: [`reply-${input.message.id}`],
                  removed: [],
                  replaces: {}
                }
              })
              await emit({ type: 'turn-complete' })
            })()
          },
          close: async () => {
            if (runtime === 'pi-durable') piCloseCount += 1
            queue.close()
          },
          reconcile: async () => 'current',
          retainWhileIdle: true
        }
      }
    })
  }

  registerDriver('pi-durable')
  registerDriver('claude-code')

  MockApplicationUtils.setService('AiStreamManager', {
    getInteractionWindow: () => undefined,
    drainRuntimeReply: async () => {},
    suspendUnadmittedRuntimeTurn: async () => {},
    startRuntimeTurn: () => {},
    broadcastTopicError: () => {},
    terminateHeldTopicStream: () => {},
    abort: () => {}
  })
  const cacheStore = new Map<string, unknown>()
  MockApplicationUtils.setService('CacheService', {
    getShared: (key: string) => cacheStore.get(key),
    setShared: (key: string, value: unknown) => cacheStore.set(key, value),
    deleteShared: (key: string) => cacheStore.delete(key)
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', undefined)
  const service = new AgentSessionRuntimeService()
  MockApplicationUtils.setService('AgentSessionRuntimeService', service)
  vi.spyOn(agentSessionService, 'notifyReadModelChange').mockImplementation(() => {})
  const lifecycle = new AgentLifecycleService()

  onTestFinished(async () => {
    await service.closeSession('slash-session')
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })

  // 1. Run turn 1 on Pi Durable so an idle connection with a resume token stays warm in entries.
  const snap: MessageSnapshot = { id: 'ag-pi', name: 'Pi One', emoji: '🤖' }
  const user = messages.saveMessage({
    sessionId: 'slash-session',
    message: { role: 'user', status: 'success', messageSnapshot: snap, data: { parts: [{ type: 'text', text: 'Hi' }] } }
  })
  const reply = messages.saveMessage({
    sessionId: 'slash-session',
    parentId: user.id,
    message: { role: 'assistant', status: 'pending', messageSnapshot: snap, data: { parts: [] } }
  })
  const turn = service.beginTurn({
    sessionId: 'slash-session',
    topicId: 'agent-session:slash-session',
    agentId: 'ag-pi',
    agentType: 'pi-durable',
    modelId: 'test::model',
    assistantMessageId: reply.id,
    userMessage: user,
    messageSnapshot: snap
  })
  const source = service.openTurnStream({
    sessionId: 'slash-session',
    turnId: turn.turnId,
    signal: turn.abortController.signal
  })
  if (source.kind !== 'messages') throw new Error('Expected message stream')
  const result = await pipeMessageStream(
    source,
    turn.abortController.signal,
    { id: reply.id, role: 'assistant' },
    () => {},
    () => {},
    () => {}
  )
  if (result.threw) throw new Error('Unexpected stream failure')
  for (const listener of turn.listeners) {
    await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
  }

  // 2. Switch agent to Claude without sending a message; refreshing commands keeps Pi warm and returns Claude builtins.
  await lifecycle.reassignSession('slash-session', { agentId: 'ag-cc' })
  const commands = await service.refreshSessionCommands('slash-session')
  expect(piCloseCount).toBe(0)
  expect(piGetSupportedCommandsCalls).toBe(0)
  expect(commands.some((cmd) => cmd.name === 'clear')).toBe(true)

  // 3. Running /clear immediately cuts over cleanly without leaking Pi's resume token to Claude.
  const slashResult = await service.runSlashCommand('slash-session', '/clear')
  expect(piCloseCount).toBe(1)
  expect(claudeConnectInputs).toHaveLength(1)
  expect(claudeConnectInputs[0]?.resumeToken).toBeUndefined()
  expect(claudeExecutedCommands).toEqual([{ name: 'clear', args: '' }])
  expect(slashResult).toMatchObject({ accepted: true, notice: { title: 'Ran /clear' } })
})

it('uses captured login-shell CLAUDE_CONFIG_DIR on Linux so preview matches Claude login admission', async () => {
  dbh.db.insert(userProviderTable).values({ providerId: 'claude-login', name: 'Claude Login', orderKey: 'a0' }).run()
  dbh.db
    .insert(userModelTable)
    .values({
      id: 'claude-login::sonnet',
      providerId: 'claude-login',
      modelId: 'sonnet',
      name: 'Sonnet',
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentTable)
    .values([
      {
        id: 'ag-cc-1',
        type: 'claude-code',
        name: 'Claude One',
        instructions: '',
        model: 'claude-login::sonnet',
        configuration: { avatar: '🧠' },
        orderKey: 'a0'
      },
      {
        id: 'ag-cc-2',
        type: 'claude-code',
        name: 'Claude Two',
        instructions: '',
        model: 'claude-login::sonnet',
        configuration: { avatar: '🚀' },
        orderKey: 'a1'
      }
    ])
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-linux-login', name: 'Workspace', path: '/test-linux-login', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({
      id: 'linux-login-session',
      agentId: 'ag-cc-2',
      workspaceId: 'ws-linux-login',
      name: 'Linux Login',
      orderKey: 'a0'
    })
    .run()

  const shellConfigDir = '/shell-env/.claude'
  const ctx = prepareClaudeBranch('linux-login-session', shellConfigDir, 'cc-login-thread')
  contexts.activateContext(ctx.id, 'cc-login-thread', { supersedeSession: false })
  const user = messages.saveMessage({
    sessionId: 'linux-login-session',
    contextId: ctx.id,
    message: {
      role: 'user',
      status: 'success',
      messageSnapshot: { id: 'ag-cc-1', name: 'Claude One', emoji: '🧠' },
      data: { parts: [{ type: 'text', text: 'hi' }] }
    }
  })
  const reply = messages.saveMessage({
    sessionId: 'linux-login-session',
    parentId: user.id,
    contextId: ctx.id,
    message: {
      role: 'assistant',
      status: 'success',
      messageSnapshot: { id: 'ag-cc-1', name: 'Claude One', emoji: '🧠' },
      data: { parts: [{ type: 'text', text: 'hello', state: 'done' }] }
    }
  })

  const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  const prevClaudeDir = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = '/electron-env/.claude'
  vi.mocked(getShellEnv).mockResolvedValue({ CLAUDE_CONFIG_DIR: shellConfigDir })
  const origGetByProviderId = providerService.getByProviderId.bind(providerService)
  const providerSpy = vi.spyOn(providerService, 'getByProviderId').mockImplementation((id) =>
    id === 'claude-login'
      ? ({
          id: 'claude-login',
          name: 'Claude Login',
          authMethods: ['external-cli']
        } as unknown as ReturnType<typeof providerService.getByProviderId>)
      : origGetByProviderId(id)
  )
  MockApplicationUtils.setService('AgentSessionRuntimeService', undefined)
  const service = new AgentSessionRuntimeService()
  MockApplicationUtils.setService('AgentSessionRuntimeService', service)

  onTestFinished(() => {
    platformSpy.mockRestore()
    providerSpy.mockRestore()
    if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir
    MockApplicationUtils.resetServices()
  })

  await expect(service.getTransitionPreview('linux-login-session', reply.id)).resolves.toEqual({
    kind: 'native_reuse',
    fromAgent: { id: 'ag-cc-1', name: 'Claude One', type: 'claude-code', emoji: '🧠' },
    toAgent: { id: 'ag-cc-2', name: 'Claude Two', type: 'claude-code', emoji: '🚀' }
  })
})

it('does not persist a full handoff divider when editing and resending a later turn on the same Pi Durable Agent with a native fork', async () => {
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
    .values({
      id: 'ag-pi-edit',
      type: 'pi-durable',
      name: 'Pi Edit',
      instructions: '',
      model: 'test::model',
      configuration: { avatar: '🤖' },
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-pi-edit', name: 'Workspace', path: '/test-pi-edit', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({
      id: 'pi-edit-fork-session',
      agentId: 'ag-pi-edit',
      workspaceId: 'ws-pi-edit',
      name: 'Pi Edit Fork',
      orderKey: 'a0'
    })
    .run()

  const sentInputs: Array<{
    contextId: string
    input: Extract<AgentRuntimeCommand, { message: unknown }>
  }> = []
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    validateSession: () => {},
    connect: async (req: AgentRuntimeConnectInput) => {
      const ctx = prepareDurableBranch(req.sessionId, req.branchHead)
      const queue = new AsyncEventQueue<{ event: AgentRuntimeEvent; consumed: () => void }>()
      const emit = (event: AgentRuntimeEvent) => new Promise<void>((consumed) => queue.push({ event, consumed }))
      return {
        contextId: ctx.id,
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
          if (!('message' in input)) return
          sentInputs.push({ contextId: ctx.id, input })
          if (contexts.context(ctx.id).status !== 'active') {
            contexts.activateContext(ctx.id, ctx.nativeThreadId ?? `native-${ctx.id}`, { supersedeSession: false })
          }
          void (async () => {
            await emit({
              type: 'message-projection',
              projection: {
                contextId: ctx.id,
                messages: [
                  {
                    id: `reply-${input.message.id}`,
                    role: 'assistant',
                    parts: [{ type: 'text', text: `Reply to ${input.message.id}`, state: 'done' }]
                  }
                ],
                live: [`reply-${input.message.id}`],
                removed: [],
                replaces: {}
              }
            })
            await emit({ type: 'turn-complete' })
          })()
        },
        close: async () => queue.close(),
        reconcile: async () => 'current',
        retainWhileIdle: true
      }
    }
  })

  MockApplicationUtils.setService('AgentSessionRuntimeService', undefined)
  const service = new AgentSessionRuntimeService()
  MockApplicationUtils.setService('AgentSessionRuntimeService', service)
  vi.spyOn(agentSessionService, 'notifyReadModelChange').mockImplementation(() => {})
  onTestFinished(async () => {
    await service.closeSession('pi-edit-fork-session')
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })

  const snap: MessageSnapshot = { id: 'ag-pi-edit', name: 'Pi Edit', emoji: '🤖' }
  const h1 = prepareDurableBranch('pi-edit-fork-session')
  contexts.activateContext(h1.id, '1', { supersedeSession: false })

  const u1 = messages.saveMessage({
    sessionId: 'pi-edit-fork-session',
    contextId: h1.id,
    message: {
      role: 'user',
      status: 'success',
      messageSnapshot: snap,
      data: { parts: [{ type: 'text', text: 'Turn 1' }] }
    }
  })
  const a1 = messages.saveMessage({
    sessionId: 'pi-edit-fork-session',
    parentId: u1.id,
    contextId: h1.id,
    message: {
      role: 'assistant',
      status: 'success',
      messageSnapshot: snap,
      data: { parts: [{ type: 'text', text: 'Answer 1', state: 'done' }] }
    }
  })
  const u2 = messages.saveMessage({
    sessionId: 'pi-edit-fork-session',
    parentId: a1.id,
    contextId: h1.id,
    message: {
      role: 'user',
      status: 'success',
      messageSnapshot: snap,
      data: { parts: [{ type: 'text', text: 'Turn 2' }] }
    }
  })
  messages.saveMessage({
    sessionId: 'pi-edit-fork-session',
    parentId: u2.id,
    contextId: h1.id,
    message: {
      role: 'assistant',
      status: 'success',
      messageSnapshot: snap,
      data: { parts: [{ type: 'text', text: 'Answer 2', state: 'done' }] }
    }
  })

  // Edit Turn 2 using a valid native fork context (`h2`), mirroring AgentChatContextProvider edit persistence.
  const forkCtxId = randomUUID()
  const editPlan = messages.readEditSnapshotTx(dbh.db, 'pi-edit-fork-session', u2.id).plan
  const { editedUser, editedReply, h2 } = dbh.db.transaction((tx) => {
    messages.replaceEditBranchTx(tx, 'pi-edit-fork-session', editPlan)
    const userRow = messages.saveMessage(
      {
        sessionId: 'pi-edit-fork-session',
        parentId: a1.id,
        message: {
          role: 'user',
          status: 'success',
          messageSnapshot: snap,
          data: { parts: [{ type: 'text', text: 'Edited Turn 2' }] }
        }
      },
      { db: tx }
    )
    const replyRow = messages.saveMessage(
      {
        sessionId: 'pi-edit-fork-session',
        parentId: userRow.id,
        message: { role: 'assistant', status: 'pending', messageSnapshot: snap, data: { parts: [] } }
      },
      { db: tx }
    )
    const reserved = reserveDurableBranchTx(tx, 'pi-edit-fork-session', userRow.id, '2', forkCtxId)
    messages.stampMessageContextTx(tx, 'pi-edit-fork-session', [userRow.id, replyRow.id], reserved.id)
    contexts.activateContextTx(tx, reserved.id, '2', { supersedeSession: false })
    return { editedUser: userRow, editedReply: replyRow, h2: reserved }
  })

  expect(contexts.context(h1.id).projectionState?.nativePrefixDiverged).toBe(true)

  const turn = service.beginTurn({
    sessionId: 'pi-edit-fork-session',
    topicId: 'agent-session:pi-edit-fork-session',
    agentId: 'ag-pi-edit',
    agentType: 'pi-durable',
    modelId: 'test::model',
    assistantMessageId: editedReply.id,
    userMessage: editedUser,
    messageSnapshot: snap
  })
  const source = service.openTurnStream({
    sessionId: 'pi-edit-fork-session',
    turnId: turn.turnId,
    signal: turn.abortController.signal
  })
  if (source.kind !== 'messages') throw new Error('Expected message stream')
  const streamResult = await pipeMessageStream(
    source,
    turn.abortController.signal,
    { id: editedReply.id, role: 'assistant' },
    () => {},
    () => {},
    () => {}
  )
  expect(streamResult.threw).toBeUndefined()
  for (const listener of turn.listeners) {
    await listener.onDone({ status: 'success', finalMessage: streamResult.finalMessage })
  }

  expect(sentInputs).toHaveLength(1)
  expect(sentInputs[0].contextId).toBe(h2.id)
  expect(sentInputs[0].input.context).toBeUndefined()
  expect(
    getContextHandoffPart(messages.getSessionMessage('pi-edit-fork-session', editedUser.id).data.parts ?? [])
  ).toBeUndefined()
})

it('records a full handoff divider when a missing Pi Durable edit fork is rebuilt into a fresh context during connect', async () => {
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
    .values({
      id: 'ag-pi-rebuild',
      type: 'pi-durable',
      name: 'Pi Rebuild',
      instructions: '',
      model: 'test::model',
      configuration: { avatar: '🤖' },
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-pi-rebuild', name: 'Workspace', path: '/test-pi-rebuild', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({
      id: 'pi-edit-rebuild-session',
      agentId: 'ag-pi-rebuild',
      workspaceId: 'ws-pi-rebuild',
      name: 'Pi Edit Rebuild',
      orderKey: 'a0'
    })
    .run()

  const sentInputs: Array<{
    contextId: string
    input: Extract<AgentRuntimeCommand, { message: unknown }>
  }> = []
  const missingForkId = randomUUID()
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    validateSession: () => {},
    connect: async (req: AgentRuntimeConnectInput) => {
      const initial = prepareDurableBranch(req.sessionId, req.branchHead)
      // Simulate PiDurableRuntimeDriver detecting missing durable store for the edit fork and rebuilding.
      const ctx =
        initial.id === missingForkId ? prepareDurableBranch(req.sessionId, req.branchHead, initial.id) : initial
      const queue = new AsyncEventQueue<{ event: AgentRuntimeEvent; consumed: () => void }>()
      const emit = (event: AgentRuntimeEvent) => new Promise<void>((consumed) => queue.push({ event, consumed }))
      return {
        contextId: ctx.id,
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
          if (!('message' in input)) return
          sentInputs.push({ contextId: ctx.id, input })
          if (contexts.context(ctx.id).status !== 'active') {
            contexts.activateContext(ctx.id, ctx.nativeThreadId ?? `native-${ctx.id}`, { supersedeSession: false })
          }
          void (async () => {
            await emit({
              type: 'message-projection',
              projection: {
                contextId: ctx.id,
                messages: [
                  {
                    id: `reply-${input.message.id}`,
                    role: 'assistant',
                    parts: [{ type: 'text', text: `Rebuilt reply to ${input.message.id}`, state: 'done' }]
                  }
                ],
                live: [`reply-${input.message.id}`],
                removed: [],
                replaces: {}
              }
            })
            await emit({ type: 'turn-complete' })
          })()
        },
        close: async () => queue.close(),
        reconcile: async () => 'current',
        retainWhileIdle: true
      }
    }
  })

  MockApplicationUtils.setService('AgentSessionRuntimeService', undefined)
  const service = new AgentSessionRuntimeService()
  MockApplicationUtils.setService('AgentSessionRuntimeService', service)
  vi.spyOn(agentSessionService, 'notifyReadModelChange').mockImplementation(() => {})
  onTestFinished(async () => {
    await service.closeSession('pi-edit-rebuild-session')
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })

  const snap: MessageSnapshot = { id: 'ag-pi-rebuild', name: 'Pi Rebuild', emoji: '🤖' }
  const h1 = prepareDurableBranch('pi-edit-rebuild-session')
  contexts.activateContext(h1.id, '1', { supersedeSession: false })

  const u1 = messages.saveMessage({
    sessionId: 'pi-edit-rebuild-session',
    contextId: h1.id,
    message: {
      role: 'user',
      status: 'success',
      messageSnapshot: snap,
      data: { parts: [{ type: 'text', text: 'Turn 1' }] }
    }
  })
  const a1 = messages.saveMessage({
    sessionId: 'pi-edit-rebuild-session',
    parentId: u1.id,
    contextId: h1.id,
    message: {
      role: 'assistant',
      status: 'success',
      messageSnapshot: snap,
      data: { parts: [{ type: 'text', text: 'Answer 1', state: 'done' }] }
    }
  })
  const u2 = messages.saveMessage({
    sessionId: 'pi-edit-rebuild-session',
    parentId: a1.id,
    contextId: h1.id,
    message: {
      role: 'user',
      status: 'success',
      messageSnapshot: snap,
      data: { parts: [{ type: 'text', text: 'Turn 2' }] }
    }
  })
  messages.saveMessage({
    sessionId: 'pi-edit-rebuild-session',
    parentId: u2.id,
    contextId: h1.id,
    message: {
      role: 'assistant',
      status: 'success',
      messageSnapshot: snap,
      data: { parts: [{ type: 'text', text: 'Answer 2', state: 'done' }] }
    }
  })

  const editPlan = messages.readEditSnapshotTx(dbh.db, 'pi-edit-rebuild-session', u2.id).plan
  const { editedUser, editedReply, h2 } = dbh.db.transaction((tx) => {
    messages.replaceEditBranchTx(tx, 'pi-edit-rebuild-session', editPlan)
    const userRow = messages.saveMessage(
      {
        sessionId: 'pi-edit-rebuild-session',
        parentId: a1.id,
        message: {
          role: 'user',
          status: 'success',
          messageSnapshot: snap,
          data: { parts: [{ type: 'text', text: 'Edited Turn 2' }] }
        }
      },
      { db: tx }
    )
    const replyRow = messages.saveMessage(
      {
        sessionId: 'pi-edit-rebuild-session',
        parentId: userRow.id,
        message: { role: 'assistant', status: 'pending', messageSnapshot: snap, data: { parts: [] } }
      },
      { db: tx }
    )
    const reserved = reserveDurableBranchTx(tx, 'pi-edit-rebuild-session', userRow.id, '2', missingForkId)
    messages.stampMessageContextTx(tx, 'pi-edit-rebuild-session', [userRow.id, replyRow.id], reserved.id)
    contexts.activateContextTx(tx, reserved.id, '2', { supersedeSession: false })
    return { editedUser: userRow, editedReply: replyRow, h2: reserved }
  })

  const turn = service.beginTurn({
    sessionId: 'pi-edit-rebuild-session',
    topicId: 'agent-session:pi-edit-rebuild-session',
    agentId: 'ag-pi-rebuild',
    agentType: 'pi-durable',
    modelId: 'test::model',
    assistantMessageId: editedReply.id,
    userMessage: editedUser,
    messageSnapshot: snap
  })
  const source = service.openTurnStream({
    sessionId: 'pi-edit-rebuild-session',
    turnId: turn.turnId,
    signal: turn.abortController.signal
  })
  if (source.kind !== 'messages') throw new Error('Expected message stream')
  const streamResult = await pipeMessageStream(
    source,
    turn.abortController.signal,
    { id: editedReply.id, role: 'assistant' },
    () => {},
    () => {},
    () => {}
  )
  expect(streamResult.threw).toBeUndefined()
  for (const listener of turn.listeners) {
    await listener.onDone({ status: 'success', finalMessage: streamResult.finalMessage })
  }

  expect(sentInputs).toHaveLength(1)
  expect(sentInputs[0].contextId).not.toBe(h2.id)
  expect(JSON.stringify(sentInputs[0].input.context)).toContain('Turn 1')
  expect(JSON.stringify(sentInputs[0].input.context)).toContain('Answer 1')
  expect(
    getContextHandoffPart(messages.getSessionMessage('pi-edit-rebuild-session', editedUser.id).data.parts ?? [])
  ).toMatchObject({
    type: 'data-handoff',
    data: { mode: 'full', fromAgent: { id: 'ag-pi-rebuild' }, toAgent: { id: 'ag-pi-rebuild' } }
  })
})

it('rolls over near-full resume_with_delta once without detaching sibling contexts, delivers delta with large workspace file:// attachments, and guards inline CLI slash commands (AC4, AC5)', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'rollover-attachments-'))
  onTestFinished(() => rmSync(tempDir, { recursive: true, force: true }))
  const fileA = join(tempDir, 'service-a.log')
  const fileB = join(tempDir, 'service-b.log')
  writeFileSync(fileA, 'log line entry payload\n'.repeat(2_200))
  writeFileSync(fileB, 'trace entry payload\n'.repeat(2_500))

  dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', orderKey: 'a0' }).run()
  dbh.db
    .insert(userModelTable)
    .values({
      id: 'test::small-64k',
      providerId: 'test',
      modelId: 'small-64k',
      name: 'Small 64K',
      contextWindow: 64_000,
      maxOutputTokens: 4_096,
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentTable)
    .values([
      {
        id: 'ag-pi-roll',
        type: 'pi-durable',
        name: 'Pi Roll',
        instructions: '',
        model: 'test::small-64k',
        configuration: { avatar: '🤖' },
        orderKey: 'a0'
      },
      {
        id: 'ag-cc-roll',
        type: 'claude-code',
        name: 'Claude Roll',
        instructions: '',
        model: 'test::small-64k',
        configuration: { avatar: '🧠' },
        orderKey: 'a1'
      }
    ])
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-roll', name: 'Workspace', path: '/test-ws', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'roll-session', agentId: 'ag-pi-roll', workspaceId: 'ws-roll', name: 'Rollover QA', orderKey: 'a0' })
    .run()

  let nextNative = 1
  const reportedUsedByContext = new Map<string, number>()
  const sentInputs: Array<{
    runtime: 'pi-durable' | 'claude-code'
    contextId: string
    input: Extract<AgentRuntimeCommand, { message: unknown }>
  }> = []

  const registerDriver = (runtime: 'pi-durable' | 'claude-code') => {
    runtimeDriverRegistry.register({
      type: runtime,
      validateSession: () => {},
      connect: async (connectInput: AgentRuntimeConnectInput) => {
        const queue = new AsyncEventQueue<{ event: AgentRuntimeEvent; consumed: () => void }>()
        let ctx =
          runtime === 'pi-durable'
            ? prepareDurableBranch(
                connectInput.sessionId,
                connectInput.branchHead,
                undefined,
                connectInput.excludeContextId
              )
            : prepareClaudeBranch(
                connectInput.sessionId,
                '',
                undefined,
                connectInput.branchHead,
                true,
                undefined,
                connectInput.excludeContextId
              )
        const emit = (event: AgentRuntimeEvent) => new Promise<void>((consumed) => queue.push({ event, consumed }))
        return {
          get contextId() {
            return ctx.id
          },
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
          getContextUsage: async () => {
            const used = reportedUsedByContext.get(ctx.id)
            if (used === undefined) {
              return { status: 'unknown', error: { operation: 'contextUsage', code: 'unavailable', message: 'n/a' } }
            }
            return {
              status: 'confirmed',
              value: {
                model: 'small-64k',
                revision: `rev-${ctx.id}-${used}`,
                contextWindow: 64_000,
                used: { tokens: used, precision: 'estimated' },
                basis: 'current-context'
              }
            }
          },
          send: async (sendInput) => {
            if (!('message' in sendInput)) return
            const nativeId = ctx.nativeThreadId ?? `${runtime}-${nextNative++}`
            if (ctx.status !== 'active') {
              ctx = contexts.activateContext(ctx.id, nativeId, { supersedeSession: false }).activated
            }
            dbh.db
              .update(agentSessionMessageTable)
              .set({ inputContextId: ctx.id })
              .where(eq(agentSessionMessageTable.id, sendInput.message.id))
              .run()
            sentInputs.push({ runtime, contextId: ctx.id, input: sendInput })
            void (async () => {
              await emit({
                type: 'message-projection',
                projection: {
                  contextId: ctx.id,
                  messages: [
                    {
                      id: `reply-${sendInput.message.id}`,
                      role: 'assistant',
                      parts: [{ type: 'text', text: `${runtime} reply`, state: 'done' }]
                    }
                  ],
                  live: [`reply-${sendInput.message.id}`],
                  removed: [],
                  replaces: {}
                }
              })
              await emit({ type: 'turn-complete' })
            })()
          },
          close: async () => {
            queue.close()
          },
          reconcile: async () => 'current',
          retainWhileIdle: true
        }
      }
    })
  }
  registerDriver('pi-durable')
  registerDriver('claude-code')

  MockApplicationUtils.setService('AiStreamManager', {
    getInteractionWindow: () => undefined,
    drainRuntimeReply: async () => {},
    suspendUnadmittedRuntimeTurn: async () => {},
    startRuntimeTurn: () => {},
    broadcastTopicError: () => {},
    terminateHeldTopicStream: () => {},
    abort: () => {}
  })
  MockApplicationUtils.setService('CacheService', {
    getShared: () => undefined,
    setShared: () => {},
    deleteShared: () => {}
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', undefined)
  const service = new AgentSessionRuntimeService()
  MockApplicationUtils.setService('AgentSessionRuntimeService', service)
  vi.spyOn(agentSessionService, 'notifyReadModelChange').mockImplementation(() => {})
  const lifecycle = new AgentLifecycleService()

  onTestFinished(async () => {
    await service.closeSession('roll-session')
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })

  async function runTurn(
    agentId: string,
    agentType: 'pi-durable' | 'claude-code',
    text: string,
    extraParts: Array<{ type: 'file'; url: string; mediaType: string; filename: string }> = []
  ) {
    const snap: MessageSnapshot = { id: agentId, name: agentId, emoji: agentType === 'pi-durable' ? '🤖' : '🧠' }
    const user = messages.saveMessage({
      sessionId: 'roll-session',
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snap,
        data: { parts: [{ type: 'text', text }, ...extraParts] }
      }
    })
    const reply = messages.saveMessage({
      sessionId: 'roll-session',
      parentId: user.id,
      message: { role: 'assistant', status: 'pending', messageSnapshot: snap, data: { parts: [] } }
    })
    const turn = service.beginTurn({
      sessionId: 'roll-session',
      topicId: 'agent-session:roll-session',
      agentId,
      agentType,
      modelId: 'test::small-64k',
      assistantMessageId: reply.id,
      userMessage: user,
      messageSnapshot: snap
    })
    const source = service.openTurnStream({
      sessionId: 'roll-session',
      turnId: turn.turnId,
      signal: turn.abortController.signal
    })
    if (source.kind !== 'messages') throw new Error('Expected message stream')
    const result = await pipeMessageStream(
      source,
      turn.abortController.signal,
      { id: reply.id, role: 'assistant' },
      () => {},
      () => {},
      () => {}
    )
    expect(result.threw).toBeUndefined()
    for (const listener of turn.listeners) {
      await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
    }
    return { user, reply }
  }

  // 1. Pi turn 1 activates hPi1 (includes a historical /compact mention and /tmp root path to test defanging later).
  await runTurn('ag-pi-roll', 'pi-durable', 'Remember we discussed /compact on /usr/bin/node and /tmp earlier')
  const hPi1 = sentInputs[0].contextId

  // 2. Ordinary same-agent reuse at near-full occupancy (56K / 64K) must NEVER roll over.
  reportedUsedByContext.set(hPi1, 56_000)
  const piSharedTurn = await runTurn('ag-pi-roll', 'pi-durable', 'Same agent follow-up while near full')
  expect(sentInputs[1].contextId).toBe(hPi1)
  expect(contexts.context(hPi1).status).toBe('active')

  // Fork a sibling Branch 2 off piSharedTurn.reply.id before Branch 1 diverges and rolls over.
  const siblingUser = messages.saveMessage({
    sessionId: 'roll-session',
    parentId: piSharedTurn.reply.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Sibling branch turn' }] } }
  })
  // Restore active node back to piSharedTurn.reply.id for Branch 1.
  dbh.db
    .update(agentSessionTable)
    .set({ activeNodeId: piSharedTurn.reply.id })
    .where(eq(agentSessionTable.id, 'roll-session'))
    .run()

  // 3. Switch to Claude (brand-new pending full handoff) and send `/compact`: full handoff is NOT silently dropped
  // or appended as ignored command args; it prepends defanged history (`contextPlacement: 'prepend'`) so `handoffStatus: 'delivered'` stays truthful (AC5).
  await lifecycle.reassignSession('roll-session', { agentId: 'ag-cc-roll' })
  const compactFullTurn = await runTurn('ag-cc-roll', 'claude-code', '/compact')
  expect(sentInputs[2].input.context).toBeDefined()
  expect(sentInputs[2].input.contextMode).toBe('seed')
  expect(sentInputs[2].input.contextPlacement).toBe('prepend')
  const fullCompactContextText = JSON.stringify(sentInputs[2].input.context)
  expect(fullCompactContextText).toContain('/\u2060compact')
  expect(fullCompactContextText).toContain('/usr/bin/node')
  expect(fullCompactContextText).toContain('/tmp')
  expect(fullCompactContextText).not.toContain('/\u2060tmp')
  expect(
    getContextHandoffPart(messages.getSessionMessage('roll-session', compactFullTurn.user.id).data.parts ?? [])
  ).toMatchObject({
    type: 'data-handoff',
    data: { mode: 'full', fromAgent: { id: 'ag-pi-roll' }, toAgent: { id: 'ag-cc-roll' } }
  })

  // 4. Switch back to Pi (hPi1 is still 56K / 64K -> deltaHeadroom=0 < 1,024 while freshHeadroom > 0):
  // pre-admission rollover uses one-shot excludeContextId to allocate fresh hPi2 without detaching hPi1 (AC4).
  await lifecycle.reassignSession('roll-session', { agentId: 'ag-pi-roll' })
  const rolledTurn = await runTurn('ag-pi-roll', 'pi-durable', 'Resume on Pi after Claude turn')
  const hPi2 = sentInputs[3].contextId
  expect(hPi2).not.toBe(hPi1)
  // hPi1 remains active with nativeThreadId intact so sibling Branch 2 keeps its native continuation!
  expect(contexts.context(hPi1).status).toBe('active')
  expect(contexts.context(hPi1).nativeThreadId).toBeTruthy()
  expect(planSessionTransition('roll-session', { kind: 'pi-durable' }, siblingUser.id).plan).toMatchObject({
    kind: 'resume_with_delta',
    context: { id: hPi1 }
  })
  expect(contexts.context(hPi2).status).toBe('active')
  expect(sentInputs[3].input.contextMode).toBe('seed')
  expect(sentInputs[3].input.context).toBeDefined()
  // Pi Durable out-of-band handoff is NOT mutated with U+2060.
  expect(JSON.stringify(sentInputs[3].input.context)).not.toContain('\u2060')
  expect(
    getContextHandoffPart(messages.getSessionMessage('roll-session', rolledTurn.user.id).data.parts ?? [])
  ).toMatchObject({
    type: 'data-handoff',
    data: { mode: 'full', fromAgent: { id: 'ag-cc-roll' }, toAgent: { id: 'ag-pi-roll' } }
  })

  // 5. Switch back to Claude and send `/review src/app.ts` (unrecognized by builtin catalog):
  // inline handoff is delivered with explicit `contextPlacement: 'prepend'` and defanged history (AC5).
  await lifecycle.reassignSession('roll-session', { agentId: 'ag-cc-roll' })
  await runTurn('ag-cc-roll', 'claude-code', '/review src/app.ts')
  const reviewContextText = JSON.stringify(sentInputs[4].input.context)
  expect(reviewContextText).toContain('Resume on Pi after Claude turn')
  expect(sentInputs[4].input.contextMode).toBe('delta')
  expect(sentInputs[4].input.contextPlacement).toBe('prepend')

  // 6. Switch back to Pi (hPi2 at moderate 38K / 64K) with two 48KB workspace file:// text attachments:
  // path-manifest costing keeps headroom high so delta is delivered on hPi2 without dropping or rolling over (AC2).
  reportedUsedByContext.set(hPi2, 38_000)
  await lifecycle.reassignSession('roll-session', { agentId: 'ag-pi-roll' })
  const attachmentTurn = await runTurn('ag-pi-roll', 'pi-durable', 'Compare both workspace logs', [
    { type: 'file', url: pathToFileURL(fileA).href, mediaType: 'text/plain', filename: 'service-a.log' },
    { type: 'file', url: pathToFileURL(fileB).href, mediaType: 'text/plain', filename: 'service-b.log' }
  ])
  expect(sentInputs[5].contextId).toBe(hPi2)
  expect(sentInputs[5].input.contextMode).toBe('delta')
  expect(JSON.stringify(sentInputs[5].input.context)).toContain('/review src/app.ts')
  expect(
    getContextHandoffPart(messages.getSessionMessage('roll-session', attachmentTurn.user.id).data.parts ?? [])
  ).toMatchObject({
    type: 'data-handoff',
    data: { mode: 'delta', fromAgent: { id: 'ag-cc-roll' }, toAgent: { id: 'ag-pi-roll' } }
  })

  // 7. Overhead observations isolate Pi Durable / Claude Code entries by workspace ID, never sharing across workspaces.
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-roll-other', name: 'Other Workspace', path: '/other-ws', type: 'user', orderKey: 'a1' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({
      id: 'roll-session-other',
      agentId: 'ag-pi-roll',
      workspaceId: 'ws-roll-other',
      name: 'Other WS',
      orderKey: 'a1'
    })
    .run()
  const keyA = service['runtimeOverheadKey']({
    sessionId: 'roll-session',
    agentType: 'pi-durable'
  } as never)
  const keyB = service['runtimeOverheadKey']({
    sessionId: 'roll-session-other',
    agentType: 'pi-durable'
  } as never)
  expect(keyA).toBe('pi-durable:ws-roll')
  expect(keyB).toBe('pi-durable:ws-roll-other')
  expect(keyA).not.toBe(keyB)

  // 8. Switch back to Claude and run delta `/compact focus`: inline delta is suppressed cleanly (no extra prose in
  // `/compact` args, no data-handoff), AND `handoffSuppressed` keeps Claude's delta position before Pi's Step 6 turn
  // so the very next turn (`/model compare logs`, unrecognized slash chat) STILL receives Pi's undelivered delta!
  await lifecycle.reassignSession('roll-session', { agentId: 'ag-cc-roll' })
  const deltaCompactTurn = await runTurn('ag-cc-roll', 'claude-code', '/compact focus')
  expect(sentInputs[6].input.context).toBeUndefined()
  expect(
    getContextHandoffPart(messages.getSessionMessage('roll-session', deltaCompactTurn.user.id).data.parts ?? [])
  ).toBeUndefined()

  await runTurn('ag-cc-roll', 'claude-code', '/model compare logs')
  expect(sentInputs[7].input.context).toBeDefined()
  expect(sentInputs[7].input.contextMode).toBe('delta')
  expect(sentInputs[7].input.contextPlacement).toBe('prepend')
  expect(JSON.stringify(sentInputs[7].input.context)).toContain('Compare both workspace logs')

  // 9. Context-usage budgeting fails closed across native context mutations, failed refreshes, and
  // mid-read epoch changes; push-only connections stay strictly scoped by (contextId, modelId, epoch)
  // and never borrow session-wide readings from another retained or secondary-root context.
  const foreignUsage = {
    model: 'small-64k',
    revision: 'rev-foreign',
    contextWindow: 64_000,
    used: { tokens: 5_000, precision: 'estimated' as const },
    basis: 'current-context' as const
  }
  const lowUsage = {
    model: 'small-64k',
    revision: 'rev-low-1',
    contextWindow: 64_000,
    used: { tokens: 4_000, precision: 'estimated' as const },
    basis: 'current-context' as const
  }
  const ownUsage = {
    model: 'small-64k',
    revision: 'rev-own',
    contextWindow: 64_000,
    used: { tokens: 55_000, precision: 'estimated' as const },
    basis: 'current-context' as const
  }
  MockApplicationUtils.setService('CacheService', {
    getShared: () => ({
      sessionId: 'roll-session',
      modelId: 'test::small-64k',
      result: { status: 'confirmed', value: foreignUsage }
    }),
    setShared: () => {},
    deleteShared: () => {}
  })
  const entriesMap = (service as unknown as { entries: Map<string, unknown> }).entries
  const previousEntry = entriesMap.get('roll-session')
  try {
    // 9a. Pull-capable connection (Pi Durable / Claude Code):
    // confirmed low reading -> ordinary context mutation / unknown refresh -> pre-admission read fails closed.
    let pullResult:
      | { status: 'confirmed'; value: typeof lowUsage }
      | { status: 'unknown'; error: { operation: 'contextUsage'; code: string; message: string } } = {
      status: 'confirmed',
      value: lowUsage
    }
    const pullConn = {
      contextId: 'ctx-pull-isolated',
      getContextUsage: async () => pullResult
    } as never
    const pullEntry = {
      sessionId: 'roll-session',
      agentType: 'pi-durable',
      modelId: 'test::small-64k',
      contextUsageModel: 'test::small-64k',
      contextUsageEpoch: 1,
      runtimeState: { connection: { kind: 'connected', connection: pullConn } }
    } as never
    entriesMap.set('roll-session', pullEntry)

    // Live confirmed low reading succeeds on unchanged epoch, and persistContextUsage also sees it.
    service['persistContextUsage'](pullEntry, { status: 'confirmed', value: lowUsage })
    await expect(service['readConfirmedContextUsage'](pullEntry, pullConn, 'test::small-64k')).resolves.toEqual(
      lowUsage
    )

    // Ordinary native mutation emits context-changed / subsequent refresh returns unknown -> must NOT reuse lowUsage!
    service['persistContextUsage'](pullEntry, {
      status: 'unknown',
      error: { operation: 'contextUsage', code: 'context-changed', message: 'context head advanced' }
    })
    pullResult = {
      status: 'unknown',
      error: { operation: 'contextUsage', code: 'native-error', message: 'refresh failed' }
    }
    await expect(service['readConfirmedContextUsage'](pullEntry, pullConn, 'test::small-64k')).resolves.toBeUndefined()

    // Even if a live confirmed read resolves, a mid-read contextUsageEpoch bump rejects the stale reading.
    const inFlightRead = Promise.withResolvers<{ status: 'confirmed'; value: typeof ownUsage }>()
    const racingConn = {
      contextId: 'ctx-pull-isolated',
      getContextUsage: () => inFlightRead.promise
    } as never
    ;(
      pullEntry as unknown as { runtimeState: { connection: { kind: 'connected'; connection: unknown } } }
    ).runtimeState = { connection: { kind: 'connected', connection: racingConn } }
    const pendingRead = service['readConfirmedContextUsage'](pullEntry, racingConn, 'test::small-64k')
    ;(pullEntry as unknown as { contextUsageEpoch: number }).contextUsageEpoch = 2
    inFlightRead.resolve({ status: 'confirmed', value: ownUsage })
    await expect(pendingRead).resolves.toBeUndefined()

    // 9b. Push-only connection (ACP / Codex / Cursor without getContextUsage):
    // never borrows session-wide CacheService, scopes by (contextId, modelId, epoch), clears on non-confirmed events.
    const pushConn = { contextId: 'ctx-push-isolated' } as never
    const pushEntryBase = {
      sessionId: 'roll-session',
      agentType: 'codex',
      modelId: 'test::small-64k',
      contextUsageModel: 'test::small-64k',
      contextUsageEpoch: 1,
      runtimeState: { connection: { kind: 'connected', connection: pushConn } }
    }
    const pushEntry = pushEntryBase as never
    entriesMap.set('roll-session', pushEntry)

    await expect(service['readConfirmedContextUsage'](pushEntry, pushConn, 'test::small-64k')).resolves.toBeUndefined()
    service['persistContextUsage'](pushEntry, { status: 'confirmed', value: ownUsage })
    await expect(service['readConfirmedContextUsage'](pushEntry, pushConn, 'test::small-64k')).resolves.toEqual(
      ownUsage
    )

    // Different contextId or bumped contextUsageEpoch never borrows `ctx-push-isolated`'s cached reading.
    const otherPushConn = { contextId: 'ctx-other-branch' } as never
    await expect(
      service['readConfirmedContextUsage'](pushEntry, otherPushConn, 'test::small-64k')
    ).resolves.toBeUndefined()
    const bumpedPushEntry = { ...pushEntryBase, contextUsageEpoch: 2 } as never
    await expect(
      service['readConfirmedContextUsage'](bumpedPushEntry, pushConn, 'test::small-64k')
    ).resolves.toBeUndefined()

    // A non-confirmed event on `ctx-push-isolated` clears its cached reading immediately.
    service['persistContextUsage'](pushEntry, {
      status: 'unknown',
      error: { operation: 'contextUsage', code: 'context-changed', message: 'mutated' }
    })
    await expect(service['readConfirmedContextUsage'](pushEntry, pushConn, 'test::small-64k')).resolves.toBeUndefined()
  } finally {
    if (previousEntry !== undefined) entriesMap.set('roll-session', previousEntry)
    else entriesMap.delete('roll-session')
  }
})

it('preserves /private and arbitrary single-segment paths across inline handoff to local while defanging known and cached commands', async () => {
  dbh.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', orderKey: 'a0' }).run()
  dbh.db
    .insert(userModelTable)
    .values({
      id: 'test::model',
      providerId: 'test',
      modelId: 'model',
      name: 'Model',
      contextWindow: 64_000,
      maxOutputTokens: 4_096,
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentTable)
    .values([
      {
        id: 'ag-pi-path',
        type: 'pi-durable',
        name: 'Pi Path',
        instructions: '',
        model: 'test::model',
        configuration: { avatar: '🤖' },
        orderKey: 'a0'
      },
      {
        id: 'ag-local-path',
        type: 'local',
        name: 'Local Path',
        instructions: '',
        configuration: { avatar: '💻' },
        orderKey: 'a1'
      }
    ])
    .run()
  agentProviderService.setBindingTx(dbh.db, 'ag-local-path', {
    enabled: true,
    presetId: 'codex',
    executableOverride: process.execPath,
    args: ['fixture']
  })
  const localProviderId = agentProviderService.getBinding('ag-local-path')!.providerId
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'ws-path-handoff', name: 'Path Workspace', path: '/test-ws', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({
      id: 'path-handoff-session',
      agentId: 'ag-pi-path',
      workspaceId: 'ws-path-handoff',
      name: 'Path Handoff QA',
      orderKey: 'a0'
    })
    .run()

  let nextNative = 1
  let lastLocalEmit: ((event: AgentRuntimeEvent) => Promise<void>) | undefined
  let cachedCommands: Array<{ name: string; description: string; builtin: boolean; source: string }> | undefined
  const sentInputs: Array<{
    runtime: 'pi-durable' | 'local'
    contextId: string
    input: Extract<AgentRuntimeCommand, { message: unknown }>
  }> = []

  const registerDriver = (runtime: 'pi-durable' | 'local') => {
    runtimeDriverRegistry.register({
      type: runtime,
      ...(runtime === 'local' && { getExecutionId: () => 'test::model' }),
      validateSession: () => {},
      connect: async (connectInput: AgentRuntimeConnectInput) => {
        const queue = new AsyncEventQueue<{ event: AgentRuntimeEvent; consumed: () => void }>()
        let ctx =
          runtime === 'pi-durable'
            ? prepareDurableBranch(
                connectInput.sessionId,
                connectInput.branchHead,
                undefined,
                connectInput.excludeContextId
              )
            : dbh.db.transaction((tx) => {
                const allocation = resolveBranchContextAllocationTx(
                  tx,
                  connectInput.sessionId,
                  { kind: 'local', localProviderId },
                  connectInput.branchHead ?? ''
                )
                if (allocation.kind === 'reuse') return allocation.context
                const cutoff = allocation.hasVisibleHistory ? (connectInput.branchHead ?? null) : null
                return contexts.reserveBranchTx(tx, {
                  sessionId: connectInput.sessionId,
                  runtimeKind: 'local',
                  localProviderId,
                  status: 'pending',
                  ...(cutoff && { handoffCutoffMessageId: cutoff, handoffStatus: 'pending' as const })
                })
              })
        const emit = (event: AgentRuntimeEvent) => new Promise<void>((consumed) => queue.push({ event, consumed }))
        if (runtime === 'local') lastLocalEmit = emit
        return {
          get contextId() {
            return ctx.id
          },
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
          send: async (sendInput) => {
            if (!('message' in sendInput)) return
            const nativeId = ctx.nativeThreadId ?? `${runtime}-${nextNative++}`
            if (ctx.status !== 'active') {
              ctx = contexts.activateContext(ctx.id, nativeId, { supersedeSession: false }).activated
            }
            dbh.db
              .update(agentSessionMessageTable)
              .set({ inputContextId: ctx.id })
              .where(eq(agentSessionMessageTable.id, sendInput.message.id))
              .run()
            sentInputs.push({ runtime, contextId: ctx.id, input: sendInput })
            void (async () => {
              await emit({
                type: 'message-projection',
                projection: {
                  contextId: ctx.id,
                  messages: [
                    {
                      id: `reply-${sendInput.message.id}`,
                      role: 'assistant',
                      parts: [{ type: 'text', text: `${runtime} reply`, state: 'done' }]
                    }
                  ],
                  live: [`reply-${sendInput.message.id}`],
                  removed: [],
                  replaces: {}
                }
              })
              await emit({ type: 'turn-complete' })
            })()
          },
          close: async () => {
            queue.close()
          },
          reconcile: async () => 'current',
          retainWhileIdle: true
        }
      }
    })
  }
  registerDriver('pi-durable')
  registerDriver('local')

  const commandsCacheKey = AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('path-handoff-session')
  MockApplicationUtils.setService('AiStreamManager', {
    getInteractionWindow: () => undefined,
    drainRuntimeReply: async () => {},
    suspendUnadmittedRuntimeTurn: async () => {},
    startRuntimeTurn: () => {},
    broadcastTopicError: () => {},
    terminateHeldTopicStream: () => {},
    abort: () => {}
  })
  MockApplicationUtils.setService('CacheService', {
    getShared: (key: string) => (key === commandsCacheKey ? cachedCommands : undefined),
    setShared: (key: string, value: unknown) => {
      if (key === commandsCacheKey) {
        cachedCommands = value as typeof cachedCommands
      }
    },
    deleteShared: (key: string) => {
      if (key === commandsCacheKey) cachedCommands = undefined
    }
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', undefined)
  const service = new AgentSessionRuntimeService()
  MockApplicationUtils.setService('AgentSessionRuntimeService', service)
  vi.spyOn(agentSessionService, 'notifyReadModelChange').mockImplementation(() => {})
  const lifecycle = new AgentLifecycleService()

  onTestFinished(async () => {
    await service.closeSession('path-handoff-session')
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })

  async function runTurn(agentId: string, agentType: 'pi-durable' | 'local', text: string) {
    const snap: MessageSnapshot = { id: agentId, name: agentId, emoji: agentType === 'pi-durable' ? '🤖' : '💻' }
    const user = messages.saveMessage({
      sessionId: 'path-handoff-session',
      message: {
        role: 'user',
        status: 'success',
        messageSnapshot: snap,
        data: { parts: [{ type: 'text', text }] }
      }
    })
    const reply = messages.saveMessage({
      sessionId: 'path-handoff-session',
      parentId: user.id,
      message: { role: 'assistant', status: 'pending', messageSnapshot: snap, data: { parts: [] } }
    })
    const turn = service.beginTurn({
      sessionId: 'path-handoff-session',
      topicId: 'agent-session:path-handoff-session',
      agentId,
      agentType,
      modelId: 'test::model',
      assistantMessageId: reply.id,
      userMessage: user,
      messageSnapshot: snap
    })
    const source = service.openTurnStream({
      sessionId: 'path-handoff-session',
      turnId: turn.turnId,
      signal: turn.abortController.signal
    })
    if (source.kind !== 'messages') throw new Error('Expected message stream')
    const result = await pipeMessageStream(
      source,
      turn.abortController.signal,
      { id: reply.id, role: 'assistant' },
      () => {},
      () => {},
      () => {}
    )
    expect(result.threw).toBeUndefined()
    for (const listener of turn.listeners) {
      await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
    }
    return { user, reply }
  }

  // 1. Seed history on Pi Durable with /private, /data, /scratch, /tmp, and slash commands.
  await runTurn(
    'ag-pi-path',
    'pi-durable',
    'Working directory is /private and output goes to /data and /scratch (also /tmp); earlier we ran /compact, /review, and /custom-cmd'
  )

  // 2. Reassign to local (clears slash-command cache) -> cold-start full inline handoff.
  await lifecycle.reassignSession('path-handoff-session', { agentId: 'ag-local-path' })
  await runTurn('ag-local-path', 'local', 'Use the exact working directory from earlier')
  expect(sentInputs[1].runtime).toBe('local')
  expect(sentInputs[1].input.context).toBeDefined()
  const fullContextText = JSON.stringify(sentInputs[1].input.context)
  expect(fullContextText).toContain('/private')
  expect(fullContextText).toContain('/data')
  expect(fullContextText).toContain('/scratch')
  expect(fullContextText).toContain('/tmp')
  expect(fullContextText).not.toContain('/\u2060private')
  expect(fullContextText).not.toContain('/\u2060data')
  expect(fullContextText).not.toContain('/\u2060scratch')
  expect(fullContextText).not.toContain('/\u2060tmp')
  expect(fullContextText).toContain('/\u2060compact')
  expect(fullContextText).toContain('/\u2060review')
  expect(fullContextText).toContain('/custom-cmd')
  expect(fullContextText).not.toContain('/\u2060custom-cmd')

  // 3. Switch back to Pi Durable -> out-of-band delta must not contain U+2060.
  await lifecycle.reassignSession('path-handoff-session', { agentId: 'ag-pi-path' })
  await runTurn('ag-pi-path', 'pi-durable', 'Check /private, /data, /compact, and /custom-cmd on Pi')
  expect(sentInputs[2].runtime).toBe('pi-durable')
  expect(sentInputs[2].input.context).toBeDefined()
  expect(JSON.stringify(sentInputs[2].input.context)).not.toContain('\u2060')

  // 4. Switch back to local with live advertised /custom-cmd -> delta defangs /custom-cmd and /compact while preserving paths.
  await lifecycle.reassignSession('path-handoff-session', { agentId: 'ag-local-path' })
  await service.closeSession('path-handoff-session')
  lastLocalEmit = undefined
  await service['ensureSessionConnection']('path-handoff-session')
  expect(lastLocalEmit).toBeDefined()
  await lastLocalEmit!({
    type: 'supported-commands',
    commands: [{ name: 'custom-cmd', description: 'Custom', argumentHint: '' }]
  })
  await runTurn('ag-local-path', 'local', 'Mention /custom-cmd on /private and /data')
  expect(sentInputs[3].runtime).toBe('local')
  expect(sentInputs[3].input.context).toBeDefined()
  expect(sentInputs[3].input.contextMode).toBe('delta')
  const deltaContextText = JSON.stringify(sentInputs[3].input.context)
  expect(deltaContextText).toContain('/private')
  expect(deltaContextText).toContain('/data')
  expect(deltaContextText).not.toContain('/\u2060private')
  expect(deltaContextText).not.toContain('/\u2060data')
  expect(deltaContextText).toContain('/\u2060compact')
  expect(deltaContextText).toContain('/\u2060custom-cmd')
})
