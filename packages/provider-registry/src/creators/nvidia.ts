import { defineCreator } from './types'

export default defineCreator({
  id: 'nvidia',
  name: 'NVIDIA',
  modelsDevProviders: ['nvidia'],
  families: ['nemotron'],
  idPrefixes: ['nemotron', 'nemoretriever', 'parakeet', 'llama-3-1-nemotron'],
  models: [
    {
      id: 'nemotron-3-5-lightning',
      name: 'Nemotron 3.5 Lightning 30B',
      family: 'nemotron',
      capabilities: ['function-call', 'reasoning', 'structured-output'],
      inputModalities: ['text'],
      outputModalities: ['text'],
      contextWindow: 1_000_000,
      maxOutputTokens: 131_072,
      openWeights: true,
      pricing: undefined,
      reasoning: { controls: [{ kind: 'budget', min: 1, max: 32_768 }, { kind: 'toggle' }] }
    },
    {
      id: 'embed-qa-4',
      name: 'Embed QA 4',
      capabilities: ['embedding'],
      inputModalities: ['text'],
      outputModalities: ['vector']
    },
    {
      id: 'nv-embedqa-mistral-7b-v2',
      name: 'NV-EmbedQA Mistral 7B v2',
      capabilities: ['embedding'],
      inputModalities: ['text'],
      outputModalities: ['vector']
    },
    {
      id: 'llama-3-2-nv-embedqa-1b-v1',
      name: 'Llama 3.2 NV-EmbedQA 1B v1',
      capabilities: ['embedding'],
      inputModalities: ['text'],
      outputModalities: ['vector']
    },
    {
      id: 'nemotron-3-5-embed-1b',
      name: 'Nemotron 3.5 Embed 1B',
      capabilities: ['embedding'],
      inputModalities: ['text', 'image'],
      outputModalities: ['vector']
    },
    {
      id: 'nemotron-3-5-embed-8b',
      name: 'Nemotron 3.5 Embed 8B',
      capabilities: ['embedding'],
      inputModalities: ['text', 'image'],
      outputModalities: ['vector']
    },
    {
      id: 'llama-3-2-nemoretriever-1b-vlm-embed-v1',
      name: 'Llama 3.2 NeMo Retriever 1B VLM Embed v1',
      capabilities: ['embedding'],
      inputModalities: ['text', 'image'],
      outputModalities: ['vector']
    },
    {
      id: 'nvclip',
      name: 'NVCLIP',
      capabilities: ['embedding'],
      inputModalities: ['text', 'image'],
      outputModalities: ['vector']
    },
    {
      id: 'cosmos-reason2-8b',
      name: 'Cosmos Reason2 8B',
      capabilities: ['reasoning', 'image-recognition', 'video-recognition', 'file-input'],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text'],
      contextWindow: 256_000,
      openWeights: true
    },
    {
      id: 'nemotron-3-5-decision-8b',
      name: 'Nemotron 3.5 Decision 8B',
      family: 'nemotron',
      capabilities: [],
      inputModalities: ['text'],
      outputModalities: ['text'],
      contextWindow: 131_072,
      openWeights: true
    },
    {
      id: 'llama-3-1-nemoguard-8b-topic-control',
      name: 'Llama 3.1 NemoGuard 8B Topic Control',
      capabilities: [],
      inputModalities: ['text'],
      outputModalities: ['text']
    }
  ],
  // The version segment is optional and open-ended (`nemotron-nano`, `nemotron-3-nano`,
  // `nemotron-3-5-lightning`), so a new release line only needs its tier word added here.
  reasoningFamilies: [
    { pattern: '(?:llama-3-1-)?nemotron-(?:\\d+(?:-\\d+)*-)?(?:nano|super|ultra|lightning)' },
    { pattern: '^muse-glimmer' }
  ]
})
