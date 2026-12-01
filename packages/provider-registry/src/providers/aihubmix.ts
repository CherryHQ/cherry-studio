import { defineProvider } from './types'

const claudeWebToolModels = [
  'claude-opus-4',
  'claude-sonnet-4',
  'claude-haiku-4',
  'claude-3-5-haiku',
  'claude-3-5-sonnet',
  'claude-3-7-sonnet',
  'claude-opus-5',
  'claude-fable-5'
]
const geminiWebToolModels = [
  'gemini-2',
  'gemini-3',
  'gemini-4-argon',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-neon',
  'gemini-flash-latest',
  'gemini-pro-latest',
  'gemini-flash-lite-latest'
]
const openAIWebSearchModels = ['gpt-4o', 'gpt-4-1', 'gpt-5', 'gpt-6', 'o3', 'o4']

export default defineProvider({
  id: 'aihubmix',
  name: 'AiHubMix',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'aihubmix',
      baseUrl: 'https://aihubmix.com'
    },
    'openai-chat-completions': {
      adapterFamily: 'aihubmix',
      baseUrl: 'https://aihubmix.com/v1'
    },
    'openai-responses': {
      adapterFamily: 'aihubmix',
      baseUrl: 'https://aihubmix.com/v1'
    },
    'google-generate-content': {
      adapterFamily: 'aihubmix',
      baseUrl: 'https://aihubmix.com/gemini/v1beta'
    }
  },
  // AiHubMix serves the vendors' native endpoints, so its language models carry
  // `aihubmix.<vendor>` provider strings and resolveToolCapability's aggregator fallback finds the
  // real vendor factory. `vendors` keeps the openai-compatible passthrough line (grok, deepseek,
  // qwen …) out — those resolve to `aihubmix.chat`, which owns no tool factory.
  serverTools: [
    {
      id: 'web-search',
      modelScope: 'model-dependent',
      modelIdPrefixes: [...claudeWebToolModels, ...geminiWebToolModels, ...openAIWebSearchModels],
      imageModelIds: ['gemini-3-pro-image', 'gemini-3-pro-image-preview'],
      vendors: ['anthropic', 'gemini', 'openai']
    },
    {
      id: 'url-context',
      modelScope: 'model-dependent',
      modelIdPrefixes: [...claudeWebToolModels, ...geminiWebToolModels],
      vendors: ['anthropic', 'gemini']
    }
  ],
  metadata: {
    website: {
      apiKey: 'https://aihubmix.com',
      docs: 'https://doc.aihubmix.com/',
      models: 'https://aihubmix.com/models',
      official: 'https://aihubmix.com'
    }
  },
  overrides: [
    {
      modelId: 'flux-2-pro',
      apiModelId: 'flux-2-pro',
      imageGeneration: {
        supports: {
          aspectRatio: {
            options: ['16:9', '1:1', '4:3'],
            default: '16:9',
            render: 'chips',
            type: 'enum'
          },
          safetyTolerance: {
            min: 0,
            max: 5,
            default: 2,
            type: 'range'
          },
          seed: {
            type: 'text'
          }
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/bfl/flux-2-pro/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'flux-2-flex',
      apiModelId: 'flux-2-flex',
      imageGeneration: {
        supports: {
          aspectRatio: {
            options: ['16:9', '1:1', '4:3'],
            default: '16:9',
            render: 'chips',
            type: 'enum'
          },
          safetyTolerance: {
            min: 0,
            max: 5,
            default: 2,
            type: 'range'
          },
          seed: {
            type: 'text'
          }
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/bfl/flux-2-flex/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'qwen-image',
      apiModelId: 'qwen-image',
      imageGeneration: {
        supports: {
          size: {
            options: ['1024x1024', '768x1024', '1024x768', '512x1024', '1024x576', '576x1024'],
            default: '1024x1024',
            render: 'chips',
            type: 'enum'
          },
          numImages: {
            min: 1,
            max: 10,
            default: 1,
            type: 'range'
          },
          addWatermark: {
            type: 'switch'
          },
          seed: {
            type: 'text'
          }
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/qianfan/qwen-image/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'qwen-image-edit',
      apiModelId: 'qwen-image-edit',
      inputModalities: ['text', 'image'],
      imageGeneration: {
        supports: {
          size: {
            options: ['1024x1024', '768x1024', '1024x768', '512x1024', '1024x576', '576x1024'],
            default: '1024x1024',
            render: 'chips',
            type: 'enum'
          },
          addWatermark: {
            type: 'switch'
          },
          seed: {
            type: 'text'
          },
          outputFormat: null
        },
        inputs: {
          images: {
            min: 1,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/qianfan/qwen-image-edit/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'doubao-seedream-4-0',
      apiModelId: 'doubao-seedream-4-0',
      imageGeneration: {
        supports: {
          size: {
            options: ['1K', '2K', '4K'],
            default: '2K',
            render: 'chips',
            type: 'enum'
          },
          sequentialImageGeneration: {
            default: 'disabled',
            options: ['auto', 'disabled'],
            type: 'enum'
          },
          addWatermark: {
            type: 'switch'
          },
          seed: {
            type: 'text'
          },
          imageResolution: null,
          maxImages: null
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/doubao/doubao-seedream-4-0/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'doubao-seedream-4-5',
      apiModelId: 'doubao-seedream-4-5',
      imageGeneration: {
        supports: {
          size: {
            options: ['1K', '2K', '4K'],
            default: '2K',
            render: 'chips',
            type: 'enum'
          },
          sequentialImageGeneration: {
            default: 'disabled',
            options: ['auto', 'disabled'],
            type: 'enum'
          },
          addWatermark: {
            type: 'switch'
          },
          seed: {
            type: 'text'
          },
          imageResolution: null,
          maxImages: null
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/doubao/doubao-seedream-4-5/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'imagen-4-0-ultra-generate-001',
      apiModelId: 'imagen-4.0-ultra-generate-001',
      imageGeneration: {
        supports: {
          numImages: {
            min: 1,
            max: 4,
            default: 1,
            type: 'range'
          },
          aspectRatio: null,
          personGeneration: null
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/google/imagen-4.0-ultra-generate-001/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'imagen-4-0-generate-001',
      apiModelId: 'imagen-4.0-generate-001',
      imageGeneration: {
        supports: {
          numImages: {
            min: 1,
            max: 4,
            default: 1,
            type: 'range'
          },
          aspectRatio: null,
          personGeneration: null
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/google/imagen-4.0-generate-001/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'imagen-4-0-fast-generate-001',
      apiModelId: 'imagen-4.0-fast-generate-001',
      imageGeneration: {
        supports: {
          numImages: {
            min: 1,
            max: 4,
            default: 1,
            type: 'range'
          },
          aspectRatio: null,
          personGeneration: null
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/google/imagen-4.0-fast-generate-001/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'imagen-3-0-generate-002',
      name: 'Imagen 3.0',
      apiModelId: 'imagen-3.0-generate-002',
      imageGeneration: {
        supports: {
          numImages: {
            min: 1,
            max: 4,
            default: 1,
            type: 'range'
          }
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/google/imagen-3.0-generate-002/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'ideogram-v3',
      apiModelId: 'ideogram/V3',
      imageGeneration: {
        supports: {
          renderingSpeed: {
            options: ['DEFAULT', 'TURBO', 'QUALITY'],
            default: 'DEFAULT',
            type: 'enum'
          },
          aspectRatio: {
            options: ['1:1', '16:9', '9:16', '3:2', '2:3', '4:3', '3:4'],
            default: '1:1',
            render: 'chips',
            type: 'enum'
          },
          seed: {
            type: 'text'
          },
          magicPromptOption: null,
          negativePrompt: null,
          numImages: null,
          styleType: null
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/ideogram/V3/predictions',
          isSync: false
        },
        operations: {
          remix: null,
          upscale: null
        }
      }
    },
    {
      modelId: 'irag-1-0',
      name: 'Baidu iRAG 1.0',
      apiModelId: 'irag-1.0',
      inputModalities: ['text'],
      outputModalities: ['image'],
      imageGeneration: {
        supports: {
          numImages: {
            min: 1,
            max: 4,
            default: 1,
            type: 'range'
          },
          addWatermark: {
            type: 'switch'
          },
          seed: {
            type: 'text'
          }
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/qianfan/irag-1.0/predictions',
          isSync: false
        }
      }
    },
    {
      modelId: 'ernie-irag-edit',
      name: 'ERNIE iRAG Edit',
      apiModelId: 'ernie-irag-edit',
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        supports: {
          seed: {
            type: 'text'
          }
        },
        inputs: {
          images: {
            min: 1,
            max: {
              kind: 'unknown'
            }
          },
          prompt: 'required',
          mask: 'unknown',
          mediaTypes: {
            kind: 'unknown'
          }
        },
        protocol: {
          kind: 'custom',
          endpoint: '/v1/models/qianfan/ernie-irag-edit/predictions',
          isSync: false
        }
      }
    }
  ]
})
