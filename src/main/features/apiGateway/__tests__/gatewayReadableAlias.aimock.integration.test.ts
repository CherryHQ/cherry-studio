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
import { AiService } from '@main/ai/AiService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import type { ApiGatewayService } from '../ApiGatewayService'
import { buildApp } from '../app'
import { createGatewayObjectTransports } from '../objectStream'

const mocks = vi.hoisted(() => ({
  internal: false,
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
// `buildApp` mounts the knowledge routes; stub their service so building the
// public app stays hermetic (knowledge behaviour is covered in routes/__tests__).
vi.mock('@data/services/KnowledgeBaseService', () => ({
  knowledgeBaseService: { list: vi.fn(async () => ({ items: [], total: 0, page: 1 })), getById: vi.fn() }
}))

// Public OpenAI alias round trip over real loopback HTTP (INV-TESTING-03): an
// external OpenAI-compatible client discovers the readable id through the real
// `GET /v1/models` route of the public app, submits that exact id to
// `POST /v1/chat/completions`, and the gateway dispatches over the wire to the
// owning provider's endpoint (the aimock server) with the canonical apiModelId
// while the OpenAI response echoes the discovered id.
describe('public OpenAI readable gateway alias over loopback HTTP (@copilotkit/aimock)', () => {
  const dbh = setupTestDatabase()
  const ai = setupAiPipeline({ wireTap: true })

  beforeEach(() => {
    BaseService.resetInstances()
    mocks.internal = false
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

  it('routes a discovered readable gateway id to its own provider over the wire and echoes it in the response', async () => {
    const cnProviderId = 'fae1d752-4c88-4120-9242-4968c74847b2'
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: cnProviderId,
        name: '本地工作室',
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'cn-key', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: ai.baseUrl, adapterFamily: 'openai' }
        },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: `${cnProviderId}::Qwen3-32B`,
        providerId: cnProviderId,
        modelId: 'Qwen3-32B',
        name: 'Qwen3 32B',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL, MODEL_CAPABILITY.REASONING],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })
      .run()

    ai.on({ model: 'Qwen3-32B' }, { content: 'Done' })

    const { MockMainPreferenceServiceUtils } = await import('@test-mocks/main/PreferenceService')
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.api_gateway.api_key', 'test-gateway-key')
    const authHeaders = { authorization: 'Bearer test-gateway-key' }
    const app = buildApp()

    const listResponse = await app.handle(new Request('http://127.0.0.1/v1/models', { headers: authHeaders }))
    expect(listResponse.status).toBe(200)
    const listed = (await listResponse.json()) as { data: Array<{ id: string }> }
    const discoveredId = listed.data.find(({ id }) => id.endsWith(':Qwen3-32B'))?.id
    expect(discoveredId).toBe('本地工作室~fae1d7524c88412092424968c74847b2:Qwen3-32B')

    const chatResponse = await app.handle(
      new Request('http://127.0.0.1/v1/chat/completions', {
        method: 'POST',
        headers: { ...authHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ model: discoveredId, messages: [{ role: 'user', content: 'Hi' }] })
      })
    )
    expect(chatResponse.status).toBe(200)
    const chatBody = (await chatResponse.json()) as {
      model: string
      choices: Array<{ message?: { content?: string } }>
    }
    expect(chatBody.model).toBe(discoveredId)
    expect(chatBody.choices[0]?.message?.content).toBe('Done')

    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].path).toBe('/v1/chat/completions')
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.model).toBe('Qwen3-32B')
  })
})
