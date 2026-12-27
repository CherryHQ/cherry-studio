import { resolve } from 'node:path'

import type { Message, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/messages'
import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { AiService } from '@main/ai/AiService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import type * as CustomFetch from '@main/ai/utils/customFetch'
import { BaseService } from '@main/core/lifecycle'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { processMessage } from '../proxyStream'

const mocks = vi.hoisted(() => ({
  internal: true,
  sessionId: 'pdf-replay-session',
  transport: vi.fn<typeof fetch>(),
  manager: undefined as AiStreamManager | undefined,
  ai: undefined as AiService | undefined
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const overrides = {
    ...defaultServiceInstances,
    AiStreamManager: {
      streamPrompt: (input: Parameters<AiStreamManager['streamPrompt']>[0]) => mocks.manager!.streamPrompt(input),
      abort: (id: string) => mocks.manager!.abort(id, 'client disconnected')
    },
    AiService: { streamText: (input: Parameters<AiService['streamText']>[0]) => mocks.ai!.streamText(input) },
    ApiGatewayService: {
      isInternalRequest: () => mocks.internal,
      getAgentSessionId: () => (mocks.internal ? mocks.sessionId : undefined),
      getCredentialScope: () => undefined,
      resolveAgentSessionUsage: () => undefined
    }
  }
  return mockApplicationFactory(overrides)
})

vi.mock('@main/ai/utils/customFetch', async (original) => ({
  ...(await original<typeof CustomFetch>()),
  customFetch: mocks.transport
}))

const PDF_BASE64 = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64')

type ChatMessageBody = { role?: string; content?: unknown }

function pdfReadHistory(modelAddress: string): MessageCreateParamsNonStreaming {
  return {
    model: modelAddress,
    max_tokens: 1024,
    stream: false,
    tools: [
      {
        name: 'Read',
        description: 'Read a file',
        input_schema: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path']
        }
      }
    ],
    messages: [
      { role: 'user', content: 'Summarize the attached PDF.' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_pdf_1', name: 'Read', input: { file_path: '/tmp/report.pdf' } }]
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_pdf_1',
            content: [
              { type: 'text', text: 'PDF pages: 1' },
              {
                type: 'document',
                title: 'report.pdf',
                source: { type: 'base64', media_type: 'application/pdf', data: PDF_BASE64 }
              }
            ]
          }
        ]
      },
      { role: 'user', content: 'Continue our conversation.' }
    ]
  }
}

function openAiSseResponse(model: string, text: string): Response {
  const chunk = {
    id: 'chatcmpl_fixture',
    object: 'chat.completion.chunk',
    created: 1,
    model,
    choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }]
  }
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { 'content-type': 'text/event-stream' }
  })
}

function anthropicSseResponse(model: string, text: string): Response {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        content: [],
        model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 }
      }
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' }
  ]
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' }
  })
}

