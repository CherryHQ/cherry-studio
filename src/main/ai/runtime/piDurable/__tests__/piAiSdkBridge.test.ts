import * as piAi from '@earendil-works/pi-ai'
import type { Api, AssistantMessage, AssistantMessageEvent, Context, Model } from '@earendil-works/pi-ai'
import { APICallError, asSchema, InvalidResponseDataError, type TextStreamPart, type ToolSet } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { MissingFinishReasonError } from '@main/ai/runtime/aiSdk/failureFacts'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { piContextToAiSdkRequest, pipeAiSdkFullStreamToPi } from '../piAiSdkBridge'
import type { ReplayAssistantMessage } from '../replayHistory'

function makePiModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: 'wire:model-1',
    name: 'Model 1',
    api: 'openai-completions',
    provider: 'wire',
    baseUrl: 'http://cherry-runtime.invalid',
    reasoning: true,
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 32_000,
    maxTokens: 4_096,
    ...overrides
  }
}

function zeroUsage(): AssistantMessage['usage'] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  }
}

describe('piContextToAiSdkRequest', () => {
  it('converts user text/images, sanitizes null bytes except signed text, and clones tool schemas', async () => {
    const schema = {
      type: 'object',
      properties: { script: { type: 'string', maxLength: 10_001 } }
    }
    const context: Context = {
      systemPrompt: 'Base\0Prompt',
      tools: [
        { name: 'workflow', description: 'Run', parameters: schema },
        { name: 'empty', description: 'No params', parameters: 'invalid' as unknown as object }
      ],
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hi\0there' },
            { type: 'image', data: 'QUJD', mimeType: 'image/png' }
          ],
          timestamp: 1
        },
        {
          role: 'assistant',
          api: 'google-generative-ai',
          provider: 'google',
          model: 'gemini-4',
          cherryReplayRouteId: 'route-google',
          stopReason: 'stop',
          timestamp: 2,
          usage: zeroUsage(),
          content: [{ type: 'text', text: 'kept\0raw', textSignature: 'sig-raw' }]
        } as ReplayAssistantMessage
      ]
    }

    const req = piContextToAiSdkRequest(piAi, context, {
      model: makePiModel({ api: 'google-generative-ai', provider: 'google', id: 'gemini-4' }),
      routeId: 'route-google',
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      adapter: 'google',
      providerOptionsKey: 'google',
      normalizeContext: piAi.normalizeContext
    })

    expect(req.system).toBe('BasePrompt')
    expect(req.messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hithere' },
          { type: 'image', image: 'QUJD', mediaType: 'image/png' }
        ]
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'text',
            text: 'kept\0raw',
            providerOptions: { google: { thoughtSignature: 'sig-raw' } }
          }
        ]
      }
    ])

    const workflowSchema = (await asSchema(req.tools!.workflow.inputSchema).jsonSchema) as Record<string, unknown>
    ;(workflowSchema.properties as { script: { maxLength?: number } }).script.maxLength = 1
    expect(schema.properties.script.maxLength).toBe(10_001)

    const emptySchema = await asSchema(req.tools!.empty.inputSchema).jsonSchema
    expect(emptySchema).toEqual({ type: 'object', properties: {} })
  })

  it('keeps mid-conversation system messages in place for Anthropic/Responses and hoists for others', () => {
    const raw = piAi.normalizeContext({
      systemPrompt: 'Leading',
      messages: [
        { role: 'user', content: 'step 1', timestamp: 1 },
        { role: 'system', content: 'Update instruction', timestamp: 2 },
        { role: 'user', content: 'step 2', timestamp: 3 }
      ]
    })

    const anthropicReq = piContextToAiSdkRequest(piAi, raw, {
      model: makePiModel({ api: 'anthropic-messages' }),
      routeId: 'r-anth',
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      adapter: 'anthropic',
      providerOptionsKey: 'anthropic'
    })
    expect(anthropicReq.system).toBe('Leading')
    expect(anthropicReq.messages[1]).toEqual({ role: 'system', content: 'Update instruction' })

    const chatReq = piContextToAiSdkRequest(piAi, raw, {
      model: makePiModel({ api: 'openai-completions' }),
      routeId: 'r-chat',
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      adapter: 'openai-compatible',
      providerOptionsKey: 'openaiCompatible'
    })
    expect(chatReq.system).toContain('Leading')
    expect(chatReq.system).toContain('Update instruction')
    expect(chatReq.messages.every((m) => m.role !== 'system')).toBe(true)

    const openResponsesReq = piContextToAiSdkRequest(piAi, raw, {
      model: makePiModel({ api: 'openai-responses' }),
      routeId: 'r-or',
      endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
      adapter: 'open-responses',
      providerOptionsKey: 'open-responses'
    })
    expect(openResponsesReq.messages.every((m) => m.role !== 'system')).toBe(true)
  })

  it('converts consecutive tool results into grouped AI SDK tool messages across text, error-text, and images', () => {
    const context = piAi.normalizeContext({
      messages: [
        { role: 'user', content: 'run', timestamp: 1 },
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'wire',
          model: 'm1',
          stopReason: 'toolUse',
          timestamp: 2,
          usage: zeroUsage(),
          content: [
            { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.txt' } },
            { type: 'toolCall', id: 'c2', name: 'fail', arguments: {} },
            { type: 'toolCall', id: 'c3', name: 'shot', arguments: {} }
          ]
        },
        {
          role: 'toolResult',
          toolCallId: 'c1',
          toolName: 'read',
          content: [{ type: 'text', text: 'ok\0text' }],
          isError: false,
          timestamp: 3
        },
        {
          role: 'toolResult',
          toolCallId: 'c2',
          toolName: 'fail',
          content: [{ type: 'text', text: 'boom' }],
          isError: true,
          timestamp: 4
        },
        {
          role: 'toolResult',
          toolCallId: 'c3',
          toolName: 'shot',
          content: [
            { type: 'text', text: 'caption' },
            { type: 'image', data: 'IMG', mimeType: 'image/png' }
          ],
          isError: false,
          timestamp: 5
        }
      ]
    })

    const req = piContextToAiSdkRequest(piAi, context, {
      model: makePiModel({ id: 'm1' }),
      routeId: 'r1',
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      adapter: 'openai-compatible',
      providerOptionsKey: 'openaiCompatible'
    })

    expect(req.messages).toHaveLength(3)
    expect(req.messages[2]).toEqual({
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'c1', toolName: 'read', output: { type: 'text', value: 'oktext' } },
        { type: 'tool-result', toolCallId: 'c2', toolName: 'fail', output: { type: 'error-text', value: 'boom' } },
        {
          type: 'tool-result',
          toolCallId: 'c3',
          toolName: 'shot',
          output: {
            type: 'content',
            value: [
              { type: 'text', text: 'caption' },
              { type: 'image-data', data: 'IMG', mediaType: 'image/png' }
            ]
          }
        }
      ]
    })
  })

  it('skips error/aborted assistant messages and enforces same-route vs foreign-route replay policies', () => {
    const responsesSig = JSON.stringify({
      cherryCodec: 'responses-reasoning',
      v: 1,
      itemId: 'rs_1',
      encryptedContent: 'enc_1'
    })
    const openrouterSig = JSON.stringify({
      cherryCodec: 'openrouter-reasoning',
      v: 1,
      details: [{ type: 'reasoning.text', text: 'or', signature: 'sig-or' }]
    })
    const textSigV1 = JSON.stringify({ v: 1, id: 'msg_1', phase: 'final_answer' })

    const baseMessages = piAi.normalizeContext({
      messages: [
        { role: 'user', content: 'start', timestamp: 1 },
        {
          role: 'assistant',
          api: 'anthropic-messages',
          provider: 'anth',
          model: 'anth:c',
          cherryReplayRouteId: 'route-anth',
          stopReason: 'error',
          timestamp: 2,
          usage: zeroUsage(),
          content: [{ type: 'text', text: 'failed draft' }]
        } as ReplayAssistantMessage,
        {
          role: 'assistant',
          api: 'anthropic-messages',
          provider: 'anth',
          model: 'anth:c',
          cherryReplayRouteId: 'route-anth',
          stopReason: 'toolUse',
          timestamp: 3,
          usage: zeroUsage(),
          content: [
            { type: 'thinking', thinking: 'secret', thinkingSignature: '' },
            { type: 'thinking', thinking: '', thinkingSignature: 'redacted-blob', redacted: true },
            { type: 'toolCall', id: 'c-anth', name: 't', arguments: {} }
          ]
        } as ReplayAssistantMessage,
        {
          role: 'assistant',
          api: 'google-generative-ai',
          provider: 'google',
          model: 'google:g',
          cherryReplayRouteId: 'route-google',
          stopReason: 'toolUse',
          timestamp: 4,
          usage: zeroUsage(),
          content: [
            { type: 'thinking', thinking: 'g-think', thinkingSignature: 'g-sig' },
            { type: 'toolCall', id: 'c-g', name: 't', arguments: {}, thoughtSignature: 'g-call-sig' }
          ]
        } as ReplayAssistantMessage,
        {
          role: 'assistant',
          api: 'openai-responses',
          provider: 'openai',
          model: 'openai:r',
          cherryReplayRouteId: 'route-resp',
          stopReason: 'stop',
          timestamp: 5,
          usage: zeroUsage(),
          content: [
            { type: 'thinking', thinking: 'resp-think', thinkingSignature: responsesSig },
            { type: 'text', text: 'resp-text', textSignature: textSigV1 }
          ]
        } as ReplayAssistantMessage,
        {
          role: 'assistant',
          api: 'openai-completions',
          provider: 'openrouter',
          model: 'openrouter:m',
          cherryReplayRouteId: 'route-or',
          stopReason: 'toolUse',
          timestamp: 6,
          usage: zeroUsage(),
          content: [
            { type: 'thinking', thinking: 'or-think', thinkingSignature: openrouterSig },
            { type: 'toolCall', id: 'c-or', name: 't', arguments: {}, thoughtSignature: openrouterSig }
          ]
        } as ReplayAssistantMessage,
        // Legacy history without cherryReplayRouteId (checks provider + model + api)
        {
          role: 'assistant',
          api: 'google-generative-ai',
          provider: 'google',
          model: 'google:g',
          stopReason: 'toolUse',
          timestamp: 7,
          usage: zeroUsage(),
          content: [{ type: 'toolCall', id: 'c-legacy', name: 't', arguments: {}, thoughtSignature: 'legacy-sig' }]
        }
      ]
    })

    // Sending to Anthropic drops foreign thinking (Google, Responses, OpenRouter) while keeping same-route empty + redacted sigs
    const anthReq = piContextToAiSdkRequest(piAi, baseMessages, {
      model: makePiModel({ api: 'anthropic-messages', provider: 'anth', id: 'anth:c' }),
      routeId: 'route-anth',
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      adapter: 'anthropic',
      providerOptionsKey: 'anthropic'
    })
    expect(JSON.stringify(anthReq.messages)).not.toContain('failed draft')
    expect(anthReq.messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'secret', providerOptions: { anthropic: { signature: '' } } },
        { type: 'reasoning', text: '', providerOptions: { anthropic: { redactedData: 'redacted-blob' } } },
        { type: 'tool-call', toolCallId: 'c-anth', toolName: 't', input: {} }
      ]
    })
    expect(JSON.stringify(anthReq.messages)).not.toContain('g-think')
    expect(JSON.stringify(anthReq.messages)).not.toContain('resp-think')

    // Sending to Google preserves same-route + legacy matching Google tool signature, and sets omitGeminiThoughtSignature on foreign calls
    const googleReq = piContextToAiSdkRequest(piAi, baseMessages, {
      model: makePiModel({ api: 'google-generative-ai', provider: 'google', id: 'google:g' }),
      routeId: 'route-google',
      endpointType: ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
      adapter: 'google',
      providerOptionsKey: 'google'
    })
    expect(googleReq.messages[1]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'c-anth',
          toolName: 't',
          input: {},
          providerOptions: { cherry: { omitGeminiThoughtSignature: true } }
        }
      ]
    })
    expect(googleReq.messages[2]).toEqual({
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'g-think', providerOptions: { google: { thoughtSignature: 'g-sig' } } },
        {
          type: 'tool-call',
          toolCallId: 'c-g',
          toolName: 't',
          input: {},
          providerOptions: { google: { thoughtSignature: 'g-call-sig' } }
        }
      ]
    })
    expect(googleReq.messages[5]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'c-legacy',
          toolName: 't',
          input: {},
          providerOptions: { google: { thoughtSignature: 'legacy-sig' } }
        }
      ]
    })

    // OpenAI Responses & OpenRouter round-trip
    const respReq = piContextToAiSdkRequest(piAi, baseMessages, {
      model: makePiModel({ api: 'openai-responses', provider: 'openai', id: 'openai:r' }),
      routeId: 'route-resp',
      endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES,
      adapter: 'openai',
      providerOptionsKey: 'openai'
    })
    expect(respReq.messages[3]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'reasoning',
          text: 'resp-think',
          providerOptions: { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'enc_1' } }
        },
        {
          type: 'text',
          text: 'resp-text',
          providerOptions: { openai: { itemId: 'msg_1', phase: 'final_answer' } }
        }
      ]
    })

    const orReq = piContextToAiSdkRequest(piAi, baseMessages, {
      model: makePiModel({ api: 'openai-completions', provider: 'openrouter', id: 'openrouter:m' }),
      routeId: 'route-or',
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      adapter: 'openrouter',
      providerOptionsKey: 'openrouter'
    })
    expect(orReq.messages[4]).toEqual({
      role: 'assistant',
      content: [
        {
          type: 'reasoning',
          text: 'or-think',
          providerOptions: {
            openrouter: { reasoning_details: [{ type: 'reasoning.text', text: 'or', signature: 'sig-or' }] }
          }
        },
        {
          type: 'tool-call',
          toolCallId: 'c-or',
          toolName: 't',
          input: {},
          providerOptions: {
            openrouter: { reasoning_details: [{ type: 'reasoning.text', text: 'or', signature: 'sig-or' }] }
          }
        }
      ]
    })
  })
})

