import { modelMetadata, sources } from './metadata'
import type { LocalModel } from './types'

export const openai = [
  {
    ...modelMetadata('gpt-oss-20b'),
    vendor: 'OpenAI',
    variants: [
      {
        format: 'gguf',
        quant: 'MXFP4',
        files: [
          {
            key: 'weights',
            relPath: 'gpt-oss-20b-MXFP4.gguf',
            sha256: '27cd6c432c7672cb812a92f611cf3ba7bbc35928262bb1e1253ff4ee6ae35901',
            sizeBytes: 12109566624,
            sources: sources(
              'ggml-org/gpt-oss-20b-GGUF',
              '41e8a94d15d62070b36cf4553a0250717ecf46b8',
              '22ba6f84c9904fbca1c95b0b06e626313365dfa7',
              'huggingface'
            )
          }
        ],
        bindings: [
          {
            engine: 'node-llama-cpp',
            contextSize: 65536,
            group: 'OpenAI',
            id: 'gpt-oss-20b-mxfp4',
            preset: true,
            name: 'gpt-oss-20b',
            provenance: {
              license: {
                spdx: 'Apache-2.0',
                url: 'https://huggingface.co/openai/gpt-oss-20b/blob/6cee5e81ee83917806bbde320786a8fb61efebee/LICENSE'
              },
              upstream: {
                revision: '6cee5e81ee83917806bbde320786a8fb61efebee',
                url: 'https://huggingface.co/openai/gpt-oss-20b'
              }
            },
            repoLinks: ['ggml-org/gpt-oss-20b-GGUF'],
            sampling: {
              presencePenalty: 0,
              temperature: 1,
              topK: 0,
              topP: 1
            },
            summary: {
              'en-US': 'Use step-by-step reasoning to check data with tools and summarize the results.',
              'zh-CN': '擅长分步推理，适合用工具核对数据后整理结论。'
            }
          }
        ]
      }
    ]
  }
] satisfies LocalModel[]
