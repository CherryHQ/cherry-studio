import { asSchema } from 'ai'
import { describe, expect, it } from 'vitest'

import { toModelMessages } from '@main/ai/messages/messageRules'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { type GeminiGenerateContentRequest, GeminiMessageConverter } from '../converters/GeminiMessageConverter'

const converter = new GeminiMessageConverter()
const provider = (): Provider =>
  ({
    id: 'google',
    endpointConfigs: { [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { adapterFamily: 'google' } }
  }) as Provider
const model = {
  id: 'google::gemini-2.5-flash',
  providerId: 'google',
  name: 'gemini-2.5-flash',
  endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT],
  capabilities: ['reasoning'],
  reasoning: { selectableEfforts: [] },
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false
} as Model

const request = (overrides: Partial<GeminiGenerateContentRequest>): GeminiGenerateContentRequest => ({
  contents: [],
  ...overrides
})

describe('GeminiMessageConverter.toUIMessages', () => {
  it('emits a leading system message from a string systemInstruction', () => {
    const msgs = converter.toUIMessages(
      request({
        systemInstruction: 'Be terse.',
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }]
      })
    )
    expect(msgs[0]).toMatchObject({ role: 'system', parts: [{ type: 'text', text: 'Be terse.' }] })
    expect(msgs[1]).toMatchObject({ role: 'user', parts: [{ type: 'text', text: 'hi' }] })
  })

  it('joins a structured (parts) systemInstruction', () => {
    const msgs = converter.toUIMessages(
      request({
        systemInstruction: { parts: [{ text: 'A' }, { text: 'B' }] },
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }]
      })
    )
    expect(msgs[0]).toMatchObject({ role: 'system', parts: [{ type: 'text', text: 'A\nB' }] })
  })

  it('maps text, inlineData and fileData parts', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'look' },
              { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
              { fileData: { mimeType: 'application/pdf', fileUri: 'gs://bucket/f.pdf' } }
            ]
          }
        ]
      })
    )
    expect(msgs[0].parts).toEqual([
      { type: 'text', text: 'look' },
      { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' },
      { type: 'file', mediaType: 'application/pdf', url: 'gs://bucket/f.pdf' }
    ])
  })

  it('maps a thought part to a reasoning part', () => {
    const msgs = converter.toUIMessages(
      request({ contents: [{ role: 'model', parts: [{ text: 'hmm', thought: true }] }] })
    )
    expect(msgs[0]).toMatchObject({ role: 'assistant', parts: [{ type: 'reasoning', text: 'hmm' }] })
  })

  it('folds a functionResponse into the matching functionCall (matched by name)', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { city: 'SF' } } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'get_weather', response: { temp: 20 } } }] }
        ]
      })
    )
    expect(msgs[0].parts[0]).toMatchObject({
      type: 'dynamic-tool',
      toolName: 'get_weather',
      state: 'output-available',
      input: { city: 'SF' },
      output: JSON.stringify({ temp: 20 })
    })
    // The user message held only the absorbed functionResponse → no message emitted.
    expect(msgs).toHaveLength(1)
  })

  it('pairs an id-less functionCall with a response whose client-generated id matches no call', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [{ functionCall: { name: 'read_file', args: { path: 'a' } } }] },
          {
            role: 'user',
            parts: [{ functionResponse: { id: 'read_file-1', name: 'read_file', response: { content: 'A' } } }]
          }
        ]
      })
    )
    expect(msgs[0].parts[0]).toMatchObject({
      type: 'dynamic-tool',
      toolName: 'read_file',
      state: 'output-available',
      output: JSON.stringify({ content: 'A' })
    })
  })

  const readCall = (path: string, id?: string) => ({ functionCall: { name: 'read_file', args: { path }, id } })
  const readResult = (content: string, id?: string) => ({
    functionResponse: { name: 'read_file', response: { content }, id }
  })
  const stray = readResult('STRAY', 'foreign')

  async function expectToolPairs(
    history: ReturnType<typeof converter.toUIMessages>,
    expected: { path: string; content: string }[]
  ) {
    const tools = history.flatMap((message) => message.parts).filter((part) => part.type === 'dynamic-tool')
    expect(tools).toMatchObject(
      expected.map(({ path, content }) => ({
        input: { path },
        state: 'output-available',
        output: JSON.stringify({ content })
      }))
    )

    const messages = await toModelMessages(history)
    const calls = messages.flatMap((message) =>
      message.role === 'assistant' && Array.isArray(message.content)
        ? message.content.filter((part) => part.type === 'tool-call')
        : []
    )
    const results = messages.flatMap((message) =>
      message.role === 'tool' ? message.content.filter((part) => part.type === 'tool-result') : []
    )
    expect(calls).toMatchObject(expected.map(({ path }) => ({ input: { path } })))
    expect(results).toHaveLength(expected.length)
    expect(JSON.stringify(messages)).not.toContain('STRAY')
    for (const [index, call] of calls.entries()) {
      expect(results.filter((result) => result.toolCallId === call.toolCallId)).toMatchObject([
        { output: { type: 'text', value: JSON.stringify({ content: expected[index].content }) } }
      ])
    }
  }

  it('ignores an orphan response before the first id-less call', async () => {
    const history = converter.toUIMessages(
      request({
        contents: [
          { role: 'user', parts: [stray] },
          { role: 'model', parts: [readCall('a')] },
          { role: 'user', parts: [readResult('A', 'client-a')] }
        ]
      })
    )
    await expectToolPairs(history, [{ path: 'a', content: 'A' }])
  })

  it('keeps an earlier exact pair and ignores an orphan before a new tool call', async () => {
    const history = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [{ functionCall: { name: 'stat', id: 'prev', args: { path: 'p' } } }] },
          { role: 'user', parts: [{ functionResponse: { name: 'stat', id: 'prev', response: { content: 'P' } } }] },
          { role: 'user', parts: [stray] },
          { role: 'model', parts: [readCall('b')] },
          { role: 'user', parts: [readResult('B')] }
        ]
      })
    )
    await expectToolPairs(history, [
      { path: 'p', content: 'P' },
      { path: 'b', content: 'B' }
    ])
  })

  it('ignores a surplus response after a completed same-name round', () => {
    const history = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('a')] },
          { role: 'user', parts: [readResult('A'), stray] },
          { role: 'model', parts: [readCall('b')] },
          { role: 'user', parts: [readResult('B')] }
        ]
      })
    )
    expect(history.flatMap((message) => message.parts)).toMatchObject([
      { input: { path: 'a' }, output: JSON.stringify({ content: 'A' }) },
      { input: { path: 'b' }, output: JSON.stringify({ content: 'B' }) }
    ])
  })

  it('leaves a later call pending and preserves earlier orphan media', () => {
    const media = { inlineData: { mimeType: 'image/png', data: 'AAAA' } }
    const history = converter.toUIMessages(
      request({
        contents: [
          { role: 'user', parts: [{ functionResponse: { ...stray.functionResponse, parts: [media] } }] },
          { role: 'model', parts: [readCall('a')] }
        ]
      })
    )
    expect(history[0]).toMatchObject({
      role: 'user',
      parts: [
        { type: 'text', text: expect.stringContaining('call_id="foreign" media=1') },
        { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' }
      ]
    })
    expect(history[1].parts[0]).toMatchObject({ type: 'dynamic-tool', state: 'input-available', input: { path: 'a' } })
    expect(history[1].parts[0]).not.toHaveProperty('output')
  })

  it('keeps exact-id responses independent of same-name FIFO capacity', () => {
    const history = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('x', 'x')] },
          { role: 'user', parts: [stray] },
          { role: 'model', parts: [readCall('a'), readCall('b')] },
          { role: 'user', parts: [readResult('A'), readResult('X', 'x'), readResult('B')] }
        ]
      })
    )
    expect(history.flatMap((message) => message.parts)).toMatchObject([
      { toolCallId: 'x', input: { path: 'x' }, output: JSON.stringify({ content: 'X' }) },
      { input: { path: 'a' }, output: JSON.stringify({ content: 'A' }) },
      { input: { path: 'b' }, output: JSON.stringify({ content: 'B' }) }
    ])
  })

  it('relocates multimodal functionResponse parts into user file parts and keeps placeholders in the output', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'generate_image', args: {} } }] },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'c1',
                  name: 'generate_image',
                  response: { status: 'done' },
                  parts: [
                    { inlineData: { mimeType: 'image/png', data: 'AAAA' } },
                    { fileData: { mimeType: 'image/jpeg', fileUri: 'https://img.example/x.jpg' } }
                  ]
                }
              }
            ]
          }
        ]
      })
    )
    const output = (msgs[0].parts[0] as { output?: unknown }).output
    expect(output).toContain(JSON.stringify({ status: 'done' }))
    expect(output).toContain('[tool-result attachment call_id="c1" media=1] (image/png)')
    expect(output).toContain('[tool-result attachment call_id="c1" media=2] (image/jpeg)')
    expect(output).not.toContain('AAAA')
    expect(msgs[1]).toMatchObject({
      role: 'user',
      parts: [
        { type: 'text', text: expect.stringContaining('call_id="c1"') },
        { type: 'file', mediaType: 'image/png', url: 'data:image/png;base64,AAAA' },
        { type: 'text', text: expect.stringContaining('call_id="c1"') },
        { type: 'file', mediaType: 'image/jpeg', url: 'https://img.example/x.jpg' }
      ]
    })
  })

  it('pairs parallel same-name id-less calls 1:1 by document order (no cross-contamination)', () => {
    // Gemini 1.5/2.0/2.5 `generateContent` often omits ids; two `get_weather`
    // calls in one round must each keep their OWN response, not both read the last.
    const msgs = converter.toUIMessages(
      request({
        contents: [
          {
            role: 'model',
            parts: [
              { functionCall: { name: 'get_weather', args: { city: 'Tokyo' } } },
              { functionCall: { name: 'get_weather', args: { city: 'Paris' } } }
            ]
          },
          {
            role: 'user',
            parts: [
              { functionResponse: { name: 'get_weather', response: { temp: 'sunny' } } },
              { functionResponse: { name: 'get_weather', response: { temp: 'rainy' } } }
            ]
          }
        ]
      })
    )
    expect(msgs).toHaveLength(1)
    expect(msgs[0].parts[0]).toMatchObject({
      type: 'dynamic-tool',
      state: 'output-available',
      input: { city: 'Tokyo' },
      output: JSON.stringify({ temp: 'sunny' })
    })
    expect(msgs[0].parts[1]).toMatchObject({
      type: 'dynamic-tool',
      state: 'output-available',
      input: { city: 'Paris' },
      output: JSON.stringify({ temp: 'rainy' })
    })
  })

  it('pairs calls to responses by explicit id regardless of response order (Gemini 3)', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          {
            role: 'model',
            parts: [
              { functionCall: { id: 'c1', name: 'get_weather', args: { city: 'Tokyo' } } },
              { functionCall: { id: 'c2', name: 'get_weather', args: { city: 'Paris' } } }
            ]
          },
          {
            role: 'user',
            parts: [
              // Responses deliberately reversed — id pairing must ignore position.
              { functionResponse: { id: 'c2', name: 'get_weather', response: { temp: 'rainy' } } },
              { functionResponse: { id: 'c1', name: 'get_weather', response: { temp: 'sunny' } } }
            ]
          }
        ]
      })
    )
    expect(msgs[0].parts[0]).toMatchObject({
      toolCallId: 'c1',
      input: { city: 'Tokyo' },
      output: JSON.stringify({ temp: 'sunny' })
    })
    expect(msgs[0].parts[1]).toMatchObject({
      toolCallId: 'c2',
      input: { city: 'Paris' },
      output: JSON.stringify({ temp: 'rainy' })
    })
  })

  it('keeps call ids attached to relocated media when Gemini 3 responses arrive out of order', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          {
            role: 'model',
            parts: [
              { functionCall: { id: 'c1', name: 'generate_image', args: { prompt: 'first' } } },
              { functionCall: { id: 'c2', name: 'generate_image', args: { prompt: 'second' } } }
            ]
          },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'c2',
                  name: 'generate_image',
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'BBBB' } }]
                }
              },
              {
                functionResponse: {
                  id: 'c1',
                  name: 'generate_image',
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }]
                }
              }
            ]
          }
        ]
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

  it('emits an input-available tool part when the call has no response yet', () => {
    const msgs = converter.toUIMessages(
      request({ contents: [{ role: 'model', parts: [{ functionCall: { name: 'search', args: { q: 'x' } } }] }] })
    )
    expect(msgs[0].parts[0]).toMatchObject({ type: 'dynamic-tool', toolName: 'search', state: 'input-available' })
  })

  // Gemini 3 requires the model's thoughtSignature echoed back on the next turn; carry it
  // through AI SDK provider metadata so the Google provider re-sends it (else HTTP 400).
  it('round-trips a functionCall thoughtSignature into callProviderMetadata', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          {
            role: 'model',
            parts: [{ functionCall: { id: 'c1', name: 'search', args: { q: 'x' } }, thoughtSignature: 'sig-abc' }]
          }
        ]
      })
    )
    expect(msgs[0].parts[0]).toMatchObject({
      type: 'dynamic-tool',
      toolName: 'search',
      callProviderMetadata: { google: { thoughtSignature: 'sig-abc' } }
    })
  })

  it('round-trips a thought part thoughtSignature into providerMetadata', () => {
    const msgs = converter.toUIMessages(
      request({ contents: [{ role: 'model', parts: [{ text: 'hmm', thought: true, thoughtSignature: 'sig-xyz' }] }] })
    )
    expect(msgs[0].parts[0]).toMatchObject({
      type: 'reasoning',
      text: 'hmm',
      providerMetadata: { google: { thoughtSignature: 'sig-xyz' } }
    })
  })

  it('round-trips a plain text part thoughtSignature into providerMetadata', () => {
    const msgs = converter.toUIMessages(
      request({ contents: [{ role: 'model', parts: [{ text: 'answer', thoughtSignature: 'sig-txt' }] }] })
    )
    expect(msgs[0].parts[0]).toMatchObject({
      type: 'text',
      text: 'answer',
      providerMetadata: { google: { thoughtSignature: 'sig-txt' } }
    })
  })

  it('attaches no metadata to a signature-less functionCall (no empty callProviderMetadata)', () => {
    const msgs = converter.toUIMessages(
      request({ contents: [{ role: 'model', parts: [{ functionCall: { name: 'search', args: { q: 'x' } } }] }] })
    )
    expect(msgs[0].parts[0]).not.toHaveProperty('callProviderMetadata')
  })
})

