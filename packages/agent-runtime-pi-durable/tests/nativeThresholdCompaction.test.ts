import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import {
  createAssistantMessageEventStream,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type AssistantMessage,
  type SimpleStreamOptions,
  type TranscriptContext
} from '@earendil-works/pi-ai'
import { estimateMessageTokens } from '@earendil-works/pi-ai/utils/estimate'
import {
  CompactionEntry,
  Harness,
  InboxDoc,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
  type CompactionSettings,
  type Conversation
} from '@earendil-works/pi-durable'
import { obj } from '@earendil-works/pi-schema'
import { expect, it, onTestFinished } from 'vitest'

const million = 1_048_576
const model = { provider: 'faux', modelId: 'faux-1' }
const ownership = { kind: 'ownerless' } as const

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function reply(totalTokens: number, tool = false) {
  const message = fauxAssistantMessage(tool ? [fauxToolCall('fixture', {})] : 'Final answer', {
    stopReason: tool ? 'toolUse' : 'stop'
  })
  message.usage = { ...message.usage, input: totalTokens, totalTokens }
  return message
}

type Response =
  | AssistantMessage
  | ((options?: SimpleStreamOptions, request?: TranscriptContext) => AssistantMessage | Promise<AssistantMessage>)

async function fixture(
  window: number,
  compaction: CompactionSettings,
  responses: Response[] = [],
  releaseProvider?: () => void
) {
  const faux = fauxProvider({
    models: [
      { id: model.modelId, contextWindow: window, maxTokens: 393_216 },
      { id: 'small', contextWindow: 32_768 }
    ],
    tokensPerSecond: 100_000
  })
  const models = createModels()
  let callCount = 0
  const script = [...responses]
  models.setProvider({
    ...faux.provider,
    streamSimple(model, request, options) {
      callCount++
      const stream = createAssistantMessageEventStream()
      const next = script.shift()
      void Promise.resolve()
        .then(async () => {
          const message = typeof next === 'function' ? await next(options, request) : next
          if (!message) throw new Error('Unexpected model call')
          const result = { ...message, api: model.api, model: model.id, provider: model.provider }
          stream.push({ type: 'start', partial: result })
          if (result.stopReason === 'error') stream.push({ type: 'error', reason: 'error', error: result })
          else stream.push({ type: 'done', reason: result.stopReason as 'toolUse' | 'stop', message: result })
          stream.end(result)
        })
        .catch((error) => {
          const message = fauxAssistantMessage('', { stopReason: 'error', errorMessage: String(error) })
          stream.push({ type: 'error', reason: 'error', error: message })
          stream.end(message)
        })
      return stream
    }
  })
  const registry = createRegistry()
  registry.install(
    defineExtension({
      name: 'threshold-fixture',
      tools: [
        defineTool({
          name: 'fixture',
          description: 'Return a small fixture result',
          parameters: obj({}),
          replay: 'safe',
          execute: async () => ({ output: [{ type: 'text', text: 'ok' }] })
        })
      ]
    })
  )
  const harness = await Harness.open(
    new MemoryStorage(),
    { models, registry, settings: () => ({ compaction, retry: { enabled: false } }) },
    context
  )
  onTestFinished(() => {
    // Vitest runs this hook before the gate cleanup registered by the test.
    releaseProvider?.()
    return harness.close(context)
  })
  const root = await harness.createConversation({ ownership, agent: { model } }, context)
  return { root, harness, calls: () => callCount }
}

async function seed(root: Conversation, entries: number, chars: number) {
  return root.commit(async (tx) => {
    let last
    for (let i = 0; i < entries; i++) {
      last = (
        await tx.appendEntry(root.id, {
          kind: 'pi.user',
          model: [{ role: 'user', content: i + 'x'.repeat(chars), timestamp: i }]
        })
      ).id
    }
    if (last === undefined) throw new Error('Empty history fixture')
    return last
  }, context)
}

async function send(root: Conversation) {
  await root.submit({ type: 'input', content: 'Continue', whenBusy: 'followUp' }, context)
  await root.waitForIdle(context)
}

