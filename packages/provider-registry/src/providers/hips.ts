import type { ReasoningSupport } from '../schemas/model'
import type { ProviderModelOverride } from '../schemas/provider-models'
import { defineProvider } from './types'

const usd = (perMillionTokens: number | null) => ({ currency: 'USD', perMillionTokens }) as const

// HIPS list prices in USD (tokens per million): https://hips.com/api/models
// An open-weight model shows its Certified pool's price.
// A null rate is unknown or not billed, and replaces the one the maker's own model carries.
const price = (input: number, cacheRead: number, output: number | null, cacheWrite?: number | null) => ({
  input: usd(input),
  output: usd(output),
  cacheRead: usd(cacheRead),
  ...(cacheWrite !== undefined && { cacheWrite: usd(cacheWrite) })
})
// Set only where an image model has one price; one priced by size or by input image has none.
// Without both token rates, even unknown ones, Cherry drops the whole price.
const perImage = (amount: number) =>
  ({ input: usd(null), output: usd(null), perImage: { currency: 'USD', price: amount, unit: 'image' } }) as const

// HIPS advertises no reasoning for these models: offer no control and send no reasoning field.
const noReasoning = {
  'openai-chat-completions': { support: { controls: [] }, wire: { disabled: true } }
} satisfies ProviderModelOverride['reasoningContracts']

// The reasoning HIPS lists for these models replaces the maker's.
const reasoning = (control: NonNullable<ReasoningSupport['controls']>[number]) =>
  ({
    'openai-chat-completions': { support: { controls: [control] } }
  }) satisfies ProviderModelOverride['reasoningContracts']
const effortLevels = reasoning({ kind: 'effort', values: ['none', 'low', 'high', 'xhigh'] })
const lowMediumHigh = reasoning({ kind: 'effort', values: ['low', 'medium', 'high'] })
// HIPS only switches thinking on or off for these models.
const onOff = reasoning({ kind: 'toggle' })

