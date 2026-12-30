import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import {
  CompactionEntry,
  createRegistry,
  defineExtension,
  GenerationTask,
  Harness,
  hook,
  MemoryStorage,
  UserEntry
} from '@earendil-works/pi-durable'
import { expect, it } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'

import { areDurableInputsAbsent, readDurableReply } from '../src/replyHistory'

it('keeps a delivery pending when a linked input has a legacy receipt or a receipt has no recoverable identity', async () => {
  const ctx = BACKGROUND_CONTEXT
  const storage = new MemoryStorage()
  const models = createModels()
  const faux = fauxProvider()
  models.setProvider(faux.provider)
  let finish!: () => void
  const gate = new Promise<void>((resolve) => (finish = resolve))
  faux.setResponses([
    async () => {
      await gate
      return fauxAssistantMessage('first answer')
    },
    fauxAssistantMessage('second answer')
  ])
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, ctx)
  try {
    const root = await harness.createConversation({ ownership: { kind: 'ownerless' } }, ctx)
    await root.configure({ model: { provider: 'faux', modelId: 'faux-1' } }, ctx)
    const thread = runtimeId<'thread'>(String(root.id))
    const legacy = await root.submit(
      {
        type: 'input',
        content: 'first input',
        whenBusy: 'reject',
        entry: { kind: 'cherry.user-input', data: { cherryInputId: 'old-input' } }
      },
      ctx
    )
    expect(await areDurableInputsAbsent(storage, thread, new Set(['lost-input']))).toBe(false)
    finish()
    expect((await legacy.wait(ctx)).status).toBe('done')
    await harness.waitForIdle(ctx)
    expect(await areDurableInputsAbsent(storage, thread, new Set(['lost-input', 'old-input']))).toBe(false)
    expect(await areDurableInputsAbsent(storage, thread, new Set(['lost-input']))).toBe(true)
    const unknown = await root.submit({ type: 'input', content: 'unidentifiable input', whenBusy: 'reject' }, ctx)
    expect((await unknown.wait(ctx)).status).toBe('done')
    await harness.waitForIdle(ctx)
    expect(await areDurableInputsAbsent(storage, thread, new Set(['lost-input']))).toBe(false)
    expect(await areDurableInputsAbsent(storage, runtimeId('99999'), new Set(['lost-input']))).toBe(false)
  } finally {
    finish()
    await harness.close(ctx)
  }
})

it.each(['compaction', 'next-input', 'untracked-steer'] as const)(
  'recovers a committed answer across the correct %s boundary',
  async (between) => {
    const ctx = BACKGROUND_CONTEXT
    const storage = new MemoryStorage()
    const models = createModels()
    const faux = fauxProvider()
    models.setProvider(faux.provider)
    let started!: () => void
    let finish!: () => void
    const generation = new Promise<void>((resolve) => (started = resolve))
    const waiting = new Promise<void>((resolve) => (finish = resolve))
    faux.setResponses([
      async () => {
        started()
        await waiting
        return between === 'untracked-steer'
          ? fauxAssistantMessage(fauxToolCall('unavailable', {}), { stopReason: 'toolUse' })
          : fauxAssistantMessage('committed answer')
      },
      fauxAssistantMessage('shared answer')
    ])
    const harness = await Harness.open(storage, { models, registry: createRegistry() }, ctx)
    try {
      const root = await harness.createConversation({ ownership: { kind: 'ownerless' } }, ctx)
      await root.configure({ model: { provider: 'faux', modelId: 'faux-1' } }, ctx)
      const inputId = runtimeId<'input'>('request')
      const receipt = await root.submit(
        { type: 'input', content: 'question', requestId: inputId, whenBusy: 'reject' },
        ctx
      )
      await generation
      if (between === 'untracked-steer') {
        await root.submit({ type: 'input', whenBusy: 'steer', requestId: 'steer', content: 'context' }, ctx)
      } else
        await harness.commit(async (tx) => {
          const model = [{ role: 'user' as const, content: 'context', timestamp: Date.now() }]
          if (between === 'compaction')
            await tx.appendEntry(CompactionEntry, root.id, { model, data: { reason: 'overflow' } })
          else await tx.appendEntry(UserEntry, root.id, { model })
        }, ctx)
      finish()
      expect((await receipt.wait(ctx)).status).toBe('done')
      const reply = await readDurableReply(storage, { backendId: runtimeId('store'), id: runtimeId(String(root.id)) }, [
        { inputId }
      ])
      if (between === 'compaction')
        expect(reply).toMatchObject({
          messages: [{ role: 'assistant', parts: [{ type: 'text', text: 'committed answer' }] }],
          outcome: { outcome: 'completed' },
          placedInputIds: [inputId]
        })
      else expect(reply).toBeUndefined()
      if (between === 'untracked-steer') {
        const together = await readDurableReply(
          storage,
          { backendId: runtimeId('store'), id: runtimeId(String(root.id)) },
          [{ inputId }, { inputId: runtimeId('steer') }]
        )
        expect(together?.placedInputIds).toEqual([inputId, 'steer'])
      }
    } finally {
      finish()
      await harness.close(ctx)
    }
  }
)

it.each(['completed', 'failed'] as const)(
  'recovers a %s run across multiple yield continuations without reading the next user turn',
  async (outcome) => {
    const ctx = BACKGROUND_CONTEXT
    const storage = new MemoryStorage()
    const models = createModels()
    const faux = fauxProvider()
    models.setProvider(faux.provider)
    const registry = createRegistry()
    let remaining = 2
    registry.install(
      defineExtension({
        name: 'review',
        hooks: [
          hook(GenerationTask, {
            onYield() {
              if (remaining-- > 0) return { kind: 'continue', continue: 'Review this answer' }
            }
          })
        ]
      })
    )
    faux.setResponses([
      fauxAssistantMessage('first draft'),
      fauxAssistantMessage('revised draft'),
      outcome === 'completed'
        ? fauxAssistantMessage('confirmed')
        : fauxAssistantMessage('interrupted', { stopReason: 'error', errorMessage: 'fixture interruption' }),
      fauxAssistantMessage('unrelated answer')
    ])
    const harness = await Harness.open(storage, { models, registry, settings: { retry: { enabled: false } } }, ctx)
    try {
      const root = await harness.createConversation({ ownership: { kind: 'ownerless' } }, ctx)
      await root.configure({ model: { provider: 'faux', modelId: 'faux-1' } }, ctx)
      const inputId = runtimeId<'input'>('request')
      const first = await root.submit({ type: 'input', content: 'question', requestId: inputId }, ctx)
      expect((await first.wait(ctx)).status).toBe(outcome === 'completed' ? 'done' : 'unanswered')
      const next = await root.submit({ type: 'input', content: 'Review this answer', requestId: 'next' }, ctx)
      expect((await next.wait(ctx)).status).toBe('done')
      const thread = { backendId: runtimeId<'backend'>('store'), id: runtimeId<'thread'>(String(root.id)) }
      const reply = await readDurableReply(storage, thread, [{ inputId }])
      expect(reply).toMatchObject({
        outcome: { outcome },
        placedInputIds: [inputId],
        messages: [
          { parts: [{ text: 'first draft' }] },
          { parts: [{ text: 'revised draft' }] },
          { parts: [{ text: outcome === 'completed' ? 'confirmed' : 'interrupted' }] }
        ]
      })
    } finally {
      await harness.close(ctx)
    }
  }
)
