import { defineCreator } from './types'

export default defineCreator({
  id: 'perplexity',
  name: 'Perplexity',
  modelsDevProviders: ['perplexity'],
  idPrefixes: ['sonar'],
  models: [
    {
      id: 'pplx-decider-v1-3',
      name: 'Pplx Decider v1.3',
      capabilities: [],
      inputModalities: ['text'],
      outputModalities: ['text']
    }
  ],
  reasoningFamilies: [
    { pattern: '^sonar-reasoning|^sonar-deep-research', effort: ['low', 'medium', 'high'] },
    // Membership profile (no knobs): unanchored superset of the effort rule.
    { pattern: 'sonar-deep-research' }
  ]
})
