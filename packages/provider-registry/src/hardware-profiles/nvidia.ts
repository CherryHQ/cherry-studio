import type { HardwareProfile } from './types'

export default [
  {
    label: 'NVIDIA RTX 5080 · 16GB VRAM',
    match: {
      arch: 'x64',
      gpuPattern: 'RTX 5080',
      maxVramGB: 20,
      minVramGB: 14,
      platform: 'win32'
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-4b-instruct-2507', format: 'gguf', quant: 'Q4_K_M' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'gemma-4-12b-it', format: 'gguf', quant: 'Q4_K_M' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-9b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 3
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-4b', format: 'gguf', quant: 'UD-Q4_K_XL' },
        priority: 4
      }
    ],
    profileId: 'nvidia-rtx5080-16g'
  },
  {
    label: 'NVIDIA RTX Spark N1X · 128GB',
    match: {
      gpuPattern: 'Spark|GB10|N1X',
      minRamGB: 96
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'gemma-4-26b-a4b-it', format: 'gguf', quant: 'UD-Q4_K_M' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-4b-instruct-2507', format: 'gguf', quant: 'Q4_K_M' },
        priority: 2
      }
    ],
    profileId: 'nvidia-rtx-spark-128g'
  }
] satisfies HardwareProfile[]
