import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { awaitWithContext, BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import {
  getCurrentTools,
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep
} from '@earendil-works/pi-ai'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import {
  configure,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  MemoryStorage,
  StorageRequestError,
  type ConversationId,
  type RegistryReader
} from '@earendil-works/pi-durable'
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { obj, str } from '@earendil-works/pi-schema'
import { describe, expect, it, onTestFinished, vi } from 'vitest'

import {
  isLivePartInput,
  runtimeId,
  ThreadFeed,
  type ObservationPayload,
  type OperationResult
} from '@cherrystudio/agent-runtime'

import {
  createPiDurableRuntime,
  type DurableObservation,
  type PiDurableRuntime,
  type PiDurableRuntimeOptions,
  type PiDurableThreadHandle
} from '../src'
import { callKeyOf } from '../src/behavior/core/facts'
import { conversationId, DurableFolds, readFacts } from '../src/behavior/history'
import { createScriptedHost } from './fake/scriptedHost'

function factsOf(runtime: PiDurableRuntime, handle: PiDurableThreadHandle) {
  return runtime.durable.commit(
    (tx) => readFacts(tx, new DurableFolds(), conversationId(handle.thread.id)),
    BACKGROUND_CONTEXT
  )
}

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function confirmed<T>(result: OperationResult<T>): T {
  expect(result.status).toBe('confirmed')
  if (result.status !== 'confirmed') throw new Error(result.error.message)
  return result.value
}
const draft = (text: string) => ({
  inputId: runtimeId<'input'>(text),
  text
})
const sessionOptions = {
  ownership: { kind: 'ownerless' as const },
  agent: { model: { provider: 'faux', modelId: 'faux-1' } }
}
function blocked() {
  let reach!: () => void
  const reached = new Promise<void>((resolve) => {
    reach = resolve
  })
  const step: FauxResponseStep = (_context, options) =>
    new Promise((_, reject) => {
      reach()
      const signal = options!.signal!
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  return { reached, step }
}
async function setup(openStorage: PiDurableRuntimeOptions['openStorage'] = async () => new MemoryStorage()) {
  const faux = fauxProvider({ tokensPerSecond: 20, tokenSize: { min: 1, max: 1 } })
  const models = createModels()
  models.setProvider(faux.provider)
  const errors: unknown[] = []
  const registry = createRegistry()
  const options: PiDurableRuntimeOptions = {
    backendId: runtimeId('test-durable'),
    openStorage,
    harness: { models, registry, onReport: (error) => errors.push(error) },
    onError: (error) => errors.push(error)
  }
  const runtime = confirmed(await createPiDurableRuntime(options))
  onTestFinished(async () => {
    await runtime.shutdown()
  })
  return { runtime, faux, options, errors, registry, models }
}
async function observe(access: PiDurableThreadHandle) {
  const events: ObservationPayload[] = []
  confirmed(
    await access.observe((event) => {
      events.push(event)
    })
  )
  return events
}
/** The observed state after replaying every event under feed semantics, once a snapshot arrived. */
function current(events: ObservationPayload[]) {
  if (!events.some((event) => event.type === 'snapshot')) return undefined
  const feed = new ThreadFeed(
    { type: 'snapshot', messages: [], inputs: [], activity: { state: 'unknown' } },
    (error) => {
      throw error
    }
  )
  for (const event of events)
    if (isLivePartInput(event)) feed.publishPart(event)
    else feed.publish(event)
  return feed.snapshot
}

describe('Pi Durable runtime contract', () => {
  it.each([
    [new Error('Storage is read-only'), ' — Storage is read-only'],
    [new Error('[SQLITE_BUSY] database is locked'), ' — [SQLITE_BUSY] database is locked'],
    ['Storage is locked', ' — Storage is locked'],
    [{ internal: 'opaque' }, '']
  ])('keeps available storage failure text in the runtime initialization diagnosis (%s)', async (cause, detail) => {
    const result = await createPiDurableRuntime({
      backendId: runtimeId('test-durable'),
      openStorage: async () => {
        throw cause
      },
      harness: { models: createModels(), registry: createRegistry() }
    })

    expect(result).toEqual({
      status: 'unknown',
      error: {
        operation: 'initialize',
        code: 'native-error',
        message: `Pi Durable initialize: native-error${detail}`
      }
    })
  })

  it('initializes hidden reference context once across SQLite reopen without starting a model run', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'durable-reference-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const { runtime, faux, options } = await setup(() => openNodeSqliteStorage(join(dir, 'session.sqlite')))
    const handle = confirmed(await runtime.create(sessionOptions))
    expect(handle.input.followUp?.persistence).toBe('durable')
    expect(await handle.durable.seedReference('seed-mango', 'Remember reference mango')).toBe('written')
    expect(await handle.durable.seedReference('seed-mango', 'Remember reference mango')).toBe('already-present')
    expect(faux.state.callCount).toBe(0)
    expect(confirmed(await handle.archive()).messages).toEqual([])
    expect((await factsOf(runtime, handle)).history.filter((entry) => entry.kind === 'user')).toEqual([])
    await runtime.shutdown()
    const recovered = confirmed(await createPiDurableRuntime(options))
    onTestFinished(async () => {
      await recovered.shutdown()
    })
    const reopened = confirmed(await recovered.open(handle.thread))
    expect(await reopened.durable.seedReference('seed-mango', 'Remember reference mango')).toBe('already-present')
    const events = await observe(reopened)
    expect(current(events)?.messages).toEqual([])
    expect(faux.state.callCount).toBe(0)
    faux.setResponses([
      (context) => {
        expect(JSON.stringify(context.messages).match(/Remember reference mango/g)).toHaveLength(1)
        return fauxAssistantMessage('The reference word is mango')
      }
    ])
    await reopened.input.submit!(draft('Recall the reference'))
    await expect
      .poll(() => current(events)?.inputs.find((input) => input.inputId === 'Recall the reference')?.outcome)
      .toBe('completed')
    const archive = confirmed(await reopened.archive())
    expect(archive.messages.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'The reference word is mango' })
    )
    expect(JSON.stringify(archive.messages)).not.toContain('Remember reference mango')
  })

  it('delivers repeated hidden reference contexts with distinct requestIds while deduplicating identical requestIds', async () => {
    const { runtime, faux } = await setup()
    const handle = confirmed(await runtime.create(sessionOptions))
    await handle.durable.syncDelta('cherry.context-sync:msg-1', 'First delta reference papaya')
    await handle.durable.syncDelta('cherry.context-sync:msg-1', 'First delta reference papaya')
    await handle.durable.syncDelta('cherry.context-sync:msg-2', 'Second delta reference guava')
    expect(faux.state.callCount).toBe(0)
    expect(confirmed(await handle.archive()).messages).toEqual([])
    faux.setResponses([
      (context) => {
        const serialized = JSON.stringify(context.messages)
        expect(serialized.match(/First delta reference papaya/g)).toHaveLength(1)
        expect(serialized.match(/Second delta reference guava/g)).toHaveLength(1)
        return fauxAssistantMessage('Both delta references received')
      }
    ])
    await handle.input.submit!(draft('Confirm delta references'))
    const events = await observe(handle)
    await expect
      .poll(() => current(events)?.inputs.find((input) => input.inputId === 'Confirm delta references')?.outcome)
      .toBe('completed')
    const archive = confirmed(await handle.archive())
    expect(archive.messages.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'Both delta references received' })
    )
    expect(JSON.stringify(archive.messages)).not.toContain('First delta reference papaya')
    expect(JSON.stringify(archive.messages)).not.toContain('Second delta reference guava')
  })

  it('pairs final content, input failure and foreground completion at one native revision for a delayed observer', async () => {
    const { runtime, faux } = await setup()
    const provider = gate()
    const consumer = gate()
    onTestFinished(() => {
      provider.resolve()
      consumer.resolve()
    })
    faux.setResponses([
      async () => {
        await provider.promise
        return fauxAssistantMessage('truncated body', { stopReason: 'length' })
      }
    ])
    const handle = confirmed(await runtime.create(sessionOptions))
    const fast: DurableObservation[] = []
    const slow: DurableObservation[] = []
    confirmed(
      await handle.durable.observe((batch) => {
        fast.push(batch)
      })
    )
    const observation = confirmed(
      await handle.durable.observe(async (batch) => {
        slow.push(batch)
        if (slow.length === 1) await consumer.promise
      })
    )
    await handle.input.submit!(draft('atomic'))
    await expect
      .poll(() =>
        fast.some((batch) =>
          batch.events.some(
            (event) =>
              (event.type === 'snapshot' || event.type === 'activity.changed') && event.activity.state === 'active'
          )
        )
      )
      .toBe(true)
    expect(fast.some((batch) => batch.completion)).toBe(false)
    provider.resolve()
    await expect.poll(() => fast.some((batch) => batch.completion)).toBe(true)
    expect(slow).toHaveLength(1)
    const final = fast.find((batch) => batch.completion)!
    expect(final.completion).toMatchObject({
      inputs: [{ inputId: 'atomic', outcome: 'unanswered', error: { code: 'output-truncated' } }]
    })
    const held = current(
      fast
        .slice(0, fast.indexOf(final) + 1)
        .map((batch) => batch.events)
        .flat()
    )!
    expect(held.inputs).toContainEqual(final.completion!.inputs[0])
    expect(held.messages.some((message) => message.id.startsWith(`entry:${final.completion!.entryId}:`))).toBe(true)
    expect(held.messages.flatMap((message) => message.parts)).toContainEqual(
      expect.objectContaining({ type: 'text', text: 'truncated body' })
    )
    consumer.resolve()
    await observation.drain()
    expect(slow.filter((batch) => batch.completion)).toEqual([final])
    const late: DurableObservation[] = []
    const attached = confirmed(
      await handle.durable.observe((batch) => {
        late.push(batch)
      })
    )
    await attached.drain()
    expect(late[0]).toMatchObject({ live: [], completion: undefined })
  })

  it('streams a current view shared by accesses, isolates release, and reports durable input completion', async () => {
    const { runtime, faux } = await setup()
    faux.setResponses([fauxAssistantMessage('a sufficiently long streaming answer')])
    const first = confirmed(await runtime.create(sessionOptions))
    const second = confirmed(await runtime.open(first.thread))
    const left = await observe(first)
    const right = await observe(second)
    const receipt = await first.input.submit!(draft('question'))
    expect(receipt).toMatchObject({ status: 'acknowledged', nativeInput: { session: first.thread } })
    await expect
      .poll(() =>
        current(right)?.messages.some((item) => item.role === 'assistant' && item.metadata?.completeness === 'partial')
      )
      .toBe(true)
    expect(current(left)?.messages.map((item) => item.id)).toEqual(current(right)?.messages.map((item) => item.id))
    await expect.poll(() => right.some((event) => event.type === 'message.text-append')).toBe(true)
    const preview = current(right)?.messages.find((message) => message.metadata?.completeness === 'partial')
    const previewText = preview?.parts[0]
    if (!preview || previewText?.type !== 'text') throw new Error('Missing the live text part')
    const late = await observe(second)
    await expect.poll(() => late[0]?.type).toBe('snapshot')
    expect(current(late)?.messages.find((message) => message.id === preview.id)?.parts[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(previewText.text)
    })
    await first.release()
    const releasedCount = left.length
    await expect
      .poll(() =>
        current(right)?.messages.some(
          (item) =>
            item.role === 'assistant' &&
            item.metadata?.completeness === 'complete' &&
            item.parts.find((part) => part.type === 'text')?.text === 'a sufficiently long streaming answer'
        )
      )
      .toBe(true)
    expect(left).toHaveLength(releasedCount)
    expect(current(right)?.messages.filter((item) => item.role === 'assistant')).toHaveLength(1)
    if (receipt.status !== 'acknowledged' || !receipt.nativeInput) throw new Error('No native receipt')
    await expect
      .poll(() => current(right)?.inputs.find((input) => input.nativeInput?.id === receipt.nativeInput!.id))
      .toMatchObject({ inputId: 'question', outcome: 'completed' })
    const response = current(right)?.messages.find((item) => item.role === 'assistant')
    expect(response).toMatchObject({ parts: [{ type: 'text', text: 'a sufficiently long streaming answer' }] })
    const archive = confirmed(await second.archive())
    const committed = archive.messages.find((item) => item.id === response?.id)
    expect(committed).toEqual(response)
    const initialPreview = right
      .flatMap((event) =>
        event.type === 'snapshot' ? event.messages : event.type === 'message.reconcile' ? [event.message] : []
      )
      .find((item) => item.role === 'assistant' && item.metadata?.completeness === 'partial')!
    expect(archive.aliases[committed!.id]).toBe(initialPreview.id)
    expect(await first.input.submit!(draft('released'))).toMatchObject({
      status: 'rejected',
      error: { code: 'closed' }
    })
  })

  it('reads committed history across reset and pagination without scheduling a model', async () => {
    const { runtime, faux } = await setup()
    const access = confirmed(
      await runtime.create({
        ...sessionOptions,
        async init(tx, id) {
          for (let index = 0; index < 260; index++) {
            await tx.appendEntry(id, {
              kind: 'pi.user',
              model: [{ role: 'user', content: `message-${index}`, timestamp: index }]
            })
            if (index === 130) await tx.appendEntry(id, { kind: 'pi.reset', head: 'self' })
          }
        }
      })
    )
    const events = await observe(access)
    await expect.poll(() => current(events)).toBeDefined()
    expect(
      current(events)!.messages.flatMap((message) =>
        message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : []))
      )
    ).toEqual(Array.from({ length: 129 }, (_, index) => `message-${index + 131}`))
    const archive = confirmed(await access.archive())
    expect(
      archive.messages.flatMap((item) =>
        item.parts.flatMap((part) => (part.type === 'text' || part.type === 'reasoning' ? [part.text] : []))
      )
    ).toEqual(Array.from({ length: 260 }, (_, index) => `message-${index}`))
    expect(faux.state.callCount).toBe(0)
    await access.release()
    expect(await access.archive()).toMatchObject({ status: 'rejected', error: { code: 'closed' } })
    const reopened = confirmed(await runtime.open(access.thread))
    expect(confirmed(await reopened.archive()).messages).toEqual(archive.messages)
  })

  it('shares sealed tool history across shutdown and releases each archive reader independently', async () => {
    const { runtime } = await setup()
    const first = confirmed(await runtime.create(sessionOptions))
    const second = confirmed(await runtime.open(first.thread))
    const conversation = Number(first.thread.id) as ConversationId
    const text = 'x'.repeat(64 * 1024)
    await runtime.durable.commit(async (tx) => {
      await tx.appendEntry(conversation, {
        kind: 'pi.assistant',
        model: [fauxAssistantMessage(fauxToolCall('read', {}, { id: 'call' }), { responseId: 'native' })]
      })
      await tx.appendEntry(conversation, {
        kind: 'pi.tool-result',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'call',
            toolName: 'read',
            content: [{ type: 'text', text }],
            isError: false,
            timestamp: 0
          }
        ]
      })
    }, BACKGROUND_CONTEXT)
    const [owner] = confirmed(await first.archive()).messages
    await runtime.durable.commit(async (tx) => {
      await tx.appendEntry(conversation, { kind: 'pi.user', model: [{ role: 'user', content: 'new', timestamp: 1 }] })
    }, BACKGROUND_CONTEXT)
    confirmed(await runtime.shutdown())

    const archive = confirmed(await first.archive())
    expect(archive.messages[0]).toBe(owner)
    expect(archive.messages[0].parts[0]).toMatchObject({ output: { content: [{ text }] } })
    expect(archive.messages[1].parts).toEqual([{ type: 'text', text: 'new', state: 'done' }])
    expect(archive.responseIds?.native).toBe(owner.id)
    expect(archive.legacy?.[`${owner.id}:call:call`]).toEqual({ messageId: owner.id, parts: [0] })
    expect(() => {
      owner.parts.length = 0
    }).toThrow(TypeError)
    await first.release()
    expect(await first.archive()).toMatchObject({ status: 'rejected' })
    expect(confirmed(await second.archive()).messages[0]).toBe(owner)
    await second.release()
    expect(await second.archive()).toMatchObject({ status: 'rejected' })
  })

  // Catches an archive that rescans committed history on every read, or folds newer entries incorrectly.
  it('extends a retained archive with only newer committed entries', async () => {
    const storage = new MemoryStorage()
    const scanned = new Set<number>()
    const { runtime } = await setup(
      async () =>
        new Proxy(storage, {
          get(target, key) {
            if (key === 'scanEntries')
              return async (...args: Parameters<MemoryStorage['scanEntries']>) => {
                const page = await target.scanEntries(...args)
                for (const entry of page.items) scanned.add(entry.id)
                return page
              }
            const value = Reflect.get(target, key)
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
    )
    const access = confirmed(await runtime.create(sessionOptions))
    const id = Number(access.thread.id) as ConversationId
    const append = (texts: string[]) =>
      runtime.durable.commit(async (tx) => {
        const ids = new Set<number>()
        for (const [index, text] of texts.entries())
          ids.add(
            (await tx.appendEntry(id, { kind: 'pi.user', model: [{ role: 'user', content: text, timestamp: index }] }))
              .id
          )
        return ids
      }, BACKGROUND_CONTEXT)
    const texts = (archive: { messages: readonly { parts: readonly { type: string; text?: string }[] }[] }) =>
      archive.messages.flatMap((message) => message.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
    await append(Array.from({ length: 40 }, (_, index) => `old-${index}`))
    const before = confirmed(await access.archive())
    const appended = await append(['new-0', 'new-1'])

    scanned.clear()
    const after = confirmed(await access.archive())
    expect(scanned).toEqual(appended)
    expect(texts(after)).toEqual([...texts(before), 'new-0', 'new-1'])
    await access.release()
    const cold = confirmed(await runtime.open(access.thread))
    expect(confirmed(await cold.archive())).toEqual(after)
  })

  it.each(['before', 'after'] as const)(
    'keeps a steer submitted %s normal completion and answers it once',
    async (timing) => {
      const { runtime, faux } = await setup()
      const entered = gate()
      const finish = gate()
      onTestFinished(() => finish.resolve())
      faux.setResponses([
        async () => {
          entered.resolve()
          await finish.promise
          return fauxAssistantMessage('first')
        },
        (context) => {
          expect(JSON.stringify(context.messages)).toContain('additional input')
          return fauxAssistantMessage('continued')
        }
      ])
      const handle = confirmed(await runtime.create(sessionOptions))
      const events = await observe(handle)
      await handle.input.submit!(draft('root'))
      await entered.promise
      if (timing === 'after') {
        finish.resolve()
        await expect
          .poll(() => current(events)?.inputs.find((input) => input.inputId === 'root')?.outcome)
          .toBe('completed')
      }
      const input = draft('additional input')
      const receipt = await handle.input.steer.submit(input)
      expect(receipt.status).toBe('acknowledged')
      finish.resolve()
      await expect
        .poll(() => current(events)?.inputs.find((state) => state.inputId === input.inputId)?.outcome)
        .toBe('completed')
      expect(current(events)?.inputs.find((state) => state.inputId === 'root')?.outcome).toBe('completed')
      expect(
        confirmed(await handle.archive())
          .messages.filter((item) => item.role === 'assistant')
          .flatMap((item) => item.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
      ).toEqual(['first', 'continued'])
      expect(
        confirmed(await handle.archive()).messages.filter((item) =>
          item.parts.some((part) => 'text' in part && part.text === input.text)
        )
      ).toHaveLength(1)
      expect(faux.state.callCount).toBe(2)
    }
  )

  it('rejects busy input without admission and withdraws queued input on interrupt', async () => {
    const { runtime, faux } = await setup()
    const hold = blocked()
    faux.setResponses([hold.step])
    const session = confirmed(await runtime.create(sessionOptions))
    const events = await observe(session)
    await session.input.submit!(draft('start'))
    await hold.reached
    expect(await session.input.submit!(draft('rejected'))).toMatchObject({
      status: 'rejected',
      error: { code: 'busy' }
    })
    expect(current(events)?.inputs.some((input) => input.inputId === 'rejected')).toBe(false)
    const queued = await session.input.followUp!.submit(draft('queued'))
    expect(queued).toMatchObject({ status: 'acknowledged', facts: ['accepted', 'queued'] })
    expect(await session.interrupt!()).toEqual({ status: 'confirmed', value: undefined })
    await expect
      .poll(() => current(events)?.inputs.find((input) => input.inputId === 'queued')?.outcome)
      .toBe('aborted')
    expect(faux.state.callCount).toBe(1)
  })

  it('preserves a truncated native answer without reporting successful input completion', async () => {
    const { runtime, faux } = await setup()
    faux.setResponses([fauxAssistantMessage('cut off', { stopReason: 'length' })])
    const handle = confirmed(await runtime.create(sessionOptions))
    const events = await observe(handle)
    const receipt = await handle.input.submit!(draft('long answer'))
    if (receipt.status !== 'acknowledged' || !receipt.nativeInput) throw new Error('Missing receipt')
    await expect
      .poll(() => current(events)?.inputs.find((input) => input.nativeInput?.id === receipt.nativeInput!.id))
      .toMatchObject({ outcome: 'unanswered', error: { code: 'output-truncated' } })
    expect(
      events.filter((event) => event.type === 'input.changed').some((event) => event.input.outcome === 'completed')
    ).toBe(false)
  })

  it('preserves an admission receipt when the subsequent native status read fails', async () => {
    class BrokenStatusStorage extends MemoryStorage {
      override async submission(): Promise<never> {
        throw new Error('status read unavailable')
      }
    }
    const { runtime, faux } = await setup(async () => new BrokenStatusStorage())
    faux.setResponses([fauxAssistantMessage('answer')])
    const session = confirmed(await runtime.create(sessionOptions))
    const result = await session.input.submit!(draft('admitted before read failure'))
    expect(result).toMatchObject({
      status: 'acknowledged',
      nativeInput: { session: session.thread },
      facts: expect.arrayContaining(['accepted'])
    })
  })

  it('retains input correlation through a recoverable status read failure and eventual completion', async () => {
    class UnavailableStatusStorage extends MemoryStorage {
      private unavailable = true

      override async submission(...args: Parameters<MemoryStorage['submission']>) {
        if (this.unavailable) {
          this.unavailable = false
          throw new StorageRequestError('status read unavailable')
        }
        return super.submission(...args)
      }
    }
    const { runtime, faux } = await setup(async () => new UnavailableStatusStorage())
    const finish = gate()
    onTestFinished(() => finish.resolve())
    faux.setResponses([
      async () => {
        await finish.promise
        return fauxAssistantMessage('answer')
      }
    ])
    const handle = confirmed(await runtime.create(sessionOptions))
    const events = await observe(handle)
    expect(await handle.input.submit!(draft('recoverable'))).toMatchObject({ status: 'acknowledged' })
    const latest = () => events.filter((event) => event.type === 'input.changed').at(-1)?.input
    await expect.poll(latest).toMatchObject({ inputId: 'recoverable', facts: expect.arrayContaining(['accepted']) })
    expect(latest()?.outcome).toBeUndefined()
    finish.resolve()
    await expect.poll(latest).toMatchObject({
      inputId: 'recoverable',
      outcome: 'completed'
    })
  })

  it('shares a native final answer across the original input and steering after a tool', async () => {
    const { runtime, faux, registry } = await setup()
    const executing = gate()
    const finish = gate()
    onTestFinished(() => finish.resolve())
    registry.install(
      defineExtension({
        name: 'hold',
        tools: [
          defineTool({
            name: 'hold',
            description: 'Hold the tool boundary',
            parameters: obj({}),
            async execute() {
              executing.resolve()
              await finish.promise
              return { output: [{ type: 'text', text: 'tool finished' }] }
            }
          })
        ]
      })
    )
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('hold', {}), { stopReason: 'toolUse' }),
      fauxAssistantMessage('answer using both inputs')
    ])
    const handle = confirmed(await runtime.create(sessionOptions))
    const events = await observe(handle)
    const first = await handle.input.submit!(draft('root'))
    if (first.status !== 'acknowledged' || !first.nativeInput) throw new Error('Missing input reference')
    await executing.promise
    await handle.input.steer.submit(draft('steering'))
    finish.resolve()
    await expect
      .poll(() => current(events)?.inputs.find((input) => input.inputId === 'steering')?.outcome)
      .toBe('completed')
    expect(current(events)?.inputs.find((input) => input.inputId === 'root')?.outcome).toBe('completed')
    expect(
      current(events)
        ?.messages.filter((item) => item.role === 'assistant')
        .flatMap((item) => item.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])))
    ).toEqual(['answer using both inputs'])
  })

  it('discovers native forks and archives only child-owned output independently of the parent', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'durable-child-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const { runtime, faux, registry, options } = await setup(() =>
      openNodeSqliteStorage(join(directory, 'session.sqlite'))
    )
    registry.install(
      defineExtension({
        name: 'delegate',
        tools: [
          defineTool({
            name: 'delegate',
            description: 'Run a child',
            parameters: obj({}),
            async execute(_args, api, context) {
              const child = await api.commit(async (tx) => {
                const head = (await tx.scanEntries({ conversationId: api.conversationId }, 1)).items[0]
                const record = await tx.forkConversation(api.conversationId, head.id, {
                  ownership: { kind: 'task', taskId: api.taskId }
                })
                await configure(tx, record.id, { model: { provider: 'faux', modelId: 'faux-1' }, tools: [] })
                return record
              }, context)
              const conversation = await api.conversation(child.id, context)
              await (await conversation!.submit({ type: 'input', content: 'child question' }, context)).wait(context)
              return { output: [{ type: 'text', text: 'child finished' }] }
            }
          })
        ]
      })
    )
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall('delegate', {}, { id: 'delegation-call' }), { stopReason: 'toolUse' }),
      fauxAssistantMessage('independent child output'),
      fauxAssistantMessage('parent finished')
    ])
    const parent = confirmed(await runtime.create(sessionOptions))
    const parentEvents = await observe(parent)
    await parent.input.submit!(draft('delegate now'))
    await expect.poll(() => parentEvents.some((event) => event.type === 'subagent.upsert')).toBe(true)
    const relationship = parentEvents.find((event) => event.type === 'subagent.upsert')
    if (relationship?.type !== 'subagent.upsert') throw new Error('No child reference')
    expect(relationship.subagent.origin).toEqual({ toolCallId: 'delegation-call' })
    const access = confirmed(await parent.durable.openChild('delegation-call'))
    expect(access.relation).toEqual(relationship.subagent)
    const child = access.handle
    const events = await observe(child)
    await expect
      .poll(
        () =>
          current(events)?.messages.some(
            (item) =>
              item.parts.find((part) => part.type === 'text')?.text === 'independent child output' &&
              item.metadata?.completeness === 'complete'
          ),
        { timeout: 5000 }
      )
      .toBe(true)
    expect(child.thread).not.toEqual(parent.thread)
    const archived = confirmed(await child.archive()).messages
    expect(archived.some((item) => item.parts.find((part) => part.type === 'text')?.text === 'delegate now')).toBe(
      false
    )
    expect(
      archived.some((message) =>
        message.parts.some((part) => part.type === 'dynamic-tool' && part.toolName === 'delegate')
      )
    ).toBe(false)
    expect(
      archived.some((item) => item.parts.find((part) => part.type === 'text')?.text === 'independent child output')
    ).toBe(true)
    await expect
      .poll(() =>
        current(parentEvents)?.messages.some(
          (item) =>
            item.parts.find((part) => part.type === 'text')?.text === 'parent finished' &&
            item.metadata?.completeness === 'complete'
        )
      )
      .toBe(true)
    const parentItems = current(parentEvents)!.messages
    await parent.release()
    const started = gate()
    const finish = gate()
    onTestFinished(() => finish.resolve())
    faux.setResponses([
      async () => {
        started.resolve()
        await finish.promise
        return fauxAssistantMessage('child interim')
      },
      (context) => {
        expect(JSON.stringify(context.messages)).toContain('extra detail')
        return fauxAssistantMessage('continued child output')
      }
    ])
    const continued = await child.input.submit!(draft('continue child'))
    expect(continued).toMatchObject({ status: 'acknowledged' })
    await started.promise
    expect(await child.input.submit!(draft('reject busy'))).toMatchObject({
      status: 'rejected',
      error: { code: 'busy' }
    })
    expect(await child.input.steer.submit(draft('extra detail'))).toMatchObject({ status: 'acknowledged' })
    const retained = confirmed(await runtime.open(child.thread))
    const retainedEvents = await observe(retained)
    await child.release()
    finish.resolve()
    await expect
      .poll(() =>
        current(retainedEvents)?.messages.some(
          (item) =>
            item.parts.find((part) => part.type === 'text')?.text === 'continued child output' &&
            item.metadata?.completeness === 'complete'
        )
      )
      .toBe(true)
    if (continued.status !== 'acknowledged' || !continued.nativeInput) throw new Error('Missing receipt')
    await expect
      .poll(() => current(retainedEvents)?.inputs.find((input) => input.nativeInput?.id === continued.nativeInput!.id))
      .toMatchObject({ outcome: 'completed' })
    const reopenedParent = confirmed(await runtime.open(parent.thread))
    const restored = await observe(reopenedParent)
    await expect.poll(() => current(restored)).toMatchObject({ subagents: [relationship.subagent] })
    expect(current(restored)!.subagents).toHaveLength(1)
    expect(current(restored)!.messages).toEqual(parentItems)
    await runtime.settled()
    confirmed(await runtime.shutdown())
    const recovered = confirmed(await createPiDurableRuntime(options))
    onTestFinished(async () => {
      await recovered.shutdown()
    })
    const calls = faux.state.callCount
    const directChild = confirmed(await recovered.open(child.thread))
    expect(await directChild.durable.relation()).toEqual(relationship.subagent)
    const coldParent = confirmed(await recovered.open(parent.thread))
    const coldEvents = await observe(coldParent)
    await expect.poll(() => current(coldEvents)?.subagents).toEqual([relationship.subagent])
    const coldChild = confirmed(await coldParent.durable.openChild('delegation-call'))
    expect(coldChild.handle.thread).toEqual(child.thread)
    expect(confirmed(await coldChild.handle.archive())).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ parts: [expect.objectContaining({ type: 'text', text: 'continued child output' })] })
      ])
    })
    expect(faux.state.callCount).toBe(calls)
  })

  it('closes without cancelling durable work, reopens for observation only, then resumes explicitly', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'durable-runtime-'))
    onTestFinished(() => rm(directory, { recursive: true, force: true }))
    const { runtime, faux, options } = await setup(() => openNodeSqliteStorage(join(directory, 'session.sqlite')))
    const hold = blocked()
    faux.setResponses([hold.step])
    const session = confirmed(await runtime.create(sessionOptions))
    const receipt = await session.input.submit!(draft('survive restart'))
    await hold.reached
    expect(receipt.status).toBe('acknowledged')
    expect(await runtime.shutdown()).toEqual({ status: 'confirmed', value: undefined })
    expect(await session.input.submit!(draft('too late'))).toMatchObject({
      status: 'rejected',
      error: { code: 'closed' }
    })

    faux.setResponses([{ ...fauxAssistantMessage('resumed answer'), responseId: 'native-resumed-response' }])
    const reopened = confirmed(await createPiDurableRuntime(options))
    onTestFinished(async () => {
      await reopened.shutdown()
    })
    const [a, b] = await Promise.all([reopened.open(session.thread), reopened.open(session.thread)])
    const access = confirmed(a)
    const events = await observe(confirmed(b))
    const before = faux.state.callCount
    await expect
      .poll(() => current(events)?.inputs.find((input) => input.inputId === 'survive restart'))
      .toMatchObject({ facts: ['accepted', 'placed'] })
    expect(current(events)?.inputs.find((input) => input.inputId === 'survive restart')?.outcome).toBeUndefined()
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(faux.state.callCount).toBe(before)
    expect(await access.durable.runState()).toBe('running')
    expect(await reopened.resume()).toEqual({
      status: 'confirmed',
      value: undefined
    })
    await expect
      .poll(() =>
        current(events)?.messages.some(
          (item) =>
            item.parts.find((part) => part.type === 'text')?.text === 'resumed answer' &&
            item.metadata?.completeness === 'complete'
        )
      )
      .toBe(true)
    expect(faux.state.callCount).toBe(before + 1)
    const archive = confirmed(await access.archive())
    const owner = archive.messages.find((message) => message.id === archive.responseIds?.['native-resumed-response'])
    expect(owner?.parts).toContainEqual({ type: 'text', text: 'resumed answer', state: 'done' })
    await reopened.shutdown()
    const restored = confirmed(await createPiDurableRuntime(options))
    onTestFinished(async () => {
      await restored.shutdown()
    })
    const restoredAccess = confirmed(await restored.open(session.thread))
    expect(confirmed(await restoredAccess.archive())).toEqual({
      through: archive.through,
      messages: archive.messages,
      responseIds: archive.responseIds,
      legacy: archive.legacy,
      aliases: {}
    })
    expect(faux.state.callCount).toBe(before + 1)
  })
})

