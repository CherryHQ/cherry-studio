import {
  methods,
  RequestError,
  type InitializeRequest,
  type SessionConfigOption,
  type SessionUpdate,
  type RequestPermissionResponse
} from '@agentclientprotocol/sdk'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'

import {
  runtimeId,
  RuntimeMessageStream,
  type InputDraft,
  type ObservationPayload,
  type ThreadSnapshot
} from '@cherrystudio/agent-runtime'

import { AcpSessionControls } from '../src/configuration'
import { Projection } from '../src/projection'
import type { AcpObservationFrame, AcpSessionEvents, AcpThreadHandle } from '../src/v1'
import { configuration, confirmed, deferred, fixture, input } from './fixture'

expectTypeOf<InputDraft & { whenBusy: 'steer' }>().not.toExtend<Parameters<AcpThreadHandle['input']['submit']>[0]>()
expectTypeOf<keyof AcpThreadHandle['input']>().toEqualTypeOf<'submit'>()

const fixtures: ReturnType<typeof fixture>[] = []
const setup: typeof fixture = (...args) => {
  const value = fixture(...args)
  fixtures.push(value)
  return value
}
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(fixtures.splice(0).map((value) => value.cleanup()))
})

async function collect(handle: AcpThreadHandle) {
  const events: ObservationPayload[] = []
  const observer = confirmed(
    await handle.observe((event) => {
      events.push(event)
    })
  )
  await observer.drain()
  return { events, observer }
}

async function finished(handle: AcpThreadHandle, id: string) {
  const { events, observer } = await collect(handle)
  await expect
    .poll(
      () =>
        events.some(
          (event) => event.type === 'input.changed' && event.input.inputId === id && event.input.outcome !== undefined
        ) ||
        events.some(
          (event) =>
            event.type === 'snapshot' && event.inputs.some((item) => item.inputId === id && item.outcome !== undefined)
        )
    )
    .toBe(true)
  await observer.drain()
  return events
}

describe('ACP connection and session ownership', () => {
  it('refuses a different protocol before creating a session', async () => {
    let created = false
    const { runtime } = setup({
      initialize: () => ({ protocolVersion: 2, agentCapabilities: {}, authMethods: [] }),
      'session/new': () => {
        created = true
        return { sessionId: 'bad' }
      }
    })
    expect(await runtime.create(configuration)).toMatchObject({
      status: 'rejected',
      error: { message: 'Unsupported ACP protocol version: 2' }
    })
    expect(created).toBe(false)
  })

  it('coalesces cold opens, captures replay before response and reuses the live owner', async () => {
    let loads = 0
    const { runtime } = setup({
      'session/load': async ({ client, params }) => {
        loads++
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'user_message_chunk', messageId: 'u', content: { type: 'text', text: 'saved' } }
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'a',
            content: { type: 'text', text: 'native history' }
          }
        })
        return {}
      }
    })
    const thread = { backendId: runtimeId<'backend'>('fixture'), id: runtimeId<'thread'>('saved') }
    const [a, b] = (await Promise.all([runtime.open(thread), runtime.open(thread)])).map(confirmed)
    await a.release()
    const c = confirmed(await runtime.open(thread))
    const { events } = await collect(b)
    expect(events[0]).toMatchObject({
      type: 'snapshot',
      messages: [
        { role: 'user', parts: [{ type: 'text', text: 'saved' }] },
        { role: 'assistant', parts: [{ type: 'text', text: 'native history' }] }
      ]
    })
    expect(c.acp.state().messages).toEqual(b.acp.state().messages)
    expect(loads).toBe(1)
  })

  it('does not replace missing or unsupported history with a new session', async () => {
    const thread = { backendId: runtimeId<'backend'>('fixture'), id: runtimeId<'thread'>('missing') }
    let created = false
    const { runtime } = setup({
      'session/new': () => {
        created = true
        return { sessionId: 'new' }
      },
      'session/load': () => {
        throw new RequestError(-32002, 'Missing history')
      }
    })
    expect(await runtime.open(thread)).toMatchObject({ status: 'rejected', error: { message: 'Missing history' } })
    expect(created).toBe(false)
    const unsupported = setup({ initialize: () => ({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] }) })
    expect(await unsupported.runtime.open(thread)).toMatchObject({ status: 'unsupported' })
    expect(await runtime.open({ ...thread, backendId: runtimeId<'backend'>('other') })).toMatchObject({
      status: 'rejected',
      error: { code: 'backend-mismatch' }
    })
  })

  it('routes new-session updates by returned ID and fails explicitly on setup overflow', async () => {
    const good = setup({
      'session/new': async ({ client }) => {
        await client.notify(methods.client.session.update, {
          sessionId: 'elsewhere',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wrong' } }
        })
        await client.notify(methods.client.session.update, {
          sessionId: 'new',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'right' } }
        })
        return { sessionId: 'new' }
      }
    })
    const handle = confirmed(await good.runtime.create(configuration))
    expect((await collect(handle)).events[0]).toMatchObject({
      messages: [{ parts: [{ type: 'text', text: 'right' }] }]
    })
    const overflow = setup({
      'session/new': async ({ client }) => {
        for (let i = 0; i < 257; i++)
          await client.notify(methods.client.session.update, {
            sessionId: 'new',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } }
          })
        return { sessionId: 'new' }
      }
    })
    expect(await overflow.runtime.create(configuration)).toMatchObject({
      status: 'rejected',
      error: { message: 'ACP setup update buffer overflow' }
    })
  })
})

