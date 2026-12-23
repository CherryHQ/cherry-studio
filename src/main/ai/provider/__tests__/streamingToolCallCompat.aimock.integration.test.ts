import { createRequire } from 'node:module'

import { createGroq } from '@ai-sdk/groq'
import { createMistral } from '@ai-sdk/mistral'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3 } from '@ai-sdk/provider'
import { createXai } from '@ai-sdk/xai'
import { LLMock } from '@copilotkit/aimock'
import { createOpenRouter } from '@openrouter/ai-sdk-provider'
import { readUIMessageStream, stepCountIs, streamText, tool, type UIMessage } from 'ai'
import { createOllama } from 'ollama-ai-provider-v2'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as z from 'zod'

import { toModelMessages } from '@main/ai/messages/messageRules'
import { serializeError } from '@main/ai/utils/serializeError'
import { OpenAiMessageConverter } from '@main/features/apiGateway/adapters/converters/OpenAiMessageConverter'
import { buildStreamErrorFrame, objectGatewayError } from '@main/features/apiGateway/errors'

const aiCoreRequire = createRequire(new URL('../../../../../packages/aiCore/package.json', import.meta.url))
const { createDeepSeek } = aiCoreRequire('@ai-sdk/deepseek') as {
  createDeepSeek: (options: { baseURL: string; apiKey: string }) => (modelId: string) => LanguageModelV3
}

function chatChunk(delta: Record<string, unknown>, finishReason: string | null = null): Record<string, unknown> {
  return {
    id: 'chatcmpl-aimock-12397',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'aimock-test',
    choices: [{ index: 0, delta, finish_reason: finishReason }]
  }
}

function issue12397ToolEvents(): Record<string, unknown>[] {
  return [
    // 1) Initial skeleton with id/type/empty arguments and missing function.name
    chatChunk({
      role: 'assistant',
      tool_calls: [{ index: 1, id: 'call_skeleton_1', type: 'function', function: { arguments: '' } }]
    }),
    // 2) Provider switches wire id (`call_...` -> `fc_...`) when function.name arrives
    chatChunk({
      tool_calls: [{ index: 1, id: 'fc_real_1', function: { name: 'run_shell', arguments: '{"' } }]
    }),
    // 3) Cumulative arguments prefix that must be deduplicated
    chatChunk({
      tool_calls: [{ index: 1, id: 'fc_real_1', function: { name: 'run_shell', arguments: '{"timeout' } }]
    }),
    chatChunk({
      tool_calls: [
        {
          index: 1,
          id: 'fc_real_1',
          function: { name: 'run_shell', arguments: '{"timeout":60000,"cmd":"echo ok"}' }
        }
      ]
    }),
    // 4) Trailing empty ghost skeleton on a different index (must not fail or block flushing index 1)
    chatChunk({
      tool_calls: [{ index: 2, id: 'call_ghost', type: 'function', function: { name: '', arguments: '' } }]
    }),
    chatChunk({}, 'tool_calls')
  ]
}

interface ProviderTarget {
  name: string
  slug: string
  createModel: (baseUrl: string, modelId: string) => LanguageModelV3
}

const chatCompletionsTargets: ProviderTarget[] = [
  {
    name: '@ai-sdk/openai-compatible',
    slug: 'openai-compatible',
    createModel: (baseUrl, modelId) =>
      createOpenAICompatible({ name: 'custom-gateway', baseURL: `${baseUrl}/v1`, apiKey: 'aimock' }).chatModel(modelId)
  },
  {
    name: '@ai-sdk/deepseek',
    slug: 'deepseek',
    createModel: (baseUrl, modelId) => createDeepSeek({ baseURL: `${baseUrl}/v1`, apiKey: 'aimock' })(modelId)
  },
  {
    name: '@openrouter/ai-sdk-provider',
    slug: 'openrouter',
    createModel: (baseUrl, modelId) =>
      createOpenRouter({ baseURL: `${baseUrl}/api/v1`, apiKey: 'aimock' }).chat(modelId)
  },
  {
    name: '@ai-sdk/openai (chat)',
    slug: 'openai-chat',
    createModel: (baseUrl, modelId) => createOpenAI({ baseURL: `${baseUrl}/v1`, apiKey: 'aimock' }).chat(modelId)
  },
  {
    name: '@ai-sdk/groq',
    slug: 'groq',
    createModel: (baseUrl, modelId) => createGroq({ baseURL: `${baseUrl}/v1`, apiKey: 'aimock' })(modelId)
  },
  {
    name: '@ai-sdk/xai (chat)',
    slug: 'xai-chat',
    createModel: (baseUrl, modelId) => createXai({ baseURL: `${baseUrl}/v1`, apiKey: 'aimock' }).chat(modelId)
  },
  {
    name: '@ai-sdk/mistral',
    slug: 'mistral',
    createModel: (baseUrl, modelId) => createMistral({ baseURL: `${baseUrl}/v1`, apiKey: 'aimock' })(modelId)
  }
]

