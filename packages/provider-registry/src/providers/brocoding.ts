import { openaiCompatible } from './types'

export default openaiCompatible({
  id: 'brocoding',
  name: 'Brocoding',
  availableInEditions: ['global'],
  baseUrl: 'https://brocod.ing/v1',
  website: {
    apiKey: 'https://brocod.ing/keys',
    docs: 'https://brocod.ing/docs',
    models: 'https://brocod.ing/models',
    official: 'https://brocod.ing'
  }
})
