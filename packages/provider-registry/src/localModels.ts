import { bundledModels } from './bundled-models'

function modelMetadata(modelId: string) {
  const model = bundledModels.models.find((entry) => entry.id === modelId)
  if (!model) throw new Error(`Missing base model: ${modelId}`)
  return {
    modelId,
    functionCall: model.capabilities?.includes('function-call') ?? false,
    inputModalities: model.inputModalities,
    contextWindow: model.contextWindow
  }
}

function sources(repo: string, huggingface: string, modelscope: string, first: 'huggingface' | 'modelscope') {
  const entries = [
    { source: 'huggingface', repo, revision: huggingface },
    { source: 'hf-mirror', repo, revision: huggingface },
    { source: 'modelscope', repo, revision: modelscope }
  ]
  return first === 'huggingface' ? entries : entries.reverse()
}

const mlxQwen = {
  repo: 'mlx-community/Qwen3.5-0.8B-4bit',
  revision: 'da28692b5f139cb0ec58a356b437486b7dac7462'
}

const ryzenVersion = '0.1.2'
const ryzenRuntimes = [
  {
    target: 'linux-x64',
    sizeBytes: 110174099,
    sha256: '5dec97eb676226f5d2a73c30bc7287c6dba383eaa013f7d0fd1a945b913d72b0'
  },
  {
    target: 'win32-x64',
    sizeBytes: 70387649,
    sha256: '0f1774a275e612239d773f599efe11ada75ce3214e69e69ffe9a8d46b5696a17'
  }
]

