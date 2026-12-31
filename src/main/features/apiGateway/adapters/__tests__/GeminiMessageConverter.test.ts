import { asSchema } from 'ai'
import { describe, expect, it } from 'vitest'

import { toModelMessages } from '@main/ai/messages/messageRules'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { type GeminiGenerateContentRequest, GeminiMessageConverter } from '../converters/GeminiMessageConverter'
import { AiSdkToGeminiSse } from '../stream/AiSdkToGeminiSse'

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

  it('preserves ProtoJSON media and tool results without renaming application fields', () => {
    const call = { id: 'c1', name: 'read', args: { file_uri: 'report' } }
    const result = {
      id: 'c1',
      name: 'read',
      response: { file_data: 'ok' },
      parts: [{ file_data: { mime_type: 'application/pdf', file_uri: 'gs://bucket/report.pdf' } }]
    }
    const messages = converter.toUIMessages({
      system_instruction: { parts: [{ text: 'Compare colors.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'Compare' }, { inline_data: { mime_type: 'image/png', data: 'AAAA' } }] },
        { role: 'model', parts: [{ function_call: call, thought_signature: 'sig' }] },
        { role: 'user', parts: [{ function_response: result }] }
      ]
    })

    expect(messages).toHaveLength(4)
    expect(messages[0]).toMatchObject({ role: 'system', parts: [{ text: 'Compare colors.' }] })
    expect(messages[1].parts[1]).toMatchObject({
      type: 'file',
      mediaType: 'image/png',
      url: 'data:image/png;base64,AAAA'
    })
    expect(messages[2].parts[0]).toMatchObject({
      toolCallId: 'c1',
      input: { file_uri: 'report' },
      output: expect.stringContaining('{"file_data":"ok"}'),
      callProviderMetadata: { google: { thoughtSignature: 'sig' } }
    })
    expect(messages[3].parts).toMatchObject([
      { text: expect.stringContaining('call_id="c1"') },
      { type: 'file', mediaType: 'application/pdf', url: 'gs://bucket/report.pdf' }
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

  async function expectModelToolPairs(
    history: ReturnType<typeof converter.toUIMessages>,
    expected: Array<{ path: string; content: string; explicitId?: string }>
  ) {
    const tools = history.flatMap((message) => message.parts).filter((part) => part.type === 'dynamic-tool')
    expect(tools).toMatchObject(
      expected.map(({ path, content, explicitId }) => ({
        ...(explicitId !== undefined ? { toolCallId: explicitId } : {}),
        input: { path },
        state: 'output-available',
        output: JSON.stringify({ content })
      }))
    )
    expect(new Set(tools.map((tool) => tool.toolCallId)).size).toBe(expected.length)

    const messages = await toModelMessages(history)
    const calls = messages.flatMap((message) =>
      message.role === 'assistant' && Array.isArray(message.content)
        ? message.content.filter((part) => part.type === 'tool-call')
        : []
    )
    const results = messages.flatMap((message) =>
      message.role === 'tool' ? message.content.filter((part) => part.type === 'tool-result') : []
    )
    expect(calls).toMatchObject(
      expected.map(({ path, explicitId }) => ({
        ...(explicitId !== undefined ? { toolCallId: explicitId } : {}),
        input: { path }
      }))
    )
    expect(results).toHaveLength(expected.length)
    for (const [index, call] of calls.entries()) {
      expect(results.filter((result) => result.toolCallId === call.toolCallId)).toMatchObject([
        { output: { type: 'text', value: JSON.stringify({ content: expected[index].content }) } }
      ])
    }
  }

  it('keeps an earlier id-less tool result when a later turn reuses the client-backfilled ID', async () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('a')] },
          { role: 'user', parts: [readResult('A', 'read_file-1')] },
          { role: 'model', parts: [readCall('b', 'read_file-1')] },
          { role: 'user', parts: [readResult('B', 'read_file-1')] }
        ]
      })
    )
    await expectModelToolPairs(msgs, [
      { path: 'a', content: 'A' },
      { path: 'b', content: 'B', explicitId: 'read_file-1' }
    ])
  })

  it('avoids synthetic toolCallId collisions with a later explicit functionCall ID', async () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('a')] },
          { role: 'user', parts: [readResult('A', 'read_file-0')] },
          { role: 'model', parts: [readCall('b', 'read_file-0')] },
          { role: 'user', parts: [readResult('B', 'read_file-0')] }
        ]
      })
    )
    await expectModelToolPairs(msgs, [
      { path: 'a', content: 'A' },
      { path: 'b', content: 'B', explicitId: 'read_file-0' }
    ])
  })

  it('labels relocated tool images with the emitted call ID after cross-turn ID collision (#28646)', async () => {
    const pngAlpha = 'QUxQSEE='
    const pngBeta = 'QkVUQQ=='
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('alpha')] },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'read_file-0',
                  name: 'read_file',
                  response: { content: 'A' },
                  parts: [{ inlineData: { mimeType: 'image/png', data: pngAlpha } }]
                }
              }
            ]
          },
          { role: 'model', parts: [readCall('beta', 'read_file-0')] },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'read_file-0',
                  name: 'read_file',
                  response: { content: 'B' },
                  parts: [{ inlineData: { mimeType: 'image/png', data: pngBeta } }]
                }
              }
            ]
          }
        ]
      })
    )

    const alphaCall = msgs[0].parts[0] as { toolCallId?: string; output?: string }
    const betaCall = msgs[2].parts[0] as { toolCallId?: string; output?: string }
    expect(alphaCall.toolCallId).toBe('read_file-1')
    expect(betaCall.toolCallId).toBe('read_file-0')
    expect(alphaCall.output).toContain('[tool-result attachment call_id="read_file-1" media=1] (image/png)')
    expect(alphaCall.output).not.toContain('call_id="read_file-0"')
    expect(betaCall.output).toContain('[tool-result attachment call_id="read_file-0" media=1] (image/png)')
    expect(msgs[1].parts).toEqual([
      { type: 'text', text: '[tool-result attachment call_id="read_file-1" media=1]' },
      { type: 'file', mediaType: 'image/png', url: `data:image/png;base64,${pngAlpha}` }
    ])
    expect(msgs[3].parts).toEqual([
      { type: 'text', text: '[tool-result attachment call_id="read_file-0" media=1]' },
      { type: 'file', mediaType: 'image/png', url: `data:image/png;base64,${pngBeta}` }
    ])

    const modelMessages = await toModelMessages(msgs)
    const toolResults = modelMessages.flatMap((message) =>
      message.role === 'tool' ? message.content.filter((part) => part.type === 'tool-result') : []
    )
    expect(toolResults).toMatchObject([
      {
        toolCallId: 'read_file-1',
        output: { type: 'text', value: expect.stringContaining('call_id="read_file-1"') }
      },
      {
        toolCallId: 'read_file-0',
        output: { type: 'text', value: expect.stringContaining('call_id="read_file-0"') }
      }
    ])
  })

  it('labels relocated tool images with the synthesized ID when a later id-less turn reuses an earlier explicit ID (#28646)', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('alpha', 'read_file-0')] },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'read_file-0',
                  name: 'read_file',
                  response: { content: 'A' },
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }]
                }
              }
            ]
          },
          { role: 'model', parts: [readCall('beta')] },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'read_file-0',
                  name: 'read_file',
                  response: { content: 'B' },
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'BBBB' } }]
                }
              }
            ]
          }
        ]
      })
    )

    expect(msgs[0].parts[0]).toMatchObject({
      toolCallId: 'read_file-0',
      output: expect.stringContaining('call_id="read_file-0"')
    })
    expect(msgs[1].parts[0]).toEqual({ type: 'text', text: '[tool-result attachment call_id="read_file-0" media=1]' })
    expect(msgs[2].parts[0]).toMatchObject({
      toolCallId: 'read_file-1',
      output: expect.stringContaining('call_id="read_file-1"')
    })
    expect((msgs[2].parts[0] as { output?: string }).output).not.toContain('call_id="read_file-0"')
    expect(msgs[3].parts[0]).toEqual({ type: 'text', text: '[tool-result attachment call_id="read_file-1" media=1]' })
  })

  it('uses the synthesized call ID for matched id-less media responses and keeps fallback markers for orphan responses', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'read_file',
                  response: { content: 'orphan' },
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'T1JQ' } }]
                }
              }
            ]
          },
          { role: 'model', parts: [readCall('alpha')] },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'read_file',
                  response: { content: 'A' },
                  parts: [{ inlineData: { mimeType: 'image/png', data: 'QUxQ' } }]
                }
              }
            ]
          }
        ]
      })
    )

    expect(msgs[0].parts[0]).toEqual({
      type: 'text',
      text: '[tool-result attachment call_name="read_file" response_index=1 media=1]'
    })
    expect(msgs[1].parts[0]).toMatchObject({
      toolCallId: 'read_file-0',
      output: expect.stringContaining('call_id="read_file-0"')
    })
    expect(msgs[2].parts[0]).toEqual({ type: 'text', text: '[tool-result attachment call_id="read_file-0" media=1]' })
  })

  it('pairs a later id-less call with a reused backfilled ID after an earlier explicit-ID turn', async () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('a', 'read_file-1')] },
          { role: 'user', parts: [readResult('A', 'read_file-1')] },
          { role: 'model', parts: [readCall('b')] },
          { role: 'user', parts: [readResult('B', 'read_file-1')] }
        ]
      })
    )
    await expectModelToolPairs(msgs, [
      { path: 'a', content: 'A', explicitId: 'read_file-1' },
      { path: 'b', content: 'B' }
    ])
  })

  it('lets a later explicit-ID call claim its matching response without leaking to an unanswered earlier id-less call', async () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('a')] },
          { role: 'model', parts: [readCall('b', 'read_file-1')] },
          { role: 'user', parts: [readResult('B', 'read_file-1')] }
        ]
      })
    )
    expect(msgs[0].parts[0]).toMatchObject({ type: 'dynamic-tool', state: 'input-available', input: { path: 'a' } })
    expect(msgs[0].parts[0]).not.toHaveProperty('output')
    expect(msgs[1].parts[0]).toMatchObject({
      type: 'dynamic-tool',
      toolCallId: 'read_file-1',
      state: 'output-available',
      input: { path: 'b' },
      output: JSON.stringify({ content: 'B' })
    })
  })

  it('pairs mixed same-turn explicit-ID and id-less calls when the backfilled response arrives first', async () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('x', 'c1'), readCall('a')] },
          { role: 'user', parts: [readResult('A', 'read_file-1'), readResult('X', 'c1')] }
        ]
      })
    )
    await expectModelToolPairs(msgs, [
      { path: 'x', content: 'X', explicitId: 'c1' },
      { path: 'a', content: 'A' }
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

  it('inlines text inlineData message parts as text', () => {
    const note = 'memo: 带中文的便签'
    const msgs = converter.toUIMessages(
      request({
        contents: [
          {
            role: 'user',
            parts: [
              { text: 'look' },
              { inlineData: { mimeType: 'text/plain', data: Buffer.from(note, 'utf8').toString('base64') } }
            ]
          }
        ]
      })
    )
    expect(msgs[0].parts).toEqual([
      { type: 'text', text: 'look' },
      { type: 'text', text: note }
    ])
  })

  it('inlines text functionResponse media as full, uncapped text parts', () => {
    // 12,000 chars — beyond the chat router's 8,000-char page. The gateway
    // caller owns its context window, so boundary inlining never truncates.
    const article = 'article-body'.repeat(1000)
    const msgs = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'read_article', args: {} } }] },
          {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'c1',
                  name: 'read_article',
                  response: { status: 'done' },
                  parts: [{ inlineData: { mimeType: 'text/plain', data: Buffer.from(article).toString('base64') } }]
                }
              }
            ]
          }
        ]
      })
    )
    const output = (msgs[0].parts[0] as { output?: unknown }).output as string
    expect(output).toContain('[tool-result attachment call_id="c1" media=1] (text/plain): inlined as text')
    expect(output).not.toContain(article)
    // No `file` part survives for a text media type: provider adapters reject
    // text file parts they cannot natively consume.
    expect(msgs[1]).toMatchObject({
      role: 'user',
      parts: [
        { type: 'text', text: expect.stringContaining('call_id="c1"') },
        { type: 'text', text: article }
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

  it('pairs name-only AFC replies across the emitted stream frames and empty terminal frame', async () => {
    const adapter = new AiSdkToGeminiSse({ model: 'gemini' })
    const frames = [
      ...adapter.transformChunk({
        type: 'tool-input-available',
        toolCallId: 'c1',
        toolName: 'read_file',
        input: { path: 'a' }
      }),
      ...adapter.transformChunk({
        type: 'tool-input-available',
        toolCallId: 'c2',
        toolName: 'read_file',
        input: { path: 'b' }
      }),
      ...adapter.transformChunk({ type: 'finish', finishReason: 'tool-calls' }),
      ...adapter.finalizeEvents()
    ]
    const replayedContents = frames.map((frame) => frame.candidates[0].content) as NonNullable<
      GeminiGenerateContentRequest['contents']
    >
    expect(replayedContents.at(-1)?.parts).toEqual([])
    const history = converter.toUIMessages(
      request({
        contents: [...replayedContents, { role: 'user', parts: [readResult('A'), readResult('B')] }]
      })
    )
    await expectModelToolPairs(history, [
      { path: 'a', content: 'A', explicitId: 'c1' },
      { path: 'b', content: 'B', explicitId: 'c2' }
    ])
  })

  it('does not match name-only replies to explicit calls across an intervening user turn', () => {
    const history = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('a', 'c1')] },
          { role: 'user', parts: [{ text: 'new turn' }] },
          { role: 'model', parts: [{ text: 'response' }] },
          { role: 'user', parts: [readResult('A')] }
        ]
      })
    )
    expect(history[0].parts[0]).toMatchObject({ type: 'dynamic-tool', state: 'input-available', toolCallId: 'c1' })
  })

  it('keeps a name-only response without taking the result of a parallel call with a matching ID', async () => {
    const history = converter.toUIMessages(
      request({
        contents: [
          { role: 'model', parts: [readCall('a', 'c1'), readCall('b', 'c2')] },
          { role: 'user', parts: [readResult('B'), readResult('A', 'c1')] }
        ]
      })
    )
    await expectModelToolPairs(history, [
      { path: 'a', content: 'A', explicitId: 'c1' },
      { path: 'b', content: 'B', explicitId: 'c2' }
    ])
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

  it('round-trips inlineData thoughtSignature and thought flag into providerMetadata', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          {
            role: 'model',
            parts: [
              { inlineData: { mimeType: 'image/png', data: 'AAAA' }, thought: true, thoughtSignature: 'sig-preview' },
              { inlineData: { mimeType: 'image/png', data: 'BBBB' }, thoughtSignature: 'sig-final' },
              { inlineData: { mimeType: 'image/png', data: 'CCCC' }, thought: true }
            ]
          }
        ]
      })
    )
    expect(msgs[0].parts).toEqual([
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'data:image/png;base64,AAAA',
        providerMetadata: { google: { thought: true, thoughtSignature: 'sig-preview' } }
      },
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'data:image/png;base64,BBBB',
        providerMetadata: { google: { thoughtSignature: 'sig-final' } }
      },
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'data:image/png;base64,CCCC',
        providerMetadata: { google: { thought: true } }
      }
    ])
  })

  it('round-trips fileData thoughtSignature and thought flag into providerMetadata', () => {
    const msgs = converter.toUIMessages(
      request({
        contents: [
          {
            role: 'model',
            parts: [
              {
                fileData: { mimeType: 'image/png', fileUri: 'gs://bucket/generated.png' },
                thoughtSignature: 'sig-file'
              },
              {
                fileData: { mimeType: 'image/png', fileUri: 'gs://bucket/thought.png' },
                thought: true
              }
            ]
          }
        ]
      })
    )
    expect(msgs[0].parts).toEqual([
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'gs://bucket/generated.png',
        providerMetadata: { google: { thoughtSignature: 'sig-file' } }
      },
      {
        type: 'file',
        mediaType: 'image/png',
        url: 'gs://bucket/thought.png',
        providerMetadata: { google: { thought: true } }
      }
    ])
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

  it('accepts a numeric ProtoJSON thinkingLevel from the Gemini request', () => {
    expect(
      converter.extractProviderOptions(
        provider(),
        model,
        request({ generationConfig: { thinkingConfig: { thinkingLevel: 1 } } })
      )
    ).toEqual({ google: { thinkingConfig: { thinkingLevel: 'low' } } })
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