describe('input, permission and cancellation', () => {
  it('runs separate sessions concurrently without sharing native message identity', async () => {
    const ready = deferred<void>()
    let running = 0
    const { runtime } = setup({
      'session/prompt': async ({ client, params }) => {
        if (++running === 2) ready.resolve()
        await ready.promise
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'same',
            content: { type: 'text', text: params.sessionId }
          }
        })
        return { stopReason: 'end_turn' }
      }
    })
    const a = confirmed(await runtime.create(configuration))
    const b = confirmed(await runtime.create(configuration))
    await Promise.all([a.input.submit(input()), b.input.submit(input())])
    await Promise.all([finished(a, 'hello'), finished(b, 'hello')])
    const left = (await collect(a)).events[0] as ThreadSnapshot
    const right = (await collect(b)).events[0] as ThreadSnapshot
    expect(left.messages[0].id).not.toBe(right.messages[0].id)
    expect(left.messages[0].parts).toMatchObject([{ text: a.thread.id }])
    expect(right.messages[0].parts).toMatchObject([{ text: b.thread.id }])
  })
  it.each([undefined, {}, { embeddedContext: false }])(
    'accepts baseline resource links with prompt capabilities %j while rejecting embedded resources',
    async (promptCapabilities) => {
      const { runtime } = setup({
        initialize: () => ({ protocolVersion: 1, agentCapabilities: { promptCapabilities }, authMethods: [] }),
        'session/prompt': async ({ client, params }) => {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'user_message_chunk', content: params.prompt[0] }
          })
          return { stopReason: 'end_turn' }
        }
      })
      const handle = confirmed(await runtime.create(configuration))
      expect(
        await handle.acp.submit({
          ...input('embedded'),
          content: [{ type: 'resource', resource: { uri: 'file:///context', text: 'embedded context' } }]
        })
      ).toMatchObject({ status: 'unsupported', error: { code: 'unsupported-prompt-content' } })
      const reference = { type: 'resource_link' as const, uri: 'file:///context', name: 'Context' }
      expect(await handle.acp.submit({ ...input('reference'), content: [reference] })).toMatchObject({
        status: 'acknowledged'
      })
      await finished(handle, 'reference')
      expect(handle.acp.state().messages).toMatchObject([{ chunks: [{ content: reference }] }])
    }
  )

  it('acknowledges only dispatch and prevents concurrent, duplicate and unsupported inputs', async () => {
    const end = deferred<void>()
    let prompts = 0
    const { runtime } = setup({
      'session/prompt': async () => {
        prompts++
        await end.promise
        return { stopReason: 'end_turn' }
      }
    })
    const handle = confirmed(await runtime.create(configuration))
    expect(handle.input).not.toHaveProperty('followUp')
    expect(handle.input).not.toHaveProperty('steer')
    const [first, second] = await Promise.all([handle.input.submit(input()), handle.input.submit(input('busy'))])
    expect(first).toEqual({ status: 'acknowledged', inputId: 'hello', facts: ['dispatch-started'] })
    expect(second).toMatchObject({ status: 'rejected', error: { code: 'busy' } })
    expect(await handle.input.submit(input())).toMatchObject({
      status: 'rejected',
      error: { code: 'duplicate-input' }
    })
    end.resolve()
    await finished(handle, 'hello')
    expect(prompts).toBe(1)
    expect(await handle.input.submit(input())).toMatchObject({ status: 'rejected' })
  })

  it.each([
    ['end_turn', 'completed'],
    ['cancelled', 'aborted'],
    ['max_tokens', 'unanswered'],
    ['max_turn_requests', 'unanswered'],
    ['refusal', 'unanswered']
  ] as const)('preserves native %s as %s', async (stopReason, outcome) => {
    const { runtime } = setup({ 'session/prompt': () => ({ stopReason, _meta: { evidence: true } }) })
    const handle = confirmed(await runtime.create(configuration))
    await handle.input.submit(input())
    await finished(handle, 'hello')
    const { events } = await collect(handle)
    expect(events[0]).toMatchObject({ inputs: [{ outcome, facts: ['dispatch-started'] }] })
    expect(handle.acp.state().turns).toEqual([
      { inputId: 'hello', response: { stopReason, _meta: { evidence: true } } }
    ])
  })

  it.each([{ stopReason: 'unknown' }, { stopReason: 'toString' }, { stopReason: ['end_turn'] }, {}])(
    'keeps the outcome unknown and closes admission after an invalid prompt response %j',
    async (response) => {
      const { runtime } = setup({ 'session/prompt': () => JSON.parse(JSON.stringify(response)) })
      const handle = confirmed(await runtime.create(configuration))
      const { events, observer } = await collect(handle)
      expect(await handle.input.submit(input())).toMatchObject({ status: 'acknowledged' })
      await expect.poll(() => events.some((event) => event.type === 'gap')).toBe(true)
      await observer.drain()
      const failure = events.find((event) => event.type === 'input.changed' && event.input.error !== undefined)
      expect(failure).toMatchObject({
        input: { inputId: 'hello', facts: ['dispatch-started'], error: { code: 'projection-failed' } }
      })
      expect(failure).not.toHaveProperty('input.outcome')
      expect(events).toContainEqual({ type: 'activity.changed', activity: { state: 'unknown' } })
      expect(handle.acp.state().turns).toEqual([])
      expect(await handle.input.submit(input('next'))).toMatchObject({ status: 'rejected' })
    }
  )

  it('reports a remote request error without retrying or promising no tool effects', async () => {
    let prompts = 0
    const { runtime } = setup({
      'session/prompt': () => {
        prompts++
        throw new RequestError(-32603, 'Tool already ran')
      }
    })
    const handle = confirmed(await runtime.create(configuration))
    await handle.input.submit(input())
    await finished(handle, 'hello')
    expect((await collect(handle)).events[0]).toMatchObject({
      inputs: [{ outcome: 'failed', error: { message: 'Tool already ran' } }]
    })
    expect(prompts).toBe(1)
  })

  it('cancels a pending permission, retains trailing output, and ignores stale approval', async () => {
    const offered = deferred<void>()
    const selection = deferred<RequestPermissionResponse>()
    const answers: RequestPermissionResponse[] = []
    let signal: AbortSignal | undefined
    const f = setup(
      {
        'session/prompt': async ({ client, params }) => {
          answers.push(
            await client.request(methods.client.session.requestPermission, {
              sessionId: params.sessionId,
              toolCall: { toolCallId: 'tool', title: 'Run' },
              options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }]
            })
          )
          await f.cancelled.promise
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'tail' } }
          })
          return { stopReason: 'cancelled' }
        }
      },
      {
        callbacks: {
          permission: async (_, context) => {
            signal = context.signal
            offered.resolve()
            return selection.promise
          }
        }
      }
    )
    const handle = confirmed(await f.runtime.create(configuration))
    await handle.input.submit(input())
    await offered.promise
    expect(await handle.interrupt!()).toMatchObject({ status: 'confirmed' })
    expect(signal?.aborted).toBe(true)
    selection.resolve({ outcome: { outcome: 'selected', optionId: 'once' } })
    expect(answers).toEqual([{ outcome: { outcome: 'cancelled' } }])
    expect((await collect(handle)).events[0]).toMatchObject({
      messages: [{ parts: [{ type: 'text', text: 'tail' }] }],
      inputs: [{ outcome: 'aborted' }]
    })
  })

  it.each([undefined, 'invented', 'once'])('authorizes only an offered option (%s)', async (optionId) => {
    const answer = deferred<RequestPermissionResponse>()
    const { runtime } = setup(
      {
        'session/prompt': async ({ client, params }) => {
          answer.resolve(
            await client.request(methods.client.session.requestPermission, {
              sessionId: params.sessionId,
              toolCall: { toolCallId: 'tool', title: 'Run' },
              options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }]
            })
          )
          return { stopReason: 'end_turn' }
        }
      },
      { callbacks: optionId ? { permission: async () => ({ outcome: { outcome: 'selected', optionId } }) } : {} }
    )
    const handle = confirmed(await runtime.create(configuration))
    await handle.input.submit(input())
    expect(await answer.promise).toEqual(
      optionId === 'once' ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } }
    )
    await finished(handle, 'hello')
  })

  it('preserves genuine completion racing cancellation', async () => {
    const f = setup({
      'session/prompt': async () => {
        await f.cancelled.promise
        return { stopReason: 'end_turn' }
      }
    })
    const handle = confirmed(await f.runtime.create(configuration))
    await handle.input.submit(input())
    expect(await handle.interrupt!()).toMatchObject({ status: 'confirmed' })
    expect((await collect(handle)).events[0]).toMatchObject({ inputs: [{ outcome: 'completed' }] })
  })

  it('keeps execution unknown after disconnect and does not retry', async () => {
    const seen = deferred<void>()
    const f = setup({
      'session/prompt': async ({ signal }) => {
        seen.resolve()
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        return { stopReason: 'cancelled' }
      }
    })
    const handle = confirmed(await f.runtime.create(configuration))
    const { events, observer } = await collect(handle)
    await handle.input.submit(input())
    await seen.promise
    f.disconnect()
    await expect.poll(() => events.some((event) => event.type === 'gap' && event.reason === 'disconnected')).toBe(true)
    await observer.drain()
    const failure = events.find((event) => event.type === 'input.changed' && event.input.error !== undefined)
    expect(failure).toMatchObject({ input: { inputId: 'hello', facts: ['dispatch-started'] } })
    expect(failure).not.toHaveProperty('input.outcome')
    expect(events).toContainEqual({ type: 'activity.changed', activity: { state: 'unknown' } })
    expect(await handle.interrupt!()).toMatchObject({ status: 'rejected', error: { code: 'access-closed' } })
    expect(await handle.input.submit(input('next'))).toMatchObject({ status: 'rejected' })
  })
})

