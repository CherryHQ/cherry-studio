import { randomUUID } from 'node:crypto'

import { expect, it, onTestFinished, vi } from 'vitest'

import { runtimeId, type RuntimeMessage } from '@cherrystudio/agent-runtime'
import type { ClaudeObservation } from '@cherrystudio/agent-runtime-claude-code'
import { ThreadMessageProjection } from '@main/ai/agentSession/ThreadMessageProjection'

import { ClaudeMessageMetadata, normalizeClaudeToolResult } from '../ClaudeMessageMetadata'
import type { McpToolDisplayMetadata } from '../types'

async function project(message: RuntimeMessage, native: ClaudeObservation['native'] = []) {
  const metadata = new ClaudeMessageMetadata()
  const projection = new ThreadMessageProjection(
    { backendId: runtimeId('claude'), id: runtimeId('root') },
    metadata.decorate
  )
  const batch: ClaudeObservation = { events: [{ type: 'message.reconcile', message }], native, retracted: [] }
  metadata.accept(batch)
  await projection.accept(batch.events[0])
  const messages = projection.snapshot().messages
  await projection.close()
  return messages
}

it('times each reasoning block through its own end and preserves timing through canonical replacement', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const metadata = new ClaudeMessageMetadata()
  const projection = new ThreadMessageProjection(
    { backendId: runtimeId('claude'), id: runtimeId('root') },
    metadata.decorate
  )
  onTestFinished(() => projection.close())
  const startedAt = Date.now()
  const accept = async (parts: RuntimeMessage['parts'], complete = false) => {
    const event: Extract<ClaudeObservation['events'][number], { type: 'message.reconcile' }> = {
      type: 'message.reconcile',
      message: {
        id: complete ? 'canonical' : 'partial',
        role: 'assistant',
        parts,
        metadata: { completeness: complete ? 'complete' : 'partial' }
      }
    }
    if (complete) Object.assign(event, { replaces: [{ session: projection.thread, id: runtimeId<'item'>('partial') }] })
    const batch: ClaudeObservation = {
      events: [event],
      native: [
        {
          source: 'live',
          message: {
            type: 'stream_event',
            event: { type: 'message_stop' },
            parent_tool_use_id: null,
            uuid: randomUUID(),
            session_id: 'session'
          }
        }
      ],
      retracted: []
    }
    await projection.accept(batch.events, metadata.accept(batch) ? true : [])
  }
  await accept([{ type: 'reasoning', text: 'First', state: 'streaming' }])
  vi.advanceTimersByTime(100)
  const first = { type: 'reasoning' as const, text: 'First', state: 'done' as const }
  await accept([first, { type: 'text', text: 'Answer', state: 'streaming' }])
  expect(projection.snapshot().messages[0].parts[0]).toMatchObject({
    providerMetadata: { cherry: { thinkingMs: 100 } }
  })
  vi.advanceTimersByTime(10_000)
  const answer = { type: 'text' as const, text: 'Answer', state: 'done' as const }
  await accept([first, answer, { type: 'reasoning', text: 'Second', state: 'streaming' }])
  vi.advanceTimersByTime(250)
  const second = { type: 'reasoning' as const, text: 'Second', state: 'done' as const }
  await accept([first, answer, second])
  vi.advanceTimersByTime(1_000)
  await accept([first, answer, second], true)
  expect(projection.snapshot().messages[0].parts.filter((part) => part.type === 'reasoning')).toMatchObject([
    { providerMetadata: { cherry: { startedAt, thinkingMs: 100 } } },
    { providerMetadata: { cherry: { startedAt: startedAt + 10_100, thinkingMs: 250 } } }
  ])
})

