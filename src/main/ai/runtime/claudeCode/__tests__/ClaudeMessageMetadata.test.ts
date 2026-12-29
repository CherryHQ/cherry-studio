import { randomUUID } from 'node:crypto'

import { expect, it, onTestFinished, vi } from 'vitest'

vi.mock('@main/i18n', async () => {
  const { default: english } = await import('@main/i18n/locales/en-us.json')
  return {
    t: (key: string, params?: Record<string, string | number>) => {
      const template = (english as Record<string, string>)[key] ?? key
      if (!params) return template
      return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (match, name) => (name in params ? String(params[name]) : match))
    }
  }
})

import { runtimeId, type RuntimeMessage } from '@cherrystudio/agent-runtime'
import type { ClaudeObservation } from '@cherrystudio/agent-runtime-claude-code'
import { ThreadMessageProjection } from '@main/ai/agentSession/ThreadMessageProjection'
import { projectMessagePartForRenderer } from '@main/utils/messageOutputProjection'
import type { CherryMessagePart } from '@shared/data/types/message'

import { ClaudeMessageMetadata } from '../ClaudeMessageMetadata'
import type { ClaudeRefusalAttribution } from '../refusalPresentation'
import type { McpToolDisplayMetadata } from '../types'

async function project(
  message: RuntimeMessage,
  native: ClaudeObservation['native'] = [],
  refusalAttribution?: ClaudeRefusalAttribution
) {
  const metadata = new ClaudeMessageMetadata({}, undefined, refusalAttribution)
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
    const batch: ClaudeObservation = {
      events: [
        {
          type: 'message.reconcile',
          message: {
            id: complete ? 'canonical' : 'partial',
            role: 'assistant',
            parts,
            metadata: { completeness: complete ? 'complete' : 'partial' }
          },
          ...(complete ? { replaces: [{ session: projection.thread, id: runtimeId<'item'>('partial') }] } : {})
        }
      ],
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

it('refreshes a replaced MCP catalog and preserves completed reasoning timing', async () => {
  const catalog: Record<string, McpToolDisplayMetadata> = {
    mcp__server__read: { type: 'mcp', serverId: 'server', serverName: 'Before', connector: 'jina', name: 'read' }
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
  expect(changed[0].parts[1]).toMatchObject({
    title: 'After: read',
    state: 'output-available',
    callProviderMetadata: { cherry: { tool: { connector: 'jina' } } }
  })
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
    const messages = await project({ id, role: 'assistant', parts: [{ type: 'text', text, state: 'done' }] }, [
      {
        source: 'live',
        ...(failed ? { isApiErrorMessage: true as const } : {}),
        message: {
          type: 'assistant',
          uuid: id,
          session_id: 'session',
          parent_tool_use_id: null,
          ...(failed ? { error: 'rate_limit' as const } : {}),
          message: {
            id: 'response',
            type: 'message',
            role: 'assistant',
            model: 'test',
            content: [{ type: 'text', text, citations: null }],
            container: null,
            context_management: null,
            diagnostics: null,
            stop_details: null,
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              output_tokens_details: null,
              fallback_credit: null,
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
    ])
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
    const cold = await project(message, [
      {
        source: 'archive',
        ...(rejected ? { isApiErrorMessage: true as const } : {}),
        message: {
          type: 'assistant',
          uuid: id,
          session_id: 'session',
          parent_tool_use_id: null,
          parent_agent_id: null,
          message: { content: [{ type: 'text', text }] }
        }
      }
    ])
    expect(cold[0].parts).toEqual([{ type: 'text', text: rejected ? reason : text, state: 'done' }])
  }
)

it('does not duplicate 64 KiB Read output inside canonicalTool metadata across decoration and renderer projection', () => {
  const payload = 'r'.repeat(64 * 1024)
  const metadata = new ClaudeMessageMetadata()
  const rawPart: Extract<CherryMessagePart, { type: 'dynamic-tool' }> = {
    type: 'dynamic-tool',
    toolCallId: 'read-64k',
    toolName: 'Read',
    state: 'output-available',
    input: { file_path: '/repo/large.log' },
    output: payload
  }
  const decorated = metadata.decorateTool(rawPart)

  const callCanonical = (decorated.callProviderMetadata as { cherry?: { canonicalTool?: Record<string, unknown> } })
    ?.cherry?.canonicalTool
  const resultCanonical = (decorated.resultProviderMetadata as { cherry?: { canonicalTool?: Record<string, unknown> } })
    ?.cherry?.canonicalTool
  expect(callCanonical).toMatchObject({ kind: 'read', filePath: '/repo/large.log' })
  expect(callCanonical).not.toHaveProperty('output')
  expect(resultCanonical).not.toHaveProperty('output')

  const projected = projectMessagePartForRenderer(decorated, 'agent-session:sess-1', 'msg-1', undefined, 'part-1')
  expect(JSON.stringify(projected).length).toBeLessThan(2048)
})

it('populates canonicalTool line offsets from native user tool_use_result.structuredPatch while keeping part.output clean', () => {
  const metadata = new ClaudeMessageMetadata()
  const nativeBatch: ClaudeObservation = {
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
          tool_use_result: {
            filePath: '/repo/a.ts',
            oldString: 'x = 1',
            newString: 'x = 2',
            originalFile: 'should not be kept',
            structuredPatch: [
              {
                oldStart: 42,
                oldLines: 1,
                newStart: 42,
                newLines: 1,
                lines: ['-x = 1', '+x = 2']
              }
            ]
          },
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'edit-call-1', content: 'Updated /repo/a.ts' }]
          }
        }
      }
    ]
  }
  metadata.accept(nativeBatch)

  const rawPart: Extract<CherryMessagePart, { type: 'dynamic-tool' }> = {
    type: 'dynamic-tool',
    toolCallId: 'edit-call-1',
    toolName: 'Edit',
    state: 'output-available',
    input: { file_path: '/repo/a.ts', old_string: 'x = 1', new_string: 'x = 2' },
    output: [{ type: 'text', text: 'Updated /repo/a.ts' }]
  }
  const decorated = metadata.decorateTool(rawPart)

  expect(decorated.output).toBe('Updated /repo/a.ts')
  const callCanonical = (decorated.callProviderMetadata as { cherry?: { canonicalTool?: Record<string, unknown> } })
    ?.cherry?.canonicalTool
  expect(callCanonical).toMatchObject({
    kind: 'edit',
    filePath: '/repo/a.ts',
    oldString: 'x = 1',
    newString: 'x = 2',
    oldStartLine: 42,
    newStartLine: 42
  })
  expect(callCanonical).not.toHaveProperty('output')
})

