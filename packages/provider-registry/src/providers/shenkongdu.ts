import { openaiCompatible } from './types'

export default openaiCompatible({
  id: 'shenkongdu',
  name: '深空渡',
  availableInEditions: ['global', 'cn'],
  baseUrl: 'https://api.shenkongdu.com/v1',
  anthropic: 'https://api.shenkongdu.com',
  website: {
    apiKey: 'https://shenkongdu.com/app/keys',
    docs: 'https://shenkongdu.com/docs',
    models: 'https://shenkongdu.com/models',
    official: 'https://shenkongdu.com'
  }
})