it('reads the native compaction estimate passively without resuming the scheduler or writing usage', async () => {
  const { runtime, models } = await setup()
  const access = confirmed(await runtime.create(sessionOptions))
  const events = await observe(access)
  const before = confirmed(await access.contextUsage())
  expect(before).toMatchObject({
    model: 'faux-1',
    basis: 'current-context',
    used: { tokens: 0, precision: 'estimated' }
  })
  expect(before.contextWindow).toBe(models.getModel('faux', 'faux-1')!.contextWindow)
  const archive = confirmed(await access.archive())
  expect(confirmed(await access.contextUsage())).toEqual(before)
  expect(confirmed(await access.archive())).toEqual(archive)
  expect(events.filter((event) => event.type === 'input.changed')).toEqual([])
  expect(events.filter((event) => event.type === 'snapshot').every((event) => event.activity.state === 'idle')).toBe(
    true
  )
  await access.release()
  expect(await access.contextUsage()).toMatchObject({ status: 'rejected', error: { code: 'released' } })
})

it('reads context from the current factory-backed model registry', async () => {
  let models = createModels()
  models.setProvider(fauxProvider({ models: [{ id: 'faux-1', contextWindow: 128_000 }] }).provider)
  const runtime = confirmed(
    await createPiDurableRuntime({
      backendId: runtimeId('factory-context'),
      openStorage: async () => new MemoryStorage(),
      harness: { models: () => models, registry: createRegistry() }
    })
  )
  try {
    const handle = confirmed(await runtime.create(sessionOptions))
    expect(confirmed(await handle.contextUsage()).contextWindow).toBe(128_000)
    models = createModels()
    models.setProvider(fauxProvider({ models: [{ id: 'faux-1', contextWindow: 64_000 }] }).provider)
    expect(confirmed(await handle.contextUsage()).contextWindow).toBe(64_000)
    expect(confirmed(await handle.archive()).messages).toEqual([])
  } finally {
    await runtime.shutdown()
  }
})

