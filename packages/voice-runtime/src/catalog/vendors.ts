import type { VoiceRealtimeCapabilities, VoiceVendorDescriptor, VoiceVendorId } from '../contracts/vendors'

const OPENAI_VENDOR: VoiceVendorDescriptor = {
  id: 'openai',
  realtimeCapabilities: {
    transports: ['webrtc', 'ws'],
    supportsTools: true,
    supportsLanguage: true,
    supportsVadEagerness: true,
    supportsNoiseReduction: true
  },
  name: 'OpenAI',
  capabilities: ['realtime-s2s', 'tts-stream', 'tts-batch', 'stt-batch'],
  defaultBaseUrl: 'https://api.openai.com/v1',
  requiredCredentialFields: ['apiKey'],
  chatAccountLinks: [{ presetProviderIds: ['openai'], hosts: ['api.openai.com'] }],
  supportsModelDiscovery: true,
  supportsVoiceDiscovery: false,
  builtinModels: [
    {
      id: 'gpt-realtime',
      name: 'GPT Realtime',
      vendorId: 'openai',
      capabilities: ['realtime-s2s'],
      recommended: true,
      defaultVoiceId: 'marin',
      sampleRate: 24000,
      deprecatedAfter: '2027-01-20',
      source: 'builtin'
    },
    {
      id: 'gpt-realtime-mini',
      name: 'GPT Realtime Mini',
      vendorId: 'openai',
      capabilities: ['realtime-s2s'],
      defaultVoiceId: 'marin',
      sampleRate: 24000,
      deprecatedAfter: '2027-01-20',
      source: 'builtin'
    },
    {
      id: 'gpt-4o-mini-tts',
      name: 'GPT-4o Mini TTS',
      vendorId: 'openai',
      capabilities: ['tts-stream', 'tts-batch'],
      recommended: true,
      defaultVoiceId: 'marin',
      sampleRate: 24000,
      deprecatedAfter: '2027-01-06',
      source: 'builtin'
    },
    {
      id: 'gpt-4o-transcribe',
      name: 'GPT-4o Transcribe',
      vendorId: 'openai',
      capabilities: ['stt-batch'],
      recommended: true,
      sampleRate: 24000,
      deprecatedAfter: '2027-02-26',
      source: 'builtin'
    },
    {
      id: 'gpt-4o-mini-transcribe',
      name: 'GPT-4o Mini Transcribe',
      vendorId: 'openai',
      capabilities: ['stt-batch'],
      sampleRate: 24000,
      deprecatedAfter: '2027-02-26',
      source: 'builtin'
    },
    {
      id: 'whisper-1',
      name: 'Whisper v2',
      vendorId: 'openai',
      capabilities: ['stt-batch'],
      sampleRate: 16000,
      source: 'builtin'
    }
  ],
  builtinVoices: [
    { id: 'marin', name: 'Marin', vendorId: 'openai', gender: 'female', category: 'builtin' },
    { id: 'cedar', name: 'Cedar', vendorId: 'openai', gender: 'male', category: 'builtin' },
    { id: 'coral', name: 'Coral', vendorId: 'openai', gender: 'female', category: 'builtin' },
    { id: 'alloy', name: 'Alloy', vendorId: 'openai', gender: 'neutral', category: 'builtin' },
    { id: 'ash', name: 'Ash', vendorId: 'openai', gender: 'male', category: 'builtin' },
    { id: 'ballad', name: 'Ballad', vendorId: 'openai', gender: 'male', category: 'builtin' },
    { id: 'echo', name: 'Echo', vendorId: 'openai', gender: 'male', category: 'builtin' },
    { id: 'sage', name: 'Sage', vendorId: 'openai', gender: 'female', category: 'builtin' },
    { id: 'shimmer', name: 'Shimmer', vendorId: 'openai', gender: 'female', category: 'builtin' },
    { id: 'fable', name: 'Fable', vendorId: 'openai', category: 'builtin', capabilities: ['tts-stream', 'tts-batch'] },
    { id: 'nova', name: 'Nova', vendorId: 'openai', category: 'builtin', capabilities: ['tts-stream', 'tts-batch'] },
    { id: 'onyx', name: 'Onyx', vendorId: 'openai', category: 'builtin', capabilities: ['tts-stream', 'tts-batch'] },
    { id: 'verse', name: 'Verse', vendorId: 'openai', gender: 'male', category: 'builtin' }
  ]
}

