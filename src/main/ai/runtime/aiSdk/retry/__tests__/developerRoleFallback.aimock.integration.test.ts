import { resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { AiService } from '@main/ai/AiService'
import { redactionService } from '@main/ai/redaction/RedactionService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle'
import type { ApiGatewayService } from '@main/features/apiGateway/ApiGatewayService'
import { createGatewayObjectTransports } from '@main/features/apiGateway/objectStream'
import { processMessage } from '@main/features/apiGateway/proxyStream'
import { ENDPOINT_TYPE, type EndpointType, MODEL_CAPABILITY } from '@shared/data/types/model'
import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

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
  let rejection: DeveloperRoleRejectionRule | undefined
  const ai = setupAiPipeline({
    wireTap: (body) =>
      rejection && hasDeveloperRole(body) ? Response.json(rejection.body, { status: rejection.status }) : undefined
  })

  beforeEach(() => {
    rejection = undefined
    BaseService.resetInstances()
    mocks.internal = true
    mocks.manager = new AiStreamManager()
    mocks.ai = new AiService()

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

  afterEach(() => {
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
            baseUrl: ai.baseUrl,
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

  it.each([
    { internal: true, sourceType: 'agent' },
    { internal: false, sourceType: 'gateway' }
  ])(
    'attributes a masked $sourceType request without usage capture to its verified source',
    async ({ internal, sourceType }) => {
      mocks.internal = internal
      vi.spyOn(redactionService, 'getSettings').mockReturnValue({
        ...DEFAULT_REDACTION_SETTINGS,
        enabled: true,
        exemptLocalModels: false,
        failureMode: 'fail-closed'
      })
      const audit = vi.spyOn(redactionAuditService, 'enqueueRequestAudit').mockImplementation(() => {})
      seedProviderAndModel({
        providerId: 'relay-dsh',
        endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        modelId: 'o3',
        developerRole: false
      })
      ai.on({ model: 'o3' }, { content: 'OK [CS_EMAIL_1]' })

      const response = await processMessage({
        params: {
          model: 'relay-dsh:o3',
          messages: [{ role: 'user', content: 'Contact first@example.test' }],
          stream: true
        },
        inputFormat: 'openai',
        outputFormat: 'openai',
        // Presenting the same header on a public call must not confer Agent identity.
        requestHeaders: new Headers({ 'x-cherry-agent-session-id': mocks.sessionId })
      })
      expect(response.status).toBe(200)
      expect(extractSseText(await response.text())).toBe('OK first@example.test')
      expect(ai.wireRequests).toHaveLength(1)
      const body = JSON.stringify(ai.wireRequests[0].body)
      expect(body).toContain('[CS_EMAIL_1]')
      expect(body).not.toContain('first@example.test')
      expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceType, restoredCount: 1 }))
      const { sessionId } = audit.mock.calls[0][0]
      if (internal) expect(sessionId).toBe(mocks.sessionId)
      else expect(sessionId).not.toBe(mocks.sessionId)
    }
  )

  it('prefers endpoint dialect.developerRole=false (custom default) on Chat Completions without triggering retry', async () => {
    rejection = ENUM_400_REJECTION
    seedProviderAndModel({
      providerId: 'custom-chat',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3'
    })
    ai.on({ model: 'o3' }, { content: 'First-attempt chat OK' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'custom-chat::o3',
      conversation: { id: 'conv-chat-dialect' },
      system: 'Be concise.',
      prompt: 'Hi'
    })

    expect(result.text).toBe('First-attempt chat OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].path).toBe('/v1/chat/completions')
    expect(ai.wireRequests[0].status).toBe(200)
    expect((ai.wireRequests[0].body.messages as Array<{ role: string }>)[0].role).toBe('system')
  })

  it('prefers endpoint dialect.developerRole=false (custom default) on Responses for Chat and Gateway without retry', async () => {
    rejection = SERDE_422_RESPONSES_REJECTION
    seedProviderAndModel({
      providerId: 'custom-resp',
      endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      modelId: 'gpt-6.2-sol'
    })
    ai.on({ model: 'gpt-6.2-sol' }, { content: 'First-attempt responses OK' })

    const chatResult = await mocks.ai!.generateText({
      uniqueModelId: 'custom-resp::gpt-6.2-sol',
      conversation: { id: 'conv-resp-dialect' },
      system: 'Be concise.',
      prompt: 'Hi'
    })
    expect(chatResult.text).toBe('First-attempt responses OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.instructions).toBe('Be concise.')
    expect(hasDeveloperRole(ai.wireRequests[0].body)).toBe(false)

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
    expect(extractSseText(await gatewayResponse.text())).toBe('First-attempt responses OK')
    expect(ai.wireRequests).toHaveLength(2)
    expect(ai.wireRequests[1].status).toBe(200)
    expect((ai.wireRequests[1].body.input as Array<{ role: string }>)[0].role).toBe('system')
  })

  it('sends system role directly on a custom Responses provider when developerRole is left off', async () => {
    rejection = ENUM_400_REJECTION
    seedProviderAndModel({ providerId: 'wire', endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES, modelId: 'o3' })
    ai.on({ model: 'o3' }, { content: 'Direct system role' })

    const response = await processMessage({
      params: {
        model: 'wire:o3',
        max_tokens: 1024,
        system: 'Agent instructions',
        messages: [{ role: 'user', content: 'Hi' }],
        stream: true
      },
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      requestHeaders: new Headers()
    })
    expect(response.status).toBe(200)
    expect(extractSseText(await response.text())).toBe('Direct system role')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].body.input).toMatchObject([
      { role: 'system', content: 'Agent instructions' },
      { role: 'user' }
    ])
  })

  it('falls back via retry when LLMock returns HTTP 400 developer rejection on Chat Completions', async () => {
    seedProviderAndModel({
      providerId: 'relay-chat',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3',
      developerRole: true
    })
    ai.nextRequestError(400, {
      message: "developer is not one of ['system', 'assistant', 'user', 'tool', 'function']",
      type: 'invalid_request_error',
      code: 'invalid_parameter_error'
    })
    ai.on({ model: 'o3' }, { content: 'Recovered chat via LLMock' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'relay-chat::o3',
      conversation: { id: 'conv-chat-retry' },
      system: 'Be concise.',
      prompt: 'Hi'
    })

    expect(result.text).toBe('Recovered chat via LLMock')
    expect(ai.wireRequests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/chat/completions', 400],
      ['/v1/chat/completions', 200]
    ])
    expect(ai.wireRequests.map((r) => (r.body.messages as Array<{ role: string }>)[0].role)).toEqual([
      'developer',
      'system'
    ])
  })

  it('falls back via retry on Chat Completions HTTP 422 serde rejection through gateway (DSH / OpenAI Chat)', async () => {
    rejection = SERDE_422_CHAT_REJECTION
    seedProviderAndModel({
      providerId: 'relay-dsh',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3',
      developerRole: true
    })
    ai.on({ model: 'o3' }, { content: 'Recovered DSH 422' })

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
    expect(ai.wireRequests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/chat/completions', 422],
      ['/v1/chat/completions', 200]
    ])
    expect(ai.wireRequests.map((r) => (r.body.messages as Array<{ role: string }>)[0].role)).toEqual([
      'developer',
      'system'
    ])
  })

  it('falls back via retry on Responses HTTP 400 for Pi Durable object transport without Claude prefix', async () => {
    rejection = ENUM_400_REJECTION
    seedProviderAndModel({
      providerId: 'relay-pi',
      endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
      modelId: 'o3',
      developerRole: true
    })
    ai.on({ model: 'o3' }, { content: 'Recovered Pi Responses' })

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
    expect(ai.wireRequests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/responses', 400],
      ['/v1/responses', 200]
    ])
    expect((ai.wireRequests[0].body.input as Array<{ role: string }>)[0].role).toBe('developer')
    expect(ai.wireRequests[1].body.instructions).toBe('Pi system prompt')
    expect((ai.wireRequests[1].body.input as Array<{ role?: string; content?: unknown }>).at(-1)).toMatchObject({
      role: 'user',
      content: [{ type: 'input_text', text: 'Shell command completed.' }]
    })
  })

  it.each([ENUM_400_REJECTION, SERDE_422_RESPONSES_REJECTION])(
    'recovers Codex and Claude Code gateway calls after Responses HTTP $status and preserves the Claude label',
    async (rule) => {
      rejection = rule
      seedProviderAndModel({
        providerId: 'relay-resp',
        endpoint: ENDPOINT_TYPE.OPENAI_RESPONSES,
        modelId: 'o3',
        developerRole: true
      })
      ai.on({ model: 'o3' }, { content: 'Recovered Responses' })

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
      expect(extractSseText(await codexResponse.text())).toBe('Recovered Responses')
      expect(ai.wireRequests.map((r) => [r.path, r.status])).toEqual([
        ['/v1/responses', rule.status],
        ['/v1/responses', 200]
      ])
      expect(ai.wireRequests[0].body.input).toMatchObject([{ role: 'developer' }, { role: 'user' }])
      expect(ai.wireRequests[1].body.instructions).toBe('Codex system prompt')
      expect(ai.wireRequests[1].body.input).toMatchObject([{ role: 'user' }])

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
      expect(extractSseText(await claudeResponse.text())).toBe('Recovered Responses')
      expect(ai.wireRequests.slice(2).map((r) => [r.path, r.status])).toEqual([
        ['/v1/responses', rule.status],
        ['/v1/responses', 200]
      ])
      expect(ai.wireRequests[3].body.instructions).toBe('Claude system prompt')
      expect((ai.wireRequests[3].body.input as Array<{ role?: string; content?: unknown }>).at(-1)).toMatchObject({
        role: 'user',
        content: [{ type: 'input_text', text: 'Context from Claude Code runtime:\nMCP tool connected.' }]
      })
    }
  )

  it('falls back via retry on Azure AI Foundry / Pydantic HTTP 422 details rejection', async () => {
    rejection = AZURE_PYDANTIC_422_REJECTION
    seedProviderAndModel({
      providerId: 'relay-azure-422',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3',
      developerRole: true
    })
    ai.on({ model: 'o3' }, { content: 'Recovered Azure 422' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'relay-azure-422::o3',
      conversation: { id: 'conv-azure-422' },
      system: 'Be concise.',
      prompt: 'Hi'
    })

    expect(result.text).toBe('Recovered Azure 422')
    expect(ai.wireRequests.map((r) => [r.path, r.status])).toEqual([
      ['/v1/chat/completions', 422],
      ['/v1/chat/completions', 200]
    ])
    expect(ai.wireRequests.map((r) => (r.body.messages as Array<{ role: string }>)[0].role)).toEqual([
      'developer',
      'system'
    ])
  })

  it('does not retry external public gateway requests on developer-role rejection', async () => {
    mocks.internal = false
    rejection = ENUM_400_REJECTION
    seedProviderAndModel({
      providerId: 'relay-ext',
      endpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      modelId: 'o3',
      developerRole: true
    })
    ai.on({ model: 'o3' }, { content: 'Should not be reached' })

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

    expect(ai.wireRequests.map((r) => [r.path, r.status])).toEqual([['/v1/chat/completions', 400]])
  })
})
