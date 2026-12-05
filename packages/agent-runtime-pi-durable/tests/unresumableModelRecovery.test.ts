import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { awaitWithContext, BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { copyJson, type JsonRepresentation } from '@earendil-works/chord/json'
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall
} from '@earendil-works/pi-ai'
import {
  AssistantEntry,
  createRegistry,
  defineExtension,
  defineTask,
  defineTool,
  GenerationTask,
  Harness,
  InboxDoc,
  LiveDoc,
  ToolResultEntry
} from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { obj } from '@earendil-works/pi-schema'
import { expect, it, onTestFinished } from 'vitest'

import { encodeEntry } from '@cherrystudio/agent-behavior'
import { createScriptedHost } from '@cherrystudio/agent-behavior/testing'
import { runtimeId, type OperationResult } from '@cherrystudio/agent-runtime'

import { abortConversationSubtree, createPiDurableRuntime, readDurableWork } from '../src'

function confirmed<T>(result: OperationResult<T>): T {
  if (result.status !== 'confirmed') throw new Error(result.error.message)
  return result.value
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  onTestFinished(resolve)
  return { promise, resolve }
}

const hostSettings = {
  goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
  autonomy: 'auto' as const,
  permissionMode: 'default' as const,
  attendance: 'stream' as const,
  maxBackground: 2,
  offloadThreshold: 4000
}

// Catches interrupted partial generations failing to record `no_model` with detail or dropping partial text.
it('converts partial output and records unanswered/no_model with detail when aborted across request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-abort-partial-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'session.sqlite')
  const ctx = BACKGROUND_CONTEXT

  const models = createModels()
  const baseFaux = fauxProvider()
  const partialMessage = fauxAssistantMessage('partial reply before model delete')
  const streamPartial = (_model: unknown, _context: unknown, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream()
    queueMicrotask(() => {
      stream.push({ type: 'start', partial: partialMessage })
      stream.push({
        type: 'text_delta',
        contentIndex: 0,
        delta: 'partial reply before model delete',
        partial: partialMessage
      })
    })
    options?.signal?.addEventListener(
      'abort',
      () => {
        stream.push({
          type: 'error',
          reason: 'aborted',
          error: fauxAssistantMessage('partial reply before model delete', { stopReason: 'aborted' })
        })
        stream.end()
      },
      { once: true }
    )
    return stream
  }
  const customProvider = {
    ...baseFaux.provider,
    stream: streamPartial,
    streamSimple: streamPartial
  }
  models.setProvider(customProvider)

  const options = {
    models,
    registry: createRegistry(),
    settings: { progress: { partialIntervalMs: 1 }, retry: { enabled: false, resumeInterrupted: true } }
  }
  const h1 = await Harness.open(await openNodeSqliteStorage(file), options, ctx)
  const conversation = await h1.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
    ctx
  )
  const submission = await conversation.submit({ type: 'input', content: 'Hello', requestId: 'u1' }, ctx)
  await expect
    .poll(() =>
      h1.commit(async (tx) => (await tx.doc(LiveDoc, conversation.id)).generation?.message !== undefined, ctx)
    )
    .toBe(true)
  await h1.close(ctx)

  const h2 = await Harness.open(
    await openNodeSqliteStorage(file),
    { models: createModels(), registry: createRegistry() },
    ctx
  )
  onTestFinished(() => h2.close(ctx))

  const { markedTasks } = await abortConversationSubtree(
    h2,
    conversation.id,
    { reason: 'no_model', detail: 'Model faux/faux-1 was removed' },
    ctx
  )
  expect(markedTasks).toHaveLength(1)
  h2.resume()
  const settledTask = await h2.waitForTask(markedTasks[0], ctx)
  expect(settledTask.state.outcome).toMatchObject({
    status: 'failed',
    error: { message: 'Model faux/faux-1 was removed', detail: { reason: 'no_model' } }
  })

  expect(await h2.commit((tx) => tx.submission(submission.id), ctx)).toMatchObject({
    status: 'unanswered',
    reason: 'no_model',
    detail: 'Model faux/faux-1 was removed'
  })

  const reopened = (await h2.conversation(conversation.id, ctx))!
  const entries = (await reopened.entries({}, 100, undefined, ctx)).items
  const assistant = entries.find((entry) => AssistantEntry.is(entry))
  expect(assistant).toBeDefined()
  expect((assistant!.model![0] as { stopReason?: string }).stopReason).toBe('aborted')
})

