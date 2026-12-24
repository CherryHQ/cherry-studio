import type { LocalModelCatalog } from '../schemas/local-model'

export default [
  {
    label: 'Intel Arc Pro B60 · 24GB VRAM',
    match: {
      gpuPattern: 'Arc.*B60',
      maxVramGB: 32,
      minVramGB: 20
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        id: 'qwen3.6-27b-q4_k_m',
        priority: 1
      }
    ],
    profileId: 'intel-arc-b60-24g'
  }
] satisfies LocalModelCatalog['officialProfiles']