describe('projection and observation', () => {
  it.each([2, 32])('appends a fixed suffix without reading %i settled media parts', async (count) => {
    const projection = new Projection(
      'session',
      { id: runtimeId('thread'), backendId: runtimeId('backend') },
      new AcpSessionControls(),
      (error) => {
        throw error
      }
    )
    const change = (content: Extract<SessionUpdate, { sessionUpdate: 'agent_message_chunk' }>['content']) =>
      projection.update({ sessionUpdate: 'agent_message_chunk', messageId: 'mixed', content })
    try {
      for (let i = 0; i < count; i++) await change({ type: 'image', mimeType: 'image/png', data: 'AA==' })
      await change({ type: 'text', text: 'A' })
      const events: ObservationPayload[] = []
      const observer = projection.feed.observe((event) => {
        events.push(event)
      })
      await observer.drain()
      const read = projection.feed.message.bind(projection.feed)
      let visits = 0
      const measured = vi.spyOn(projection.feed, 'message').mockImplementation((id) => {
        const message = read(id)
        return (
          message && {
            ...message,
            parts: new Proxy(message.parts, {
              get(target, key, receiver) {
                if (typeof key === 'string' && /^\d+$/.test(key) && Number(key) < count) visits++
                return Reflect.get(target, key, receiver)
              }
            })
          }
        )
      })
      await change({ type: 'text', text: 'B' })
      measured.mockRestore()
      await observer.drain()
      expect(visits).toBe(0)
      expect(events.at(-1)).toMatchObject({
        type: 'message.parts',
        changes: [{ type: 'append', part: count, text: 'B' }]
      })
      expect(projection.feed.snapshot.messages[0].parts.at(-1)).toMatchObject({ text: 'AB' })
      await observer.stop()
    } finally {
      await projection.close()
    }
  })

  it('preserves text/file/text part order within one native message', async () => {
    const { runtime } = setup({
      'session/prompt': async ({ client, params }) => {
        for (const content of [
          { type: 'text', text: 'before' },
          { type: 'image', data: 'AA==', mimeType: 'image/png' },
          { type: 'text', text: 'after' }
        ] as const) {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', messageId: 'mixed', content }
          })
        }
        return { stopReason: 'end_turn' }
      }
    })
    const handle = confirmed(await runtime.create(configuration))
    await handle.input.submit(input())
    await finished(handle, 'hello')
    expect((await collect(handle)).events[0]).toMatchObject({
      messages: [
        {
          parts: [
            { type: 'text', text: 'before', state: 'done' },
            { type: 'file', mediaType: 'image/png' },
            { type: 'text', text: 'after', state: 'done' }
          ]
        }
      ]
    })
  })

  it('preserves partial tool fields, native resources and metadata independently of display support', async () => {
    const { runtime } = setup({
      'session/prompt': async ({ client, params }) => {
        const emit = (update: SessionUpdate) =>
          client.notify(methods.client.session.update, { sessionId: params.sessionId, update })
        await emit({
          sessionUpdate: 'agent_thought_chunk',
          messageId: 'same',
          content: { type: 'text', text: 'think' }
        })
        await emit({
          sessionUpdate: 'agent_message_chunk',
          messageId: 'same',
          content: { type: 'text', text: 'answer' }
        })
        await emit({
          sessionUpdate: 'tool_call',
          toolCallId: 't',
          title: 'Read',
          rawInput: { path: '/a' },
          content: [{ type: 'diff', path: '/a', oldText: '', newText: 'new' }]
        })
        await emit({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed', rawOutput: 'done' })
        await emit({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'resource_link', uri: 'file:///private', name: 'reference' },
          _meta: { untouched: true }
        })
        await emit({
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'compact', description: 'Compact' }]
        })
        return { stopReason: 'end_turn' }
      }
    })
    const handle = confirmed(await runtime.create(configuration))
    const frames: AcpObservationFrame[] = []
    const observer = confirmed(
      await handle.acp.observe((frame) => {
        frames.push(frame)
      })
    )
    await handle.input.submit(input())
    await finished(handle, 'hello')
    await observer.drain()
    const state = handle.acp.state()
    expect(new Set(state.messages.map((message) => message.id)).size).toBe(3)
    expect(state.tools).toMatchObject([
      {
        toolCallId: 't',
        title: 'Read',
        rawInput: { path: '/a' },
        content: [{ type: 'diff', newText: 'new' }],
        rawOutput: 'done',
        status: 'completed'
      }
    ])
    expect(frames.filter((frame) => frame.update).map((frame) => frame.update?.sessionUpdate)).toEqual([
      'agent_thought_chunk',
      'agent_message_chunk',
      'tool_call',
      'tool_call_update',
      'agent_message_chunk',
      'available_commands_update'
    ])
    expect(state.messages.at(-1)?.chunks[0]).toMatchObject({
      content: { uri: 'file:///private' },
      _meta: { untouched: true }
    })
    const baseline = (await collect(handle)).events[0] as ThreadSnapshot
    expect(baseline.messages[0].parts).toMatchObject([{ type: 'reasoning', text: 'think' }])
    expect(baseline.messages[2].parts).toMatchObject([
      {
        type: 'dynamic-tool',
        state: 'output-available',
        input: { path: '/a' },
        output: { rawOutput: 'done', content: [{ type: 'diff', path: '/a', oldText: '', newText: 'new' }] }
      }
    ])
    expect(baseline.messages[3].parts).toEqual([
      {
        type: 'source-url',
        sourceId: 'file:///private',
        url: 'file:///private',
        title: 'reference',
        providerMetadata: { acp: { name: 'reference' } }
      }
    ])
  })

  it('isolates slow observers and handle release from other accesses and execution', async () => {
    const release = deferred<void>()
    const end = deferred<void>()
    const f = setup({
      'session/prompt': async ({ client, params }) => {
        for (let i = 0; i < 120; i++)
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: '.' } }
          })
        end.resolve()
        return { stopReason: 'end_turn' }
      }
    })
    const a = confirmed(await f.runtime.create(configuration))
    const b = confirmed(await f.runtime.open(a.thread))
    const slow: ObservationPayload[] = []
    const observer = confirmed(
      await b.observe(async (event) => {
        slow.push(event)
        if (slow.length === 1) await release.promise
      })
    )
    await a.input.submit(input())
    await a.release()
    await end.promise
    await finished(b, 'hello')
    release.resolve()
    await observer.drain()
    expect(slow.some((event) => event.type === 'gap' && event.reason === 'overflow')).toBe(true)
    const baseline = (await collect(b)).events[0] as ThreadSnapshot
    expect(baseline.messages[0].parts).toMatchObject([{ text: '.'.repeat(120) }])
    expect(await a.input.submit(input('after-release'))).toMatchObject({ status: 'rejected' })
  })

  it.each(['response', 'notification'] as const)(
    'invalidates context measurements on model changes via %s until fresh usage arrives',
    async (source) => {
      const modelOptions = (currentValue: string): SessionConfigOption[] => [
        {
          id: 'model',
          name: 'Model',
          type: 'select',
          category: 'model',
          currentValue,
          options: [
            { value: 'small', name: 'Small' },
            { value: 'large', name: 'Large' }
          ]
        }
      ]
      const { runtime, peer } = setup({
        'session/new': () => ({ sessionId: 'context', configOptions: modelOptions('small') }),
        'session/set_config_option': ({ params }) => {
          if (typeof params.value !== 'string') throw new Error('Expected model ID')
          return { configOptions: modelOptions(params.value) }
        }
      })
      const handle = confirmed(await runtime.create(configuration))
      const { events, observer } = await collect(handle)
      const changeModel = async (model: string) => {
        if (source === 'response') confirmed(await handle.acp.setConfigOption('model', model))
        else {
          await peer.client.notify(methods.client.session.update, {
            sessionId: handle.thread.id,
            update: { sessionUpdate: 'config_option_update', configOptions: modelOptions(model) }
          })
          await expect
            .poll(() => handle.acp.state().metadata)
            .toContainEqual({
              sessionUpdate: 'config_option_update',
              configOptions: modelOptions(model)
            })
        }
        await observer.drain()
      }
      const usage = { sessionUpdate: 'usage_update' as const, used: 80, size: 100 }
      await peer.client.notify(methods.client.session.update, { sessionId: handle.thread.id, update: usage })
      await expect.poll(async () => (await handle.contextUsage()).status).toBe('confirmed')
      await changeModel('small')
      expect(await handle.contextUsage()).toMatchObject({
        status: 'confirmed',
        value: { model: 'small', contextWindow: 100, used: { tokens: 80 } }
      })

      await changeModel('large')
      expect(await handle.contextUsage()).toMatchObject({ status: 'unknown' })
      expect(events.at(-1)).toMatchObject({ type: 'snapshot', contextUsage: { status: 'unknown' } })
      expect(handle.acp.state().metadata).toContainEqual(usage)
      await changeModel('small')
      expect(await handle.contextUsage()).toMatchObject({ status: 'unknown' })

      await changeModel('large')
      await peer.client.notify(methods.client.session.update, {
        sessionId: handle.thread.id,
        update: { sessionUpdate: 'usage_update', used: 120, size: 2000 }
      })
      await expect.poll(async () => (await handle.contextUsage()).status).toBe('confirmed')
      await observer.drain()
      expect(events.at(-1)).toMatchObject({
        type: 'snapshot',
        contextUsage: {
          status: 'confirmed',
          value: { model: 'large', contextWindow: 2000, used: { tokens: 120 } }
        }
      })
    }
  )

  it('serializes model writes across accesses and preserves a newer native configuration', async () => {
    const requested = deferred<void>()
    const respond = deferred<void>()
    const options = (currentValue: string): SessionConfigOption[] => [
      {
        id: 'native-model',
        name: 'Model',
        type: 'select',
        category: 'model',
        currentValue,
        options: ['small', 'large', 'native-override'].map((value) => ({ value, name: value }))
      }
    ]
    const { runtime, peer } = setup({
      'session/new': () => ({ sessionId: 'config', configOptions: options('small') }),
      'session/set_config_option': async () => {
        requested.resolve()
        await respond.promise
        return { configOptions: options('large') }
      }
    })
    const handle = confirmed(await runtime.create(configuration))
    const second = confirmed(await runtime.open(handle.thread))
    const selection = handle.acp.selectModel('large')
    try {
      await requested.promise
      expect(await second.acp.selectModel('native-override')).toMatchObject({
        status: 'rejected',
        error: { code: 'control-busy' }
      })
      await peer.client.notify(methods.client.session.update, {
        sessionId: handle.thread.id,
        update: { sessionUpdate: 'config_option_update', configOptions: options('native-override') }
      })
      await expect.poll(() => second.acp.model.activeModel?.id).toBe('native-override')
    } finally {
      respond.resolve()
    }
    expect(await selection).toMatchObject({ status: 'rejected', error: { code: 'model-unconfirmed' } })
    expect(handle.acp.model.activeModel?.id).toBe('native-override')
  })

  it('reads context passively only with native model and capacity evidence', async () => {
    let prompts = 0
    const { runtime, peer } = setup({
      'session/new': () => ({
        sessionId: 'context',
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            type: 'select',
            category: 'model',
            currentValue: 'native-model',
            options: [{ value: 'native-model', name: 'Model' }]
          }
        ]
      }),
      'session/prompt': () => {
        prompts++
        return { stopReason: 'end_turn' }
      }
    })
    const handle = confirmed(await runtime.create(configuration))
    expect(await handle.contextUsage()).toMatchObject({ status: 'unknown' })
    const emptyUsage = { sessionUpdate: 'usage_update' as const, used: 0, size: 0 }
    await peer.client.notify(methods.client.session.update, { sessionId: handle.thread.id, update: emptyUsage })
    await expect.poll(() => handle.acp.state().metadata).toContainEqual(emptyUsage)
    expect(await handle.contextUsage()).toMatchObject({ status: 'unknown' })
    await peer.client.notify(methods.client.session.update, {
      sessionId: handle.thread.id,
      update: { sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 123, currency: 'USD' } }
    })
    await expect.poll(async () => (await handle.contextUsage()).status).toBe('confirmed')
    expect(await handle.contextUsage()).toMatchObject({
      value: { model: 'native-model', contextWindow: 1000, used: { tokens: 100 }, basis: 'current-context' }
    })
    // A subsequent billing-only usage_update with size=0 must not clobber the confirmed context window.
    await peer.client.notify(methods.client.session.update, {
      sessionId: handle.thread.id,
      update: { sessionUpdate: 'usage_update', used: 0, size: 0 }
    })
    await expect.poll(() => handle.acp.state().metadata).toContainEqual(emptyUsage)
    expect(await handle.contextUsage()).toMatchObject({
      status: 'confirmed',
      value: { model: 'native-model', contextWindow: 1000, used: { tokens: 100 }, basis: 'current-context' }
    })
    expect(prompts).toBe(0)
    expect(handle).not.toHaveProperty('subagents')
    expect(await handle.acp.setMode('unsupported')).toMatchObject({ status: 'unsupported' })
  })

  it('merges tool_call_update non-destructively, avoids duplicate tool-input-available chunks, and projects resources', async () => {
    const appendSpy = vi.spyOn(RuntimeMessageStream.prototype, 'append')
    try {
      const { runtime } = setup({
        'session/prompt': async ({ client, params }) => {
          const emit = (update: SessionUpdate) =>
            client.notify(methods.client.session.update, { sessionId: params.sessionId, update })
          await emit({
            sessionUpdate: 'tool_call',
            toolCallId: 't1',
            title: 'Edit file',
            name: 'edit_file',
            kind: 'edit',
            status: 'pending',
            rawInput: { path: '/a' },
            locations: [{ path: '/a', line: 1 }],
            content: [{ type: 'diff', path: '/a', oldText: 'old', newText: 'new' }]
          })
          // Status-only update with explicit nulls must not erase prior fields or repeat tool-input-available.
          await emit({
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            status: 'in_progress',
            title: null,
            name: null,
            kind: null,
            rawInput: null,
            locations: null,
            content: null
          })
          // Updating rawInput/name must emit an updated tool-input-available chunk.
          await emit({
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            name: 'apply_edit',
            rawInput: { path: '/b' }
          })
          await emit({
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            status: 'completed',
            rawOutput: 'ok'
          })
          // Post-completion metadata/location update must not re-emit tool-input-available or tool-output-available.
          await emit({
            sessionUpdate: 'tool_call_update',
            toolCallId: 't1',
            locations: [{ path: '/b', line: 2 }]
          })
          await emit({
            sessionUpdate: 'agent_message_chunk',
            messageId: 'res-msg',
            content: {
              type: 'resource',
              resource: { uri: 'file:///docs/note.txt', mimeType: 'text/markdown', text: '# Hello' }
            }
          })
          await emit({
            sessionUpdate: 'agent_message_chunk',
            messageId: 'res-msg',
            content: {
              type: 'resource',
              resource: { uri: 'file:///docs/blob.bin', mimeType: 'application/octet-stream', blob: 'AQID' }
            }
          })
          await emit({
            sessionUpdate: 'agent_message_chunk',
            messageId: 'res-msg',
            content: {
              type: 'resource_link',
              uri: 'https://example.com/spec',
              name: 'spec',
              title: 'ACP Spec',
              description: 'ACP specification',
              mimeType: 'text/html'
            }
          })
          return { stopReason: 'end_turn' }
        }
      })
      const handle = confirmed(await runtime.create(configuration))
      await handle.input.submit(input())
      await finished(handle, 'hello')

      const state = handle.acp.state()
      expect(state.tools).toMatchObject([
        {
          toolCallId: 't1',
          title: 'Edit file',
          name: 'apply_edit',
          kind: 'edit',
          status: 'completed',
          rawInput: { path: '/b' },
          locations: [{ path: '/b', line: 2 }],
          content: [{ type: 'diff', path: '/a', oldText: 'old', newText: 'new' }],
          rawOutput: 'ok'
        }
      ])

      const toolChunkBatches = appendSpy.mock.calls.map(([chunks]) => chunks.map((chunk) => chunk.type))
      expect(toolChunkBatches).toEqual([
        ['tool-input-available'],
        ['tool-input-available'],
        ['tool-output-available'],
        []
      ])

      const baseline = (await collect(handle)).events[0] as ThreadSnapshot
      expect(baseline.messages[0].parts).toMatchObject([
        {
          type: 'dynamic-tool',
          toolCallId: 't1',
          toolName: 'apply_edit',
          state: 'output-available',
          input: { path: '/b' },
          output: {
            rawOutput: 'ok',
            content: [{ type: 'diff', path: '/a', oldText: 'old', newText: 'new' }]
          },
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'edit',
                filePath: '/a',
                oldString: 'old',
                newString: 'new'
              }
            }
          }
        }
      ])
      expect(baseline.messages[1].parts).toEqual([
        {
          type: 'file',
          mediaType: 'text/markdown',
          filename: 'note.txt',
          url: `data:text/markdown;base64,${Buffer.from('# Hello', 'utf8').toString('base64')}`,
          providerMetadata: { acp: { uri: 'file:///docs/note.txt' } }
        },
        {
          type: 'file',
          mediaType: 'application/octet-stream',
          filename: 'blob.bin',
          url: 'data:application/octet-stream;base64,AQID',
          providerMetadata: { acp: { uri: 'file:///docs/blob.bin' } }
        },
        {
          type: 'source-url',
          sourceId: 'https://example.com/spec',
          url: 'https://example.com/spec',
          title: 'ACP Spec',
          providerMetadata: {
            acp: {
              name: 'spec',
              description: 'ACP specification',
              mimeType: 'text/html'
            }
          }
        }
      ])
    } finally {
      appendSpy.mockRestore()
    }
  })

  it('re-emits tool-input-available when in-progress tool_call_update adds diff or locations with unchanged rawInput', async () => {
    const { runtime } = setup({
      'session/prompt': async ({ client, params }) => {
        const emit = (update: SessionUpdate) =>
          client.notify(methods.client.session.update, { sessionId: params.sessionId, update })
        await emit({
          sessionUpdate: 'tool_call',
          toolCallId: 'edit-incremental',
          title: 'Edit file',
          name: 'edit_file',
          kind: 'edit',
          status: 'in_progress',
          rawInput: {}
        })
        await emit({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'edit-incremental',
          status: 'in_progress',
          locations: [{ path: '/repo/inc.ts', line: 5 }],
          content: [{ type: 'diff', path: '/repo/inc.ts', oldText: 'before', newText: 'after' }]
        })
        return { stopReason: 'end_turn' }
      }
    })
    const handle = confirmed(await runtime.create(configuration))
    await handle.input.submit(input())
    await finished(handle, 'hello')

    const snapshot = (await collect(handle)).events[0] as ThreadSnapshot
    expect(snapshot.messages[0].parts).toMatchObject([
      {
        type: 'dynamic-tool',
        toolCallId: 'edit-incremental',
        callProviderMetadata: {
          cherry: {
            canonicalTool: {
              kind: 'edit',
              filePath: '/repo/inc.ts',
              oldString: 'before',
              newString: 'after'
            }
          }
        }
      }
    ])
  })

  it('refreshes callProviderMetadata when diff arrives on terminal completed or failed updates', async () => {
    const { runtime } = setup({
      'session/prompt': async ({ client, params }) => {
        const emit = (update: SessionUpdate) =>
          client.notify(methods.client.session.update, { sessionId: params.sessionId, update })
        await emit({
          sessionUpdate: 'tool_call',
          toolCallId: 'term-diff-ok',
          title: 'Edit ok',
          name: 'edit_file',
          kind: 'edit',
          status: 'pending',
          rawInput: {}
        })
        await emit({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'term-diff-ok',
          status: 'completed',
          locations: [{ path: '/repo/term-ok.ts' }],
          content: [{ type: 'diff', path: '/repo/term-ok.ts', oldText: 'a', newText: 'b' }],
          rawOutput: 'ok'
        })
        await emit({
          sessionUpdate: 'tool_call',
          toolCallId: 'term-diff-err',
          title: 'Edit err',
          name: 'edit_file',
          kind: 'edit',
          status: 'pending',
          rawInput: {}
        })
        await emit({
          sessionUpdate: 'tool_call_update',
          toolCallId: 'term-diff-err',
          status: 'failed',
          locations: [{ path: '/repo/term-err.ts' }],
          content: [{ type: 'diff', path: '/repo/term-err.ts', oldText: 'x', newText: 'y' }],
          rawOutput: 'failed'
        })
        return { stopReason: 'end_turn' }
      }
    })
    const handle = confirmed(await runtime.create(configuration))
    await handle.input.submit(input())
    await finished(handle, 'hello')

    const snapshot = (await collect(handle)).events[0] as ThreadSnapshot
    expect(snapshot.messages[0].parts).toMatchObject([
      {
        toolCallId: 'term-diff-ok',
        callProviderMetadata: {
          cherry: { canonicalTool: { kind: 'edit', filePath: '/repo/term-ok.ts', oldString: 'a', newString: 'b' } }
        }
      }
    ])
    expect(snapshot.messages[1].parts).toMatchObject([
      {
        toolCallId: 'term-diff-err',
        state: 'output-error',
        callProviderMetadata: {
          cherry: { canonicalTool: { kind: 'edit', filePath: '/repo/term-err.ts', oldString: 'x', newString: 'y' } }
        }
      }
    ])
  })

  it('negotiates logout against agentCapabilities.auth.logout', async () => {
    let logoutCalls = 0
    const unadvertised = setup({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] }),
      logout: () => {
        logoutCalls++
        return {}
      }
    })
    expect(await unadvertised.runtime.logout()).toMatchObject({ status: 'unsupported' })
    expect(logoutCalls).toBe(0)

    const advertised = setup({
      initialize: () => ({ protocolVersion: 1, agentCapabilities: { auth: { logout: {} } }, authMethods: [] }),
      logout: () => {
        logoutCalls++
        return {}
      }
    })
    expect(await advertised.runtime.logout()).toMatchObject({ status: 'confirmed' })
    expect(logoutCalls).toBe(1)
  })

  it('supports session-scoped URL elicitation and elicitation/complete notifications when callbacks are wired', async () => {
    let initCapabilities: unknown
    const completed: string[] = []
    const f = setup(
      {
        initialize: ({ params }) => {
          initCapabilities = params.clientCapabilities
          return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
        }
      },
      {
        callbacks: {
          urlElicitation: async (params, context) => {
            expect(context.thread.id).toBe('session-1')
            expect(params.url).toBe('https://example.com/login')
            return { action: 'accept' }
          },
          elicitationComplete: ({ elicitationId }) => {
            completed.push(elicitationId)
          }
        }
      }
    )
    const handle = confirmed(await f.runtime.create(configuration))
    expect(initCapabilities).toMatchObject({ elicitation: { url: {} } })
    expect(
      await f.peer.client.request(methods.client.elicitation.create, {
        mode: 'url',
        sessionId: handle.thread.id,
        elicitationId: 'elicit-1',
        url: 'https://example.com/login',
        message: 'Open browser to sign in'
      })
    ).toEqual({ action: 'accept' })
    await expect(
      f.peer.client.request(methods.client.elicitation.create, {
        mode: 'url',
        sessionId: 'foreign-session',
        elicitationId: 'elicit-2',
        url: 'https://example.com/login',
        message: 'Foreign'
      })
    ).rejects.toMatchObject({ code: -32002 })
    await f.peer.client.notify(methods.client.elicitation.complete, { elicitationId: 'elicit-1' })
    await expect.poll(() => completed).toEqual(['elicit-1'])
  })

  it('retains accumulated compaction_summary_chunk metadata alongside compaction_update', async () => {
    const f = setup({
      'session/prompt': async ({ client, params }) => {
        const emit = (update: SessionUpdate) =>
          client.notify(methods.client.session.update, { sessionId: params.sessionId, update })
        await emit({ sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'in_progress' })
        await emit({
          sessionUpdate: 'compaction_summary_chunk',
          compactionId: 'c1',
          content: { type: 'text', text: 'First ' }
        })
        await emit({
          sessionUpdate: 'compaction_summary_chunk',
          compactionId: 'c1',
          content: { type: 'text', text: 'Second' }
        })
        await emit({ sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed' })
        return { stopReason: 'end_turn' }
      }
    })
    const handle = confirmed(await f.runtime.create(configuration))
    await handle.input.submit(input())
    await finished(handle, 'hello')

    expect(handle.acp.state().metadata).toEqual([
      { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed' },
      {
        sessionUpdate: 'compaction_summary_chunk',
        compactionId: 'c1',
        content: { type: 'text', text: 'First Second' }
      }
    ])
  })
})

describe('session lifecycle negotiation (systemPrompt, additionalDirectories)', () => {
  it('validates and forwards systemPrompt and additionalDirectories on create and open', async () => {
    const appendOnly = setup({
      initialize: () => ({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { systemPrompt: {} }
        },
        authMethods: []
      })
    })
    expect(
      await appendOnly.runtime.create({
        ...configuration,
        systemPrompt: { mode: 'override', content: [{ type: 'text', text: 'Replace' }] }
      })
    ).toMatchObject({ status: 'rejected', error: { message: 'Agent does not support override system prompt mode' } })
    expect(
      await appendOnly.runtime.create({
        ...configuration,
        systemPrompt: { mode: 'append', content: [] }
      })
    ).toMatchObject({ status: 'rejected', error: { message: 'System prompt content cannot be empty' } })
    expect(
      await appendOnly.runtime.create({
        ...configuration,
        additionalDirectories: ['/fixture/extra']
      })
    ).toMatchObject({ status: 'rejected', error: { message: 'Agent does not support additional directories' } })

    const noPrompt = setup(
      {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: {} },
          authMethods: []
        })
      },
      {
        loadConfiguration: async () => ({
          ...configuration,
          systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Append' }] }
        })
      }
    )
    expect(
      await noPrompt.runtime.open({ backendId: runtimeId<'backend'>('fixture'), id: runtimeId<'thread'>('saved') })
    ).toMatchObject({ status: 'rejected', error: { message: 'Agent does not support system prompt' } })

    const createdParams: unknown[] = []
    const loadedParams: unknown[] = []
    const full = setup(
      {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {
              additionalDirectories: {},
              systemPrompt: { mode: { override: {} } }
            }
          },
          authMethods: []
        }),
        'session/new': ({ params }) => {
          createdParams.push(params)
          return { sessionId: 'new-session' }
        },
        'session/load': ({ params }) => {
          loadedParams.push(params)
          return {}
        }
      },
      {
        loadConfiguration: async () => ({
          ...configuration,
          additionalDirectories: ['/fixture/shared'],
          systemPrompt: { mode: 'override', content: [{ type: 'text', text: 'Override prompt' }] }
        })
      }
    )
    const created = confirmed(
      await full.runtime.create({
        ...configuration,
        additionalDirectories: ['/fixture/extra'],
        systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Append prompt' }] }
      })
    )
    expect(created.thread.id).toBe('new-session')
    expect(createdParams).toEqual([
      {
        cwd: '/fixture/workspace',
        mcpServers: [],
        additionalDirectories: ['/fixture/extra'],
        systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Append prompt' }] }
      }
    ])

    await full.runtime.open({ backendId: runtimeId<'backend'>('fixture'), id: runtimeId<'thread'>('existing') })
    expect(loadedParams).toEqual([
      {
        sessionId: 'existing',
        cwd: '/fixture/workspace',
        mcpServers: [],
        additionalDirectories: ['/fixture/shared'],
        systemPrompt: { mode: 'override', content: [{ type: 'text', text: 'Override prompt' }] }
      }
    ])
  })
})

