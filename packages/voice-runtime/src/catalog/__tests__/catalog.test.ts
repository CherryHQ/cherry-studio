import { getVoiceVendor, listVoiceVendors, matchChatProvidersToVoiceVendors } from '../index'

describe('voice catalog', () => {
  it('lists all curated voice vendors with builtin models and voices', () => {
    const vendors = listVoiceVendors()
    expect(vendors.map((v) => v.id)).toEqual([
      'openai',
      'gemini',
      'volcengine',
      'minimax',
      'elevenlabs',
      'openai-compatible'
    ])
    expect(getVoiceVendor('openai').builtinModels.some((m) => m.id === 'gpt-realtime')).toBe(true)
    expect(getVoiceVendor('volcengine').requiredCredentialFields).toEqual(['appId', 'accessToken'])
  })

  it('matches enabled chat providers including MiniMax CN vs Global and loopback local servers', () => {
    const matched = matchChatProvidersToVoiceVendors([
      {
        id: 'openai',
        name: 'OpenAI',
        presetProviderId: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        isEnabled: true,
        authType: 'api-key',
        hasApiKey: true
      },
      {
        id: 'gemini',
        name: 'Gemini',
        presetProviderId: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        isEnabled: true,
        authType: 'api-key',
        hasApiKey: true
      },
      {
        id: 'minimax-cn',
        name: 'MiniMax CN',
        presetProviderId: 'minimax',
        baseUrl: 'https://api.minimaxi.com',
        isEnabled: true,
        authType: 'api-key',
        hasApiKey: true
      },
      {
        id: 'minimax-global',
        name: 'MiniMax Global',
        presetProviderId: 'minimax-global',
        baseUrl: 'https://api.minimax.io',
        isEnabled: true,
        authType: 'api-key',
        hasApiKey: true
      },
      {
        id: 'local-audio',
        name: 'Local Whisper',
        presetProviderId: 'new-api',
        baseUrl: 'http://127.0.0.1:8080/v1',
        isEnabled: true,
        authType: 'api-key',
        hasApiKey: false
      },
      {
        id: 'disabled-openai',
        name: 'Disabled',
        presetProviderId: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        isEnabled: false,
        authType: 'api-key',
        hasApiKey: true
      },
      {
        id: 'keyless-gemini',
        name: 'Gemini No Key',
        presetProviderId: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com',
        isEnabled: true,
        authType: 'api-key',
        hasApiKey: false
      },
      {
        id: 'insecure-openai',
        name: 'Insecure',
        presetProviderId: 'openai',
        baseUrl: 'http://remote.example.com/v1',
        isEnabled: true,
        authType: 'api-key',
        hasApiKey: true
      }
    ])

    expect(matched.map((item) => [item.vendorId, item.providerId, item.region])).toEqual([
      ['openai', 'openai', undefined],
      ['gemini', 'gemini', undefined],
      ['minimax', 'minimax-cn', 'cn'],
      ['minimax', 'minimax-global', 'global'],
      ['openai-compatible', 'local-audio', undefined]
    ])
  })
})
