import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { resolve } from 'node:path'

import { LLMock } from '@copilotkit/aimock'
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
import type { ApiGatewayService } from '@main/features/apiGateway/ApiGatewayService'
import { createGatewayObjectTransports } from '@main/features/apiGateway/objectStream'
import { processMessage } from '@main/features/apiGateway/proxyStream'
import { ENDPOINT_TYPE, type EndpointType, MODEL_CAPABILITY } from '@shared/data/types/model'

const mocks = vi.hoisted(() => ({
  internal: true,
  sessionId: 'aimock-agent-session',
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
      createAgentObjectTransports: (input: Parameters<ApiGatewayService['createAgentObjectTransports']>[0]) =>
        createGatewayObjectTransports({
          requestHeaders: new Headers(),
          agentContext: {
            agentSessionId: mocks.sessionId,
            replayRouteId: input.replayRouteId,
            reasoningEffort: input.reasoningEffort ?? 'default',
            serviceTier: input.serviceTier,
            fastMode: input.fastMode === true,
            resolveUsage: () => undefined
          }
        }),
      resolveAgentSessionUsage: () => undefined
    }
  }
  return mockApplicationFactory(overrides)
})

vi.mock('@main/ai/utils/customFetch', async (original) => ({
  ...(await original<typeof CustomFetch>()),
  customFetch: (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init)
}))

interface CapturedRequest {
  path: string
  status: number
  body: Record<string, unknown>
}

interface DeveloperRoleRejectionRule {
  status: 400 | 422
  body: Record<string, unknown>
}

function extractSseText(sse: string): string {
  let out = ''
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data: ')) continue
    const payload = line.slice(6).trim()
    if (!payload || payload === '[DONE]') continue
    const frame = JSON.parse(payload) as {
      type?: string
      delta?: string | { type?: string; text?: string }
      choices?: Array<{ delta?: { content?: string } }>
    }
    if (frame.type === 'content_block_delta' && typeof frame.delta === 'object' && frame.delta?.type === 'text_delta') {
      out += frame.delta.text ?? ''
    } else if (frame.type === 'response.output_text.delta' && typeof frame.delta === 'string') {
      out += frame.delta
    } else if (frame.choices?.[0]?.delta?.content) {
      out += frame.choices[0].delta.content
    }
  }
  return out
}

function hasDeveloperRole(body: Record<string, unknown>): boolean {
  const items = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : []
  return items.some(
    (item) => typeof item === 'object' && item !== null && (item as { role?: unknown }).role === 'developer'
  )
}

async function startStrictProviderTap(targetOrigin: string) {
  const requests: CapturedRequest[] = []
  let rejectDeveloper: DeveloperRoleRejectionRule | null = null

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const rawBody = Buffer.concat(chunks)

      let parsedBody: Record<string, unknown> = {}
      try {
        parsedBody = rawBody.byteLength > 0 ? (JSON.parse(rawBody.toString('utf8')) as Record<string, unknown>) : {}
      } catch {
        parsedBody = {}
      }

      if (rejectDeveloper && hasDeveloperRole(parsedBody)) {
        const payload = JSON.stringify(rejectDeveloper.body)
        requests.push({ path: req.url ?? '/', status: rejectDeveloper.status, body: parsedBody })
        res.writeHead(rejectDeveloper.status, { 'content-type': 'application/json' }).end(payload)
        return
      }

      const forwardHeaders: Record<string, string> = {}
      for (const [key, value] of Object.entries(req.headers)) {
        if (key === 'host' || key === 'content-length' || value === undefined) continue
        forwardHeaders[key] = Array.isArray(value) ? value.join(', ') : value
      }

      const upstream = await globalThis.fetch(`${targetOrigin}${req.url ?? '/'}`, {
        method: req.method,
        headers: forwardHeaders,
        body: rawBody.byteLength > 0 ? rawBody : undefined
      })

      requests.push({ path: req.url ?? '/', status: upstream.status, body: parsedBody })

      const resHeaders: Record<string, string> = {}
      upstream.headers.forEach((value, key) => {
        if (key !== 'transfer-encoding') resHeaders[key] = value
      })
      res.writeHead(upstream.status, resHeaders)
      if (!upstream.body) {
        res.end()
        return
      }
      const reader = upstream.body.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          res.write(value)
        }
      } finally {
        reader.releaseLock()
        res.end()
      }
    })().catch((error) => {
      if (!res.headersSent) res.writeHead(500).end(String(error))
      else res.destroy()
    })
  })

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Expected TCP address')

  return {
    origin: `http://127.0.0.1:${addr.port}`,
    requests,
    setRejectDeveloper: (rule: DeveloperRoleRejectionRule | null) => {
      rejectDeveloper = rule
    },
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.closeAllConnections()
        server.close((err) => (err ? rejectClose(err) : resolveClose()))
      })
  }
}

