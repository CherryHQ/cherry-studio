import { glmSamplingParameterSupport } from './parameterSupports'
import { openaiCompatible } from './types'

export default openaiCompatible({
  id: 'zai',
  name: 'zai',
  availableInEditions: ['global'],
  baseUrl: 'https://api.z.ai/api/paas/v4/',
  anthropic: 'https://api.z.ai/api/anthropic',
  website: {
    apiKey: 'https://z.ai/manage-apikey/apikey-list',
    docs: 'https://docs.z.ai/',
    models: 'https://docs.z.ai/models',
    official: 'https://z.ai'
  },
  presetProviderId: 'zhipu',
  overrides: ['glm-5', 'glm-5.1', 'glm-5.2', 'glm-5.2-fast', 'glm-5.3', 'glm-5.3-flash', 'glm-5.4'].map(
    (apiModelId) => ({
      apiModelId,
      parameterSupport: glmSamplingParameterSupport
    })
  )
})
