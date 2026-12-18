import type { ReasoningWireProfile } from '../schemas/reasoningWire'
import { defineProvider } from './types'
import { modeWire, openaiResponsesSummaryWire } from './wires'

const thinkingWire: ReasoningWireProfile = modeWire('thinking.type', {
  off: 'disabled',
  auto: 'enabled',
  effort: 'enabled'
})

export default defineProvider({
  id: 'longcat',
  name: 'LongCat',
  availableInEditions: ['global', 'cn'],
  defaultChatEndpoint: 'openai-chat-completions',
  modelListSource: 'registry',
  endpointConfigs: {
    'openai-responses': {
      adapterFamily: 'openai',
      baseUrl: 'https://api.longcat.chat/openai',
      reasoningFormat: { type: 'openai-responses', wire: openaiResponsesSummaryWire }
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://api.longcat.chat/openai',
      reasoningFormat: { type: 'openai-chat', wire: thinkingWire }
    },
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://api.longcat.chat/anthropic',
      reasoningFormat: { type: 'anthropic', wire: thinkingWire }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://longcat.chat/platform/api_keys',
      docs: 'https://longcat.chat/platform/docs/zh/',
      models: 'https://longcat.chat/platform/docs/zh/APIDocs.html',
      official: 'https://longcat.chat'
    }
  },
  overrides: [
    {
      modelId: 'longcat-2-6-flash-preview',
      apiModelId: 'LongCat-2.6-Flash-Preview',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages', 'openai-responses'],
      capabilities: { remove: ['video-recognition'] },
      inputModalities: ['text', 'image'],
      parameterSupport: { temperature: { supported: false } },
      reasoningContracts: {
        // The preview's Responses API does not document a reasoning request control.
        'openai-responses': { support: { controls: [] }, wire: { disabled: true } }
      }
    },
    {
      modelId: 'longcat-2-5',
      apiModelId: 'LongCat-2.5',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages', 'openai-responses'],
      parameterSupport: { temperature: { supported: false } },
      reasoningContracts: {
        'openai-responses': {
          support: { controls: [{ kind: 'effort', values: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] }] }
        }
      }
    },
    {
      modelId: 'longcat-2-0',
      apiModelId: 'LongCat-2.0',
      endpointTypes: ['openai-chat-completions', 'anthropic-messages'],
      pricing: {
        input: { currency: 'USD', perMillionTokens: 0.3 },
        cacheRead: { currency: 'USD', perMillionTokens: 0.006 },
        output: { currency: 'USD', perMillionTokens: 1.2 }
      }
    }
  ]
})