async function summary(root: Conversation) {
  const view = await root.context(context)
  return view.entries.find(CompactionEntry.is)
}

const thresholds = [
  { percent: 20, background: 188_744, blocking: 209_715 },
  { percent: 60, background: 596_377, blocking: 629_145 },
  { percent: 90, background: 910_950, blocking: 943_718 },
  { percent: 100, background: 999_424, blocking: 1_032_192 }
]

it.each(thresholds)(
  'blocks the next tool-loop generation at $percent% and preserves the summary budget',
  async ({ percent, blocking }) => {
    const order: string[] = []
    const compactedPrefix = '0' + 'x'.repeat(100)
    const { root } = await fixture(million, { thresholdPercent: percent }, [
      (_options, request) => {
        order.push('tool')
        expect(JSON.stringify(request?.messages)).toContain(compactedPrefix)
        return reply(blocking + 1, true)
      },
      (options) => {
        order.push('summary')
        expect(options?.maxTokens).toBe(13_107)
        return fauxAssistantMessage('Earlier history summary')
      },
      async (_options, request) => {
        order.push('answer')
        expect((await summary(root))?.head).toBeTypeOf('number')
        expect((await root.contextUsage(context))?.tokens).toBeLessThan(blocking)
        const wire = JSON.stringify(request?.messages)
        expect(wire).toContain('Earlier history summary')
        expect(wire).not.toContain(compactedPrefix)
        return reply(12_345)
      }
    ])
    await seed(root, 10, 12_000)
    await send(root)
    expect(order).toEqual(['tool', 'summary', 'answer'])
    expect(await root.contextUsage(context)).toMatchObject({ tokens: 12_345, compactionThreshold: blocking })
  }
)

it.each(thresholds)(
  'uses the background lead at $percent% without blocking generation',
  async ({ percent, background, blocking }) => {
    for (const [prepTokens, shouldSummarize] of [
      [background - 1, false],
      [background, false],
      [background + 1, true],
      [blocking, true]
    ] as const) {
      const summaryReply = fauxAssistantMessage('Earlier history summary')
      const pendingSummary = deferred<AssistantMessage>()
      const releaseProvider = () => pendingSummary.resolve(summaryReply)
      onTestFinished(releaseProvider)
      let generated = false
      let summarized = false
      const respond: Response = (options) => {
        if (options?.maxTokens === 13_107) {
          summarized = true
          return pendingSummary.promise
        }
        generated = true
        return reply(100)
      }
      const { root } = await fixture(
        million,
        { thresholdPercent: percent },
        [reply(100), respond, respond],
        releaseProvider
      )
      await send(root)
      await seed(root, 10, 12_000)
      const incoming = { role: 'user', content: 'Continue', timestamp: 1 } as const
      await root.commit(
        (tx) =>
          tx.appendEntry(root.id, {
            kind: 'pi.assistant',
            model: [reply(prepTokens - estimateMessageTokens(incoming))]
          }),
        context
      )
      const sending = send(root)
      try {
        await expect.poll(() => generated).toBe(true)
        if (shouldSummarize) await expect.poll(() => summarized).toBe(true)
      } finally {
        releaseProvider()
        await sending
      }
      if (shouldSummarize) await expect.poll(() => summary(root)).toBeDefined()
      else expect(await summary(root), 'Preparation tokens ' + prepTokens).toBeUndefined()
    }
  }
)