it('measures committed prompt sources and codemode-only tools without executing them', async () => {
  const { runtime, faux, registry } = await setup()
  let memory = 'Memory snapshot'
  registry.install(
    defineExtension({
      name: 'context-detail',
      sections: [
        {
          key: 'identity',
          render: () => ({
            text: memory,
            source: {
              kind: 'memory-files',
              resources: [{ id: 'SOUL.md', name: 'SOUL.md', source: '/agent/SOUL.md', characters: memory.length }]
            }
          })
        },
        { key: 'skills', render: () => ({ text: 'Only the skill summary', source: { kind: 'skills' } }) }
      ],
      tools: [
        defineTool({
          name: 'external_lookup',
          description: 'Only callable from codemode',
          contextSource: { kind: 'mcp-tools', source: 'server' },
          callers: ['tools'],
          parameters: obj({}),
          execute: async () => {
            throw new Error('Measurement must not execute tools')
          }
        })
      ]
    })
  )
  faux.setResponses([fauxAssistantMessage('ready')])
  const handle = confirmed(await runtime.create(sessionOptions))
  const events = await observe(handle)
  await handle.input.submit!(draft('measure prepared context'))
  await expect
    .poll(() =>
      current(events)?.messages.some(
        (message) => message.role === 'assistant' && message.metadata?.completeness === 'complete'
      )
    )
    .toBe(true)
  await expect.poll(() => current(events)?.activity.state).toBe('idle')
  const before = confirmed(await handle.contextUsage())
  expect(before.resources).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: 'SOUL.md',
        category: 'memory-files',
        source: '/agent/SOUL.md',
        count: { tokens: 5, precision: 'estimated' }
      }),
      expect.objectContaining({ name: 'external_lookup', category: 'mcp-tools', source: 'server', state: 'deferred' })
    ])
  )
  expect(before.breakdown?.categories.some((row) => row.key === 'mcp-tools' && row.occupancy === 'included')).toBe(
    false
  )
  memory = 'Uncommitted new memory '.repeat(100)
  expect(confirmed(await handle.contextUsage())).toEqual(before)
})