const ENUM_400_REJECTION: DeveloperRoleRejectionRule = {
  status: 400,
  body: {
    error: {
      code: 'invalid_parameter_error',
      param: null,
      message: "developer is not one of ['system', 'assistant', 'user', 'tool', 'function']",
      type: 'invalid_request_error'
    }
  }
}

const SERDE_422_CHAT_REJECTION: DeveloperRoleRejectionRule = {
  status: 422,
  body: {
    message:
      'Failed to deserialize the JSON body into the target type: messages[0].role: unknown variant `developer`, expected one of `system`, `user`, `assistant`, `tool`, `latest_reminder` at line 1 column 60',
    type: 'invalid_request_error',
    param: '',
    code: 'invalid_request_error'
  }
}

const AZURE_PYDANTIC_422_REJECTION: DeveloperRoleRejectionRule = {
  status: 422,
  body: {
    error: {
      code: 'Invalid input',
      status: 422,
      message: 'invalid input error',
      details: [
        {
          type: 'enum',
          loc: ['body', 'messages', 0, 'role'],
          msg: "Input should be 'system', 'user', 'assistant' or 'tool'",
          input: 'developer',
          ctx: { expected: "'system', 'user', 'assistant' or 'tool'" }
        }
      ]
    }
  }
}

const SERDE_422_RESPONSES_REJECTION: DeveloperRoleRejectionRule = {
  status: 422,
  body: {
    message:
      'Failed to deserialize the JSON body into the target type: input[0].role: unknown variant `developer`, expected one of `system`, `user`, `assistant`',
    type: 'invalid_request_error',
    param: '',
    code: 'invalid_request_error'
  }
}

