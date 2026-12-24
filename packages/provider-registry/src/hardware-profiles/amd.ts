import type { LocalModelCatalog } from '../schemas/local-model'

export default [
  {
    label: 'Radeon 880M · 32GB',
    localizedLabels: {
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
        id: 'qwen3.5-4b-ud-iq3_xxs',
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        id: 'qwen3.5-9b-q4_0',
        priority: 2
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        id: 'minicpm5-15b-a2.5b-q4_k_m',
        priority: 3
      }
    ],
    profileId: 'amd-880m-32g'
  },
  {
    label: 'Radeon 890M · 64GB',
    localizedLabels: {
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
        id: 'qwen3.6-35b-a3b-iq4_xs',
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        id: 'qwen3.5-4b-ud-q4_k_xl',
        priority: 2
      }
    ],
    profileId: 'amd-890m-64g'
  },
  {
    label: 'Radeon 8060S · 128GB',
    localizedLabels: {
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
        id: 'qwen3.5-9b-q4_0',
        priority: 1
      },
      {
        contextSize: 32768,
        fit: 'recommended',
        id: 'qwen3.5-4b-q4_0',
        priority: 2
      }
    ],
    profileId: 'amd-8060s-128g'
  }
] satisfies LocalModelCatalog['officialProfiles']