// Catches eagerly capturing a registry factory or dropping request metering when native models are refreshed.
it('resolves a fresh model registry for each request with shared behavior enabled', async () => {
  const first = fauxProvider()
  first.setResponses([fauxAssistantMessage('first registry')])
  const second = fauxProvider()
  second.setResponses([fauxAssistantMessage('replacement registry')])
  let models = createModels()
  models.setProvider(first.provider)
  const host = createScriptedHost({
    settings: {
      goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
      autonomy: 'auto',
      permissionMode: 'default',
      maxBackground: 2,
      offloadThreshold: 4000
    }
  })
  const runtime = confirmed(
    await createPiDurableRuntime({
      backendId: runtimeId('dynamic-models'),
      openStorage: async () => new MemoryStorage(),
      harness: { models: () => models, registry: createRegistry() },
      behavior: { host, configureChild: () => ({ model: sessionOptions.agent.model }) }
    })
  )
  onTestFinished(async () => {
    await runtime.shutdown()
  })
  const access = confirmed(await runtime.create(sessionOptions))
  const events = await observe(access)
  confirmed(await runtime.resume())
  await access.input.submit!(draft('first request'))
  await expect
    .poll(() =>
      current(events)?.messages.some(
        (message) =>
          message.parts.some((part) => part.type === 'text' && part.text === 'first registry') &&
          message.metadata?.completeness === 'complete'
      )
    )
    .toBe(true)
  models = createModels()
  models.setProvider(second.provider)
  await access.input.followUp!.submit(draft('second request'))
  await expect
    .poll(() =>
      current(events)?.messages.some(
        (message) =>
          message.parts.some((part) => part.type === 'text' && part.text === 'replacement registry') &&
          message.metadata?.completeness === 'complete'
      )
    )
    .toBe(true)
  expect(first.state.callCount).toBe(1)
  expect(second.state.callCount).toBe(1)
})

