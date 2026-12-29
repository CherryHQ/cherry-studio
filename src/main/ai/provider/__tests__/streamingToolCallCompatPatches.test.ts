import { createRequire } from 'node:module'

import { createGroq } from '@ai-sdk/groq'
import { createMistral } from '@ai-sdk/mistral'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { createXai } from '@ai-sdk/xai'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import { createOllama } from 'ollama-ai-provider-v2'
import { describe, expect, it } from 'vitest'

const aiCoreRequire = createRequire(new URL('../../../../../packages/aiCore/package.json', import.meta.url))
const { createDeepSeek } = aiCoreRequire('@ai-sdk/deepseek') as {
  createDeepSeek: (options: { apiKey: string; fetch: typeof fetch }) => (modelId: string) => LanguageModelV3
}

const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'run' }] }]

function sseBody(deltas: unknown[], finishReason: string | null = 'tool_calls', done = true): string {
  const events: Array<{
    id: string
    object: string
    created: number
    model: string
    choices: Array<{ index: number; delta: unknown; finish_reason: string | null }>
  }> = deltas.map((delta) => ({
    id: 'chatcmpl-12397',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'test-model',
    choices: [{ index: 0, delta, finish_reason: null }]
  }))
  if (finishReason !== null) {
    events.push({
      id: 'chatcmpl-12397',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'test-model',
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }]
    })
  }
  return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}${done ? 'data: [DONE]\n\n' : ''}`
}

type ProviderCase = {
  name: string
  createModel: (customFetch: typeof fetch) => LanguageModelV3
}

const chatCompletionsProviders: ProviderCase[] = [
  {
    name: '@ai-sdk/openai-compatible',
    createModel: (customFetch) =>
      createOpenAICompatible({
        name: 'custom-gateway',
        baseURL: 'https://example.com/v1',
        fetch: customFetch
      }).chatModel('test-model')
  },
  {
    name: '@ai-sdk/deepseek',
    createModel: (customFetch) =>
      createDeepSeek({
        apiKey: 'test',
        fetch: customFetch
      })('deepseek-chat')
  },
  {
    name: '@openrouter/ai-sdk-provider',
    createModel: (customFetch) =>
      createOpenRouter({
        apiKey: 'test',
        fetch: customFetch
      }).chat('test-model')
  },
  {
    name: '@ai-sdk/openai (chat)',
    createModel: (customFetch) =>
      createOpenAI({
        apiKey: 'test',
        fetch: customFetch
      }).chat('gpt-4.1')
  },
  {
    name: '@ai-sdk/groq',
    createModel: (customFetch) =>
      createGroq({
        apiKey: 'test',
        fetch: customFetch
      })('llama-3.3-70b-versatile')
  },
  {
    name: '@ai-sdk/xai',
    createModel: (customFetch) =>
      createXai({
        apiKey: 'test',
        fetch: customFetch
      }).chat('grok-4')
  },
  {
    name: '@ai-sdk/mistral',
    createModel: (customFetch) =>
      createMistral({
        apiKey: 'test',
        fetch: customFetch
      })('mistral-large-latest')
  }
]

async function streamParts(
  provider: ProviderCase,
  deltas: unknown[],
  finishReason: string | null = 'tool_calls',
  done = true
) {
  const body = sseBody(deltas, finishReason, done)
  const model = provider.createModel(
    async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  )
  const { stream } = await model.doStream({ prompt })
  const parts: LanguageModelV3StreamPart[] = []
  let rejected: unknown
  try {
    for await (const part of stream) parts.push(part)
  } catch (error) {
    rejected = error
  }
  return { parts, rejected }
}

function toolCalls(parts: LanguageModelV3StreamPart[]) {
  return parts.filter((part) => part.type === 'tool-call')
}

describe.each(chatCompletionsProviders)('Streaming tool_calls compatibility ($name)', (provider) => {
  it('assembles issue #12397 skeleton-first, ID-swap, and cumulative-argument chunks', async () => {
    const { parts, rejected } = await streamParts(provider, [
      { tool_calls: [{ index: 1, id: 'call_skeleton_1', type: 'function', function: { arguments: '' } }] },
      { tool_calls: [{ index: 1, id: 'fc_real_1', function: { name: 'bash', arguments: '{"' } }] },
      { tool_calls: [{ index: 1, id: 'fc_real_1', function: { name: 'bash', arguments: '{"timeout' } }] },
      { tool_calls: [{ index: 1, id: 'fc_real_1', function: { name: 'bash', arguments: '{"timeout":60000}' } }] }
    ])

    expect(rejected).toBeUndefined()
    expect(parts.filter((part) => part.type === 'error')).toEqual([])
    expect(toolCalls(parts)).toEqual([
      expect.objectContaining({
        type: 'tool-call',
        toolCallId: 'call_skeleton_1',
        toolName: 'bash',
        input: '{"timeout":60000}'
      })
    ])
  })

  it('buffers blank or whitespace function.name until the real name arrives', async () => {
    const { parts, rejected } = await streamParts(provider, [
      { tool_calls: [{ index: 0, id: 'call_1', function: { name: '', arguments: '{"q":' } }] },
      { tool_calls: [{ index: 0, function: { name: '   ', arguments: '"cherry' } }] },
      { tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '"}' } }] }
    ])

    expect(rejected).toBeUndefined()
    expect(toolCalls(parts)).toEqual([
      expect.objectContaining({
        type: 'tool-call',
        toolCallId: 'call_1',
        toolName: 'lookup',
        input: '{"q":"cherry"}'
      })
    ])
  })

  it('tolerates omitted or null function skeletons and missing type/id fields', async () => {
    const { parts, rejected } = await streamParts(provider, [
      { tool_calls: [{ index: 0, function: null }] },
      { tool_calls: [{ index: 0 }] },
      { tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '{"ok":true}' } }] }
    ])

    expect(rejected).toBeUndefined()
    expect(parts.filter((part) => part.type === 'error')).toEqual([])
    const calls = toolCalls(parts)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      type: 'tool-call',
      toolName: 'lookup',
      input: '{"ok":true}'
    })
    expect(calls[0].toolCallId.length).toBeGreaterThan(0)
  })

  it('ignores empty trailing ghost skeletons and still emits sibling completed calls', async () => {
    const { parts, rejected } = await streamParts(provider, [
      {
        tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name: 'lookup', arguments: '{"a":1}' } }]
      },
      { tool_calls: [{ index: 1, id: 'call_ghost', type: 'function', function: { name: '', arguments: '' } }] }
    ])

    expect(rejected).toBeUndefined()
    expect(toolCalls(parts)).toEqual([
      expect.objectContaining({
        type: 'tool-call',
        toolCallId: 'call_0',
        toolName: 'lookup',
        input: '{"a":1}'
      })
    ])
  })

  it('does not throw when a length-truncated stream ends with an unnamed pending tool call', async () => {
    const { parts, rejected } = await streamParts(
      provider,
      [{ tool_calls: [{ index: 0, id: 'call_cut', function: { name: '', arguments: '{"partial":1' } }] }],
      'length'
    )

    expect(rejected).toBeUndefined()
    expect(toolCalls(parts)).toEqual([])
  })

  it('does not throw when an abrupt EOF ends with an unnamed pending tool call', async () => {
    const { parts, rejected } = await streamParts(
      provider,
      [{ tool_calls: [{ index: 0, id: 'call_eof', function: { name: '', arguments: '{"partial":1' } }] }],
      null,
      false
    )

    expect(rejected).toBeUndefined()
    expect(toolCalls(parts)).toEqual([])
  })

  it('rejects a non-truncated stream with non-empty unnamed buffered arguments', async () => {
    const { parts, rejected } = await streamParts(
      provider,
      [{ tool_calls: [{ index: 0, id: 'call_bad', function: { name: '', arguments: '{"orphan":true}' } }] }],
      'tool_calls'
    )

    expect(rejected).toMatchObject({
      name: 'AI_InvalidResponseDataError',
      message: "Expected 'function.name' to be a string."
    })
    expect(toolCalls(parts)).toEqual([])
  })
})

describe('Ollama streaming and non-streaming tool_calls compatibility (ollama-ai-provider-v2)', () => {
  it('ignores blank function.name skeletons and avoids double-stringifying string arguments in doStream', async () => {
    const ndjson = [
      {
        model: 'qwen3',
        created_at: '2026-12-01T00:00:00Z',
        done: false,
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: '', arguments: {} } }, { function: null }]
        }
      },
      {
        model: 'qwen3',
        created_at: '2026-12-01T00:00:01Z',
        done: false,
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'ollama-str', function: { name: 'lookup', arguments: '{"q":"cherry"}' } },
            { id: 'ollama-obj', function: { name: 'clock', arguments: { tz: 'UTC' } } }
          ]
        }
      },
      {
        model: 'qwen3',
        created_at: '2026-12-01T00:00:02Z',
        done: true,
        done_reason: 'stop',
        message: { role: 'assistant', content: '' }
      }
    ]
      .map((line) => `${JSON.stringify(line)}\n`)
      .join('')

    const ollama = createOllama({
      baseURL: 'http://127.0.0.1:11434/api',
      fetch: async () => new Response(ndjson, { headers: { 'content-type': 'application/x-ndjson' } })
    })

    const { stream } = await ollama('qwen3').doStream({ prompt })
    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of stream) parts.push(part)

    expect(parts.filter((part) => part.type === 'error')).toEqual([])
    expect(toolCalls(parts)).toEqual([
      { type: 'tool-call', toolCallId: 'ollama-str', toolName: 'lookup', input: '{"q":"cherry"}' },
      { type: 'tool-call', toolCallId: 'ollama-obj', toolName: 'clock', input: '{"tz":"UTC"}' }
    ])
  })
})
