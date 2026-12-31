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
  // Z.AI global web_search (docs.z.ai/api-reference/llm/chat-completion.md):
  // the unified ChatCompletionLanguageRequest schema admits `web_search`
  // (search_engine `search_pro_jina`) alongside function tools for the whole
  // GLM line — including GLM-5.3 Flash/FlashX and GLM-5.4, whose examples
  // show multimodal content with tools. Keep the same native set BigModel
  // serves (see zhipu.ts) as an explicit modelIds list (no glm-4/glm-5
  // prefixes) so future model lines cannot leak into native unverified.
  serverTools: [
    {
      id: 'web-search',
      modelScope: 'model-dependent',
      modelIds: [
        'glm-4',
        'glm-4-1v',
        'glm-4-5',
        'glm-4-5-air',
        'glm-4-5-flash',
        'glm-4-5v',
        'glm-4-6',
        'glm-4-6v',
        'glm-4-7',
        'glm-4-7-flash',
        'glm-4-7-flashx',
        'glm-4-7-maas',
        'glm-4-air',
        'glm-4-airx',
        'glm-4-flash',
        'glm-4-flashx',
        'glm-4-long',
        'glm-4-plus',
        'glm-5',
        'glm-5-1',
        'glm-5-2',
        'glm-5-2-fast',
        'glm-5-3',
        'glm-5-3-fast',
        'glm-5-3-flash',
        'glm-5-3-flashx',
        'glm-5-4',
        'glm-5-maas',
        'glm-5-turbo'
      ],
      vendors: ['zhipu']
    }
  ],
  overrides: ['glm-5', 'glm-5.1', 'glm-5.2', 'glm-5.2-fast', 'glm-5.3', 'glm-5.3-flash', 'glm-5.4'].map(
    (apiModelId) => ({
      apiModelId,
      parameterSupport: glmSamplingParameterSupport
    })
  )
})
