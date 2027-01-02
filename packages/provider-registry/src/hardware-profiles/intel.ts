import type { HardwareProfile } from './types'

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
        variant: { modelId: 'qwen3-6-27b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 1
      }
    ],
    profileId: 'intel-arc-b60-24g'
  }
] satisfies HardwareProfile[]