it('retains SDK signatures, citations and files while applying Cherry reminder filtering', async () => {
  const source: RuntimeMessage = {
    id: 'native',
    role: 'assistant',
    metadata: { completeness: 'complete' },
    parts: [
      {
        type: 'reasoning',
        text: 'Reasoning',
        state: 'done',
        providerMetadata: { anthropic: { signature: 'native-signature' } }
      },
      {
        type: 'reasoning',
        text: '',
        state: 'done',
        providerMetadata: { anthropic: { redactedData: 'encrypted-native-block' } }
      },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AA==' },
      {
        type: 'text',
        text: 'Visible<system-reminder>Hidden instructions</system-reminder>',
        state: 'done',
        providerMetadata: {
          anthropic: { citations: [{ type: 'web_search_result_location', url: 'https://example.com' }] }
        }
      }
    ]
  }
  const messages = await project(source)
  expect(messages).toHaveLength(1)
  expect(messages[0].parts.slice(0, 3)).toEqual(source.parts.slice(0, 3))
  expect(messages[0].parts[3]).toEqual({ ...source.parts[3], text: 'Visible' })
  expect(source.parts[3]).toMatchObject({ text: 'Visible<system-reminder>Hidden instructions</system-reminder>' })
})

it('refreshes a late reminder without another native content update', async () => {
  const metadata = new ClaudeMessageMetadata()
  const projection = new ThreadMessageProjection(
    { backendId: runtimeId('claude'), id: runtimeId('root') },
    metadata.decorate
  )
  onTestFinished(() => projection.close())
  const accept = (batch: ClaudeObservation) => projection.accept(batch.events, metadata.accept(batch) ? true : [])
  await accept({
    events: [
      {
        type: 'message.reconcile',
        message: {
          id: 'native',
          role: 'assistant',
          metadata: { completeness: 'complete' },
          parts: [
            { type: 'text', text: 'Visible hidden reminder', state: 'done' },
            {
              type: 'dynamic-tool',
              toolName: 'Bash',
              toolCallId: 'call',
              input: { command: 'pwd' },
              state: 'input-available'
            }
          ]
        }
      }
    ],
    native: [],
    retracted: []
  })
  await accept({
    events: [],
    retracted: [],
    native: [
      {
        source: 'live',
        message: {
          type: 'user',
          uuid: randomUUID(),
          session_id: 'session',
          parent_tool_use_id: null,
          isSynthetic: true,
          message: { role: 'user', content: '<system-reminder>hidden reminder</system-reminder>' }
        }
      }
    ]
  })
  const { messages } = projection.snapshot()
  expect(messages.map((message) => message.id)).toEqual(['native'])
  expect(messages[0].parts).toMatchObject([
    { type: 'text', text: 'Visible ' },
    { type: 'dynamic-tool', toolCallId: 'call', state: 'input-available' }
  ])
})

it.each([
  { isSynthetic: true, text: 'Visible ' },
  { isSynthetic: false, text: 'Visible hidden reminder' }
])('uses native text blocks as reminder evidence only when synthetic: $isSynthetic', async ({ isSynthetic, text }) => {
  const messages = await project(
    {
      id: 'echo',
      role: 'assistant',
      metadata: { completeness: 'complete' },
      parts: [{ type: 'text', text: 'Visible hidden reminder', state: 'done' }]
    },
    [
      {
        source: 'live',
        message: {
          type: 'user',
          uuid: randomUUID(),
          session_id: 'session',
          parent_tool_use_id: null,
          isSynthetic,
          message: {
            role: 'user',
            content: [{ type: 'text', text: '<system-reminder>hidden reminder</system-reminder>' }]
          }
        }
      }
    ]
  )

  expect(messages[0].parts).toMatchObject([{ type: 'text', text }])
})

it('preserves opaque JSON fields when rendering rich MCP content', async () => {
  const image = {
    type: 'image',
    data: 'AA==',
    mimeType: 'image/png',
    _meta: { native: { future: [1, 'two'] } },
    future: { extension: true },
    ['__proto__']: { native: true }
  }
  const messages = await project({
    id: 'mcp-rich-result',
    role: 'assistant',
    metadata: { completeness: 'complete' },
    parts: [
      {
        type: 'dynamic-tool',
        toolCallId: 'mcp-rich-call',
        toolName: 'mcp__server__read',
        input: {},
        state: 'output-available',
        output: [image]
      }
    ]
  })

  expect(messages[0].parts[0]).toMatchObject({
    output: { content: [image], metadata: { type: 'mcp', name: 'read', serverName: 'server' } }
  })
})

