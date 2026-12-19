import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import ApiHost from '../ApiHost'

const provider = {
  id: 'copilot',
  name: 'Github Copilot',
  authType: 'oauth',
  apiKeys: [],
  reportsActualCost: false,
  isEnabled: true,
  settings: {},
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  endpointConfigs: {
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
      baseUrl: 'https://api.githubcopilot.com/',
      adapterFamily: 'github-copilot-openai-compatible'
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

it('renders the Copilot API host field without a static endpoint preview', () => {
  render(<ApiHost providerId={provider.id} />)

  // The Copilot adapter resolves `/responses` vs `/chat/completions` per
  // model id, so neither path may be presented as the resolved request URL.
  expect(screen.getByRole('textbox', { name: 'settings.provider.api_host' })).toHaveValue(
    'https://api.githubcopilot.com/'
  )
  expect(screen.queryByText('https://api.githubcopilot.com/chat/completions')).not.toBeInTheDocument()
  expect(screen.queryByText('https://api.githubcopilot.com/responses')).not.toBeInTheDocument()
})
