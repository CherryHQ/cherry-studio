// The oracle enforces the reported object-shape rule: this proves serialization/transport
// behaviour, not real Anthropic acceptance.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { setupAiPipeline } from '@test-helpers/ai'
import { generateText, tool, type UIMessage } from 'ai'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import * as z from 'zod'

import { createRetryableWrap } from '@main/ai/runtime/aiSdk/retry/createRetryableWrap'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { toModelMessages } from '../messageRules'

type WirePart = {
  type: string
  id?: string
  name?: string
  tool_use_id?: string
  input?: unknown
  text?: string
  content?: unknown
}
type WireBody = { messages: Array<{ role: string; content: WirePart[] }> }

const captures: Array<{ bytes: string; status: number }> = []
const server = createServer(async (request, response) => {
  let bytes = ''
  for await (const chunk of request) bytes += chunk.toString()
  const body: WireBody = JSON.parse(bytes)
  const parts = body.messages.flatMap((message) => message.content)
  const invalidToolInput = parts.some(
    (part) =>
      part.type === 'tool_use' && (part.input === null || typeof part.input !== 'object' || Array.isArray(part.input))
  )
  const invalidEncryptedSearchResult = parts.some(
    (part) =>
      part.type === 'web_search_tool_result' &&
      Array.isArray(part.content) &&
      part.content.some(
        (result) =>
          typeof result === 'object' &&
          result !== null &&
          'encrypted_content' in result &&
          typeof result.encrypted_content === 'string'
      )
  )
  const invalid = invalidToolInput || invalidEncryptedSearchResult
  const status = invalid ? 400 : 200
  captures.push({ bytes, status })
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(
    JSON.stringify(
      invalid
        ? {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: invalidToolInput
                ? 'tool_use.input: Input should be an object'
                : 'Invalid `encrypted_content` in `search_result` block'
            }
          }
        : {
            id: 'msg_oracle',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 }
          }
    )
  )
})
let baseURL: string

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
})

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
})

const malformed = '{"query":'
const dynamicBad = {
  type: 'dynamic-tool',
  toolName: 'lookup',
  toolCallId: 'bad',
  state: 'output-error',
  input: malformed,
  errorText: 'Invalid arguments'
} as const
const staticBad = {
  type: 'tool-lookup',
  toolCallId: 'bad',
  state: 'output-error',
  rawInput: malformed,
  errorText: 'Invalid arguments'
} as const
const good = {
  type: 'dynamic-tool',
  toolName: 'lookup',
  toolCallId: 'good',
  state: 'output-available',
  input: { query: 'hello', options: { flags: [true, false] } },
  output: { found: true }
} as const

async function replay(parts: UIMessage['parts'], includeWebSearch = false) {
  const messages = await toModelMessages([
    { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'before' }] },
    { id: 'a1', role: 'assistant', parts },
    { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'after' }] }
  ])
  const anthropic = createAnthropic({ apiKey: 'dummy-key', baseURL })
  const tools = includeWebSearch ? { webSearch: anthropic.tools.webSearch_20260209({ maxUses: 3 }) } : undefined
  const result = await generateText({
    model: anthropic('claude-sonnet-4-5'),
    messages,
    tools,
    maxRetries: 0
  })
  const capture = captures.at(-1)!
  expect(capture.status).toBe(200)
  expect(result.text).toBe('ok')
  const body: WireBody = JSON.parse(capture.bytes)
  const entries = body.messages.flatMap((message) => message.content)
  for (const part of entries.filter((part) => part.type === 'tool_use')) {
    expect(part.input).not.toBeNull()
    expect(typeof part.input).toBe('object')
    expect(Array.isArray(part.input)).toBe(false)
  }
  return entries.filter((part) => part.type === 'tool_use' || part.type === 'tool_result')
}

const successBytes =
  '[{"type":"tool_use","id":"good","name":"lookup","input":{"query":"hello","options":{"flags":[true,false]}}},{"type":"tool_result","tool_use_id":"good","content":"{\\"found\\":true}"}]'
const errorBytes =
  '[{"type":"tool_use","id":"error","name":"lookup","input":{}},{"type":"tool_result","tool_use_id":"error","content":"Lookup failed","is_error":true}]'