it.each(['create', 'update'])(
  'carries a native Write %s through to the timeline without retaining originalFile',
  (type) => {
    const metadata = new ClaudeMessageMetadata()
    metadata.accept({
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
            tool_use_result: {
              type,
              filePath: '/repo/a.ts',
              content: 'written',
              originalFile: null,
              structuredPatch: type === 'create' ? [] : [{ oldStart: 1, newStart: 1, lines: ['-old', '+written'] }]
            },
            message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'write', content: 'ok' }] }
          }
        }
      ]
    })
    const part: Extract<CherryMessagePart, { type: 'dynamic-tool' }> = {
      type: 'dynamic-tool',
      toolName: 'Write',
      toolCallId: 'write',
      state: 'output-available',
      input: { file_path: '/repo/a.ts', content: 'requested' },
      output: 'ok'
    }
    const decorated = metadata.decorateTool(part)
    const write = decorated.callProviderMetadata?.cherry?.canonicalTool
    expect(write).toMatchObject({ kind: 'write', content: 'written' })
    if (type === 'create') expect(write).toHaveProperty('created', true)
    else {
      expect(write).not.toHaveProperty('created')
      expect(write).toMatchObject({ hunks: [{ oldString: 'old', newString: 'written' }] })
    }
    expect(write).not.toHaveProperty('output')
    expect(decorated.output).toBe('ok')
  }
)

