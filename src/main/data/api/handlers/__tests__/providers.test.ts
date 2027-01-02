import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  createMock,
  listMock,
  getByProviderIdMock,
  updateMock,
  deleteMock,
  getApiKeysMock,
  addApiKeyMock,
  replaceApiKeysMock,
  getAuthConfigMock,
  updateApiKeyMock,
  deleteApiKeyMock,
  getProviderPresetMock,
  moveMock,
  reorderMock
} = vi.hoisted(() => ({
  createMock: vi.fn(),
  listMock: vi.fn(),
  getByProviderIdMock: vi.fn(),
  updateMock: vi.fn(),
  deleteMock: vi.fn(),
  getApiKeysMock: vi.fn(),
  addApiKeyMock: vi.fn(),
  replaceApiKeysMock: vi.fn(),
  getAuthConfigMock: vi.fn(),
  updateApiKeyMock: vi.fn(),
  deleteApiKeyMock: vi.fn(),
  getProviderPresetMock: vi.fn(),
  moveMock: vi.fn(),
  reorderMock: vi.fn()
}))

vi.mock('@data/services/ProviderRegistryService', () => ({
  providerRegistryService: {
    getProviderPreset: getProviderPresetMock
  }
}))

vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    create: createMock,
    list: listMock,
    getByProviderId: getByProviderIdMock,
    update: updateMock,
    delete: deleteMock,
    listApiKeyMetadata: getApiKeysMock,
    addApiKey: addApiKeyMock,
    replaceApiKeys: replaceApiKeysMock,
    getAuthConfigMetadata: getAuthConfigMock,
    updateApiKey: updateApiKeyMock,
    deleteApiKey: deleteApiKeyMock,
    move: moveMock,
    reorder: reorderMock
  }
}))

import { providerHandlers } from '../providers'