describe('developer role endpoint dialect + retry fallback end-to-end (@copilotkit/aimock)', () => {
  const dbh = setupTestDatabase()
  let mock: LLMock
  let tap: Awaited<ReturnType<typeof startStrictProviderTap>>

  beforeEach(async () => {
    BaseService.resetInstances()
    mocks.internal = true
    mocks.manager = new AiStreamManager()
    mocks.ai = new AiService()

    mock = new LLMock({ port: 0, host: '127.0.0.1', strict: true, logLevel: 'silent' })
    await mock.start()
    tap = await startStrictProviderTap(mock.url)

    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-aimock', name: 'Workspace', path: '/workspace', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: mocks.sessionId, name: 'Session', workspaceId: 'ws-aimock', orderKey: 'a0' })
      .run()
    prepareClaudeBranch(mocks.sessionId, '/workspace/.claude')

    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', file ?? '')
        : getPath(key, file)
    )
  })

  afterEach(async () => {
    await tap.close()
    await mock.stop()
    vi.restoreAllMocks()
  })

  function seedProviderAndModel(options: {
    providerId: string
    presetProviderId?: string | null
    endpoint: EndpointType
    modelId: string
    developerRole?: boolean
  }) {
    const { providerId, presetProviderId = null, endpoint, modelId, developerRole } = options
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId,
        name: providerId,
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'k1', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [endpoint]: {
            baseUrl: `${tap.origin}/v1`,
            adapterFamily: 'openai',
            ...(developerRole !== undefined ? { dialect: { developerRole } } : {})
          }
        },
        defaultChatEndpoint: endpoint
      })
      .run()

    dbh.db
      .insert(userModelTable)
      .values({
        id: `${providerId}::${modelId}`,
        providerId,
        modelId,
        name: modelId,
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: [endpoint]
      })
      .run()
  }

  it('prefers endpoint dialect.developerRole=false (custom default) on Chat Completions without triggering retry', async () => {
    tap.setRejectDeveloper(ENUM_400_REJECTION)
    seedProviderAndModel({
      providerId: 'custom-chat',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3'
    })
    mock.on({ model: 'o3' }, { content: 'First-attempt chat OK' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'custom-chat::o3',
      conversation: { id: 'conv-chat-dialect' },
      system: 'Be concise.',
      prompt: 'Hi'
    })

    expect(result.text).toBe('First-attempt chat OK')
    expect(tap.requests).toHaveLength(1)
    expect(tap.requests[0].path).toBe('/v1/chat/completions')
    expect(tap.requests[0].status).toBe(200)
    expect((tap.requests[0].body.messages as Array<{ role: string }>)[0].role).toBe('system')
  })

  it('prefers endpoint dialect.developerRole=false (custom default) on Responses for Chat and Gateway without retry', async () => {
    tap.setRejectDeveloper(SERDE_422_RESPONSES_REJECTION)
    seedProviderAndModel({
      providerId: 'custom-resp',
      endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      modelId: 'gpt-6.2-sol'
    })
    mock.on({ model: 'gpt-6.2-sol' }, { content: 'First-attempt responses OK' })

    const chatResult = await mocks.ai!.generateText({
      uniqueModelId: 'custom-resp::gpt-6.2-sol',
      conversation: { id: 'conv-resp-dialect' },
      system: 'Be concise.',
      prompt: 'Hi'
    })
    expect(chatResult.text).toBe('First-attempt responses OK')
    expect(tap.requests).toHaveLength(1)
    expect(tap.requests[0].status).toBe(200)
    expect(tap.requests[0].body.instructions).toBe('Be concise.')
    expect(hasDeveloperRole(tap.requests[0].body)).toBe(false)

    const gatewayResponse = await processMessage({
      params: {
        model: 'custom-resp:gpt-6.2-sol',
        input: [
          { role: 'developer', content: 'Codex system directive' },
          { role: 'user', content: 'Hi' }
        ],
        stream: true
      },
      inputFormat: 'openai-responses',
      outputFormat: 'openai-responses',
      requestHeaders: new Headers()
    })
    expect(gatewayResponse.status).toBe(200)
    await gatewayResponse.text()
    expect(tap.requests).toHaveLength(2)
    expect(tap.requests[1].status).toBe(200)
    expect((tap.requests[1].body.input as Array<{ role: string }>)[0].role).toBe('system')
  })

  it('falls back via retry when LLMock returns HTTP 400 developer rejection on Chat Completions', async () => {
    seedProviderAndModel({
      providerId: 'relay-chat',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3',
      developerRole: true
    })
    mock.nextRequestError(400, {
      message: "developer is not one of ['system', 'assistant', 'user', 'tool', 'function']",
      type: 'invalid_request_error',
      code: 'invalid_parameter_error'
    })
    mock.on({ model: 'o3' }, { content: 'Recovered chat via LLMock' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'relay-chat::o3',
      conversation: { id: 'conv-chat-retry' },
      system: 'Be concise.',
      prompt: 'Hi'
    })

    expect(result.text).toBe('Recovered chat via LLMock')
    expect(tap.requests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 200]
    ])
    expect(tap.requests.map((r) => (r.body.messages as Array<{ role: string }>)[0].role)).toEqual([
      'developer',
      'system'
    ])
  })

  it('falls back via retry on Chat Completions HTTP 422 serde rejection through gateway (DSH / OpenAI Chat)', async () => {
    tap.setRejectDeveloper(SERDE_422_CHAT_REJECTION)
    seedProviderAndModel({
      providerId: 'relay-dsh',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3',
      developerRole: true
    })
    mock.on({ model: 'o3' }, { content: 'Recovered DSH 422' })

    const response = await processMessage({
      params: {
        model: 'relay-dsh:o3',
        messages: [
          { role: 'developer', content: 'DSH system prompt' },
          { role: 'user', content: 'Hello' }
        ],
        stream: true
      },
      inputFormat: 'openai',
      outputFormat: 'openai',
      requestHeaders: new Headers()
    })

    expect(response.status).toBe(200)
    expect(extractSseText(await response.text())).toBe('Recovered DSH 422')
    expect(tap.requests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/chat/completions', 422],
      ['/v1/chat/completions', 200]
    ])
    expect(tap.requests.map((r) => (r.body.messages as Array<{ role: string }>)[0].role)).toEqual([
      'developer',
      'system'
    ])
  })

  it('falls back via retry on Responses HTTP 400 for Pi Durable object transport without Claude prefix', async () => {
    tap.setRejectDeveloper(ENUM_400_REJECTION)
    seedProviderAndModel({
      providerId: 'relay-pi',
      endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      modelId: 'o3',
      developerRole: true
    })
    mock.on({ model: 'o3' }, { content: 'Recovered Pi Responses' })

    const transports = createGatewayObjectTransports({
      agentContext: {
        agentSessionId: mocks.sessionId,
        reasoningEffort: 'default',
        fastMode: false,
        resolveUsage: () => undefined
      }
    })
    const res = await transports['openai-responses'](
      {
        model: 'relay-pi:o3',
        input: [
          { role: 'developer', content: 'Pi system prompt' },
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Working' },
          { role: 'system', content: 'Shell command completed.' }
        ],
        stream: true
      } as never,
      {}
    )

    const deltas: string[] = []
    for await (const event of res.events) {
      if (event.type === 'response.output_text.delta') deltas.push(event.delta)
    }

    expect(deltas.join('')).toBe('Recovered Pi Responses')
    expect(tap.requests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/responses', 400],
      ['/v1/responses', 200]
    ])
    expect((tap.requests[0].body.input as Array<{ role: string }>)[0].role).toBe('developer')
    expect(tap.requests[1].body.instructions).toBe('Pi system prompt')
    expect((tap.requests[1].body.input as Array<{ role?: string; content?: unknown }>).at(-1)).toMatchObject({
      role: 'user',
      content: [{ type: 'input_text', text: 'Shell command completed.' }]
    })
  })

  it('falls back via retry on Responses HTTP 422 for Codex gateway and preserves Claude Code label on Anthropic gateway', async () => {
    tap.setRejectDeveloper(SERDE_422_RESPONSES_REJECTION)
    seedProviderAndModel({
      providerId: 'relay-resp',
      endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      modelId: 'o3',
      developerRole: true
    })
    mock.on({ model: 'o3' }, { content: 'Recovered Responses 422' })

    // 1. Codex (/v1/responses)
    const codexResponse = await processMessage({
      params: {
        model: 'relay-resp:o3',
        input: [
          { role: 'developer', content: 'Codex system prompt' },
          { role: 'user', content: 'Run check' }
        ],
        stream: true
      },
      inputFormat: 'openai-responses',
      outputFormat: 'openai-responses',
      requestHeaders: new Headers()
    })
    expect(codexResponse.status).toBe(200)
    expect(extractSseText(await codexResponse.text())).toBe('Recovered Responses 422')
    expect(tap.requests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/responses', 422],
      ['/v1/responses', 200]
    ])
    expect(tap.requests[1].body.instructions).toBe('Codex system prompt')

    // 2. Claude Code (/v1/messages) with mid-turn reminder
    const claudeResponse = await processMessage({
      params: {
        model: 'relay-resp:o3',
        max_tokens: 1024,
        system: 'Claude system prompt',
        messages: [
          { role: 'user', content: 'Check tool' },
          { role: 'assistant', content: 'Checked' },
          { role: 'system', content: 'MCP tool connected.' }
        ],
        stream: true
      },
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    expect(claudeResponse.status).toBe(200)
    expect(extractSseText(await claudeResponse.text())).toBe('Recovered Responses 422')
    expect(tap.requests.slice(2).map((r) => [r.path, r.status])).toEqual([
      ['/v1/responses', 422],
      ['/v1/responses', 200]
    ])
    expect(tap.requests[3].body.instructions).toBe('Claude system prompt')
    expect((tap.requests[3].body.input as Array<{ role?: string; content?: unknown }>).at(-1)).toMatchObject({
      role: 'user',
      content: [{ type: 'input_text', text: 'Context from Claude Code runtime:\nMCP tool connected.' }]
    })
  })

  it('falls back via retry on Azure AI Foundry / Pydantic HTTP 422 details rejection', async () => {
    tap.setRejectDeveloper(AZURE_PYDANTIC_422_REJECTION)
    seedProviderAndModel({
      providerId: 'relay-azure-422',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3',
      developerRole: true
    })
    mock.on({ model: 'o3' }, { content: 'Recovered Azure 422' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'relay-azure-422::o3',
      conversation: { id: 'conv-azure-422' },
      system: 'Be concise.',
      prompt: 'Hi'
    })

    expect(result.text).toBe('Recovered Azure 422')
    expect(tap.requests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/chat/completions', 422],
      ['/v1/chat/completions', 200]
    ])
    expect(tap.requests.map((r) => (r.body.messages as Array<{ role: string }>)[0].role)).toEqual([
      'developer',
      'system'
    ])
  })

  it('does not retry external public gateway requests on developer-role rejection', async () => {
    mocks.internal = false
    tap.setRejectDeveloper(ENUM_400_REJECTION)
    seedProviderAndModel({
      providerId: 'relay-ext',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3',
      developerRole: true
    })
    mock.on({ model: 'o3' }, { content: 'Should not be reached' })

    await expect(
      processMessage({
        params: {
          model: 'relay-ext:o3',
          messages: [
            { role: 'developer', content: 'External prompt' },
            { role: 'user', content: 'Hi' }
          ],
          stream: true
        },
        inputFormat: 'openai',
        outputFormat: 'openai',
        requestHeaders: new Headers()
      })
    ).rejects.toBeDefined()

    expect(tap.requests.map((r) => [r.path, r.status])).toEqual([['/v1/chat/completions', 400]])
  })
})