describe('streaming tool_calls end-to-end integration (@copilotkit/aimock)', () => {
  let mock: LLMock

  beforeEach(async () => {
    mock = new LLMock({
      port: 0,
      host: '127.0.0.1',
      strict: true,
      enableMisbehavior: true,
      logLevel: 'silent'
    })
    await mock.start()
  })

  afterEach(async () => {
    await mock.stop()
  })

  it.each(chatCompletionsTargets)(
    'completes a live multi-turn tool call loop for issue #12397 wire quirks ($name)',
    async (target) => {
      const modelId = `issue12397-${target.slug}`
      mock.on(
        { model: modelId, hasToolResult: false },
        { raw: { wire: 'openai-chat', events: issue12397ToolEvents() } }
      )
      mock.on({ model: modelId, hasToolResult: true }, { content: 'Command succeeded: ok' })

      const executions: Array<{ timeout: number; cmd: string }> = []
      const result = streamText({
        model: target.createModel(mock.url, modelId),
        prompt: 'Run echo ok with a 60s timeout',
        maxRetries: 0,
        stopWhen: stepCountIs(3),
        tools: {
          run_shell: tool({
            description: 'Run a shell command',
            inputSchema: z.object({ timeout: z.number(), cmd: z.string() }),
            execute: async (args) => {
              executions.push(args)
              return { exitCode: 0, stdout: 'ok' }
            }
          })
        }
      })

      const finalText = await result.text
      expect(finalText).toBe('Command succeeded: ok')
      expect(executions).toEqual([{ timeout: 60_000, cmd: 'echo ok' }])

      const requests = mock.getRequests()
      expect(requests).toHaveLength(2)

      // Verify turn 2 replays the single stable tool call & matching tool result without ghost calls.
      const secondTurnBody = requests[1].body as {
        messages: Array<{
          role: string
          tool_call_id?: string
          tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>
        }>
      }
      const secondTurnMessages = secondTurnBody.messages
      const assistantWithTool = secondTurnMessages.find((msg) => msg.role === 'assistant' && msg.tool_calls?.length)
      const toolResult = secondTurnMessages.find((msg) => msg.role === 'tool')
      expect(assistantWithTool?.tool_calls).toHaveLength(1)
      expect(assistantWithTool?.tool_calls?.[0]).toMatchObject({
        id: 'call_skeleton_1',
        function: { name: 'run_shell' }
      })
      expect(JSON.parse(assistantWithTool!.tool_calls![0].function.arguments)).toEqual({
        timeout: 60_000,
        cmd: 'echo ok'
      })
      expect(toolResult?.tool_call_id).toBe('call_skeleton_1')
    }
  )

  it('preserves synthesized toolCallId and late function.name across UIMessage -> toModelMessages -> next HTTP turn', async () => {
    const modelId = 'ui-roundtrip-model'
    mock.on(
      { model: modelId, userMessage: 'Look up cherry' },
      {
        raw: {
          wire: 'openai-chat',
          events: [
            chatChunk({ tool_calls: [{ index: 0, function: null }] }),
            chatChunk({ tool_calls: [{ index: 0, function: { name: '   ', arguments: '{"q":' } }] }),
            chatChunk({ tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '"cherry"}' } }] }),
            chatChunk({}, 'tool_calls')
          ]
        }
      }
    )
    mock.on({ model: modelId, userMessage: 'Summarize the result' }, { content: 'Found cherry docs' })

    const model = createOpenAICompatible({
      name: 'custom-gateway',
      baseURL: `${mock.url}/v1`,
      apiKey: 'aimock'
    }).chatModel(modelId)

    const tools = {
      lookup: tool({
        description: 'Look up a topic',
        inputSchema: z.object({ q: z.string() }),
        execute: async ({ q }) => ({ match: q })
      })
    }

    const turn1 = streamText({
      model,
      prompt: 'Look up cherry',
      maxRetries: 0,
      tools
    })
    let persistedAssistant: UIMessage | undefined
    for await (const current of readUIMessageStream({ stream: turn1.toUIMessageStream() })) {
      persistedAssistant = current
    }
    expect(persistedAssistant).toBeDefined()
    expect(persistedAssistant!.parts.map((part) => part.type)).not.toContain('tool-')

    const replayHistory = await toModelMessages(
      [
        { id: 'u-1', role: 'user', parts: [{ type: 'text', text: 'Look up cherry' }] },
        persistedAssistant!,
        { id: 'u-2', role: 'user', parts: [{ type: 'text', text: 'Summarize the result' }] }
      ],
      undefined,
      tools
    )

    const turn2 = streamText({
      model,
      messages: replayHistory,
      maxRetries: 0,
      tools
    })
    expect(await turn2.text).toBe('Found cherry docs')

    const requests = mock.getRequests()
    expect(requests).toHaveLength(2)
    const turn2Body = requests[1].body as {
      messages: Array<{
        role: string
        tool_call_id?: string
        tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }>
      }>
    }
    const turn2Messages = turn2Body.messages
    const replayedAssistant = turn2Messages.find((msg) => msg.role === 'assistant' && msg.tool_calls?.length)
    const replayedToolResult = turn2Messages.find((msg) => msg.role === 'tool')
    expect(replayedAssistant?.tool_calls).toHaveLength(1)
    expect(replayedAssistant?.tool_calls?.[0].function.name).toBe('lookup')
    expect(replayedAssistant?.tool_calls?.[0].id.length).toBeGreaterThan(0)
    expect(replayedToolResult?.tool_call_id).toBe(replayedAssistant?.tool_calls?.[0].id)
  })

  it('handles length-truncated and abrupt-EOF tool streams over live HTTP without throwing function.name errors', async () => {
    const model = createOpenAICompatible({
      name: 'custom-gateway',
      baseURL: `${mock.url}/v1`,
      apiKey: 'aimock'
    })

    // 1) Native aimock misbehavior: stop-length-mid-tool
    mock.on(
      { model: 'truncated-misbehavior' },
      { toolCalls: [{ name: 'lookup', arguments: '{"query":"very long query payload"}' }] },
      { misbehavior: { faults: [{ fault: 'stop-length-mid-tool', at: 0.5 }] } }
    )
    const misbehaviorStream = await model.chatModel('truncated-misbehavior').doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'lookup' }] }]
    })
    const misbehaviorParts = await Array.fromAsync(misbehaviorStream.stream)
    expect(misbehaviorParts.find((part) => part.type === 'finish')).toMatchObject({
      finishReason: { unified: 'length' }
    })

    // 2) Raw length-truncated stream with unnamed partial tool call
    mock.on(
      { model: 'truncated-unnamed-length' },
      {
        raw: {
          wire: 'openai-chat',
          events: [
            chatChunk({
              tool_calls: [{ index: 0, id: 'call_cut', function: { name: '', arguments: '{"partial":1' } }]
            }),
            chatChunk({}, 'length')
          ]
        }
      }
    )
    const lengthStream = await model.chatModel('truncated-unnamed-length').doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'lookup' }] }]
    })
    const lengthParts = await Array.fromAsync(lengthStream.stream)
    expect(lengthParts.filter((part) => part.type === 'tool-call')).toEqual([])
    expect(lengthParts.find((part) => part.type === 'finish')).toMatchObject({
      finishReason: { unified: 'length' }
    })

    // 3) Raw abrupt EOF (no finish_reason, no [DONE]) with unnamed partial tool call
    mock.on(
      { model: 'truncated-unnamed-eof' },
      {
        raw: {
          wire: 'openai-chat',
          done: false,
          events: [
            chatChunk({ tool_calls: [{ index: 0, id: 'call_eof', function: { name: '', arguments: '{"partial":1' } }] })
          ]
        }
      }
    )
    const eofStream = await model.chatModel('truncated-unnamed-eof').doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'lookup' }] }]
    })
    const eofParts = await Array.fromAsync(eofStream.stream)
    expect(eofParts.filter((part) => part.type === 'tool-call')).toEqual([])
  })

  it('completes a live Ollama /api/chat NDJSON tool loop with blank skeletons and string arguments', async () => {
    const modelId = 'qwen3-ollama-e2e'
    mock.on(
      { model: modelId, hasToolResult: false },
      {
        raw: {
          wire: 'ollama',
          events: [
            {
              model: modelId,
              created_at: '2026-12-01T00:00:00Z',
              done: false,
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ function: { name: '', arguments: {} } }, { function: null }]
              }
            },
            {
              model: modelId,
              created_at: '2026-12-01T00:00:01Z',
              done: false,
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'ollama-call-1', function: { name: 'lookup', arguments: '{"query":"cherry"}' } }]
              }
            },
            {
              model: modelId,
              created_at: '2026-12-01T00:00:02Z',
              done: true,
              done_reason: 'stop',
              message: { role: 'assistant', content: '' }
            }
          ]
        }
      }
    )
    mock.on({ model: modelId, hasToolResult: true }, { content: 'Ollama lookup done' })

    const executions: Array<{ query: string }> = []
    const ollama = createOllama({ baseURL: `${mock.url}/api` })
    const result = streamText({
      model: ollama(modelId),
      prompt: 'Look up cherry via Ollama',
      maxRetries: 0,
      stopWhen: stepCountIs(3),
      tools: {
        lookup: tool({
          description: 'Search docs',
          inputSchema: z.object({ query: z.string() }),
          execute: async (args) => {
            executions.push(args)
            return { ok: true }
          }
        })
      }
    })

    expect(await result.text).toBe('Ollama lookup done')
    expect(executions).toEqual([{ query: 'cherry' }])
    expect(mock.getRequests()).toHaveLength(2)
  })

  it('sanitizes gateway tool declarations & history replay and classifies genuine upstream malformed streams as 502', async () => {
    // 1) Gateway converter + toModelMessages -> live LLMock HTTP request
    const converter = new OpenAiMessageConverter()
    const gatewayParams = {
      model: 'openai:gateway-e2e-clean',
      messages: [
        { role: 'user' as const, content: 'Run lookup' },
        {
          role: 'assistant' as const,
          content: null,
          tool_calls: [
            // Omitted `type: 'function'` from non-standard client
            { id: 'call_ok', function: { name: 'lookup', arguments: '{"query":"cherry"}' } } as never,
            // Corrupted blank-name history entry that must be dropped
            { id: 'call_blank', type: 'function' as const, function: { name: '   ', arguments: '{}' } }
          ]
        },
        { role: 'tool' as const, tool_call_id: 'call_ok', content: '{"hit":true}' },
        { role: 'user' as const, content: 'What did you find?' }
      ],
      tools: [
        { type: 'function' as const, function: { name: '' } },
        { type: 'function' as const, function: { name: '   ' } },
        {
          type: 'function' as const,
          function: {
            name: 'lookup',
            description: 'Look up a query',
            parameters: { type: 'object', properties: { query: { type: 'string' } } }
          }
        }
      ]
    }
    const uiMessages = converter.toUIMessages(gatewayParams)
    const aiSdkTools = converter.toAiSdkTools(gatewayParams)
    const modelMessages = await toModelMessages(uiMessages, undefined, aiSdkTools)

    mock.on({ model: 'gateway-e2e-clean' }, { content: 'Verified hit=true' })
    const model = createOpenAICompatible({
      name: 'custom-gateway',
      baseURL: `${mock.url}/v1`,
      apiKey: 'aimock'
    })
    const cleanResult = streamText({
      model: model.chatModel('gateway-e2e-clean'),
      messages: modelMessages,
      tools: aiSdkTools,
      maxRetries: 0
    })
    expect(await cleanResult.text).toBe('Verified hit=true')

    const cleanWireRequest = mock.getRequests()[0].body as {
      tools?: Array<{ function: { name: string } }>
      messages: Array<{ role: string; tool_calls?: Array<{ id: string; function: { name: string } }> }>
    }
    expect(cleanWireRequest.tools?.map((t) => t.function.name)).toEqual(['lookup'])
    const replayedCall = cleanWireRequest.messages.find((m) => m.role === 'assistant')?.tool_calls
    expect(replayedCall).toHaveLength(1)
    expect(replayedCall?.[0]).toMatchObject({ id: 'call_ok', function: { name: 'lookup' } })

    // 2) Live genuinely malformed non-truncated stream -> AI_InvalidResponseDataError -> HTTP 502 in apiGateway
    mock.on(
      { model: 'gateway-e2e-malformed' },
      {
        raw: {
          wire: 'openai-chat',
          events: [
            chatChunk({
              tool_calls: [{ index: 0, id: 'call_bad', function: { name: '', arguments: '{"orphan":true}' } }]
            }),
            chatChunk({}, 'tool_calls')
          ]
        }
      }
    )

    const { stream } = await model.chatModel('gateway-e2e-malformed').doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'trigger malformed tool' }] }]
    })
    let streamError: unknown
    try {
      await Array.fromAsync(stream)
    } catch (error) {
      streamError = error
    }

    expect(streamError).toMatchObject({
      name: 'AI_InvalidResponseDataError',
      message: "Expected 'function.name' to be a string."
    })

    const serialized = serializeError(streamError)
    const internalErr = objectGatewayError(streamError, serialized, 'openai') as Error & {
      status?: number
      error?: { error: { message: string; type: string; code: string } }
    }
    expect(internalErr.status).toBe(502)
    expect(internalErr.error?.error.message).toBe("Expected 'function.name' to be a string.")

    const publicFrame = JSON.parse(buildStreamErrorFrame('openai', serialized).split('data: ')[1]) as {
      error: { message: string; type: string; code: string }
    }
    expect(publicFrame.error.message).toBe('Upstream provider returned malformed response data')
  })
})