it.each(['live', 'archive'] as const)(
  'rewrites %s synthetic refusal for non-Anthropic providers without leaking the Anthropic AUP link',
  async (source) => {
    const id = randomUUID()
    const rawText = [
      "API Error: cherryin:google/gemini-3.6-flash[1m] can't help with this. Start a new session to continue.",
      '',
      'Learn more: https://www.anthropic.com/legal/aup',
      '',
      'Message ID: msg_mock_30628'
    ].join('\n')
    const attribution: ClaudeRefusalAttribution = {
      primary: {
        isFirstPartyAnthropic: false,
        providerId: 'cherryin',
        providerName: 'CherryIN',
        modelId: 'google/gemini-3.6-flash'
      }
    }
    const nativeEntry: ClaudeObservation['native'][number] =
      source === 'live'
        ? {
            source: 'live',
            message: {
              type: 'assistant',
              uuid: id,
              session_id: 'session',
              parent_tool_use_id: null,
              message: {
                id: 'resp',
                type: 'message',
                role: 'assistant',
                model: '<synthetic>',
                content: [{ type: 'text', text: rawText, citations: null }],
                container: null,
                context_management: null,
                diagnostics: null,
                stop_details: null,
                stop_reason: 'refusal',
                stop_sequence: null,
                usage: {
                  input_tokens: 0,
                  output_tokens: 0,
                  output_tokens_details: null,
                  fallback_credit: null,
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
        : {
            source: 'archive',
            isApiErrorMessage: true,
            message: {
              type: 'assistant',
              uuid: id,
              session_id: 'session',
              parent_tool_use_id: null,
              parent_agent_id: null,
              message: {
                model: '<synthetic>',
                stop_reason: 'refusal',
                content: [{ type: 'text', text: rawText }]
              }
            }
          }
    const [projected] = await project(
      { id, role: 'assistant', parts: [{ type: 'text', text: rawText, state: 'done' }] },
      [nativeEntry],
      attribution
    )
    const rendered = projected.parts[0].type === 'text' ? projected.parts[0].text : ''
    expect(rendered).not.toContain('anthropic.com/legal/aup')
    expect(rendered).not.toContain('[1m]')
    expect(rendered).toContain('CherryIN / google/gemini-3.6-flash')
    expect(rendered).toContain('switch to another model')
    expect(rendered).toContain('start a new session')
    expect(rendered).toContain('Message ID: msg_mock_30628')
  }
)

it('rewrites third-party gateway refusals even for Claude models, preserves first-party Anthropic, and ignores ordinary text', async () => {
  const rawText =
    "API Error: cherryin:anthropic/claude-sonnet-4-5[1m] can't help with this. Start a new session to continue.\n\nLearn more: https://www.anthropic.com/legal/aup"
  const id = randomUUID()
  const makeLive = (model: string, stop_reason: 'refusal' | 'end_turn'): ClaudeObservation['native'][number] => ({
    source: 'live',
    message: {
      type: 'assistant',
      uuid: id,
      session_id: 'session',
      parent_tool_use_id: null,
      message: {
        id: 'resp',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: rawText, citations: null }],
        container: null,
        context_management: null,
        diagnostics: null,
        stop_details: null,
        stop_reason,
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          output_tokens_details: null,
          fallback_credit: null,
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
  })

  const [gatewayClaude] = await project(
    { id, role: 'assistant', parts: [{ type: 'text', text: rawText, state: 'done' }] },
    [makeLive('<synthetic>', 'refusal')],
    {
      primary: {
        isFirstPartyAnthropic: false,
        providerId: 'cherryin',
        providerName: 'CherryIN',
        modelId: 'anthropic/claude-sonnet-4-5'
      }
    }
  )
  expect(gatewayClaude.parts[0]).toMatchObject({
    type: 'text',
    text: expect.not.stringContaining('anthropic.com/legal/aup')
  })

  const firstPartyRawText =
    "API Error: claude-sonnet-4-5 can't help with this. Start a new session to continue.\n\nLearn more: https://www.anthropic.com/legal/aup"
  const [firstParty] = await project(
    { id, role: 'assistant', parts: [{ type: 'text', text: firstPartyRawText, state: 'done' }] },
    [
      {
        source: 'live',
        message: {
          type: 'assistant',
          uuid: id,
          session_id: 'session',
          parent_tool_use_id: null,
          message: {
            id: 'resp',
            type: 'message',
            role: 'assistant',
            model: '<synthetic>',
            content: [{ type: 'text', text: firstPartyRawText, citations: null }],
            container: null,
            context_management: null,
            diagnostics: null,
            stop_details: null,
            stop_reason: 'refusal',
            stop_sequence: null,
            usage: {
              input_tokens: 0,
              output_tokens: 0,
              output_tokens_details: null,
              fallback_credit: null,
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
    ],
    {
      primary: {
        isFirstPartyAnthropic: true,
        providerId: 'anthropic',
        providerName: 'Anthropic',
        modelId: 'claude-sonnet-4-5'
      }
    }
  )
  expect(firstParty.parts[0]).toEqual({ type: 'text', text: firstPartyRawText, state: 'done' })

  const [ordinary] = await project(
    { id, role: 'assistant', parts: [{ type: 'text', text: rawText, state: 'done' }] },
    [makeLive('claude-sonnet-4-6', 'end_turn')],
    {
      primary: {
        isFirstPartyAnthropic: false,
        providerId: 'cherryin',
        providerName: 'CherryIN',
        modelId: 'google/gemini-3.6-flash'
      }
    }
  )
  expect(ordinary.parts[0]).toEqual({ type: 'text', text: rawText, state: 'done' })
})
