import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CHERRY_CLOUD_PROVIDER_ID,
  CHERRYAI_DEFAULT_MODEL_ID,
  CHERRYAI_PROVIDER_ID
} from '@shared/data/presets/cherryai'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

const mocks = vi.hoisted(() => ({
  scope: vi.fn(),
  getProvider: vi.fn(),
  getAuthConfig: vi.fn(),
  listProviders: vi.fn(),
  listModels: vi.fn(),
  syncEntitledModelsIfStale: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const { application, ...rest } = mockApplicationFactory()
  return {
    ...rest,
    application: {
      ...application,
      get: (name: Parameters<typeof application.get>[0]) =>
        name === 'CherryCloudService'
          ? { syncEntitledModelsIfStale: mocks.syncEntitledModelsIfStale }
          : name === 'ApiGatewayService'
            ? {
                isInternalRequest: (headers: Headers) => headers.has('x-api-key'),
                getAgentSessionId: () => undefined,
                getCredentialScope: mocks.scope
              }
            : application.get(name)
    }
  }
})

vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: mocks.getProvider,
    getAuthConfig: mocks.getAuthConfig,
    list: mocks.listProviders
  }
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: {
    list: mocks.listModels
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))
  }
}))

import { readGatewayRequest, resolveGatewayRequest } from '../../gatewayRequest'
import { getGatewayModelCatalog, getModels, resolveGatewayModelAddress } from '../models'

