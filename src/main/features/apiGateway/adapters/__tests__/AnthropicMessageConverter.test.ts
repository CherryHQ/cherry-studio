import type { MessageCreateParams } from '@anthropic-ai/sdk/resources/messages'
import { asSchema } from 'ai'
import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { appendInternalAgentContinuation } from '../../utils/agentContinuation'
import { AnthropicMessageConverter } from '../converters/AnthropicMessageConverter'

const converter = new AnthropicMessageConverter()

const params = (overrides: Partial<MessageCreateParams>): MessageCreateParams => ({
  model: 'anthropic:claude',
  max_tokens: 1024,
  messages: [],
  ...overrides
})

describe('AnthropicMessageConverter.toUIMessages', () => {
  it('retains Messages JSON schema and PDF documents', async () => {
    const converter = new AnthropicMessageConverter()
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }
    const request = params({
      output_config: { format: { type: 'json_schema', schema } },
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'document',
              title: 'Report',
              source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' }
            }
          ]
        }
      ]
    })
    expect(await converter.extractStreamOptions(request).output?.responseFormat).toMatchObject({ type: 'json', schema })
    expect(converter.toUIMessages(request)[0]?.parts).toEqual([
      {
        type: 'file',
        mediaType: 'application/pdf',
        url: 'data:application/pdf;base64,JVBERg==',
        providerMetadata: { anthropic: { title: 'Report' } }
      }
    ])
  })

  it('emits a leading system message from a string system prompt', () => {
    const msgs = converter.toUIMessages(params({ system: 'Be terse.', messages: [{ role: 'user', content: 'hi' }] }))
    expect(msgs[0]).toMatchObject({ role: 'system', parts: [{ type: 'text', text: 'Be terse.' }] })
    expect(msgs[1]).toMatchObject({ role: 'user', parts: [{ type: 'text', text: 'hi' }] })
  })

  it('retains separate system blocks and their cache boundaries', () => {
    const msgs = converter.toUIMessages(
      params({
        system: [
          { type: 'text', text: 'A', cache_control: { type: 'ephemeral', ttl: '1h' } },
          { type: 'text', text: 'B' }
        ] as MessageCreateParams['system'],
        messages: [{ role: 'user', content: 'hi' }]
      })
    )
    expect(msgs[0]).toMatchObject({
      role: 'system',
      parts: [
        { type: 'text', text: 'A', providerMetadata: { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } } }
      ]
    })
    expect(msgs[1]).toMatchObject({ role: 'system', parts: [{ type: 'text', text: 'B' }] })
  })

  // The Claude Agent SDK ships its harness context (agent/skill catalogs, deferred-tool
  // notices) as `system` messages inside `messages`. Mapping them by position turns them
  // into words the model believes it said.
  it('keeps an inline system message at its own index instead of merging it into a turn', () => {
    const msgs = converter.toUIMessages(
      params({
        system: 'Be terse.',
        messages: [
          { role: 'user', content: 'summarize the doc' },
          { role: 'system', content: 'Available agent types: ...' },
          { role: 'assistant', content: 'On it.' }
        ] as MessageCreateParams['messages']
      })
    )

    expect(msgs.map((msg) => msg.role)).toEqual(['system', 'user', 'system', 'assistant'])
    expect(msgs[0]).toMatchObject({ parts: [{ type: 'text', text: 'Be terse.' }] })
    expect(msgs[2]).toMatchObject({ parts: [{ type: 'text', text: 'Available agent types: ...' }] })
    expect(msgs[3]).toMatchObject({ parts: [{ type: 'text', text: 'On it.' }] })
  })

  // A trailing inline system message left as an assistant turn makes the request look like an
  // assistant prefill, which `appendInternalAgentContinuation` answers by injecting a synthetic
  // "continue with the original user request" turn on any sample where one lands last.
  it('leaves a trailing inline system message out of the assistant tail', () => {
    const msgs = converter.toUIMessages(
      params({
        messages: [
          { role: 'user', content: 'list the files' },
          { role: 'system', content: [{ type: 'text', text: 'Available agent types: ...' }] }
        ] as MessageCreateParams['messages']
      })
    )

    expect(msgs.map((msg) => msg.role)).toEqual(['user', 'system'])
  })

  it('keeps consecutive inline system messages separate and in arrival order', () => {
    // Harness state changes arrive in bursts while a session warms up — an MCP server
    // connects, skills are discovered, agent types change — each as its own message.
    // Each one appends at the tail, so the prefix before it stays cacheable.
    const msgs = converter.toUIMessages(
      params({
        system: 'Be terse.',
        messages: [
          { role: 'user', content: 'summarize the doc' },
          { role: 'system', content: 'The following MCP servers are still connecting: context' },
          { role: 'system', content: [{ type: 'text', text: 'New agent types are now available.' }] }
        ] as MessageCreateParams['messages']
      })
    )

    expect(msgs.map((msg) => msg.role)).toEqual(['system', 'user', 'system', 'system'])
    expect(msgs[2]).toMatchObject({
      parts: [{ type: 'text', text: 'The following MCP servers are still connecting: context' }]
    })
    expect(msgs[3]).toMatchObject({ parts: [{ type: 'text', text: 'New agent types are now available.' }] })
  })

  it('gives the agent continuation nothing to answer after a mid-session harness update', () => {
    // The reported repeat-reply loop: an `api_system` message arriving at the tail became a
    // text-only assistant turn, which the continuation then answered with a synthetic user
    // turn, making the model redo the original request once per harness update.
    const msgs = converter.toUIMessages(
      params({
        messages: [
          { role: 'user', content: 'summarize the doc' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Bash', input: {} }] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
          { role: 'system', content: 'The following MCP servers are still connecting: context' }
        ] as MessageCreateParams['messages']
      })
    )

    expect(appendInternalAgentContinuation(msgs)).toBe(msgs)
  })

  it('converts text + base64 image blocks into text and file parts', () => {
    const msgs = converter.toUIMessages(
      params({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'look' },
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
            ]
          }
        ] as MessageCreateParams['messages']
      })
    )
    expect(msgs[0].parts).toEqual([
      { type: 'text', text: 'look' },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }
    ])
  })

  it('maps thinking and redacted_thinking blocks to reasoning parts preserving replay metadata', () => {
    const msgs = converter.toUIMessages(
      params({
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'hmm', signature: 's' },
              { type: 'redacted_thinking', data: 'xxx' }
            ]
          }
        ] as MessageCreateParams['messages']
      })
    )
    // signature/redactedData must survive into providerMetadata — @ai-sdk/anthropic
    // silently drops reasoning parts without them, breaking thinking replay (#18150).
    expect(msgs[0].parts).toEqual([
      { type: 'reasoning', text: 'hmm', providerMetadata: { anthropic: { signature: 's' } } },
      { type: 'reasoning', text: '', providerMetadata: { anthropic: { redactedData: 'xxx' } } }
    ])
  })

  it('preserves an empty thinking signature so the block still replays upstream', () => {
    const msgs = converter.toUIMessages(
      params({
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 'hmm', signature: '' }]
          }
        ] as MessageCreateParams['messages']
      })
    )
    expect(msgs[0].parts).toEqual([
      { type: 'reasoning', text: 'hmm', providerMetadata: { anthropic: { signature: '' } } }
    ])
  })

  it('merges replay metadata without dropping anthropic signature or redactedData', () => {
    const replayConverter = new AnthropicMessageConverter({
      getReplayMetadata: (block) =>
        block.type === 'thinking'
          ? { cherry: { replayRouteId: 'route-1', replayBinding: 'opaque-state' } }
          : block.type === 'redacted_thinking'
            ? { cherry: { replayRouteId: 'route-1', replayBinding: 'opaque-state' } }
            : undefined
    })
    const msgs = replayConverter.toUIMessages(
      params({
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 'hmm', signature: '' },
              { type: 'redacted_thinking', data: 'cipher' }
            ]
          }
        ] as MessageCreateParams['messages']
      })
    )
    expect(msgs[0].parts).toEqual([
      {
        type: 'reasoning',
        text: 'hmm',
        providerMetadata: {
          cherry: { replayRouteId: 'route-1', replayBinding: 'opaque-state' },
          anthropic: { signature: '' }
        }
      },
      {
        type: 'reasoning',
        text: '',
        providerMetadata: {
          cherry: { replayRouteId: 'route-1', replayBinding: 'opaque-state' },
          anthropic: { redactedData: 'cipher' }
        }
      }
    ])
  })

  it('pairs a tool_use with its later tool_result into an output-available part', () => {
    const msgs = converter.toUIMessages(
      params({
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'call_1', name: 'get_weather', input: { city: 'SF' } }]
          },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '72F' }]
          }
        ] as MessageCreateParams['messages']
      })
    )
    expect(msgs[0].parts[0]).toMatchObject({
      type: 'dynamic-tool',
      toolName: 'get_weather',
      toolCallId: 'call_1',
      state: 'output-available',
      input: { city: 'SF' },
      output: '72F'
    })
  })

  it('relocates tool_result images into user file parts and keeps placeholders in the output', () => {
    const msgs = converter.toUIMessages(
      params({
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'call_img', name: 'generate_image', input: {} }]
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'call_img',
                content: [
                  { type: 'text', text: 'done' },
                  { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
                  { type: 'image', source: { type: 'url', url: 'https://img.example/x.png' } }
                ]
              }
            ]
          }
        ] as MessageCreateParams['messages']
      })
    )
    const output = (msgs[0].parts[0] as { output?: unknown }).output
    expect(output).toContain('done')
    expect(output).toContain('[tool-result attachment call_id="call_img" image=1] (image/png)')
    expect(output).toContain('[tool-result attachment call_id="call_img" image=2] (image/png)')
    expect(output).not.toContain('AAAA')
    expect(msgs[1]).toMatchObject({
      role: 'user',
      parts: [
        { type: 'text', text: expect.stringContaining('call_id="call_img"') },
        { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' },
        { type: 'text', text: expect.stringContaining('call_id="call_img"') },
        { type: 'file', mediaType: 'image/png', url: 'https://img.example/x.png' }
      ]
    })
  })

  it('keeps call ids attached to relocated images when parallel results arrive out of order', () => {
    const msgs = converter.toUIMessages(
      params({
        messages: [
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'c1', name: 'generate_image', input: { prompt: 'first' } },
              { type: 'tool_use', id: 'c2', name: 'generate_image', input: { prompt: 'second' } }
            ]
          },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'c2',
                content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'BBBB' } }]
              },
              {
                type: 'tool_result',
                tool_use_id: 'c1',
                content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]
              }
            ]
          }
        ] as MessageCreateParams['messages']
      })
    )

    expect((msgs[0].parts[0] as { output?: string }).output).toContain('call_id="c1"')
    expect((msgs[0].parts[1] as { output?: string }).output).toContain('call_id="c2"')
    expect(msgs[1].parts).toEqual([
      { type: 'text', text: expect.stringContaining('call_id="c2"') },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,BBBB' },
      { type: 'text', text: expect.stringContaining('call_id="c1"') },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }
    ])
  })

  it('emits an input-available tool part when there is no matching result', () => {
    const msgs = converter.toUIMessages(
      params({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'c2', name: 'f', input: {} }] }
        ] as MessageCreateParams['messages']
      })
    )
    expect(msgs[0].parts[0]).toMatchObject({ type: 'dynamic-tool', toolCallId: 'c2', state: 'input-available' })
  })

  // Gateway addresses are `providerId:apiModelId`, and the apiModelId carries a `models/`
  // prefix for some providers but not others — the Gemini 3 check must survive both shapes.
  it.each(['gemini:models/gemini-flash-latest', 'cherryin:gemini-flash-latest', 'gemini:gemini-3-pro-preview'])(
    'restores the cached thought signature for %s',
    (model) => {
      const googleReasoningCache = new Map([['google-c4', 'sig-abc']])
      const c = new AnthropicMessageConverter({ googleReasoningCache })
      const msgs = c.toUIMessages(
        params({
          model,
          messages: [
            { role: 'assistant', content: [{ type: 'tool_use', id: 'c4', name: 'Bash', input: {} }] }
          ] as MessageCreateParams['messages']
        })
      )
      expect((msgs[0].parts[0] as { callProviderMetadata?: unknown }).callProviderMetadata).toMatchObject({
        google: { thoughtSignature: 'sig-abc' }
      })
    }
  )

  it('leaves the google thought signature off a non-Gemini target', () => {
    const googleReasoningCache = new Map([['google-c5', 'sig-abc']])
    const c = new AnthropicMessageConverter({ googleReasoningCache })
    const msgs = c.toUIMessages(
      params({
        model: 'openai:gpt-5',
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'c5', name: 'Bash', input: {} }] }
        ] as MessageCreateParams['messages']
      })
    )
    expect((msgs[0].parts[0] as { callProviderMetadata?: unknown }).callProviderMetadata).toBeUndefined()
  })

  it('reconstructs OpenRouter reasoning_details onto the tool call from the cache', () => {
    const details = [{ type: 'reasoning.text', text: 'because' }]
    const openRouterReasoningCache = new Map([['openrouter-c3', details]])
    const c = new AnthropicMessageConverter({ openRouterReasoningCache })
    const msgs = c.toUIMessages(
      params({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'c3', name: 'f', input: {} }] }
        ] as MessageCreateParams['messages']
      })
    )
    expect((msgs[0].parts[0] as { callProviderMetadata?: unknown }).callProviderMetadata).toMatchObject({
      openrouter: { reasoning_details: details }
    })
  })
})