const GEMINI_VENDOR: VoiceVendorDescriptor = {
  id: 'gemini',
  realtimeCapabilities: {
    transports: ['ws'],
    supportsTools: true,
    supportsLanguage: true,
    supportsVadEagerness: false,
    supportsNoiseReduction: false
  },
  name: 'Google Gemini',
  capabilities: ['realtime-s2s'],
  defaultBaseUrl: 'https://generativelanguage.googleapis.com',
  requiredCredentialFields: ['apiKey'],
  chatAccountLinks: [{ presetProviderIds: ['gemini', 'google'], hosts: ['generativelanguage.googleapis.com'] }],
  supportsModelDiscovery: true,
  supportsVoiceDiscovery: false,
  builtinModels: [
    {
      id: 'gemini-3.8-live',
      name: 'Gemini 3.8 Live',
      vendorId: 'gemini',
      capabilities: ['realtime-s2s'],
      recommended: true,
      defaultVoiceId: 'Aoede',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'gemini-3.1-flash-live-preview',
      name: 'Gemini 3.1 Flash Live Preview',
      vendorId: 'gemini',
      capabilities: ['realtime-s2s'],
      defaultVoiceId: 'Aoede',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'gemini-2.5-flash-native-audio-preview-12-2025',
      name: 'Gemini 2.5 Flash Native Audio (Live)',
      vendorId: 'gemini',
      capabilities: ['realtime-s2s'],
      defaultVoiceId: 'Aoede',
      sampleRate: 24000,
      source: 'builtin'
    }
  ],
  builtinVoices: [
    { id: 'Aoede', name: 'Aoede', vendorId: 'gemini', gender: 'female', category: 'builtin' },
    { id: 'Puck', name: 'Puck', vendorId: 'gemini', gender: 'male', category: 'builtin' },
    { id: 'Charon', name: 'Charon', vendorId: 'gemini', gender: 'male', category: 'builtin' },
    { id: 'Kore', name: 'Kore', vendorId: 'gemini', gender: 'female', category: 'builtin' },
    { id: 'Fenrir', name: 'Fenrir', vendorId: 'gemini', gender: 'male', category: 'builtin' },
    { id: 'Leda', name: 'Leda', vendorId: 'gemini', gender: 'female', category: 'builtin' },
    { id: 'Orus', name: 'Orus', vendorId: 'gemini', gender: 'male', category: 'builtin' },
    { id: 'Zephyr', name: 'Zephyr', vendorId: 'gemini', gender: 'female', category: 'builtin' }
  ]
}

