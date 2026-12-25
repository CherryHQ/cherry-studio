import type { HardwareProfile } from './types'

export default [
  {
    label: {
      'en-US': 'Radeon 880M · 32GB (e.g. Lenovo Xiaoxin Pro 16 GT)',
      'zh-CN': 'Radeon 880M · 32GB（如联想小新 Pro 16 GT）'
    },
    match: {
      arch: 'x64',
      gpuPattern: '880M',
      maxRamGB: 47,
      minRamGB: 28,
      platform: 'win32'
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-9b', format: 'gguf', quant: 'UD-Q4_K_XL' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-4b', format: 'gguf', quant: 'UD-IQ3_XXS' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'minicpm5-15b-a2-5b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 3
      },
      {
        fit: 'not_recommended',
        variant: { modelId: 'gemma-4-12b-it', format: 'gguf', quant: 'Q4_K_M' }
      }
    ],
    profileId: 'amd-880m-32g'
  },
  {
    label: {
      'en-US': 'Radeon 890M · 64GB (e.g. GMKtec EVO-X1 Pro)',
      'zh-CN': 'Radeon 890M · 64GB（如极摩客 EVO-X1 Pro）'
    },
    match: {
      arch: 'x64',
      gpuPattern: '890M',
      maxRamGB: 95,
      minRamGB: 48
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-6-35b-a3b', format: 'gguf', quant: 'IQ4_XS' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-4b', format: 'gguf', quant: 'UD-Q4_K_XL' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-9b', format: 'gguf', quant: 'Q4_0' },
        priority: 3
      }
    ],
    profileId: 'amd-890m-64g'
  },
  {
    label: {
      'en-US': 'Radeon 8060S · 128GB (e.g. Linglong Xinghe AMD 395)',
      'zh-CN': 'Radeon 8060S · 128GB（如玲珑星核 AMD 395）'
    },
    match: {
      arch: 'x64',
      gpuPattern: '8060S',
      minRamGB: 96,
      platform: 'win32'
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-9b', format: 'gguf', quant: 'Q4_0' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-4b', format: 'gguf', quant: 'Q4_0' },
        priority: 2
      }
    ],
    profileId: 'amd-8060s-128g'
  }
] satisfies HardwareProfile[]