describe('AnthropicMessageConverter.toAiSdkTools', () => {
  it('omits strict when the target endpoint is unknown', () => {
    const input_schema = {
      type: 'object' as const,
      properties: { query: { type: 'string' } },
      required: ['query']
    }
    const request = params({ tools: [{ name: 'lookup', description: 'Look up a value', input_schema }] })

    for (const tools of [converter.toAiSdkTools(request), converter.toAiSdkTools(request, undefined)]) {
      expect(tools).toBeDefined()
      expect(Object.keys(tools!)).toEqual(['lookup'])
      expect(tools!.lookup).not.toHaveProperty('strict')
      expect(tools!.lookup.description).toBe('Look up a value')
      expect(asSchema(tools!.lookup.inputSchema).jsonSchema).toMatchObject(input_schema)
    }
  })

  it.each(
    [
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
    ].map((endpoint) => ({ endpoint }))
  )('does not inject strict for $endpoint', ({ endpoint }) => {
    const tools = converter.toAiSdkTools(
      params({ tools: [{ name: 'lookup', input_schema: { type: 'object', properties: {} } }] }),
      endpoint
    )

    expect(tools).toBeDefined()
    expect(Object.keys(tools!)).toEqual(['lookup'])
    expect(tools!.lookup).not.toHaveProperty('strict')
  })

  it('builds a ToolSet keyed by name and skips bash tools', () => {
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { name: 'get_weather', description: 'w', input_schema: { type: 'object', properties: {} } },
          { type: 'bash_20250124', name: 'bash' }
        ] as MessageCreateParams['tools']
      })
    )
    expect(Object.keys(tools ?? {})).toEqual(['get_weather'])
  })

  it('returns undefined when there are no tools', () => {
    expect(converter.toAiSdkTools(params({}))).toBeUndefined()
  })

  it('drops schema-less server tools and keeps the client tools beside them', () => {
    const tools = converter.toAiSdkTools(
      params({
        tools: [
          { type: 'web_search_20250305', name: 'web_search' },
          { type: 'text_editor_20250124', name: 'str_replace_editor' },
          { name: 'get_weather', description: 'w', input_schema: { type: 'object', properties: {} } }
        ] as never
      })
    )

    expect(Object.keys(tools ?? {})).toEqual(['get_weather'])
  })

  it('returns undefined when every tool is a schema-less server tool', () => {
    // Claude Code's ToolSearch declaration reaches the gateway on every tool-enabled
    // Agent turn; forwarding it to a non-Anthropic provider is not possible (#18643).
    const tools = converter.toAiSdkTools(
      params({ tools: [{ type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex' }] as never })
    )

    expect(tools).toBeUndefined()
  })

  it('normalizes Responses-incompatible names and marks forwarded schemas non-strict', () => {
    const clientToolName = 'mcp__calendar__events.list'
    const request = params({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'call_1', name: clientToolName, input: {} }]
        }
      ],
      tools: [
        {
          name: clientToolName,
          description: 'List calendar events',
          input_schema: { type: 'object', properties: {} }
        }
      ] as MessageCreateParams['tools']
    })

    const messages = converter.toUIMessages(request)
    const providerToolName = (messages[0].parts[0] as { toolName: string }).toolName
    const tools = converter.toAiSdkTools(request, ENDPOINT_TYPE.OPENAI_RESPONSES)
    const forwardedTool = tools?.[providerToolName]

    expect(providerToolName).not.toBe(clientToolName)
    expect(providerToolName).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(forwardedTool?.strict).toBe(false)
    expect(converter.toClientToolName(providerToolName)).toBe(clientToolName)
  })
})

