import { isUnsupportedRealtimeModel } from '../../discovery'
import {
  getRealtimeCapabilities,
  getVoiceVendor,
  listVoiceVendors,
  matchChatProvidersToVoiceVendors,
  supportsSpeechVoice
} from '../index'

describe('voice catalog', () => {
  it.each([
    ['openai', ['webrtc', 'ws'], true, true, true, true],
    ['gemini', ['ws'], true, true, false, false],
    ['volcengine', ['ws'], false, false, false, false]
  ] as const)(
    'advertises the supported transports and options for %s',
    (id, transports, supportsTools, supportsLanguage, supportsVadEagerness, supportsNoiseReduction) => {
      expect(getVoiceVendor(id).realtimeCapabilities).toEqual({
        transports,
        supportsTools,
        supportsLanguage,
        supportsVadEagerness,
        supportsNoiseReduction
      })
    }
  )

  it('offers supported Gemini Live models and flags retired selections including provider-qualified IDs', () => {
    const models = getVoiceVendor('gemini').builtinModels
    expect(models.find((model) => model.recommended)?.id).toBe('gemini-3.8-live')
    expect(models.map((model) => model.id)).toContain('gemini-3.1-flash-live-preview')
    expect(models.map((model) => model.id)).toContain('gemini-2.5-flash-native-audio-preview-12-2025')
    expect(models.some((model) => isUnsupportedRealtimeModel(model.id))).toBe(false)
    for (const id of [
      'gemini-live-2.5-flash-preview',
      'gemini-2.0-flash-live-001',
      'gemini-transcribe-live-1',
      'gemini-4-live-translate',
      'gpt-live-transcribe'
    ]) {
      expect(isUnsupportedRealtimeModel(id)).toBe(true)
      expect(isUnsupportedRealtimeModel('gemini::models/' + id)).toBe(true)
    }
  })

  it('exposes model-aware realtime language support and Volcengine voice compatibility', () => {
    expect(getRealtimeCapabilities('gemini', 'gemini-3.8-live')?.supportsLanguage).toBe(true)
    expect(getRealtimeCapabilities('gemini', 'gemini-3.1-flash-live-preview')?.supportsLanguage).toBe(false)
    expect(getRealtimeCapabilities('gemini', 'gemini-2.5-flash-native-audio-preview-12-2025')?.supportsLanguage).toBe(
      false
    )

    expect(supportsSpeechVoice('volcengine', 'seed-tts-1.1', 'zh_female_vv_uranus_bigtts')).toBe(false)
    expect(supportsSpeechVoice('volcengine', 'seed-tts-1.1', 'zh_female_cancan_mars_bigtts')).toBe(true)
    expect(supportsSpeechVoice('volcengine', 'seed-tts-2.0', 'zh_female_vv_uranus_bigtts')).toBe(true)
    expect(supportsSpeechVoice('volcengine', 'seed-tts-2.0', 'zh_female_cancan_mars_bigtts')).toBe(false)
    expect(supportsSpeechVoice('volcengine', 'doubao-tts-bigmodel', 'zh_female_cancan_mars_bigtts')).toBe(false)
    expect(getVoiceVendor('elevenlabs').builtinVoices.some((v) => v.name === 'Rachel')).toBe(false)
  })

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
    expect(getVoiceVendor('volcengine').requiredCredentialFields).toEqual(['apiKey'])
    expect(getVoiceVendor('volcengine').builtinModels.map((m) => m.id)).toEqual([
      'doubao-realtime',
      'seed-tts-2.0',
      'seed-tts-1.1'
    ])
    expect(getVoiceVendor('minimax').builtinModels.map((m) => m.id)).toEqual([
      'speech-2.8-hd',
      'speech-2.8-turbo',
      'speech-2.6-hd',
      'speech-2.6-turbo'
    ])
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
