import { describe, expect, it, vi } from 'vitest'

import { LOCAL_EMBEDDING_PROVIDER_ID } from '@shared/data/presets/localEmbedding'
import type { Provider } from '@shared/data/types/provider'

// Stub imported i18n and provider helpers so these tests stay focused on provider search/eligibility.
vi.mock('@renderer/i18n/resolver', () => ({
  default: {
    t: (key: string) =>
      ({
        'provider.dashscope': '千问 AI 平台',
        'provider.qwencloud': 'Qwen Cloud',
        'provider.qwen-token-plan': 'Qwen Token Plan',
        'provider.moonshot': 'Moonshot CN',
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

  it('builds canonical search text from the localized label, id, catalog name, and aliases', () => {
    const text = getProviderSearchString(dashscope)
    expect(text).toContain('千问 AI 平台 dashscope Qianwen AI platform - CN')
    expect(text).toContain('阿里云百炼')
    expect(text).toContain('Qwen AI Platform')
  })

  it('matches missing whitespace and punctuation via the provider search helper', () => {
    expect(matchKeywordsInProvider(['千问AI平台'], dashscope)).toBe(true)
    expect(matchKeywordsInProvider(['千问', '平台'], dashscope)).toBe(true)
    expect(matchPresetInstanceSearch('千问AI平台', dashscope)).toBe(true)
    expect(matchPresetInstanceSearch('qianwenaiplatform', dashscope)).toBe(true)
    expect(matchPresetInstanceSearch('Qianwen AI platform - CN', dashscope)).toBe(true)
    expect(matchKeywordsInProvider(['dashscope'], dashscope)).toBe(true)
    expect(matchKeywordsInProvider(['Bai-lian'], dashscope)).toBe(true)
    expect(matchKeywordsInProvider(['openai'], dashscope)).toBe(false)
    expect(matchPresetInstanceSearch('阿里云百炼', dashscope)).toBe(true)
    expect(matchPresetInstanceSearch('阿里雲百煉', dashscope)).toBe(true)
    expect(
      matchPresetInstanceSearch(
        '阿里云百炼',
        presetSource({ id: 'openai', name: 'OpenAI', presetProviderId: 'openai' })
      )
    ).toBe(false)
  })

  it('matches curated dashscope aliases in simplified, traditional, and English forms', () => {
    for (const query of [
      '阿里云百炼',
      '阿里雲百煉',
      '阿里百炼',
      '百炼',
      '百煉',
      'Bailian',
      'Model Studio',
      'DashScope',
      '灵积',
      '靈積',
      '通义千问',
      '通義千問',
      '千问云',
      '千問雲',
      '千问AI平台',
      'Qwen',
      'Qwen AI Platform',
      'Tongyi',
      'Lingji'
    ]) {
      expect(matchKeywordsInProvider([query], dashscope), query).toBe(true)
    }
    expect(matchKeywordsInProvider(['阿里云百炼', 'Token'], dashscope)).toBe(false)
  })

  it('resolves qwen-token-plan and qwencloud aliases without leaking across providers', () => {
    const tokenPlan = presetSource({
      id: 'qwen-token-plan',
      name: 'Qwen Token Plan',
      presetProviderId: 'qwencloud'
    })
    expect(matchKeywordsInProvider(['阿里云百炼'], tokenPlan)).toBe(true)
    expect(matchKeywordsInProvider(['百炼'], tokenPlan)).toBe(true)
    expect(matchKeywordsInProvider(['通义千问'], tokenPlan)).toBe(true)
    expect(matchKeywordsInProvider(['千问云'], tokenPlan)).toBe(false)

    const tokenPlanWithoutPreset = presetSource({
      id: 'qwen-token-plan',
      name: 'Qwen Token Plan',
      presetProviderId: undefined
    })
    expect(matchKeywordsInProvider(['通义千问'], tokenPlanWithoutPreset)).toBe(true)
    expect(matchKeywordsInProvider(['阿里云百炼'], tokenPlanWithoutPreset)).toBe(true)

    const qwencloud = presetSource({ id: 'qwencloud', name: 'Qwen Cloud', presetProviderId: 'qwencloud' })
    expect(matchKeywordsInProvider(['通义千问'], qwencloud)).toBe(true)
    expect(matchKeywordsInProvider(['Qwen Cloud'], qwencloud)).toBe(true)
    expect(matchKeywordsInProvider(['阿里云百炼'], qwencloud)).toBe(false)
    expect(matchKeywordsInProvider(['百炼'], qwencloud)).toBe(false)
    expect(matchKeywordsInProvider(['千问云'], qwencloud)).toBe(false)
  })

  it('includes catalog provider names and inherited aliases for canonical and derived rows', () => {
    const moonshot = presetSource({ id: 'moonshot', name: 'Moonshot AI', presetProviderId: 'moonshot' })
    expect(matchKeywordsInProvider(['Moonshot AI'], moonshot)).toBe(true)
    expect(matchKeywordsInProvider(['Kimi'], moonshot)).toBe(true)

    const derived = presetSource({
      id: 'dashscope-work',
      name: 'My DashScope',
      presetProviderId: 'dashscope'
    })
    expect(getProviderSearchString(derived)).toContain('dashscope-work My DashScope')
    expect(getProviderSearchString(derived)).toContain('阿里云百炼')
    expect(matchKeywordsInProvider(['dashscopework'], derived)).toBe(true)
    expect(matchKeywordsInProvider(['mydashscope'], derived)).toBe(true)
    expect(matchKeywordsInProvider(['阿里云百炼'], derived)).toBe(true)
    expect(matchKeywordsInProvider(['dashscopework', 'bailian'], derived, 'Bailian model')).toBe(true)
    expect(matchKeywordsInProvider(['platformcn'], dashscope)).toBe(true)

    const openai = presetSource({ id: 'openai', name: 'OpenAI', presetProviderId: 'openai' })
    const gemini = presetSource({ id: 'gemini', name: 'Gemini', presetProviderId: 'gemini' })
    expect(matchKeywordsInProvider(['ChatGPT'], openai)).toBe(true)
    expect(matchKeywordsInProvider(['ChatGPT'], gemini)).toBe(false)
    expect(matchKeywordsInProvider(['gpt4o'], openai, 'GPT-4o')).toBe(true)
  })

  it('keeps distinct curated provider variants scoped when searching', () => {
    const minimaxGlobal = presetSource({ id: 'minimax-global', name: 'minimax-global', presetProviderId: 'minimax' })
    expect(matchKeywordsInProvider(['MiniMax 海外版'], minimaxGlobal)).toBe(true)
    expect(matchKeywordsInProvider(['MiniMax CN'], minimaxGlobal)).toBe(false)
    expect(matchKeywordsInProvider(['MiniMax 国内版'], minimaxGlobal)).toBe(false)
    expect(getProviderSearchString(minimaxGlobal)).not.toContain('MiniMax CN')

    const zai = presetSource({ id: 'zai', name: 'zai', presetProviderId: 'zhipu' })
    expect(matchKeywordsInProvider(['智谱国际版'], zai)).toBe(true)
    expect(matchKeywordsInProvider(['BigModel'], zai)).toBe(false)
    expect(matchKeywordsInProvider(['智谱AI'], zai)).toBe(false)
    expect(getProviderSearchString(zai)).not.toContain('BigModel')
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
