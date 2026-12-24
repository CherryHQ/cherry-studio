import { sources } from './metadata'
import type { LocalVariant } from './types'

export const minicpm = [
  {
    contextSize: 32768,
    contextWindow: 524288,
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
    format: 'gguf',
    group: 'MiniCPM',
    engine: 'llama-server',
    id: 'minicpm5-15b-a2.5b-q4_k_m',
    inputModalities: ['text'],
    functionCall: true,
    modelId: 'minicpm5-15b-a2-5b',
    name: {
      'en-US': 'MiniCPM5 15B A2.5B',
      'zh-CN': 'MiniCPM5 15B A2.5B'
    },
    quant: 'Q4_K_M',
    repoLinks: ['openbmb/MiniCPM5-15B-A2.5B-GGUF'],
    summary: {
      'en-US': 'Text-only MoE model with 2.5B active parameters and 512K context window.',
      'zh-CN': '纯文本 MoE 模型（仅 2.5B 激活参数），支持 512K 上下文。'
    },
    thinkingToggle: false,
    vendor: 'OpenBMB'
  }
] satisfies LocalVariant[]
