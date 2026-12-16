import { openaiCompatible } from './types'

export default openaiCompatible({
  id: 'sinogate',
  name: 'SinoGate',
  availableInEditions: ['global'],
  baseUrl: 'https://api.sinogate.ai/v1',
  anthropic: 'https://api.sinogate.ai',
  website: {
    apiKey: 'https://sinogate.ai/app/keys',
    docs: 'https://sinogate.ai/docs',
    models: 'https://sinogate.ai/models',
    official: 'https://sinogate.ai'
  }
})