it.each([0, 256])('delivers tool updates directly with %i older entries', async (count) => {
  const { runtime, faux, registry, errors } = await setup()
  const started = gate()
  const progress = gate()
  const append = gate()
  const finish = gate()
  const callId = 'bounded-call'
  onTestFinished(() => {
    progress.resolve()
    append.resolve()
    finish.resolve()
  })
  registry.install(
    defineExtension({
      name: 'bounded-output',
      tools: [
        defineTool({
          name: 'bounded_output',
          description: 'Publish progress and a final result.',
          parameters: obj({}),
          execute: async (_args, api) => {
            started.resolve()
            await progress.promise
            api.output('first')
            await append.promise
            api.output(' more')
            await finish.promise
            return { output: [{ type: 'text', text: 'final' }] }
          }
        })
      ]
    })
  )
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('bounded_output', {}, { id: callId }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')
  ])
  const handle = confirmed(
    await runtime.create({
      ...sessionOptions,
      async init(tx, conversation) {
        for (let index = 0; index < count; index++) {
          await tx.appendEntry(conversation, {
            kind: 'pi.user',
            model: [{ role: 'user', content: 'Old input', timestamp: index }]
          })
        }
      }
    })
  )
  const events = await observe(handle)
  await handle.input.submit!(draft('run tool'))
  await started.promise
  const results = () => events.filter((event) => event.type === 'message.tool-output')
  progress.resolve()
  await expect
    .poll(() => results().map(({ tool }) => tool))
    .toMatchObject([{ state: 'output-available', preliminary: true, output: { content: [{ text: 'first' }] } }])
  append.resolve()
  await expect.poll(() => results().at(-1)?.tool).toMatchObject({ output: { content: [{ text: 'first more' }] } })
  const reattached = await observe(handle)
  await expect
    .poll(() => reattached[0])
    .toMatchObject({
      type: 'snapshot',
      messages: expect.arrayContaining([
        expect.objectContaining({
          id: results()[0].ref.id,
          parts: expect.arrayContaining([
            expect.objectContaining({
              toolCallId: callId,
              preliminary: true,
              output: { content: [{ type: 'text', text: 'first more' }] }
            })
          ])
        })
      ])
    })
  finish.resolve()
  await runtime.settled()
  expect(results().map(({ tool }) => tool)).toMatchObject([
    { preliminary: true, output: { content: [{ text: 'first' }] } },
    { preliminary: true, output: { content: [{ text: 'first more' }] } },
    { preliminary: false, output: { content: [{ text: 'final' }] } }
  ])
  expect(new Set(results().map(({ ref, part }) => `${ref.id}/${part}`)).size).toBe(1)
  expect(errors).toEqual([])
})

