import { defineProvider } from './types'

// Tencent's TokenHub gateway serves Hunyuan (hy/hunyuan → tencent) AND re-hosts third-party models
// (deepseek/glm/kimi/minimax/qwen → their own creators). These rows are tokenhub's served catalog: the
// (provider → model) link + the EXACT TokenHub apiModelId → canonical modelId mapping. The model
// definitions live in the creators (models.json); these don't redefine them. apiModelIds are verbatim from
// cloud.tencent.com/document/product/1823/130079 (note the date suffixes on hunyuan-2.0-*). No per-model
// pricing is published.
//
// Image families use provider-specific `protocol` bindings, executed by Main's TokenHub transport.
// Capability differences merge with creator defaults; see cloud.tencent.com/document/product/1823/130080.
export default defineProvider({
  id: 'tokenhub',
  name: 'TokenHub',
  availableInEditions: ['global', 'cn'],
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': { adapterFamily: 'anthropic', baseUrl: 'https://tokenhub.tencentmaas.com' },
    'openai-chat-completions': { adapterFamily: 'openai-compatible', baseUrl: 'https://tokenhub.tencentmaas.com/v1' },
    'openai-responses': { adapterFamily: 'openai', baseUrl: 'https://tokenhub.tencentmaas.com/v1' }
  },
  metadata: {
    website: {
      apiKey: 'https://console.cloud.tencent.com/tokenhub/apikey',
      docs: 'https://cloud.tencent.com/document/product/1823',
      models: 'https://cloud.tencent.com/document/product/1823/130079',
      official: 'https://cloud.tencent.com/product/tokenhub'
    }
  },
  modelListSource: 'registry',
  overrides: [
    // Tencent-own
    { modelId: 'hy4', apiModelId: 'hy4' },
    { modelId: 'hy4-flash', apiModelId: 'hy4-flash' },
    { modelId: 'hy4-preview', apiModelId: 'hy4-preview' },
    { modelId: 'hy3', apiModelId: 'hy3' },
    { modelId: 'hy-role', apiModelId: 'hy-role' },
    { modelId: 'hunyuan-role-latest', apiModelId: 'hunyuan-role-latest' },
    { modelId: 'hy-mt2-pro', apiModelId: 'hy-mt2-pro' },
    { modelId: 'hy-mt2-plus', apiModelId: 'hy-mt2-plus' },
    { modelId: 'hy-mt2-lite', apiModelId: 'hy-mt2-lite' },
    // re-hosted third-party
    { modelId: 'deepseek-v4-flash', apiModelId: 'deepseek-v4-flash' },
    { modelId: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash 原厂直供', apiModelId: 'deepseek-v4-flash-202605' },
    {
      modelId: 'deepseek-v4-flash',
      name: 'DeepSeek-V4-Flash 0731 正式版 原厂直供',
      apiModelId: 'deepseek/deepseek-v4-flash-0731'
    },
    { modelId: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash 原厂直供', apiModelId: 'deepseek/deepseek-v4-flash' },
    { modelId: 'deepseek-v4-1-flash', apiModelId: 'deepseek-v4.1-flash' },
    { modelId: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash-1017 原厂直供', apiModelId: 'deepseek/deepseek-flash' },
    {
      modelId: 'deepseek-v4-flash-vision-exp',
      apiModelId: 'deepseek/deepseek-v4-flash-vision-exp'
    },
    { modelId: 'deepseek-v4-pro', apiModelId: 'deepseek-v4-pro' },
    { modelId: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro 原厂直供', apiModelId: 'deepseek-v4-pro-202606' },
    {
      modelId: 'deepseek-v4-pro',
      name: 'DeepSeek-V4-Pro 0813 正式版 原厂直供',
      apiModelId: 'deepseek/deepseek-v4-pro-0813'
    },
    { modelId: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro 原厂直供', apiModelId: 'deepseek/deepseek-v4-pro' },
    { modelId: 'deepseek-v4-pro', apiModelId: 'deepseek-v4-pro-0813' },
    { modelId: 'glm-5', apiModelId: 'glm-5' },
    { modelId: 'glm-5-1', apiModelId: 'glm-5.1' },
    { modelId: 'glm-5-2', apiModelId: 'glm-5.2' },
    { modelId: 'glm-5-3', apiModelId: 'glm-5.3' },
    { modelId: 'glm-5-3-flash', apiModelId: 'glm-5.3-flash' },
    { modelId: 'glm-5-3-flashx', apiModelId: 'glm-5.3-flashx' },
    { modelId: 'glm-5-turbo', apiModelId: 'glm-5-turbo' },
    { modelId: 'glm-5v-turbo', apiModelId: 'glm-5v-turbo' },
    { modelId: 'kimi-k2-5', apiModelId: 'kimi-k2.5' },
    { modelId: 'kimi-k2-6', apiModelId: 'kimi-k2.6' },
    { modelId: 'kimi-k2-7-code', apiModelId: 'kimi-k2.7-code' },
    { modelId: 'kimi-k2-7-code-highspeed', apiModelId: 'kimi-k2.7-code-highspeed' },
    { modelId: 'kimi-k2-8-preview', apiModelId: 'kimi-k2.8-preview' },
    { modelId: 'kimi-k3', apiModelId: 'kimi-k3' },
    { modelId: 'kimi-k3-1-pro', apiModelId: 'kimi-k3.1-pro' },
    { modelId: 'kimi-k3-1-pro-highspeed', apiModelId: 'kimi-k3.1-pro-highspeed' },
    { modelId: 'minimax-m3-1-flash', apiModelId: 'minimax-m3.1-flash' },
    { modelId: 'minimax-m2-7', apiModelId: 'minimax-m2.7' },
    { modelId: 'minimax-m3', apiModelId: 'minimax-m3' },
    { modelId: 'mimo-v2-5-pro', apiModelId: 'mimo-v2.5-pro' },
    { modelId: 'mimo-v2-6-flash', apiModelId: 'mimo-v2.6-flash' },
    { modelId: 'mimo-v2-6-pro', apiModelId: 'mimo-v2.6-pro' },
    { modelId: 'step-5-preview', apiModelId: 'step-5-preview' },
    { modelId: 'qwen3-5-flash', apiModelId: 'qwen3.5-flash' },
    { modelId: 'qwen3-5-plus', apiModelId: 'qwen3.5-plus' },
    // image (1823/135745 — hy, 1823/136609 — seedream, 1823/135746 — vidu)
    {
      modelId: 'hy-image-v3-0',
      apiModelId: 'hy-image-v3',
      inputModalities: ['text', 'image'],
      imageGeneration: {
        supports: {
          size: {
            type: 'enum',
            options: ['1024x1024', '1280x768', '768x1280', '1024x768', '768x1024', 'custom'],
            default: '1024x1024',
            render: 'chips'
          },
          customSize: {
            type: 'size',
            minSide: 512,
            maxSide: 2048,
            pairedEnumKey: 'size'
          },
          seed: {
            type: 'text'
          },
          promptEnhancement: {
            type: 'switch',
            default: false
          },
          aspectRatio: null,
          negativePrompt: null,
          addWatermark: null
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'known',
              value: 3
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
          endpoint: '/v1/wand/hunyuan-image/v3-generation',
          isSync: true
        }
      }
    },
    {
      modelId: 'doubao-seedream-5-0-pro',
      apiModelId: 'seedream-image-v5.0-pro',
      imageGeneration: {
        supports: {
          imageResolution: {
            type: 'enum',
            options: ['1K', '1.5K', '2K'],
            default: '2K',
            render: 'chips'
          },
          outputFormat: {
            type: 'enum',
            options: ['jpeg', 'png'],
            default: 'jpeg'
          },
          addWatermark: {
            type: 'switch'
          }
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'known',
              value: 10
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
          endpoint: '/v1/wand/si-image/generation',
          isSync: true
        }
      }
    },
    {
      modelId: 'doubao-seedream-5-0-lite',
      apiModelId: 'seedream-image-v5.0-lite',
      imageGeneration: {
        supports: {
          imageResolution: {
            type: 'enum',
            options: ['2K', '3K', '4K'],
            default: '2K',
            render: 'chips'
          },
          outputFormat: {
            type: 'enum',
            options: ['jpeg', 'png'],
            default: 'jpeg'
          },
          addWatermark: {
            type: 'switch'
          },
          sequentialImageGeneration: {
            type: 'enum',
            options: ['disabled', 'auto'],
            default: 'disabled'
          },
          maxImages: {
            type: 'range',
            min: 1,
            max: 15,
            default: 15
          }
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'known',
              value: 14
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
          endpoint: '/v1/wand/si-image/generation',
          isSync: true
        }
      }
    },
    {
      modelId: 'viduq2',
      apiModelId: 'vidu-image-q2',
      inputModalities: ['text', 'image'],
      imageGeneration: {
        supports: {
          aspectRatio: {
            type: 'enum',
            options: ['16:9', '9:16', '1:1', '3:4', '4:3', '21:9', '2:3', '3:2'],
            default: '16:9',
            render: 'chips'
          },
          resolution: {
            type: 'enum',
            options: ['1080p', '2K', '4K'],
            default: '1080p',
            render: 'chips'
          },
          seed: {
            type: 'text'
          }
        },
        inputs: {
          images: {
            min: 0,
            max: {
              kind: 'known',
              value: 7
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
          endpoint: '/v1/wand/vidu-image/generation',
          isSync: false
        }
      }
    }
  ]
})
