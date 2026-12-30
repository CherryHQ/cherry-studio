import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText, type ModelMessage, type UIMessage } from 'ai'
import { describe, expect, it } from 'vitest'

import { toModelMessages } from '../messageRules'

type OpenAiWirePart =
  | { type: 'text'; text?: string }
  | { type: 'image_url'; image_url?: { url?: string } }
  | { type: string; [key: string]: unknown }

type OpenAiWireBody = {
  messages: Array<{ role: string; content: string | OpenAiWirePart[] }>
}

const PNG_PAYLOAD = 'iVBORw0KGgo='
const JPEG_PAYLOAD = '/9j/4AAQ'

/**
 * Capture the `/chat/completions` body the pinned `@ai-sdk/openai-compatible`
 * converter emits for `messages`, through the real `generateText` prompt
 * conversion (which is where `data:` URL payloads are normalized).
 */
async function captureWireBody(messages: ModelMessage[]): Promise<OpenAiWireBody> {
  let captured: OpenAiWireBody | undefined
  const model = createOpenAICompatible({
    name: 'data-url-wire-probe',
    apiKey: 'test-key',
    baseURL: 'https://relay.invalid/v1',
    fetch: async (_url, init) => {
      captured = JSON.parse(String(init?.body)) as OpenAiWireBody
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion',
          created: 1,
          model: 'vision-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
  })('vision-model')

  const result = await generateText({ model, messages, maxRetries: 0 })
  expect(result.text).toBe('ok')
  return captured!
}

function uiUserWithFilePart(part: Extract<UIMessage['parts'][number], { type: 'file' }>): UIMessage[] {
  return [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'describe this' }, part] }]
}

// Regression for #19254: `convertToModelMessages` copies a `data:` URL verbatim
// into the file part's `data`, but the AI SDK prompt conversion
// (`convertToLanguageModelV3DataContent`) strips the prefix and derives the
// media type from the data URL header before the provider converter runs.
// Cherry must not strip the prefix itself while keeping the part's original
// `mediaType`: that loses the header-derived type (e.g. a JPEG behind a
// gateway-labelled `image/png`, or a PNG behind `application/octet-stream`
// on the direct `generate` path) and mislabels or drops the image.
describe('data: URL file parts at the provider boundary (#19254)', () => {
  it('sends a native png attachment as a single-prefix image_url next to the user text', async () => {
    const body = await captureWireBody(
      await toModelMessages(
        uiUserWithFilePart({
          type: 'file',
          mediaType: 'image/png',
          url: `data:image/png;base64,${PNG_PAYLOAD}`,
          filename: 'a.png'
        })
      )
    )

    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_PAYLOAD}` } }
        ]
      }
    ])
    expect(JSON.stringify(body)).not.toContain(';base64,data:')
  })

  it('keeps the data URL header media type when the part mediaType disagrees (gateway-labelled png, jpeg payload)', async () => {
    const body = await captureWireBody(
      await toModelMessages(
        uiUserWithFilePart({
          type: 'file',
          mediaType: 'image/png',
          url: `data:image/jpeg;base64,${JPEG_PAYLOAD}`
        })
      )
    )

    expect(body.messages[0].content).toEqual([
      { type: 'text', text: 'describe this' },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG_PAYLOAD}` } }
    ])
  })

  it('still sends the image when a direct model message declares application/octet-stream over a png data URL', async () => {
    const body = await captureWireBody([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          {
            type: 'file',
            mediaType: 'application/octet-stream',
            data: `data:image/png;base64,${PNG_PAYLOAD}`
          }
        ]
      }
    ])

    expect(body.messages[0].content).toEqual([
      { type: 'text', text: 'describe this' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_PAYLOAD}` } }
    ])
  })

  it('sends an image part carrying a jpeg data URL as a jpeg image_url', async () => {
    const body = await captureWireBody([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'describe this' },
          { type: 'image', image: `data:image/jpeg;base64,${JPEG_PAYLOAD}` }
        ]
      }
    ])

    expect(body.messages[0].content).toEqual([
      { type: 'text', text: 'describe this' },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${JPEG_PAYLOAD}` } }
    ])
  })
})
