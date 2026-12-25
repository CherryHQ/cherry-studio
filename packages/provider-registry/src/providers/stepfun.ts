import { openaiCompatible } from './types'

export default openaiCompatible({
  id: 'stepfun',
  name: 'StepFun',
  availableInEditions: ['global', 'cn'],
  baseUrl: 'https://api.stepfun.com',
  anthropic: 'https://api.stepfun.com',
  website: {
    apiKey: 'https://platform.stepfun.com/interface-key',
    docs: 'https://platform.stepfun.com/docs/overview/concept',
    models: 'https://platform.stepfun.com/docs/llm/text',
    official: 'https://platform.stepfun.com/'
  },
  overrides: [{ modelId: 'step-5', apiModelId: 'step-5' }]
})