const VOLCENGINE_VENDOR: VoiceVendorDescriptor = {
  id: 'volcengine',
  realtimeCapabilities: {
    transports: ['ws'],
    supportsTools: false,
    supportsLanguage: false,
    supportsVadEagerness: false,
    supportsNoiseReduction: false
  },
  name: 'Volcengine Doubao Speech',
  capabilities: ['realtime-s2s', 'tts-stream', 'tts-batch'],
  defaultBaseUrl: 'https://openspeech.bytedance.com',
  requiredCredentialFields: ['appId', 'accessToken'],
  chatAccountLinks: [],
  supportsModelDiscovery: false,
  supportsVoiceDiscovery: false,
  builtinModels: [
    {
      id: 'doubao-realtime',
      name: 'Doubao Realtime Voice',
      vendorId: 'volcengine',
      capabilities: ['realtime-s2s'],
      recommended: true,
      defaultVoiceId: 'zh_female_vv_jupiter_bigtts',
      sampleRate: 24000,
      languages: ['zh-CN', 'en-US'],
      source: 'builtin'
    },
    {
      id: 'seed-tts-2.0',
      name: 'Doubao Seed TTS 2.0',
      vendorId: 'volcengine',
      capabilities: ['tts-stream', 'tts-batch'],
      defaultVoiceId: 'zh_female_vv_uranus_bigtts',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'seed-tts-1.1',
      name: 'Doubao Seed TTS 1.1',
      vendorId: 'volcengine',
      capabilities: ['tts-batch'],
      defaultVoiceId: 'zh_male_M392_conversation_wvae_bigtts',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'doubao-tts-bigmodel',
      name: 'Doubao BigModel TTS',
      vendorId: 'volcengine',
      capabilities: ['tts-stream', 'tts-batch'],
      recommended: true,
      defaultVoiceId: 'zh_female_vv_uranus_bigtts',
      sampleRate: 24000,
      languages: ['zh-CN', 'en-US'],
      source: 'builtin'
    }
  ],
  builtinVoices: [
    {
      id: 'zh_female_vv_jupiter_bigtts',
      name: 'Vivi (Realtime)',
      vendorId: 'volcengine',
      language: 'zh-CN',
      gender: 'female',
      category: 'builtin',
      capabilities: ['realtime-s2s'],
      compatibleModels: ['doubao-realtime']
    },
    {
      id: 'zh_female_xiaohe_jupiter_bigtts',
      name: 'Xiaohe (Realtime)',
      vendorId: 'volcengine',
      language: 'zh-CN',
      gender: 'female',
      category: 'builtin',
      capabilities: ['realtime-s2s'],
      compatibleModels: ['doubao-realtime']
    },
    {
      id: 'zh_male_yunzhou_jupiter_bigtts',
      name: 'Yunzhou (Realtime)',
      vendorId: 'volcengine',
      language: 'zh-CN',
      gender: 'male',
      category: 'builtin',
      capabilities: ['realtime-s2s'],
      compatibleModels: ['doubao-realtime']
    },
    {
      id: 'zh_male_xiaotian_jupiter_bigtts',
      name: 'Xiaotian (Realtime)',
      vendorId: 'volcengine',
      language: 'zh-CN',
      gender: 'male',
      category: 'builtin',
      capabilities: ['realtime-s2s'],
      compatibleModels: ['doubao-realtime']
    },
    {
      id: 'zh_female_vv_uranus_bigtts',
      name: 'Vivi (Uranus)',
      vendorId: 'volcengine',
      language: 'zh-CN',
      gender: 'female',
      category: 'builtin',
      capabilities: ['tts-stream', 'tts-batch'],
      compatibleModels: ['seed-tts-2.0', 'doubao-tts-bigmodel']
    },
    {
      id: 'zh_male_m191_uranus_bigtts',
      name: 'Yunzhou (Uranus)',
      vendorId: 'volcengine',
      language: 'zh-CN',
      gender: 'male',
      category: 'builtin',
      capabilities: ['tts-stream', 'tts-batch'],
      compatibleModels: ['seed-tts-2.0', 'doubao-tts-bigmodel']
    },
    {
      id: 'zh_female_cancan_mars_bigtts',
      name: 'Cancan (Mars)',
      vendorId: 'volcengine',
      language: 'zh-CN',
      gender: 'female',
      category: 'builtin',
      capabilities: ['tts-batch'],
      compatibleModels: ['seed-tts-1.1']
    },
    {
      id: 'zh_male_yangguangqingnian_mars_bigtts',
      name: 'Sunny Youth (Mars)',
      vendorId: 'volcengine',
      language: 'zh-CN',
      gender: 'male',
      category: 'builtin',
      capabilities: ['tts-batch'],
      compatibleModels: ['seed-tts-1.1']
    },
    {
      id: 'zh_male_M392_conversation_wvae_bigtts',
      name: 'M392',
      vendorId: 'volcengine',
      language: 'zh-CN',
      gender: 'male',
      category: 'builtin',
      capabilities: ['tts-batch'],
      compatibleModels: ['seed-tts-1.1']
    }
  ]
}