function extractText(message: Message): string {
  return message.content
    .filter((block): block is Extract<Message['content'][number], { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

describe('PDF history replay through full gateway pipeline', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    BaseService.resetInstances()
    mocks.internal = true
    mocks.sessionId = 'pdf-replay-session'
    mocks.manager = new AiStreamManager()
    mocks.ai = new AiService()
    mocks.transport.mockReset()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'pdf-workspace', name: 'Workspace', path: '/workspace', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'pdf-replay-session', name: 'Session', workspaceId: 'pdf-workspace', orderKey: 'a0' })
      .run()
    prepareClaudeBranch('pdf-replay-session', '/workspace/.claude')
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', file ?? '')
        : getPath(key, file)
    )
    dbh.db
      .insert(userProviderTable)
      .values([
        {
          providerId: 'custom-deepseek',
          name: 'Custom DeepSeek',
          isEnabled: true,
          orderKey: 'a0',
          apiKeys: [{ id: 'ds-key', key: 'ds-secret', isEnabled: true }],
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://deepseek.fixture.invalid/v1' }
          },
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
        },
        {
          providerId: 'azure-openai',
          presetProviderId: 'azure-openai',
          name: 'Azure OpenAI',
          isEnabled: true,
          orderKey: 'a1',
          authConfig: { type: 'iam-azure', apiVersion: '' },
          apiKeys: [{ id: 'azure-key', key: 'azure-secret', isEnabled: true }],
          endpointConfigs: {
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://myres.openai.azure.com' }
          },
          defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
        }
      ])
      .run()
    dbh.db
      .insert(userModelTable)
      .values([
        {
          id: 'custom-deepseek::deepseek-chat',
          providerId: 'custom-deepseek',
          modelId: 'deepseek-chat',
          name: 'deepseek-chat',
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a0',
          endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
        },
        {
          id: 'azure-openai::my-claude-deployment',
          providerId: 'azure-openai',
          modelId: 'my-claude-deployment',
          name: 'my-claude-deployment',
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
          supportsStreaming: true,
          isEnabled: true,
          orderKey: 'a1',
          endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
        }
      ])
      .run()
  })

  afterEach(() => vi.restoreAllMocks())

  it('replays PDF Read history on custom OpenAI-compatible Chat Completions without nested file blocks', async () => {
    const captured: Array<Record<string, unknown>> = []
    mocks.transport.mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      const messages = Array.isArray(body.messages) ? (body.messages as ChatMessageBody[]) : []
      for (let i = 0; i < messages.length; i++) {
        const content = messages[i]?.content
        if (!Array.isArray(content)) continue
        for (let j = 0; j < content.length; j++) {
          const block = content[j] as Record<string, unknown> | null
          if (!block || block.type !== 'file') continue
          if (typeof block.file_id !== 'string' && typeof block.file_data !== 'string') {
            return new Response(
              JSON.stringify({
                error: {
                  message: `.messages[${i}].content[${j}]: file must have a file_id or file_data`,
                  type: 'invalid_request_error'
                }
              }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            )
          }
        }
      }
      captured.push(body)
      return openAiSseResponse('deepseek-chat', 'Recovered')
    })

    const response = await processMessage({
      params: pdfReadHistory('custom-deepseek:deepseek-chat'),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })

    expect(response.status).toBe(200)
    const message = (await response.json()) as Message
    expect(extractText(message)).toBe('Recovered')
    expect(captured).toHaveLength(1)
    const sentMessages = (captured[0].messages ?? []) as ChatMessageBody[]
    const fileBlocks = sentMessages.flatMap((msg) =>
      Array.isArray(msg.content)
        ? msg.content.filter(
            (block): block is Record<string, unknown> =>
              typeof block === 'object' && block !== null && (block as Record<string, unknown>).type === 'file'
          )
        : []
    )
    expect(fileBlocks).toEqual([])
    expect(JSON.stringify(captured[0])).not.toContain(PDF_BASE64)
    const toolMessage = sentMessages.find((msg) => msg.role === 'tool')
    expect(String(toolMessage?.content ?? '')).toContain('PDF pages: 1')
    expect(String(toolMessage?.content ?? '')).toContain('omitted')
  })

  it('passes the text-only control through processMessage on custom OpenAI-compatible routes', async () => {
    mocks.transport.mockImplementation(async () => openAiSseResponse('deepseek-chat', 'Recovered'))

    const response = await processMessage({
      params: {
        model: 'custom-deepseek:deepseek-chat',
        max_tokens: 1024,
        stream: false,
        messages: [{ role: 'user', content: 'Hello without PDF.' }]
      },
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })

    expect(response.status).toBe(200)
    const message = (await response.json()) as Message
    expect(extractText(message)).toBe('Recovered')
  })

  it('preserves native PDF document blocks through processMessage for Azure Anthropic custom deployment', async () => {
    const captured: string[] = []
    mocks.transport.mockImplementation(async (_input, init) => {
      captured.push(String(init?.body))
      return anthropicSseResponse('my-claude-deployment', 'OK')
    })

    const response = await processMessage({
      params: pdfReadHistory('azure-openai:my-claude-deployment'),
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })

    expect(response.status).toBe(200)
    const message = (await response.json()) as Message
    expect(extractText(message)).toBe('OK')
    expect(captured).toHaveLength(1)
    expect(captured[0]).toContain('"type":"document"')
    expect(captured[0]).toContain('"media_type":"application/pdf"')
    expect(captured[0]).toContain(PDF_BASE64)
  })
})