describe('AnthropicMessageConverter tool_result media', () => {
  const withToolResult = (content: unknown) =>
    params({
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'shot', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content }] }
      ] as MessageCreateParams['messages']
    })

  const toolPartOutput = (p: MessageCreateParams) => {
    const msgs = converter.toUIMessages(p)
    const part = msgs.flatMap((m) => m.parts).find((x) => x.type === 'dynamic-tool') as { output?: unknown }
    return part.output
  }

  it('carries Claude Code ToolSearch matches using the same names as the upstream tool schemas', () => {
    const name = 'mcp__calendar__events.list'
    const search = { name: 'ToolSearch', input_schema: { type: 'object' as const } }
    const first = params({ tools: [search] })
    expect(Object.keys(converter.toAiSdkTools(first) ?? {})).toEqual(['ToolSearch'])

    const next = params({
      tools: [search, { name, input_schema: { type: 'object' }, defer_loading: true }],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'search', name: 'ToolSearch', input: {} }] },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'search', content: [{ type: 'tool_reference', tool_name: name }] }
          ]
        }
      ]
    })
    const output = toolPartOutput(next)
    const names = Object.keys(converter.toAiSdkTools(next) ?? {})
    const upstreamName = names.find((candidate) => candidate !== 'ToolSearch')
    expect(upstreamName).toMatch(/^[A-Za-z0-9_-]{1,64}$/)
    expect(output).toBe(`Tool available: ${upstreamName}`)
    expect(converter.toClientToolName(upstreamName!)).toBe(name)
  })

  // A nested tool_result image never rides inside the tool output — it is relocated into
  // the carrying user message as a `file` part (covered by the relocation tests above),
  // so the output keeps only text plus the anchor placeholder.
  it('keeps the base64 payload out of the tool output when an image is relocated', () => {
    const output = toolPartOutput(
      withToolResult([
        { type: 'text', text: 'here' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }
      ])
    )
    expect(typeof output).toBe('string')
    expect(output as string).toContain('here')
    expect(output as string).not.toContain('AAAA')
    expect(output as string).not.toContain('data:image/png;base64')
  })

  it('keeps a text-only tool_result as a joined string (unchanged)', () => {
    expect(
      toolPartOutput(
        withToolResult([
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' }
        ])
      )
    ).toBe('a\nb')
  })
})

