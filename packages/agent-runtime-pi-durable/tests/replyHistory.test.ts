import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall
} from '@earendil-works/pi-ai'
import { createInitialSystemMessage } from '@earendil-works/pi-ai/utils/transcript'
import {
  CompactionEntry,
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  MemoryStorage,
  UserEntry
} from '@earendil-works/pi-durable'
import { obj, str } from '@earendil-works/pi-schema'
import { expect, it } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'

import { createPiDurableRuntime } from '../src'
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

it.each(['compaction', 'next-input'] as const)(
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
        return fauxAssistantMessage('committed answer')
      }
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
    } finally {
      finish()
      await harness.close(ctx)
    }
  }
)

it('resolves inherited historical tool offers, disables tools on later turns, and proves zero vs non-zero tool activity per run', async () => {
  const ctx = BACKGROUND_CONTEXT
  const storage = new MemoryStorage()
  const models = createModels()
  const faux = fauxProvider()
  models.setProvider(faux.provider)
  const bashTool = defineTool({
    name: 'bash',
    description: 'run command',
    parameters: obj({ command: str() }),
    async execute() {
      return { output: [{ type: 'text', text: 'failed output' }], isError: true }
    }
  })
  const readTool = defineTool({
    name: 'read',
    description: 'read file',
    parameters: obj({ path: str() }),
    async execute() {
      return { output: [{ type: 'text', text: 'file body' }] }
    }
  })
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'test-tools', tools: [bashTool, readTool] }))

  faux.setResponses([
    // Turn 1: thinking + visible text, zero tools, both tools offered
    fauxAssistantMessage([fauxThinking('{"name":"bash","arguments":{"command":"secret"}}'), fauxText('first text')]),
    // Turn 2: inherits turn 1 offer without re-declaring tools
    fauxAssistantMessage('inherited turn text'),
    // Turn 3: failing tool call followed by text-only answer -> hasToolActivity must be true
    fauxAssistantMessage([fauxToolCall('bash', { command: 'false' })], { stopReason: 'toolUse' }),
    fauxAssistantMessage('recovered after failing tool'),
    // Turn 4 (after disabling bash & compaction): fresh zero-tool run must NOT inherit Run 3's tool activity
    fauxAssistantMessage('clean reply after tool removal')
  ])

  const harness = await Harness.open(storage, { models, registry }, ctx)
  try {
    const root = await harness.createConversation({ ownership: { kind: 'ownerless' } }, ctx)
    await root.configure({ model: { provider: 'faux', modelId: 'faux-1' }, tools: [bashTool, readTool] }, ctx)
    const thread = { backendId: runtimeId<'backend'>('store'), id: runtimeId<'thread'>(String(root.id)) }

    const input1 = runtimeId<'input'>('turn-1')
    expect(
      (
        await (
          await root.submit({ type: 'input', content: 'run 1', requestId: input1, whenBusy: 'reject' }, ctx)
        ).wait(ctx)
      ).status
    ).toBe('done')

    const input2 = runtimeId<'input'>('turn-2')
    expect(
      (
        await (
          await root.submit({ type: 'input', content: 'run 2', requestId: input2, whenBusy: 'reject' }, ctx)
        ).wait(ctx)
      ).status
    ).toBe('done')

    const input3 = runtimeId<'input'>('turn-3')
    expect(
      (
        await (
          await root.submit({ type: 'input', content: 'run 3', requestId: input3, whenBusy: 'reject' }, ctx)
        ).wait(ctx)
      ).status
    ).toBe('done')

    // Disable bash and force a compaction boundary before Turn 4
    await root.configure({ tools: [readTool] }, ctx)
    await harness.commit(async (tx) => {
      await tx.appendEntry(CompactionEntry, root.id, {
        model: [{ role: 'user', content: 'summary', timestamp: Date.now() }],
        data: { reason: 'manual' }
      })
    }, ctx)
    const input4 = runtimeId<'input'>('turn-4')
    expect(
      (
        await (
          await root.submit({ type: 'input', content: 'run 4', requestId: input4, whenBusy: 'reject' }, ctx)
        ).wait(ctx)
      ).status
    ).toBe('done')

    const reply1 = await readDurableReply(storage, thread, [{ inputId: input1 }])
    expect(reply1?.replyEvidence).toMatchObject({
      answerSourceId: `entry:${reply1!.answerEntryId}:0`,
      offeredToolNames: ['bash', 'read'],
      hasToolActivity: false,
      finalAnswerText: 'first text',
      userTexts: ['run 1']
    })

    const reply2 = await readDurableReply(storage, thread, [{ inputId: input2 }])
    expect(reply2?.replyEvidence).toMatchObject({
      offeredToolNames: ['bash', 'read'],
      hasToolActivity: false,
      finalAnswerText: 'inherited turn text',
      userTexts: ['run 2']
    })

    const reply3 = await readDurableReply(storage, thread, [{ inputId: input3 }])
    expect(reply3?.replyEvidence).toMatchObject({
      offeredToolNames: ['bash', 'read'],
      hasToolActivity: true,
      finalAnswerText: 'recovered after failing tool'
    })

    // Historical checks: Turn 1/2 still report ['bash', 'read'] even though bash is now disabled!
    expect((await readDurableReply(storage, thread, [{ inputId: input1 }]))?.replyEvidence?.offeredToolNames).toEqual([
      'bash',
      'read'
    ])
    const reply4 = await readDurableReply(storage, thread, [{ inputId: input4 }])
    expect(reply4?.replyEvidence).toMatchObject({
      offeredToolNames: ['read'],
      hasToolActivity: false,
      finalAnswerText: 'clean reply after tool removal'
    })
  } finally {
    await harness.close(ctx)
  }
})