describe('pipeAiSdkFullStreamToPi', () => {
  it('streams reasoning signatures, incremental tool deltas, usage breakdown, and start-before-updates', async () => {
    const parts: TextStreamPart<ToolSet>[] = [
      { type: 'reasoning-start', id: 'r1' },
      { type: 'reasoning-delta', id: 'r1', text: 'step ' },
      { type: 'reasoning-delta', id: 'r1', text: '', providerMetadata: { anthropic: { signature: '' } } },
      { type: 'reasoning-end', id: 'r1', providerMetadata: { anthropic: { signature: 'sig-final' } } },
      {
        type: 'tool-input-start',
        id: 'tc1',
        toolName: 'read',
        providerMetadata: { google: { thoughtSignature: 'ts1' } }
      },
      { type: 'tool-input-delta', id: 'tc1', delta: '{"path":' },
      { type: 'tool-input-delta', id: 'tc1', delta: '"a.txt"}' },
      { type: 'tool-input-end', id: 'tc1' },
      {
        type: 'tool-call',
        toolCallId: 'tc1',
        toolName: 'read',
        input: { path: 'a.txt' },
        providerMetadata: { google: { thoughtSignature: 'ts2' } }
      },
      {
        type: 'tool-call',
        toolCallId: 'tc2',
        toolName: 'direct',
        input: { n: 1 }
      },
      { type: 'text-start', id: 't1', providerMetadata: { openai: { itemId: 'msg_9', phase: 'commentary' } } },
      { type: 'text-delta', id: 't1', text: 'hello' },
      { type: 'text-end', id: 't1' },
      {
        type: 'finish-step',
        response: { id: 'resp_1', timestamp: new Date(), modelId: 'upstream-model' },
        usage: {
          inputTokens: 100,
          outputTokens: 30,
          totalTokens: 130,
          inputTokenDetails: { noCacheTokens: 40, cacheReadTokens: 50, cacheWriteTokens: 10 },
          outputTokenDetails: { textTokens: 18, reasoningTokens: 12 }
        },
        finishReason: 'tool-calls',
        rawFinishReason: 'tool_use',
        providerMetadata: undefined
      },
      {
        type: 'finish',
        finishReason: 'tool-calls',
        rawFinishReason: 'tool_use',
        totalUsage: {
          inputTokens: 100,
          outputTokens: 30,
          totalTokens: 130,
          inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
          outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined }
        }
      }
    ]

    const stream = piAi.createAssistantMessageEventStream()
    const events: AssistantMessageEvent[] = []
    const pipePromise = pipeAiSdkFullStreamToPi(
      piAi,
      (async function* () {
        yield* parts
      })(),
      stream,
      {
        model: makePiModel({ api: 'anthropic-messages' }),
        routeId: 'route-1',
        requiresPlainToolReasoning: true,
        providerOptionsKey: 'anthropic'
      }
    )
    for await (const event of stream) events.push(event)
    const finalMessage = (await pipePromise) as ReplayAssistantMessage

    expect(events[0].type).toBe('start')
    expect(events.map((e) => e.type)).toEqual([
      'start',
      'thinking_start',
      'thinking_delta',
      'thinking_end',
      'toolcall_start',
      'toolcall_delta',
      'toolcall_delta',
      'toolcall_end',
      'toolcall_start',
      'toolcall_end',
      'text_start',
      'text_delta',
      'text_end',
      'done'
    ])

    expect(finalMessage.cherryReplayRouteId).toBe('route-1')
    expect(finalMessage.cherryRequiresToolReasoning).toBe(true)
    expect(finalMessage.responseId).toBe('resp_1')
    expect(finalMessage.responseModel).toBe('upstream-model')
    expect(finalMessage.stopReason).toBe('toolUse')
    expect(finalMessage.usage).toMatchObject({
      input: 40,
      cacheRead: 50,
      cacheWrite: 10,
      output: 30,
      reasoning: 12,
      totalTokens: 130
    })
    expect(finalMessage.content).toEqual([
      { type: 'thinking', thinking: 'step ', thinkingSignature: 'sig-final' },
      { type: 'toolCall', id: 'tc1', name: 'read', arguments: { path: 'a.txt' }, thoughtSignature: 'ts2' },
      { type: 'toolCall', id: 'tc2', name: 'direct', arguments: { n: 1 } },
      { type: 'text', text: 'hello', textSignature: JSON.stringify({ v: 1, id: 'msg_9', phase: 'commentary' }) }
    ])
  })

  it('captures malformed tool call JSON into argumentsError', async () => {
    const parts: TextStreamPart<ToolSet>[] = [
      { type: 'tool-input-start', id: 'bad', toolName: 'read' },
      { type: 'tool-input-delta', id: 'bad', delta: '{"path": "/tmp/a"' },
      {
        type: 'tool-call',
        toolCallId: 'bad',
        toolName: 'read',
        input: '{"path": "/tmp/a"',
        invalid: true,
        error: new Error('malformed json')
      } as unknown as TextStreamPart<ToolSet>,
      {
        type: 'finish',
        finishReason: 'tool-calls',
        rawFinishReason: 'tool_calls',
        totalUsage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
          inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
          outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined }
        }
      }
    ]
    const stream = piAi.createAssistantMessageEventStream()
    const resultPromise = pipeAiSdkFullStreamToPi(
      piAi,
      (async function* () {
        yield* parts
      })(),
      stream,
      {
        model: makePiModel(),
        routeId: 'r',
        requiresPlainToolReasoning: false,
        providerOptionsKey: 'openaiCompatible'
      }
    )
    const msg = await resultPromise
    expect(msg.content[0]).toMatchObject({
      type: 'toolCall',
      id: 'bad',
      name: 'read',
      arguments: {},
      argumentsError: expect.stringContaining('JSON')
    })
  })

  it('never emits start on pre-stream errors, classifies recoverable transport failures, and preserves abort reason', async () => {
    const stream = piAi.createAssistantMessageEventStream()
    const events: AssistantMessageEvent[] = []
    const onTransportFailure = vi.fn()
    const onErrorBeforeEnd = vi.fn()
    const missingFinish = new MissingFinishReasonError(
      new InvalidResponseDataError({ message: 'Response stream ended without a finish reason.', data: undefined }),
      'wire',
      'm'
    )

    const p = pipeAiSdkFullStreamToPi(
      piAi,
      {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw missingFinish
          }
        })
      },
      stream,
      {
        model: makePiModel(),
        routeId: 'r',
        requiresPlainToolReasoning: false,
        providerOptionsKey: 'openaiCompatible',
        onTransportFailure,
        onErrorBeforeEnd
      }
    )
    for await (const e of stream) events.push(e)
    const errMsg = await p
    expect(events.map((e) => e.type)).toEqual(['error'])
    expect(errMsg.stopReason).toBe('error')
    expect(onTransportFailure).toHaveBeenCalledWith('interrupted', errMsg)
    expect(onErrorBeforeEnd).toHaveBeenCalledWith(errMsg)

    // Non-recoverable API 401 should not trigger onTransportFailure
    const onApiFailure = vi.fn()
    const s2 = piAi.createAssistantMessageEventStream()
    await pipeAiSdkFullStreamToPi(
      piAi,
      (async function* () {
        yield {
          type: 'error',
          error: new APICallError({ message: 'Unauthorized', url: 'https://x', requestBodyValues: {}, statusCode: 401 })
        }
      })(),
      s2,
      {
        model: makePiModel(),
        routeId: 'r',
        requiresPlainToolReasoning: false,
        providerOptionsKey: 'openaiCompatible',
        onTransportFailure: onApiFailure
      }
    )
    expect(onApiFailure).not.toHaveBeenCalled()

    // Abort sets stopReason = 'aborted'
    const controller = new AbortController()
    const s3 = piAi.createAssistantMessageEventStream()
    controller.abort(new DOMException('Stopped', 'AbortError'))
    const abortedMsg = await pipeAiSdkFullStreamToPi(
      piAi,
      (async function* () {
        yield { type: 'abort' }
      })(),
      s3,
      {
        model: makePiModel(),
        routeId: 'r',
        requiresPlainToolReasoning: false,
        providerOptionsKey: 'openaiCompatible',
        signal: controller.signal
      }
    )
    expect(abortedMsg.stopReason).toBe('aborted')
  })

  it('routes content-filter finish reason through Pi error path even when a tool call was streamed', async () => {
    const stream = piAi.createAssistantMessageEventStream()
    const parts: TextStreamPart<ToolSet>[] = [
      { type: 'text-start', id: 'txt-1' },
      { type: 'text-delta', id: 'txt-1', text: 'partial text' },
      { type: 'text-end', id: 'txt-1' },
      { type: 'tool-input-start', id: 'call-1', toolName: 'read' },
      { type: 'tool-input-delta', id: 'call-1', delta: '{"path":"a.txt"}' },
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'read', input: { path: 'a.txt' } },
      {
        type: 'finish-step',
        finishReason: 'content-filter',
        rawFinishReason: 'content_filter',
        response: { id: 'resp-cf', timestamp: new Date(), modelId: 'gpt-4o' },
        usage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          outputTokenDetails: { reasoningTokens: 0, textTokens: 5 }
        },
        providerMetadata: undefined
      },
      {
        type: 'finish',
        finishReason: 'content-filter',
        rawFinishReason: 'content_filter',
        totalUsage: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
          outputTokenDetails: { reasoningTokens: 0, textTokens: 5 }
        }
      }
    ]

    const events: AssistantMessageEvent[] = []
    const resultPromise = pipeAiSdkFullStreamToPi(
      piAi,
      (async function* () {
        for (const p of parts) yield p
      })(),
      stream,
      {
        model: makePiModel(),
        routeId: 'r',
        requiresPlainToolReasoning: false,
        providerOptionsKey: 'openai'
      }
    )
    for await (const e of stream) events.push(e)
    const msg = await resultPromise

    expect(events.map((e) => e.type)).not.toContain('done')
    expect(events.at(-1)).toMatchObject({ type: 'error', reason: 'error' })
    expect(msg.stopReason).toBe('error')
    expect(msg.rawStopReason).toBe('content_filter')
    expect(msg.errorMessage).toContain('content_filter')
  })
})