// Catches unstarted/interrupted tools executing on recovery, broken transcripts, or lost queued follow-ups.
it('aborts tool-round tasks with aborted tool results without running remaining tools and keeps follow-ups', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-abort-tools-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'session.sqlite')
  const ctx = BACKGROUND_CONTEXT

  const ranBeforeCrash: string[] = []
  const ranOnRecovery: string[] = []
  const bEntered = gate()
  const makeRegistry = (ran: string[], blockB: boolean) => {
    const registry = createRegistry()
    registry.install(
      defineExtension({
        name: 'tools-ext',
        tools: [
          defineTool({
            name: 'tool_a',
            description: 'Tool A',
            parameters: obj({}),
            async execute() {
              ran.push('a')
              return { output: [{ type: 'text', text: 'result A' }] }
            }
          }),
          defineTool({
            name: 'tool_b',
            description: 'Tool B',
            parameters: obj({}),
            async execute(_args, _api, context) {
              ran.push('b')
              if (blockB) {
                bEntered.resolve()
                await awaitWithContext(new Promise<void>(() => {}), context)
              }
              return { output: [{ type: 'text', text: 'result B' }] }
            }
          }),
          defineTool({
            name: 'tool_c',
            description: 'Tool C',
            parameters: obj({}),
            async execute() {
              ran.push('c')
              return { output: [{ type: 'text', text: 'result C' }] }
            }
          })
        ]
      })
    )
    return registry
  }

  const models1 = createModels()
  const faux1 = fauxProvider()
  models1.setProvider(faux1.provider)
  faux1.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('tool_a', {}, { id: 'call-a' }),
        fauxToolCall('tool_b', {}, { id: 'call-b' }),
        fauxToolCall('tool_c', {}, { id: 'call-c' })
      ],
      { stopReason: 'toolUse' }
    )
  ])

  const h1 = await Harness.open(
    await openNodeSqliteStorage(file),
    { models: models1, registry: makeRegistry(ranBeforeCrash, true), settings: { toolExecution: 'sequential' } },
    ctx
  )
  const conversation = await h1.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
    ctx
  )
  const u1 = await conversation.submit({ type: 'input', content: 'run tools', requestId: 'u1' }, ctx)
  await bEntered.promise
  const u2 = await conversation.submit(
    { type: 'input', content: 'queued followup', whenBusy: 'followUp', requestId: 'u2' },
    ctx
  )
  await h1.close(ctx)
  expect(ranBeforeCrash).toEqual(['a', 'b'])

  const h2 = await Harness.open(
    await openNodeSqliteStorage(file),
    { models: createModels(), registry: makeRegistry(ranOnRecovery, false) },
    ctx
  )
  const { markedTasks } = await abortConversationSubtree(
    h2,
    conversation.id,
    { reason: 'no_model', detail: 'Saved model deleted' },
    ctx
  )
  h2.resume()
  await Promise.all(markedTasks.map((id) => h2.waitForTask(id, ctx)))
  expect(ranOnRecovery).toEqual([])

  expect(await h2.commit((tx) => tx.submission(u1.id), ctx)).toMatchObject({
    status: 'unanswered',
    reason: 'no_model',
    detail: 'Saved model deleted'
  })
  const queuedInInbox = await h2.commit(
    async (tx) => (await tx.doc(InboxDoc, conversation.id)).items.map((item) => item.id),
    ctx
  )
  expect(queuedInInbox).toEqual([u2.id])

  const reopened2 = (await h2.conversation(conversation.id, ctx))!
  const toolResults = (await reopened2.entries({ order: 'ascending' }, 100, undefined, ctx)).items
    .filter((entry) => ToolResultEntry.is(entry))
    .map((entry) => {
      const msg = entry.model![0] as { toolCallId: string; isError: boolean }
      return { toolCallId: msg.toolCallId, isError: msg.isError }
    })
  expect(toolResults).toEqual([
    { toolCallId: 'call-a', isError: false },
    { toolCallId: 'call-b', isError: true },
    { toolCallId: 'call-c', isError: true }
  ])

  // Switch the same native conversation to M2 and verify follow-up + new turns succeed with the repaired transcript.
  await h2.close(ctx)
  const models3 = createModels()
  const faux2 = fauxProvider({ models: [{ id: 'faux-2', name: 'Faux 2' }] })
  models3.setProvider(faux2.provider)
  let seenToolResults: string[] = []
  faux2.setResponses([
    fauxAssistantMessage('followup U2 on M2'),
    (prompt) => {
      seenToolResults = prompt.messages
        .filter((m) => m.role === 'toolResult')
        .map((m) => (m as { toolCallId: string }).toolCallId)
      return fauxAssistantMessage('continued on M2')
    }
  ])
  const h3 = await Harness.open(
    await openNodeSqliteStorage(file),
    { models: models3, registry: makeRegistry([], false) },
    ctx
  )
  onTestFinished(() => h3.close(ctx))
  const c3 = (await h3.conversation(conversation.id, ctx))!
  await c3.configure({ model: { provider: 'faux', modelId: 'faux-2' } }, ctx)
  const u3 = await c3.submit({ type: 'input', content: 'next turn on M2', requestId: 'u3' }, ctx)
  h3.resume()
  expect(await u3.wait(ctx)).toMatchObject({ status: 'done' })
  expect(seenToolResults).toEqual(expect.arrayContaining(['call-a', 'call-b', 'call-c']))
})

