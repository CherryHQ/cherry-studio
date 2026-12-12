import { CURRENCY } from '../schemas/enums'
import { defineProvider } from './types'

export default defineProvider({
  id: 'phase-router',
  name: 'Phase Router',
  availableInEditions: ['global'],
  // Chat Completions usage (non-streaming, and the final streaming chunk) carries usage.cost: the USD amount
  // charged for the call. Messages usage has no cost field, so those calls keep the locally computed price.
  reportsActualCost: true,
  reportedCostCurrency: CURRENCY.USD,
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': {
      adapterFamily: 'anthropic',
      baseUrl: 'https://router.phase.xyz/v1'
    },
    'openai-chat-completions': {
      adapterFamily: 'openai-compatible',
      baseUrl: 'https://router.phase.xyz/v1',
      modelsApiUrls: { default: 'https://router.phase.xyz/v1/models' }
    }
  },
  metadata: {
    website: {
      apiKey: 'https://router.phase.xyz/dashboard',
      docs: 'https://router.phase.xyz/docs?utm_source=cherry-studio&utm_medium=catalog&utm_campaign=distribution',
      models: 'https://router.phase.xyz/models',
      official: 'https://router.phase.xyz/?utm_source=cherry-studio&utm_medium=catalog&utm_campaign=distribution'
    }
  }
})
