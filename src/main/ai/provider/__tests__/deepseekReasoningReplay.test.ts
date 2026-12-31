import { generateText, type ModelMessage } from 'ai'
import { describe, expect, it } from 'vitest'

import { coreExtensions, ExtensionRegistry } from '@cherrystudio/model-runtime/runtime'

async function captureRequestBody(modelId: string, messages: ModelMessage[]) {
  let body: { messages: Array<Record<string, unknown>> } | undefined
  const registry = new ExtensionRegistry()
  registry.registerAll(coreExtensions)
  const provider = await registry.createProvider('deepseek', {
    apiKey: 'test',
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body))
      return Response.json({
        id: 'chatcmpl_1',
        object: 'chat.completion',
        created: 1,
        model: modelId,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop'
          }
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
      })
    }
  })

  await generateText({ model: provider.languageModel(modelId), messages, maxRetries: 0 })
  return body!.messages
}

describe('@ai-sdk/deepseek reasoning_content replay patch', () => {
  it('treats deepseek-chat-v4 as V4 and back-fills empty reasoning_content across turns', async () => {
    const sent = await captureRequestBody('deepseek-chat-v4', [
      { role: 'user', content: 'Turn 1' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'thought 1' },
          { type: 'text', text: 'ans 1' }
        ]
      },
      { role: 'user', content: 'Turn 2' },
      { role: 'assistant', content: [{ type: 'text', text: 'ans 2 without reasoning' }] },
      { role: 'user', content: 'Turn 3' }
    ])

    expect(sent[1]).toMatchObject({ role: 'assistant', reasoning_content: 'thought 1' })
    expect(sent[3]).toMatchObject({ role: 'assistant', reasoning_content: '' })
  })

  it('back-fills empty reasoning_content on active-turn tool calls for pre-V4 models while omitting prior-turn reasoning', async () => {
    const sent = await captureRequestBody('deepseek-reasoner', [
      { role: 'user', content: 'Old turn' },
      {
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'old thought' },
          { type: 'text', text: 'old answer' }
        ]
      },
      { role: 'user', content: 'Current turn' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'call_1',
            toolName: 'search',
            input: { q: 'test' }
          }
        ]
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call_1',
            toolName: 'search',
            output: { type: 'text', value: 'result' }
          }
        ]
      }
    ])

    // Completed prior turn keeps pre-V4 behavior (no reasoning_content).
    expect(sent[1]).not.toHaveProperty('reasoning_content')
    // Active turn tool call after last user message must include reasoning_content (even '').
    expect(sent[3]).toMatchObject({ role: 'assistant', reasoning_content: '' })
  })
})