// Catches missing models in interrupted or future-scheduled retry states sleeping until backoff expires or losing `detail`.
it('fails fast with no_model detail when resuming future retry without the model', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-retry-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'session.sqlite')
  const ctx = BACKGROUND_CONTEXT
  const models1 = createModels()
  const faux1 = fauxProvider()
  models1.setProvider(faux1.provider)

  const started = gate()
  faux1.setResponses([
    async (_prompt, call) => {
      started.resolve()
      await awaitWithContext(new Promise<void>(() => {}), { ...ctx, abortSignal: call?.signal })
      return fauxAssistantMessage('unreachable')
    }
  ])

  const h1 = await Harness.open(await openNodeSqliteStorage(file), { models: models1, registry: createRegistry() }, ctx)
  const conversation = await h1.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
    ctx
  )
  const sub = await conversation.submit({ type: 'input', content: 'hello', requestId: 'u1' }, ctx)
  await started.promise
  await h1.close(ctx)

  const editStorage = await openNodeSqliteStorage(file)
  const page = await editStorage.scanTasks({ conversationId: conversation.id, status: 'pending' }, 10, undefined, ctx)
  const rec = page.items[0]
  await editStorage.commit(
    [
      [
        {
          type: 'task',
          value: {
            ...rec,
            state: {
              status: 'running',
              checkpoint: {
                phase: 'retry',
                attempt: 1,
                until: Date.now() + 60_000,
                poll: {
                  model: { provider: 'faux', modelId: 'faux-1' },
                  cutoff: 1,
                  handle: 'poll-1'
                }
              }
            }
          }
        }
      ]
    ],
    () => {},
    ctx
  )
  await editStorage.close(ctx)

  const h2 = await Harness.open(
    await openNodeSqliteStorage(file),
    {
      models: createModels(),
      registry: createRegistry(),
      settings: { retry: { enabled: false, resumeInterrupted: true } }
    },
    ctx
  )
  onTestFinished(() => h2.close(ctx))
  const before = Date.now()
  h2.resume()
  const reopenedSub = (await h2.submission(sub.id, ctx))!
  const record = await reopenedSub.wait(ctx)
  expect(Date.now() - before).toBeLessThan(2000)
  expect(record).toMatchObject({
    status: 'unanswered',
    reason: 'no_model',
    detail: 'Model faux/faux-1 is not available'
  })
})

