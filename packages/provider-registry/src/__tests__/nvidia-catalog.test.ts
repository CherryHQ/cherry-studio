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

  it('does not advertise video input on any NVIDIA offer whose base model claims it', () => {
    // The openai-chat transport cannot deliver video parts to this host, so
    // every offer inheriting video from its creator base must strip it.
    // Sweeping all offers (not a hand-picked list) keeps new offers honest
    // when a creator model gains video input upstream.
    for (const override of registry.getOverridesForProvider('nvidia')) {
      const base = registry.findModel(override.modelId)
      if (!base) continue // standalone override: carries its own inputModalities
      const baseClaimsVideo =
        base.capabilities?.includes('video-recognition') || base.inputModalities?.includes('video')
      if (!baseClaimsVideo) continue
      expect(override.capabilities?.remove, override.modelId).toContain('video-recognition')
      expect(override.inputModalities, override.modelId).toBeDefined()
      expect(override.inputModalities, override.modelId).not.toContain('video')
    }
    // The detector's only documented input is video; its non-empty text claim
    // is what released v5 clients honor (empty overrides are ignored there).
    const detector = registry.findOverride('nvidia', 'nvidia/ai-synthetic-video-detector')
    expect(detector?.capabilities).toEqual({ remove: ['video-recognition', 'file-input'] })
    expect(detector?.inputModalities).toEqual(['text'])
  })

  it('publishes no empty inputModalities override into the v5 remote stream', () => {
    // Older v5 clients ignore an empty override (length guard) and keep the
    // preset claim, so [] is a new runtime-interpreted value requiring a
    // schema-version bump + REGISTRY_MIN_APP_VERSION raise — see CLAUDE.md.
    for (const override of registry.getOverridesForProvider('nvidia')) {
      if (override.inputModalities != null) expect(override.inputModalities.length, override.modelId).toBeGreaterThan(0)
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