describe('providerHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    getByProviderIdMock.mockReset().mockImplementation((providerId: string) => ({ id: providerId }))
  })

  describe('/providers', () => {
    it('accepts a minimal create payload without DB-managed fields', async () => {
      createMock.mockReturnValueOnce({
        id: 'custom-provider',
        name: 'CherryAI',
        defaultChatEndpoint: 'openai-chat-completions',
        apiKeys: [],
        authType: 'api-key',
        reportsActualCost: false,
        settings: {},
        isEnabled: true
      })

      const body = {
        providerId: 'custom-provider',
        name: 'CherryAI',
        defaultChatEndpoint: 'openai-chat-completions'
      }

      const result = await providerHandlers['/providers'].POST({ body } as never)

      expect(createMock).toHaveBeenCalledWith(body)
      expect(result).toMatchObject({
        id: 'custom-provider',
        name: 'CherryAI'
      })
    })

    it('rejects unknown create fields before calling the service', async () => {
      await expect(
        providerHandlers['/providers'].POST({
          body: {
            providerId: 'custom-provider',
            name: 'CherryAI',
            createdAt: Date.now()
          }
        } as never)
      ).rejects.toThrow()

      expect(createMock).not.toHaveBeenCalled()
    })
  })

  describe('/providers/:providerId', () => {
    it('delegates PATCH to providerService.update with parsed body', async () => {
      const updated = { id: 'openai', isEnabled: true }
      updateMock.mockReturnValueOnce(updated)

      const result = await providerHandlers['/providers/:providerId'].PATCH({
        params: { providerId: 'openai' },
        body: { isEnabled: true }
      })

      expect(updateMock).toHaveBeenCalledWith('openai', { isEnabled: true })
      expect(result).toBe(updated)
    })

    it('rejects DB-managed update fields before calling the service', async () => {
      await expect(
        providerHandlers['/providers/:providerId'].PATCH({
          params: { providerId: 'openai' },
          body: { updatedAt: Date.now() }
        } as never)
      ).rejects.toThrow()

      expect(updateMock).not.toHaveBeenCalled()
    })

    it('delegates DELETE to providerService.delete', async () => {
      deleteMock.mockReturnValueOnce(undefined)

      const result = await providerHandlers['/providers/:providerId'].DELETE({
        params: { providerId: 'openai' },
        query: {}
      })

      expect(deleteMock).toHaveBeenCalledWith('openai', {})
      expect(result).toBeUndefined()
    })

    it('forwards permanent DELETE separately from ordinary deletion', async () => {
      deleteMock.mockReturnValueOnce(undefined)

      await providerHandlers['/providers/:providerId'].DELETE({
        params: { providerId: 'openai' },
        query: { permanent: true }
      })
      await providerHandlers['/providers/:providerId'].DELETE({
        params: { providerId: 'openai' },
        query: {}
      })

      expect(deleteMock).toHaveBeenNthCalledWith(1, 'openai', { permanent: true })
      expect(deleteMock).toHaveBeenNthCalledWith(2, 'openai', {})
    })
  })

  describe('/providers/:providerId/api-keys', () => {
    it('returns all api keys so settings edits preserve disabled entries', async () => {
      const keys = [
        { id: 'enabled-key', maskedKey: '••••••••', hasKey: true, isEnabled: true },
        { id: 'disabled-key', maskedKey: '••••••••', hasKey: true, isEnabled: false, label: 'Backup' }
      ]
      getApiKeysMock.mockReturnValueOnce(keys)

      const result = await providerHandlers['/providers/:providerId/api-keys'].GET({
        params: { providerId: 'openai' }
      } as never)

      expect(getApiKeysMock).toHaveBeenCalledWith('openai', {})
      expect(result).toEqual({ keys })
    })

    it('forwards ?enabled=true to the service so callers can request enabled keys only', async () => {
      const enabledKeys = [{ id: 'enabled-key', maskedKey: '••••••••', hasKey: true, isEnabled: true }]
      getApiKeysMock.mockReturnValueOnce(enabledKeys)

      const result = await providerHandlers['/providers/:providerId/api-keys'].GET({
        params: { providerId: 'openai' },
        query: { enabled: true }
      })

      expect(getApiKeysMock).toHaveBeenCalledWith('openai', { enabled: true })
      expect(result).toEqual({ keys: enabledKeys })
    })

    it('replaces API keys through the dedicated api-keys resource', async () => {
      const keys = [{ id: 'key-a', key: 'sk-a', isEnabled: true }]
      replaceApiKeysMock.mockResolvedValueOnce({ id: 'openai', apiKeys: [{ id: 'key-a', isEnabled: true }] })

      await providerHandlers['/providers/:providerId/api-keys'].PUT({
        params: { providerId: 'openai' },
        body: { keys }
      })

      expect(replaceApiKeysMock).toHaveBeenCalledWith('openai', keys)
    })

    it('adds one API key with an optional label', async () => {
      const updated = { id: 'openai', apiKeys: [{ id: 'key-a', key: 'sk-a', label: 'Primary', isEnabled: true }] }
      addApiKeyMock.mockResolvedValueOnce(updated)

      const result = await providerHandlers['/providers/:providerId/api-keys'].POST({
        params: { providerId: 'openai' },
        body: { key: 'sk-a', label: 'Primary' }
      })

      expect(addApiKeyMock).toHaveBeenCalledWith('openai', 'sk-a', 'Primary')
      expect(result).toBe(updated)
    })

    it('rejects empty POST API keys before calling the service', async () => {
      await expect(
        providerHandlers['/providers/:providerId/api-keys'].POST({
          params: { providerId: 'openai' },
          body: { key: '' }
        })
      ).rejects.toThrow()

      expect(addApiKeyMock).not.toHaveBeenCalled()
    })

    it('rejects malformed replacement key entries before calling the service', async () => {
      await expect(
        providerHandlers['/providers/:providerId/api-keys'].PUT({
          params: { providerId: 'openai' },
          body: { keys: [{ id: 'key-a', key: 'sk-a' }] }
        } as never)
      ).rejects.toThrow()

      expect(replaceApiKeysMock).not.toHaveBeenCalled()
    })
  })

  describe('/providers/:providerId/auth-config', () => {
    it('returns the provider auth metadata', async () => {
      const authConfig = { type: 'iam-gcp', project: 'project', location: 'us-central1', hasSecret: true }
      getAuthConfigMock.mockReturnValueOnce(authConfig)

      const result = await providerHandlers['/providers/:providerId/auth-config'].GET({
        params: { providerId: 'vertexai' }
      })

      expect(getAuthConfigMock).toHaveBeenCalledWith('vertexai')
      expect(result).toBe(authConfig)
    })

    it('returns non-secret OAuth metadata', async () => {
      getAuthConfigMock.mockReturnValueOnce({
        type: 'oauth',
        clientId: 'client-1',
        accountId: 'acc-1',
        hasSecret: true,
        expiresAt: 123
      })

      const result = await providerHandlers['/providers/:providerId/auth-config'].GET({
        params: { providerId: 'cherryin' }
      })

      expect(result).toEqual({
        type: 'oauth',
        clientId: 'client-1',
        accountId: 'acc-1',
        expiresAt: 123,
        hasSecret: true
      })
      expect(result).not.toHaveProperty('accessToken')
      expect(result).not.toHaveProperty('refreshToken')
    })
  })

  describe('/providers/:providerId/preset', () => {
    it('returns only the requested validated preset fields', async () => {
      getByProviderIdMock.mockReturnValueOnce({ id: 'custom-openai', presetProviderId: 'openai' })
      getProviderPresetMock.mockReturnValueOnce({
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.openai.com/v1' } },
        models: []
      })

      const result = await providerHandlers['/providers/:providerId/preset'].GET({
        params: { providerId: 'custom-openai' },
        query: { fields: ['endpointConfigs', 'models'] }
      } as never)

      expect(getProviderPresetMock).toHaveBeenCalledWith('custom-openai', ['endpointConfigs', 'models'], 'openai')
      expect(result).toEqual({
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.openai.com/v1' } },
        models: []
      })
    })

    it('preserves explicit custom provenance when the runtime provider has no preset id', async () => {
      getByProviderIdMock.mockReturnValueOnce({ id: 'future-registry-collision', presetProviderId: undefined })
      getProviderPresetMock.mockReturnValueOnce({ endpointConfigs: null })

      await providerHandlers['/providers/:providerId/preset'].GET({
        params: { providerId: 'future-registry-collision' },
        query: { fields: 'endpointConfigs' }
      } as never)

      expect(getProviderPresetMock).toHaveBeenCalledWith('future-registry-collision', ['endpointConfigs'], null)
    })

    it('rejects unknown or missing fields before resolving the provider', async () => {
      await expect(
        providerHandlers['/providers/:providerId/preset'].GET({
          params: { providerId: 'openai' },
          query: { fields: 'websites' }
        } as never)
      ).rejects.toThrow()
      await expect(
        providerHandlers['/providers/:providerId/preset'].GET({
          params: { providerId: 'openai' }
        } as never)
      ).rejects.toThrow()

      expect(getByProviderIdMock).not.toHaveBeenCalled()
      expect(getProviderPresetMock).not.toHaveBeenCalled()
    })
  })

  describe('/providers/:providerId/api-keys/:keyId', () => {
    it('updates one API key by ID', async () => {
      const updated = { id: 'openai', apiKeys: [{ id: 'key-a', key: 'sk-new', isEnabled: false }] }
      updateApiKeyMock.mockResolvedValueOnce(updated)

      const result = await providerHandlers['/providers/:providerId/api-keys/:keyId'].PATCH({
        params: { providerId: 'openai', keyId: 'key-a' },
        body: { key: 'sk-new', isEnabled: false }
      })

      expect(updateApiKeyMock).toHaveBeenCalledWith('openai', 'key-a', { key: 'sk-new', isEnabled: false })
      expect(result).toBe(updated)
    })

    it('rejects invalid API key updates before calling the service', async () => {
      await expect(
        providerHandlers['/providers/:providerId/api-keys/:keyId'].PATCH({
          params: { providerId: 'openai', keyId: 'key-a' },
          body: { key: 12 } as never
        })
      ).rejects.toThrow()

      expect(updateApiKeyMock).not.toHaveBeenCalled()
    })

    it('deletes one API key by ID', async () => {
      const updated = { id: 'openai', apiKeys: [] }
      deleteApiKeyMock.mockResolvedValueOnce(updated)

      const result = await providerHandlers['/providers/:providerId/api-keys/:keyId'].DELETE({
        params: { providerId: 'openai', keyId: 'key-a' }
      })

      expect(deleteApiKeyMock).toHaveBeenCalledWith('openai', 'key-a')
      expect(result).toBe(updated)
    })
  })

  describe('/providers/:id/order', () => {
    it('delegates provider moves to providerService.move', async () => {
      await providerHandlers['/providers/:id/order'].PATCH({
        params: { id: 'openai' },
        body: { before: 'anthropic' }
      })

      expect(moveMock).toHaveBeenCalledWith('openai', { before: 'anthropic' })
    })

    it('rejects invalid move anchors before calling the service', async () => {
      await expect(
        providerHandlers['/providers/:id/order'].PATCH({
          params: { id: 'openai' },
          body: { before: '' }
        })
      ).rejects.toThrow()

      expect(moveMock).not.toHaveBeenCalled()
    })
  })

  describe('/providers/order:batch', () => {
    it('delegates provider reorder batches to providerService.reorder', async () => {
      const moves = [{ id: 'openai', anchor: { position: 'first' as const } }]

      await providerHandlers['/providers/order:batch'].PATCH({
        body: { moves }
      })

      expect(reorderMock).toHaveBeenCalledWith(moves)
    })

    it('rejects empty reorder batches before calling the service', async () => {
      await expect(
        providerHandlers['/providers/order:batch'].PATCH({
          body: { moves: [] }
        })
      ).rejects.toThrow()

      expect(reorderMock).not.toHaveBeenCalled()
    })
  })
})