it.each(['idle', 'queued'] as const)(
  'drops a stale background threshold summary at the same cut on %s placement',
  async (placement) => {
    const background = fauxAssistantMessage('Stale background summary')
    const blocking = fauxAssistantMessage('Blocking summary')
    const bgStarted = deferred<void>()
    const blockingStarted = deferred<void>()
    const bgDeferred = deferred<AssistantMessage>()
    const blockingDeferred = deferred<AssistantMessage>()
    const releaseProvider = () => {
      bgStarted.resolve()
      blockingStarted.resolve()
      bgDeferred.resolve(background)
      blockingDeferred.resolve(blocking)
    }
    onTestFinished(releaseProvider)
    let summaries = 0
    let generations = 0
    const dispatch: Response = async (options) => {
      if (options?.maxTokens === 13_107) {
        if (++summaries === 1) {
          bgStarted.resolve()
          return bgDeferred.promise
        }
        blockingStarted.resolve()
        return blockingDeferred.promise
      }
      if (++generations === 1) {
        await bgStarted.promise
        return reply(640_000, true)
      }
      return reply(2_000)
    }

    const { root, harness } = await fixture(
      million,
      { thresholdPercent: 60 },
      [dispatch, dispatch, dispatch, dispatch],
      releaseProvider
    )
    await seed(root, 10, 12_000)
    await root.commit((tx) => tx.appendEntry(root.id, { kind: 'pi.assistant', model: [reply(610_000)] }), context)
    const submitted = await root.submit({ type: 'input', content: 'Continue', whenBusy: 'followUp' }, context)
    try {
      await blockingStarted.promise
      if (placement === 'idle') {
        blockingDeferred.resolve(blocking)
        await submitted.wait(context)
        const before = (await root.entries({}, 100, undefined, context)).items.filter(CompactionEntry.is)
        expect(before).toHaveLength(1)
        expect(await root.contextUsage(context)).toMatchObject({ tokens: 2_000, precision: 'reported' })

        const backgroundTask = (await harness.inspect(context)).tasks.find(({ record }) => record.background)
        expect(backgroundTask).toBeDefined()
        bgDeferred.resolve(background)
        await harness.waitForTask(backgroundTask!.record.id, context)
        await root.waitForIdle(context)
        const after = (await root.entries({}, 100, undefined, context)).items.filter(CompactionEntry.is)
        expect.soft(after.length).toBe(1)
        expect.soft(after[0].id).toBe(before[0].id)
      } else {
        bgDeferred.resolve(background)
        await expect.poll(async () => (await harness.snapshot(InboxDoc, root.id, context))?.items.length ?? 0).toBe(1)
        blockingDeferred.resolve(blocking)
        await submitted.wait(context)
        await root.waitForIdle(context)
        const after = (await root.entries({}, 100, undefined, context)).items.filter(CompactionEntry.is)
        expect.soft(after.length).toBe(1)
        expect((await harness.snapshot(InboxDoc, root.id, context))?.items ?? []).toHaveLength(0)
      }
      expect.soft(JSON.stringify((await summary(root))?.model)).toContain('Blocking summary')
      expect(await root.contextUsage(context)).toMatchObject({ tokens: 2_000, precision: 'reported' })
    } finally {
      releaseProvider()
    }
  }
)

it('bounds the lead and keep size for a 32k window and commits a real summary', async () => {
  const { root } = await fixture(32_768, { thresholdPercent: 20 }, [
    reply(5_000),
    reply(6_554, true),
    fauxAssistantMessage('Earlier history summary'),
    reply(2_000)
  ])
  await seed(root, 5, 3_900)
  await send(root)
  expect(await summary(root)).toBeUndefined()
  await send(root)
  expect((await summary(root))?.head).toBeTypeOf('number')
  expect(await root.contextUsage(context)).toMatchObject({ tokens: 2_000, compactionThreshold: 6_553 })
})

it.each([
  [128_000, 20, 25_600],
  [8_192, 60, 0],
  [0, 60, undefined]
])('handles the %i-token window at %i%% on its first turn', async (window, thresholdPercent, expected) => {
  const { root, calls } = await fixture(window, { thresholdPercent }, [reply(1_000)])
  await send(root)
  expect(calls()).toBe(1)
  expect(await summary(root)).toBeUndefined()
  const usage = await root.contextUsage(context)
  if (expected === undefined) expect(usage).toBeUndefined()
  else expect(usage?.compactionThreshold).toBe(expected)
})

