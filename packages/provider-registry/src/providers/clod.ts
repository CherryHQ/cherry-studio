import { openaiCompatible } from './types'

export default openaiCompatible({
  id: 'clod',
  name: 'CLōD',
  availableInEditions: ['global'],
  baseUrl: 'https://api.clod.io/v1',
  website: {
    apiKey: 'https://app.clod.io',
    docs: 'https://clod.io/docs',
    models: 'https://clod.io/models',
    official: 'https://clod.io'
  }
})
