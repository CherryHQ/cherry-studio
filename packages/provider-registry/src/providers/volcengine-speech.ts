import { defineProvider } from './types'

export default defineProvider({
  id: 'volcengine-speech',
  name: 'Volcengine Speech',
  availableInEditions: ['cn', 'global'],
  defaultChatEndpoint: 'openai-text-to-speech',
  endpointConfigs: {
    'openai-text-to-speech': { adapterFamily: 'openai', baseUrl: 'https://openspeech.bytedance.com' }
  },
  metadata: {
    website: {
      official: 'https://www.volcengine.com/product/doubao-voice',
      apiKey: 'https://console.volcengine.com/speech/service',
      docs: 'https://docs.volcengine.com/docs/doubao-voice'
    }
  },
  overrides: [
    ...['2.0', '1.1'].map((version) => ({
      apiModelId: `seed-tts-${version}`,
      name: `Doubao Seed TTS ${version}`,
      capabilities: { add: ['audio-generation' as const] },
      endpointTypes: ['openai-text-to-speech' as const],
      inputModalities: ['text' as const],
      outputModalities: ['audio' as const]
    })),
    {
      apiModelId: 'doubao-realtime',
      name: 'Doubao Realtime Voice',
      capabilities: { add: ['realtime'] },
      inputModalities: ['text', 'audio'],
      outputModalities: ['text', 'audio']
    }
  ]
})