describe('plans and subagents', () => {
  it('advertises plan and subagents capabilities and manages multi-plan updates and removals', async () => {
    let init: InitializeRequest | undefined
    const { runtime, peer } = setup({
      initialize: ({ params }) => {
        init = params
        return { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] }
      }
    })
    const handle = confirmed(await runtime.create(configuration))
    expect(init?.clientCapabilities).toMatchObject({ plan: {}, subagents: {} })

    const emit = (update: SessionUpdate) =>
      peer.client.notify(methods.client.session.update, { sessionId: handle.thread.id, update })

    await emit({
      sessionUpdate: 'plan_update',
      plan: {
        type: 'items',
        planId: 'plan-1',
        entries: [{ content: 'Step 1', priority: 'high', status: 'in_progress' }]
      }
    })
    await emit({
      sessionUpdate: 'plan_update',
      plan: { type: 'markdown', planId: 'plan-2', content: '# Second plan', path: '/tmp/plan-2.md' }
    })
    await emit({
      sessionUpdate: 'plan_update',
      plan: { type: 'markdown', planId: 'plan-1', content: '# Replaced plan' }
    })
    await emit({ sessionUpdate: 'plan_removed', planId: 'plan-2' })
    await emit({ sessionUpdate: 'plan_removed', planId: 'missing-plan' })
    await emit({
      sessionUpdate: 'plan',
      entries: [{ content: 'Legacy step', priority: 'low', status: 'pending' }]
    })

    await expect.poll(() => handle.acp.state().metadata).toHaveLength(1)
    expect(handle.acp.state().plans).toEqual([{ type: 'markdown', planId: 'plan-1', content: '# Replaced plan' }])
    expect(handle.acp.state().metadata).toEqual([
      { sessionUpdate: 'plan', entries: [{ content: 'Legacy step', priority: 'low', status: 'pending' }] }
    ])
  })

  it('routes announced subagent updates and host callbacks to the parent without leaking into parent messages', async () => {
    const readSessions: string[] = []
    const f = setup(
      {
        'session/prompt': async ({ client, params }) => {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-1',
              title: 'Explorer',
              description: 'Read repository',
              state: { state: 'running' }
            }
          })
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: 'child-1',
              description: null,
              state: { state: 'idle', stopReason: 'end_turn' }
            }
          })
          await client.notify(methods.client.session.update, {
            sessionId: 'child-1',
            update: {
              sessionUpdate: 'agent_message_chunk',
              messageId: 'c-msg',
              content: { type: 'text', text: 'child text' }
            }
          })
          await client.notify(methods.client.session.update, {
            sessionId: 'child-1',
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'child-tool',
              title: 'Child Read',
              status: 'completed'
            }
          })
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'session_message',
              messageId: 'inter-1',
              senderSessionId: params.sessionId,
              recipientSessionId: 'child-1'
            }
          })
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'session_message_chunk',
              messageId: 'inter-1',
              content: { type: 'text', text: 'delegate task' }
            }
          })
          const file = await client.request(methods.client.fs.readTextFile, {
            sessionId: 'child-1',
            path: '/child.txt'
          })
          const perm = await client.request(methods.client.session.requestPermission, {
            sessionId: 'child-1',
            toolCall: { toolCallId: 'child-tool', title: 'Child Read' },
            options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }]
          })
          expect(perm).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } })
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `parent:${file.content}` } }
          })
          return { stopReason: 'end_turn' }
        }
      },
      {
        callbacks: {
          readTextFile: async (params, context) => {
            readSessions.push(`${context.thread.id}:${params.sessionId}`)
            return { content: 'child-ok' }
          },
          permission: async (_params, context) => {
            expect(context.thread.id).toBe('session-1')
            return { outcome: { outcome: 'selected', optionId: 'once' } }
          }
        }
      }
    )
    const handle = confirmed(await f.runtime.create(configuration))
    await handle.input.submit(input())
    await finished(handle, 'hello')

    expect(f.errors).toEqual([])
    expect(readSessions).toEqual(['session-1:child-1'])
    await expect(
      f.peer.client.request(methods.client.fs.readTextFile, { sessionId: 'stranger', path: '/nope' })
    ).rejects.toMatchObject({ code: -32002 })

    const snapshot = (await collect(handle)).events[0] as ThreadSnapshot
    expect(snapshot.messages).toHaveLength(1)
    expect(snapshot.messages[0].parts).toMatchObject([{ type: 'text', text: 'parent:child-ok' }])
    expect(snapshot.subagents).toMatchObject([
      { id: 'child-1', parent: handle.thread, child: { backendId: handle.thread.backendId, id: 'child-1' } }
    ])

    const state = handle.acp.state()
    expect(state.subagents).toMatchObject([
      {
        sessionId: 'child-1',
        parentSessionId: 'session-1',
        title: 'Explorer',
        state: { state: 'idle', stopReason: 'end_turn' },
        messages: [{ chunks: [{ content: { type: 'text', text: 'child text' } }] }],
        tools: [{ toolCallId: 'child-tool', title: 'Child Read', status: 'completed' }]
      }
    ])
    expect(state.subagents[0].description).toBeUndefined()
    expect(state.sessionMessages).toEqual([
      {
        messageId: 'inter-1',
        senderSessionId: 'session-1',
        recipientSessionId: 'child-1',
        content: [{ type: 'text', text: 'delegate task' }]
      }
    ])

    await f.runtime.shutdown()
    await expect(
      f.peer.client.request(methods.client.fs.readTextFile, { sessionId: 'child-1', path: '/after-shutdown' })
    ).rejects.toBeDefined()
  })

  it('clears historical replayed subagent state at the session/load boundary while accepting post-load live status', async () => {
    const f = setup({
      'session/load': async ({ client, params }) => {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: 'child-replay',
            title: 'History Child',
            state: { state: 'running' }
          }
        })
        await client.notify(methods.client.session.update, {
          sessionId: 'child-replay',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'historical child output' } }
        })
        return {}
      }
    })
    const thread = { backendId: runtimeId<'backend'>('fixture'), id: runtimeId<'thread'>('loaded-session') }
    const handle = confirmed(await f.runtime.open(thread))

    expect(handle.acp.state().subagents).toMatchObject([
      {
        sessionId: 'child-replay',
        title: 'History Child',
        messages: [{ chunks: [{ content: { type: 'text', text: 'historical child output' } }] }]
      }
    ])
    expect(handle.acp.state().subagents[0].state).toBeUndefined()

    await f.peer.client.notify(methods.client.session.update, {
      sessionId: 'loaded-session',
      update: {
        sessionUpdate: 'subagent_update',
        sessionId: 'child-replay',
        state: { state: 'running' }
      }
    })
    await vi.waitFor(() =>
      expect(handle.acp.state().subagents[0].state).toEqual({
        state: 'running'
      })
    )
  })
})