const MINIMAX_VENDOR: VoiceVendorDescriptor = {
  id: 'minimax',
  name: 'MiniMax',
  capabilities: ['tts-stream', 'tts-batch'],
  defaultBaseUrl: 'https://api.minimaxi.com',
  regionalBaseUrls: {
    cn: 'https://api.minimaxi.com',
    global: 'https://api.minimax.io'
  },
  requiredCredentialFields: ['apiKey'],
  chatAccountLinks: [
    { presetProviderIds: ['minimax'], hosts: ['api.minimaxi.com'], region: 'cn' },
    { presetProviderIds: ['minimax-global'], hosts: ['api.minimax.io'], region: 'global' }
  ],
  supportsModelDiscovery: false,
  supportsVoiceDiscovery: true,
  builtinModels: [
    {
      id: 'speech-2.8-hd',
      name: 'MiniMax Speech 2.8 HD',
      vendorId: 'minimax',
      capabilities: ['tts-stream', 'tts-batch'],
      recommended: true,
      defaultVoiceId: 'female-shaonv',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'speech-2.8-turbo',
      name: 'MiniMax Speech 2.8 Turbo',
      vendorId: 'minimax',
      capabilities: ['tts-stream', 'tts-batch'],
      recommended: true,
      defaultVoiceId: 'female-shaonv',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'speech-2.6-hd',
      name: 'MiniMax Speech 2.6 HD',
      vendorId: 'minimax',
      capabilities: ['tts-stream', 'tts-batch'],
      defaultVoiceId: 'female-shaonv',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'speech-2.6-turbo',
      name: 'MiniMax Speech 2.6 Turbo',
      vendorId: 'minimax',
      capabilities: ['tts-stream', 'tts-batch'],
      defaultVoiceId: 'female-shaonv',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'speech-02-hd',
      name: 'MiniMax Speech 02 HD',
      vendorId: 'minimax',
      capabilities: ['tts-stream', 'tts-batch'],
      defaultVoiceId: 'female-shaonv',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'speech-02-turbo',
      name: 'MiniMax Speech 02 Turbo',
      vendorId: 'minimax',
      capabilities: ['tts-stream', 'tts-batch'],
      defaultVoiceId: 'female-shaonv',
      sampleRate: 24000,
      source: 'builtin'
    }
  ],
  builtinVoices: [
    {
      id: 'male-qn-qingse',
      name: 'Qingse Youth',
      vendorId: 'minimax',
      language: 'zh-CN',
      gender: 'male',
      category: 'builtin'
    },
    {
      id: 'female-shaonv',
      name: 'Shaonv',
      vendorId: 'minimax',
      language: 'zh-CN',
      gender: 'female',
      category: 'builtin'
    },
    {
      id: 'female-yujie',
      name: 'Yujie',
      vendorId: 'minimax',
      language: 'zh-CN',
      gender: 'female',
      category: 'builtin'
    },
    {
      id: 'presenter_male',
      name: 'Presenter Male',
      vendorId: 'minimax',
      language: 'zh-CN',
      gender: 'male',
      category: 'builtin'
    },
    {
      id: 'presenter_female',
      name: 'Presenter Female',
      vendorId: 'minimax',
      language: 'zh-CN',
      gender: 'female',
      category: 'builtin'
    },
    {
      id: 'English_Trustworthy_Man',
      name: 'Trustworthy Man',
      vendorId: 'minimax',
      language: 'en-US',
      gender: 'male',
      category: 'builtin'
    },
    {
      id: 'English_CalmWoman',
      name: 'Calm Woman',
      vendorId: 'minimax',
      language: 'en-US',
      gender: 'female',
      category: 'builtin'
    }
  ]
}

const ELEVENLABS_VENDOR: VoiceVendorDescriptor = {
  id: 'elevenlabs',
  name: 'ElevenLabs',
  capabilities: ['tts-stream', 'tts-batch'],
  defaultBaseUrl: 'https://api.elevenlabs.io',
  requiredCredentialFields: ['apiKey'],
  chatAccountLinks: [],
  supportsModelDiscovery: true,
  supportsVoiceDiscovery: true,
  builtinModels: [
    {
      id: 'eleven_flash_v2_5',
      name: 'Eleven Flash v2.5',
      vendorId: 'elevenlabs',
      capabilities: ['tts-stream', 'tts-batch'],
      recommended: true,
      defaultVoiceId: 'EXAVITQu4vr4xnSDxMaL',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'eleven_multilingual_v2',
      name: 'Eleven Multilingual v2',
      vendorId: 'elevenlabs',
      capabilities: ['tts-stream', 'tts-batch'],
      defaultVoiceId: 'EXAVITQu4vr4xnSDxMaL',
      sampleRate: 24000,
      source: 'builtin'
    },
    {
      id: 'eleven_turbo_v2_5',
      name: 'Eleven Turbo v2.5',
      vendorId: 'elevenlabs',
      capabilities: ['tts-stream', 'tts-batch'],
      defaultVoiceId: 'EXAVITQu4vr4xnSDxMaL',
      sampleRate: 24000,
      source: 'builtin'
    }
  ],
  builtinVoices: [
    {
      id: 'EXAVITQu4vr4xnSDxMaL',
      name: 'Sarah',
      vendorId: 'elevenlabs',
      language: 'en-US',
      gender: 'female',
      category: 'builtin'
    },
    {
      id: 'pNInz6obpgDQGcFmaJgB',
      name: 'Adam',
      vendorId: 'elevenlabs',
      language: 'en-US',
      gender: 'male',
      category: 'builtin'
    }
  ]
}

