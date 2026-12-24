import type { LocalModelCatalog } from '../schemas/local-model'

export default [
  {
    label: 'Apple M5 Ultra · 256GB',
    localizedLabels: {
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
        id: 'gemma-4-26b-a4b-it-ud-q4_k_m',
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        id: 'qwen3-4b-instruct-2507-q4_k_m',
        priority: 2
      }
    ],
    profileId: 'apple-m5-ultra-256g'
  }
] satisfies LocalModelCatalog['officialProfiles']
