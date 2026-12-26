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
        variant: { modelId: 'qwen4-35b-a3b', format: 'gguf', quant: 'UD-Q4_K_M' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-8-flash-next', format: 'gguf', quant: 'IQ4_NL' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'gemma-4-26b-a4b-it', format: 'gguf', quant: 'UD-Q4_K_M' },
        priority: 3
      }
    ],
    profileId: 'apple-m5-ultra-256g'
  },
  {
    label: {
      'en-US': 'Apple Silicon · 192GB+ Unified Memory',
      'zh-CN': 'Apple Silicon · 192GB 及以上统一内存'
    },
    match: {
      arch: 'arm64',
      minRamGB: 161,
      platform: 'darwin'
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen4-35b-a3b', format: 'gguf', quant: 'UD-Q4_K_M' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-8-flash-next', format: 'gguf', quant: 'IQ4_NL' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'gemma-4-26b-a4b-it', format: 'gguf', quant: 'UD-Q4_K_M' },
        priority: 3
      }
    ],
    profileId: 'apple-silicon-192g'
  },
  {
    label: {
      'en-US': 'Apple Silicon · 64–128GB Unified Memory',
      'zh-CN': 'Apple Silicon · 64–128GB 统一内存'
    },
    match: {
      arch: 'arm64',
      maxRamGB: 160,
      minRamGB: 57,
      platform: 'darwin'
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen4-35b-a3b', format: 'gguf', quant: 'UD-Q4_K_M' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'gemma-4-26b-a4b-it', format: 'gguf', quant: 'UD-Q4_K_M' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-6-27b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 3
      }
    ],
    profileId: 'apple-silicon-64g-128g'
  },
  {
    label: {
      'en-US': 'Apple Silicon · 48GB Unified Memory',
      'zh-CN': 'Apple Silicon · 48GB 统一内存'
    },
    match: {
      arch: 'arm64',
      maxRamGB: 56,
      minRamGB: 47,
      platform: 'darwin'
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen4-35b-a3b', format: 'gguf', quant: 'UD-IQ4_XS' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'gemma-4-26b-a4b-it', format: 'gguf', quant: 'UD-Q4_K_M' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-6-27b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 3
      }
    ],
    profileId: 'apple-silicon-48g'
  },
  {
    label: {
      'en-US': 'Apple Silicon · 32–36GB Unified Memory',
      'zh-CN': 'Apple Silicon · 32–36GB 统一内存'
    },
    match: {
      arch: 'arm64',
      maxRamGB: 46,
      minRamGB: 29,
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
        variant: { modelId: 'qwen3-6-27b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'gpt-oss-20b', format: 'gguf', quant: 'MXFP4' },
        priority: 3
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'minicpm5-15b-a2-5b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 4
      }
    ],
    profileId: 'apple-silicon-32g-36g'
  },
  {
    label: {
      'en-US': 'Apple Silicon · 24GB Unified Memory',
      'zh-CN': 'Apple Silicon · 24GB 统一内存'
    },
    match: {
      arch: 'arm64',
      maxRamGB: 28,
      minRamGB: 21,
      platform: 'darwin'
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'gpt-oss-20b', format: 'gguf', quant: 'MXFP4' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'minicpm5-15b-a2-5b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'gemma-4-12b-it', format: 'gguf', quant: 'Q4_K_M' },
        priority: 3
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-9b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 4
      }
    ],
    profileId: 'apple-silicon-24g'
  },
  {
    label: {
      'en-US': 'Apple Silicon · 16GB Unified Memory',
      'zh-CN': 'Apple Silicon · 16GB 统一内存'
    },
    match: {
      arch: 'arm64',
      maxRamGB: 20,
      minRamGB: 14,
      platform: 'darwin'
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-9b', format: 'gguf', quant: 'Q4_K_M' },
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
        variant: { modelId: 'qwen3-5-4b', format: 'gguf', quant: 'UD-Q4_K_XL' },
        priority: 3
      }
    ],
    profileId: 'apple-silicon-16g'
  },
  {
    label: {
      'en-US': 'Apple Silicon · 8GB Unified Memory',
      'zh-CN': 'Apple Silicon · 8GB 统一内存'
    },
    match: {
      arch: 'arm64',
      maxRamGB: 13,
      platform: 'darwin'
    },
    models: [
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-4b', format: 'gguf', quant: 'Q4_K_M' },
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-4b-instruct-2507', format: 'gguf', quant: 'Q4_K_M' },
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        variant: { modelId: 'qwen3-5-0-8b', format: 'safetensors', quant: 'MLX 4-bit' },
        priority: 3
      }
    ],
    profileId: 'apple-silicon-8g'
  }
] satisfies HardwareProfile[]
