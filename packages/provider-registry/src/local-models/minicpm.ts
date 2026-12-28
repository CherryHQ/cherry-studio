import { sources } from './metadata'
import type { LocalModel } from './types'

export const minicpm = [
  {
    modelId: 'minicpm5-15b-a2-5b',
    vendor: 'OpenBMB',
    contextWindow: 524288,
    inputModalities: ['text'],
    functionCall: true,
    variants: [
      {
        format: 'gguf',
        quant: 'Q4_K_M',
        files: [
          {
            relPath: 'MiniCPM5-15B-A2.5B-Q4_K_M.gguf',
            sha256: '658e7b698a9ad0a7bd061b9a676a48c5c6acc0cf8bb98e327d6b3c8b306cf523',
            sizeBytes: 9115883936,
            sources: sources(
              'openbmb/MiniCPM5-15B-A2.5B-GGUF',
              'b88a7997e986940c7c55bb6f584ff73d2322ae66',
              'cb5fd34b5803bb77d23c77276f55d04418d439e9',
              'modelscope'
            )
          }
        ],
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            group: 'MiniCPM',
            id: 'minicpm5-15b-a2.5b-q4_k_m',
            name: {
              'en-US': 'MiniCPM5 15B A2.5B',
              'zh-CN': 'MiniCPM5 15B A2.5B'
            },
            repoLinks: ['openbmb/MiniCPM5-15B-A2.5B-GGUF'],
            summary: {
              'en-US': 'Text-only MoE model with 2.5B active parameters and 512K context window.',
              'zh-CN': '纯文本 MoE 模型（仅 2.5B 激活参数），支持 512K 上下文。'
            },
            thinkingToggle: false
          }
        ]
      }
    ]
  }
] satisfies LocalModel[]
