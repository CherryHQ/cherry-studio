import { describe, expect, it } from 'vitest'

import { bundledCatalog } from '../bundled-catalog'
import { createRegistry } from '../registry'

describe('NVIDIA embedding catalog', () => {
  const registry = createRegistry(bundledCatalog)

  it.each([
    ['nvidia/embed-qa-4', 'embed-qa-4', ['text']],
    ['nvidia/nv-embedqa-mistral-7b-v2', 'nv-embedqa-mistral-7b-v2', ['text']],
    ['snowflake/arctic-embed-l', 'arctic-embed-l', ['text']],
    ['nvidia/llama-3.2-nv-embedqa-1b-v1', 'llama-3-2-nv-embedqa-1b-v1', ['text']],
    ['nvidia/nemotron-3.5-embed-1b', 'nemotron-3-5-embed-1b', ['text', 'image']],
    ['nvidia/nemotron-3.5-embed-8b', 'nemotron-3-5-embed-8b', ['text', 'image']],
    ['nvidia/llama-3.2-nemoretriever-1b-vlm-embed-v1', 'llama-3-2-nemoretriever-1b-vlm-embed-v1', ['text', 'image']],
    ['nvidia/nvclip', 'nvclip', ['text', 'image']]
  ] as const)('resolves %s to its own vector preset', (apiId, id, inputModalities) => {
    expect(registry.findModel(apiId)).toMatchObject({
      id,
      ownedBy: apiId.split('/')[0],
      capabilities: ['embedding'],
      inputModalities,
      outputModalities: ['vector']
    })
  })
})