// Catches `GenerationTask.abort` overwriting an already-answered submission during `yield`.
it('preserves done outcome when abortTask with abortFailure runs in yield phase', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-yield-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'session.sqlite')
  const ctx = BACKGROUND_CONTEXT
  const models = createModels()
  const faux = fauxProvider()
  models.setProvider(faux.provider)
  faux.setResponses([fauxAssistantMessage('already answered')])

  const h1 = await Harness.open(await openNodeSqliteStorage(file), { models, registry: createRegistry() }, ctx)
  const conversation = await h1.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
    ctx
  )
  const sub = await conversation.submit({ type: 'input', content: 'hello', requestId: 'u1' }, ctx)
  h1.resume()
  expect(await sub.wait(ctx)).toMatchObject({ status: 'done' })
  const reopened1 = (await h1.conversation(conversation.id, ctx))!
  const answerEntry = (await reopened1.entries({}, 100, undefined, ctx)).items.find((entry) =>
    AssistantEntry.is(entry)
  )!
  await h1.close(ctx)

  const editStorage = await openNodeSqliteStorage(file)
  const page = await editStorage.scanTasks({ conversationId: conversation.id }, 10, undefined, ctx)
  const rec = page.items.find((item) => item.kind === GenerationTask.definition.name)!
  await editStorage.commit(
    [
      [
        {
          type: 'task',
          value: {
            ...rec,
            state: { status: 'running', checkpoint: { phase: 'yield', answer: answerEntry.id, tasks: [] } }
          }
        }
      ]
    ],
    () => {},
    ctx
  )
  await editStorage.close(ctx)

  const h2 = await Harness.open(
    await openNodeSqliteStorage(file),
    { models: createModels(), registry: createRegistry() },
    ctx
  )
  onTestFinished(() => h2.close(ctx))
  await h2.abortTask(rec.id, ctx, { failure: { reason: 'no_model', detail: 'Should not fail yield' } })
  h2.resume()
  const finished = await h2.waitForTask(rec.id, ctx)
  expect(finished.state.outcome).toMatchObject({ status: 'aborted' })
  const record = await h2.commit((tx) => tx.submission(sub.id), ctx)
  expect(record).toMatchObject({ status: 'done' })
})

// Catches dormant queued follow-ups forcing desktop recovery when no placed inputs or live tasks exist.
it('excludes dormant queued follow-ups from readDurableWork when nothing is placed or running', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-dormant-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'session.sqlite')
  const ctx = BACKGROUND_CONTEXT
  const models = createModels()
  const faux = fauxProvider()
  models.setProvider(faux.provider)
  const started = gate()
  const release = gate()
  faux.setResponses([
    async () => {
      started.resolve()
      await release.promise
      return fauxAssistantMessage('Upstream failed', { stopReason: 'error', errorMessage: 'boom' })
    }
  ])
  const h = await Harness.open(await openNodeSqliteStorage(file), { models, registry: createRegistry() }, ctx)
  const conversation = await h.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
    ctx
  )
  const first = await conversation.submit({ type: 'input', content: 'first', requestId: 'u1' }, ctx)
  await started.promise
  const queued = await conversation.submit(
    { type: 'input', content: 'paused follow-up', whenBusy: 'followUp', requestId: 'q-only' },
    ctx
  )
  release.resolve()
  h.resume()
  await first.wait(ctx)
  await conversation.waitForIdle(ctx)
  expect((await queued.status(ctx)).status).toBe('queued')
  await h.close(ctx)

  const readStorage = await openNodeSqliteStorage(file)
  onTestFinished(() => readStorage.close(ctx))
  const work = await readDurableWork(readStorage)
  expect(work.roots.size).toBe(0)
  expect(work.executingRoots.size).toBe(0)
})

