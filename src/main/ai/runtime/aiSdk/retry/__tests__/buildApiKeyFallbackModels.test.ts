import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'

import { makeModel, makeProvider } from '../../../../__tests__/fixtures'

const resolveLanguageModel = vi.fn()
vi.mock('@cherrystudio/ai-core', () => ({
  resolveLanguageModel: (...args: unknown[]) => resolveLanguageModel(...args)
}))

const buildAgentParams = vi.fn()
vi.mock('../../params/buildAgentParams', () => ({
  buildAgentParams: (...args: unknown[]) => buildAgentParams(...args)
}))

const getApiKeys = vi.fn()
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { getApiKeys: (...args: unknown[]) => getApiKeys(...args) }
}))

const { buildApiKeyFallbackModels, storedKeyGuard } = await import('../buildApiKeyFallbackModels')

describe('buildApiKeyFallbackModels', () => {
  beforeEach(() => vi.clearAllMocks())

  it('builds the next enabled key lazily with its own usage attribution', async () => {
    const provider = makeProvider({ id: 'provider' })
    getApiKeys.mockReturnValue([
      { id: 'key-1', key: 'sk-1', isEnabled: true },
      { id: 'disabled', key: 'sk-disabled', isEnabled: false },
      { id: 'key-2', key: 'sk-2', isEnabled: true },
      { id: 'key-3', key: 'sk-3', isEnabled: true }
    ])
    const model = makeModel({ id: 'provider::model', providerId: 'provider', apiModelId: 'model' })
    const fallbackReceipt = { attribution: 'matched' as const, id: 'key-3', masked: 'sk-3****3333' }
    const featurePlugin = { name: 'feature' }
    const usagePlugin = { name: 'usage-key-3' }
    const repairToolCall = vi.fn()
    const createUsagePlugin = vi.fn().mockReturnValue(usagePlugin)
    buildAgentParams.mockResolvedValue({
      sdkConfig: { providerId: 'openai', providerSettings: { apiKey: 'sk-3' }, modelId: 'model' },
      replayRouteId: 'original-route',
      credentialReceipt: fallbackReceipt,
      plugins: [featurePlugin],
      options: { repairToolCall }
    })
    const resolvedModel = { modelId: 'model' }
    resolveLanguageModel.mockResolvedValue(resolvedModel)

    const fallbacks = buildApiKeyFallbackModels({
      request: { uniqueModelId: 'provider::model' } as never,
      provider,
      model,
      assistant: undefined,
      signal: undefined,
      extraFeatures: [],
      primaryCredentialReceipt: { attribution: 'explicit', id: 'key-2', masked: 'sk-2****2222' },
      createUsagePlugin
    })

    expect(fallbacks).toHaveLength(2)
    expect(buildAgentParams).not.toHaveBeenCalled()

    const resolved = await fallbacks[0]()
    expect(resolved).toMatchObject({
      model: resolvedModel,
      providerId: 'provider',
      modelId: 'model',
      repairToolCall,
      replayRouteId: 'original-route'
    })
    expect(resolved?.isCredentialCurrent?.()).toBe(true)
    getApiKeys.mockReturnValue([])
    expect(resolved?.isCredentialCurrent?.()).toBe(false)
    expect(buildAgentParams).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ apiKeyOverride: 'sk-3' }) })
    )
    expect(createUsagePlugin).toHaveBeenCalledWith(fallbackReceipt)
    expect(resolveLanguageModel).toHaveBeenCalledWith('openai', { apiKey: 'sk-3' }, 'model', [
      featurePlugin,
      usagePlugin
    ])
  })

  it.each(['disabled', 'deleted', 'replaced', 'unknown', 'wrong-id', 'during-build', 'during-resolution'])(
    'does not prepare a dispatchable fallback for a %s credential',
    async (condition) => {
      const entries = [
        { id: 'one', key: 'synthetic-one', isEnabled: true },
        { id: 'two', key: 'synthetic-two', isEnabled: true }
      ]
      getApiKeys.mockImplementation(() => entries.filter((entry) => entry.isEnabled).map((entry) => ({ ...entry })))
      buildAgentParams.mockImplementation(async () => {
        if (condition === 'during-build') entries[1].isEnabled = false
        return {
          sdkConfig: { providerId: 'openai', providerSettings: {}, modelId: 'model' },
          replayRouteId: 'route',
          credentialReceipt:
            condition === 'unknown'
              ? { attribution: 'unknown' }
              : { attribution: 'matched', id: condition === 'wrong-id' ? 'one' : 'two', masked: '****' },
          plugins: [],
          options: {}
        }
      })
      resolveLanguageModel.mockImplementation(async () => {
        if (condition === 'during-resolution') entries[1].isEnabled = false
        return { modelId: 'model' }
      })
      const [resolve] = buildApiKeyFallbackModels({
        request: { uniqueModelId: 'provider::model' } as never,
        provider: makeProvider({ id: 'provider' }),
        model: makeModel({ id: 'provider::model', providerId: 'provider', apiModelId: 'model' }),
        assistant: undefined,
        signal: undefined,
        extraFeatures: [],
        primaryCredentialReceipt: { attribution: 'explicit', id: 'one', masked: '****' },
        createUsagePlugin: vi.fn()
      })
      if (condition === 'deleted') entries.pop()
      if (condition === 'disabled') entries[1].isEnabled = false
      if (condition === 'replaced') entries[1].key = 'synthetic-replacement'
      await expect(resolve()).resolves.toBeNull()
      if (condition !== 'during-resolution') expect(resolveLanguageModel).not.toHaveBeenCalled()
    }
  )

  it('skips a provider removed during asynchronous setup before binding usage or resolving the model', async () => {
    getApiKeys.mockReturnValue([
      { id: 'one', key: 'synthetic-one', isEnabled: true },
      { id: 'two', key: 'synthetic-two', isEnabled: true }
    ])
    const createUsagePlugin = vi.fn()
    buildAgentParams.mockImplementationOnce(async () => {
      getApiKeys.mockImplementation(() => {
        throw DataApiErrorFactory.notFound('Provider', 'provider')
      })
      return { credentialReceipt: { attribution: 'matched', id: 'two', masked: '****' } }
    })
    const [resolve] = buildApiKeyFallbackModels({
      request: { uniqueModelId: 'provider::model' } as never,
      provider: makeProvider({ id: 'provider' }),
      model: makeModel({ id: 'provider::model', providerId: 'provider' }),
      assistant: undefined,
      signal: undefined,
      extraFeatures: [],
      primaryCredentialReceipt: { attribution: 'explicit', id: 'one', masked: '****' },
      createUsagePlugin
    })

    await expect(resolve()).resolves.toBeNull()
    expect(buildAgentParams).toHaveBeenCalledTimes(1)
    expect(createUsagePlugin).not.toHaveBeenCalled()
    expect(resolveLanguageModel).not.toHaveBeenCalled()
  })

  it('does not swallow unrelated lookup failures or cancellation at dispatch', () => {
    const controller = new AbortController()
    const current = storedKeyGuard('provider', 'two', 'synthetic-two', controller.signal)
    for (const failure of [
      DataApiErrorFactory.notFound('Provider', 'other'),
      DataApiErrorFactory.notFound('Model', 'provider'),
      new Error('storage unavailable')
    ]) {
      getApiKeys.mockImplementationOnce(() => {
        throw failure
      })
      expect(current).toThrow(failure)
    }
    controller.abort(new Error('cancelled before lookup'))
    expect(current).toThrow('cancelled before lookup')
    expect(getApiKeys).toHaveBeenCalledTimes(3)
  })

  it('does not read the key pool for an override or an unknown serving credential', () => {
    const provider = makeProvider({ id: 'provider' })
    const model = makeModel({ id: 'provider::model', providerId: 'provider', apiModelId: 'model' })
    const common = {
      provider,
      model,
      assistant: undefined,
      signal: undefined,
      extraFeatures: [],
      createUsagePlugin: vi.fn()
    }

    expect(
      buildApiKeyFallbackModels({
        ...common,
        request: { uniqueModelId: 'provider::model', apiKeyOverride: 'sk-override' } as never,
        primaryCredentialReceipt: { attribution: 'matched', id: 'key-1', masked: 'sk-1****1111' }
      })
    ).toEqual([])
    expect(
      buildApiKeyFallbackModels({
        ...common,
        request: { uniqueModelId: 'provider::model' } as never,
        primaryCredentialReceipt: { attribution: 'unknown' }
      })
    ).toEqual([])
    expect(getApiKeys).not.toHaveBeenCalled()
  })
})
