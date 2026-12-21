import { defineCreator } from './types'

// SafeSlice's single model is a reranker, so `kind: 'rerank'` tags it with the
// `rerank` capability (the id carries no `rerank` token). Context window and
// pricing from https://api.vitalfew.dev/v1/models and https://vitalfew.dev.
export default defineCreator({
  id: 'safeslice',
  name: 'SafeSlice',
  kind: 'rerank',
  idPrefixes: ['safeslice'],
  models: [{ id: 'safeslice-v2', name: 'SafeSlice v2', capabilities: ['rerank'], contextWindow: 8192 }]
})