describe('GeminiMessageConverter.toAiSdkTools', () => {
  it('returns undefined when there are no tools', () => {
    expect(converter.toAiSdkTools(request({}))).toBeUndefined()
  })

  it('builds a ToolSet from functionDeclarations (parametersJsonSchema)', () => {
    const tools = converter.toAiSdkTools(
      request({
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_weather',
                description: 'Get weather',
                parametersJsonSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
              }
            ]
          }
        ]
      })
    )
    expect(tools && Object.keys(tools)).toEqual(['get_weather'])
  })

  it('skips built-in tools that carry no functionDeclarations', () => {
    const tools = converter.toAiSdkTools(request({ tools: [{}] }))
    expect(tools).toBeUndefined()
  })
})

describe('GeminiMessageConverter.extractStreamOptions', () => {
  it('reads sampling options from generationConfig', () => {
    expect(
      converter.extractStreamOptions(
        request({
          generationConfig: { temperature: 0.5, topP: 0.9, topK: 40, maxOutputTokens: 128, stopSequences: ['x'] }
        })
      )
    ).toEqual({ temperature: 0.5, topP: 0.9, topK: 40, maxOutputTokens: 128, stopSequences: ['x'] })
  })
})

describe('Gemini schemas', () => {
  it('converts anyOf branches in tool parameters and structured output', async () => {
    const branches = [
      { type: 'STRING', enum: ['AUTO'] },
      { type: 'ARRAY', items: { type: 'INTEGER' } }
    ]
    const schema = { type: 'OBJECT', properties: { value: { anyOf: branches } } }
    const expectedBranches = [
      { type: 'string', enum: ['AUTO'] },
      { type: 'array', items: { type: 'integer' } }
    ]
    const expected = { type: 'object', properties: { value: { anyOf: expectedBranches } } }
    const tools = converter.toAiSdkTools({
      tools: [{ functionDeclarations: [{ name: 'lookup', parameters: schema }] }]
    })
    const { output } = converter.extractStreamOptions({ generationConfig: { responseSchema: schema } })

    expect(await asSchema(tools!.lookup.inputSchema).jsonSchema).toMatchObject(expected)
    expect(await output?.responseFormat).toMatchObject({ type: 'json', schema: expected })
  })

  it.each([
    { responseMimeType: 'application/json' },
    {
      responseMimeType: 'application/json',
      responseSchema: { type: 'OBJECT', properties: { answer: { type: 'STRING' } } }
    },
    { responseJsonSchema: { type: 'object' as const, properties: { answer: { type: 'string' as const } } } }
  ])('projects JSON output through the SDK output contract: %j', async (generationConfig) => {
    const { output } = converter.extractStreamOptions(request({ generationConfig }))
    expect(await output?.responseFormat).toMatchObject({
      type: 'json',
      ...('responseSchema' in generationConfig || 'responseJsonSchema' in generationConfig
        ? { schema: { type: 'object', properties: { answer: { type: 'string' } } } }
        : {})
    })
  })
})

