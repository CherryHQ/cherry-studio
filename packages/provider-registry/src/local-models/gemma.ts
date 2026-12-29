import { modelMetadata, sources } from './metadata'
import type { LocalModel } from './types'

export const gemma4E4b = [
  {
    modelId: 'gemma-4-e4b-it',
    vendor: 'Google',
    contextWindow: 131072,
    inputModalities: ['text', 'image', 'audio', 'video'],
    functionCall: true,
    variants: [
      {
        format: 'gguf',
        quant: 'Q4_0',
        files: [
          {
            key: 'weights',
            relPath: 'gemma-4-E4B-it-Q4_0.gguf',
            sha256: 'a555b900214b477d8880e7832e0b8925e139b0159640036b09fe472b6f2097f2',
            sizeBytes: 4590807392,
            sources: sources(
              'ggml-org/gemma-4-E4B-it-GGUF',
              '8903cb408c7df39cde2ed15fac397e6d7be92951',
              '5dbc34187277af10a5722c256666a2ec6dc2c65c',
              'huggingface'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-gemma-4-E4B-it-Q8_0.gguf',
            sha256: '9257f21a0f5358204b4a612cff83fad2e56412f4f607f0049331ce60c0cf9d34',
            sizeBytes: 559874848,
            sources: sources(
              'ggml-org/gemma-4-E4B-it-GGUF',
              '8903cb408c7df39cde2ed15fac397e6d7be92951',
              'faeb6ee609ec1e2f74cd4a81e30fe8dd2d51c439',
              'huggingface'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 65536,
            group: 'Gemma',
            id: 'gemma-4-e4b-it-q4_0',
            preset: true,
            name: 'Gemma 4 E4B IT',
            provenance: {
              license: {
                spdx: 'Apache-2.0',
                url: 'https://huggingface.co/google/gemma-4-E4B-it/blob/4ecc2ba63bcac23ba4a767fc87025b1450f84c9c/README.md'
              },
              upstream: {
                revision: '4ecc2ba63bcac23ba4a767fc87025b1450f84c9c',
                url: 'https://huggingface.co/google/gemma-4-E4B-it'
              }
            },
            repoLinks: ['ggml-org/gemma-4-E4B-it-GGUF'],
            sampling: {
              presencePenalty: 0,
              temperature: 1,
              topK: 64,
              topP: 0.95
            },
            summary: {
              'en-US': 'Structured tool inputs suit tasks such as processing a form.',
              'zh-CN': '支持函数调用，适合把表单内容交给本地工具处理。'
            }
          }
        ]
      }
    ]
  }
] satisfies LocalModel[]

export const gemma4 = [
  {
    modelId: 'gemma-4-12b-it',
    vendor: 'Google',
    contextWindow: 262144,
    inputModalities: ['text', 'image', 'video', 'audio'],
    functionCall: true,
    variants: [
      {
        format: 'gguf',
        quant: 'Q4_K_M',
        files: [
          {
            relPath: 'gemma-4-12b-it-Q4_K_M.gguf',
            sha256: '0a270ec9fe6b34f4a0d33992b6135117b484ebc4766ab76b51d4ae8c457e4c42',
            sizeBytes: 7121861440,
            sources: sources(
              'unsloth/gemma-4-12b-it-GGUF',
              'fc034cfff751157913579611efad8462ac1be606',
              'd4ebba378c514edd07905ce52da1e03d05587df3',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: '91f086971e56d7a7d8d39e271873fccdb49541bd259d6e02c401a4f1cb7a219e',
            sizeBytes: 175115840,
            sources: sources(
              'unsloth/gemma-4-12b-it-GGUF',
              'fc034cfff751157913579611efad8462ac1be606',
              '2c17e1ddbcbee1e973f9467a75e660fd185df5a0',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'Gemma',
            id: 'gemma-4-12b-it-q4_k_m',
            name: {
              'en-US': 'Gemma 4 12B IT',
              'zh-CN': 'Gemma 4 12B IT'
            },
            repoLinks: ['unsloth/gemma-4-12b-it-GGUF'],
            summary: {
              'en-US': '12B omni-modal instruct model suited for 16 GB VRAM GPUs.',
              'zh-CN': '12B 全模态指令模型（支持图文音视频），适合 16GB 独显设备。'
            },
            thinkingToggle: false
          }
        ]
      }
    ]
  },
  {
    ...modelMetadata('gemma-4-26b-a4b-it'),
    vendor: 'Google',
    variants: [
      {
        format: 'gguf',
        quant: 'UD-Q4_K_M',
        files: [
          {
            relPath: 'gemma-4-26B-A4B-it-UD-Q4_K_M.gguf',
            sha256: 'f2c28b3dc4776931ac6f879e11f203dec637ea0f14267a86ec8f6165f63f293f',
            sizeBytes: 16947541728,
            sources: sources(
              'unsloth/gemma-4-26B-A4B-it-GGUF',
              'c099eb48e663fd284577b04978a94ffccb261841',
              'be9a5cf3f885eea0a44addf7ec49ba82737c6292',
              'modelscope'
            )
          },
          {
            key: 'projector',
            relPath: 'mmproj-F16.gguf',
            sha256: '418a6d8723067cd712235facbbc5cba6c8fbbd413fc1292d2aace5a027d5a42f',
            sizeBytes: 1193058784,
            sources: sources(
              'unsloth/gemma-4-26B-A4B-it-GGUF',
              'c099eb48e663fd284577b04978a94ffccb261841',
              '7ea37a09171e3d28490b3e138a9e648299d66e1a',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'Gemma',
            id: 'gemma-4-26b-a4b-it-ud-q4_k_m',
            name: {
              'en-US': 'Gemma 4 26B A4B IT',
              'zh-CN': 'Gemma 4 26B A4B IT'
            },
            repoLinks: ['unsloth/gemma-4-26B-A4B-it-GGUF'],
            summary: {
              'en-US': 'Sparse multimodal Gemma 4 model for high-memory Apple Silicon and DGX systems.',
              'zh-CN': 'Gemma 4 稀疏多模态版本，大内存设备上推理快且质量均衡。'
            },
            thinkingToggle: false
          }
        ]
      }
    ]
  }
] satisfies LocalModel[]
