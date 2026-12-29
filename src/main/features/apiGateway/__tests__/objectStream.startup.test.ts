import { UnsupportedFunctionalityError } from '@ai-sdk/provider'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { APICallError, InvalidResponseDataError, RetryError } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { normalizeUpstreamTransportError } from '@main/ai/runtime/aiSdk'
import type { StreamListener } from '@main/ai/streamManager/types'
import { serializeError } from '@main/ai/utils/serializeError'
import { createUniqueModelId, ENDPOINT_TYPE } from '@shared/data/types/model'

const { mockStreamPrompt, mockAbort, mockGetProvider, mockListModels, captured } = vi.hoisted(() => ({
  mockStreamPrompt: vi.fn(),
  mockAbort: vi.fn(),
  mockGetProvider: vi.fn(),
  mockListModels: vi.fn(),
  captured: { listener: undefined as StreamListener | undefined }
}))

vi.mock('@main/utils/appEdition', () => ({ getAppEdition: () => 'global' }))

vi.mock('@data/services/ProviderService', () => ({
  providerService: { getByProviderId: mockGetProvider }
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: { list: mockListModels }
}))

import { createGatewayObjectTransports } from '../objectStream'

const agentContext = {
  agentSessionId: 'session-1',
  reasoningEffort: 'default' as const,
  fastMode: false,
  resolveUsage: () => undefined
}

const waitStartup = async <T>(pending: Promise<T>): Promise<T> =>
  Promise.race([
    pending,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Object startup content timed out')), 500))
  ])

async function collectEvents<T>(events: AsyncIterable<T>, onEvent?: (out: T[]) => void): Promise<T[]> {
  const out: T[] = []
  for await (const event of events) {
    out.push(event)
    onEvent?.(out)
  }
  return out
}

function observeEvents<T>(events: AsyncIterable<T>, ...expected: string[]) {
  const received = Promise.withResolvers<string>()
  const all = collectEvents(events, (out) => {
    const body = JSON.stringify(out)
    if (expected.every((value) => body.includes(value))) received.resolve(body)
  })
  return { received: waitStartup(received.promise), all }
}

beforeEach(() => {
  vi.clearAllMocks()
  captured.listener = undefined
  mockGetProvider.mockReturnValue({ id: 'openai', name: 'OpenAI', isEnabled: true })
  mockListModels.mockReturnValue([
    {
      id: createUniqueModelId('openai', 'gpt-4'),
      providerId: 'openai',
      apiModelId: 'gpt-4',
      capabilities: [],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    }
  ])
  mockStreamPrompt.mockImplementation((opts: { listener: StreamListener }) => {
    captured.listener = opts.listener
  })
  MockApplicationUtils.setService('AiStreamManager', { streamPrompt: mockStreamPrompt, abort: mockAbort })
})

afterEach(() => MockApplicationUtils.resetServices())

