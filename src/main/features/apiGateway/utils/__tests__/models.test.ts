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
  getAuthConfigForRuntime: vi.fn(),
  listProviders: vi.fn(),
  listIdentities: vi.fn(),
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
    getAuthConfigForRuntime: mocks.getAuthConfigForRuntime,
    list: mocks.listProviders,
    listProviderIdentities: mocks.listIdentities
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
    mocks.getAuthConfigForRuntime.mockReturnValue({ type: 'api-key' })
    mocks.listProviders.mockReturnValue([
      { id: CHERRYAI_PROVIDER_ID, name: 'CherryAI' },
      { id: 'openai', name: 'OpenAI' }
    ])
    // The narrow identity projection mirrors the unfiltered provider list.
    mocks.listIdentities.mockImplementation(() => mocks.listProviders())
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
    mocks.getAuthConfigForRuntime.mockReturnValue({ type: 'oauth', accessToken: 'test-token' })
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

  describe('human-readable gateway ids (#27432)', () => {
    const uuidProviderId = 'fae1d752-4c88-4120-9242-4968c74847b2'
    const uuidModel = {
      id: `${uuidProviderId}::Qwen3-32B`,
      providerId: uuidProviderId,
      apiModelId: 'Qwen3-32B',
      name: 'Qwen3 32B',
      ownedBy: 'mlx-serve',
      capabilities: []
    }

    const allProviders = [
      { id: uuidProviderId, name: 'mlx-serve', isEnabled: true },
      { id: 'openai', name: 'OpenAI', isEnabled: true }
    ]

    beforeEach(() => {
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...allProviders]
        return allProviders.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        return [
          { id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', ownedBy: 'OpenAI', capabilities: [] }
        ]
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        if (providerId === uuidProviderId) return { id: uuidProviderId, name: 'mlx-serve', isEnabled: true }
        if (providerId === 'openai') return { id: 'openai', name: 'OpenAI', isEnabled: true }
        throw new Error(`Unknown provider ${providerId}`)
      })
    })

    it('lists a UUID provider under an owner-stable slug with the opaque id as legacyId', async () => {
      const catalog = await getGatewayModelCatalog()
      const entry = catalog.find(({ model }) => model.providerId === uuidProviderId)
      expect(entry?.apiModel.id).toBe('mlx-serve~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      expect(entry?.legacyId).toBe(`${uuidProviderId}:Qwen3-32B`)
      expect(entry?.apiModel.owned_by).toBe('mlx-serve')
      expect((await getModels()).data.map((model) => model.id)).toContain(
        'mlx-serve~fae1d7524c88412092424968c74847b2:Qwen3-32B'
      )
      expect((await getModels()).data.map((model) => model.id)).not.toContain(`${uuidProviderId}:Qwen3-32B`)
    })

    it('resolves both the readable slug and the legacy UUID address to the same model', async () => {
      const catalog = await getGatewayModelCatalog()
      const readableId = catalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id
      expect(readableId).toBe('mlx-serve~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      await expect(resolveGatewayModelAddress(readableId as string)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })
      await expect(resolveGatewayModelAddress(`${uuidProviderId}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })
    })

    // Fault evidence: an ASCII-only slugifier collapsed entirely Chinese
    // display names to `provider~<uuid>:<model>`, leaving the raw UUID as
    // the only distinguishing text between two such providers in a picker.
    it('lists Chinese-named UUID providers under their readable names and resolves each to its own provider', async () => {
      const otherProviderId = '0ae1d752-4c88-4120-9242-4968c74847b2'
      const otherModel = {
        id: `${otherProviderId}::Qwen3-32B`,
        providerId: otherProviderId,
        apiModelId: 'Qwen3-32B',
        name: 'Qwen3 32B',
        ownedBy: '云端工作室',
        capabilities: []
      }
      const providers = [
        { id: uuidProviderId, name: '本地工作室', isEnabled: true },
        { id: otherProviderId, name: '云端工作室', isEnabled: true },
        { id: 'openai', name: 'OpenAI', isEnabled: true }
      ]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...providers]
        return providers.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listIdentities.mockImplementation(() => [...providers])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        if (providerId === otherProviderId) return [otherModel]
        return [
          { id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', ownedBy: 'OpenAI', capabilities: [] }
        ]
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const catalog = await getGatewayModelCatalog()
      const localId = catalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id
      const cloudId = catalog.find(({ model }) => model.providerId === otherProviderId)?.apiModel.id
      expect(localId).toBe('本地工作室~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      expect(cloudId).toBe('云端工作室~0ae1d7524c88412092424968c74847b2:Qwen3-32B')
      await expect(resolveGatewayModelAddress(localId as string)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })
      await expect(resolveGatewayModelAddress(cloudId as string)).resolves.toMatchObject({
        providerId: otherProviderId,
        uniqueModelId: otherModel.id
      })
    })

    // Raw ids are senior to generated slugs: a restored claimant whose raw
    // id equals the UUID provider's would-be readable slug keeps resolving
    // exactly as its raw address did before readable slugs existed, and the
    // generated slug is suffixed in allocation instead of stealing it. Both
    // providers stay routable under their catalog addresses.
    it('keeps a restored raw-id claimant senior to a colliding readable slug', async () => {
      const readableSegment = 'mlx-serve~fae1d7524c88412092424968c74847b2'
      // Only possible in a restored pre-validation database: provider
      // creation now rejects ids containing the reserved `~` separator.
      const claimantId = readableSegment
      const claimantModel = {
        id: `${claimantId}::Qwen3-32B`,
        providerId: claimantId,
        apiModelId: 'Qwen3-32B',
        name: 'Claimant Qwen',
        ownedBy: 'Claimant',
        capabilities: []
      }
      const providers = [...allProviders, { id: claimantId, name: 'Claimant', isEnabled: true }]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...providers]
        return providers.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        if (providerId === claimantId) return [claimantModel]
        return [
          { id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', ownedBy: 'OpenAI', capabilities: [] }
        ]
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const catalog = await getGatewayModelCatalog()
      // The owner's generated slug would collide with the claimant's raw id,
      // so it is suffixed; the claimant keeps its exact raw segment.
      expect(catalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id).toBe(
        `${readableSegment}-2:Qwen3-32B`
      )
      await expect(resolveGatewayModelAddress(`${readableSegment}-2:Qwen3-32B`)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })

      const claimantEntry = catalog.find(({ model }) => model.providerId === claimantId)
      expect(claimantEntry?.apiModel.id).toBe(`${readableSegment}:Qwen3-32B`)
      expect(claimantEntry?.legacyId).toBe(`${readableSegment}:Qwen3-32B`)
      await expect(resolveGatewayModelAddress(`${readableSegment}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: claimantId,
        uniqueModelId: claimantModel.id
      })
    })

    // Fault evidence: with an exact-lookup fallthrough for `~` segments, a
    // readable-namespace segment the slug map did not claim would silently
    // route to a raw-id claimant instead of failing. The identity projection
    // here omits the claimant (as when it fails), so only exact lookup could
    // reach it — it must not.
    it('rejects a "~" segment the slug map does not claim instead of exact-matching a raw id', async () => {
      const claimantId = 'claimant~deadbeef'
      const claimantModel = {
        id: `${claimantId}::Qwen3-32B`,
        providerId: claimantId,
        apiModelId: 'Qwen3-32B',
        name: 'Claimant Qwen',
        ownedBy: 'Claimant',
        capabilities: []
      }
      const providers = [...allProviders, { id: claimantId, name: 'Claimant', isEnabled: true }]
      mocks.listIdentities.mockReturnValue([...allProviders])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        if (providerId === claimantId) return [claimantModel]
        return [
          { id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', ownedBy: 'OpenAI', capabilities: [] }
        ]
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      await expect(resolveGatewayModelAddress(`${claimantId}:Qwen3-32B`)).rejects.toMatchObject({ status: 400 })
      // A claimed readable slug still resolves normally.
      await expect(
        resolveGatewayModelAddress('mlx-serve~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      ).resolves.toMatchObject({ providerId: uuidProviderId, uniqueModelId: uuidModel.id })
    })

    // Fault evidence: renaming a UUID provider changes its advertised slug
    // (`mlx-serve~<uuid>` → `studio~<uuid>`). The pre-rename readable segment
    // is allocated to nobody afterwards and must fail closed: ownership of a
    // stale segment cannot be recovered from the current population (it is
    // indistinguishable from a deleted restored provider's raw address), so
    // suffix guessing could silently switch endpoints. The legacy raw-id
    // address is the rename-invariant form and keeps routing.
    it('rejects a readable address saved before its provider was renamed, while the legacy address still routes', async () => {
      const renamedProviders = [
        { id: uuidProviderId, name: 'Studio', isEnabled: true },
        { id: 'openai', name: 'OpenAI', isEnabled: true }
      ]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...renamedProviders]
        return renamedProviders.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listIdentities.mockImplementation(() => [...renamedProviders])
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = renamedProviders.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const catalog = await getGatewayModelCatalog()
      expect(catalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id).toBe(
        'studio~fae1d7524c88412092424968c74847b2:Qwen3-32B'
      )
      // The pre-rename spelling is unallocated after the rename: fail closed.
      await expect(
        resolveGatewayModelAddress('mlx-serve~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      ).rejects.toMatchObject({ status: 400 })
      // The current readable spelling and the legacy raw-id address route.
      await expect(
        resolveGatewayModelAddress('studio~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      ).resolves.toMatchObject({ providerId: uuidProviderId, uniqueModelId: uuidModel.id })
      await expect(resolveGatewayModelAddress(`${uuidProviderId}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })
    })

    // Fault evidence: with a restored claimant present before the rename,
    // the catalog advertises the claimant at its raw segment and the owner
    // at the suffixed variant. Reserving the owner's former segment for the
    // owner after the rename swapped both saved addresses on rename. Raw
    // seniority is unconditional, so the claimant's saved address keeps its
    // owner; the owner's freed suffixed variant is allocated to nobody and
    // fails closed (it is indistinguishable from a deleted claimant's raw
    // address) — the owner's legacy raw-id address still routes.
    it('keeps the claimant catalog address with its owner when a UUID provider with a restored claimant is renamed', async () => {
      const claimantSegment = 'mlx-serve~fae1d7524c88412092424968c74847b2'
      const claimantId = claimantSegment
      const claimantModel = {
        id: `${claimantId}::Qwen3-32B`,
        providerId: claimantId,
        apiModelId: 'Qwen3-32B',
        name: 'Claimant Qwen',
        ownedBy: 'Claimant',
        capabilities: []
      }
      const providers = [
        { id: uuidProviderId, name: 'mlx-serve', isEnabled: true },
        { id: 'openai', name: 'OpenAI', isEnabled: true },
        { id: claimantId, name: 'Claimant', isEnabled: true }
      ]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...providers]
        return providers.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listIdentities.mockImplementation(() => [...providers])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        if (providerId === claimantId) return [claimantModel]
        return [
          { id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', ownedBy: 'OpenAI', capabilities: [] }
        ]
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const beforeCatalog = await getGatewayModelCatalog()
      const savedOwnerAddress = beforeCatalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id
      const savedClaimantAddress = beforeCatalog.find(({ model }) => model.providerId === claimantId)?.apiModel.id
      expect(savedClaimantAddress).toBe(`${claimantSegment}:Qwen3-32B`)
      expect(savedOwnerAddress).toBe(`${claimantSegment}-2:Qwen3-32B`)

      providers[0] = { ...providers[0], name: 'Studio' }

      // The claimant's saved address keeps its owner on rename; the owner's
      // freed suffixed variant fails closed instead of switching or guessing.
      await expect(resolveGatewayModelAddress(savedOwnerAddress as string)).rejects.toMatchObject({ status: 400 })
      await expect(resolveGatewayModelAddress(`${uuidProviderId}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })
      await expect(resolveGatewayModelAddress(savedClaimantAddress as string)).resolves.toMatchObject({
        providerId: claimantId,
        uniqueModelId: claimantModel.id
      })

      const afterCatalog = await getGatewayModelCatalog()
      expect(afterCatalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id).toBe(
        'studio~fae1d7524c88412092424968c74847b2:Qwen3-32B'
      )
      const claimantEntry = afterCatalog.find(({ model }) => model.providerId === claimantId)
      expect(claimantEntry?.apiModel.id).toBe(`${claimantSegment}:Qwen3-32B`)
      expect(claimantEntry?.legacyId).toBe(`${claimantSegment}:Qwen3-32B`)
    })

    // Fault evidence: a restored claimant whose raw id is the suffixed
    // variant of another provider's would-be slug advertises that segment
    // itself. Deleting the claimant must make its saved address fail — no
    // suffix fallback may hand it to the suffix owner (Studio), which never
    // allocated that variant.
    it('rejects a deleted claimant suffixed address instead of switching to the suffix owner', async () => {
      const claimantId = 'work~fae1d7524c88412092424968c74847b2-2'
      const claimantModel = {
        id: `${claimantId}::Qwen3-32B`,
        providerId: claimantId,
        apiModelId: 'Qwen3-32B',
        name: 'Claimant Qwen',
        ownedBy: 'Claimant',
        capabilities: []
      }
      const providers = [
        { id: uuidProviderId, name: 'Studio', isEnabled: true },
        { id: claimantId, name: 'Claimant', isEnabled: true }
      ]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...providers]
        return providers.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listIdentities.mockImplementation(() => [...providers])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        if (providerId === claimantId) return [claimantModel]
        return []
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const beforeCatalog = await getGatewayModelCatalog()
      const savedClaimantAddress = beforeCatalog.find(({ model }) => model.providerId === claimantId)?.apiModel.id
      expect(savedClaimantAddress).toBe(`${claimantId}:Qwen3-32B`)
      await expect(resolveGatewayModelAddress(savedClaimantAddress as string)).resolves.toMatchObject({
        providerId: claimantId,
        uniqueModelId: claimantModel.id
      })

      providers.splice(
        providers.findIndex((provider) => provider.id === claimantId),
        1
      )

      await expect(resolveGatewayModelAddress(savedClaimantAddress as string)).rejects.toMatchObject({ status: 400 })
      // The suffix owner's own readable address is unaffected.
      await expect(
        resolveGatewayModelAddress('studio~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      ).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })
    })

    // Fault evidence (latest review): with a surviving base claimant whose
    // raw id is `work~<uuid>`, deleting the suffixed claimant `work~<uuid>-2`
    // must still make its saved address fail. A guard that only checked for
    // the base claimant's presence let the suffix fallback hand the deleted
    // provider's address to the UUID owner (Studio), which never advertised
    // it — the same segment is also what the owner would have advertised as
    // `work~<uuid>-2` before a rename, so ownership is unrecoverable from
    // the current population and resolution fails closed.
    it('rejects a deleted suffixed claimant address even when the base claimant survives', async () => {
      const baseClaimantId = 'work~fae1d7524c88412092424968c74847b2'
      const suffixedClaimantId = `${baseClaimantId}-2`
      const modelFor = (providerId: string) => ({
        id: `${providerId}::Qwen3-32B`,
        providerId,
        apiModelId: 'Qwen3-32B',
        name: 'Qwen3 32B',
        ownedBy: providerId,
        capabilities: []
      })
      const providers = [
        { id: uuidProviderId, name: 'Studio', isEnabled: true },
        { id: baseClaimantId, name: 'Restored A', isEnabled: true },
        { id: suffixedClaimantId, name: 'Restored B', isEnabled: true }
      ]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...providers]
        return providers.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listIdentities.mockImplementation(() => [...providers])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        if (providerId === baseClaimantId || providerId === suffixedClaimantId) return [modelFor(providerId)]
        return []
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const beforeCatalog = await getGatewayModelCatalog()
      const savedSuffixedAddress = beforeCatalog.find(({ model }) => model.providerId === suffixedClaimantId)?.apiModel
        .id
      expect(savedSuffixedAddress).toBe(`${suffixedClaimantId}:Qwen3-32B`)
      await expect(resolveGatewayModelAddress(savedSuffixedAddress as string)).resolves.toMatchObject({
        providerId: suffixedClaimantId,
        uniqueModelId: `${suffixedClaimantId}::Qwen3-32B`
      })

      providers.splice(
        providers.findIndex((provider) => provider.id === suffixedClaimantId),
        1
      )

      await expect(resolveGatewayModelAddress(savedSuffixedAddress as string)).rejects.toMatchObject({ status: 400 })
      // The surviving providers' own addresses are unaffected.
      await expect(resolveGatewayModelAddress(`${baseClaimantId}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: baseClaimantId,
        uniqueModelId: `${baseClaimantId}::Qwen3-32B`
      })
      await expect(
        resolveGatewayModelAddress('studio~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      ).resolves.toMatchObject({ providerId: uuidProviderId, uniqueModelId: uuidModel.id })
    })

    // The deletion guarantee is conditional on the segment staying
    // unallocated: with the UUID owner itself named Work, its allocation
    // skips both raw claimants (`work~<uuid>` and `work~<uuid>-2`) and
    // advertises `work~<uuid>-3`. Deleting the `-2` claimant frees exactly
    // the owner's next candidate, so the owner allocates `work~<uuid>-2`
    // immediately: the deleted claimant's saved address then routes to the
    // owner, and the owner's previously advertised `-3` variant (now
    // unallocated) fails closed. This is the restored-pre-validation
    // limitation the docs scope to "segment remains unallocated".
    it('allocates a freed suffixed claimant segment to the surviving Work owner on deletion', async () => {
      const baseClaimantId = 'work~fae1d7524c88412092424968c74847b2'
      const suffixedClaimantId = `${baseClaimantId}-2`
      const modelFor = (providerId: string) => ({
        id: `${providerId}::Qwen3-32B`,
        providerId,
        apiModelId: 'Qwen3-32B',
        name: 'Qwen3 32B',
        ownedBy: providerId,
        capabilities: []
      })
      const providers = [
        { id: uuidProviderId, name: 'Work', isEnabled: true },
        { id: baseClaimantId, name: 'Restored A', isEnabled: true },
        { id: suffixedClaimantId, name: 'Restored B', isEnabled: true }
      ]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...providers]
        return providers.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listIdentities.mockImplementation(() => [...providers])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        if (providerId === baseClaimantId || providerId === suffixedClaimantId) return [modelFor(providerId)]
        return []
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const beforeCatalog = await getGatewayModelCatalog()
      const savedSuffixedAddress = beforeCatalog.find(({ model }) => model.providerId === suffixedClaimantId)?.apiModel
        .id
      const savedOwnerAddress = beforeCatalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id
      expect(savedSuffixedAddress).toBe(`${suffixedClaimantId}:Qwen3-32B`)
      expect(savedOwnerAddress).toBe(`${baseClaimantId}-3:Qwen3-32B`)
      await expect(resolveGatewayModelAddress(savedOwnerAddress as string)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })

      providers.splice(
        providers.findIndex((provider) => provider.id === suffixedClaimantId),
        1
      )

      // The freed `-2` segment is now allocated to the Work owner, which
      // advertises it in the catalog; the deleted claimant's saved address
      // therefore routes to the owner, and the owner's former `-3` variant
      // is unallocated and fails closed.
      const afterCatalog = await getGatewayModelCatalog()
      expect(afterCatalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id).toBe(
        savedSuffixedAddress
      )
      await expect(resolveGatewayModelAddress(savedSuffixedAddress as string)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })
      await expect(resolveGatewayModelAddress(savedOwnerAddress as string)).rejects.toMatchObject({ status: 400 })
      // The surviving base claimant keeps its exact segment.
      await expect(resolveGatewayModelAddress(`${baseClaimantId}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: baseClaimantId,
        uniqueModelId: `${baseClaimantId}::Qwen3-32B`
      })
    })

    // Fault evidence: a restored raw id whose suffix matches a UUID owner
    // but whose prefix slug generation could never emit (`qa_team`, where
    // slugification yields `qa-team`) must keep resolving to itself exactly
    // as before readable slugs existed — not to the suffix owner solely by
    // suffix resemblance.
    it('keeps a restored raw id with a non-slugified prefix routed to itself', async () => {
      const claimantId = 'qa_team~fae1d7524c88412092424968c74847b2'
      const claimantModel = {
        id: `${claimantId}::Qwen3-32B`,
        providerId: claimantId,
        apiModelId: 'Qwen3-32B',
        name: 'Claimant Qwen',
        ownedBy: 'Claimant',
        capabilities: []
      }
      const providers = [
        { id: uuidProviderId, name: 'QA Team', isEnabled: true },
        { id: claimantId, name: 'Claimant', isEnabled: true }
      ]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...providers]
        return providers.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listIdentities.mockImplementation(() => [...providers])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        if (providerId === claimantId) return [claimantModel]
        return []
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const catalog = await getGatewayModelCatalog()
      expect(catalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id).toBe(
        'qa-team~fae1d7524c88412092424968c74847b2:Qwen3-32B'
      )
      expect(catalog.find(({ model }) => model.providerId === claimantId)?.apiModel.id).toBe(`${claimantId}:Qwen3-32B`)
      await expect(resolveGatewayModelAddress(`${claimantId}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: claimantId,
        uniqueModelId: claimantModel.id
      })
      await expect(
        resolveGatewayModelAddress('qa-team~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      ).resolves.toMatchObject({ providerId: uuidProviderId, uniqueModelId: uuidModel.id })
    })

    // Fault evidence: providers whose ids differ only by case are distinct
    // records with distinct exact-case slugs. After the uppercase provider
    // is renamed, its previous readable segment is allocated to nobody and
    // fails closed — never transferring to the lowercase sibling sharing
    // the case-folded suffix. Its current slug and legacy address route.
    it('keeps case-variant UUID providers distinct when the uppercase provider is renamed', async () => {
      const upperProviderId = 'FAE1D752-4C88-4120-9242-4968C74847B2'
      const upperModel = {
        id: `${upperProviderId}::Qwen3-32B`,
        providerId: upperProviderId,
        apiModelId: 'Qwen3-32B',
        name: 'Upper Qwen',
        ownedBy: 'Beta',
        capabilities: []
      }
      const providers = [
        { id: uuidProviderId, name: 'Alpha', isEnabled: true },
        { id: upperProviderId, name: 'Beta', isEnabled: true }
      ]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...providers]
        return providers.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listIdentities.mockImplementation(() => [...providers])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [uuidModel]
        if (providerId === upperProviderId) return [upperModel]
        return []
      })
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const catalog = await getGatewayModelCatalog()
      const savedAddress = catalog.find(({ model }) => model.providerId === upperProviderId)?.apiModel.id
      expect(savedAddress).toBe('beta~FAE1D7524C88412092424968C74847B2:Qwen3-32B')

      providers[1] = { ...providers[1], name: 'Alpha' }
      await expect(resolveGatewayModelAddress(savedAddress as string)).rejects.toMatchObject({ status: 400 })
      await expect(
        resolveGatewayModelAddress('alpha~FAE1D7524C88412092424968C74847B2:Qwen3-32B')
      ).resolves.toMatchObject({ providerId: upperProviderId, uniqueModelId: upperModel.id })
      await expect(resolveGatewayModelAddress(`${upperProviderId}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: upperProviderId,
        uniqueModelId: upperModel.id
      })
      await expect(
        resolveGatewayModelAddress('alpha~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      ).resolves.toMatchObject({ providerId: uuidProviderId, uniqueModelId: uuidModel.id })
    })

    // Fault evidence: case-folded allocation claimed `Corp-2` as the slug of
    // the `Corp` provider, which then exactly matched the `Corp-2` provider's
    // raw id and routed to the wrong provider. Case-sensitive allocation
    // keeps every provider on its own raw segment.
    it('routes case-variant raw ids to their own providers', async () => {
      const providers = [
        { id: 'corp', name: 'corp', isEnabled: true },
        { id: 'Corp', name: 'Corp', isEnabled: true },
        { id: 'Corp-2', name: 'Corp-2', isEnabled: true }
      ]
      mocks.listProviders.mockImplementation((query?: { enabled?: boolean }) => {
        if (query?.enabled === undefined) return [...providers]
        return providers.filter((provider) => provider.isEnabled === query.enabled)
      })
      mocks.listIdentities.mockImplementation(() => [...providers])
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => [
        {
          id: `${providerId}::M`,
          providerId,
          apiModelId: 'M',
          name: 'M',
          ownedBy: providerId,
          capabilities: []
        }
      ])
      mocks.getProvider.mockImplementation((providerId: string) => {
        const found = providers.find((provider) => provider.id === providerId)
        if (found) return found
        throw new Error(`Unknown provider ${providerId}`)
      })

      const catalog = await getGatewayModelCatalog()
      expect(catalog.map(({ apiModel }) => apiModel.id).sort()).toEqual(['Corp-2:M', 'Corp:M', 'corp:M'])
      for (const provider of providers) {
        await expect(resolveGatewayModelAddress(`${provider.id}:M`)).resolves.toMatchObject({
          providerId: provider.id,
          uniqueModelId: `${provider.id}::M`
        })
      }
    })

    // Only the generated provider segment is guaranteed free of "@": native
    // api model ids keep their own punctuation verbatim after the first ":"
    // (e.g. Vertex AI's `claude-fable-5@default`), and such ids must still
    // list and round-trip. A hostname-like "@host" can therefore only ever
    // have come from the provider segment, which is slugified.
    it('never emits "@" in a provider segment, but preserves "@" in a native model id', async () => {
      const atModel = {
        ...uuidModel,
        id: `${uuidProviderId}::claude-fable-5@default`,
        apiModelId: 'claude-fable-5@default'
      }
      mocks.listModels.mockImplementation(({ providerId }: { providerId: string }) => {
        if (providerId === uuidProviderId) return [atModel]
        return [
          { id: 'openai::gpt-4o', providerId: 'openai', apiModelId: 'gpt-4o', ownedBy: 'OpenAI', capabilities: [] }
        ]
      })

      const response = await getModels()
      for (const model of response.data) {
        expect(model.id.split(':')[0]).not.toContain('@')
      }
      const listed = response.data.map((model) => model.id)
      expect(listed).toContain('mlx-serve~fae1d7524c88412092424968c74847b2:claude-fable-5@default')
      await expect(
        resolveGatewayModelAddress('mlx-serve~fae1d7524c88412092424968c74847b2:claude-fable-5@default')
      ).resolves.toMatchObject({ providerId: uuidProviderId, uniqueModelId: atModel.id })
    })
  })
})
