import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import {
  createRegistry,
  createSession,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  hookTask,
  InboxDoc,
  LiveDoc,
  settleMissingModelRun,
  ToolResultEntry
} from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { obj } from '@earendil-works/pi-schema'
import { expect, it } from 'vitest'

import { nonterminalTaskStates, readDurableWork, recoveryIndex } from '../src/recovery'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

// A generation-task ID changes after tools; submissions must retain the consuming run across that handover.
it('binds steers at consumption, retains run usage identity, and reopens without replaying work', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-runs-'))
  const path = join(directory, 'store.sqlite')
  const reached = gate()
  const release = gate()
  const faux = fauxProvider()
  const models = createModels()
  models.setProvider(faux.provider)
  const registry = createRegistry()
  registry.install(
    defineExtension({
      name: 'hold',
      tools: [
        defineTool({
          name: 'hold',
          description: 'Wait',
          parameters: obj({}),
          replay: 'safe',
          async execute() {
            reached.resolve()
            await release.promise
            return { output: [{ type: 'text', text: 'ready' }] }
          }
        })
      ]
    })
  )
  const options = { models, registry }
  let harness = await Harness.open(await openNodeSqliteStorage(path), options, context)
  try {
    const conversation = await harness.createConversation(
      {
        ownership: { kind: 'ownerless' },
        agent: {
          model: { provider: 'faux', modelId: 'faux-1' }
        }
      },
      context
    )
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage('first answer'),
      fauxAssistantMessage('next answer')
    ])
    const first = await conversation.submit({ type: 'input', content: 'start' }, context)
    await reached.promise
    const start = await first.status(context)
    expect(start.type === 'input' && start.runId).toEqual(
      (await harness.snapshot(LiveDoc, conversation.id, context))!.run!.id
    )
    const steer = await conversation.submit({ type: 'input', content: 'correction', whenBusy: 'steer' }, context)
    expect(await steer.status(context)).not.toHaveProperty('runId')
    release.resolve()
    await first.wait(context)
    const end = await steer.wait(context)
    expect(end).toMatchObject({ status: 'done', runId: start.type === 'input' ? start.runId : undefined })
    const late = await conversation.submit({ type: 'input', content: 'late correction', whenBusy: 'steer' }, context)
    const later = await late.wait(context)
    expect(later.type === 'input' && later.runId).not.toEqual(start.type === 'input' && start.runId)
    const entries = (await conversation.entries({ order: 'ascending' }, 100, undefined, context)).items
    expect(entries.filter((entry) => entry.kind === 'pi.assistant').map((entry) => entry.data)).toEqual([
      { runId: start.type === 'input' && start.runId },
      { runId: start.type === 'input' && start.runId },
      { runId: later.type === 'input' && later.runId }
    ])
    await harness.close(context)
    harness = await Harness.open(await openNodeSqliteStorage(path), options, context)
    expect(await (await harness.submission(steer.id, context))!.status(context)).toEqual(end)
    expect(await (await harness.submission(late.id, context))!.status(context)).toEqual(later)
    expect(faux.state.callCount).toBe(3)
  } finally {
    release.resolve()
    await harness.close(context)
    await rm(directory, { recursive: true, force: true })
  }
})

it('retains the consuming run when a request fails before producing an assistant entry', async () => {
  const { MemoryStorage } = await import('@earendil-works/pi-durable')
  const harness = await Harness.open(
    new MemoryStorage(),
    { models: createModels(), registry: createRegistry() },
    context
  )
  try {
    const conversation = await harness.createConversation({ ownership: { kind: 'ownerless' } }, context)
    const input = await conversation.submit({ type: 'input', content: 'no model' }, context)
    const result = await input.wait(context)
    expect(result).toMatchObject({ status: 'unanswered', reason: 'no_model', runId: expect.any(Number) })
    expect(
      (await conversation.entries({ order: 'ascending' }, 100, undefined, context)).items.filter(
        (entry) => entry.kind === 'pi.assistant'
      )
    ).toEqual([])
  } finally {
    await harness.close(context)
  }
})