describe('GeminiMessageConverter.extractProviderOptions', () => {
  it('keeps safety and cache configuration when trusted context overrides reasoning', () => {
    const options = converter.extractProviderOptions(
      provider(),
      model,
      request({
        safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }],
        cachedContent: 'cachedContents/context',
        toolConfig: { functionCallingConfig: { streamFunctionCallArguments: true } },
        generationConfig: { thinkingConfig: { thinkingBudget: 123 } }
      }),
      1000,
      true
    )
    expect(options).toEqual({
      google: {
        safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' }],
        cachedContent: 'cachedContents/context',
        streamFunctionCallArguments: true
      }
    })
  })

  it('maps an enabled thinkingConfig via the shared thinking mapper', () => {
    const options = converter.extractProviderOptions(
      provider(),
      model,
      request({ generationConfig: { thinkingConfig: { includeThoughts: true, thinkingBudget: 512 } } })
    )
    expect(options).toEqual({ google: { thinkingConfig: { thinkingBudget: 512, includeThoughts: true } } })
  })

  it('preserves a dynamic thinkingBudget (-1) for a Gemini target instead of inverting it to 0', () => {
    const options = converter.extractProviderOptions(
      provider(),
      model,
      request({ generationConfig: { thinkingConfig: { thinkingBudget: -1 } } })
    )
    expect(options).toEqual({ google: { thinkingConfig: { thinkingBudget: -1 } } })
  })
})
