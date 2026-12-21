import { fixedSamplingParameterSupport } from './parameterSupports'
import type { Provider } from './types'
import { openaiCompatible } from './types'
import { EFFORT, modeWire } from './wires'

export const minimaxM4Offer = {
  modelId: 'minimax-m4',
  apiModelId: 'MiniMax-M4',
  endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
  parameterSupport: {
    ...fixedSamplingParameterSupport,
    topK: { supported: false },
    frequencyPenalty: false,
    presencePenalty: false,
    stopSequences: false
  },
  reasoningContracts: {
    'openai-chat-completions': { wire: modeWire('reasoningEffort', { effort: EFFORT }) },
    'anthropic-messages': { wire: modeWire('effort', { effort: EFFORT }) }
  }
} satisfies NonNullable<Provider['overrides']>[number]

export const minimaxOverrides = [
  ...['2.8', '2.6'].flatMap((version) =>
    ['hd', 'turbo'].map((variant): NonNullable<Provider['overrides']>[number] => ({
      apiModelId: `speech-${version}-${variant}`,
      name: `MiniMax Speech ${version} ${variant === 'hd' ? 'HD' : 'Turbo'}`,
      capabilities: { add: ['audio-generation'] },
      endpointTypes: ['openai-text-to-speech'],
      inputModalities: ['text'],
      outputModalities: ['audio']
    }))
  ),
  {
    modelId: 'minimax-m3-1-flash',
    apiModelId: 'MiniMax-M3.1-Flash',
    endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
    reasoningContracts: {
      'anthropic-messages': {
        wire: {
          effort: { operations: [{ target: 'effort', value: { source: 'effort' } }] }
        }
      }
    }
  },
  {
    modelId: 'minimax-deepseek-flash',
    apiModelId: 'DeepSeek-Flash',
    endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
    reasoningContracts: {
      'openai-chat-completions': {
        wire: modeWire('reasoningEffort', { off: 'none', effort: EFFORT })
      },
      'anthropic-messages': {
        wire: {
          off: {
            operations: [{ target: 'thinking.type', value: { source: 'literal', value: 'disabled' } }]
          },
          effort: {
            operations: [{ target: 'effort', value: { source: 'effort' } }]
          }
        }
      }
    }
  },
  {
    apiModelId: 'minimax-m3',
    endpointTypes: ['openai-chat-completions', 'anthropic-messages']
  },
  {
    modelId: 'minimax-h3-image',
    apiModelId: 'MiniMax-H3-Image',
    endpointTypes: ['openai-image-generation', 'openai-image-edit']
  },
  {
    apiModelId: 'image-01',
    imageGeneration: {
      modes: {
        edit: {
          supports: {
            addWatermark: { default: false, type: 'switch' },
            aspectRatio: {
              options: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'],
              render: 'chips',
              type: 'enum'
            },
            customSize: { maxSide: 2048, minSide: 512, pairedEnumKey: 'size', type: 'size' },
            numImages: { default: 1, max: 9, min: 1, type: 'range' },
            outputFormat: { default: 'url', options: ['url', 'base64'], type: 'enum' },
            promptEnhancement: { default: false, type: 'switch' },
            seed: { type: 'text' },
            size: { options: ['custom'], type: 'enum' }
          },
          vendorTransport: { endpoint: '/image_generation', isSync: true }
        },
        generate: {
          supports: {
            addWatermark: { default: false, type: 'switch' },
            aspectRatio: {
              options: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16', '21:9'],
              render: 'chips',
              type: 'enum'
            },
            customSize: { maxSide: 2048, minSide: 512, pairedEnumKey: 'size', type: 'size' },
            numImages: { default: 1, max: 9, min: 1, type: 'range' },
            outputFormat: { default: 'url', options: ['url', 'base64'], type: 'enum' },
            promptEnhancement: { default: false, type: 'switch' },
            seed: { type: 'text' },
            size: { options: ['custom'], type: 'enum' }
          },
          vendorTransport: { endpoint: '/image_generation', isSync: true }
        }
      }
    }
  },
  {
    apiModelId: 'image-01-live',
    imageGeneration: {
      modes: {
        edit: {
          supports: {
            addWatermark: { default: false, type: 'switch' },
            aspectRatio: {
              options: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16'],
              render: 'chips',
              type: 'enum'
            },
            numImages: { default: 1, max: 9, min: 1, type: 'range' },
            outputFormat: { default: 'url', options: ['url', 'base64'], type: 'enum' },
            promptEnhancement: { default: false, type: 'switch' },
            seed: { type: 'text' }
          },
          vendorTransport: { endpoint: '/image_generation', isSync: true }
        },
        generate: {
          supports: {
            addWatermark: { default: false, type: 'switch' },
            aspectRatio: {
              options: ['1:1', '16:9', '4:3', '3:2', '2:3', '3:4', '9:16'],
              render: 'chips',
              type: 'enum'
            },
            numImages: { default: 1, max: 9, min: 1, type: 'range' },
            outputFormat: { default: 'url', options: ['url', 'base64'], type: 'enum' },
            promptEnhancement: { default: false, type: 'switch' },
            seed: { type: 'text' }
          },
          vendorTransport: { endpoint: '/image_generation', isSync: true }
        }
      }
    }
  }
] satisfies NonNullable<Provider['overrides']>

export default openaiCompatible({
  id: 'minimax',
  name: 'MiniMax',
  availableInEditions: ['global', 'cn'],
  baseUrl: 'https://api.minimaxi.com/v1/',
  anthropic: 'https://api.minimaxi.com/anthropic',
  website: {
    apiKey: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
    docs: 'https://platform.minimaxi.com/docs/api-reference/text-openai-api',
    models: 'https://platform.minimaxi.com/document/Models',
    official: 'https://platform.minimaxi.com/'
  },
  overrides: [
    ...minimaxOverrides,
    {
      ...minimaxM4Offer,
      pricing: {
        input: { currency: 'CNY', perMillionTokens: 5 },
        output: { currency: 'CNY', perMillionTokens: 20 },
        cacheRead: { currency: 'CNY', perMillionTokens: 0.3 }
      }
    }
  ]
})
