import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { makeModel } from '@main/ai/__tests__/fixtures/model'
import { makeProvider } from '@main/ai/__tests__/fixtures/provider'
import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

const mocks = vi.hoisted(() => ({ countTokens: vi.fn(), providerToAiSdkConfig: vi.fn(), clientOptions: vi.fn() }))

vi.mock('@anthropic-ai/sdk', () => ({
  default: class {
    messages = { countTokens: mocks.countTokens }
    constructor(opts: unknown) {
      mocks.clientOptions(opts)
    }
  }
}))
vi.mock('@main/ai/provider/config', () => ({ providerToAiSdkConfig: mocks.providerToAiSdkConfig }))
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn() }) }
}))

import { tryRemoteAnthropicCount } from '../remoteAnthropicCount'

const request = { messages: [{ role: 'user', content: 'hi' }] } as unknown as Parameters<
  typeof tryRemoteAnthropicCount
>[0]
const provider = makeProvider({ id: 'p' })
const model = makeModel({ id: 'p::catalog-id', providerId: 'p', apiModelId: 'claude' })

beforeEach(() => {
  vi.clearAllMocks()
  MockMainPreferenceServiceUtils.resetMocks()
})

describe('tryRemoteAnthropicCount', () => {
  it('returns the count, reuses the provider fetch/headers, and passes the abort signal', async () => {
    const fetch = vi.fn()
    const headers = { 'x-relay': '1' }
    mocks.providerToAiSdkConfig.mockResolvedValue({
      providerSettings: { baseURL: 'https://api.x/v1', apiKey: 'k', fetch, headers }
    })
    mocks.countTokens.mockResolvedValue({ input_tokens: 999 })
    const controller = new AbortController()
    const wireTools = [{ name: 'shot', description: 'd', input_schema: { type: 'object' } }]
    const withTools = { ...request, tools: wireTools } as typeof request
    expect(await tryRemoteAnthropicCount(withTools, provider, model, 'claude', controller.signal)).toBe(999)
    // Abort signal reaches the SDK request options; the caller's wire request goes up verbatim.
    expect(mocks.countTokens).toHaveBeenCalledWith(expect.objectContaining({ model: 'claude', tools: wireTools }), {
      signal: controller.signal
    })
    // Proxy/signing transport + relay headers are reused, not bypassed; fail-fast on the hot path.
    expect(mocks.clientOptions).toHaveBeenCalledWith(
      expect.objectContaining({
        baseURL: 'https://api.x',
        fetch,
        defaultHeaders: headers
      })
    )
  })

  it.each([
    { exemption: 'provider', settings: { exemptProviderIds: [provider.id] }, baseURL: 'https://api.x/v1' },
    { exemption: 'catalog model', settings: { exemptModelIds: [model.id] }, baseURL: 'https://api.x/v1' },
    { exemption: 'local endpoint', settings: { exemptLocalModels: true }, baseURL: 'http://127.0.0.1:8080/v1' }
  ])('keeps authoritative counting for an exempt $exemption', async ({ settings, baseURL }) => {
    MockMainPreferenceServiceUtils.setPreferenceValue('feature.redaction.settings', {
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      ...settings
    })
    mocks.providerToAiSdkConfig.mockResolvedValue({ providerSettings: { baseURL, apiKey: 'k' } })
    mocks.countTokens.mockResolvedValue({ input_tokens: 51 })

    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBe(51)
    expect(mocks.countTokens).toHaveBeenCalledWith({ model: 'claude', ...request }, { signal: undefined })
  })

  it('returns undefined (→ local fallback) when creds are relay-shaped / missing', async () => {
    mocks.providerToAiSdkConfig.mockResolvedValue({ providerSettings: {} })
    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBeUndefined()
    expect(mocks.countTokens).not.toHaveBeenCalled()
  })

  it('returns undefined when the remote call throws', async () => {
    mocks.providerToAiSdkConfig.mockResolvedValue({ providerSettings: { baseURL: 'https://api.x/v1', apiKey: 'k' } })
    mocks.countTokens.mockRejectedValue(new Error('boom'))
    expect(await tryRemoteAnthropicCount(request, provider, model, 'claude')).toBeUndefined()
  })
})
