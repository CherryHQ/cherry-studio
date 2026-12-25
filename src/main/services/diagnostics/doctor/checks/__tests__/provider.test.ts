import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DataApiErrorFactory } from '@shared/data/api/errors'

const services = vi.hoisted(() => ({
  getByProviderId: vi.fn(),
  getByKey: vi.fn(),
  getCherryCloudStatus: vi.fn(),
  edition: 'cn' as 'cn' | 'global'
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    CherryCloudService: { isReady: true, getStatus: services.getCherryCloudStatus }
  } as never)
})
vi.mock('@main/services/DesktopRegionService', () => ({
  desktopRegionService: { getEdition: () => services.edition }
}))
vi.mock('@main/data/services/ProviderService', () => ({
  providerService: { getByProviderId: services.getByProviderId }
}))
vi.mock('@main/data/services/ModelService', () => ({ modelService: { getByKey: services.getByKey } }))

const { cherryAccount, providerApiKey, providerModel } = await import('../provider')
const signal = new AbortController().signal
const ctx = { signal, share: <T>(_key: string, factory: (signal: AbortSignal) => Promise<T>) => factory(signal) }
/** A global run: the parameterised checks fall back to the chat default. */
const global = { ...ctx, subject: null }

function provider(overrides: Record<string, unknown> = {}) {
  return {
    id: 'openai',
    name: 'OpenAI',
    isEnabled: true,
    authMethods: ['api-key'],
    authOptional: false,
    apiKeys: [{ id: 'key-1', isEnabled: true }],
    ...overrides
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  MockMainPreferenceServiceUtils.resetMocks()
  MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', 'openai::gpt-4o')
  services.getByProviderId.mockReturnValue(provider())
  services.getByKey.mockReturnValue({ id: 'openai::gpt-4o' })
  services.getCherryCloudStatus.mockResolvedValue({
    phase: 'signed-in',
    accountId: 'account-1',
    displayName: 'Cherry User'
  })
  services.edition = 'cn'
})

describe('provider-default-model', () => {
  it.each(['provider', 'model'] as const)(
    'does not mislabel a %s database failure as missing configuration',
    async (source) => {
      const method = source === 'provider' ? services.getByProviderId : services.getByKey
      method.mockImplementation(() => {
        throw new Error('SQLITE_IOERR')
      })
      await expect(providerModel.run(global)).rejects.toThrow('SQLITE_IOERR')
    }
  )
  it('fails when no default model is configured', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', null)
    await expect(providerModel.run(global)).resolves.toMatchObject({
      status: 'fail',
      detail: { variant: 'not_configured' },
      actions: [{ kind: 'navigate', target: '/settings/provider' }]
    })
  })

  it('rejects malformed ids before looking up provider data', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', 'not-a-unique-model-id')
    await expect(providerModel.run(global)).resolves.toMatchObject({
      status: 'fail',
      detail: { variant: 'invalid_id' }
    })
    expect(services.getByProviderId).not.toHaveBeenCalled()
  })

  it('fails when the provider is unavailable in this edition', async () => {
    services.getByProviderId.mockImplementation(() => {
      throw DataApiErrorFactory.notFound('Provider', 'openai')
    })
    await expect(providerModel.run(global)).resolves.toMatchObject({
      status: 'fail',
      detail: { variant: 'provider_unavailable' }
    })
  })

  it('fails before model lookup when the provider is disabled', async () => {
    services.getByProviderId.mockReturnValue(provider({ isEnabled: false }))
    await expect(providerModel.run(global)).resolves.toMatchObject({
      status: 'fail',
      detail: { variant: 'provider_disabled' }
    })
    expect(services.getByKey).not.toHaveBeenCalled()
  })

  it.each(['cherryai', 'cherryai-subscription'])(
    'sends a disabled managed %s provider to the Doctor repair, not the provider settings that hide it',
    async (providerId) => {
      services.getByProviderId.mockReturnValue(provider({ id: providerId, name: 'CherryAI', isEnabled: false }))
      await expect(providerModel.run({ ...ctx, subject: { providerId, modelId: 'qwen' } })).resolves.toMatchObject({
        status: 'fail',
        attribution: 'app-bug',
        detail: { variant: 'managed_provider_disabled' },
        actions: []
      })
    }
  )

  it('fails when the configured model no longer exists', async () => {
    services.getByKey.mockImplementation(() => {
      throw DataApiErrorFactory.notFound('Model', 'gpt-4o')
    })
    await expect(providerModel.run(global)).resolves.toMatchObject({
      status: 'fail',
      detail: { variant: 'model_unavailable' }
    })
  })

  it('passes when the enabled provider and model both exist', async () => {
    await expect(providerModel.run(global)).resolves.toEqual({ status: 'pass' })
  })
})