describe('Anthropic replay over loopback HTTP', () => {
  it('keeps both user prompts when a historical answer consists entirely of whitespace', async () => {
    await replay([{ type: 'text', text: '\n \t' }])
    const body: WireBody = JSON.parse(captures.at(-1)!.bytes)
    expect(body.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'before' },
          { type: 'text', text: 'after' }
        ]
      }
    ])
  })

  describe('streaming with an Anthropic primary', () => {
    const ai = setupAiPipeline({ wireTap: true })
    const primary = {
      modelId: 'claude-sonnet-4-5',
      endpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      adapterFamily: 'anthropic'
    }
    const first: UIMessage = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'before' }] }

    async function replayOnAnthropicRoute(parts: UIMessage['parts']) {
      ai.on({ model: primary.modelId }, { content: 'Next answer' })
      const run = await ai.stream({
        ...primary,
        messages: [
          first,
          { id: 'a1', role: 'assistant', parts },
          { id: 'u2', role: 'user', parts: [{ type: 'text', text: 'after' }] }
        ]
      })
      expect(run.error).toBeUndefined()
      expect(run.text).toBe('Next answer')
      expect(ai.wireRequests).toMatchObject([{ path: '/v1/messages' }])
      return ai.wireRequests[0].body
    }

    it('drops thinking stopped before its signature instead of sending an empty assistant turn', async () => {
      // The persisted shape of a reply stopped before `signature_delta`.
      const body = await replayOnAnthropicRoute([
        { type: 'step-start' },
        { type: 'reasoning', text: 'Let me think about X', state: 'done' }
      ])
      expect(body.messages).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'before' },
            { type: 'text', text: 'after' }
          ]
        }
      ])
    })

    it('keeps edited thinking, which lost its signature, as <think> text', async () => {
      const body = await replayOnAnthropicRoute([
        {
          type: 'reasoning',
          text: 'Corrected thought',
          state: 'done',
          providerMetadata: { cherry: { editedReasoningReplay: 'think' } }
        },
        { type: 'text', text: 'Answer' }
      ])
      expect(body.messages).toMatchObject([
        { role: 'user' },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: '<think>\nCorrected thought\n</think>' },
            { type: 'text', text: 'Answer' }
          ]
        },
        { role: 'user' }
      ])
    })

    it.each(['available', 'unavailable'])('routes an approved tool result when the fallback is %s', async (route) => {
      ai.on({ model: primary.modelId }, { content: 'Wrong route' })
      ai.on({ model: 'backup' }, { content: 'Backup answer' })
      const model = createOpenAICompatible({ name: 'fixture', baseURL: ai.baseUrl, apiKey: 'dummy-key' })('backup')
      const wrapModel = createRetryableWrap({
        primaryReplayRouteId: 'primary',
        primaryRequiresPlainReasoning: false,
        retryPolicy: { enabled: true, maxAttempts: 1, backoffEnabled: false, fallbackModelIds: [] },
        fallbacks: route === 'available' ? [async () => ({ replayRouteId: 'backup', model })] : []
      })
      const providerMetadata = {
        cherry: { replayRouteId: 'backup', replayBinding: 'opaque-state' },
        openaiCompatible: { reasoningEncryptedContent: 'encrypted-state' }
      }
      const parts: UIMessage['parts'] = [
        { type: 'reasoning', text: '', providerMetadata },
        {
          type: 'tool-lookup',
          toolCallId: 'good',
          state: 'approval-responded',
          input: {},
          approval: { id: 'approval', approved: true }
        }
      ]
      const run = await ai.stream({
        ...primary,
        wrapModel,
        tools: { lookup: tool({ inputSchema: z.object({}), execute: async () => good.output }) },
        messages: [first, { id: 'a1', role: 'assistant', parts }]
      })
      if (route === 'unavailable') {
        expect(ai.wireRequests).toHaveLength(0)
        expect(run.error).toMatchObject({ name: 'ToolContinuationRouteError' })
        return
      }
      expect(ai.wireRequests).toMatchObject([{ path: '/v1/chat/completions', body: { model: 'backup' } }])
      expect(ai.wireRequests[0].body.messages).toMatchObject([
        { role: 'user' },
        { role: 'assistant', encrypted_content: 'encrypted-state' },
        { role: 'tool', tool_call_id: 'good', content: '{"found":true}' }
      ])
      expect(run.error).toBeUndefined()
      expect(run.text).toBe('Backup answer')
    })
  })

  it('omits blank assistant text blocks and preserves the surrounding answer verbatim', async () => {
    await replay([
      { type: 'text', text: '  First paragraph.\n' },
      { type: 'text', text: '\n \t' },
      { type: 'text', text: '  Second paragraph.' }
    ])
    const body: WireBody = JSON.parse(captures.at(-1)!.bytes)
    expect(body.messages.find((message) => message.role === 'assistant')?.content).toEqual([
      { type: 'text', text: '  First paragraph.\n' },
      { type: 'text', text: '  Second paragraph.' }
    ])
  })

  it.each([
    ['static', staticBad],
    ['dynamic', dynamicBad]
  ])('replays %s malformed history with HTTP 200 and removes both poisoned wire entries', async (_label, part) => {
    const entries = await replay([{ type: 'text', text: 'kept' }, part as UIMessage['parts'][number]])
    expect(entries).toEqual([])
    expect(entries.some((entry) => entry.id === 'bad' || entry.tool_use_id === 'bad')).toBe(false)
  })

  it('keeps the valid pair in a mixed history while dropping the malformed pair', async () => {
    expect(JSON.stringify(await replay([dynamicBad, good]))).toBe(successBytes)
  })

  it('preserves the normal success call/result serialized bytes', async () => {
    expect(JSON.stringify(await replay([good]))).toBe(successBytes)
  })

  it('preserves the object-valued error call/result serialized bytes', async () => {
    expect(
      JSON.stringify(
        await replay([
          {
            ...dynamicBad,
            toolCallId: 'error',
            input: {},
            errorText: 'Lookup failed'
          }
        ])
      )
    ).toBe(errorBytes)
  })

  it('completes a follow-up without replaying opaque provider web-search results', async () => {
    const entries = await replay(
      [
        { type: 'text', text: 'Search summary.' },
        {
          type: 'tool-webSearch',
          toolCallId: 'search-1',
          state: 'output-available',
          input: { query: 'example' },
          output: [
            {
              type: 'web_search_result',
              url: 'https://example.com',
              title: 'Example',
              pageAge: null,
              encryptedContent: 'provider-issued-opaque-content'
            }
          ],
          providerExecuted: true
        }
      ],
      true
    )
    expect(entries).toEqual([])
    const body: WireBody = JSON.parse(captures.at(-1)!.bytes)
    const parts = body.messages.flatMap((message) => message.content)
    expect(parts).not.toContainEqual(expect.objectContaining({ type: 'server_tool_use', name: 'web_search' }))
    expect(parts).not.toContainEqual(expect.objectContaining({ type: 'web_search_tool_result' }))
    expect(parts).toContainEqual({
      type: 'text',
      text: 'Search summary.'
    })
  })
})
