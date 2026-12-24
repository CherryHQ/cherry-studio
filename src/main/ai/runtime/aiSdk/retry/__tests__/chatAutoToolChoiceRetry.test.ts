import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { streamText, jsonSchema, tool } from 'ai'
import { describe, expect, it } from 'vitest'

import { buildGenUiGuidance } from '@main/services/plugins/builtin/genUi/plugin'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'

import { createRetryableWrap } from '../createRetryableWrap'

const rejection = '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set'
const guidance = buildGenUiGuidance('`render_ui`')
const tools = ['automation_repl', 'automation_repl_reset', 'fs_read', 'render_ui'].map((name) => ({
  type: 'function' as const,
  name,
  inputSchema: { type: 'object' as const }
}))
const prompt: LanguageModelV3CallOptions['prompt'] = [
  { role: 'system', content: guidance },
  { role: 'user', content: [{ type: 'text', text: 'Hello' }] }
]

function endpoint(
  message = rejection,
  hasPersistedOutputs?: () => boolean,
  model: Pick<Model, 'customParameters'> = {}
) {
  const bodies: Record<string, unknown>[] = []
  const provider = createOpenAICompatible({
    name: 'local',
    baseURL: 'https://local.test/v1',
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      if (body.tools) return Response.json({ error: { message } }, { status: 400 })
      if (body.stream) {
        return new Response(
          'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } }
        )
      }
      return Response.json({
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }]
      })
    }
  })
  const wrap = createRetryableWrap({
    fallbacks: [],
    retryPolicy: { enabled: false, maxAttempts: 3, backoffEnabled: false, fallbackModelIds: [] },
    requestRepairRetries: 3,
    primaryToolChoice: { endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, model },
    hasPersistedOutputs
  })!
  return { bodies, model: wrap(provider.chatModel('qwen3-8b-awq')) }
}

describe('Chat Completions auto tool choice repair', () => {
  it('streams text without the rejected tools or Inline UI guidance', async () => {
    const { model, bodies } = endpoint()
    const result = streamText({
      model,
      system: guidance,
      prompt: 'Hello',
      tools: Object.fromEntries(
        tools.map(({ name, inputSchema }) => [name, tool({ inputSchema: jsonSchema(inputSchema) })])
      ),
      maxRetries: 0,
      onError: () => {}
    })
    expect(await result.text).toBe('OK')
    expect(bodies).toHaveLength(2)
    expect(bodies[0].tools).toHaveLength(4)
    expect(bodies[1]).not.toHaveProperty('tools')
    expect(bodies[1]).not.toHaveProperty('tool_choice')
    expect(bodies[1].messages).toEqual([{ role: 'user', content: 'Hello' }])
  })

  it.each(['', 'Keep this.'])('removes only generated guidance and retains user content (%s)', async (prefix) => {
    const { model, bodies } = endpoint()
    const system = [prefix, guidance].filter(Boolean).join('\n\n')
    const result = await model.doGenerate({ tools, prompt: [{ role: 'system', content: system }, ...prompt.slice(1)] })
    expect(result.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'OK' }))
    expect(bodies).toHaveLength(2)
    expect(bodies[0].tools).toHaveLength(4)
    expect(bodies[0]).not.toHaveProperty('tool_choice')
    expect(bodies[1]).not.toHaveProperty('tools')
    expect(bodies[1]).not.toHaveProperty('tool_choice')
    expect(bodies[1].messages).toEqual([
      ...(prefix ? [{ role: 'system', content: prefix }] : []),
      { role: 'user', content: 'Hello' }
    ])
  })

  it.each([{ attached: tools }, { attached: tools.filter(({ name }) => name === 'fs_read') }])(
    'preserves fs_read for a compacted user summary (tool count $attached.length)',
    async ({ attached }) => {
      const { model, bodies } = endpoint(rejection, () => true)
      const text =
        '[Tool output archived from this conversation remains readable in full via the fs_read tool at: /abs/blob]'
      await expect(
        model.doGenerate({ tools: attached, prompt: [{ role: 'user', content: [{ type: 'text', text }] }] })
      ).rejects.toMatchObject({ statusCode: 400, message: rejection })
      expect(bodies).toHaveLength(1)
      expect(bodies[0].tools).toHaveLength(attached.length)
    }
  )

  it.each<[string, Partial<LanguageModelV3CallOptions>, string?]>([
    ['explicit search', { tools: [...tools, { ...tools[0], name: 'web_search' }] }],
    ['explicit choice', { toolChoice: { type: 'auto' } }],
    [
      'tool result',
      {
        prompt: [
          ...prompt,
          {
            role: 'tool',
            content: [
              { type: 'tool-result', toolCallId: '1', toolName: 'fs_read', output: { type: 'text', value: 'OK' } }
            ]
          }
        ]
      }
    ],
    [
      'prior call',
      {
        prompt: [
          ...prompt,
          { role: 'assistant', content: [{ type: 'tool-call', toolCallId: '1', toolName: 'fs_read', input: {} }] }
        ]
      }
    ],
    ['unrelated 400', {}, 'auto tool choice requires --enable-auto-tool-choice']
  ])('does not silently retry %s', async (_case, overrides, message) => {
    const { model, bodies } = endpoint(message)
    await expect(model.doGenerate({ tools, prompt, ...overrides })).rejects.toThrow(message ?? rejection)
    expect(bodies).toHaveLength(1)
  })

  it('repairs when a custom tool_choice placeholder never reaches the server', async () => {
    const { model, bodies } = endpoint(rejection, undefined, {
      customParameters: [{ name: 'tool_choice', type: 'json', value: 'undefined' }]
    })
    const result = await model.doGenerate({ tools, prompt })
    expect(result.content).toContainEqual(expect.objectContaining({ type: 'text', text: 'OK' }))
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).not.toHaveProperty('tools')
    expect(bodies[1]).not.toHaveProperty('tool_choice')
  })
})
