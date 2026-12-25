import type { HardwareProfile } from './types'

export default [
  {
    label: {
      'en-US': 'Apple M5 Ultra · 256GB (e.g. Mac Studio)',
      'zh-CN': 'Apple M5 Ultra · 256GB（如Mac Studio）'
    },
    match: {
      arch: 'arm64',
      cpuPattern: 'M5 Ultra',
      minRamGB: 192,
      platform: 'darwin'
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
    profileId: 'apple-m5-ultra-256g'
  }
] satisfies HardwareProfile[]