it('renders an unrecognized rich-result entry as text rather than an undefined text field', async () => {
  const messages = await project({
    id: 'mcp-mixed-result',
    role: 'assistant',
    metadata: { completeness: 'complete' },
    parts: [
      {
        type: 'dynamic-tool',
        toolCallId: 'mcp-mixed-call',
        toolName: 'mcp__server__read',
        input: {},
        state: 'output-available',
        output: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }, undefined]
      }
    ]
  })

  expect(messages[0].parts[0]).toMatchObject({
    output: {
      content: [
        { type: 'image', data: 'AA==', mimeType: 'image/png' },
        { type: 'text', text: 'undefined' }
      ]
    }
  })
})

it.each([{ result: 'null' }, { result: [{ type: 'text', text: 'null' }] }])(
  'decodes JSON null without inventing a non-null result: $result',
  ({ result }) => {
    expect(normalizeClaudeToolResult(result)).toBeNull()
  }
)

it('refreshes a replaced MCP catalog and preserves completed reasoning timing', async () => {
  const catalog: Record<string, McpToolDisplayMetadata> = {
    mcp__server__read: { type: 'mcp', serverId: 'server', serverName: 'Before', name: 'read' }
  }
  const metadata = new ClaudeMessageMetadata(catalog)
  const projection = new ThreadMessageProjection(
    { backendId: runtimeId('claude'), id: runtimeId('root') },
    metadata.decorate
  )
  onTestFinished(() => projection.close())
  const source: RuntimeMessage = {
    id: 'native',
    role: 'assistant',
    metadata: { completeness: 'complete' },
    parts: [
      { type: 'reasoning', text: 'Think', state: 'done' },
      {
        type: 'dynamic-tool',
        toolName: 'mcp__server__read',
        toolCallId: 'call',
        input: {},
        state: 'output-available',
        output: 'result'
      }
    ]
  }
  const partial: ClaudeObservation = {
    events: [
      {
        type: 'message.reconcile',
        message: {
          ...source,
          metadata: { completeness: 'partial' },
          parts: [{ type: 'reasoning', text: 'Think', state: 'streaming' }]
        }
      }
    ],
    native: [
      {
        source: 'live',
        message: {
          type: 'user',
          uuid: randomUUID(),
          session_id: 'session',
          parent_tool_use_id: null,
          message: { role: 'user', content: 'start' }
        }
      }
    ],
    retracted: []
  }
  await projection.accept(partial.events, metadata.accept(partial) ? true : [])
  const batch: ClaudeObservation = {
    events: [{ type: 'message.reconcile', message: source }],
    native: [],
    retracted: []
  }
  await projection.accept(batch.events, metadata.accept(batch) ? true : [])
  const reasoning = projection.snapshot().messages[0].parts[0]
  expect(reasoning).toMatchObject({
    type: 'reasoning',
    providerMetadata: { cherry: { startedAt: expect.any(Number), thinkingMs: expect.any(Number) } }
  })
  expect(projection.snapshot().messages[0].parts[1]).toMatchObject({ title: 'Before: read' })
  catalog.mcp__server__read.serverName = 'After'
  const update: ClaudeObservation = {
    events: [{ type: 'message.parts', ref: { session: projection.thread, id: runtimeId(source.id) }, changes: [] }],
    native: [],
    retracted: []
  }
  await projection.accept(update.events, metadata.accept(update) ? true : [])
  const changed = projection.snapshot().messages
  expect(changed[0].parts[1]).toMatchObject({ title: 'After: read', state: 'output-available' })
  expect(changed[0].parts[0]).toEqual(reasoning)
  await projection.accept(update.events, metadata.accept(update) ? true : [])
  expect(projection.snapshot().messages[0]).toBe(changed[0])
})

