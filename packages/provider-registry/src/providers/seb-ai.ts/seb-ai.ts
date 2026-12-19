import { openaiCompatible } from './types'

export default openaiCompatible({
  id: 'seb-ai',
  name: 'Seb AI',
  availableInEditions: ['global'],
  baseUrl: 'https://sebaioffical.lovable.app/api/sebaiapi',
  website: {
    apiKey: 'https://sebaioffical.lovable.app',
    docs: 'https://sebaioffical.lovable.app/docs',
    models: 'https://sebaioffical.lovable.app',
    official: 'https://sebaioffical.lovable.app'
  },
  // Standalone models: Seb AI's ids are not in models.dev / models.json, so each
  // override carries its own `name` (+ `ownedBy`), which is what the catalog
  // schema provides for vendor-exclusive models. No pricing or context-window
  // figures are declared here — none are published by Seb AI — so the app
  // falls back to its defaults and to live `GET /v1/models` discovery.
  overrides: [
    { apiModelId: 'seb-ai-s1', modelId: 'seb-ai-s1', name: 'Seb AI S1', ownedBy: 'seb-ai' },
    { apiModelId: 'seb-ai-s1-pro', modelId: 'seb-ai-s1-pro', name: 'Seb AI S1 Pro', ownedBy: 'seb-ai' },
    { apiModelId: 'seb-ai-s2', modelId: 'seb-ai-s2', name: 'Seb AI S2', ownedBy: 'seb-ai' },
    { apiModelId: 'seb-ai-coder', modelId: 'seb-ai-coder', name: 'Seb AI Coder', ownedBy: 'seb-ai' },
    { apiModelId: 'seb-ai-s3', modelId: 'seb-ai-s3', name: 'Seb AI S3', ownedBy: 'seb-ai' },
    { apiModelId: 'seb-ai-s4', modelId: 'seb-ai-s4', name: 'Seb AI S4', ownedBy: 'seb-ai' },
    { apiModelId: 'seb-ai-s4-1', modelId: 'seb-ai-s4-1', name: 'Seb AI S4.1', ownedBy: 'seb-ai' }
  ]
})