describe('createGatewayObjectTransports (tool-input-error & file startup commitment)', () => {
  it('opens a Responses object transport before a tool-first argument is complete', async () => {
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['openai-responses']({ model: 'openai:gpt-4', input: [], stream: true }, {})
    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!
    const toolCallId = 'write'
    const toolName = 'Write'
    listener.onChunk({ type: 'tool-input-start', toolCallId, toolName })
    const response = await waitStartup(pending)
    const observed = observeEvents(response.events, 'response.function_call_arguments.delta', 'partial')
    listener.onChunk({ type: 'tool-input-delta', toolCallId, inputTextDelta: '{"content":"partial' })
    expect(await observed.received).not.toContain('response.function_call_arguments.done')
    listener.onChunk({ type: 'tool-input-delta', toolCallId, inputTextDelta: ' text"}' })
    listener.onChunk({ type: 'tool-input-available', toolCallId, toolName, input: { content: 'partial text' } })
    listener.onChunk({ type: 'finish', finishReason: 'tool-calls' })
    await listener.onDone({ status: 'success' } as never)
    const events = await observed.all
    expect(events.filter((event) => event.type === 'response.function_call_arguments.done')).toMatchObject([
      { arguments: '{"content":"partial text"}' }
    ])
  })

  it.each(['anthropic-messages', 'openai-completions', 'openai-responses', 'google-generative-ai'] as const)(
    '%s resolves startup immediately on valid object tool-input-error without waiting for finish/onDone',
    async (transportKind) => {
      const transports = createGatewayObjectTransports({ agentContext })
      const pending =
        transportKind === 'anthropic-messages'
          ? transports['anthropic-messages'](
              { model: 'openai:gpt-4', max_tokens: 1024, messages: [], stream: true },
              {}
            )
          : transportKind === 'openai-completions'
            ? transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
            : transportKind === 'openai-responses'
              ? transports['openai-responses']({ model: 'openai:gpt-4', input: [], stream: true }, {})
              : transports['google-generative-ai']({ model: 'openai:gpt-4', contents: [] }, {})

      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      listener.onChunk({
        type: 'tool-input-error',
        toolCallId: 'err-call',
        toolName: 'unknown_tool',
        input: { path: { nested: true } },
        errorText: 'Schema mismatch'
      })

      const response = await waitStartup(pending as Promise<{ status: number; events: AsyncIterable<unknown> }>)
      expect(response.status).toBe(200)

      const args = '{"path":{"nested":true}}'
      const expectedName = '"name":"unknown_tool"'
      const expectedArgs =
        transportKind === 'google-generative-ai'
          ? `"args":${args}`
          : `"${transportKind === 'anthropic-messages' ? 'partial_json' : 'arguments'}":${JSON.stringify(args)}`
      const observed = observeEvents(response.events, expectedName, expectedArgs)
      const beforeDone = await observed.received
      expect(beforeDone).toContain(expectedName)
      expect(beforeDone).toContain(expectedArgs)
      if (transportKind === 'anthropic-messages') {
        expect(beforeDone.indexOf('"type":"message_start"')).toBeGreaterThanOrEqual(0)
        expect(beforeDone.indexOf('"type":"message_start"')).toBeLessThan(beforeDone.indexOf(expectedName))
      } else if (transportKind === 'openai-completions') {
        expect(beforeDone.indexOf('"role":"assistant"')).toBeGreaterThanOrEqual(0)
        expect(beforeDone.indexOf('"role":"assistant"')).toBeLessThan(beforeDone.indexOf(expectedName))
      } else if (transportKind === 'openai-responses') {
        expect(beforeDone.indexOf('"type":"response.created"')).toBeGreaterThanOrEqual(0)
        expect(beforeDone.indexOf('"type":"response.in_progress"')).toBeGreaterThan(
          beforeDone.indexOf('"type":"response.created"')
        )
        expect(beforeDone.indexOf('"type":"response.in_progress"')).toBeLessThan(beforeDone.indexOf(expectedName))
      }

      await listener.onDone({} as any)
      const events = await observed.all
      expect(JSON.stringify(events)).toContain('unknown_tool')
    }
  )

  it('google-generative-ai resolves startup immediately on valid base64 data-URL file without waiting for finish/onDone', async () => {
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['google-generative-ai']({ model: 'openai:gpt-4', contents: [] }, {})

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const listener = captured.listener!

    listener.onChunk({
      type: 'file',
      mediaType: 'image/png',
      url: 'data:image/png;base64,AAAA'
    })

    const response = await waitStartup(pending)
    expect(response.status).toBe(200)

    const inlineData = '"inlineData":{"mimeType":"image/png","data":"AAAA"}'
    const observed = observeEvents(response.events, inlineData)
    expect(await observed.received).toContain(inlineData)

    await listener.onDone({} as any)
    const events = await observed.all
    expect(JSON.stringify(events)).toContain('"inlineData":{"mimeType":"image/png","data":"AAAA"}')
  })

  it.each(['anthropic-messages', 'openai-completions', 'openai-responses'] as const)(
    '%s preserves an object startup rejection after an ignored file chunk',
    async (transportKind) => {
      const transports = createGatewayObjectTransports({ agentContext })
      const pending =
        transportKind === 'anthropic-messages'
          ? transports['anthropic-messages'](
              { model: 'openai:gpt-4', max_tokens: 1024, messages: [], stream: true },
              {}
            )
          : transportKind === 'openai-completions'
            ? transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
            : transports['openai-responses']({ model: 'openai:gpt-4', input: [], stream: true }, {})
      const error = new Error('Upstream failed')
      const rejected = expect(pending).rejects.toThrow(error.message)
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      listener.onChunk({ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' })
      await listener.onError({ status: 'error', error: serializeError(error) }, error)

      await rejected
    }
  )

  it.each([
    { transportKind: 'anthropic-messages', openingMarker: '"type":"message_start"' },
    { transportKind: 'openai-completions', openingMarker: '"role":"assistant"' },
    { transportKind: 'openai-responses', openingMarker: '"type":"response.created"' }
  ] as const)(
    '$transportKind emits ordered single opening scaffolding when an ignored file chunk precedes text-delta or onDone',
    async ({ transportKind, openingMarker }) => {
      const openTransport = (transports: ReturnType<typeof createGatewayObjectTransports>) =>
        transportKind === 'anthropic-messages'
          ? transports['anthropic-messages'](
              { model: 'openai:gpt-4', max_tokens: 1024, messages: [], stream: true },
              {}
            )
          : transportKind === 'openai-completions'
            ? transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
            : transports['openai-responses']({ model: 'openai:gpt-4', input: [], stream: true }, {})

      const transportsWithText = createGatewayObjectTransports({ agentContext })
      const pendingWithText = openTransport(transportsWithText)
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listenerWithText = captured.listener!
      let settledWithText = false
      void pendingWithText.then(() => {
        settledWithText = true
      })

      listenerWithText.onChunk({ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' })
      await Promise.resolve()
      expect(settledWithText).toBe(false)

      listenerWithText.onChunk({ type: 'text-delta', id: 't1', delta: 'after ignored file' })
      const responseWithText = await waitStartup(
        pendingWithText as Promise<{ status: number; events: AsyncIterable<unknown> }>
      )
      await listenerWithText.onDone({} as any)
      const eventsWithText = JSON.stringify(await collectEvents(responseWithText.events))
      expect(eventsWithText.split(openingMarker).length - 1).toBe(1)
      expect(eventsWithText.indexOf(openingMarker)).toBeLessThan(eventsWithText.indexOf('after ignored file'))

      captured.listener = undefined
      const transportsDone = createGatewayObjectTransports({ agentContext })
      const pendingDone = openTransport(transportsDone)
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listenerDone = captured.listener!
      listenerDone.onChunk({ type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' })
      await listenerDone.onDone({} as any)
      const responseDone = await waitStartup(pendingDone as Promise<{ status: number; events: AsyncIterable<unknown> }>)
      const eventsDone = JSON.stringify(await collectEvents(responseDone.events))
      expect(eventsDone.split(openingMarker).length - 1).toBe(1)
    }
  )

  it.each([undefined, '', '   '])(
    'rejects malformed tool-input-error before startup when input is %j',
    async (badInput) => {
      const transports = createGatewayObjectTransports({ agentContext })
      const pending = transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
      const settled = pending.then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      )

      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      captured.listener!.onChunk({
        type: 'tool-input-error',
        toolCallId: 'bad-call',
        toolName: 'read_file',
        input: badInput,
        errorText: 'Invalid tool arguments'
      })

      const result = await settled
      expect('error' in result).toBe(true)
      expect((result as { error: Error }).error).toMatchObject({ message: 'Invalid tool arguments' })
      expect(captured.listener!.isAlive?.()).toBe(false)
    }
  )

  it.each(['openai-completions', 'openai-responses', 'anthropic-messages'] as const)(
    '%s forwards raw malformed JSON string tool-input-error without failing startup',
    async (transportKind) => {
      const transports = createGatewayObjectTransports({ agentContext })
      const pending =
        transportKind === 'anthropic-messages'
          ? transports['anthropic-messages'](
              { model: 'openai:gpt-4', max_tokens: 1024, messages: [], stream: true },
              {}
            )
          : transportKind === 'openai-completions'
            ? transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
            : transports['openai-responses']({ model: 'openai:gpt-4', input: [], stream: true }, {})

      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!
      const rawArgs = '{"path": "/tmp/az_ax2.png", "intent": "确认辅助功能列表中 Cherry Studio 的开关状态"'

      listener.onChunk({ type: 'tool-input-start', toolCallId: 'bad-json', toolName: 'read' })
      const response = await waitStartup(pending as Promise<{ status: number; events: AsyncIterable<unknown> }>)
      expect(response.status).toBe(200)

      listener.onChunk({
        type: 'tool-input-delta',
        toolCallId: 'bad-json',
        inputTextDelta: '{"path": "/tmp/az_ax2.png",'
      })
      listener.onChunk({
        type: 'tool-input-delta',
        toolCallId: 'bad-json',
        inputTextDelta: ' "intent": "确认辅助功能列表中 Cherry Studio 的开关状态"'
      })
      listener.onChunk({
        type: 'tool-input-error',
        toolCallId: 'bad-json',
        toolName: 'read',
        input: rawArgs,
        errorText:
          'Invalid input for tool read: JSON parsing failed: Text: {"path": "/tmp/az_ax2.png", "intent": "确认辅助功能列表中 Cherry Studio 的开关状态".\nError message: Expected \',\' or \'}\' after property value in JSON at position 69 (line 1 column 70)'
      })
      listener.onChunk({ type: 'finish', finishReason: 'tool-calls' })
      await listener.onDone({} as any)

      const events = await collectEvents(response.events)
      const joined = JSON.stringify(events)
      expect(joined).toContain('read')
      expect(joined).toContain('az_ax2.png')
      if (transportKind === 'anthropic-messages') {
        const partials = events
          .filter((e: any) => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta')
          .map((e: any) => e.delta.partial_json)
          .join('')
        expect(partials).toBe(rawArgs)
      } else if (transportKind === 'openai-completions') {
        const args = events
          .flatMap((e: any) => e.choices?.[0]?.delta?.tool_calls?.map((tc: any) => tc.function?.arguments ?? '') ?? [])
          .join('')
        expect(args).toBe(rawArgs)
      } else {
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'response.function_call_arguments.done', arguments: rawArgs })
        )
      }
    }
  )

  it('rejects raw malformed JSON string tool-input-error on google-generative-ai', async () => {
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['google-generative-ai']({ model: 'openai:gpt-4', contents: [] }, {})
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    captured.listener!.onChunk({
      type: 'tool-input-error',
      toolCallId: 'bad-call',
      toolName: 'read_file',
      input: 'invalid-json',
      errorText: 'Invalid tool arguments'
    })

    const result = await settled
    expect('error' in result).toBe(true)
    expect((result as { error: Error }).error).toMatchObject({ message: 'Invalid tool arguments' })
    expect(captured.listener!.isAlive?.()).toBe(false)
  })

  it.each([
    { transportKind: 'openai-completions', input: [1, 2], serialized: '[1,2]' },
    { transportKind: 'openai-completions', input: 'Beijing', serialized: '"Beijing"' },
    { transportKind: 'openai-responses', input: [1, 2], serialized: '[1,2]' },
    { transportKind: 'openai-responses', input: 'Beijing', serialized: '"Beijing"' },
    { transportKind: 'anthropic-messages', input: [1, 2], serialized: '[1,2]' },
    { transportKind: 'anthropic-messages', input: 'Beijing', serialized: '"Beijing"' }
  ] as const)(
    '$transportKind forwards non-object tool-input-available $input without failing',
    async ({ transportKind, input, serialized }) => {
      const transports = createGatewayObjectTransports({ agentContext })
      const pending =
        transportKind === 'anthropic-messages'
          ? transports['anthropic-messages'](
              { model: 'openai:gpt-4', max_tokens: 1024, messages: [], stream: true },
              {}
            )
          : transportKind === 'openai-completions'
            ? transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
            : transports['openai-responses']({ model: 'openai:gpt-4', input: [], stream: true }, {})

      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      listener.onChunk({ type: 'tool-input-start', toolCallId: 'non-obj', toolName: 'weather' })
      const response = await waitStartup(pending as Promise<{ status: number; events: AsyncIterable<unknown> }>)
      expect(response.status).toBe(200)

      listener.onChunk({ type: 'tool-input-delta', toolCallId: 'non-obj', inputTextDelta: serialized })
      listener.onChunk({ type: 'tool-input-available', toolCallId: 'non-obj', toolName: 'weather', input })
      listener.onChunk({ type: 'finish', finishReason: 'tool-calls' })
      await listener.onDone({} as any)

      const events = await collectEvents(response.events)
      if (transportKind === 'anthropic-messages') {
        const partials = events
          .filter((e: any) => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta')
          .map((e: any) => e.delta.partial_json)
          .join('')
        expect(partials).toBe(serialized)
      } else if (transportKind === 'openai-completions') {
        const args = events
          .flatMap((e: any) => e.choices?.[0]?.delta?.tool_calls?.map((tc: any) => tc.function?.arguments ?? '') ?? [])
          .join('')
        expect(args).toBe(serialized)
      } else {
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'response.function_call_arguments.done', arguments: serialized })
        )
      }
    }
  )

  it('rejects non-object tool-input-available on google-generative-ai', async () => {
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['google-generative-ai']({ model: 'openai:gpt-4', contents: [] }, {})
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    captured.listener!.onChunk({
      type: 'tool-input-available',
      toolCallId: 'non-obj',
      toolName: 'weather',
      input: [1, 2]
    })

    const result = await settled
    expect('error' in result).toBe(true)
    expect((result as { error: Error }).error).toMatchObject({
      message: 'Invalid tool arguments for weather: expected an object'
    })
    expect(captured.listener!.isAlive?.()).toBe(false)
  })

  it('rejects non-base64 Gemini file chunk before startup', async () => {
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['google-generative-ai']({ model: 'openai:gpt-4', contents: [] }, {})
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    captured.listener!.onChunk({
      type: 'file',
      mediaType: 'image/png',
      url: 'https://example.com/image.png'
    })

    const result = await settled
    expect('error' in result).toBe(true)
    expect((result as { error: Error }).error).toMatchObject({
      message: 'Generated Gemini file must contain base64 data'
    })
    expect(captured.listener!.isAlive?.()).toBe(false)
  })

  it('fails the event stream when malformed tool-input-error or non-base64 file arrives after startup', async () => {
    for (const badChunk of [
      {
        type: 'tool-input-error' as const,
        toolCallId: 'bad-call',
        toolName: 'read_file',
        input: null,
        errorText: 'Invalid tool arguments'
      },
      {
        type: 'file' as const,
        mediaType: 'image/png',
        url: 'https://example.com/image.png'
      }
    ]) {
      captured.listener = undefined
      const transports = createGatewayObjectTransports({ agentContext })
      const pending = transports['google-generative-ai']({ model: 'openai:gpt-4', contents: [] }, {})
      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const listener = captured.listener!

      listener.onChunk({ type: 'text-delta', id: 't1', delta: 'hello' })
      const response = await pending
      listener.onChunk(badChunk)

      await expect(collectEvents(response.events)).rejects.toThrow()
      expect(listener.isAlive?.()).toBe(false)
    }
  })

  it('retries an upstream HTTP/2 startup failure once and returns content on the second attempt', async () => {
    const retryEvents: Array<{ state: string; attempt?: number }> = []
    const retryContext = {
      ...agentContext,
      onRetryEvent: (event: { state: string; attempt?: number }) => retryEvents.push(event)
    }
    const transports = createGatewayObjectTransports({ agentContext: retryContext })
    const pending = transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const first = captured.listener!
    captured.listener = undefined
    const upstream = new Error('Upstream HTTP/2 stream failed')
    await first.onError({ status: 'error', error: serializeError(upstream) } as never, upstream)

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const second = captured.listener!
    second.onChunk({ type: 'text-delta', id: 't1', delta: 'hello' })
    await second.onDone({} as never)

    const response = await waitStartup(pending as Promise<{ status: number; events: AsyncIterable<unknown> }>)
    expect(response.status).toBe(200)
    expect(JSON.stringify(await collectEvents(response.events))).toContain('hello')
    expect(mockStreamPrompt).toHaveBeenCalledTimes(2)
    expect(retryEvents).toEqual([expect.objectContaining({ state: 'retrying', attempt: 2 }), { state: 'settled' }])
  })

  it('retries a plain-object upstream HTTP/2 startup failure once', async () => {
    // An OpenAI-compatible HTTP 200 SSE `data: {"error":{...}}` frame reaches
    // the listener as a plain object; the startup retry must recognize it
    // without requiring an `Error` instance.
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const first = captured.listener!
    captured.listener = undefined
    const plain = { error: { message: 'Upstream HTTP/2 stream failed' } }
    await first.onError({ status: 'error', error: serializeError(plain) } as never, plain)

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const second = captured.listener!
    second.onChunk({ type: 'text-delta', id: 't1', delta: 'hello' })
    await second.onDone({} as never)

    const response = await waitStartup(pending as Promise<{ status: number; events: AsyncIterable<unknown> }>)
    expect(response.status).toBe(200)
    expect(JSON.stringify(await collectEvents(response.events))).toContain('hello')
    expect(mockStreamPrompt).toHaveBeenCalledTimes(2)
  })

  it.each([
    { transportKind: 'openai-completions', prefix: 'chatcmpl-', doublePrefix: 'chatcmpl-chatcmpl-' },
    { transportKind: 'openai-responses', prefix: 'resp_', doublePrefix: 'resp_resp_' }
  ] as const)(
    '$transportKind startup retry emits the resolveUsage ID without double-prefixing it',
    async ({ transportKind, prefix, doublePrefix }) => {
      const usageIds: string[] = []
      const retryContext = {
        ...agentContext,
        resolveUsage: (responseId: string) => {
          usageIds.push(responseId)
          return undefined
        }
      }
      const transports = createGatewayObjectTransports({ agentContext: retryContext })
      const pending =
        transportKind === 'openai-completions'
          ? transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
          : transports['openai-responses']({ model: 'openai:gpt-4', input: [], stream: true }, {})

      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const first = captured.listener!
      captured.listener = undefined
      const upstream = new Error('Upstream HTTP/2 stream failed')
      await first.onError({ status: 'error', error: serializeError(upstream) } as never, upstream)

      await vi.waitFor(() => expect(captured.listener).toBeDefined())
      const second = captured.listener!
      second.onChunk({ type: 'text-delta', id: 't1', delta: 'hello' })
      await second.onDone({} as never)

      const response = await waitStartup(pending as Promise<{ status: number; events: AsyncIterable<unknown> }>)
      expect(response.status).toBe(200)
      const events = (await collectEvents(response.events)) as Array<Record<string, any>>
      const emittedId =
        transportKind === 'openai-completions'
          ? events.find((event) => typeof event.id === 'string')?.id
          : events.find((event) => event.type === 'response.created')?.response?.id

      // Each fresh adapter formats the shared raw ID once, so the retry's
      // wire ID must equal the (single) ID handed to `resolveUsage` — not a
      // doubly-prefixed variant built from the first adapter's formatted ID.
      expect(usageIds).toHaveLength(1)
      expect(usageIds[0]).toMatch(new RegExp(`^${prefix}`))
      expect(emittedId).toBe(usageIds[0])
      expect(JSON.stringify(events)).not.toContain(doublePrefix)
      expect(mockStreamPrompt).toHaveBeenCalledTimes(2)
    }
  )

  it('settles the outer retry status when a recoverable first failure is followed by a terminal second failure', async () => {
    const retryEvents: Array<{ state: string; attempt?: number }> = []
    const retryContext = {
      ...agentContext,
      onRetryEvent: (event: { state: string; attempt?: number }) => retryEvents.push(event)
    }
    const transports = createGatewayObjectTransports({ agentContext: retryContext })
    const pending = transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const first = captured.listener!
    captured.listener = undefined
    await first.onError(
      { status: 'error', error: serializeError(new Error('Upstream HTTP/2 stream failed')) } as never,
      new Error('Upstream HTTP/2 stream failed')
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const second = captured.listener!
    const terminal = new Error('terminal boom')
    await second.onError({ status: 'error', error: serializeError(terminal) } as never, terminal)

    const result = await settled
    expect('error' in result).toBe(true)
    expect(mockStreamPrompt).toHaveBeenCalledTimes(2)
    // The outer `retrying` must settle even though the second startup failed
    // without an inner retry event, so a Pi child never keeps displaying retry.
    expect(retryEvents).toEqual([expect.objectContaining({ state: 'retrying', attempt: 2 }), { state: 'settled' }])
  })

  it('anthropic-messages emits message_start before retry content when the first attempt fails after start', async () => {
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['anthropic-messages'](
      { model: 'openai:gpt-4', max_tokens: 1024, messages: [], stream: true },
      {}
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const first = captured.listener!
    captured.listener = undefined
    // `start` consumes the first adapter's lazy opening state, then the
    // upstream HTTP/2 stream fails before any semantic output.
    first.onChunk({ type: 'start' })
    const upstream = new Error('Upstream HTTP/2 stream failed')
    await first.onError({ status: 'error', error: serializeError(upstream) } as never, upstream)

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const second = captured.listener!
    second.onChunk({ type: 'text-delta', id: 't1', delta: 'hello' })
    await second.onDone({} as never)

    const response = await waitStartup(pending as Promise<{ status: number; events: AsyncIterable<unknown> }>)
    expect(response.status).toBe(200)
    const body = JSON.stringify(await collectEvents(response.events))
    expect(mockStreamPrompt).toHaveBeenCalledTimes(2)
    // The retry runs on a fresh adapter, so its opening frames are emitted
    // again and `message_start` still precedes the retried content.
    expect(body.indexOf('"type":"message_start"')).toBeGreaterThanOrEqual(0)
    expect(body.indexOf('"type":"message_start"')).toBeLessThan(body.indexOf('hello'))
  })

  it('returns a causeless capability error unchanged without making it its own cause', async () => {
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['anthropic-messages'](
      { model: 'openai:gpt-4', max_tokens: 1024, messages: [], stream: true },
      {}
    )
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const capability = new UnsupportedFunctionalityError({ functionality: 'test capability' })
    await captured.listener!.onError({ status: 'error', error: serializeError(capability) } as never, capability)

    const result = await settled
    expect('error' in result).toBe(true)
    // The capability error passes through `objectGatewayError` unchanged; it
    // must keep its identity and stay cause-less instead of becoming its own cause.
    expect((result as { error: unknown }).error).toBe(capability)
    expect((capability as { cause?: unknown }).cause).toBeUndefined()
  })

  it('does not retry a recoverable startup failure when a transport-aware caller owns the retry', async () => {
    const onModelTransportFailure = vi.fn()
    const transports = createGatewayObjectTransports({ agentContext: { ...agentContext, onModelTransportFailure } })
    const pending = transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const upstream = new Error('Upstream HTTP/2 stream failed')
    await captured.listener!.onError({ status: 'error', error: serializeError(upstream) } as never, upstream)

    const result = await settled
    expect('error' in result).toBe(true)
    // The Harness owns transport recovery when it supplies the callback, so
    // the object transport must not issue a second request of its own.
    expect(mockStreamPrompt).toHaveBeenCalledTimes(1)
    expect(mockStreamPrompt).toHaveBeenCalledWith(expect.objectContaining({ onModelTransportFailure }))
  })

  it('does not re-spend an exhausted inner retry budget on a normalized HTTP/2 startup failure', async () => {
    // Prompt prediction (read-only fork) has no transport-aware caller, so
    // this layer owns the startup retry — but only once. When the inner
    // model wrap already exhausted its attempts, the Agent-normalized error
    // still carries the `RetryError` marker in its cause chain; retrying
    // here would issue a second full set of provider requests (8 instead
    // of the inner budget's 4).
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    const exhausted = new RetryError({
      message: 'Failed after 4 attempts. Last error: Upstream HTTP/2 stream failed',
      reason: 'maxRetriesExceeded',
      errors: [
        new APICallError({
          message: 'Upstream HTTP/2 stream failed',
          url: 'https://provider.invalid',
          requestBodyValues: {},
          statusCode: 503
        }),
        new APICallError({
          message: 'Upstream HTTP/2 stream failed',
          url: 'https://provider.invalid',
          requestBodyValues: {},
          statusCode: 503
        })
      ]
    })
    const normalized = normalizeUpstreamTransportError(exhausted)
    await captured.listener!.onError({ status: 'error', error: serializeError(normalized) } as never, normalized)

    const result = await settled
    expect('error' in result).toBe(true)
    expect(mockStreamPrompt).toHaveBeenCalledTimes(1)
  })

  it('does not retry a missing-finish-reason startup failure', async () => {
    const transports = createGatewayObjectTransports({ agentContext })
    const pending = transports['openai-completions']({ model: 'openai:gpt-4', messages: [], stream: true }, {})
    const settled = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error })
    )

    await vi.waitFor(() => expect(captured.listener).toBeDefined())
    // An empty/keepalive-only SSE stream deterministically ends without a
    // finish reason; the object retry must not issue a second request for it.
    const missingFinish = new InvalidResponseDataError({
      data: {},
      message: 'Response stream ended without a finish reason.'
    })
    await captured.listener!.onError({ status: 'error', error: serializeError(missingFinish) } as never, missingFinish)

    const result = await settled
    expect('error' in result).toBe(true)
    expect(mockStreamPrompt).toHaveBeenCalledTimes(1)
  })
})