describe('provider-api-key-present', () => {
  it('does not pass when reading the provider fails', async () => {
    services.getByProviderId.mockImplementation(() => {
      throw new Error('SQLITE_IOERR')
    })
    await expect(providerApiKey.run(global)).rejects.toThrow('SQLITE_IOERR')
  })
  it('passes for login-based providers', async () => {
    services.getByProviderId.mockReturnValue(provider({ authMethods: ['oauth'], apiKeys: [] }))
    await expect(providerApiKey.run(global)).resolves.toEqual({ status: 'pass' })
  })

  it('passes for CherryAI, whose key is issued by the app', async () => {
    services.getByProviderId.mockReturnValue(
      provider({ id: 'cherryai', name: 'CherryAI', authMethods: undefined, authOptional: undefined, apiKeys: [] })
    )
    services.getCherryCloudStatus.mockResolvedValue({ phase: 'signed-out', accountId: null, displayName: null })
    await expect(providerApiKey.run({ ...ctx, subject: { providerId: 'cherryai' } })).resolves.toEqual({
      status: 'pass'
    })
  })

  describe('for Cherry Cloud, which authenticates with the account session', () => {
    const cloudSubject = { ...ctx, subject: { providerId: 'cherryai-subscription' } }
    beforeEach(() => {
      services.getByProviderId.mockReturnValue(
        provider({
          id: 'cherryai-subscription',
          name: 'CherryAI',
          authMethods: undefined,
          authOptional: undefined,
          apiKeys: []
        })
      )
    })

    it('passes while signed in without a user key', async () => {
      await expect(providerApiKey.run(cloudSubject)).resolves.toEqual({ status: 'pass' })
    })

    it.each(['cn', 'global'] as const)('fails as signed out in the %s edition', async (edition) => {
      services.edition = edition
      services.getCherryCloudStatus.mockResolvedValue({ phase: 'signed-out', accountId: null, displayName: null })
      await expect(providerApiKey.run(cloudSubject)).resolves.toMatchObject({
        status: 'fail',
        attribution: 'user-fixable',
        detail: { variant: 'signed_out' }
      })
    })
  })

  it('passes for providers whose authentication is optional', async () => {
    services.getByProviderId.mockReturnValue(provider({ authOptional: true, apiKeys: [] }))
    await expect(providerApiKey.run(global)).resolves.toEqual({ status: 'pass' })
  })

  it('passes when at least one API key is enabled', async () => {
    services.getByProviderId.mockReturnValue(
      provider({
        apiKeys: [
          { id: 'disabled', isEnabled: false },
          { id: 'enabled', isEnabled: true }
        ]
      })
    )
    await expect(providerApiKey.run(global)).resolves.toEqual({ status: 'pass' })
  })

  it('fails without exposing key material when all configured keys are disabled', async () => {
    services.getByProviderId.mockReturnValue(
      provider({ apiKeys: [{ id: 'disabled', key: 'sk-sensitive-value', isEnabled: false }] })
    )
    const result = await providerApiKey.run(global)
    expect(result).toMatchObject({
      status: 'fail',
      attribution: 'user-fixable',
      detail: { variant: 'missing', params: { provider: 'OpenAI' } },
      actions: [{ kind: 'navigate', target: '/settings/provider' }],
      evidence: [{ key: 'providerId', value: 'openai', dataClass: 'local_only' }]
    })
    expect(JSON.stringify(result)).not.toContain('sk-sensitive-value')
  })
})

describe('provider checks given a subject', () => {
  it('judges the subject model instead of the chat default', async () => {
    // A missing default must not matter once the run names a model.
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', null)
    services.getByProviderId.mockReturnValue(provider({ id: 'anthropic' }))

    const subject = { providerId: 'anthropic', modelId: 'claude-sonnet' }
    await expect(providerModel.run({ ...ctx, subject })).resolves.toEqual({ status: 'pass' })
    expect(services.getByProviderId).toHaveBeenCalledWith('anthropic')
    expect(services.getByKey).toHaveBeenCalledWith('anthropic', 'claude-sonnet')
  })

  it('reports a missing key on the subject provider even when the default provider has one', async () => {
    services.getByProviderId.mockImplementation((id: string) =>
      provider(id === 'anthropic' ? { id, name: 'Anthropic', apiKeys: [] } : {})
    )

    await expect(providerApiKey.run({ ...ctx, subject: { providerId: 'anthropic' } })).resolves.toMatchObject({
      status: 'fail',
      detail: { variant: 'missing', params: { provider: 'Anthropic' } }
    })
  })
})

describe('provider-cherry-account', () => {
  it('does not require an account where Cherry Cloud login is unavailable', async () => {
    services.edition = 'global'
    await expect(cherryAccount.run(ctx)).resolves.toEqual({ status: 'pass' })
    expect(services.getCherryCloudStatus).not.toHaveBeenCalled()
  })

  it.each(['signed-in'] as const)('passes while the Cherry account is %s', async (phase) => {
    services.getCherryCloudStatus.mockResolvedValue({
      phase,
      displayName: phase === 'signed-in' ? 'Cherry User' : null
    })
    await expect(cherryAccount.run(ctx)).resolves.toEqual({ status: 'pass' })
  })

  it('warns and links to sign-in when there is no valid Cherry account session', async () => {
    services.getCherryCloudStatus.mockResolvedValue({ phase: 'signed-out', accountId: null, displayName: null })

    await expect(cherryAccount.run(ctx)).resolves.toMatchObject({
      status: 'warn',
      attribution: 'user-fixable',
      detail: { variant: 'signed_out' },
      actions: []
    })
  })
})