const ownerTask = defineTask<null, { phase: 'run' }, null>({
  name: 'test.subagent.owner',
  version: 1,
  initial: () => ({ phase: 'run' }),
  phases: {
    async run(_task, api, context) {
      await api.commit(async () => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context)
    }
  },
  async abort(_task, api, context) {
    await api.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), context)
  }
})

// Catches unavailable subagent models crashing shared recovery instead of failing only the child with no_model.
it('settles unavailable subagent during bind without failing the healthy parent root', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-subagent-missing-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'session.sqlite')
  const unresumable: string[] = []
  const faux = fauxProvider()
  const models1 = createModels()
  models1.setProvider(faux.provider)
  const registry1 = createRegistry()
  registry1.install(defineExtension({ name: 'test-owners', tasks: [ownerTask] }))

  const h1 = await Harness.open(
    await openNodeSqliteStorage(file),
    { models: models1, registry: registry1 },
    BACKGROUND_CONTEXT
  )
  const parent = await h1.createConversation(
    { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
    BACKGROUND_CONTEXT
  )
  const childTask = await h1.commit(async (tx) => {
    const taskId = await tx.createTask(ownerTask, null, {
      conversationId: parent.id,
      ownership: { kind: 'conversation' }
    })
    const child = await tx.createConversation({ ownership: { kind: 'task', taskId } })
    const origin = encodeEntry(
      {
        type: 'subagent-origin',
        value: {
          parentToolCallId: 'spawn',
          fork: false,
          description: 'Child',
          modelKey: 'deleted/deleted:deleted-1'
        }
      },
      'origin'
    )
    await tx.appendEntry(child.id, copyJson(origin) as JsonRepresentation<ReturnType<typeof encodeEntry>>)
    return { taskId, child }
  }, BACKGROUND_CONTEXT)
  const childConv = (await h1.conversation(childTask.child.id, BACKGROUND_CONTEXT))!
  await childConv.configure({ model: { provider: 'deleted', modelId: 'deleted-1' } }, BACKGROUND_CONTEXT)
  const childSub = await childConv.submit(
    { type: 'input', content: 'child prompt', requestId: 'child-1' },
    BACKGROUND_CONTEXT
  )
  await h1.close(BACKGROUND_CONTEXT)

  const models2 = createModels()
  const faux2 = fauxProvider()
  models2.setProvider(faux2.provider)
  faux2.setResponses([fauxAssistantMessage('parent ok')])

  const scanStorage = await openNodeSqliteStorage(file)
  const work = await readDurableWork(scanStorage)
  await scanStorage.close(BACKGROUND_CONTEXT)

  const registry2 = createRegistry()
  registry2.install(defineExtension({ name: 'test-owners', tasks: [ownerTask] }))
  const runtime = confirmed(
    await createPiDurableRuntime({
      backendId: runtimeId('subagent-missing'),
      openStorage: () => openNodeSqliteStorage(file),
      harness: { models: models2, registry: registry2 },
      behavior: {
        host: createScriptedHost({ settings: hostSettings }),
        recovery: work,
        owns: () => true,
        configureRoot: () => ({ model: { provider: 'faux', modelId: 'faux-1' } }),
        configureChild: () => ({ unavailableModel: 'Subagent model deleted/deleted-1 is unavailable' }),
        onUnresumableThread: (thread) => {
          unresumable.push(thread)
        }
      }
    })
  )
  onTestFinished(async () => {
    await runtime.shutdown()
  })

  confirmed(await runtime.resume())
  await runtime.settled()

  expect(unresumable).toContain(String(childTask.child.id))
  const childRecord = await runtime.durable.commit((tx) => tx.submission(childSub.id), BACKGROUND_CONTEXT)
  expect(childRecord).toMatchObject({
    status: 'unanswered',
    reason: 'no_model',
    detail: 'Subagent model deleted/deleted-1 is unavailable'
  })
})
