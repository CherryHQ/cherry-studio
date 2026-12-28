import type { LanguageModelV3, LanguageModelV3CallOptions, LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { describe, expect, it, vi } from 'vitest'

import { AIHUBMIX_PROVIDER_NAME, createAihubmix } from '../aihubmix/aihubmixProvider'
import { createDmxapiProvider, DMXAPI_PROVIDER_NAME } from '../dmxapi/dmxapiProvider'
import { createNewApi, NEWAPI_PROVIDER_NAME } from '../newapiProvider'

const geminiParallelResponse = {
  candidates: [
    {
      content: {
        role: 'model',
        parts: [
          { functionCall: { name: 'get_weather', args: { city: 'Tokyo' } } },
          { functionCall: { name: 'get_time', args: { tz: 'Asia/Tokyo' } } }
        ]
      },
      finishReason: 'STOP'
    }
  ],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 12, totalTokenCount: 22 }
}

const promptOptions: LanguageModelV3CallOptions = {
  prompt: [{ role: 'user', content: [{ type: 'text', text: 'Check weather and time in Tokyo' }] }],
  tools: [
    {
      type: 'function',
      name: 'get_weather',
      inputSchema: { type: 'object', properties: { city: { type: 'string' } } }
    },
    {
      type: 'function',
      name: 'get_time',
      inputSchema: { type: 'object', properties: { tz: { type: 'string' } } }
    }
  ]
}

interface GatewayCase {
  name: string
  prefix: string
  createModel: (fetch: typeof globalThis.fetch) => LanguageModelV3
}

const GATEWAY_CASES: GatewayCase[] = [
  {
    name: 'aihubmix',
    prefix: AIHUBMIX_PROVIDER_NAME,
    createModel: (fetch) => createAihubmix({ apiKey: 'test-key', fetch })('gemini-2.5-pro')
  },
  {
    name: 'dmxapi',
    prefix: DMXAPI_PROVIDER_NAME,
    createModel: (fetch) =>
      createDmxapiProvider({ apiKey: 'test-key', baseURL: 'https://www.dmxapi.cn', fetch })('gemini-2.5-pro')
  },
  {
    name: 'newapi',
    prefix: NEWAPI_PROVIDER_NAME,
    createModel: (fetch) =>
      createNewApi({
        apiKey: 'test-key',
        baseURL: 'https://newapi.example.com/v1beta',
        endpointType: 'gemini',
        fetch
      })('gemini-2.5-pro')
  }
]

describe('Multi-model gateway Gemini parallel toolCallId generation', () => {
  for (const gateway of GATEWAY_CASES) {
    it(`${gateway.name}: assigns distinct toolCallIds to parallel functionCall parts in doGenerate`, async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_734_000_000_000)
      try {
        const fetch: typeof globalThis.fetch = async () =>
          new Response(JSON.stringify(geminiParallelResponse), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        const result = await gateway.createModel(fetch).doGenerate(promptOptions)

        const toolCalls = result.content.filter((part) => part.type === 'tool-call')
        expect(toolCalls).toHaveLength(2)
        expect(toolCalls.map((call) => call.toolName)).toEqual(['get_weather', 'get_time'])
        const ids = toolCalls.map((call) => call.toolCallId)
        expect(new Set(ids).size).toBe(2)
        for (const id of ids) {
          expect(id).toMatch(new RegExp(`^${gateway.prefix}-[A-Za-z0-9]+$`))
        }
      } finally {
        nowSpy.mockRestore()
      }
    })

    it(`${gateway.name}: assigns distinct toolCallIds to parallel functionCall parts in doStream`, async () => {
      const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_734_000_000_000)
      try {
        const ssePayload = `data: ${JSON.stringify(geminiParallelResponse)}\n\n`
        const fetch: typeof globalThis.fetch = async () =>
          new Response(ssePayload, {
            status: 200,
            headers: { 'content-type': 'text/event-stream' }
          })
        const { stream } = await gateway.createModel(fetch).doStream(promptOptions)

        const parts: LanguageModelV3StreamPart[] = []
        const reader = stream.getReader()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          parts.push(value)
        }

        const toolCalls = parts.filter((part) => part.type === 'tool-call')
        expect(toolCalls).toHaveLength(2)
        expect(toolCalls.map((call) => call.toolName)).toEqual(['get_weather', 'get_time'])
        const ids = toolCalls.map((call) => call.toolCallId)
        expect(new Set(ids).size).toBe(2)
        for (const id of ids) {
          expect(id).toMatch(new RegExp(`^${gateway.prefix}-[A-Za-z0-9]+$`))
        }
      } finally {
        nowSpy.mockRestore()
      }
    })
  }
})
