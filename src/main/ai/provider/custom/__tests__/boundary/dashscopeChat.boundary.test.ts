import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import { describe, expect, it } from 'vitest'

import { createDashScopeProvider } from '../../dashscope/dashscopeProvider'

const baseURL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
const textParts = [
  { type: 'text', text: 'First paragraph.\n\n' },
  { type: 'text', text: 'Second paragraph.' }
] as const
const imageURL = 'https://example.com/image.png'

describe('DashScope chat request', () => {
  it.each([
    {
      model: 'qwen-long',
      parts: [...textParts],
      expected: 'First paragraph.\n\nSecond paragraph.'
    },
    {
      model: 'qwen-long',
      parts: [
        { type: 'text' as const, text: 'Summarize' },
        { type: 'text' as const, text: 'Attached file "notes.txt":\nMeeting notes' }
      ],
      expected: 'Summarize\nAttached file "notes.txt":\nMeeting notes'
    },
    {
      model: 'qwen-plus',
      parts: [...textParts],
      expected: textParts
    },
    {
      model: 'qwen-long',
      parts: [...textParts, { type: 'file' as const, mediaType: 'image/png', data: new URL(imageURL) }],
      expected: [...textParts, { type: 'image_url', image_url: { url: imageURL } }]
    }
  ])('serializes user content for $model with $parts', async ({ model, parts, expected }) => {
    const prompt: LanguageModelV3Prompt = [
      { role: 'system', content: 'Answer the question.' },
      { role: 'user', content: parts },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Can you elaborate?' }] }
    ]
    const provider = createDashScopeProvider({
      baseURL,
      apiKey: 'test-key',
      fetch: async (url, init) => {
        expect(url).toBe(`${baseURL}/chat/completions`)
        expect(JSON.parse(init?.body as string)).toMatchObject({
          model,
          messages: [
            { role: 'system', content: 'Answer the question.' },
            { role: 'user', content: expected },
            { role: 'assistant', content: 'Earlier answer.' },
            { role: 'user', content: 'Can you elaborate?' }
          ]
        })
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
    })
    const { stream } = await provider.languageModel(model).doStream({ prompt })
    await stream.cancel()
  })

  it.each([
    { model: 'qwen-long', assistantContent: '' },
    { model: 'qwen-plus', assistantContent: null }
  ])('serializes a tool continuation for $model', async ({ model, assistantContent }) => {
    const prompt: LanguageModelV3Prompt = [
      { role: 'user', content: [{ type: 'text', text: 'Read the verification code.' }] },
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 'read_code', input: {} }]
      },
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'call_1', toolName: 'read_code', output: { type: 'text', value: '25990' } }
        ]
      }
    ]
    const provider = createDashScopeProvider({
      baseURL,
      apiKey: 'test-key',
      fetch: async (_url, init) => {
        expect(JSON.parse(init?.body as string)).toMatchObject({
          model,
          messages: [
            { role: 'user', content: 'Read the verification code.' },
            {
              role: 'assistant',
              content: assistantContent,
              tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_code', arguments: '{}' } }]
            },
            { role: 'tool', tool_call_id: 'call_1', content: '25990' }
          ]
        })
        return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
      }
    })
    const { stream } = await provider.languageModel(model).doStream({ prompt })
    await stream.cancel()
  })
})
