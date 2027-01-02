import { defineProvider } from './types'

/**
 * OpenAI-compatible endpoint authenticated by the user's own OIDC identity
 * provider (`authMethods: ['oauth']`). No base URL ships: endpoint, issuer and
 * client id are user settings. OAuth runtime lives in `src/main/services/oauth/`.
 */
export default defineProvider({
  id: 'openai-oidc',
  name: 'OpenAI (OIDC)',
  availableInEditions: ['global', 'cn'],
  defaultChatEndpoint: 'openai-chat-completions',
  authMethods: ['oauth'],
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      reasoningFormat: { type: 'openai-chat' }
    }
  },
  metadata: {
    website: {
      official: 'https://openid.net/developers/how-connect-works/'
    }
  }
})
