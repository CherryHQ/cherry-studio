import { sources } from './metadata'
import type { LocalModel } from './types'

export const liquid = [
  {
    modelId: 'lfm2-5-1-2b',
    vendor: 'Liquid AI',
    contextWindow: 32768,
    inputModalities: ['text'],
    functionCall: true,
    variants: [
      {
        format: 'gguf',
        quant: 'Q4_K_M',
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
        bindings: [
          {
            engine: 'llama-server',
            contextSize: 32768,
            fit: 'runnable',
            group: 'LiquidAI',
            id: 'lfm2.5-1.2b-q4_k_m',
            preset: true,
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
            repoLinks: ['LiquidAI/LFM2.5-1.2B-Instruct-GGUF'],
            sampling: {
              presencePenalty: 0,
              temperature: 0.1,
              topK: 50,
              topP: 1
            },
            summary: {
              'en-US': 'Lightweight model for short chats. Choose a larger model for multi-step tool use.',
              'zh-CN': '适合简短对话。需要多步工具调用时，建议选择更大的模型。'
            }
          }
        ]
      }
    ]
  }
] satisfies LocalModel[]
