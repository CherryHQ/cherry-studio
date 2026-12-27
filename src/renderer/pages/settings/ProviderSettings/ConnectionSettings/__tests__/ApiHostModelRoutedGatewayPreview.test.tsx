import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import ApiHost from '../ApiHost'

const provider = {
  id: 'aihubmix',
  name: 'AiHubMix',
  authType: 'api-key',
  apiKeys: [],
  reportsActualCost: false,
  isEnabled: true,
  settings: {},
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  endpointConfigs: {
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
      baseUrl: 'https://aihubmix.com',
      adapterFamily: 'aihubmix'
    },
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
      baseUrl: 'https://aihubmix.com/v1',
      adapterFamily: 'aihubmix'
    },
    [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
      baseUrl: 'https://aihubmix.com/v1',
      adapterFamily: 'aihubmix'
    },
    [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
      baseUrl: 'https://aihubmix.com/gemini/v1beta',
      adapterFamily: 'aihubmix'
    }
  }
}
const updateProvider = vi.fn().mockResolvedValue(undefined)

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({ provider }),
  useProviderMutations: () => ({ updateProvider }),
  useProviderPreset: () => ({}),
  useProviderAuthConfig: () => ({})
}))
vi.mock('../ProviderCustomHeaderDrawer', () => ({ default: () => null }))
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, options?: { url?: string }) => options?.url ?? key
  })
}))

it('renders the AiHubMix API host field without a static endpoint preview', () => {
  render(<ApiHost providerId={provider.id} />)

  // AiHubMix routes gpt models to `/responses` and Claude/Gemini models to
  // their native endpoints, so the chat-completions host is not a resolved
  // request URL for every model.
  expect(screen.getByRole('textbox', { name: 'settings.provider.api_host' })).toHaveValue('https://aihubmix.com/v1')
  expect(screen.queryByText('https://aihubmix.com/v1/chat/completions')).not.toBeInTheDocument()
  expect(screen.queryByText('https://aihubmix.com/v1/responses')).not.toBeInTheDocument()
})
