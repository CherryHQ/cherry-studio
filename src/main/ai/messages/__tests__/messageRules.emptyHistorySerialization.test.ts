import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText, type UIMessage } from 'ai'
import { describe, expect, it } from 'vitest'

import { ensureNonEmptyAssistantContent, toModelMessages } from '../messageRules'

type GeminiWirePart = {
  text?: string
  inlineData?: { mimeType?: string; data?: string }
  fileData?: { mimeType?: string; fileUri?: string }
  functionCall?: unknown
  functionResponse?: unknown
  thought?: boolean
}

type GeminiWireBody = {
  contents: Array<{ role: string; parts: GeminiWirePart[] }>
}

type OpenAiWireMessage = {
  role: string
  content: string | null | Array<{ type: string; text?: string }>
  tool_calls?: unknown[]
}

type OpenAiWireBody = {
  messages: OpenAiWireMessage[]
}

function hasInitializedGeminiPartData(part: GeminiWirePart): boolean {
  return (
    (typeof part.text === 'string' && part.text.length > 0) ||
    Boolean(part.inlineData?.data) ||
    Boolean(part.fileData?.fileUri) ||
    part.functionCall !== undefined ||
    part.functionResponse !== undefined
  )
}

async function captureGeminiBody(
  messages: UIMessage[],
  options?: Parameters<typeof toModelMessages>[4]
): Promise<GeminiWireBody> {
  let captured: GeminiWireBody | undefined
  const model = createGoogleGenerativeAI({
    apiKey: 'test-key',
    fetch: async (_url, init) => {
      captured = JSON.parse(String(init?.body)) as GeminiWireBody
      const emptyContent = captured.contents.find((entry) => !Array.isArray(entry.parts) || entry.parts.length === 0)
      if (emptyContent) {
        return new Response(
          JSON.stringify({
            error: {
              code: 400,
              status: 'INVALID_ARGUMENT',
              message: 'Unable to submit request because it must include at least one parts field.'
            }
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )
      }
      for (const [contentIdx, entry] of captured.contents.entries()) {
        for (const [partIdx, part] of entry.parts.entries()) {
          if (!hasInitializedGeminiPartData(part)) {
            return new Response(
              JSON.stringify({
                error: {
                  code: 400,
                  status: 'INVALID_ARGUMENT',
                  message: `GenerateContentRequest.contents[${contentIdx}].parts[${partIdx}].data: required oneof field 'data' must have one initialized field`
                }
              }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            )
          }
        }
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'ok' }] },
              finishReason: 'STOP'
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
  })('gemini-2.5-flash')

  const result = await generateText({
    model,
    messages: await toModelMessages(messages, undefined, undefined, undefined, options),
    maxRetries: 0
  })
  expect(result.text).toBe('ok')
  return captured!
}

async function captureOpenAiCompatibleBody(messages: UIMessage[]): Promise<OpenAiWireBody> {
  let captured: OpenAiWireBody | undefined
  const model = createOpenAICompatible({
    name: 'gemini-relay',
    apiKey: 'test-key',
    baseURL: 'https://relay.invalid/v1',
    fetch: async (_url, init) => {
      captured = JSON.parse(String(init?.body)) as OpenAiWireBody
      const emptyAssistant = captured.messages.find(
        (message) =>
          message.role === 'assistant' &&
          !(message.tool_calls && message.tool_calls.length > 0) &&
          (message.content === null ||
            (typeof message.content === 'string' && message.content.trim().length === 0) ||
            (Array.isArray(message.content) && message.content.length === 0))
      )
      if (emptyAssistant) {
        return new Response(
          JSON.stringify({
            error: {
              message:
                "GenerateContentRequest.contents[1].parts[0].data: required oneof field 'data' must have one initialized field"
            }
          }),
          { status: 400, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 1,
          model: 'gemini-2.5-flash',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
  })('gemini-2.5-flash')

  const result = await generateText({
    model,
    messages: await toModelMessages(messages),
    maxRetries: 0
  })
  expect(result.text).toBe('ok')
  return captured!
}

describe('empty history part sanitization for Gemini and OpenAI-compatible relays (#22483)', () => {
  it.each([
    ['empty unsigned reasoning', [{ type: 'reasoning' as const, text: '' }]],
    ['whitespace-only unsigned reasoning', [{ type: 'reasoning' as const, text: ' \n\t' }]],
    [
      'route-stamped empty reasoning without opaque state',
      [
        {
          type: 'reasoning' as const,
          text: '',
          providerMetadata: { cherry: { replayRouteId: 'route-1', replayRequiresRoute: false } }
        }
      ]
    ]
  ])('drops %s so Gemini and OpenAI-compatible relays never receive an empty assistant turn', async (_label, parts) => {
    const history: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'First question' }] },
      { id: 'a1', role: 'assistant', parts },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Follow-up' }] }
    ]

    const gemini = await captureGeminiBody(history)
    expect(gemini.contents).toEqual([{ role: 'user', parts: [{ text: 'First question' }, { text: 'Follow-up' }] }])

    const openai = await captureOpenAiCompatibleBody(history)
    expect(openai.messages.some((message) => message.role === 'assistant')).toBe(false)
  })

  it('omits empty string text parts inside user messages so Gemini never gets uninitialized oneof parts', async () => {
    const history: UIMessage[] = [
      {
        id: 'u1',
        role: 'user',
        parts: [
          { type: 'text', text: 'Describe this' },
          { type: 'text', text: '' },
          { type: 'text', text: '' }
        ]
      }
    ]

    const gemini = await captureGeminiBody(history)
    expect(gemini.contents).toEqual([{ role: 'user', parts: [{ text: 'Describe this' }] }])
  })

  it('drops user history turns that convert to empty content so Gemini never receives an empty parts array', async () => {
    const history: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
      { id: 'a1', role: 'assistant', parts: [{ type: 'text', text: 'Hi' }] },
      { id: 'u-empty', role: 'user', parts: [{ type: 'data-note', data: { note: 'ignored' } }] as UIMessage['parts'] },
      { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'Continue' }] }
    ]

    const gemini = await captureGeminiBody(history)
    expect(gemini.contents).toEqual([
      { role: 'user', parts: [{ text: 'Hello' }] },
      { role: 'model', parts: [{ text: 'Hi' }] },
      { role: 'user', parts: [{ text: 'Continue' }] }
    ])
  })

  it('still preserves empty reasoning parts carrying opaque provider replay state', async () => {
    const history: UIMessage[] = [
      { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Hello' }] },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: '', providerMetadata: { anthropic: { redactedData: 'opaque-redacted' } } },
          { type: 'reasoning', text: '', providerMetadata: { openai: { reasoningEncryptedContent: 'enc-1' } } },
          { type: 'reasoning', text: '', providerMetadata: { openai: { itemId: 'rs_123' } } },
          {
            type: 'reasoning',
            text: '',
            providerMetadata: { openrouter: { reasoning_details: [{ type: 'reasoning.encrypted', data: 'cipher' }] } }
          },
          { type: 'reasoning', text: '' },
          { type: 'text', text: 'Answer' }
        ]
      }
    ]

    const modelMessages = await toModelMessages(history)
    const assistant = modelMessages.find((message) => message.role === 'assistant')
    expect(assistant && Array.isArray(assistant.content) ? assistant.content : []).toHaveLength(5)
  })

  it('replaces assistant messages whose string content is empty or whitespace-only', () => {
    expect(
      ensureNonEmptyAssistantContent([
        { role: 'assistant', content: '' },
        { role: 'assistant', content: '  \n\t' }
      ])
    ).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: '...' }] },
      { role: 'assistant', content: [{ type: 'text', text: '...' }] }
    ])
  })
})
