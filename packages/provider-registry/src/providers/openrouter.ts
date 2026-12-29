import { CURRENCY } from '../schemas/enums'
import type { ReasoningControl } from '../schemas/model'
import { deriveLegacyReasoningFields } from '../utils/reasoningControls'
import { fixedSamplingParameterSupport } from './parameterSupports'
import { defineProvider } from './types'
import { EFFORT, modeWire } from './wires'

const hy41FlashReasoning: ReasoningControl[] = [
  { kind: 'effort', values: ['high', 'none'], default: 'high' },
  { kind: 'toggle', default: true }
]

export default defineProvider({
  id: 'openrouter',
  name: 'OpenRouter',
  availableInEditions: ['global'],
  // OpenRouter's usage response carries the actual billed amount, so the cost
  // engine trusts it over locally computed pricing.
  reportsActualCost: true,
  reportedCostCurrency: CURRENCY.USD,
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://openrouter.ai/api',
      requestControls: {
        serviceTier: {
          default: 'standard',
          options: ['standard', 'fast', 'flex'],
          wire: {
            delivery: { type: 'request-body', key: 'service_tier' },
            values: { standard: 'default', fast: 'priority', flex: 'flex' }
          }
        }
      }
    },
    'openai-chat-completions': {
      adapterFamily: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1/',
      reasoningFormat: {
        type: 'openai-chat',
        wire: modeWire('reasoning.effort', { off: 'none', auto: EFFORT, effort: EFFORT }, { autoEffort: 'medium' })
      },
      requestControls: {
        serviceTier: {
          default: 'standard',
          options: ['standard', 'fast', 'flex'],
          wire: {
            delivery: { type: 'provider-option', key: 'service_tier' },
            values: { standard: 'default', fast: 'priority', flex: 'flex' }
          }
        }
      },
      modelsApiUrls: {
        default: 'https://openrouter.ai/api/v1/models',
        embedding: 'https://openrouter.ai/api/v1/embeddings/models',
        image: 'https://openrouter.ai/api/v1/images/models',
        reranker: 'https://openrouter.ai/api/v1/models?output_modalities=rerank'
      }
    },
    'openai-image-generation': {
      adapterFamily: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1/'
    }
  },
  serverTools: [
    { id: 'web-search', modelScope: 'all-chat-models' },
    { id: 'url-context', modelScope: 'all-chat-models' }
  ],
  metadata: {
    website: {
      apiKey: 'https://openrouter.ai/settings/keys',
      docs: 'https://openrouter.ai/docs/quick-start',
      models: 'https://openrouter.ai/models',
      official: 'https://openrouter.ai/'
    }
  },
  modelsDevProvider: 'openrouter',
  standaloneModelIds: ['gpt-5-4-image-2'],
  overrides: [
    {
      // https://openrouter.ai/api/v1/models/tencent/hy4.1-flash/endpoints
      apiModelId: 'tencent/hy4.1-flash',
      limits: { maxOutputTokens: 65_536 },
      pricing: {
        input: { currency: CURRENCY.USD, perMillionTokens: 0.035 },
        output: { currency: CURRENCY.USD, perMillionTokens: 0.1405 },
        cacheRead: { currency: CURRENCY.USD, perMillionTokens: 0.0015 }
      },
      reasoningContracts: {
        'openai-chat-completions': {
          support: { controls: hy41FlashReasoning, ...deriveLegacyReasoningFields(hy41FlashReasoning) }
        }
      }
    },
    {
      apiModelId: 'nvidia/nemotron-3.5-lightning:free',
      limits: { contextWindow: 1_000_000, maxOutputTokens: 65_536 },
      pricing: {
        input: { currency: CURRENCY.USD, perMillionTokens: 0 },
        output: { currency: CURRENCY.USD, perMillionTokens: 0 }
      },
      capabilities: { remove: ['structured-output'] },
      reasoningContracts: {
        'openai-chat-completions': {
          support: { controls: [{ kind: 'toggle' }], supportedEfforts: ['none', 'auto'] }
        }
      }
    }
  ],
  modelTemplates: [
    {
      modelId: 'gpt-6-3-astra',
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image', 'audio']
    },
    {
      modelId: 'recraft-v2',
      limits: { contextWindow: 65_536 },
      pricing: {
        input: { currency: CURRENCY.USD, perMillionTokens: null },
        output: { currency: CURRENCY.USD, perMillionTokens: null },
        perImage: { currency: CURRENCY.USD, price: 0.022, unit: 'image' }
      }
    },
    // OpenRouter owns this moving router alias; DeepSeek does not publish it as
    // a model. Actual usage cost is authoritative, so omit a static alias price.
    { modelId: 'deepseek-v4-flash-latest', name: 'DeepSeek V4 Flash Latest', pricing: undefined },
    {
      modelId: 'gpt-5-4-image-2',
      name: 'OpenAI: GPT-5.4 Image 2',
      ownedBy: 'openrouter'
    },
    // OpenRouter forwards sampling params verbatim, so the Moonshot fixed lock reaches
    // these SKUs through it; declaring it makes the app omit instead of surfacing the 400.
    ...['kimi-k2-5', 'kimi-k2-6', 'kimi-k2-7-code', 'kimi-k3', 'kimi-latest'].map((modelId) => ({
      modelId,
      parameterSupport: fixedSamplingParameterSupport
    }))
  ]
})
