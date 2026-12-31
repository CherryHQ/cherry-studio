import { createOpenAI } from '@ai-sdk/openai'
import { generateText, readUIMessageStream, stepCountIs, streamText, tool, wrapLanguageModel } from 'ai'
import { expect, it } from 'vitest'
import * as z from 'zod'

import type { AiRequestContext } from '@cherrystudio/model-runtime/runtime'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeModel } from '../../../../../__tests__/fixtures'
import { toModelMessages } from '../../../../../messages/messageRules'
import type { RequestScope } from '../../scope'
import { INTERNAL_FEATURES } from '../internalFeatures'

const functionCall = (id: string, key: string) => ({
  type: 'function_call',
  id: `fc_${id}`,
  call_id: id,
  name: 'lookup',
  arguments: JSON.stringify({ key }),
  status: 'completed'
})

const assistantItem = (id: string, text: string) => ({
  type: 'message',
  id,
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }]
})

const narration = assistantItem('msg_progress', 'I will check both entries.')
const firstCall = functionCall('call_a', 'A')
const secondCall = functionCall('call_b', 'B')
const answer = assistantItem('msg_reply', 'Both entries checked.')

type ResponsesItem = { type?: string; role?: string; call_id?: string; output?: string }

function response(model: string, call: number, output: object[]) {
  return {
    id: `resp_${call}`,
    created_at: 1,
    model,
    status: 'completed',
    output,
    usage: { input_tokens: 3, output_tokens: 4 }
  }
}

function events(item: typeof firstCall | typeof narration, outputIndex: number) {
  return [
    {
      type: 'response.output_item.added',
      output_index: outputIndex,
      item: item.type === 'function_call' ? { ...item, arguments: '' } : { ...item, content: [] }
    },
    ...('arguments' in item
      ? [
          {
            type: 'response.function_call_arguments.delta',
            output_index: outputIndex,
            item_id: item.id,
            delta: item.arguments
          }
        ]
      : [
          {
            type: 'response.output_text.delta',
            output_index: outputIndex,
            item_id: item.id,
            content_index: 0,
            delta: item.content[0].text
          }
        ]),
    { type: 'response.output_item.done', output_index: outputIndex, item }
  ]
}

it.each([
  ['deepseek-v4-pro', ['message', 'function_call', 'function_call', 'function_call_output', 'function_call_output']],
  ['gpt-5', ['function_call', 'message', 'function_call', 'function_call_output', 'function_call_output']]
])(
  'serializes same-step narration and parallel results on %s during execution and history replay',
  async (modelId, order) => {
    const requests: ResponsesItem[][] = []
    const model = createOpenAI({
      apiKey: 'test-key',
      baseURL: 'https://fixture.invalid/v1',
      fetch: async (_input, init) => {
        const body = JSON.parse(String(init?.body))
        requests.push(body.input)
        const items = requests.length === 1 ? [firstCall, narration, secondCall] : [answer]
        const reply = response(modelId, requests.length, items)
        if (!body.stream) return Response.json(reply)
        const output = [...items.flatMap(events), { type: 'response.completed', response: reply }]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join('')
        return new Response(output, { headers: { 'content-type': 'text/event-stream' } })
      }
    }).responses(modelId)
    const scope = {
      endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
      model: makeModel({ apiModelId: modelId }),
      sdkConfig: { providerId: 'openai', modelId }
    } as RequestScope
    const context = { middlewares: [] } as unknown as AiRequestContext
    const feature = INTERNAL_FEATURES.find(({ name }) => name === 'deepseek-responses-tool-order')
    if (feature?.applies?.(scope)) {
      for (const plugin of feature.contributeModelAdapters?.(scope) ?? []) {
        await plugin.configureContext?.(context)
      }
    }
    const wrapped = wrapLanguageModel({ model, middleware: context.middlewares ?? [] })
    const providerOptions = { openai: { store: false } }
    const stream = streamText({
      model: wrapped,
      prompt: 'Check both entries.',
      tools: {
        lookup: tool({
          inputSchema: z.object({ key: z.string() }),
          execute: async ({ key }) => `Result ${key}`
        })
      },
      providerOptions,
      stopWhen: stepCountIs(2),
      maxRetries: 0
    })
    let saved
    for await (const message of readUIMessageStream({ stream: stream.toUIMessageStream(), terminateOnError: true })) {
      saved = message
    }
    expect(saved).toBeDefined()
    const messages = await toModelMessages([
      { id: 'first', role: 'user', parts: [{ type: 'text', text: 'Check both entries.' }] },
      saved!,
      { id: 'follow-up', role: 'user', parts: [{ type: 'text', text: 'Continue.' }] }
    ])
    await generateText({ model: wrapped, messages, providerOptions, maxRetries: 0 })

    expect(requests).toHaveLength(3)
    for (const request of requests.slice(1)) {
      const originalStep = request.slice(1, 6)
      expect(originalStep.map((item) => item.type)).toEqual(order)
      expect(originalStep.filter((item) => item.type === 'function_call').map((item) => item.call_id)).toEqual([
        'call_a',
        'call_b'
      ])
      expect(originalStep.filter((item) => item.type === 'function_call_output')).toMatchObject([
        { call_id: 'call_a', output: 'Result A' },
        { call_id: 'call_b', output: 'Result B' }
      ])
    }
  }
)
