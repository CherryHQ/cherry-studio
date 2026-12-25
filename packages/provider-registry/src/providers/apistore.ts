import { openaiCompatible } from './types'

export default openaiCompatible({
  id: 'apistore',
  name: 'API Store',
  availableInEditions: ['global', 'cn'],
  baseUrl: 'https://api.apistore.cloud/v1',
  reasoningFormat: { type: 'openai-chat' },
  website: {
    apiKey: 'https://apistore.cloud/keys',
    docs: 'https://apistore.cloud/docs',
    models: 'https://apistore.cloud/models',
    official: 'https://apistore.cloud'
  }
})
