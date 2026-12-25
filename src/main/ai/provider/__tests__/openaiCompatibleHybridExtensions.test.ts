import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { describe, expect, it } from 'vitest'

const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'search the web' }] }]

const citations = [{ url: 'https://example.com/a', title: 'Example A' }]
const searchResults = [{ url: 'https://example.com/a', title: 'Example A', snippet: 'supporting snippet' }]

function sseBody(chunks: unknown[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`
}

function hybridChunk(delta: unknown, finishReason: string | null) {
  return {
    id: 'chatcmpl-hybrid-20458',
    object: 'chat.completion.chunk',
    created: 1750000000,
    model: 'hybrid-search',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    citations,
    search_results: searchResults
  }
}

function hybridModel(chunks: unknown[]) {
  const body = sseBody(chunks)
  return createOpenAICompatible({
    name: 'hybrid-replay',
    baseURL: 'https://example.com/v1',
    fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }).chatModel('hybrid-search')
}

async function collect(stream: AsyncIterable<LanguageModelV3StreamPart>) {
  const parts: LanguageModelV3StreamPart[] = []
  let rejected: unknown
  try {
    for await (const part of stream) parts.push(part)
  } catch (error) {
    rejected = error
  }
  return { parts, rejected }
}

function textOf(parts: LanguageModelV3StreamPart[]): string {
  return parts
    .filter((part): part is Extract<LanguageModelV3StreamPart, { type: 'text-delta' }> => part.type === 'text-delta')
    .map((part) => part.delta)
    .join('')
}

// Regression for https://github.com/CherryHQ/cherry-studio/issues/20458: a chunk carrying
// standard `choices` alongside provider search metadata must not fail strict validation.
describe('OpenAI-compatible hybrid search extensions', () => {
  it('streams choices when a chunk also carries citations and search_results', async () => {
    const model = hybridModel([
      hybridChunk({ role: 'assistant', content: 'Hello ' }, null),
      hybridChunk({ content: 'world' }, 'stop')
    ])

    const { parts, rejected } = await collect((await model.doStream({ prompt })).stream)

    expect(rejected).toBeUndefined()
    expect(parts.filter((part) => part.type === 'error')).toEqual([])
    expect(textOf(parts)).toBe('Hello world')
    expect(parts.find((part) => part.type === 'finish')).toMatchObject({
      finishReason: { unified: 'stop', raw: 'stop' }
    })
  })

  it('tolerates extensions only on the terminal chunk', async () => {
    const model = hybridModel([
      {
        id: 'chatcmpl-hybrid-20458',
        object: 'chat.completion.chunk',
        created: 1750000000,
        model: 'hybrid-search',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'Hello' }, finish_reason: null }]
      },
      hybridChunk({}, 'stop')
    ])

    const { parts, rejected } = await collect((await model.doStream({ prompt })).stream)

    expect(rejected).toBeUndefined()
    expect(parts.filter((part) => part.type === 'error')).toEqual([])
    expect(textOf(parts)).toBe('Hello')
    expect(parts.find((part) => part.type === 'finish')).toMatchObject({
      finishReason: { unified: 'stop', raw: 'stop' }
    })
  })

  it('accepts the same extensions on a non-streaming response', async () => {
    const response = {
      id: 'chatcmpl-hybrid-20458',
      object: 'chat.completion',
      created: 1750000000,
      model: 'hybrid-search',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'Hello world' },
          finish_reason: 'stop'
        }
      ],
      citations,
      search_results: searchResults
    }
    const model = createOpenAICompatible({
      name: 'hybrid-replay',
      baseURL: 'https://example.com/v1',
      fetch: async () => Response.json(response)
    }).chatModel('hybrid-search')

    const result = await model.doGenerate({ prompt })

    expect(result.content).toContainEqual({ type: 'text', text: 'Hello world' })
    expect(result.finishReason).toMatchObject({ unified: 'stop', raw: 'stop' })
  })
})
