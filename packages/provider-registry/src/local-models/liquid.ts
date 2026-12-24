import { sources } from './metadata'
import type { LocalVariant } from './types'

export const liquid = [
  {
    contextSize: 32768,
    contextWindow: 32768,
    files: [
      {
        key: 'weights',
        relPath: 'LFM2.5-1.2B-Instruct-Q4_K_M.gguf',
        sha256: 'b1b3de114215d9507409a662a501a631095a479a419584e8a2ded6304b19b4f5',
        sizeBytes: 730895168,
        sources: sources(
          'LiquidAI/LFM2.5-1.2B-Instruct-GGUF',
          '8ed288026e23958ad9dfa92d53ed773a8eee7125',
          '6a91b5f687e382ea9bd5df54050a195c837868d6',
          'huggingface'
        )
      }
    ],
    format: 'gguf',
    group: 'LiquidAI',
    id: 'lfm2.5-1.2b-q4_k_m',
    inputModalities: ['text'],
    preset: true,
    functionCall: true,
    modelId: 'lfm2-5-1-2b',
    name: 'LFM2.5-1.2B-Instruct',
    provenance: {
      license: {
        spdx: 'LicenseRef-LFM-1.0',
        url: 'https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct/blob/b9d816ab510f9a28dca37cb182e9da8b0226e13c/LICENSE'
      },
      upstream: {
        revision: 'b9d816ab510f9a28dca37cb182e9da8b0226e13c',
        url: 'https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct'
      }
    },
    quant: 'Q4_K_M',
    repoLinks: ['LiquidAI/LFM2.5-1.2B-Instruct-GGUF'],
    sampling: {
      presencePenalty: 0,
      temperature: 0.1,
      topK: 50,
      topP: 1
    },
    summary: {
      'en-US': 'Small weights for simple local tools on a CPU-only laptop.',
      'zh-CN': '体积小，适合在纯CPU笔记本上试用。'
    },
    vendor: 'Liquid AI'
  }
] satisfies LocalVariant[]
