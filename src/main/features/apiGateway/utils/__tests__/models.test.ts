import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CHERRY_CLOUD_PROVIDER_ID,
  CHERRYAI_DEFAULT_MODEL_ID,
  CHERRYAI_PROVIDER_ID
} from '@shared/data/presets/cherryai'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

const mocks = vi.hoisted(() => ({
  getProvider: vi.fn(),
  getAuthConfig: vi.fn(),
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
          : application.get(name)
    }
  }
})

vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: mocks.getProvider,
    getAuthConfig: mocks.getAuthConfig,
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
      mocks.syncEntitledModelsIfStale.mockResolvedValue({ entitledModelIds: [cloudModel.id] })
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

    it('omits locally stored Cloud models after the account loses access', async () => {
      mocks.syncEntitledModelsIfStale.mockResolvedValue({ entitledModelIds: [] })
      expect((await getModels()).data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
    })

    it('keeps other providers available when the Cloud sync fails', async () => {
      mocks.syncEntitledModelsIfStale.mockRejectedValue(new Error('Cloud unavailable'))
      expect((await getModels()).data.map((model) => model.id)).toEqual(['openai:gpt-4o'])
    })

    it('returns other providers within one second even while the Cloud sync is pending', async () => {
      vi.useFakeTimers()
      try {
        const sync = Promise.withResolvers<{ entitledModelIds: string[] }>()
        mocks.syncEntitledModelsIfStale.mockReturnValue(sync.promise)
        const response = getModels()

        await vi.advanceTimersByTimeAsync(1_000)
        await expect(Promise.race([response, Promise.resolve(null)])).resolves.toEqual({
          object: 'list',
          data: [expect.objectContaining({ id: 'openai:gpt-4o' })]
        })

        sync.resolve({ entitledModelIds: [cloudModel.id] })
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

    // Fault evidence: on the pre-fix allocation the claimant's raw id was
    // reserved first, the advertised slug moved to `-2`, and exact lookup
    // routed the old saved address to the claimant.
    it('keeps an advertised readable address with its owner when a later provider claims it as a raw id', async () => {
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
      expect(catalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id).toBe(
        `${readableSegment}:Qwen3-32B`
      )
      await expect(resolveGatewayModelAddress(`${readableSegment}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })

      // The claimant is suffixed in the catalog and routable under its own slug.
      // Its legacyId must not be the raw-id address: that segment is the
      // owner's readable slug and resolves to the owner, not the claimant.
      const claimantEntry = catalog.find(({ model }) => model.providerId === claimantId)
      expect(claimantEntry?.apiModel.id).toBe(`${readableSegment}-2:Qwen3-32B`)
      expect(claimantEntry?.legacyId).toBe(`${readableSegment}-2:Qwen3-32B`)
      await expect(resolveGatewayModelAddress(`${readableSegment}-2:Qwen3-32B`)).resolves.toMatchObject({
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
    // (`mlx-serve~<uuid>` → `studio~<uuid>`), but an address saved or already
    // in flight under the old name must keep routing to the same owner — the
    // suffix is the owner's full id, so the stale name prefix is advisory.
    it('resolves a readable address saved before its provider was renamed', async () => {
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
      // The pre-rename spelling still resolves to the same provider and model.
      await expect(
        resolveGatewayModelAddress('mlx-serve~fae1d7524c88412092424968c74847b2:Qwen3-32B')
      ).resolves.toMatchObject({ providerId: uuidProviderId, uniqueModelId: uuidModel.id })
    })

    // Fault evidence: with the owner renamed (`mlx-serve` → `Studio`) and a
    // restored pre-validation claimant whose raw id equals the stale readable
    // segment, the pre-fix allocation let the claimant claim the freed
    // segment unsuffixed and map-first resolution routed the saved
    // pre-rename address to the claimant instead of its owner.
    it('keeps a pre-rename readable address with its owner when a restored claimant holds the stale segment', async () => {
      const staleSegment = 'mlx-serve~fae1d7524c88412092424968c74847b2'
      const claimantId = staleSegment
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

      const catalog = await getGatewayModelCatalog()
      expect(catalog.find(({ model }) => model.providerId === uuidProviderId)?.apiModel.id).toBe(
        'studio~fae1d7524c88412092424968c74847b2:Qwen3-32B'
      )
      const claimantEntry = catalog.find(({ model }) => model.providerId === claimantId)
      expect(claimantEntry?.apiModel.id).toBe(`${staleSegment}-2:Qwen3-32B`)
      expect(claimantEntry?.legacyId).toBe(`${staleSegment}-2:Qwen3-32B`)

      // The saved pre-rename address still routes to its owner, and the
      // claimant remains reachable under its suffixed address.
      await expect(resolveGatewayModelAddress(`${staleSegment}:Qwen3-32B`)).resolves.toMatchObject({
        providerId: uuidProviderId,
        uniqueModelId: uuidModel.id
      })
      await expect(resolveGatewayModelAddress(`${staleSegment}-2:Qwen3-32B`)).resolves.toMatchObject({
        providerId: claimantId,
        uniqueModelId: claimantModel.id
      })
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