describe('unified open, restore negotiation, refused options and live MCP resume policy', () => {
  const mcpA = {
    type: 'http' as const,
    name: 'browser',
    url: 'http://127.0.0.1:4101/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer a' }]
  }
  const mcpB = {
    type: 'http' as const,
    name: 'browser',
    url: 'http://127.0.0.1:4102/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer b' }]
  }
  const mcpExtra = {
    type: 'http' as const,
    name: 'knowledge',
    url: 'http://127.0.0.1:4200/mcp',
    headers: []
  }

  it('passes call-site configuration to open() and negotiates session/resume by default or session/load when harness prefers load', async () => {
    const resumed: unknown[] = []
    const loaded: unknown[] = []
    const f = setup(
      {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            mcpCapabilities: { http: true },
            sessionCapabilities: { resume: {} }
          },
          authMethods: []
        }),
        'session/resume': ({ params }) => {
          resumed.push(params)
          return {}
        },
        'session/load': ({ params }) => {
          loaded.push(params)
          return {}
        }
      },
      { loadConfiguration: undefined }
    )
    const thread = { backendId: runtimeId<'backend'>('fixture'), id: runtimeId<'thread'>('cold-resume') }
    const handle = confirmed(await f.runtime.open(thread, { cwd: '/custom/cwd', mcpServers: [mcpA] }))
    expect(resumed).toEqual([{ sessionId: 'cold-resume', cwd: '/custom/cwd', mcpServers: [mcpA] }])
    expect(loaded).toEqual([])
    const outcome = await handle.acp.runPrompt({
      inputId: runtimeId<'input'>('unified-prompt'),
      content: [{ type: 'text', text: 'hi' }]
    })
    expect(outcome.stopReason).toBe('end_turn')

    const preferredLoad: unknown[] = []
    const fLoad = setup(
      {
        initialize: () => ({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { resume: {} }
          },
          authMethods: []
        }),
        'session/resume': () => {
          throw new Error('should prefer session/load')
        },
        'session/load': ({ params }) => {
          preferredLoad.push(params)
          return {}
        }
      },
      { loadConfiguration: undefined, harness: { preferredRestore: 'load' } }
    )
    confirmed(await fLoad.runtime.open(thread, { cwd: '/load/cwd', mcpServers: [] }))
    expect(preferredLoad).toEqual([{ sessionId: 'cold-resume', cwd: '/load/cwd', mcpServers: [] }])
  })

  it('rejects declared refused options before connecting to the native transport', async () => {
    let connected = 0
    const f = setup(
      {},
      {
        connect: async () => {
          connected++
          throw new Error('connect must not be called for refused options')
        },
        capabilities: {
          refusedOptions: {
            systemPrompt: 'Custom systemPrompt is not supported by this harness',
            mcpServerCredentials: 'Credentialed MCP servers are refused'
          }
        }
      }
    )
    expect(
      await f.runtime.create({
        cwd: '/fixture/workspace',
        mcpServers: [],
        systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'hi' }] }
      })
    ).toMatchObject({
      status: 'unsupported',
      error: {
        operation: 'create',
        code: 'unsupported-option:systemPrompt',
        message: 'Custom systemPrompt is not supported by this harness'
      }
    })
    const thread = { backendId: runtimeId<'backend'>('fixture'), id: runtimeId<'thread'>('refused') }
    expect(await f.runtime.open(thread, { cwd: '/fixture/workspace', mcpServers: [mcpA] })).toMatchObject({
      status: 'unsupported',
      error: {
        operation: 'open',
        code: 'unsupported-option:mcpServerCredentials',
        message: 'Credentialed MCP servers are refused'
      }
    })
    expect(connected).toBe(0)
  })

  it('re-restores live sessions in-process when mcpServersMode is replace and requires a fresh process when incompatible', async () => {
    const resumeCalls: unknown[] = []
    const init = () => ({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: { http: true },
        sessionCapabilities: { resume: {} }
      },
      authMethods: []
    })

    // Replace mode: updates and removals apply in-process via restore
    const replaceable = setup(
      {
        initialize: init,
        'session/resume': ({ params }) => {
          resumeCalls.push(params)
          return {}
        }
      },
      {
        capabilities: { mcpTransports: ['http', 'stdio'], resumeSemantics: { mcpServersMode: 'replace' } }
      }
    )
    const created = confirmed(await replaceable.runtime.create({ cwd: '/ws', mcpServers: [mcpA] }))
    // Same MCP config reuses live session with no extra restore
    confirmed(await replaceable.runtime.open(created.thread, { cwd: '/ws', mcpServers: [mcpA] }))
    expect(resumeCalls).toHaveLength(0)
    // Updated MCP config and removal re-restore in-process
    confirmed(await replaceable.runtime.open(created.thread, { cwd: '/ws', mcpServers: [mcpB] }))
    confirmed(await replaceable.runtime.open(created.thread, { cwd: '/ws', mcpServers: [] }))
    expect(resumeCalls).toEqual([
      { sessionId: created.thread.id, cwd: '/ws', mcpServers: [mcpB] },
      { sessionId: created.thread.id, cwd: '/ws', mcpServers: [] }
    ])

    // Merge mode (e.g. Goose): allows addition/same-name update, rejects removal
    const mergeCalls: unknown[] = []
    const mergeable = setup(
      {
        initialize: init,
        'session/resume': ({ params }) => {
          mergeCalls.push(params)
          return {}
        }
      },
      {
        capabilities: { mcpTransports: ['http', 'stdio'], resumeSemantics: { mcpServersMode: 'merge' } }
      }
    )
    const mergeSession = confirmed(await mergeable.runtime.create({ cwd: '/ws', mcpServers: [mcpA] }))
    confirmed(await mergeable.runtime.open(mergeSession.thread, { cwd: '/ws', mcpServers: [mcpB, mcpExtra] }))
    expect(mergeCalls).toHaveLength(1)
    expect(await mergeable.runtime.open(mergeSession.thread, { cwd: '/ws', mcpServers: [] })).toMatchObject({
      status: 'rejected',
      error: { operation: 'open', code: 'fresh-process-required' }
    })

    // Reuse mode (e.g. Qwen / Z Code) and undeclared: reject any MCP change on live session
    for (const caps of [{ resumeSemantics: { mcpServersMode: 'reuse' as const } }, undefined]) {
      const fReuse = setup({ initialize: init }, { capabilities: caps })
      const live = confirmed(await fReuse.runtime.create({ cwd: '/ws', mcpServers: [mcpA] }))
      expect(await fReuse.runtime.open(live.thread, { cwd: '/ws', mcpServers: [mcpB] })).toMatchObject({
        status: 'rejected',
        error: { operation: 'open', code: 'fresh-process-required' }
      })
    }
  })

  it('delivers synchronous AcpSessionEvents and advertises sessionCapabilities directly through createAcpRuntime', async () => {
    let initCapabilities: unknown
    const texts: string[] = []
    const compactions: unknown[] = []
    const openedSessions: string[] = []
    const events: AcpSessionEvents = {
      opened: (handle) => openedSessions.push(handle.thread.id),
      content: (_kind, block) => {
        if (block.type === 'text') texts.push(block.text)
      },
      tool: () => {},
      plan: () => {},
      title: () => {},
      notice: () => {},
      usage: () => {},
      commands: () => {},
      options: () => {},
      compaction: (event) => compactions.push(event)
    }
    const f = setup(
      {
        initialize: ({ params }) => {
          initCapabilities = params.clientCapabilities
          return { protocolVersion: 1, agentCapabilities: {}, authMethods: [] }
        },
        'session/prompt': async ({ client, params }) => {
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'in_progress' }
          })
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: 'compaction_summary_chunk',
              compactionId: 'c1',
              content: { type: 'text', text: 'compact' }
            }
          })
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed' }
          })
          await client.notify(methods.client.session.update, {
            sessionId: params.sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streamed via events' } }
          })
          return { stopReason: 'end_turn' }
        }
      },
      { events: 'per-session' }
    )
    const handle = confirmed(await f.runtime.create({ cwd: '/ws', mcpServers: [] }, { events }))
    expect(initCapabilities).toMatchObject({
      session: { configOptions: { boolean: {} }, notices: {}, compaction: {} }
    })
    expect(openedSessions).toEqual([handle.thread.id])
    const outcome = await handle.acp.runPrompt({
      inputId: runtimeId<'input'>('ev-1'),
      content: [{ type: 'text', text: 'hello' }]
    })
    expect(outcome.stopReason).toBe('end_turn')
    expect(texts).toEqual(['streamed via events'])
    expect(compactions).toEqual([
      { type: 'compaction-start' },
      { type: 'compaction-complete', compacted: true, summary: 'compact' }
    ])
    expect(await handle.observe(() => {})).toMatchObject({
      status: 'unsupported',
      error: { operation: 'observe', code: 'session-events-mode' }
    })
    await handle.release()
  })
})