it('keeps manual compaction available with automatic threshold and overflow compaction off', async () => {
  const { root, harness, calls } = await fixture(million, { enabled: false, thresholdPercent: 20 }, [
    reply(1_040_000, true),
    fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'context_length_exceeded' }),
    fauxAssistantMessage('Manual history summary')
  ])
  await seed(root, 10, 12_000)
  await send(root)
  expect(calls()).toBe(2)
  expect(await summary(root)).toBeUndefined()
  expect((await root.contextUsage(context))?.compactionThreshold).toBeUndefined()
  await harness.waitForTask(await root.compact(undefined, context), context)
  expect((await summary(root))?.data?.reason).toBe('manual')
})

it('continues when no prefix can be compacted', async () => {
  const { root, calls } = await fixture(million, { thresholdPercent: 20 }, [reply(1_040_000, true), reply(100)])
  await send(root)
  expect(calls()).toBe(2)
  expect(await summary(root)).toBeUndefined()
  expect((await root.contextUsage(context))?.tokens).toBe(100)
})

it.each([19, 101, 0, -10, 60.5, NaN, Infinity])('rejects invalid threshold overrides (%s)', async (bad) => {
  const { root } = await fixture(million, { thresholdPercent: 60 })
  await expect(root.configure({ compaction: { thresholdPercent: bad } }, context)).rejects.toThrow(RangeError)
  await expect(
    root.configure(
      {
        compaction: { modelOverrides: { 'faux/faux-1': { thresholdPercent: bad } } }
      },
      context
    )
  ).rejects.toThrow(RangeError)
  expect((await root.contextUsage(context))?.compactionThreshold).toBe(629_145)
  const { root: invalid } = await fixture(million, { thresholdPercent: bad })
  await expect(invalid.contextUsage(context)).rejects.toThrow(RangeError)
})

it('round-trips override precedence and clears the stored percentage', async () => {
  const { root } = await fixture(million, { thresholdPercent: 60 })
  await root.configure({ compaction: { thresholdPercent: 40 } }, context)
  expect((await root.agent(context)).compaction?.thresholdPercent).toBe(40)
  expect((await root.contextUsage(context))?.compactionThreshold).toBe(419_430)
  await root.configure(
    {
      compaction: { thresholdPercent: 40, modelOverrides: { 'faux/faux-1': { thresholdPercent: 90 } } }
    },
    context
  )
  expect((await root.contextUsage(context))?.compactionThreshold).toBe(943_718)
  await root.configure({ compaction: null }, context)
  expect((await root.contextUsage(context))?.compactionThreshold).toBe(629_145)
})

it('preserves reserve and recent-token selection when percentage is omitted', async () => {
  const { root, calls } = await fixture(32_768, { enabled: true }, [reply(16_385, true), reply(20)])
  await seed(root, 11, 4_000)
  await send(root)
  expect((await root.contextUsage(context))?.compactionThreshold).toBe(16_384)
  expect(calls()).toBe(2)
  expect(await summary(root)).toBeUndefined()

  const capped = await fixture(32_768, { enabled: true, thresholdPercent: 100 }, [
    reply(16_385, true),
    fauxAssistantMessage('Capped-keep summary'),
    reply(20)
  ])
  await seed(capped.root, 11, 4_000)
  await send(capped.root)
  expect((await capped.root.contextUsage(context))?.compactionThreshold).toBe(16_384)
  expect(capped.calls()).toBe(3)
  expect((await summary(capped.root))?.head).toBeTypeOf('number')
})

it('compacts the child at its own window under a shared policy', async () => {
  const { root } = await fixture(million, { thresholdPercent: 60 }, [
    reply(16_385, true),
    fauxAssistantMessage('Child summary'),
    reply(1_000)
  ])
  const at = await seed(root, 10, 4_000)
  const child = await root.fork(at, { ownership }, context)
  await child.configure({ model: { ...model, modelId: 'small' } }, context)
  await send(child)
  expect(await child.contextUsage(context)).toMatchObject({
    contextWindow: 32_768,
    tokens: 1_000,
    compactionThreshold: 16_384
  })
  expect((await summary(child))?.head).toBeTypeOf('number')
  expect((await root.contextUsage(context))?.compactionThreshold).toBe(629_145)
  expect(await summary(root)).toBeUndefined()
})
