import { describe, expect, it, vi } from 'vitest'

import { LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'
import type { Provider } from '@shared/data/types/provider'

// Stub imported i18n and provider helpers so these tests stay focused on provider search/eligibility.
vi.mock('@renderer/i18n/resolver', () => ({
  default: {
    t: (key: string) =>
      ({
        'provider.dashscope': '千问 AI 平台',
        'provider.new-api': 'New API',
        'provider.openai': 'OpenAI'
      })[key] ?? key
  }
}))
vi.mock('@renderer/i18n/label', () => ({ getProviderLabelKey: (id: string) => `provider.${id}` }))
vi.mock('@shared/utils/provider', () => ({
  isCherryAIProvider: (p: Provider) => p.id === 'cherryai',
  isLoginBasedProvider: (p: Provider) =>
    p.authMethods !== undefined && p.authMethods.length > 0 && !p.authMethods.includes('api-key')
}))

const { getProviderSearchString, isProviderPresetInstanceSource, matchKeywordsInProvider, matchPresetInstanceSearch } =
  await import('../providerDisplay')
const { isProviderSettingsListVisibleProvider } = await import('@renderer/utils/providerSettings')

const provider = (id: string): Provider => ({ id }) as Provider
const presetSource = (overrides: Partial<Provider> = {}): Provider =>
  ({
    id: 'openai',
    name: 'OpenAI',
    presetProviderId: 'openai',
    authType: 'api-key',
    defaultChatEndpoint: 'openai-responses',
    endpointConfigs: {
      'openai-responses': { baseUrl: 'https://api.openai.com' }
    },
    ...overrides
  }) as Provider

describe('isProviderSettingsListVisibleProvider', () => {
  it('hides the internal local-embedding provider from the management list', () => {
    expect(isProviderSettingsListVisibleProvider(provider(LOCAL_EMBEDDING_PROVIDER_ID))).toBe(false)
  })

  it('keeps a normal provider visible', () => {
    expect(isProviderSettingsListVisibleProvider(provider('openai'))).toBe(true)
  })
})

describe('provider search', () => {
  const dashscope = presetSource({
    id: 'dashscope',
    name: 'Qianwen AI platform - CN',
    presetProviderId: 'dashscope'
  })

  it('builds canonical search text from the localized label and id', () => {
    expect(getProviderSearchString(dashscope)).toBe('千问 AI 平台 dashscope')
  })

  it('matches missing whitespace and punctuation via the provider search helper', () => {
    expect(matchKeywordsInProvider(['千问AI平台'], dashscope)).toBe(true)
    expect(matchKeywordsInProvider(['千问', '平台'], dashscope)).toBe(true)
    expect(matchPresetInstanceSearch('千问AI平台', dashscope)).toBe(true)
    expect(matchPresetInstanceSearch('qianwenaiplatform', dashscope)).toBe(true)
    expect(matchPresetInstanceSearch('Qianwen AI platform - CN', dashscope)).toBe(true)
    expect(matchKeywordsInProvider(['dashscope'], dashscope)).toBe(true)
    expect(matchKeywordsInProvider(['openai'], dashscope)).toBe(false)
  })

  it('keeps non-canonical id/name matching and extra model-index text', () => {
    const derived = presetSource({
      id: 'dashscope-work',
      name: 'My DashScope',
      presetProviderId: 'dashscope'
    })
    expect(getProviderSearchString(derived)).toBe('dashscope-work My DashScope')
    expect(matchKeywordsInProvider(['dashscopework'], derived)).toBe(true)
    expect(matchKeywordsInProvider(['dashscopework', 'bailian'], derived, 'Bailian model')).toBe(true)

    const openai = presetSource({ id: 'openai', name: 'OpenAI', presetProviderId: 'openai' })
    expect(matchKeywordsInProvider(['gpt4o'], openai, 'GPT-4o')).toBe(true)
  })
})

describe('isProviderPresetInstanceSource', () => {
  it('accepts a canonical URL-based preset with a configured primary endpoint', () => {
    expect(isProviderPresetInstanceSource(presetSource())).toBe(true)
  })

  it('accepts the canonical New API preset without a registry default endpoint', () => {
    expect(
      isProviderPresetInstanceSource(
        presetSource({
          id: 'new-api',
          name: 'New API',
          presetProviderId: 'new-api',
          defaultChatEndpoint: undefined,
          endpointConfigs: {
            'openai-chat-completions': { baseUrl: 'http://localhost:3000' }
          }
        })
      )
    ).toBe(true)
  })

  it('rejects derived providers and presets without an independent generic-auth flow', () => {
    expect(isProviderPresetInstanceSource(presetSource({ id: 'openai-work' }))).toBe(false)
    expect(isProviderPresetInstanceSource(presetSource({ authMethods: ['oauth'] }))).toBe(false)
    expect(isProviderPresetInstanceSource(presetSource({ authType: 'iam-gcp' }))).toBe(false)
    expect(isProviderPresetInstanceSource(presetSource({ id: 'copilot', presetProviderId: 'copilot' }))).toBe(false)
  })

  it('rejects other presets without a configured default chat endpoint', () => {
    expect(isProviderPresetInstanceSource(presetSource({ defaultChatEndpoint: undefined }))).toBe(false)
    expect(isProviderPresetInstanceSource(presetSource({ endpointConfigs: undefined }))).toBe(false)
  })
})
