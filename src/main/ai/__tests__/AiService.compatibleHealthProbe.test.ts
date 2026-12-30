import { resolve } from 'node:path'

import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { FetchFunction } from '@ai-sdk/provider-utils'
import { setupTestDatabase } from '@test-helpers/db'
import { net } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { PresetProviderSeeder } from '@data/db/seeding/seeders/presetProviderSeeder'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { AiService } from '@main/ai/AiService'
import { buildAgentParams } from '@main/ai/runtime/aiSdk/params/buildAgentParams'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

const dbh = setupTestDatabase()
beforeEach(() => {
  const getPath = vi.mocked(application.getPath).getMockImplementation()
  vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
    key === 'feature.provider_registry.data' && filename
      ? resolve(process.cwd(), 'packages/provider-registry/data', filename)
      : key === 'app.root'
        ? resolve(process.cwd(), filename ?? '')
        : getPath!(key, filename)
  )
  providerRegistryService.clearCache()
  BaseService.resetInstances()
})
afterEach(() => {
  vi.restoreAllMocks()
  providerRegistryService.clearCache()
})

const cases: {
  scenario: string
  id: string
  preset?: string
  explicitEndpoint: boolean
  modelId: string
  saved: boolean
  wireEffortPath?: string
}[] = [
  { scenario: 'implicit', id: 'self-hosted', explicitEndpoint: false, modelId: 'custom-reasoner', saved: false },
  { scenario: 'collision', id: 'openai', explicitEndpoint: true, modelId: 'custom-reasoner', saved: false },
  { scenario: 'saved Off-capable', id: 'self-hosted', explicitEndpoint: true, modelId: 'custom-reasoner', saved: true },
  { scenario: 'saved', id: 'self-hosted', explicitEndpoint: true, modelId: 'qwen3-8-flash-next', saved: true },
  {
    scenario: 'preset',
    id: 'openai',
    preset: 'openai',
    explicitEndpoint: true,
    modelId: 'custom-reasoner',
    saved: false
  },
  {
    scenario: 'preset default',
    id: 'openai',
    preset: 'openai',
    explicitEndpoint: false,
    modelId: 'custom-reasoner',
    saved: false,
    wireEffortPath: 'reasoning.effort'
  },
  { scenario: 'alias', id: 'zai', preset: 'zhipu', explicitEndpoint: true, modelId: 'custom-reasoner', saved: false },
  {
    scenario: 'derived preset',
    id: 'zai-copy',
    preset: 'zai',
    explicitEndpoint: true,
    modelId: 'custom-reasoner',
    saved: false
  }
]
it.each(cases.flatMap((entry) => [false, true].map((supportsStreaming) => ({ ...entry, supportsStreaming }))))(
  'omits custom probe effort and preserves presets: $scenario (stream=$supportsStreaming)',
  async ({ id, explicitEndpoint, modelId, saved, preset, supportsStreaming, wireEffortPath }) => {
    const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: id,
        presetProviderId: preset ?? null,
        name: 'Relay',
        apiKeys: [
          { id: 'first', key: 'other-key', isEnabled: true },
          { id: 'selected', key: 'fixture', isEnabled: true }
        ],
        orderKey: 'a0',
        defaultChatEndpoint: explicitEndpoint ? endpoint : null,
        endpointConfigs: { [endpoint]: { baseUrl: 'https://provider.test/v1' } }
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: `${id}::${modelId}`,
        providerId: id,
        modelId,
        name: 'Reasoner',
        orderKey: 'a0',
        presetModelId: modelId === 'qwen3-8-flash-next' ? modelId : null,
        capabilities: ['reasoning'],
        reasoning: {
          controls:
            modelId === 'qwen3-8-flash-next'
              ? undefined
              : [{ kind: 'effort', values: ['none', 'low', 'medium', 'xhigh'] }],
          defaultEffort: saved ? 'xhigh' : undefined
        },
        supportsStreaming
      })
      .run()
    const provider = providerService.getByProviderId(id)
    const model = modelService.getByKey(id, modelId)
    expect(provider.presetProviderId).toBe(preset)
    if (saved) {
      expect(model.userDefaultReasoningEffort).toBe('xhigh')
      if (modelId === 'qwen3-8-flash-next') expect(model.reasoning?.selectableEfforts).not.toContain('none')
      else expect(model.reasoning?.selectableEfforts).toContain('none')
    }
    const service = new (AiService as any)() as AiService
    let body: Record<string, unknown> | undefined
    const generateProbe: typeof service.generateText = async (request) => {
      expect(request.apiKeyOverride).toBe('fixture')
      const params = await buildAgentParams({
        request: {
          conversation: request.conversation,
          reasoningEffort: request.reasoningEffort,
          apiKeyOverride: request.apiKeyOverride,
          contextOwner: 'caller',
          disableTools: true
        },
        signal: undefined,
        provider,
        model
      })
      const captureSettings = {
        ...(params.sdkConfig.providerSettings as { name: string; baseURL: string }),
        fetch: (async (_input, init) => {
          body = JSON.parse(String(init?.body))
          throw new Error('captured')
        }) satisfies FetchFunction
      }
      const sdkModel =
        params.sdkConfig.providerId === 'openai'
          ? createOpenAI(captureSettings).responses(modelId)
          : createOpenAICompatible(captureSettings).chatModel(modelId)
      await expect(
        sdkModel[supportsStreaming ? 'doStream' : 'doGenerate']({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          providerOptions: params.options.providerOptions
        })
      ).rejects.toThrow('captured')
      return { text: 'ok', finishReason: 'stop' }
    }
    if (supportsStreaming) {
      vi.spyOn(
        service as unknown as { generateTextWithMode: typeof service.generateText },
        'generateTextWithMode'
      ).mockImplementation(generateProbe)
    } else {
      vi.spyOn(service, 'generateText').mockImplementation(generateProbe)
    }
    const selected = providerService.listApiKeyMetadata(id, { enabled: true }).find((item) => item.id === 'selected')!
    expect(selected.maskedKey).not.toBe('fixture')
    await service.checkModel({ uniqueModelId: `${id}::${modelId}`, keyId: selected.id })
    if (preset) {
      expect(body).toHaveProperty(wireEffortPath ?? 'reasoning_effort', 'none')
    } else {
      expect(body).not.toHaveProperty('reasoning_effort')
    }
    if (saved) expect(modelService.getByKey(id, modelId).userDefaultReasoningEffort).toBe('xhigh')
  }
)