describe('AnthropicMessageConverter.extractStreamOptions', () => {
  it('maps Anthropic sampling params to common options', () => {
    expect(
      converter.extractStreamOptions(
        params({ max_tokens: 256, temperature: 0.5, top_p: 0.9, top_k: 40, stop_sequences: ['x'] })
      )
    ).toEqual({ maxOutputTokens: 256, temperature: 0.5, topP: 0.9, topK: 40, stopSequences: ['x'] })
  })
})

it('preserves cache and parallel-tool policy when trusted reasoning overrides the caller', () => {
  const cacheControl = { type: 'ephemeral', ttl: '1h' } as const
  const options = converter.extractProviderOptions(
    {} as Provider,
    { endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] } as Model,
    params({
      thinking: { type: 'enabled', budget_tokens: 2048 },
      cache_control: cacheControl,
      tool_choice: { type: 'auto', disable_parallel_tool_use: true }
    }),
    4096,
    true
  )
  expect(options).toEqual({ anthropic: { cacheControl, disableParallelToolUse: true } })
})

describe('AnthropicMessageConverter cache control TTL', () => {
  const bareCache = { type: 'ephemeral' } as const
  const shortCache = { type: 'ephemeral', ttl: '5m' } as const
  const longCache = { type: 'ephemeral', ttl: '1h' } as const

  it.each([
    { ttl: '1h', topLevel: longCache, toolCall: longCache, toolResult: longCache, document: longCache },
    { ttl: '5m', topLevel: bareCache, toolCall: bareCache, toolResult: bareCache, document: bareCache },
    { ttl: undefined, topLevel: bareCache, toolCall: shortCache, toolResult: longCache, document: shortCache }
  ] as const)(
    'converts existing top-level and tool history markers with cacheControlTtl=$ttl without mutating the request',
    ({ ttl, topLevel, toolCall, toolResult, document }) => {
      const converter = new AnthropicMessageConverter({ cacheControlTtl: ttl })
      const buildInput = () =>
        params({
          cache_control: { ...bareCache },
          messages: [
            {
              role: 'assistant',
              content: [
                { type: 'text', text: 'Looking up the report' },
                { type: 'tool_use', id: 'lookup-1', name: 'lookup', input: {}, cache_control: { ...shortCache } }
              ]
            },
            {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 'lookup-1',
                  cache_control: { ...longCache },
                  content: [
                    {
                      type: 'document',
                      source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' },
                      cache_control: { ...shortCache }
                    }
                  ]
                }
              ]
            }
          ]
        })
      const input = buildInput()
      const before = buildInput()
      const options = converter.extractProviderOptions(
        {} as Provider,
        { endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES] } as Model,
        input
      )
      const [assistant, user] = converter.toUIMessages(input)

      expect(options?.anthropic?.cacheControl).toEqual(topLevel)
      expect(assistant.parts[0]).not.toHaveProperty('providerMetadata.anthropic.cacheControl')
      expect(assistant.parts[1]).toMatchObject({ type: 'dynamic-tool', toolCallId: 'lookup-1' })
      expect(assistant.parts[1]).toHaveProperty('callProviderMetadata.anthropic.cacheControl', toolCall)
      expect(assistant.parts[1]).toHaveProperty('resultProviderMetadata.anthropic.cacheControl', toolResult)
      expect(user.parts.find((part) => part.type === 'file')?.providerMetadata?.anthropic?.cacheControl).toEqual(
        document
      )
      expect(input).toEqual(before)
    }
  )
})