export const localModels = {
  engineModels: ryzenRuntimes.map((runtime) => ({
    id: `ryzen-qwen3.5-4b-ud-iq2_xxs-${runtime.target}`,
    modelId: 'qwen3-5-4b',
    name: 'Qwen3.5 4B (Ryzen Vulkan)',
    group: 'Ryzen Hybrid Bridge',
    vendor: 'Qwen',
    quant: 'UD-IQ2_XXS',
    format: 'gguf',
    engine: 'ryzen-hybrid-bridge',
    runtime: {
      version: ryzenVersion,
      ...runtime,
      url: `https://github.com/lianshuang-photo/ryzen-hybrid-bridge/releases/download/v${ryzenVersion}/ryzen-hybrid-bridge-${runtime.target}.tgz`
    },
    contextWindow: 32768,
    inputModalities: ['text'],
    thinkingToggle: true,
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
    ]
  })),
  models: [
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
    },
    {
      contextSize: 65536,
      contextWindow: 131072,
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
      format: 'gguf',
      group: 'Gemma',
      id: 'gemma-4-e4b-it-q4_0',
      inputModalities: ['text', 'image', 'audio', 'video'],
      preset: true,
      functionCall: true,
      modelId: 'gemma-4-e4b-it',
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
      quant: 'Q4_0',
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
      },
      vendor: 'Google'
    },
    {
      contextSize: 65536,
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
      format: 'gguf',
      group: 'OpenAI',
      id: 'gpt-oss-20b-mxfp4',
      preset: true,
      ...modelMetadata('gpt-oss-20b'),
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
      quant: 'MXFP4',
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
      },
      vendor: 'OpenAI'
    },
    {
      contextSize: 65536,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3.8-flash-next-iq4_nl',
      preset: true,
      ...modelMetadata('qwen3-8-flash-next'),
      contextWindow: 262144,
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
      quant: 'IQ4_NL',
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
      },
      vendor: 'Qwen'
    },
    {
      contextSize: 65536,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3.5-4b-q4_k_m',
      preset: true,
      ...modelMetadata('qwen3-5-4b'),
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
      quant: 'Q4_K_M',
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
      thinkingToggle: true,
      vendor: 'Qwen'
    },
    {
      contextSize: 65536,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3.5-9b-q4_k_m',
      preset: true,
      ...modelMetadata('qwen3-5-9b'),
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
      quant: 'Q4_K_M',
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
      thinkingToggle: true,
      vendor: 'Qwen'
    },
    {
      contextSize: 65536,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3.5-4b-q4_0',
      preset: true,
      ...modelMetadata('qwen3-5-4b'),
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
      quant: 'Q4_0',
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
      tunedFor: 'amd',
      vendor: 'Qwen'
    },
    {
      contextSize: 65536,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3.5-9b-q4_0',
      preset: true,
      ...modelMetadata('qwen3-5-9b'),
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
      quant: 'Q4_0',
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
      tunedFor: 'amd',
      vendor: 'Qwen'
    },
    {
      contextSize: 65536,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3.6-35b-a3b-iq4_xs',
      preset: true,
      ...modelMetadata('qwen3-6-35b-a3b'),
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
      quant: 'IQ4_XS',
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
      tunedFor: 'amd',
      vendor: 'Qwen'
    },
    {
      contextSize: 32768,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen4-35b-a3b-ud-q4_k_m',
      ...modelMetadata('qwen4-35b-a3b'),
      name: {
        'en-US': 'Qwen4 35B A3B',
        'zh-CN': 'Qwen4 35B A3B'
      },
      quant: 'UD-Q4_K_M',
      repoLinks: ['unsloth/Qwen4-35B-A3B-GGUF'],
      summary: {
        'en-US': 'High-throughput MoE flagship model with multimodal inputs and 1M context.',
        'zh-CN': '高吞吐 MoE 旗舰模型，支持多模态与超长原生上下文。'
      },
      thinkingToggle: true,
      vendor: 'Qwen'
    },
    {
      contextSize: 32768,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen4-35b-a3b-ud-iq2_xs',
      ...modelMetadata('qwen4-35b-a3b'),
      name: {
        'en-US': 'Qwen4 35B A3B',
        'zh-CN': 'Qwen4 35B A3B'
      },
      quant: 'UD-IQ2_XS',
      repoLinks: ['unsloth/Qwen4-35B-A3B-GGUF'],
      summary: {
        'en-US': '2-bit dynamic MoE quantization sized for 64 GB unified-memory laptops.',
        'zh-CN': '2-bit 动态量化 MoE 模型，适合 64GB 大内存核显设备体验。'
      },
      thinkingToggle: true,
      vendor: 'Qwen'
    },
    {
      contextSize: 32768,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen4-35b-a3b-ud-iq1_s',
      ...modelMetadata('qwen4-35b-a3b'),
      name: {
        'en-US': 'Qwen4 35B A3B',
        'zh-CN': 'Qwen4 35B A3B'
      },
      quant: 'UD-IQ1_S',
      repoLinks: ['unsloth/Qwen4-35B-A3B-GGUF'],
      summary: {
        'en-US': 'Ultra-compact 1-bit MoE build sized to fit within 32 GB machines.',
        'zh-CN': '1-bit 极紧凑量化 MoE 模型，可在 32GB 设备尝试运行。'
      },
      thinkingToggle: true,
      vendor: 'Qwen'
    },
    {
      contextSize: 32768,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3.5-4b-ud-iq3_xxs',
      ...modelMetadata('qwen3-5-4b'),
      name: {
        'en-US': 'Qwen3.5 4B',
        'zh-CN': 'Qwen3.5 4B'
      },
      quant: 'UD-IQ3_XXS',
      repoLinks: ['unsloth/Qwen3.5-4B-GGUF'],
      summary: {
        'en-US': 'Compact 3-bit dynamic quant tuned for thin-and-light laptops like Radeon 880M.',
        'zh-CN': '极轻量 3-bit 动态量化版本，在 Radeon 880M 等轻薄本上响应迅速。'
      },
      thinkingToggle: true,
      vendor: 'Qwen'
    },
    {
      contextSize: 32768,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3.5-4b-ud-q4_k_xl',
      ...modelMetadata('qwen3-5-4b'),
      name: {
        'en-US': 'Qwen3.5 4B',
        'zh-CN': 'Qwen3.5 4B'
      },
      quant: 'UD-Q4_K_XL',
      repoLinks: ['unsloth/Qwen3.5-4B-GGUF'],
      summary: {
        'en-US': 'Higher-precision Unsloth Dynamic 4B quant balancing accuracy and speed.',
        'zh-CN': '4B 高精度 Unsloth Dynamic 量化版，兼顾画质与响应速度。'
      },
      thinkingToggle: true,
      vendor: 'Qwen'
    },
    {
      contextSize: 32768,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3.6-27b-q4_k_m',
      ...modelMetadata('qwen3-6-27b'),
      name: {
        'en-US': 'Qwen3.6 27B',
        'zh-CN': 'Qwen3.6 27B'
      },
      quant: 'Q4_K_M',
      repoLinks: ['unsloth/Qwen3.6-27B-GGUF'],
      summary: {
        'en-US': 'High-capability 27B multimodal model for 24 GB VRAM workstations.',
        'zh-CN': '27B 高质量多模态模型，适合 24GB 显存或大内存工作站。'
      },
      thinkingToggle: true,
      vendor: 'Qwen'
    },
    {
      contextSize: 32768,
      contextWindow: 262144,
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
      format: 'gguf',
      group: 'Qwen',
      id: 'qwen3-4b-instruct-2507-q4_k_m',
      inputModalities: ['text'],
      functionCall: true,
      modelId: 'qwen3-4b-instruct-2507',
      name: {
        'en-US': 'Qwen3 4B Instruct 2507',
        'zh-CN': 'Qwen3 4B Instruct 2507'
      },
      quant: 'Q4_K_M',
      repoLinks: ['unsloth/Qwen3-4B-Instruct-2507-GGUF'],
      summary: {
        'en-US': 'Fast text-only 4B instruct model with ultra-low latency on discrete GPUs.',
        'zh-CN': '纯文本轻量指令模型，首字和吞吐速度极快，适合独显高速体验。'
      },
      thinkingToggle: false,
      vendor: 'Qwen'
    },
    {
      contextSize: 32768,
      contextWindow: 262144,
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
      format: 'gguf',
      group: 'Gemma',
      id: 'gemma-4-12b-it-q4_k_m',
      inputModalities: ['text', 'image', 'video', 'audio'],
      functionCall: true,
      modelId: 'gemma-4-12b-it',
      name: {
        'en-US': 'Gemma 4 12B IT',
        'zh-CN': 'Gemma 4 12B IT'
      },
      quant: 'Q4_K_M',
      repoLinks: ['unsloth/gemma-4-12b-it-GGUF'],
      summary: {
        'en-US': '12B omni-modal instruct model suited for 16 GB VRAM GPUs.',
        'zh-CN': '12B 全模态指令模型（支持图文音视频），适合 16GB 独显设备。'
      },
      thinkingToggle: false,
      vendor: 'Google'
    },
    {
      contextSize: 32768,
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
      format: 'gguf',
      group: 'Gemma',
      id: 'gemma-4-26b-a4b-it-ud-q4_k_m',
      ...modelMetadata('gemma-4-26b-a4b-it'),
      name: {
        'en-US': 'Gemma 4 26B A4B IT',
        'zh-CN': 'Gemma 4 26B A4B IT'
      },
      quant: 'UD-Q4_K_M',
      repoLinks: ['unsloth/gemma-4-26B-A4B-it-GGUF'],
      summary: {
        'en-US': 'Sparse multimodal Gemma 4 model for high-memory Apple Silicon and DGX systems.',
        'zh-CN': 'Gemma 4 稀疏多模态版本，大内存设备上推理快且质量均衡。'
      },
      thinkingToggle: false,
      vendor: 'Google'
    },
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
    },
    {
      id: 'qwen3.5-0.8b-mlx-4bit',
      modelId: 'qwen3-5-0-8b',
      name: 'Qwen3.5 0.8B',
      vendor: 'Qwen',
      group: 'Qwen',
      engine: 'mlx',
      architecture: 'qwen3_5',
      format: 'safetensors',
      quant: 'MLX 4-bit',
      tunedFor: 'apple',
      contextWindow: 262144,
      contextSize: 32768,
      inputModalities: ['text', 'image'],
      functionCall: true,
      thinkingToggle: true,
      provenance: {
        license: { spdx: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0' },
        upstream: { url: `https://huggingface.co/${mlxQwen.repo}`, revision: mlxQwen.revision }
      },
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
      }))
    }
  ],
  officialProfiles: [
    {
      label: 'Radeon 880M · 32GB（如 联想小新 Pro 16 GT）',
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
      label: 'Radeon 890M · 64GB（如 极摩客 EVO-X1 Pro）',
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
      label: 'Radeon 8060S · 128GB（如 玲珑星核 AMD 395）',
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
    },
    {
      label: 'NVIDIA RTX 5080 · 16GB VRAM',
      match: {
        arch: 'x64',
        gpuPattern: 'RTX 5080',
        maxVramGB: 20,
        minVramGB: 14,
        platform: 'win32'
      },
      models: [
        {
          contextSize: 32768,
          fit: 'recommended',
          id: 'qwen3-4b-instruct-2507-q4_k_m',
          priority: 1
        },
        {
          contextSize: 32768,
          fit: 'recommended',
          id: 'gemma-4-12b-it-q4_k_m',
          priority: 2
        }
      ],
      profileId: 'nvidia-rtx5080-16g'
    },
    {
      label: 'NVIDIA RTX Spark N1X · 128GB',
      match: {
        gpuPattern: 'Spark|GB10|N1X',
        minRamGB: 96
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
      profileId: 'nvidia-rtx-spark-128g'
    },
    {
      label: 'Apple M5 Ultra · 256GB（如 Mac Studio）',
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
    },
    {
      label: 'Intel Arc Pro B60 · 24GB VRAM',
      match: {
        gpuPattern: 'Arc.*B60',
        maxVramGB: 32,
        minVramGB: 20
      },
      models: [
        {
          contextSize: 32768,
          fit: 'recommended',
          id: 'qwen3.6-27b-q4_k_m',
          priority: 1
        }
      ],
      profileId: 'intel-arc-b60-24g'
    }
  ]
}