it.each([false, true])('retains nested results after task retirement and SQLite reopen (%s)', async (fails) => {
  const dir = await mkdtemp(join(tmpdir(), 'durable-nested-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const { runtime, faux, registry, options } = await setup(() => openNodeSqliteStorage(join(dir, 'session.sqlite')))
  const value = 'retained-'.repeat(60)
  let executions = 0
  registry.install(
    defineExtension({
      name: 'nested-evidence',
      tools: [
        defineTool({
          name: 'leaf',
          description: 'Return evidence',
          parameters: obj({ value: str() }),
          prepareArguments: () => ({ value }),
          callers: ['tools'],
          execute: async (args, api) => {
            executions++
            api.output('working')
            return {
              output: [{ type: 'text' as const, text: args.value }],
              details: { proof: true }
            }
          }
        }),
        defineTool({
          name: 'script',
          description: 'Call nested tools',
          parameters: obj({}),
          execute: async (_args, api, context) => {
            await Promise.all([
              api.executeTool('leaf', { value: 'repair me' }, context, { key: 'a' }),
              api.executeTool('leaf', { value: 'repair me' }, context, { key: 'b' })
            ])
            if (fails) throw new Error('outer failure')
            return { output: [{ type: 'text' as const, text: 'done' }] }
          }
        })
      ]
    })
  )
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('script', {}, { id: 'script' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')
  ])
  const handle = confirmed(await runtime.create(sessionOptions))
  await handle.input.submit!(draft('nested'))
  await runtime.settled()
  const archived = confirmed(await handle.archive())
  const parts = archived.messages
    .flatMap((message) => message.parts)
    .filter((part) => part.type === 'dynamic-tool' && part.toolName === 'leaf')
  expect(parts).toHaveLength(2)
  expect(new Set(parts.map((part) => (part.type === 'dynamic-tool' ? part.toolCallId : ''))).size).toBe(2)
  for (const part of parts)
    expect(part).toMatchObject({
      state: 'output-available',
      input: { value },
      output: { content: [{ type: 'text', text: value }], details: { proof: true } },
      callProviderMetadata: { pi: { parentToolCallId: 'script' } }
    })
  await runtime.shutdown()
  const recovered = confirmed(await createPiDurableRuntime(options))
  onTestFinished(async () => {
    await recovered.shutdown()
  })
  const reopened = confirmed(await recovered.open(handle.thread))
  expect(confirmed(await reopened.archive()).messages).toEqual(archived.messages)
  expect(executions).toBe(2)
})

// Approvals are keyed by this ID; a nested call without one is blocked before the user can approve it.
it('names model and nested tool calls by the IDs their projected parts carry', async () => {
  const { runtime, faux, registry } = await setup()
  const tasks: Record<string, string> = {}
  registry.install(
    defineExtension({
      name: 'nested-identity',
      tools: [
        defineTool({
          name: 'leaf',
          description: 'Nested call',
          parameters: obj({}),
          callers: ['tools'],
          execute: async (_args, api) => {
            tasks.leaf = String(api.taskId)
            return { output: [{ type: 'text' as const, text: 'leaf' }] }
          }
        }),
        defineTool({
          name: 'script',
          description: 'Model call',
          parameters: obj({}),
          execute: async (_args, api, context) => {
            tasks.script = String(api.taskId)
            await api.executeTool('leaf', {}, context, { key: 'a' })
            return { output: [{ type: 'text' as const, text: 'done' }] }
          }
        })
      ]
    })
  )
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('script', {}, { id: 'script' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')
  ])
  const handle = confirmed(await runtime.create(sessionOptions))
  await handle.input.submit!(draft('nested identity'))
  await runtime.settled()

  const parts = confirmed(await handle.archive()).messages.flatMap((message) => message.parts)
  const shown = (name: string) => parts.find((part) => part.type === 'dynamic-tool' && part.toolName === name)
  for (const name of ['script', 'leaf']) {
    const id = await handle.durable.behaviorToolCallId({ thread: handle.thread.id, key: callKeyOf(tasks[name]) })
    expect(id).toBeDefined()
    expect(shown(name)).toMatchObject({ toolCallId: id })
  }
})

it.each([false, true])('keeps recursive nested errors terminal (cancel=%s)', async (cancel) => {
  const { runtime, faux, registry } = await setup()
  const reached = gate()
  registry.install(
    defineExtension({
      name: 'recursive',
      tools: [
        defineTool({
          name: 'leaf',
          description: 'Fail or wait',
          parameters: obj({}),
          callers: ['tools'],
          execute: async (_args, _api, context) => {
            reached.resolve()
            if (cancel) await awaitWithContext(new Promise<never>(() => {}), context)
            throw new Error('nested failure')
          }
        }),
        defineTool({
          name: 'middle',
          description: 'Nested owner',
          parameters: obj({}),
          callers: ['tools'],
          execute: async (_args, api, context) => {
            const result = await api.executeTool('leaf', {}, context, { key: 'leaf' })
            return { output: [{ type: 'text' as const, text: 'middle' }], isError: result.isError }
          }
        }),
        defineTool({
          name: 'script',
          description: 'Outer owner',
          parameters: obj({}),
          execute: async (_args, api, context) => {
            await api.executeTool('middle', {}, context, { key: 'middle' })
            return { output: [{ type: 'text' as const, text: 'outer' }] }
          }
        })
      ]
    })
  )
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('script', {}, { id: 'script' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')
  ])
  const handle = confirmed(await runtime.create(sessionOptions))
  await handle.input.submit!(draft('recursive'))
  await reached.promise
  if (cancel) confirmed(await handle.interrupt!())
  await runtime.settled()
  const parts = confirmed(await handle.archive()).messages.flatMap((message) => message.parts)
  const leaf = parts.find((part) => part.type === 'dynamic-tool' && part.toolName === 'leaf')
  expect(leaf).toMatchObject({
    state: 'output-error',
    callProviderMetadata: { pi: { parentToolCallId: 'script/middle' } }
  })
  expect(parts.find((part) => part.type === 'dynamic-tool' && part.toolName === 'middle')).toMatchObject({
    state: 'output-error'
  })
})

it('recovers retained nested evidence without rerunning a completed leaf after shutdown', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'durable-nested-recovery-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const { runtime, faux, registry, options } = await setup(() => openNodeSqliteStorage(join(dir, 'session.sqlite')))
  const reached = gate()
  let executions = 0
  let recovering = false
  registry.install(
    defineExtension({
      name: 'nested-recovery',
      tools: [
        defineTool({
          name: 'leaf',
          description: 'Produce evidence once',
          parameters: obj({}),
          callers: ['tools'],
          execute: async () => {
            executions++
            return { output: [{ type: 'text' as const, text: 'retained before shutdown' }] }
          }
        }),
        defineTool({
          name: 'script',
          description: 'Wait after a completed child',
          parameters: obj({}),
          execute: async (_args, api, context) => {
            await api.executeTool('leaf', {}, context, { key: 'leaf' })
            reached.resolve()
            if (!recovering) await awaitWithContext(new Promise<never>(() => {}), context)
            return { output: [{ type: 'text' as const, text: 'resumed' }] }
          }
        })
      ]
    })
  )
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall('script', {}, { id: 'script' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('done')
  ])
  const handle = confirmed(await runtime.create(sessionOptions))
  await handle.input.submit!(draft('recover nested'))
  await reached.promise
  await runtime.shutdown()
  recovering = true
  const recovered = confirmed(await createPiDurableRuntime(options))
  onTestFinished(async () => {
    await recovered.shutdown()
  })
  const reopened = confirmed(await recovered.open(handle.thread))
  confirmed(await recovered.resume())
  await recovered.settled()
  const parts = confirmed(await reopened.archive()).messages.flatMap((message) => message.parts)
  expect(parts.filter((part) => part.type === 'dynamic-tool' && part.toolName === 'leaf')).toEqual([
    expect.objectContaining({
      toolCallId: 'script/leaf',
      state: 'output-available',
      output: expect.objectContaining({ content: [{ type: 'text', text: 'retained before shutdown' }] })
    })
  ])
  expect(executions).toBe(1)
})

it('predicts from durable context without committing prediction messages or tasks', async () => {
  const { runtime, faux } = await setup()
  faux.setResponses([
    fauxAssistantMessage('Fixed the original issue.'),
    fauxAssistantMessage('Checked the fix.'),
    (context) => {
      expect(context.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ role: 'user', content: 'Fix the original issue' }),
          expect.objectContaining({ role: 'user', content: 'exact prediction instruction' })
        ])
      )
      expect(getCurrentTools(context.messages)).toEqual([])
      return fauxAssistantMessage('run the tests')
    },
    fauxAssistantMessage([fauxToolCall('bash', { command: 'echo forbidden' })], { stopReason: 'toolUse' })
  ])
  const root = confirmed(await runtime.create(sessionOptions))
  expect(await root.durable.runState()).toBe('idle')
  expect((await root.input.submit!(draft('Fix the original issue'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(await root.durable.predictPrompt('exact prediction instruction', new AbortController().signal)).toBe('')
  await root.input.submit!(draft('Check the fix'))
  await runtime.settled()
  const before = confirmed(await root.archive())
  expect(await root.durable.runState()).toBe('completed')
  expect(await root.durable.hasGoal()).toBe(false)
  const facts = await factsOf(runtime, root)
  expect(await root.durable.predictPrompt('exact prediction instruction', new AbortController().signal)).toBe(
    'run the tests'
  )
  expect(confirmed(await root.archive())).toEqual(before)
  expect(await factsOf(runtime, root)).toEqual(facts)
  expect(await root.durable.predictPrompt('exact prediction instruction', new AbortController().signal)).toBe('')
  expect(confirmed(await root.archive())).toEqual(before)
  expect(await factsOf(runtime, root)).toEqual(facts)
})

it('keeps native compaction summaries out of live observations and committed archives', async () => {
  const { runtime, faux } = await setup()
  faux.setResponses([
    fauxAssistantMessage('First answer. '.repeat(20)),
    fauxAssistantMessage('Second answer. '.repeat(20)),
    fauxAssistantMessage('Compacted summary secret body'),
    fauxAssistantMessage('Post-compaction answer')
  ])
  const root = confirmed(
    await runtime.create({
      ...sessionOptions,
      agent: { ...sessionOptions.agent, compaction: { keepRecentTokens: 1 } }
    })
  )
  const events = await observe(root)
  expect((await root.input.submit!(draft('First turn. '.repeat(20)))).status).toBe('acknowledged')
  await runtime.settled()
  expect((await root.input.submit!(draft('Second turn. '.repeat(20)))).status).toBe('acknowledged')
  await runtime.settled()

  const compacted = confirmed(await root.compact!())
  expect(compacted).toMatchObject({ compacted: true, summary: 'Compacted summary secret body' })
  expect(compacted.firstKeptMessageId).toBeTruthy()

  const texts = (messages: readonly { parts: readonly { type: string; text?: string }[] }[]) =>
    messages.flatMap((message) =>
      message.parts.flatMap((part) => (part.type === 'text' && part.text ? [part.text] : []))
    )

  await expect.poll(() => current(events)).toBeDefined()
  expect(texts(current(events)!.messages).join('\n')).not.toContain('Compacted summary secret body')
  expect(texts(current(events)!.messages).join('\n')).not.toContain(
    'The conversation history before this point was compacted'
  )

  const archive = confirmed(await root.archive())
  expect(texts(archive.messages).join('\n')).not.toContain('Compacted summary secret body')
  expect(texts(archive.messages).join('\n')).not.toContain('The conversation history before this point was compacted')

  expect((await root.input.submit!(draft('Continue after compaction'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(texts(confirmed(await root.archive()).messages)).toContain('Post-compaction answer')
})

it('skips initial cherry.reference-context writes after native turns or compaction while still allowing delta sync (#30257)', async () => {
  const { runtime, faux } = await setup()
  let observedPostCompactionPrompt = ''
  faux.setResponses([
    fauxAssistantMessage('First answer.'),
    fauxAssistantMessage('Second answer.'),
    fauxAssistantMessage('Compacted summary'),
    (context) => {
      observedPostCompactionPrompt = JSON.stringify(context.messages)
      return fauxAssistantMessage('Follow-up answer')
    }
  ])
  const root = confirmed(
    await runtime.create({
      ...sessionOptions,
      agent: { ...sessionOptions.agent, compaction: { keepRecentTokens: 1 } }
    })
  )

  expect((await root.input.submit!(draft('First turn'))).status).toBe('acknowledged')
  await runtime.settled()
  expect((await root.input.submit!(draft('Second turn'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(confirmed(await root.durable.compact())).toEqual({
    compacted: true,
    summary: 'Compacted summary',
    firstKeptMessageId: 'Second turn'
  })

  // Initial reference-context seeding is refused once native history/compaction exists,
  // regardless of the seed id (covers both runSlashCommand and post-goal submit paths).
  expect(await root.durable.seedReference('seed-from-slash', 'Stale full history from slash command')).toBe(
    'history-exists'
  )
  expect(await root.durable.seedReference('seed-from-submit', 'Stale full history from submit')).toBe('history-exists')

  // Explicit cross-agent delta sync must still be accepted.
  await root.durable.syncDelta('cherry.context-sync:delta-1', 'Delta update from another agent')

  expect((await root.input.submit!(draft('Continue after compaction'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(observedPostCompactionPrompt).not.toContain('Stale full history from slash command')
  expect(observedPostCompactionPrompt).not.toContain('Stale full history from submit')
  expect(observedPostCompactionPrompt).toContain('Delta update from another agent')
}, 20_000)

it('self-heals an oversized legacy cherry.reference-context entry by omitting its middle on compact and submit (#27052)', async () => {
  const { runtime, faux } = await setup()
  const modelWindow = faux.models[0].contextWindow
  // Build a legacy oversized reference entry exceeding 50% of the model context window.
  const oversizeChars = Math.ceil(modelWindow * 0.65 * 4)
  const oversizedReference =
    'HEAD_GOAL_ANCHOR\n' +
    'legacy bloat line '.repeat(Math.ceil(oversizeChars / 18)) +
    '\nMIDDLE_ONLY_SECRET_MARKER\n' +
    'more legacy bloat '.repeat(Math.ceil(oversizeChars / 18)) +
    '\nTAIL_LATEST_DECISION'

  // Case 1: manual compact() repairs the oversized reference entry instead of returning compacted: false no-op.
  const rootCompact = confirmed(await runtime.create(sessionOptions))
  expect(await rootCompact.durable.seedReference('legacy-oversized-seed', oversizedReference)).toBe('written')
  const beforeCompactUsage = confirmed(await rootCompact.contextUsage())
  expect(beforeCompactUsage.used!.tokens).toBeGreaterThan(modelWindow * 0.5)

  const compactResult = confirmed(await rootCompact.durable.compact())
  expect(compactResult.compacted).toBe(true)
  const afterCompactUsage = confirmed(await rootCompact.contextUsage())
  expect(afterCompactUsage.used!.tokens).toBeLessThan(modelWindow * 0.35)

  let observedPromptAfterCompact = ''
  faux.setResponses([
    (context) => {
      observedPromptAfterCompact = JSON.stringify(context.messages)
      return fauxAssistantMessage('Recovered after compact')
    }
  ])
  expect((await rootCompact.durable.submitTurn(draft('Continue after compact'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(observedPromptAfterCompact).toContain('HEAD_GOAL_ANCHOR')
  expect(observedPromptAfterCompact).toContain('TAIL_LATEST_DECISION')
  expect(observedPromptAfterCompact).toContain(
    '[Middle of oversized reference history omitted to fit model context window]'
  )
  expect(observedPromptAfterCompact).not.toContain('MIDDLE_ONLY_SECRET_MARKER')

  // Case 2: direct submitTurn() on an already-broken session self-heals before sending to the model.
  const rootSubmit = confirmed(await runtime.create(sessionOptions))
  expect(await rootSubmit.durable.seedReference('legacy-oversized-submit', oversizedReference)).toBe('written')
  let observedPromptAfterSubmit = ''
  faux.setResponses([
    (context) => {
      observedPromptAfterSubmit = JSON.stringify(context.messages)
      return fauxAssistantMessage('Recovered on submit')
    }
  ])
  expect((await rootSubmit.durable.submitTurn(draft('Continue without manual compact'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(observedPromptAfterSubmit).toContain('HEAD_GOAL_ANCHOR')
  expect(observedPromptAfterSubmit).toContain('TAIL_LATEST_DECISION')
  expect(observedPromptAfterSubmit).not.toContain('MIDDLE_ONLY_SECRET_MARKER')

  // Case 3: healthy small reference-context entry is never modified (preserves KV cache).
  const rootHealthy = confirmed(await runtime.create(sessionOptions))
  expect(await rootHealthy.durable.seedReference('healthy-seed', 'HEALTHY_SMALL_REFERENCE')).toBe('written')
  let observedHealthyPrompt = ''
  faux.setResponses([
    (context) => {
      observedHealthyPrompt = JSON.stringify(context.messages)
      return fauxAssistantMessage('Healthy reply')
    }
  ])
  expect((await rootHealthy.durable.submitTurn(draft('Normal follow-up'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(observedHealthyPrompt).toContain('HEALTHY_SMALL_REFERENCE')
  expect(observedHealthyPrompt).not.toContain('[Middle of oversized reference history omitted')
}, 20_000)

it('reports firstKeptMessageId from native compaction and skips redundant repair scans on healthy high-occupancy turns', async () => {
  const { runtime, faux } = await setup()
  const root = confirmed(
    await runtime.create({
      ...sessionOptions,
      agent: { ...sessionOptions.agent, compaction: { keepRecentTokens: 1 } }
    })
  )
  const t1 = draft('TURN_1 early prefix')
  const t2 = draft('TURN_2 retained suffix')
  const t3 = draft('TURN_3 latest turn')

  faux.setResponses([
    fauxAssistantMessage('ANSWER_1'),
    fauxAssistantMessage('ANSWER_2'),
    fauxAssistantMessage('ANSWER_3'),
    fauxAssistantMessage('Compacted summary of turns 1-2.'),
    fauxAssistantMessage('Follow-up after compaction')
  ])
  for (const item of [t1, t2, t3]) {
    expect((await root.durable.submitTurn(item)).status).toBe('acknowledged')
    await runtime.settled()
  }

  // Trigger real native compaction and confirm firstKeptMessageId maps to one of the retained turns.
  const compacted = confirmed(await root.durable.compact())
  expect(compacted.compacted).toBe(true)
  expect(compacted.summary).toContain('Compacted summary')
  expect([t2.inputId, t3.inputId]).toContain(compacted.firstKeptMessageId)
  expect(compacted.firstKeptMessageId).not.toBe(t1.inputId)

  // Subsequent healthy root turn succeeds without altering history.
  expect((await root.durable.submitTurn(draft('Healthy follow-up'))).status).toBe('acknowledged')
  await runtime.settled()
}, 20_000)

it('accepts a seed only before native model input and refuses a second distinct seed', async () => {
  const { runtime, faux } = await setup()
  const root = confirmed(await runtime.create(sessionOptions))
  expect(await root.durable.seedReference('seed-a', 'Bootstrap history A')).toBe('written')
  expect(await root.durable.seedReference('seed-a', 'Bootstrap history A')).toBe('already-present')
  expect(await root.durable.seedReference('seed-b', 'Duplicate bootstrap history B')).toBe('history-exists')

  faux.setResponses([fauxAssistantMessage('First answer.'), fauxAssistantMessage('Second answer.')])
  expect((await root.input.submit!(draft('First turn'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(await root.durable.seedReference('seed-c', 'Late bootstrap history C')).toBe('history-exists')
}, 20_000)

it('refuses a seed after native user input even before a model answer lands', async () => {
  const { runtime, faux } = await setup()
  const provider = gate()
  onTestFinished(() => provider.resolve())
  faux.setResponses([
    async () => {
      await provider.promise
      return fauxAssistantMessage('Answer after gate.')
    }
  ])
  const root = confirmed(await runtime.create(sessionOptions))
  expect((await root.input.submit!(draft('First turn'))).status).toBe('acknowledged')
  expect(await root.durable.seedReference('seed-late', 'Late bootstrap history')).toBe('history-exists')
  provider.resolve()
  await runtime.settled()
}, 20_000)

it('atomically serializes concurrent seedReference calls so only the first seed writes', async () => {
  const { runtime, faux } = await setup()
  let observedPrompt = ''
  faux.setResponses([
    (context) => {
      observedPrompt = JSON.stringify(context.messages)
      return fauxAssistantMessage('Seeded reply.')
    }
  ])
  const root = confirmed(await runtime.create(sessionOptions))
  const results = await Promise.all([
    root.durable.seedReference('seed-first', 'FIRST_ATOMIC_SEED'),
    root.durable.seedReference('seed-first', 'FIRST_ATOMIC_SEED'),
    root.durable.seedReference('seed-second', 'SECOND_CONCURRENT_SEED')
  ])
  expect(results).toEqual(['written', 'already-present', 'history-exists'])

  expect((await root.durable.submitTurn(draft('Follow up'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(observedPrompt).toContain('FIRST_ATOMIC_SEED')
  expect(observedPrompt).not.toContain('SECOND_CONCURRENT_SEED')
}, 20_000)

it('never selects cherry.reference-context seed or delta entries as compaction head', async () => {
  const { runtime, faux } = await setup()
  let observedAfterSeedCompact = ''
  let observedAfterDeltaCompact = ''
  faux.setResponses([
    fauxAssistantMessage('Short answer 1.'),
    fauxAssistantMessage('Summary absorbing seed reference.'),
    (context) => {
      observedAfterSeedCompact = JSON.stringify(context.messages)
      return fauxAssistantMessage('Post-seed-compact answer.')
    },
    fauxAssistantMessage('Short answer after delta.'),
    fauxAssistantMessage('Summary absorbing delta reference.'),
    (context) => {
      observedAfterDeltaCompact = JSON.stringify(context.messages)
      return fauxAssistantMessage('Post-delta-compact answer.')
    }
  ])
  const root = confirmed(
    await runtime.create({
      ...sessionOptions,
      agent: { ...sessionOptions.agent, compaction: { keepRecentTokens: 200 } }
    })
  )

  // Seed exceeds keepRecentTokens so naive cut selection would stop at index 0 and no-op.
  const largeSeed = `SEED_VERBATIM_MARKER ${'historical context '.repeat(120)}`
  expect(await root.durable.seedReference('seed-head-test', largeSeed)).toBe('written')
  const keptTurn = draft('Short turn 1')
  expect((await root.durable.submitTurn(keptTurn)).status).toBe('acknowledged')
  await runtime.settled()

  const firstCompact = confirmed(await root.durable.compact())
  expect(firstCompact).toEqual({
    compacted: true,
    summary: 'Summary absorbing seed reference.',
    firstKeptMessageId: keptTurn.inputId
  })

  expect((await root.durable.submitTurn(draft('Check after seed compact'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(observedAfterSeedCompact).toContain('Summary absorbing seed reference.')
  expect(observedAfterSeedCompact).not.toContain('SEED_VERBATIM_MARKER')

  // Repeat with a delta entry exceeding keepRecentTokens: compaction must summarize it and keep the later turn.
  const largeDelta = `DELTA_VERBATIM_MARKER ${'cross-agent delta '.repeat(120)}`
  await root.durable.syncDelta('cherry.context-sync:delta-head-test', largeDelta)
  const keptAfterDelta = draft('Short turn after delta')
  expect((await root.durable.submitTurn(keptAfterDelta)).status).toBe('acknowledged')
  await runtime.settled()

  const secondCompact = confirmed(await root.durable.compact())
  expect(secondCompact).toEqual({
    compacted: true,
    summary: 'Summary absorbing delta reference.',
    firstKeptMessageId: keptAfterDelta.inputId
  })

  expect((await root.durable.submitTurn(draft('Check after delta compact'))).status).toBe('acknowledged')
  await runtime.settled()
  expect(observedAfterDeltaCompact).toContain('Summary absorbing delta reference.')
  expect(observedAfterDeltaCompact).not.toContain('DELTA_VERBATIM_MARKER')
}, 20_000)

// Catches full uninstall/reinstall churn in syncRegistry when a pending MCP namespace resolves live.
it('incrementally syncs an updated extension and wakes a parked pending-namespace codemode call', async () => {
  const originalOpen = Harness.open.bind(Harness)
  let harnessRegistry: RegistryReader | undefined
  const openSpy = vi.spyOn(Harness, 'open').mockImplementationOnce((storage, opts, ctx) => {
    harnessRegistry = opts.registry
    return originalOpen(storage, opts, ctx)
  })
  onTestFinished(() => openSpy.mockRestore())

  const { runtime, faux, registry } = await setup()
  expect(harnessRegistry).toBeDefined()
  expect(harnessRegistry).not.toBe(registry)
  const codemode = createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false })
  const unrelated = defineExtension({
    name: 'unrelated.ext',
    tools: [
      defineTool({
        name: 'unrelated_ping',
        description: 'stays installed',
        parameters: obj({}),
        execute: async () => ({ output: [{ type: 'text', text: 'ok' }] })
      })
    ]
  })
  registry.install(codemode)
  registry.install(unrelated)
  registry.install(
    defineExtension({
      name: 'mcp.ext',
      namespaces: [{ name: 'mcp__slow', description: 'Slow server', pending: true }],
      tools: []
    })
  )

  const toolExecuted = gate()
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall('codemode', {
        code: "return await tools.mcp__slow__fetch({ text: 'WOKE' })"
      }),
      { stopReason: 'toolUse' }
    ),
    fauxAssistantMessage('all done')
  ])

  const root = confirmed(await runtime.create(sessionOptions))
  expect((await root.input.submit!(draft('call slow tool'))).status).toBe('acknowledged')

  // Wait until the pending tool task is parked sleeping on the gate, then resolve the namespace live.
  await expect
    .poll(
      async () =>
        runtime.durable.commit(async (tx) => {
          const tasks = await tx.scanTasks({ conversationId: conversationId(root.thread.id), status: 'sleeping' }, 16)
          return tasks.items.some((task) => task.kind === 'pi.tool')
        }, BACKGROUND_CONTEXT),
      { timeout: 10_000 }
    )
    .toBe(true)

  const nextMcp = defineExtension({
    name: 'mcp.ext',
    namespaces: [{ name: 'mcp__slow', description: 'Slow server' }],
    tools: [
      defineTool({
        name: 'mcp__slow__fetch',
        namespace: { name: 'mcp__slow', description: 'Slow server' },
        description: 'Fetch after connect',
        parameters: obj({ text: str() }),
        callers: ['model', 'tools'],
        deferred: true,
        execute: async ({ text }) => {
          toolExecuted.resolve()
          return { output: [{ type: 'text', text }] }
        }
      })
    ]
  })
  let publications = 0
  let unrelatedDropped = false
  const stopObserving = harnessRegistry!.subscribe(() => {
    publications += 1
    if (harnessRegistry!.snapshot().extension('unrelated.ext') !== unrelated) unrelatedDropped = true
  })
  onTestFinished(stopObserving)
  registry.install(nextMcp)
  stopObserving()

  expect(publications).toBe(1)
  expect(unrelatedDropped).toBe(false)

  await toolExecuted.promise
  await runtime.settled()

  const entries = await runtime.durable.commit(
    (tx) => tx.scanEntries({ conversationId: conversationId(root.thread.id) }, 100),
    BACKGROUND_CONTEXT
  )
  const toolResult = entries.items
    .flatMap((entry) => entry.model ?? [])
    .find((message) => message.role === 'toolResult' && message.toolName === 'codemode')
  expect(toolResult).toMatchObject({
    isError: false,
    content: expect.arrayContaining([{ type: 'text', text: 'WOKE' }])
  })
  expect(harnessRegistry!.snapshot().extension('unrelated.ext')).toBe(unrelated)
}, 20_000)
