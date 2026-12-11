import { defineProvider } from './types'

export default defineProvider({
  id: 'elevenlabs',
  name: 'ElevenLabs',
  availableInEditions: ['global'],
  authMethods: ['api-key'],
  defaultChatEndpoint: 'openai-text-to-speech',
  endpointConfigs: {
    'openai-text-to-speech': { adapterFamily: 'openai', baseUrl: 'https://api.elevenlabs.io/v1' }
  },
  metadata: {
    website: {
      official: 'https://elevenlabs.io/',
      apiKey: 'https://elevenlabs.io/app/settings/api-keys',
      docs: 'https://elevenlabs.io/docs/api-reference'
    }
  },
  overrides: [
    ['eleven_flash_v2_5', 'Eleven Flash v2.5'],
    ['eleven_multilingual_v2', 'Eleven Multilingual v2'],
    ['eleven_turbo_v2_5', 'Eleven Turbo v2.5']
  ].map(([apiModelId, name]) => ({
    apiModelId,
    name,
    capabilities: { add: ['audio-generation'] },
    endpointTypes: ['openai-text-to-speech'],
    inputModalities: ['text'],
    outputModalities: ['audio']
  }))
})