it.each([false, true])('settles a handed-over generation and keeps committed work (answer: %s)', async (answered) => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-missing-model-'))
  const path = join(directory, 'store.sqlite')
  const reached = gate()
  const owned = defineTask<null, { phase: 'wait' }, null>({
    name: 'await-host',
    version: 1,
    initial: () => ({ phase: 'wait' }),
    phases: {
      async wait(_task, _api, { abortSignal }) {
        reached.resolve()
        abortSignal!.throwIfAborted()
        await new Promise<never>((_resolve, reject) =>
          abortSignal!.addEventListener('abort', () => reject(abortSignal!.reason), { once: true })
        )
      }
    },
    async abort(_task, api, ctx) {
      await api.commit(async () => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx)
    }
  })
  const registry = createRegistry()
  let rounds = 0
  registry.install(
    defineExtension({
      name: 'held-work',
      tasks: [owned],
      hooks: [
        hook(
          GenerationTask,
          answered
            ? { onYield: () => ({ kind: 'tasks', tasks: [hookTask(owned, null)] }) }
            : { afterTools: () => (++rounds === 2 ? { tasks: [hookTask(owned, null)] } : undefined) }
        )
      ],
      tools: [
        defineTool({
          name: 'read',
          description: 'Read a committed result',
          parameters: obj({}),
          replay: 'safe',
          execute: async () => ({ output: [{ type: 'text', text: 'committed tool result' }] })
        })
      ]
    })
  )
  const faux = fauxProvider()
  const models = createModels()
  models.setProvider(faux.provider)
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('read', {}), { stopReason: 'toolUse' }),
    answered
      ? fauxAssistantMessage('committed answer')
      : fauxAssistantMessage(fauxToolCall('read', {}), { stopReason: 'toolUse' })
  ])
  const harness = await Harness.open(await openNodeSqliteStorage(path), { models, registry }, context)
  try {
    const conversation = await harness.createConversation(
      { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
      context
    )
    const first = await conversation.submit({ type: 'input', content: 'start' }, context)
    await reached.promise
    const followups = [
      await conversation.submit({ type: 'input', content: 'next', whenBusy: 'followUp' }, context),
      await conversation.submit({ type: 'input', content: 'later', whenBusy: 'followUp' }, context)
    ]
    const { run } = (await harness.snapshot(LiveDoc, conversation.id, context))!
    expect(run!.taskId).not.toBe(run!.id)
    const history = (await conversation.entries({ order: 'ascending' }, 100, undefined, context)).items
    expect(history.find(ToolResultEntry.is)?.model).toEqual([
      expect.objectContaining({ content: [{ type: 'text', text: 'committed tool result' }] })
    ])
    if (answered)
      expect(history.find(({ id }) => id === run!.yield?.answer)?.model).toEqual([
        expect.objectContaining({ content: [{ type: 'text', text: 'committed answer' }] })
      ])
    const pending = await Promise.all(followups.map((followup) => followup.status(context)))
    expect(pending.map(({ status }) => status)).toEqual(['queued', 'queued'])
    const [child] = await harness.commit(async (tx) => (await tx.scanTasks({ kind: 'await-host' }, 10)).items, context)
    expect(child.owner).toBe(run!.taskId)
    await harness.close(context)

    const storage = await openNodeSqliteStorage(path)
    const session = createSession(storage)
    try {
      const cause = { modelId: 'catalog::deleted', message: "Model with id 'catalog/deleted' not found" }
      const held = { status: 'completed', result: 'held outcome' } as const
      if (answered)
        await session.commit((tx) => {
          ;(tx as typeof tx & { setTask(record: typeof child): void }).setTask({
            ...child,
            memos: undefined,
            state: { status: 'completing', outcome: held }
          })
        }, context)
      await expect(
        session.commit((tx) => settleMissingModelRun(tx, conversation.id, run!.id!, cause), context)
      ).resolves.toBe(false)
      await expect(
        session.commit((tx) => settleMissingModelRun(tx, conversation.id, run!.taskId, cause), context)
      ).resolves.toBe(true)
      expect(await storage.task(run!.taskId, context)).toMatchObject({
        state: {
          status: 'terminal',
          outcome: {
            status: 'failed',
            error: { message: cause.message, detail: { reason: 'no_model', catalogCause: cause } }
          }
        }
      })
      expect(await storage.task(child.id, context)).toMatchObject({ state: { status: 'terminal' } })
      if (answered) expect((await storage.task(child.id, context))?.state.outcome).toEqual(held)
      for (const status of nonterminalTaskStates)
        expect((await storage.scanTasks({ status }, 10, undefined, context)).items).toEqual([])
      expect(await storage.submission(first.id, context)).toMatchObject(
        answered
          ? { status: 'done', answer: run!.yield!.answer }
          : { status: 'unanswered', reason: 'no_model', detail: cause.message }
      )
      expect(
        (await storage.scanEntries({ conversationId: conversation.id, order: 'ascending' }, 100, undefined, context))
          .items
      ).toEqual(history)
      const request = defineDoc({
        kind: 'cherry.desktop-request',
        version: 1,
        scope: 'conversation',
        history: 'latest',
        fork: 'initial',
        checkpointWhen: () => false,
        initial: (): { request: { modelId: string } | null } => ({ request: null })
      })
      await session.commit(async (tx) => {
        ;(await tx.doc(request, conversation.id)).request = { modelId: cause.modelId }
        const index = await tx.doc(recoveryIndex)
        index.initialized = true
        index.behavior[conversation.id] = true
      }, context)
      const reopened = await openNodeSqliteStorage(path)
      try {
        const root = String(conversation.id)
        const submitted = await reopened.submission(first.id, context)
        expect(submitted).toMatchObject(
          answered
            ? { status: 'done', answer: run!.yield!.answer }
            : { status: 'unanswered', reason: 'no_model', detail: cause.message }
        )
        const scope = { kind: 'conversation' as const, conversationId: conversation.id }
        const inbox = (await reopened.findDocument({ scope, kind: InboxDoc.definition.kind }, 'current', context))!
        const queue = (await reopened.document(inbox.id, 'current', context))!.value as ReturnType<
          typeof InboxDoc.definition.initial
        >
        expect(queue.items.map(({ id }) => id)).toEqual(followups.map(({ id }) => id))
        expect(await Promise.all(queue.items.map(({ id }) => reopened.submission(id, context)))).toEqual(pending)
        const checkedKeys: string[] = []
        const unavailable = await readDurableWork(reopened, undefined, (key) => {
          checkedKeys.push(key)
          return key !== cause.modelId
        })
        expect([...unavailable.roots.keys()]).not.toContain(root)
        expect(unavailable.hasSuppressedWork).toBe(true)
        expect(checkedKeys).toContain(cause.modelId)
        expect([...(await readDurableWork(reopened, undefined, () => true)).roots.keys()]).toContain(root)
        expect(await Promise.all(queue.items.map(({ id }) => reopened.submission(id, context)))).toEqual(pending)
      } finally {
        await reopened.close(context)
      }
      if (!answered) {
        await session.commit(async (tx) => {
          delete (await tx.doc(LiveDoc, conversation.id)).catalogFailureTaskId
        }, context)
        const legacy = await readDurableWork(storage, undefined, (key) => key !== cause.modelId)
        expect([...legacy.roots.keys()]).not.toContain(String(conversation.id))
        expect(legacy.hasSuppressedWork).toBe(true)
      }
      await session.commit(async (tx) => {
        const inbox = await tx.doc(InboxDoc, conversation.id)
        inbox.items = []
        for (const followup of followups)
          tx.settleSubmission(followup.id, { status: 'unanswered', reason: 'withdrawn' })
      }, context)
      if (!answered) expect((await readDurableWork(storage, undefined, () => false)).roots.size).toBe(0)
    } finally {
      await session.close(context)
    }
    if (answered) {
      faux.setResponses([fauxAssistantMessage('normal answer')])
      const reopened = await Harness.open(
        await openNodeSqliteStorage(path),
        { models, registry: createRegistry() },
        context
      )
      try {
        const resumed = (await reopened.conversation(conversation.id, context))!
        const next = await resumed.submit({ type: 'input', content: 'same saved model' }, context)
        expect(await next.wait(context)).toMatchObject({ status: 'done' })
        expect(await reopened.snapshot(LiveDoc, conversation.id, context)).not.toHaveProperty('catalogFailureTaskId')
      } finally {
        await reopened.close(context)
      }
    }
  } finally {
    await harness.close(context)
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps committed nested output when the outer tool is interrupted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'durable-nested-result-'))
  const path = join(directory, 'store.sqlite')
  const registry = createRegistry()
  registry.install(
    defineExtension({
      name: 'nested-result',
      tools: [
        defineTool({
          name: 'outer',
          description: 'Hold after a nested tool returns',
          parameters: obj({}),
          async execute(_args, api, ctx) {
            await api.executeTool('inner', {}, ctx)
            ctx.abortSignal!.throwIfAborted()
            await new Promise<never>((_resolve, reject) =>
              ctx.abortSignal!.addEventListener('abort', () => reject(ctx.abortSignal!.reason), { once: true })
            )
            return { output: [] }
          }
        }),
        defineTool({
          name: 'inner',
          description: 'Return committed output',
          parameters: obj({}),
          execute: async () => ({ output: [{ type: 'text', text: 'committed nested output' }] })
        })
      ]
    })
  )
  const faux = fauxProvider()
  const models = createModels()
  models.setProvider(faux.provider)
  faux.setResponses([fauxAssistantMessage(fauxToolCall('outer', {}), { stopReason: 'toolUse' })])
  const harness = await Harness.open(await openNodeSqliteStorage(path), { models, registry }, context)
  try {
    const conversation = await harness.createConversation(
      { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
      context
    )
    await conversation.submit({ type: 'input', content: 'start' }, context)
    await expect
      .poll(async () => (await harness.snapshot(LiveDoc, conversation.id, context))?.tools)
      .toMatchObject([{ nestedCalls: { calls: [{ name: 'inner', status: 'ok' }] } }])
    const { run } = (await harness.snapshot(LiveDoc, conversation.id, context))!
    await harness.close(context)
    const storage = await openNodeSqliteStorage(path)
    const session = createSession(storage)
    try {
      await expect(
        session.commit(
          (tx) =>
            settleMissingModelRun(tx, conversation.id, run!.taskId, { modelId: 'faux::faux-1', message: 'Deleted' }),
          context
        )
      ).resolves.toBe(true)
      const { items } = await storage.scanEntries({ conversationId: conversation.id }, 100, undefined, context)
      expect(items.filter(ToolResultEntry.is)).toMatchObject([
        {
          model: [
            {
              toolName: 'outer',
              nestedCalls: {
                calls: [{ name: 'inner', status: 'ok', result: { content: [{ text: 'committed nested output' }] } }]
              }
            }
          ]
        }
      ])
    } finally {
      await session.close(context)
    }
  } finally {
    await harness.close(context)
    await rm(directory, { recursive: true, force: true })
  }
})