describe('api gateway model listing', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getProvider.mockReturnValue({ id: 'openai', name: 'OpenAI', isEnabled: true })
    mocks.getAuthConfig.mockReturnValue({ type: 'api-key' })
    mocks.listProviders.mockReturnValue([
      { id: CHERRYAI_PROVIDER_ID, name: 'CherryAI' },
      { id: 'openai', name: 'OpenAI' }
    ])
    mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
      if (providerId === CHERRYAI_PROVIDER_ID) {
        return [
          {
            id: 'cherryai::qwen',
            providerId: CHERRYAI_PROVIDER_ID,
            apiModelId: CHERRYAI_DEFAULT_MODEL_ID,
            ownedBy: 'CherryAI',
            capabilities: []
          }
        ]
      }

      return [
        {
          id: 'openai::gpt-4o',
          providerId: 'openai',
          apiModelId: 'gpt-4o',
          name: 'Work Chat',
          ownedBy: 'OpenAI',
          capabilities: []
        }
      ]
    })
  })

  it('does not expose the managed CherryAI default model', async () => {
    const response = await getModels()

    expect(response.data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
  })

  it('provides the configured display name for the gateway UI without adding it to the HTTP catalog', async () => {
    const [{ name, apiModel }] = await getGatewayModelCatalog()
    expect(name).toBe('Work Chat')
    expect(apiModel.id).toBe('openai:gpt-4o')
    expect((await getModels()).data[0]).not.toHaveProperty('name')
  })

  it.each([true, false])('reports missing OAuth credentials even when provider enabled=%s', async (isEnabled) => {
    mocks.getProvider.mockReturnValue({
      id: 'openai-codex',
      name: 'OpenAI Codex',
      isEnabled,
      authMethods: ['oauth']
    })
    await expect(resolveGatewayModelAddress('openai-codex:gpt-6.1-terra', true)).rejects.toMatchObject({
      statusCode: 401,
      providerId: 'openai-codex',
      message: expect.stringContaining('Authentication required for provider "openai-codex".')
    })
  })

  it('does not mistake a disabled signed-in provider for missing authentication', async () => {
    mocks.getProvider.mockReturnValue({ id: 'openai-codex', isEnabled: false, authMethods: ['oauth'] })
    mocks.getAuthConfig.mockReturnValue({ type: 'oauth', accessToken: 'test-token' })
    await expect(resolveGatewayModelAddress('openai-codex:gpt-6.1-terra', true)).rejects.toMatchObject({ status: 400 })
  })

  it('keeps API-key routes usable for providers that also offer OAuth', async () => {
    mocks.getProvider.mockReturnValue({ id: 'openai', isEnabled: true, authMethods: ['api-key', 'oauth'] })
    await expect(resolveGatewayModelAddress('openai:gpt-4o', true)).resolves.toMatchObject({
      uniqueModelId: 'openai::gpt-4o'
    })
  })

  it('surfaces the resolved model record for provider-option translation', async () => {
    const resolvedModel = {
      id: 'openai::gpt-4o',
      providerId: 'openai',
      apiModelId: 'gpt-4o',
      ownedBy: 'OpenAI',
      capabilities: [],
      isEnabled: true
    }
    mocks.listModels.mockReturnValue([resolvedModel])

    await expect(resolveGatewayModelAddress('openai:gpt-4o')).resolves.toMatchObject({
      providerId: 'openai',
      apiModelId: 'gpt-4o',
      uniqueModelId: 'openai::gpt-4o',
      model: resolvedModel
    })
  })

  it.each([
    'openai:gpt-4o [1M]',
    'openai:gpt-4o [1m]',
    'openai:gpt-4o[1M]',
    'openai:gpt-4o ' // Claude Code strips the bracket token from a spaced marker but keeps the space
  ])('resolves %j to the bare model id (Coding Partner 1M marker)', async (address) => {
    const resolvedModel = { id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', capabilities: [] }
    mocks.listModels.mockReturnValue([resolvedModel])

    await expect(resolveGatewayModelAddress(address)).resolves.toMatchObject({
      apiModelId: 'gpt-4o',
      uniqueModelId: 'openai::gpt-4o'
    })
  })

  it('prefers a model whose id itself carries the [1m] suffix', async () => {
    mocks.listModels.mockReturnValue([
      { id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', capabilities: [] },
      { id: 'openai::gpt-4o[1m]', providerId: 'openai', apiModelId: 'gpt-4o[1m]', capabilities: [] }
    ])

    await expect(resolveGatewayModelAddress('openai:gpt-4o[1m]')).resolves.toMatchObject({
      uniqueModelId: 'openai::gpt-4o[1m]'
    })
  })

  it('resolves eligible internal aliases to the original wire model and preserves exact precedence', async () => {
    const dotted = {
      id: 'copilot::claude-opus-5.5',
      providerId: 'copilot',
      apiModelId: 'claude-opus-5.5',
      capabilities: []
    }
    const dashed = {
      id: 'copilot::claude-opus-5-5',
      providerId: 'copilot',
      apiModelId: 'claude-opus-5-5',
      capabilities: []
    }
    const marked = { ...dashed, id: 'copilot::claude-opus-5-5[1m]', apiModelId: 'claude-opus-5-5[1m]' }
    mocks.listModels.mockReturnValue([dotted])
    for (const suffix of ['', '[1m]']) {
      await expect(resolveGatewayModelAddress(`copilot:claude-opus-5-5${suffix}`, true)).resolves.toMatchObject({
        apiModelId: 'claude-opus-5.5',
        responseApiModelId: 'claude-opus-5-5',
        uniqueModelId: dotted.id,
        model: dotted
      })
    }
    await expect(resolveGatewayModelAddress('copilot:claude-opus-5-5')).rejects.toThrow('not available')
    await expect(resolveGatewayModelAddress('copilot:claude-opus-5.5')).resolves.toMatchObject({ model: dotted })
    for (const rows of [
      [dotted, dashed, marked],
      [marked, dashed, dotted]
    ]) {
      mocks.listModels.mockReturnValue(rows)
      for (const model of [dashed, dotted]) {
        const exact = await resolveGatewayModelAddress(`copilot:${model.apiModelId}`, true)
        expect(exact).toMatchObject({ model })
        expect(exact.responseApiModelId).toBeUndefined()
      }
      await expect(resolveGatewayModelAddress('copilot:claude-opus-5-5[1m]', true)).resolves.toMatchObject({
        model: marked
      })
    }
  })

  it('rejects ambiguous aliases while preserving each literal address', async () => {
    const lower = {
      id: 'copilot::claude-opus-5.5',
      providerId: 'copilot',
      apiModelId: 'claude-opus-5.5',
      capabilities: []
    }
    const upper = { ...lower, id: 'copilot::CLAUDE-OPUS-5.5', apiModelId: 'CLAUDE-OPUS-5.5' }
    mocks.listModels.mockReturnValue([lower, upper])

    await expect(resolveGatewayModelAddress('copilot:claude-opus-5-5', true)).rejects.toThrow('not available')
    await expect(resolveGatewayModelAddress('copilot:claude-opus-5.5', true)).resolves.toMatchObject({ model: lower })
    await expect(resolveGatewayModelAddress('copilot:CLAUDE-OPUS-5.5', true)).resolves.toMatchObject({ model: upper })
  })

  // The listing shares isPublicGatewayRoutableModel with the renderer's gateway picker: it must never
  // advertise a model the proxy cannot route (non-chat classes, un-addressable provider ids).
  it('does not expose non-chat (audio/video/transcription) models', async () => {
    mocks.listProviders.mockReturnValue([{ id: 'openai', name: 'OpenAI' }])
    mocks.listModels.mockImplementation(() => [
      { id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', ownedBy: 'OpenAI', capabilities: [] },
      {
        id: 'openai::tts-1',
        providerId: 'openai',
        apiModelId: 'tts-1',
        ownedBy: 'OpenAI',
        capabilities: [MODEL_CAPABILITY.AUDIO_GENERATION]
      },
      {
        id: 'openai::whisper-1',
        providerId: 'openai',
        apiModelId: 'whisper-1',
        ownedBy: 'OpenAI',
        capabilities: [MODEL_CAPABILITY.AUDIO_TRANSCRIPT]
      },
      {
        id: 'openai::sora',
        providerId: 'openai',
        apiModelId: 'sora',
        ownedBy: 'OpenAI',
        capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION]
      }
    ])

    const response = await getModels()

    expect(response.data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
  })

  it('does not expose models of a provider id containing ":" (un-addressable through the gateway)', async () => {
    mocks.listProviders.mockReturnValue([{ id: 'corp:west', name: 'Corp West' }])
    mocks.listModels.mockImplementation(() => [
      { id: 'corp:west::gpt-4o', providerId: 'corp:west', apiModelId: 'gpt-4o', ownedBy: 'Corp', capabilities: [] }
    ])

    const response = await getModels()

    expect(response.data).toEqual([])
  })

  it('keeps valid models when another provider id contains ":"', async () => {
    mocks.listProviders.mockReturnValue([
      { id: 'corp:west', name: 'Corp West' },
      { id: 'openai', name: 'OpenAI' }
    ])
    mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
      if (providerId === 'corp:west') {
        return [
          {
            id: 'corp:west::gpt-4o',
            providerId: 'corp:west',
            apiModelId: 'gpt-4o',
            ownedBy: 'Corp',
            capabilities: []
          }
        ]
      }
      return [
        {
          id: 'openai::gpt-4o',
          providerId: 'openai',
          apiModelId: 'gpt-4o',
          ownedBy: 'OpenAI',
          capabilities: []
        }
      ]
    })

    const response = await getModels()

    expect(response.data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
  })

  it('keeps valid models when another provider lookup throws', async () => {
    mocks.listProviders.mockReturnValue([
      { id: 'broken', name: 'Broken' },
      { id: 'openai', name: 'OpenAI' }
    ])
    mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
      if (providerId === 'broken') {
        throw new Error('provider lookup failed')
      }
      return [
        {
          id: 'openai::gpt-4o',
          providerId: 'openai',
          apiModelId: 'gpt-4o',
          ownedBy: 'OpenAI',
          capabilities: []
        }
      ]
    })

    const response = await getModels()

    expect(response.data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
  })

  // Reviewer A1: an external-cli provider (e.g. claude-code) authenticates via its own CLI login,
  // not an app-side key, so the proxy's AI-SDK path cannot call it. Its chat models pass the routable
  // predicate but must never be advertised, or a client that picks them from /v1/models fails auth.
  it('does not expose models of an external-cli provider (authMethods: ["external-cli"])', async () => {
    mocks.listProviders.mockReturnValue([
      { id: 'claude-code', name: 'Claude Code', authMethods: ['external-cli'] },
      { id: 'openai', name: 'OpenAI' }
    ])
    mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
      if (providerId === 'claude-code') {
        return [
          {
            id: 'claude-code::sonnet',
            providerId: 'claude-code',
            apiModelId: 'sonnet',
            ownedBy: 'Anthropic',
            capabilities: []
          }
        ]
      }
      return [{ id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', ownedBy: 'OpenAI', capabilities: [] }]
    })

    const response = await getModels()

    expect(response.data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
  })

  describe('Cherry Cloud module availability', () => {
    const cloudModel = {
      id: `${CHERRY_CLOUD_PROVIDER_ID}::deepseek-free`,
      providerId: CHERRY_CLOUD_PROVIDER_ID,
      apiModelId: 'deepseek-free',
      ownedBy: 'CherryAI',
      capabilities: []
    }

    beforeEach(() => {
      mocks.syncEntitledModelsIfStale.mockResolvedValue({
        entitledModelIds: [cloudModel.id],
        gatewayAvailableModelIds: [cloudModel.id]
      })
      mocks.listProviders.mockReturnValue([
        { id: CHERRY_CLOUD_PROVIDER_ID, name: 'CherryAI', isEnabled: true },
        { id: 'openai', name: 'OpenAI', isEnabled: true }
      ])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) =>
        providerId === CHERRY_CLOUD_PROVIDER_ID
          ? [cloudModel]
          : [{ id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', ownedBy: 'OpenAI', capabilities: [] }]
      )
      mocks.getProvider.mockReturnValue({ id: CHERRY_CLOUD_PROVIDER_ID, name: 'CherryAI', isEnabled: true })
    })

    it('lists and resolves Cherry Cloud models through the public gateway', async () => {
      const response = await getModels()
      expect(response.data.map((model) => model.id)).toEqual([
        `${CHERRY_CLOUD_PROVIDER_ID}:deepseek-free`,
        'openai:gpt-4o'
      ])

      await expect(resolveGatewayModelAddress(`${CHERRY_CLOUD_PROVIDER_ID}:deepseek-free`)).resolves.toMatchObject({
        model: cloudModel
      })
    })

    it('serves Cherry Cloud models to internal requests', async () => {
      await expect(
        resolveGatewayModelAddress(`${CHERRY_CLOUD_PROVIDER_ID}:deepseek-free`, true)
      ).resolves.toMatchObject({ model: cloudModel })
    })

    const address = `${CHERRY_CLOUD_PROVIDER_ID}:deepseek-free`
    const request = (internal: boolean) => ({
      params: { model: address, messages: [] },
      requestHeaders: new Headers(internal ? { 'x-api-key': 'internal' } : {})
    })

    it('checks the final Cloud model for public and scoped requests, including PDF and continuations', async () => {
      mocks.syncEntitledModelsIfStale.mockResolvedValue({
        entitledModelIds: [cloudModel.id],
        gatewayAvailableModelIds: []
      })
      expect((await getModels()).data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
      const external = request(false)
      await expect(resolveGatewayRequest(external, readGatewayRequest(external))).rejects.toMatchObject({ status: 400 })

      const internal = request(true)
      mocks.scope.mockReturnValue({ paths: ['/v1/chat/completions'], model: address })
      const incoming = readGatewayRequest(internal)
      const target = await resolveGatewayModelAddress(address, true)
      await expect(resolveGatewayRequest(internal, incoming, undefined, target)).rejects.toMatchObject({ status: 400 })
      await expect(
        resolveGatewayRequest(
          internal,
          { ...incoming, modelString: 'openai:gpt-4o' },
          {
            source: { modelAddress: address },
            routeId: 'replay'
          }
        )
      ).rejects.toMatchObject({ status: 400 })

      mocks.scope.mockReturnValue({ paths: ['/v1/messages'], model: address, agentSessionId: 'code' })
      await expect(resolveGatewayRequest(internal, readGatewayRequest(internal))).rejects.toMatchObject({ status: 400 })
      mocks.scope.mockReturnValue(undefined)
      await expect(resolveGatewayRequest(internal, readGatewayRequest(internal))).resolves.toMatchObject({
        uniqueModelId: cloudModel.id
      })
    })

    it('allows public and scoped generation for an opened model', async () => {
      const external = request(false)
      await expect(resolveGatewayRequest(external, readGatewayRequest(external))).resolves.toMatchObject({
        uniqueModelId: cloudModel.id
      })
      const internal = request(true)
      mocks.scope.mockReturnValueOnce({ paths: ['/v1/chat/completions'], model: address })
      await expect(resolveGatewayRequest(internal, readGatewayRequest(internal))).resolves.toMatchObject({
        uniqueModelId: cloudModel.id
      })
    })

    it('resolves a Cloud model for token estimates without waiting on the Cloud sync', async () => {
      mocks.syncEntitledModelsIfStale.mockReturnValue(new Promise(() => undefined))

      await expect(
        resolveGatewayModelAddress(`${CHERRY_CLOUD_PROVIDER_ID}:deepseek-free`, false)
      ).resolves.toMatchObject({ model: cloudModel })
      expect(mocks.syncEntitledModelsIfStale).not.toHaveBeenCalled()
    })

    it('opens no Cloud model to gateway clients while the gateway catalog is unreadable', async () => {
      mocks.syncEntitledModelsIfStale.mockResolvedValue({
        entitledModelIds: [cloudModel.id],
        gatewayAvailableModelIds: null
      })
      expect((await getModels()).data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
      await expect(resolveGatewayRequest(request(false), readGatewayRequest(request(false)))).rejects.toMatchObject({
        status: 400
      })

      mocks.syncEntitledModelsIfStale.mockRejectedValue(new Error('Cloud unavailable'))
      await expect(resolveGatewayRequest(request(false), readGatewayRequest(request(false)))).rejects.toMatchObject({
        status: 400
      })
    })

    it('omits locally stored Cloud models after the account loses access', async () => {
      mocks.syncEntitledModelsIfStale.mockResolvedValue({ entitledModelIds: [], gatewayAvailableModelIds: [] })
      expect((await getModels()).data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
    })

    it('keeps other providers available when the Cloud sync fails', async () => {
      mocks.syncEntitledModelsIfStale.mockRejectedValue(new Error('Cloud unavailable'))
      expect((await getModels()).data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
    })

    it('returns other providers within one second even while the Cloud sync is pending', async () => {
      vi.useFakeTimers()
      try {
        const sync = Promise.withResolvers<{ entitledModelIds: string[]; gatewayAvailableModelIds: string[] }>()
        mocks.syncEntitledModelsIfStale.mockReturnValue(sync.promise)
        const response = getModels()

        await vi.advanceTimersByTimeAsync(1_000)
        await expect(Promise.race([response, Promise.resolve(null)])).resolves.toEqual({
          object: 'list',
          data: [expect.objectContaining({ id: 'openai:gpt-4o' })]
        })

        sync.resolve({ entitledModelIds: [cloudModel.id], gatewayAvailableModelIds: [cloudModel.id] })
        expect((await getModels()).data.map((model) => model.id)).toContain(`${CHERRY_CLOUD_PROVIDER_ID}:deepseek-free`)
      } finally {
        vi.useRealTimers()
      }
    })
  })
})