export default defineProvider({
  id: 'hips',
  name: 'HIPS',
  availableInEditions: ['global'],
  defaultChatEndpoint: 'openai-chat-completions',
  // The models listed below, with the limits and prices HIPS serves them at.
  modelListSource: 'registry',
  endpointConfigs: {
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://ai.hips.com/v1'
    }
  },
  metadata: {
    website: {
      apiKey: 'https://console.hips.com/keys',
      docs: 'https://hips.com/docs',
      models: 'https://hips.com/inference/models',
      official: 'https://hips.com'
    }
  },
  overrides: [
    {
      modelId: 'agent-venus-35ba3b',
      apiModelId: 'agent-venus-35ba3b-57b',
      name: 'Agent Venus 35BA3B',
      family: 'qwen',
      ownedBy: 'inclusionai',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      reasoningContracts: effortLevels,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: price(0.02352, 0.002352, 0.14112)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(0.148149, 0.004445, 0.56)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash-1017',
      name: 'DeepSeek V4.1 Flash (1017)',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(0.1372, 0.004116, 0.423281)
    },
    {
      modelId: 'deepseek-v4-1-flash',
      apiModelId: 'deepseek-v4.1-flash-1214',
      name: 'DeepSeek V4.1 Flash (1214)',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(0.1372, 0.004116, 0.423281)
    },
    {
      modelId: 'deepseek-v4-pro',
      apiModelId: 'deepseek-v4-pro',
      capabilities: { force: ['function-call', 'reasoning', 'structured-output'] },
      inputModalities: ['text'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(1.82, 0.140002, 3.64)
    },
    {
      modelId: 'deepseek-v4-pro',
      apiModelId: 'deepseek-v4-pro-0813',
      name: 'DeepSeek V4 Pro (0813)',
      capabilities: { force: ['function-call', 'reasoning', 'structured-output'] },
      inputModalities: ['text'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(1.82, 0.140002, 3.64)
    },
    {
      modelId: 'devstral-small-2-24b-instruct',
      apiModelId: 'devstral-small-2-24b-instruct-2512',
      name: 'Devstral Small 2 24B Instruct',
      family: 'devstral',
      ownedBy: 'mistral',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 393216, maxOutputTokens: 32768 },
      pricing: price(0.098, 0.0098, 0.294)
    },
    {
      modelId: 'gemma-4-31b-it',
      apiModelId: 'gemma-4-31b-it',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.1372, 0.01372, 0.392)
    },
    {
      modelId: 'gemma-4-e4b-it',
      apiModelId: 'gemma-4-e4b-it-8b',
      name: 'Gemma 4 E4B IT',
      family: 'gemma',
      ownedBy: 'google',
      capabilities: { force: ['function-call', 'image-recognition'] },
      reasoningContracts: noReasoning,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.03234, 0.003234, 0.09604)
    },
    {
      modelId: 'glm-5-3',
      apiModelId: 'glm-5.3',
      capabilities: { force: ['function-call', 'reasoning', 'structured-output'] },
      inputModalities: ['text'],
      limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
      pricing: price(1.05, 0.132276, 3.36, null)
    },
    {
      modelId: 'glm-5-4',
      apiModelId: 'glm-5.4',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 131072 },
      pricing: price(1.666, 0.309402, 5.236, null)
    },
    {
      modelId: 'gpt-oss-120b',
      apiModelId: 'gpt-oss-120b',
      capabilities: { force: ['function-call', 'reasoning'] },
      inputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.0294, 0.00294, 0.147)
    },
    {
      modelId: 'gpt-oss-20b',
      apiModelId: 'gpt-oss-20b',
      capabilities: { force: ['function-call', 'reasoning'] },
      inputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.01764, 0.001764, 0.0882)
    },
    {
      modelId: 'granite-4-2-8b',
      apiModelId: 'granite-4.2-8b',
      name: 'Granite 4.2 8B',
      family: 'granite',
      ownedBy: 'ibm',
      capabilities: { force: ['function-call', 'reasoning'] },
      reasoningContracts: reasoning({ kind: 'effort', values: ['none', 'low'] }),
      inputModalities: ['text'],
      outputModalities: ['text'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.0588, 0.00588, 0.147)
    },
    {
      modelId: 'kimi-k3-1-pro',
      apiModelId: 'kimi-k3.1-pro',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 1048576 },
      pricing: price(2.116403, 0.211641, 10.582011, null)
    },
    {
      modelId: 'mimo-v2-6-pro',
      apiModelId: 'mimo-v2.6-pro',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 131072 },
      pricing: price(0.5418, 0.004536, 1.0962)
    },
    {
      modelId: 'ministral-3-14b-instruct',
      apiModelId: 'ministral-3-14b-instruct-2512',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.196, 0.0196, 0.196)
    },
    {
      modelId: 'ministral-3-8b-instruct',
      apiModelId: 'ministral-3-8b-instruct-2512',
      capabilities: { force: ['function-call', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.147, 0.0147, 0.147)
    },
    {
      modelId: 'muse-glimmer-30b',
      apiModelId: 'muse-glimmer-30b',
      capabilities: { force: ['function-call', 'image-recognition'] },
      reasoningContracts: noReasoning,
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 131072, maxOutputTokens: 32768 },
      pricing: price(0.294, 0.0294, 1.176)
    },
    {
      modelId: 'north-mini-code-1-0',
      apiModelId: 'north-mini-code-1.0-30b',
      capabilities: { force: ['function-call', 'reasoning'] },
      reasoningContracts: onOff,
      inputModalities: ['text'],
      limits: { contextWindow: 500000, maxOutputTokens: 32768 },
      pricing: price(0.147, 0.0147, 0.588)
    },
    {
      modelId: 'nemotron-3-nano-30b-a3b',
      apiModelId: 'nvidia-nemotron-3-nano-30b-a3b',
      capabilities: { force: ['function-call', 'reasoning'] },
      reasoningContracts: onOff,
      inputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.0588, 0.00588, 0.2352)
    },
    {
      modelId: 'nemotron-3-5-lightning-30b-a3b',
      apiModelId: 'nvidia-nemotron-3.5-lightning-30b-a3b',
      capabilities: { force: ['function-call', 'reasoning'] },
      inputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.0196, 0.00196, 0.09408)
    },
    {
      modelId: 'qwen3-30b-a3b-instruct',
      apiModelId: 'qwen3-30b-a3b-instruct-2507',
      capabilities: { force: ['function-call'] },
      inputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.0882, 0.00882, 0.294)
    },
    {
      modelId: 'qwen3-5-9b',
      apiModelId: 'qwen3.5-9b',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      reasoningContracts: onOff,
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.0784, 0.00784, 0.1274)
    },
    {
      modelId: 'qwen3-6-35b-a3b',
      apiModelId: 'qwen3.6-35b-a3b',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      reasoningContracts: onOff,
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.049, 0.0049, 0.686)
    },
    {
      modelId: 'qwen3-6-40b-uncensored',
      apiModelId: 'qwen3.6-40b-uncensor',
      name: 'Qwen3.6 40B Uncensored',
      family: 'qwen',
      ownedBy: 'alibaba',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      reasoningContracts: onOff,
      inputModalities: ['text', 'image'],
      outputModalities: ['text'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.196, 0.0196, 2.94)
    },
    {
      modelId: 'qwen3-8-27b',
      apiModelId: 'qwen3.8-27b',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      reasoningContracts: reasoning({ kind: 'effort', values: ['none', 'low', 'medium', 'xhigh'] }),
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.03822, 0.003822, 1.225)
    },
    {
      modelId: 'qwen4-35b-a3b',
      apiModelId: 'qwen4-35b-a3b',
      // HIPS takes no tool calls on it.
      capabilities: { force: ['reasoning', 'image-recognition'] },
      reasoningContracts: effortLevels,
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 32768 },
      pricing: price(0.02352, 0.002352, 0.14112, null)
    },
    {
      modelId: 'claude-opus-5-5',
      apiModelId: 'claude-opus-5-5',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 128000 },
      pricing: price(5.6, 0.28, 28, 7)
    },
    {
      modelId: 'claude-sonnet-5-5',
      apiModelId: 'claude-sonnet-5-5',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      reasoningContracts: reasoning({ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }),
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1000000, maxOutputTokens: 128000 },
      pricing: price(2.8, 2.8, 14, null)
    },
    {
      modelId: 'gemini-carbon-latest',
      apiModelId: 'gemini-carbon-latest',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      reasoningContracts: lowMediumHigh,
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 65536 },
      pricing: price(5.6, 0.28, 28)
    },
    {
      modelId: 'gemini-helium',
      apiModelId: 'gemini-helium',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      reasoningContracts: lowMediumHigh,
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 65536 },
      pricing: price(2.1, 0.105, 10.5)
    },
    {
      modelId: 'gemini-neon-latest',
      apiModelId: 'gemini-neon-latest',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition', 'structured-output'] },
      reasoningContracts: reasoning({ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }),
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 1048576, maxOutputTokens: 65536 },
      pricing: price(4.2, 0.21, 21)
    },
    {
      modelId: 'gemini-nano-banana-3',
      apiModelId: 'gemini-nano-banana-3',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 131072, maxOutputTokens: 65536 },
      // Pictures cost $42 per million and text $10.50; Cherry holds one output rate, so none is claimed.
      pricing: price(2.1, 2.1, null)
    },
    {
      modelId: 'deepseek-v4-1-flash-1214-uncensored',
      apiModelId: 'deepseek-v4.1-flash-1214-uncensored',
      name: 'DeepSeek V4.1 Flash 1214 Uncensored',
      family: 'deepseek',
      capabilities: { force: ['function-call', 'reasoning', 'structured-output'] },
      reasoningContracts: reasoning({ kind: 'effort', values: ['none', 'low', 'high', 'max'] }),
      inputModalities: ['text'],
      limits: { contextWindow: 1048576, maxOutputTokens: 393216 },
      pricing: price(0.315, 0.0315, 1.26, 0.315)
    },
    {
      modelId: 'huihui-qwen3-8-27b-abliterated',
      apiModelId: 'huihui-qwen3.8-27b-abliterated',
      name: 'Huihui Qwen3.8 27B abliterated',
      family: 'qwen',
      capabilities: { force: ['function-call', 'reasoning', 'image-recognition'] },
      reasoningContracts: reasoning({ kind: 'effort', values: ['none', 'low', 'medium', 'xhigh'] }),
      inputModalities: ['text', 'image'],
      limits: { contextWindow: 262144, maxOutputTokens: 32768 },
      pricing: price(0.09114, 0.009114, 0.64974)
    },
    {
      modelId: 'qwen3-embedding-0-6b',
      apiModelId: 'qwen3-embedding-0.6b',
      endpointTypes: ['openai-embeddings'],
      capabilities: { force: ['embedding'] },
      inputModalities: ['text'],
      limits: { contextWindow: 32767 },
      pricing: { input: usd(0.02), output: usd(0) }
    },
    {
      modelId: 'qwen3-embedding-8b',
      apiModelId: 'qwen3-embedding-8b',
      endpointTypes: ['openai-embeddings'],
      capabilities: { force: ['embedding'] },
      inputModalities: ['text'],
      limits: { contextWindow: 32768 },
      pricing: { input: usd(0.014), output: usd(0) }
    },
    {
      modelId: 'bria-3-2',
      apiModelId: 'bria-3.2',
      name: 'Bria 3.2',
      capabilities: { force: ['image-generation'] },
      inputModalities: ['text'],
      outputModalities: ['image'],
      pricing: perImage(0.056),
      imageGeneration: {
        modes: {
          generate: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } } }
        }
      }
    },
    {
      modelId: 'flux-1-1-pro',
      apiModelId: 'flux-1.1-pro',
      name: 'FLUX 1.1 Pro',
      capabilities: { force: ['image-generation'] },
      inputModalities: ['text'],
      outputModalities: ['image'],
      pricing: perImage(0.056),
      imageGeneration: {
        modes: {
          generate: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } } }
        }
      }
    },
    {
      modelId: 'flux-2-max',
      apiModelId: 'flux-2-max',
      capabilities: { force: ['image-generation'] },
      inputModalities: ['text'],
      outputModalities: ['image'],
      pricing: perImage(0.14),
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            }
          }
        }
      }
    },
    {
      modelId: 'flux-2-pro',
      apiModelId: 'flux-2-pro',
      capabilities: { force: ['image-generation'] },
      inputModalities: ['text'],
      outputModalities: ['image'],
      pricing: perImage(0.042),
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            }
          }
        }
      }
    },
    {
      modelId: 'nano-banana-2-lite',
      apiModelId: 'nano-banana-2-lite',
      name: 'Nano Banana 2 Lite',
      capabilities: { force: ['image-generation'] },
      inputModalities: ['text'],
      outputModalities: ['image'],
      pricing: perImage(0.0476),
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            }
          }
        }
      }
    },
    {
      modelId: 'p-image',
      apiModelId: 'p-image',
      name: 'P-Image',
      capabilities: { force: ['image-generation'] },
      inputModalities: ['text'],
      outputModalities: ['image'],
      pricing: perImage(0.007),
      imageGeneration: {
        modes: {
          generate: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } } }
        }
      }
    },
    {
      modelId: 'fibo-2-0',
      apiModelId: 'fibo-2.0',
      name: 'FIBO 2.0',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.056),
      imageGeneration: {
        modes: {
          generate: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } } },
          edit: {
            supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'ming-image-0-2-design',
      apiModelId: 'ming-image-0.2-design',
      name: 'Ming Image 0.2 Design',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              size: {
                type: 'enum',
                options: ['1024x1024', '1024x1536', '1536x1024'],
                default: '1024x1024',
                render: 'chips'
              },
              seed: { type: 'text' }
            }
          },
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              size: {
                type: 'enum',
                options: ['1024x1024', '1024x1536', '1536x1024'],
                default: '1024x1024',
                render: 'chips'
              },
              seed: { type: 'text' }
            },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'nano-banana-2',
      apiModelId: 'nano-banana-2',
      name: 'Nano Banana 2',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            }
          },
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'nano-banana-pro',
      apiModelId: 'nano-banana-pro',
      name: 'Nano Banana Pro',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      reasoningContracts: noReasoning,
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            }
          },
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'p-image-2',
      apiModelId: 'p-image-2',
      name: 'P-Image-2',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K', '1.5K', '2K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            }
          },
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K', '1.5K', '2K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'qwen-image-3-0-pro',
      apiModelId: 'qwen-image-3.0-pro',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K', '1.5K', '2K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            }
          },
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K', '1.5K', '2K'], default: '1K', render: 'chips' },
              seed: { type: 'text' }
            },
            maxInputImages: 3
          }
        }
      }
    },
    {
      modelId: 'seedream-4',
      apiModelId: 'seedream-4',
      name: 'Seedream 4',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.056),
      imageGeneration: {
        modes: {
          generate: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } } },
          edit: {
            supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'seedream-4-5',
      apiModelId: 'seedream-4.5',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.056),
      imageGeneration: {
        modes: {
          generate: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } } },
          edit: {
            supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'seedream-5-0-pro',
      apiModelId: 'seedream-5.0-pro',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K', '1.5K', '2K'], default: '1K', render: 'chips' }
            }
          },
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K', '1.5K', '2K'], default: '1K', render: 'chips' }
            },
            maxInputImages: 4
          }
        }
      }
    },
    {
      modelId: 'seedream-5-5',
      apiModelId: 'seedream-5.5',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K', '1.5K', '2K'], default: '1K', render: 'chips' }
            }
          },
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              resolution: { type: 'enum', options: ['1K', '1.5K', '2K'], default: '1K', render: 'chips' }
            },
            maxInputImages: 10
          }
        }
      }
    },
    {
      modelId: 'wan2-7-image-edit',
      apiModelId: 'wan2.7-image-edit',
      name: 'Wan 2.7 Image Edit',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.042),
      imageGeneration: {
        modes: {
          generate: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } } },
          edit: {
            supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } },
            maxInputImages: 9
          }
        }
      }
    },
    {
      modelId: 'p-image-edit',
      apiModelId: 'p-image-edit',
      name: 'P-Image-Edit',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.014),
      imageGeneration: {
        modes: {
          edit: {
            supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'bria-remove-background-guided',
      apiModelId: 'bria-remove-background-guided',
      name: 'Bria Remove Background Guided',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.042),
      imageGeneration: {
        modes: { edit: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 } }, maxInputImages: 1 } }
      }
    },
    {
      modelId: 'clarity-creative',
      apiModelId: 'clarity-creative',
      name: 'Clarity Creative',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.07),
      imageGeneration: {
        modes: { edit: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 } }, maxInputImages: 1 } }
      }
    },
    {
      modelId: 'clarity-flux',
      apiModelId: 'clarity-flux',
      name: 'Clarity Flux',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.28),
      imageGeneration: {
        modes: { edit: { supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 } }, maxInputImages: 1 } }
      }
    },
    {
      modelId: 'fibo-edit',
      apiModelId: 'fibo-edit',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.056),
      imageGeneration: {
        modes: {
          edit: {
            supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'fibo-edit-1-5',
      apiModelId: 'fibo-edit-1.5',
      name: 'FIBO Edit 1.5',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.056),
      imageGeneration: {
        modes: {
          edit: {
            supports: { numImages: { type: 'range', min: 1, max: 4, default: 1 }, seed: { type: 'text' } },
            maxInputImages: 1
          }
        }
      }
    },
    {
      modelId: 'flux-2-klein-4b',
      apiModelId: 'flux.2-klein-4b',
      name: 'FLUX.2 [klein] 4B',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: { input: usd(null), output: usd(null) },
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              size: {
                type: 'enum',
                options: ['1024x1024', '1024x1536', '1536x1024'],
                default: '1024x1024',
                render: 'chips'
              },
              seed: { type: 'text' }
            }
          },
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              size: {
                type: 'enum',
                options: ['1024x1024', '1024x1536', '1536x1024'],
                default: '1024x1024',
                render: 'chips'
              },
              seed: { type: 'text' }
            },
            maxInputImages: 4
          }
        }
      }
    },
    {
      modelId: 'flux-2-klein-9b',
      apiModelId: 'flux.2-klein-9b',
      name: 'FLUX.2 [klein] 9B',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              size: {
                type: 'enum',
                options: ['1024x1024', '1024x1536', '1536x1024'],
                default: '1024x1024',
                render: 'chips'
              },
              seed: { type: 'text' }
            }
          },
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              size: {
                type: 'enum',
                options: ['1024x1024', '1024x1536', '1536x1024'],
                default: '1024x1024',
                render: 'chips'
              },
              seed: { type: 'text' }
            },
            maxInputImages: 4
          }
        }
      }
    },
    {
      modelId: 'z-image-turbo',
      apiModelId: 'z-image-turbo-6.2b',
      name: 'Z-Image Turbo',
      capabilities: { force: ['image-generation'] },
      inputModalities: ['text'],
      outputModalities: ['image'],
      pricing: perImage(0.0049),
      imageGeneration: {
        modes: {
          generate: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              size: {
                type: 'enum',
                options: ['1024x1024', '1024x1536', '1536x1024'],
                default: '1024x1024',
                render: 'chips'
              },
              seed: { type: 'text' }
            }
          }
        }
      }
    },
    {
      modelId: 'qwen-image-edit-2511',
      apiModelId: 'qwen-image-edit-2511-20b',
      name: 'Qwen Image Edit 2511',
      capabilities: { force: ['image-generation', 'image-recognition'] },
      inputModalities: ['text', 'image'],
      outputModalities: ['image'],
      pricing: perImage(0.0196),
      imageGeneration: {
        modes: {
          edit: {
            supports: {
              numImages: { type: 'range', min: 1, max: 4, default: 1 },
              size: {
                type: 'enum',
                options: ['1024x1024', '1024x1536', '1536x1024'],
                default: '1024x1024',
                render: 'chips'
              },
              seed: { type: 'text' }
            },
            maxInputImages: 3
          }
        }
      }
    }
  ]
})
