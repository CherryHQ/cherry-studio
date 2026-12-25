import { modelMetadata, sources } from './metadata'
import type { LocalModel } from './types'

const mlxQwen = {
  repo: 'mlx-community/Qwen3.5-0.8B-4bit',
  revision: 'da28692b5f139cb0ec58a356b437486b7dac7462'
}

export const qwen = [
  {
    ...modelMetadata('qwen3-8-flash-next', 262144),
    vendor: 'Qwen',
    variants: [
      {
        format: 'gguf',
        quant: 'Q2_0',
        files: [
          {
            relPath: 'model-00001-of-00002.gguf',
            sha256: '69820c02ec7d0b45ef2ebb19d6620299db749fe2aded7f39f93c6b88b199b720',
            sizeBytes: 37623740192,
            sources: [
              {
                source: 'huggingface',
                repo: 'ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF',
                revision: 'c3e6af47c7b11706ce9e81bf93044468c696c2aa',
                remoteFile: 'Q2_0/Qwen3.8-Flash-Next-GSQ-RCO-Q2_0-00001-of-00002.gguf'
              },
              {
                source: 'hf-mirror',
                repo: 'ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF',
                revision: 'c3e6af47c7b11706ce9e81bf93044468c696c2aa',
                remoteFile: 'Q2_0/Qwen3.8-Flash-Next-GSQ-RCO-Q2_0-00001-of-00002.gguf'
              }
            ]
          },
          {
            relPath: 'model-00002-of-00002.gguf',
            sha256: '316b46f3a2dbd68c900f43136ab9449f9dcc3725dfd8c794847c204bc161e113',
            sizeBytes: 28800138432,
            sources: [
              {
                source: 'huggingface',
                repo: 'ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF',
                revision: 'c3e6af47c7b11706ce9e81bf93044468c696c2aa',
                remoteFile: 'Q2_0/Qwen3.8-Flash-Next-GSQ-RCO-Q2_0-00002-of-00002.gguf'
              },
              {
                source: 'hf-mirror',
                repo: 'ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF',
                revision: 'c3e6af47c7b11706ce9e81bf93044468c696c2aa',
                remoteFile: 'Q2_0/Qwen3.8-Flash-Next-GSQ-RCO-Q2_0-00002-of-00002.gguf'
              }
            ]
          },
          {
            relPath: 'tokenizer.json',
            sha256: '0997f410c57a1f4e53b09e4be8f4a172d90edd9564368fb0847030937229b9f3',
            sizeBytes: 12809320,
            sources: [
              {
                source: 'huggingface',
                repo: 'Qwen/Qwen3.8-Flash-Next',
                revision: '812d96e10a0dd82b69d749e68693698cf6c36daa',
                remoteFile: 'tokenizer.json'
              },
              {
                source: 'hf-mirror',
                repo: 'Qwen/Qwen3.8-Flash-Next',
                revision: '812d96e10a0dd82b69d749e68693698cf6c36daa',
                remoteFile: 'tokenizer.json'
              }
            ]
          },
          {
            relPath: 'tokenizer_config.json',
            sha256: '207c03c41a06a9c3b0cc527d8a56115159c1eac6b59a4ffae85b646e773d074e',
            sizeBytes: 9984,
            sources: [
              {
                source: 'huggingface',
                repo: 'Qwen/Qwen3.8-Flash-Next',
                revision: '812d96e10a0dd82b69d749e68693698cf6c36daa',
                remoteFile: 'tokenizer_config.json'
              },
              {
                source: 'hf-mirror',
                repo: 'Qwen/Qwen3.8-Flash-Next',
                revision: '812d96e10a0dd82b69d749e68693698cf6c36daa',
                remoteFile: 'tokenizer_config.json'
              }
            ]
          }
        ],
        bindings: [
          {
            id: 'strata-qwen3.8-flash-next-q2_0',
            engine: 'strata',
            compatible: '0.1',
            name: 'Qwen3.8-Flash-Next',
            group: 'Strata',
            tunedFor: 'apple',
            inputModalities: ['text'],
            contextWindow: 32768,
            contextSize: 8192,
            thinkingToggle: true,
            functionCall: true,
            repoLinks: ['ISTA-DASLab/Qwen3.8-Flash-Next-GSQ-RCO-GGUF']
          }
        ]
      },

      {
        format: 'gguf',
        quant: 'IQ4_NL',
        files: [
          {
            key: 'weights',
            relPath: 'Qwen3.8-Flash-Next-IQ4_NL-00001-of-00002.gguf',
            sha256: 'fff211678a8e954f8872998f549728653e3e4a285af2cee9c1d2e4017cc488f7',
            sizeBytes: 10945568,
            sources: sources(
              'ggml-org/Qwen3.8-Flash-Next-GGUF',
              'a3e717e66206086bffa2be26abbbf22e84e93f36',
              '4087a4a5fc21db595ad428b1b2a9da5e88d331bf',
              'huggingface'
            )
          },
          {
            key: 'weights-2',
            relPath: 'Qwen3.8-Flash-Next-IQ4_NL-00002-of-00002.gguf',
            sha256: 'cda8655e452be8307cc4035a6aabe9c6e000ad0be5d6a9281f79d7573cd41a96',
            sizeBytes: 102037963584,
            sources: sources(
              'ggml-org/Qwen3.8-Flash-Next-GGUF',
              'a3e717e66206086bffa2be26abbbf22e84e93f36',
              '59616d7bbeaddd34a2c3e90f6eb33369b836907a',
              'huggingface'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-Qwen3.8-Flash-Next-Q8_0.gguf',
            sha256: 'b2e9b5e4a44c107f8867e67dbf09b607fd99ae33c1a97a60a6720aeb252a9dad',
            sizeBytes: 616703104,
            sources: sources(
              'ggml-org/Qwen3.8-Flash-Next-GGUF',
              'a3e717e66206086bffa2be26abbbf22e84e93f36',
              '4f9ee6ace22d4363e66d687fd8455651c3ca2e9c',
              'huggingface'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 65536,
            group: 'Qwen',
            id: 'qwen3.8-flash-next-iq4_nl',
            preset: true,
            name: 'Qwen3.8-Flash-Next',
            provenance: {
              license: {
                spdx: 'LicenseRef-Qwen-Community-1.0',
                url: 'https://huggingface.co/Qwen/Qwen3.8-Flash-Next/blob/812d96e10a0dd82b69d749e68693698cf6c36daa/LICENSE'
              },
              upstream: {
                revision: '812d96e10a0dd82b69d749e68693698cf6c36daa',
                url: 'https://huggingface.co/Qwen/Qwen3.8-Flash-Next'
              }
            },
            repoLinks: ['ggml-org/Qwen3.8-Flash-Next-GGUF'],
            sampling: {
              presencePenalty: 0,
              temperature: 1,
              topK: 20,
              topP: 0.95
            },
            summary: {
              'en-US': 'Designed for multi-step tool tasks on a large-memory workstation.',
              'zh-CN': '面向复杂工具任务，适合在大内存工作站上运行多步智能体。'
            }
          }
        ]
      }
    ]
  },
  {
    ...modelMetadata('qwen3-5-4b'),
    vendor: 'Qwen',
    variants: [
      {
        format: 'gguf',
        quant: 'Q4_K_M',
        files: [
          {
            key: 'weights',
            relPath: 'Qwen3.5-4B-Q4_K_M.gguf',
            sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4',
            sizeBytes: 2740937888,
            sources: sources(
              'unsloth/Qwen3.5-4B-GGUF',
              'e87f176479d0855a907a41277aca2f8ee7a09523',
              '167b4afc359863325cb4164418c715421b4e9118',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: 'cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864',
            sizeBytes: 672423616,
            sources: sources(
              'unsloth/Qwen3.5-4B-GGUF',
              'e87f176479d0855a907a41277aca2f8ee7a09523',
              '167b4afc359863325cb4164418c715421b4e9118',
              'huggingface'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 65536,
            group: 'Qwen',
            id: 'qwen3.5-4b-q4_k_m',
            preset: true,
            name: 'Qwen3.5 4B',
            provenance: {
              conversion: {
                license: {
                  spdx: 'Apache-2.0',
                  url: 'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/tree/e87f176479d0855a907a41277aca2f8ee7a09523'
                },
                revision: 'e87f176479d0855a907a41277aca2f8ee7a09523',
                url: 'https://huggingface.co/unsloth/Qwen3.5-4B-GGUF'
              },
              license: {
                spdx: 'Apache-2.0',
                url: 'https://huggingface.co/Qwen/Qwen3.5-4B/blob/851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a/LICENSE'
              },
              upstream: {
                revision: '851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a',
                url: 'https://huggingface.co/Qwen/Qwen3.5-4B'
              }
            },
            repoLinks: ['unsloth/Qwen3.5-4B-GGUF'],
            sampling: {
              presencePenalty: 1.5,
              temperature: 1,
              topK: 20,
              topP: 0.95
            },
            summary: {
              'en-US': 'A small download for a first local Q&A agent.',
              'zh-CN': '模型文件小，适合搭建第一个本地问答智能体。'
            },
            thinkingToggle: true
          }
        ]
      },
      {
        format: 'gguf',
        quant: 'Q4_0',
        files: [
          {
            key: 'weights',
            relPath: 'Qwen3.5-4B-Q4_0.gguf',
            sha256: '298fcb5fe7a77ccc79745ae24751560c5ac56874caff4bb39b1f2055bd72b8bb',
            sizeBytes: 2583221408,
            sources: sources(
              'unsloth/Qwen3.5-4B-GGUF',
              'e87f176479d0855a907a41277aca2f8ee7a09523',
              '167b4afc359863325cb4164418c715421b4e9118',
              'huggingface'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: 'cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864',
            sizeBytes: 672423616,
            sources: sources(
              'unsloth/Qwen3.5-4B-GGUF',
              'e87f176479d0855a907a41277aca2f8ee7a09523',
              '167b4afc359863325cb4164418c715421b4e9118',
              'huggingface'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 65536,
            group: 'Qwen',
            id: 'qwen3.5-4b-q4_0',
            preset: true,
            name: 'Qwen3.5 4B Q4_0',
            provenance: {
              license: {
                spdx: 'Apache-2.0',
                url: 'https://huggingface.co/Qwen/Qwen3.5-4B/blob/851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a/LICENSE'
              },
              upstream: {
                revision: '851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a',
                url: 'https://huggingface.co/Qwen/Qwen3.5-4B'
              }
            },
            repoLinks: ['unsloth/Qwen3.5-4B-GGUF'],
            sampling: {
              presencePenalty: 1.5,
              temperature: 1,
              topK: 20,
              topP: 0.95
            },
            summary: {
              'en-US': 'Qwen3.5 4B in Q4_0, measured faster on AMD Radeon graphics.',
              'zh-CN': 'Qwen3.5 4B 的 Q4_0 版本，在 AMD Radeon 显卡上实测更快。'
            },
            thinkingToggle: true,
            tunedFor: 'amd'
          }
        ]
      },
      {
        format: 'gguf',
        quant: 'UD-IQ3_XXS',
        files: [
          {
            relPath: 'Qwen3.5-4B-UD-IQ3_XXS.gguf',
            sha256: '00aab66a2359a9afc52f0ab757e61f9be1656e6fcaba8468bd95579a8b2cbc40',
            sizeBytes: 1949047968,
            sources: sources(
              'unsloth/Qwen3.5-4B-GGUF',
              'e87f176479d0855a907a41277aca2f8ee7a09523',
              '167b4afc359863325cb4164418c715421b4e9118',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: 'cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864',
            sizeBytes: 672423616,
            sources: sources(
              'unsloth/Qwen3.5-4B-GGUF',
              'e87f176479d0855a907a41277aca2f8ee7a09523',
              '167b4afc359863325cb4164418c715421b4e9118',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'Qwen',
            id: 'qwen3.5-4b-ud-iq3_xxs',
            name: {
              'en-US': 'Qwen3.5 4B',
              'zh-CN': 'Qwen3.5 4B'
            },
            repoLinks: ['unsloth/Qwen3.5-4B-GGUF'],
            summary: {
              'en-US': 'Compact 3-bit dynamic quant tuned for thin-and-light laptops like Radeon 880M.',
              'zh-CN': '极轻量 3-bit 动态量化版本，在 Radeon 880M 等轻薄本上响应迅速。'
            },
            thinkingToggle: true
          }
        ]
      },
      {
        format: 'gguf',
        quant: 'UD-Q4_K_XL',
        files: [
          {
            relPath: 'Qwen3.5-4B-UD-Q4_K_XL.gguf',
            sha256: 'b252c5610a42ca82d20fe2a12813e9d069eed89292907e26c783eeb0bc961bc7',
            sizeBytes: 2912109728,
            sources: sources(
              'unsloth/Qwen3.5-4B-GGUF',
              'e87f176479d0855a907a41277aca2f8ee7a09523',
              '167b4afc359863325cb4164418c715421b4e9118',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: 'cd88edcf8d031894960bb0c9c5b9b7e1fea6ebee02b9f7ce925a00d12891f864',
            sizeBytes: 672423616,
            sources: sources(
              'unsloth/Qwen3.5-4B-GGUF',
              'e87f176479d0855a907a41277aca2f8ee7a09523',
              '167b4afc359863325cb4164418c715421b4e9118',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'Qwen',
            id: 'qwen3.5-4b-ud-q4_k_xl',
            name: {
              'en-US': 'Qwen3.5 4B',
              'zh-CN': 'Qwen3.5 4B'
            },
            repoLinks: ['unsloth/Qwen3.5-4B-GGUF'],
            summary: {
              'en-US': 'Higher-precision Unsloth Dynamic 4B quant balancing accuracy and speed.',
              'zh-CN': '4B 高精度 Unsloth Dynamic 量化版，兼顾画质与响应速度。'
            },
            thinkingToggle: true
          }
        ]
      },
      {
        format: 'gguf',
        quant: 'UD-IQ2_XXS',
        files: [
          {
            relPath: 'model.gguf',
            sizeBytes: 1520217248,
            sha256: '4c1ba794e8d6098f4fb6482b4db6e880c80b5ee0b4c64d8668afaf9541163677',
            sources: sources(
              'unsloth/Qwen3.5-4B-GGUF',
              'e87f176479d0855a907a41277aca2f8ee7a09523',
              '167b4afc359863325cb4164418c715421b4e9118',
              'huggingface'
            ).map((source) => ({ ...source, remoteFile: 'Qwen3.5-4B-UD-IQ2_XXS.gguf' }))
          }
        ],
        bindings: [
          {
            id: 'ryzen-qwen3.5-4b-ud-iq2_xxs',
            engine: 'ryzen-hybrid-bridge',
            compatible: '0.1',
            name: 'Qwen3.5 4B (Ryzen Vulkan)',
            group: 'Ryzen Hybrid Bridge',
            template: 'qwen3.5',
            functionCall: true,
            contextWindow: 32768,
            inputModalities: ['text'],
            thinkingToggle: true
          }
        ]
      }
    ]
  },
  {
    ...modelMetadata('qwen3-5-9b'),
    vendor: 'Qwen',
    variants: [
      {
        format: 'gguf',
        quant: 'Q4_K_M',
        files: [
          {
            key: 'weights',
            relPath: 'Qwen3.5-9B-Q4_K_M.gguf',
            sha256: '03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8',
            sizeBytes: 5680522464,
            sources: sources(
              'unsloth/Qwen3.5-9B-GGUF',
              '3885219b6810b007914f3a7950a8d1b469d598a5',
              'ae90f0d1c1be2b9250b0ef68265615f6fe3c777b',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: 'f70dc3509053962b0d0d3ee8a7eacebf5d60aa560cad78254ae8698516ae029f',
            sizeBytes: 918166080,
            sources: sources(
              'unsloth/Qwen3.5-9B-GGUF',
              '3885219b6810b007914f3a7950a8d1b469d598a5',
              'ae90f0d1c1be2b9250b0ef68265615f6fe3c777b',
              'huggingface'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 65536,
            group: 'Qwen',
            id: 'qwen3.5-9b-q4_k_m',
            preset: true,
            name: 'Qwen3.5 9B',
            provenance: {
              conversion: {
                license: {
                  spdx: 'Apache-2.0',
                  url: 'https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/tree/3885219b6810b007914f3a7950a8d1b469d598a5'
                },
                revision: '3885219b6810b007914f3a7950a8d1b469d598a5',
                url: 'https://huggingface.co/unsloth/Qwen3.5-9B-GGUF'
              },
              license: {
                spdx: 'Apache-2.0',
                url: 'https://huggingface.co/Qwen/Qwen3.5-9B/blob/c202236235762e1c871ad0ccb60c8ee5ba337b9a/LICENSE'
              },
              upstream: {
                revision: 'c202236235762e1c871ad0ccb60c8ee5ba337b9a',
                url: 'https://huggingface.co/Qwen/Qwen3.5-9B'
              }
            },
            repoLinks: ['unsloth/Qwen3.5-9B-GGUF'],
            sampling: {
              presencePenalty: 1.5,
              temperature: 1,
              topK: 20,
              topP: 0.95
            },
            summary: {
              'en-US': 'Use its long context to ask follow-up questions about a document.',
              'zh-CN': '支持较长上下文，适合围绕同一份文档连续追问。'
            },
            thinkingToggle: true
          }
        ]
      },
      {
        format: 'gguf',
        quant: 'Q4_0',
        files: [
          {
            key: 'weights',
            relPath: 'Qwen3.5-9B-Q4_0.gguf',
            sha256: '17670346b4260ddcb0173965145155885024f3c9a4a24389a3370751edbcde24',
            sizeBytes: 5379417312,
            sources: sources(
              'unsloth/Qwen3.5-9B-GGUF',
              '3885219b6810b007914f3a7950a8d1b469d598a5',
              'ae90f0d1c1be2b9250b0ef68265615f6fe3c777b',
              'huggingface'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: 'f70dc3509053962b0d0d3ee8a7eacebf5d60aa560cad78254ae8698516ae029f',
            sizeBytes: 918166080,
            sources: sources(
              'unsloth/Qwen3.5-9B-GGUF',
              '3885219b6810b007914f3a7950a8d1b469d598a5',
              'ae90f0d1c1be2b9250b0ef68265615f6fe3c777b',
              'huggingface'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 65536,
            group: 'Qwen',
            id: 'qwen3.5-9b-q4_0',
            preset: true,
            name: 'Qwen3.5 9B Q4_0',
            provenance: {
              license: {
                spdx: 'Apache-2.0',
                url: 'https://huggingface.co/Qwen/Qwen3.5-9B/blob/c202236235762e1c871ad0ccb60c8ee5ba337b9a/LICENSE'
              },
              upstream: {
                revision: 'c202236235762e1c871ad0ccb60c8ee5ba337b9a',
                url: 'https://huggingface.co/Qwen/Qwen3.5-9B'
              }
            },
            repoLinks: ['unsloth/Qwen3.5-9B-GGUF'],
            sampling: {
              presencePenalty: 1.5,
              temperature: 1,
              topK: 20,
              topP: 0.95
            },
            summary: {
              'en-US': 'Qwen3.5 9B in Q4_0, measured faster on AMD Radeon graphics.',
              'zh-CN': 'Qwen3.5 9B 的 Q4_0 版本，在 AMD Radeon 显卡上实测更快。'
            },
            thinkingToggle: true,
            tunedFor: 'amd'
          }
        ]
      }
    ]
  },
  {
    ...modelMetadata('qwen3-6-35b-a3b'),
    vendor: 'Qwen',
    variants: [
      {
        format: 'gguf',
        quant: 'IQ4_XS',
        files: [
          {
            key: 'weights',
            relPath: 'Qwen3.6-35B-A3B-UD-IQ4_XS.gguf',
            sha256: '649d7508507b84638732c4f52c24c8b15843c6dca2f3ff793ae07c14a67ebbb3',
            sizeBytes: 17730509792,
            sources: sources(
              'unsloth/Qwen3.6-35B-A3B-GGUF',
              'a483e9e6cbd595906af30beda3187c2663a1118c',
              '05cf9eafdddff86866fc5aba71b47f65690d5159',
              'huggingface'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: '8971ee4f331ff0a4c609374f32984b3d4e6dc086c0aa35f1d637fad1829e887f',
            sizeBytes: 899283680,
            sources: sources(
              'unsloth/Qwen3.6-35B-A3B-GGUF',
              'a483e9e6cbd595906af30beda3187c2663a1118c',
              'a2a9fd3585d658243e64acd133f247980392f82b',
              'huggingface'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 65536,
            group: 'Qwen',
            id: 'qwen3.6-35b-a3b-iq4_xs',
            preset: true,
            name: 'Qwen3.6 35B A3B',
            provenance: {
              license: {
                spdx: 'Apache-2.0',
                url: 'https://huggingface.co/Qwen/Qwen3.6-35B-A3B/blob/345d467b117d1fd5eda9b879a5988de9ae5f47a7/LICENSE'
              },
              upstream: {
                revision: '345d467b117d1fd5eda9b879a5988de9ae5f47a7',
                url: 'https://huggingface.co/Qwen/Qwen3.6-35B-A3B'
              }
            },
            repoLinks: ['unsloth/Qwen3.6-35B-A3B-GGUF'],
            sampling: {
              presencePenalty: 1.5,
              temperature: 1,
              topK: 20,
              topP: 0.95
            },
            summary: {
              'en-US': 'Mixture-of-experts model that activates 3B parameters per token. Needs plenty of memory.',
              'zh-CN': '混合专家模型，每个 token 只激活 3B 参数，需要较大内存。'
            },
            thinkingToggle: true,
            tunedFor: 'amd'
          }
        ]
      }
    ]
  },
  {
    ...modelMetadata('qwen4-35b-a3b'),
    vendor: 'Qwen',
    variants: [
      {
        format: 'gguf',
        quant: 'UD-Q4_K_M',
        files: [
          {
            relPath: 'UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00001-of-00002.gguf',
            sha256: 'd37d19099ff3c2eebc58c0bea9e0919fb4a1a4697d61e6081660762489b5f433',
            sizeBytes: 23664328800,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '665334bb323f5d8132b7589111c5e794695a14a1',
              'modelscope'
            )
          },
          {
            relPath: 'UD-Q4_K_M/Qwen4-35B-A3B-UD-Q4_K_M-00002-of-00002.gguf',
            sha256: '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4',
            sizeBytes: 11520258240,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '0cf55b45d14d0748b18b60b317acef3f8acf6091',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: '3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6',
            sizeBytes: 899283200,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '0cf55b45d14d0748b18b60b317acef3f8acf6091',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'Qwen',
            id: 'qwen4-35b-a3b-ud-q4_k_m',
            name: {
              'en-US': 'Qwen4 35B A3B',
              'zh-CN': 'Qwen4 35B A3B'
            },
            repoLinks: ['unsloth/Qwen4-35B-A3B-GGUF'],
            summary: {
              'en-US': 'High-throughput MoE flagship model with multimodal inputs and 1M context.',
              'zh-CN': '高吞吐 MoE 旗舰模型，支持多模态与超长原生上下文。'
            },
            thinkingToggle: true
          }
        ]
      },
      {
        format: 'gguf',
        quant: 'UD-IQ4_XS',
        files: [
          {
            relPath: 'UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf',
            sha256: '9ac1d6d207656af457571f7acd06896f0af1a71c40cd14ea1c99d2c1d2bd1832',
            sizeBytes: 20516282464,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '4ce9a4d3da7e56c3ebb577d707db47f9830db3f8',
              'modelscope'
            )
          },
          {
            relPath: 'UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00002-of-00002.gguf',
            sha256: '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4',
            sizeBytes: 11520258240,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '0cf55b45d14d0748b18b60b317acef3f8acf6091',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: '3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6',
            sizeBytes: 899283200,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '0cf55b45d14d0748b18b60b317acef3f8acf6091',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'Qwen',
            id: 'qwen4-35b-a3b-ud-iq4_xs',
            name: {
              'en-US': 'Qwen4 35B A3B',
              'zh-CN': 'Qwen4 35B A3B'
            },
            repoLinks: ['unsloth/Qwen4-35B-A3B-GGUF'],
            summary: {
              'en-US': 'Compact 4-bit dynamic MoE flagship model sized for 48 GB unified-memory systems.',
              'zh-CN': '紧凑 4-bit 动态量化 MoE 旗舰模型，适合 48GB 统一内存设备运行。'
            },
            thinkingToggle: true
          }
        ]
      },
      {
        format: 'gguf',
        quant: 'UD-IQ2_XS',
        files: [
          {
            relPath: 'UD-IQ2_XS/Qwen4-35B-A3B-UD-IQ2_XS-00001-of-00002.gguf',
            sha256: '790e2aa968be66f52fd0a0c0d34d41f7f4c1695e63bdb6e72212027076a2b155',
            sizeBytes: 12954108000,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '1a7b4d2732385d40737a58ee1a47516a33469cf7',
              'modelscope'
            )
          },
          {
            relPath: 'UD-IQ2_XS/Qwen4-35B-A3B-UD-IQ2_XS-00002-of-00002.gguf',
            sha256: '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4',
            sizeBytes: 11520258240,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '0cf55b45d14d0748b18b60b317acef3f8acf6091',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: '3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6',
            sizeBytes: 899283200,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '0cf55b45d14d0748b18b60b317acef3f8acf6091',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'Qwen',
            id: 'qwen4-35b-a3b-ud-iq2_xs',
            name: {
              'en-US': 'Qwen4 35B A3B',
              'zh-CN': 'Qwen4 35B A3B'
            },
            repoLinks: ['unsloth/Qwen4-35B-A3B-GGUF'],
            summary: {
              'en-US': '2-bit dynamic MoE quantization sized for 64 GB unified-memory laptops.',
              'zh-CN': '2-bit 动态量化 MoE 模型，适合 64GB 大内存核显设备体验。'
            },
            thinkingToggle: true
          }
        ]
      },
      {
        format: 'gguf',
        quant: 'UD-IQ1_S',
        files: [
          {
            relPath: 'UD-IQ1_S/Qwen4-35B-A3B-UD-IQ1_S-00001-of-00002.gguf',
            sha256: '4356054864a5999aabbf931e13198f0c05bc3e9a65f95ab625caa412a2ce25ee',
            sizeBytes: 9752076384,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '294ca79bf6aa31757eff9dd25b8598100f86d8a9',
              'modelscope'
            )
          },
          {
            relPath: 'UD-IQ1_S/Qwen4-35B-A3B-UD-IQ1_S-00002-of-00002.gguf',
            sha256: '419b93856e79a6f2338160d98d3b6b75042c57786af92c3010405b7b808dc4b4',
            sizeBytes: 11520258240,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '0cf55b45d14d0748b18b60b317acef3f8acf6091',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: '3805de49141d2695d7d399ec67766b9f9d9b5f7b00050c1f3e78b3793be77ac6',
            sizeBytes: 899283200,
            sources: sources(
              'unsloth/Qwen4-35B-A3B-GGUF',
              '3260a77d6f04ad2a5b227b1915b6a1d148140fad',
              '0cf55b45d14d0748b18b60b317acef3f8acf6091',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'Qwen',
            id: 'qwen4-35b-a3b-ud-iq1_s',
            name: {
              'en-US': 'Qwen4 35B A3B',
              'zh-CN': 'Qwen4 35B A3B'
            },
            repoLinks: ['unsloth/Qwen4-35B-A3B-GGUF'],
            summary: {
              'en-US': 'Ultra-compact 1-bit MoE build sized to fit within 32 GB machines.',
              'zh-CN': '1-bit 极紧凑量化 MoE 模型，可在 32GB 设备尝试运行。'
            },
            thinkingToggle: true
          }
        ]
      }
    ]
  },
  {
    ...modelMetadata('qwen3-6-27b'),
    vendor: 'Qwen',
    variants: [
      {
        format: 'gguf',
        quant: 'Q4_K_M',
        files: [
          {
            relPath: 'Qwen3.6-27B-Q4_K_M.gguf',
            sha256: '5ed60d0af4650a854b1755bd392f9aef4872643dc25a254bc68043fa638392a0',
            sizeBytes: 16817244384,
            sources: sources(
              'unsloth/Qwen3.6-27B-GGUF',
              '82d411acf4a06cfb8d9b073a5211bf410bfc29bf',
              '35d986509c6f1379e57ac27e9edaf2b10343d080',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-BF16.gguf',
            sha256: '05353347512982ee62317b9d8c89372bc815f4b4043580e7ef3ad411ec1a1cd3',
            sizeBytes: 931146304,
            sources: sources(
              'unsloth/Qwen3.6-27B-GGUF',
              '82d411acf4a06cfb8d9b073a5211bf410bfc29bf',
              '35d986509c6f1379e57ac27e9edaf2b10343d080',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'Qwen',
            id: 'qwen3.6-27b-q4_k_m',
            name: {
              'en-US': 'Qwen3.6 27B',
              'zh-CN': 'Qwen3.6 27B'
            },
            repoLinks: ['unsloth/Qwen3.6-27B-GGUF'],
            summary: {
              'en-US': 'High-capability 27B multimodal model for 24 GB VRAM workstations.',
              'zh-CN': '27B 高质量多模态模型，适合 24GB 显存或大内存工作站。'
            },
            thinkingToggle: true
          }
        ]
      }
    ]
  },
  {
    modelId: 'qwen3-4b-instruct-2507',
    vendor: 'Qwen',
    contextWindow: 262144,
    inputModalities: ['text'],
    functionCall: true,
    variants: [
      {
        format: 'gguf',
        quant: 'Q4_K_M',
        files: [
          {
            relPath: 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
            sha256: '3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597',
            sizeBytes: 2497281120,
            sources: sources(
              'unsloth/Qwen3-4B-Instruct-2507-GGUF',
              'a06e946bb6b655725eafa393f4a9745d460374c9',
              '0b0406b39725d752255ffeb48f102c66f98e14aa',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'node-llama-cpp',
            contextSize: 32768,
            group: 'Qwen',
            id: 'qwen3-4b-instruct-2507-q4_k_m',
            name: {
              'en-US': 'Qwen3 4B Instruct 2507',
              'zh-CN': 'Qwen3 4B Instruct 2507'
            },
            repoLinks: ['unsloth/Qwen3-4B-Instruct-2507-GGUF'],
            summary: {
              'en-US': 'Fast text-only 4B instruct model with ultra-low latency on discrete GPUs.',
              'zh-CN': '纯文本轻量指令模型，首字和吞吐速度极快，适合独显高速体验。'
            },
            thinkingToggle: false
          }
        ]
      }
    ]
  }
] satisfies LocalModel[]

export const qwenMlx = [
  {
    modelId: 'qwen3-5-0-8b',
    vendor: 'Qwen',
    contextWindow: 262144,
    inputModalities: ['text', 'image'],
    functionCall: true,
    variants: [
      {
        format: 'safetensors',
        quant: 'MLX 4-bit',
        files: [
          {
            relPath: 'model.safetensors',
            sha256: 'f5a0d9dd3efa73510542a8023d610ff26be2b4b020d181cfc4bedaa1fcc5dd9e',
            sizeBytes: 625229487
          },
          {
            relPath: 'chat_template.jinja',
            sha256: '273d8e0e683b885071fb17e08d71e5f2a5ddfb5309756181681de4f5a1822d80',
            sizeBytes: 7755
          },
          {
            relPath: 'config.json',
            sha256: 'ba7770da23eae5ebd6827571f086e331956b33f4442a9e876fb4aa10969a6772',
            sizeBytes: 3112
          },
          {
            relPath: 'model.safetensors.index.json',
            sha256: '6e48f2fa5d6f033a6d77bf833abfa9698ca24d1715ecea4c67447bcfaee44650',
            sizeBytes: 71473
          },
          {
            relPath: 'preprocessor_config.json',
            sha256: '27225450ac9c6529872ee1924fcb0962ff5634834f817040f444118116f4e516',
            sizeBytes: 390
          },
          {
            relPath: 'processor_config.json',
            sha256: '14932921ca485d458a04dafd8069fbb0a4505622a48208d19ed247115801385b',
            sizeBytes: 1300
          },
          {
            relPath: 'tokenizer.json',
            sha256: '87a7830d63fcf43bf241c3c5242e96e62dd3fdc29224ca26fed8ea333db72de4',
            sizeBytes: 19989343
          },
          {
            relPath: 'tokenizer_config.json',
            sha256: 'e98f1901ac6f0adff67b1d540bfa0c36ac1a0cf59eb72ed78146ef89aafa1182',
            sizeBytes: 1139
          }
        ].map((file) => ({
          ...file,
          sources: [
            { source: 'huggingface', ...mlxQwen },
            { source: 'hf-mirror', ...mlxQwen }
          ]
        })),
        bindings: [
          {
            engine: 'mlx',
            id: 'qwen3.5-0.8b-mlx-4bit',
            name: 'Qwen3.5 0.8B',
            group: 'Qwen',
            architecture: 'qwen3_5',
            tunedFor: 'apple',
            contextSize: 32768,
            thinkingToggle: true,
            provenance: {
              license: { spdx: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0' },
              upstream: { url: `https://huggingface.co/${mlxQwen.repo}`, revision: mlxQwen.revision }
            }
          }
        ]
      }
    ]
  }
] satisfies LocalModel[]