it('keeps every seeded built-in associated with a preset after public projection', () => {
  new PresetProviderSeeder().run(dbh.db)
  const providers = providerService.list({})
  expect(providers.find((provider) => provider.id === 'openai')?.presetProviderId).toBe('openai')
  expect(providers.find((provider) => provider.id === 'zai')?.presetProviderId).toBe('zhipu')
  for (const provider of providers) {
    expect(provider.presetProviderId, provider.id).toBeDefined()
    expect(providerRegistryService.isRegistryProvider(provider.presetProviderId!), provider.id).toBe(true)
  }
})

it.each<{
  scenario: string
  baseUrl?: string
  extraHeaders?: Record<string, string>
  expectedBaseUrl: string
  expectedAuthorization?: string
}>([
  { scenario: 'the preset', expectedBaseUrl: 'https://ai-gateway.vercel.sh/v3/ai' },
  {
    scenario: 'the former preset',
    baseUrl: 'https://ai-gateway.vercel.sh/v1/ai',
    expectedBaseUrl: 'https://ai-gateway.vercel.sh/v3/ai'
  },
  {
    scenario: 'the former preset with a trailing slash',
    baseUrl: 'https://ai-gateway.vercel.sh/v1/ai/',
    expectedBaseUrl: 'https://ai-gateway.vercel.sh/v3/ai'
  },
  {
    scenario: 'the former preset with an explicit default HTTPS port',
    baseUrl: 'https://ai-gateway.vercel.sh:443/v1/ai',
    expectedBaseUrl: 'https://ai-gateway.vercel.sh/v3/ai'
  },
  {
    scenario: 'the former preset with an explicit default HTTPS port and trailing slash',
    baseUrl: 'https://ai-gateway.vercel.sh:443/v1/ai/',
    expectedBaseUrl: 'https://ai-gateway.vercel.sh/v3/ai'
  },
  {
    scenario: 'a non-default port on the official host',
    baseUrl: 'https://ai-gateway.vercel.sh:8443/v1/ai',
    expectedBaseUrl: 'https://ai-gateway.vercel.sh:8443/v1/ai'
  },
  {
    scenario: 'a custom proxy',
    baseUrl: 'https://gateway.test/v1/ai',
    expectedBaseUrl: 'https://gateway.test/v1/ai'
  },
  {
    scenario: 'a custom proxy with an explicit default HTTPS port',
    baseUrl: 'https://gateway.test:443/v1/ai',
    expectedBaseUrl: 'https://gateway.test:443/v1/ai'
  },
  {
    scenario: 'a custom proxy with a custom Authorization header',
    baseUrl: 'https://gateway.test/v1/ai',
    extraHeaders: { Authorization: 'Bearer custom-proxy-token' },
    expectedBaseUrl: 'https://gateway.test/v1/ai',
    expectedAuthorization: 'Bearer custom-proxy-token'
  }
])(
  'checks a Vercel Gateway configured with $scenario',
  async ({ baseUrl, extraHeaders, expectedBaseUrl, expectedAuthorization }) => {
    const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    const modelId = 'openai/gpt-6-luna'
    const uniqueModelId = `gateway::${modelId}` as const
    new PresetProviderSeeder().run(dbh.db)
    if (baseUrl || extraHeaders) {
      providerService.update('gateway', {
        ...(baseUrl ? { endpointConfigs: { [endpoint]: { baseUrl } } } : {}),
        ...(extraHeaders ? { providerSettings: { extraHeaders } } : {})
      })
      if (baseUrl) {
        expect(providerService.getByProviderId('gateway').endpointConfigs?.[endpoint]?.baseUrl).toBe(baseUrl)
      }
    }
    dbh.db
      .insert(userModelTable)
      .values({
        id: uniqueModelId,
        providerId: 'gateway',
        modelId,
        name: 'GPT-6 Luna',
        orderKey: 'a0',
        capabilities: [],
        supportsStreaming: false
      })
      .run()

    const fetch = vi.spyOn(net, 'fetch').mockResolvedValueOnce(
      Response.json({
        content: [{ type: 'text', text: 'ok' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } }
      })
    )
    const service = new (AiService as any)() as AiService
    await expect(service.checkModel({ uniqueModelId, apiKeyOverride: 'fixture' })).resolves.toEqual({
      latency: expect.any(Number)
    })
    const [url, init] = fetch.mock.lastCall ?? []
    expect(url).toBe(`${expectedBaseUrl}/language-model`)
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe(expectedAuthorization ?? 'Bearer fixture')
  }
)