const OPENAI_COMPATIBLE_VENDOR: VoiceVendorDescriptor = {
  id: 'openai-compatible',
  name: 'OpenAI-Compatible Audio',
  capabilities: ['tts-stream', 'tts-batch', 'stt-batch'],
  defaultBaseUrl: 'https://api.openai.com/v1',
  requiredCredentialFields: ['baseUrl'],
  chatAccountLinks: [{ presetProviderIds: ['new-api', 'silicon', 'groq', 'aihubmix', 'openrouter'] }],
  supportsModelDiscovery: true,
  supportsVoiceDiscovery: false,
  builtinModels: [
    {
      id: 'whisper-1',
      name: 'Whisper Compatible',
      vendorId: 'openai-compatible',
      capabilities: ['stt-batch'],
      sampleRate: 16000,
      source: 'builtin'
    },
    {
      id: 'tts-1',
      name: 'TTS-1 Compatible',
      vendorId: 'openai-compatible',
      capabilities: ['tts-stream', 'tts-batch'],
      defaultVoiceId: 'alloy',
      sampleRate: 24000,
      source: 'builtin'
    }
  ],
  builtinVoices: [
    {
      id: 'alloy',
      name: 'Alloy',
      vendorId: 'openai-compatible',
      gender: 'neutral',
      category: 'builtin'
    },
    {
      id: 'nova',
      name: 'Nova',
      vendorId: 'openai-compatible',
      gender: 'female',
      category: 'builtin'
    }
  ]
}

export const VOICE_VENDORS: Readonly<Record<VoiceVendorId, VoiceVendorDescriptor>> = {
  openai: OPENAI_VENDOR,
  gemini: GEMINI_VENDOR,
  volcengine: VOLCENGINE_VENDOR,
  minimax: MINIMAX_VENDOR,
  elevenlabs: ELEVENLABS_VENDOR,
  'openai-compatible': OPENAI_COMPATIBLE_VENDOR
}

const VENDOR_LIST: readonly VoiceVendorDescriptor[] = [
  OPENAI_VENDOR,
  GEMINI_VENDOR,
  VOLCENGINE_VENDOR,
  MINIMAX_VENDOR,
  ELEVENLABS_VENDOR,
  OPENAI_COMPATIBLE_VENDOR
]

export function getVoiceVendor(vendorId: VoiceVendorId): VoiceVendorDescriptor {
  return VOICE_VENDORS[vendorId]
}

export function listVoiceVendors(): readonly VoiceVendorDescriptor[] {
  return VENDOR_LIST
}

const ELEVENLABS_SPEED = { min: 0.7, max: 1.2 } as const
const DEFAULT_SPEED = { min: 0.5, max: 2 } as const

export function speechSpeedRange(vendorId?: VoiceVendorId) {
  return vendorId === 'elevenlabs' ? ELEVENLABS_SPEED : DEFAULT_SPEED
}

export function clampSpeechSpeed(speed: number, vendorId?: VoiceVendorId): number {
  const { min, max } = speechSpeedRange(vendorId)
  return Math.min(max, Math.max(min, speed))
}

export function getRealtimeCapabilities(
  vendorId: VoiceVendorId,
  modelId?: string
): VoiceRealtimeCapabilities | undefined {
  const base = VOICE_VENDORS[vendorId].realtimeCapabilities
  if (!base || !modelId || vendorId !== 'gemini') return base
  const normalized = modelId.trim().replace(/^models\//i, '')
  const supportsLanguage = /^gemini-(?:3\.8|4)-live(?:-|$)/i.test(normalized)
  return supportsLanguage === base.supportsLanguage ? base : { ...base, supportsLanguage }
}

export function supportsSpeechVoice(vendorId: VoiceVendorId, model: string, voiceId: string): boolean {
  const trimmedModel = model.trim().toLowerCase()
  const trimmedVoice = voiceId.trim()
  if (!trimmedVoice) return false
  if (vendorId === 'openai' && /^tts-1(?:-|$)/.test(trimmedModel)) {
    return ['alloy', 'ash', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer'].includes(trimmedVoice)
  }
  if (vendorId === 'volcengine') {
    const builtin = VOLCENGINE_VENDOR.builtinVoices.find((voice) => voice.id === trimmedVoice)
    if (builtin?.compatibleModels?.length && trimmedModel) {
      return builtin.compatibleModels.includes(trimmedModel)
    }
    if (trimmedModel === 'seed-tts-1.1') {
      return !/_(?:uranus|jupiter)_bigtts$/i.test(trimmedVoice)
    }
    if (trimmedModel === 'seed-tts-2.0' || trimmedModel === 'doubao-tts-bigmodel') {
      return !/_(?:mars|wvae|jupiter)_bigtts$/i.test(trimmedVoice)
    }
  }
  return true
}
