import { describe, expect, it } from 'vitest'

import { bundledCatalog } from '../bundled-catalog'
import { createRegistry } from '../registry'
import nvidiaLiveModels from './fixtures/nvidia-live-models.json'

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

// Single source for the live list, shared with the main-process resolver
// test. When NVIDIA rotates its catalog, update the fixture together with
// `src/providers/nvidia.ts` (#28198). This is the served list, not a chat
// compatibility claim: it includes specialized embedding/task models.
const NVIDIA_LIVE_MODEL_IDS: readonly string[] = nvidiaLiveModels.liveModelIds
const NVIDIA_DECISION_MODEL_IDS: readonly string[] = nvidiaLiveModels.decisionModelIds

describe('NVIDIA served catalog correspondence', () => {
  const registry = createRegistry(bundledCatalog)

  it('offers exactly the live served models (decision-endpoint models excluded)', () => {
    const offered = registry
      .getOverridesForProvider('nvidia')
      .map((override) => override.apiModelId ?? override.modelId)
      .sort()
    expect(offered).toEqual(NVIDIA_LIVE_MODEL_IDS.filter((id) => !NVIDIA_DECISION_MODEL_IDS.includes(id)).sort())
  })

  it.each(NVIDIA_LIVE_MODEL_IDS)('resolves live id %s to a preset', (apiId) => {
    const model = registry.findModel(apiId)
    const override = registry.findOverride('nvidia', apiId)
    // A standalone override (no base model) synthesizes its preset at runtime;
    // a renamed-id override instead points its modelId at the existing base model.
    expect(model?.id ?? override?.modelId).toBeTruthy()
    if (!model && !registry.findModel(override?.modelId ?? '')) expect(override?.name).toBeTruthy()
  })

  it('does not advertise video input on the NVIDIA offers the chat transport cannot carry', () => {
    const cases = [
      ['nvidia/cosmos-reason2-8b', { remove: ['video-recognition'] }, ['text', 'image']],
      // The detector's only documented input is video, so its offer clears
      // the input claim entirely rather than inventing a text capability.
      ['nvidia/ai-synthetic-video-detector', { remove: ['video-recognition', 'file-input'] }, []]
    ] as const
    for (const [apiId, capabilities, inputModalities] of cases) {
      const override = registry.findOverride('nvidia', apiId)
      expect(override?.capabilities).toEqual(capabilities)
      expect(override?.inputModalities).toEqual(inputModalities)
    }
  })

  it('resolves Cosmos Reason2 8B to its NVIDIA preset', () => {
    expect(registry.findModel('nvidia/cosmos-reason2-8b')).toMatchObject({
      id: 'cosmos-reason2-8b',
      ownedBy: 'nvidia',
      capabilities: ['reasoning', 'image-recognition', 'video-recognition', 'file-input'],
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['text']
    })
  })
})