describe('AnthropicMessageConverter supportsPdfDocuments', () => {
  it('replaces tool_result base64 and URL PDF documents with omission notices without relocating file parts', () => {
    const noPdfConverter = new AnthropicMessageConverter({ supportsPdfDocuments: false })
    const msgs = noPdfConverter.toUIMessages(
      params({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_pdf', name: 'Read', input: {} }] },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu_pdf',
                content: [
                  { type: 'text', text: 'PDF pages: 2' },
                  {
                    type: 'document',
                    title: 'report.pdf',
                    source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' }
                  },
                  {
                    type: 'document',
                    source: { type: 'url', url: 'https://example.com/spec.pdf' }
                  }
                ]
              }
            ]
          }
        ]
      })
    )

    expect(msgs).toHaveLength(1)
    const output = (msgs[0].parts[0] as { output?: string }).output ?? ''
    expect(output).toContain('PDF pages: 2')
    expect(output).toContain('[tool-result attachment call_id="tu_pdf" document=1] (application/pdf, report.pdf)')
    expect(output).toContain('[tool-result attachment call_id="tu_pdf" document=2] (application/pdf)')
    expect(output).toContain('omitted')
    expect(output).not.toContain('JVBERg==')
    expect(output).not.toContain('attached in the following user message')
    expect(msgs.flatMap((m) => m.parts).filter((part) => part.type === 'file')).toEqual([])
  })

  it('inlines tool_result plain-text documents without creating file parts or relocated user messages', () => {
    const noPdfConverter = new AnthropicMessageConverter({ supportsPdfDocuments: false })
    const msgs = noPdfConverter.toUIMessages(
      params({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_txt', name: 'Read', input: {} }] },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu_txt',
                content: [
                  {
                    type: 'document',
                    title: 'notes.txt',
                    context: 'Q4 engineering summary',
                    source: { type: 'text', media_type: 'text/plain', data: 'Plain document body' }
                  }
                ]
              }
            ]
          }
        ]
      })
    )

    expect(msgs).toHaveLength(1)
    expect((msgs[0].parts[0] as { output?: string }).output).toBe(
      '[Document: notes.txt]\n[Context: Q4 engineering summary]\nPlain document body'
    )
  })

  it('converts top-level user PDF and plain-text documents to text parts while preserving cache metadata', () => {
    const noPdfConverter = new AnthropicMessageConverter({ supportsPdfDocuments: false })
    const cache = { type: 'ephemeral' } as const
    const msgs = noPdfConverter.toUIMessages(
      params({
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'document',
                title: 'report.pdf',
                cache_control: cache,
                source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' }
              },
              {
                type: 'document',
                source: { type: 'url', url: 'https://example.com/spec.pdf' }
              },
              {
                type: 'document',
                title: 'notes.txt',
                context: 'Reviewer note',
                cache_control: cache,
                source: { type: 'text', media_type: 'text/plain', data: 'Inline text' }
              }
            ]
          }
        ]
      })
    )

    const parts = msgs[0].parts
    expect(parts.every((part) => part.type === 'text')).toBe(true)
    expect(parts[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"report.pdf" (application/pdf)'),
      providerMetadata: { anthropic: { cacheControl: cache } }
    })
    expect((parts[0] as { text: string }).text).not.toContain('JVBERg==')
    expect(parts[1]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('application/pdf')
    })
    expect(parts[1]).not.toHaveProperty('providerMetadata')
    expect(parts[2]).toEqual({
      type: 'text',
      text: '[Document: notes.txt]\n[Context: Reviewer note]\nInline text',
      providerMetadata: { anthropic: { cacheControl: cache } }
    })
  })

  it('keeps tool_result image relocation unchanged when supportsPdfDocuments is false', () => {
    const noPdfConverter = new AnthropicMessageConverter({ supportsPdfDocuments: false })
    const msgs = noPdfConverter.toUIMessages(
      params({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_img', name: 'Read', input: {} }] },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu_img',
                content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }]
              }
            ]
          }
        ]
      })
    )

    expect((msgs[0].parts[0] as { output?: string }).output).toContain(
      '[tool-result attachment call_id="tu_img" image=1] (image/png): attached in the following user message'
    )
    expect(msgs[1]?.parts).toEqual([
      { type: 'text', text: '[tool-result attachment call_id="tu_img" image=1]' },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }
    ])
  })

  it('retains PDF file parts when supportsPdfDocuments is true', () => {
    const pdfConverter = new AnthropicMessageConverter({ supportsPdfDocuments: true })
    const msgs = pdfConverter.toUIMessages(
      params({
        messages: [
          { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_pdf', name: 'Read', input: {} }] },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'tu_pdf',
                content: [
                  {
                    type: 'document',
                    title: 'Report',
                    context: 'Q4',
                    source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' }
                  }
                ]
              }
            ]
          }
        ]
      })
    )

    expect(msgs[1]?.parts[1]).toEqual({
      type: 'file',
      mediaType: 'application/pdf',
      url: 'data:application/pdf;base64,JVBERg==',
      providerMetadata: { anthropic: { title: 'Report', context: 'Q4' } }
    })
  })
})