it('uses effective post-beforeRequest tool declarations via runtime.readReply', async () => {
  const ctx = BACKGROUND_CONTEXT
  const storage = new MemoryStorage()
  const models = createModels()
  const faux = fauxProvider()
  models.setProvider(faux.provider)
  const bashTool = defineTool({
    name: 'bash',
    description: 'run command',
    parameters: obj({ command: str() }),
    async execute() {
      return { output: [{ type: 'text', text: 'ok' }] }
    }
  })
  const writeTool = defineTool({
    name: 'write',
    description: 'write file',
    parameters: obj({ path: str(), content: str() }),
    async execute() {
      return { output: [{ type: 'text', text: 'ok' }] }
    }
  })
  const registry = createRegistry()
  registry.install(
    defineExtension({
      name: 'hook-ext',
      tools: [bashTool, writeTool],
      hooks: [
        hook(GenerationTask, {
          beforeRequest: ({ messages }) => {
            const nonSystem = messages.filter((msg) => msg.role !== 'system')
            const sys = createInitialSystemMessage('Hook prompt', [
              { name: 'write', description: 'write file', parameters: obj({ path: str(), content: str() }) }
            ])
            return { messages: sys ? [sys, ...nonSystem] : nonSystem }
          }
        })
      ]
    })
  )
  faux.setResponses([fauxAssistantMessage('{"name":"bash","arguments":{"command":"pwd"}}')])
  const backendId = runtimeId<'backend'>('store')
  const opened = await createPiDurableRuntime({
    backendId,
    openStorage: async () => storage,
    harness: { models, registry }
  })
  if (opened.status !== 'confirmed') throw new Error(opened.error.message)
  const runtime = opened.value
  try {
    const created = await runtime.create({
      ownership: { kind: 'ownerless' },
      agent: { model: { provider: 'faux', modelId: 'faux-1' }, tools: [bashTool] }
    })
    if (created.status !== 'confirmed') throw new Error(created.error.message)
    const handle = created.value
    try {
      const inputId = runtimeId<'input'>('hook-input')
      const settled = new Promise<void>((resolve, reject) => {
        void handle
          .observe((event) => {
            if (event.type === 'input.changed' && event.input.inputId === inputId && event.input.outcome) {
              resolve()
            }
          })
          .then((res) => {
            if (res.status !== 'confirmed') reject(new Error(res.error.message))
          })
      })
      const submitted = await handle.input.steer.submit({ inputId, text: 'hello' })
      expect(submitted.status).toBe('acknowledged')
      await settled
      const reply = await runtime.readReply(handle.thread, [{ inputId }])
      expect(reply?.replyEvidence?.offeredToolNames).toEqual(['write'])
    } finally {
      await handle.release()
    }
  } finally {
    await runtime.shutdown()
  }
})