it('decorates native tool identity and output without moving surrounding content', async () => {
  const messages = await project({
    id: 'native',
    role: 'assistant',
    metadata: { completeness: 'complete' },
    parts: [
      { type: 'text', text: 'Before', state: 'done' },
      {
        type: 'dynamic-tool',
        toolCallId: 'toolu_native',
        toolName: 'Bash',
        input: { command: 'pwd' },
        state: 'output-available',
        output: [{ type: 'text', text: '/work' }],
        preliminary: true
      },
      { type: 'text', text: 'After', state: 'done' }
    ]
  })
  expect(messages).toHaveLength(1)
  expect(messages[0]).toMatchObject({
    metadata: { status: 'pending' },
    parts: [
      { type: 'text', text: 'Before' },
      {
        type: 'dynamic-tool',
        toolCallId: 'toolu_native',
        toolName: 'Bash',
        input: { command: 'pwd' },
        state: 'output-available',
        output: '/work',
        preliminary: true,
        providerExecuted: true
      },
      { type: 'text', text: 'After' }
    ]
  })
})

it.each(['Read', 'mcp__files__read'])('projects %s images without serializing the received bytes', async (toolName) => {
  const data = 'a'.repeat(326396)
  const source = { type: 'base64', media_type: 'image/jpeg', data }
  const output = [
    { type: 'text', text: 'page' },
    { type: 'image', source }
  ]
  const stringify = vi.spyOn(JSON, 'stringify')
  onTestFinished(() => {
    stringify.mockRestore()
  })
  const [message] = await project({
    id: 'image',
    role: 'assistant',
    parts: [{ type: 'dynamic-tool', toolCallId: 'read', toolName, input: {}, state: 'output-available', output }]
  })
  expect(stringify.mock.calls.some(([value]) => Array.isArray(value) && value[1]?.source?.data === data)).toBe(false)
  source.data = 'changed by the producer'
  const image =
    toolName === 'Read'
      ? { type: 'image', source: { ...source, data } }
      : { type: 'image', data, mimeType: 'image/jpeg' }
  const blocks = [{ type: 'text', text: 'page' }, image]
  expect(message.parts[0]).toMatchObject({ output: toolName === 'Read' ? blocks : { content: blocks } })
})

it.each([true, false])(
  'strips the quota rejection prefix only for a failed native request (failed: %s)',
  async (failed) => {
    const id = randomUUID()
    const reason = '套餐「Cherry Plus」额度已耗尽，建议 30天后重试。'
    const text = `API Error: Request rejected (429) · ${reason}`
    const native: Extract<ClaudeObservation['native'][number], { source: 'live' }> = {
      source: 'live',
      message: {
        type: 'assistant',
        uuid: id,
        session_id: 'session',
        parent_tool_use_id: null,
        message: {
          id: 'response',
          type: 'message',
          role: 'assistant',
          model: 'test',
          content: [{ type: 'text', text, citations: null }],
          container: null,
          context_management: null,
          stop_details: null,
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_creation: null,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            inference_geo: null,
            iterations: null,
            server_tool_use: null,
            service_tier: null,
            speed: null
          }
        }
      }
    }
    if (failed) {
      Object.assign(native, { isApiErrorMessage: true })
      Object.assign(native.message, { error: 'rate_limit' })
    }
    const messages = await project({ id, role: 'assistant', parts: [{ type: 'text', text, state: 'done' }] }, [native])
    expect(messages[0].parts).toEqual([{ type: 'text', text: failed ? reason : text, state: 'done' }])
  }
)

it.each([true, false])(
  'decorates cold history only with adapter-validated rejection identity (%s)',
  async (rejected) => {
    const id = randomUUID()
    const reason = 'Quota exhausted; retry tomorrow.'
    const text = `API Error: Request rejected (429) · ${reason}`
    const message = { id, role: 'assistant' as const, parts: [{ type: 'text' as const, text, state: 'done' as const }] }
    const native: Extract<ClaudeObservation['native'][number], { source: 'archive' }> = {
      source: 'archive',
      message: {
        type: 'assistant',
        uuid: id,
        session_id: 'session',
        parent_tool_use_id: null,
        parent_agent_id: null,
        message: { content: [{ type: 'text', text }] }
      }
    }
    if (rejected) Object.assign(native, { isApiErrorMessage: true })
    const cold = await project(message, [native])
    expect(cold[0].parts).toEqual([{ type: 'text', text: rejected ? reason : text, state: 'done' }])
  }
)
