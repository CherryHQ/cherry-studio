import { createOpenResponses } from '@ai-sdk/open-responses'
import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import { generateText, type LanguageModelMiddleware, streamText } from 'ai'
import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import {
  createDeepseekResponsesReasoningReplayPlugin,
  deepseekResponsesReasoningReplayFeature
} from '../deepseekResponsesReasoningReplay'

async function getMiddleware(providerOptionsKey?: string): Promise<LanguageModelMiddleware> {
  const plugin = createDeepseekResponsesReasoningReplayPlugin(providerOptionsKey)
  const ctx = { middlewares: [] as LanguageModelMiddleware[] }
  await plugin.configureContext?.(ctx as any)
  expect(ctx.middlewares).toHaveLength(1)
  return ctx.middlewares[0]
}

async function transform(prompt: LanguageModelV3Prompt, providerOptionsKey?: string): Promise<LanguageModelV3Prompt> {
  const middleware = await getMiddleware(providerOptionsKey)
  const result = await middleware.transformParams!({
    type: 'stream',
    params: { prompt },
    model: {} as any
  })
  return result.prompt
}

describe('deepseekResponsesReasoningReplay', () => {
  describe('transformParams', () => {
    it('tags metadata-less assistant reasoning parts for raw passback', async () => {
      const prompt: LanguageModelV3Prompt = [
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'thinking about it' },
            { type: 'text', text: 'answer' }
          ]
        }
      ]
      const result = await transform(prompt)
      const assistant = result[0]
      expect(assistant.role).toBe('assistant')
      expect(assistant.content[0]).toMatchObject({
        type: 'reasoning',
        providerOptions: { openai: { rawReasoningContent: true } }
      })
      // Non-reasoning parts untouched.
      expect(assistant.content[1]).toEqual({ type: 'text', text: 'answer' })
    })

    it('tags item-backed reasoning for raw passback but preserves encrypted reasoning', async () => {
      const prompt: LanguageModelV3Prompt = [
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'a', providerOptions: { openai: { itemId: 'rs_1' } } },
            { type: 'reasoning', text: 'b', providerOptions: { openai: { reasoningEncryptedContent: 'enc' } } }
          ]
        }
      ]
      const result = await transform(prompt)
      expect(result[0].content[0]).toEqual({
        type: 'reasoning',
        text: 'a',
        providerOptions: { openai: { itemId: 'rs_1', rawReasoningContent: true } }
      })
      expect(result[0].content[1]).toEqual({
        type: 'reasoning',
        text: 'b',
        providerOptions: { openai: { reasoningEncryptedContent: 'enc' } }
      })
    })

    it('preserves other providerOptions namespaces when tagging', async () => {
      const prompt: LanguageModelV3Prompt = [
        {
          role: 'assistant',
          content: [{ type: 'reasoning', text: 'hmm', providerOptions: { anthropic: { signature: 's' } } }]
        }
      ]
      const result = await transform(prompt)
      expect(result[0].content[0]).toMatchObject({
        providerOptions: { anthropic: { signature: 's' }, openai: { rawReasoningContent: true } }
      })
    })

    it('leaves an explicit Responses summary in summary form', async () => {
      const prompt: LanguageModelV3Prompt = [
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Only the summary', providerOptions: { openai: { rawReasoningContent: false } } }
          ]
        }
      ]
      expect(await transform(prompt)).toEqual(prompt)
    })

    it('does not touch user messages', async () => {
      const prompt: LanguageModelV3Prompt = [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
      expect(await transform(prompt)).toEqual(prompt)
    })

    it('writes rawReasoningContent under the active providerOptionsKey (e.g. azure)', async () => {
      const prompt: LanguageModelV3Prompt = [
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'azure thought' },
            {
              type: 'reasoning',
              text: 'from openai',
              providerOptions: { openai: { itemId: 'rs_1', rawReasoningContent: true } }
            }
          ]
        }
      ]
      const result = await transform(prompt, 'azure')
      expect(result[0].content[0]).toMatchObject({
        type: 'reasoning',
        providerOptions: { azure: { rawReasoningContent: true } }
      })
      expect(result[0].content[1]).toMatchObject({
        type: 'reasoning',
        providerOptions: { azure: { itemId: 'rs_1', rawReasoningContent: true } }
      })
    })
  })

  describe('applies', () => {
    it('matches cloned DeepSeek providers via presetProviderId and custom aliases', () => {
      expect(
        deepseekResponsesReasoningReplayFeature.applies?.({
          endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
          provider: { id: 'cloned-ds', presetProviderId: 'deepseek' },
          model: { id: 'cloned-ds::custom-v4', providerId: 'cloned-ds', apiModelId: 'custom-v4', name: 'Custom' },
          sdkConfig: { providerId: 'open-responses', modelId: 'custom-v4', providerOptionsKey: 'openai' }
        } as any)
      ).toBe(true)
    })
  })

  describe('@ai-sdk/open-responses reasoning_text round-trip', () => {
    it('emits rawReasoningContent and replays unstreamed output_item.done reasoning_text', async () => {
      const requests: Array<{ input: unknown[] }> = []
      const sse = [
        'data: {"type":"response.created","response":{"id":"resp_1","object":"response","created_at":1,"model":"deepseek-v4-pro","status":"in_progress","output":[]}}\n\n',
        'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"rs_1","type":"reasoning","status":"in_progress","summary":[]}}\n\n',
        'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_1","type":"reasoning","status":"completed","summary":[],"content":[{"type":"reasoning_text","text":"Hidden stream thought"}]}}\n\n',
        'data: {"type":"response.output_item.added","output_index":1,"item":{"id":"msg_1","type":"message","role":"assistant","status":"in_progress","content":[]}}\n\n',
        'data: {"type":"response.output_text.delta","item_id":"msg_1","output_index":1,"content_index":0,"delta":"Answer"}\n\n',
        'data: {"type":"response.output_item.done","output_index":1,"item":{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Answer","annotations":[]}]}}\n\n',
        'data: {"type":"response.completed","response":{"id":"resp_1","object":"response","created_at":1,"model":"deepseek-v4-pro","status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":4,"total_tokens":9}}}\n\n'
      ].join('')
      const model = createOpenResponses({
        name: 'custom-ds',
        url: 'https://example.invalid/v1/responses',
        apiKey: 'test',
        fetch: async (_url, init) => {
          const body = JSON.parse(String(init?.body))
          requests.push(body)
          if (body.stream) {
            return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
          }
          return Response.json({
            id: 'resp_2',
            object: 'response',
            created_at: 1,
            model: 'deepseek-v4-pro',
            status: 'completed',
            output: [
              {
                id: 'rs_2',
                type: 'reasoning',
                status: 'completed',
                summary: [],
                content: [{ type: 'reasoning_text', text: 'Non-stream thought' }]
              },
              {
                id: 'msg_2',
                type: 'message',
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: 'Ok', annotations: [] }]
              }
            ],
            usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 }
          })
        }
      })('deepseek-v4-pro')

      const streamed = streamText({ model, messages: [{ role: 'user', content: 'Hi' }], maxRetries: 0 })
      const streamRes = await streamed.response
      await generateText({
        model,
        messages: [{ role: 'user', content: 'Hi' }, ...streamRes.messages, { role: 'user', content: 'Next' }],
        maxRetries: 0
      })
      expect(requests[1].input).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'reasoning',
            content: [{ type: 'reasoning_text', text: 'Hidden stream thought' }]
          })
        ])
      )
    })
  })
})
