import { render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import ApiHost from '../ApiHost'

const useProviderMock = vi.fn()
const updateProvider = vi.fn().mockResolvedValue(undefined)

const aihubmixProvider = {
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

const dmxapiEndpointConfigs = {
  [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
    baseUrl: 'https://www.dmxapi.cn',
    adapterFamily: 'dmxapi'
  },
  [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: {
    baseUrl: 'https://www.dmxapi.cn/v1beta/',
    adapterFamily: 'dmxapi'
  },
  [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
    baseUrl: 'https://www.dmxapi.cn',
    adapterFamily: 'dmxapi'
  }
}

const dmxapiProvider = {
  id: 'dmxapi',
  name: 'DMXAPI',
  authType: 'api-key',
  apiKeys: [],
  reportsActualCost: false,
  isEnabled: true,
  settings: {},
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  endpointConfigs: dmxapiEndpointConfigs
}

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => useProviderMock(),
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

beforeEach(() => {
  useProviderMock.mockReturnValue({ provider: aihubmixProvider })
})

it('renders the AiHubMix API host field with a model-routing note and no static endpoint preview', () => {
  render(<ApiHost providerId={aihubmixProvider.id} />)

  // AiHubMix routes gpt models to `/responses` and Claude/Gemini models to
  // their native endpoints, so the chat-completions host is not a resolved
  // request URL for every model. The field explains that the endpoint depends
  // on the model instead of showing a single static URL.
  expect(screen.getByRole('textbox', { name: 'settings.provider.api_host' })).toHaveValue('https://aihubmix.com/v1')
  expect(screen.getByText('settings.provider.api_host_model_routed_note')).toBeInTheDocument()
  expect(screen.queryByText('https://aihubmix.com/v1/chat/completions')).not.toBeInTheDocument()
  expect(screen.queryByText('https://aihubmix.com/v1/responses')).not.toBeInTheDocument()
})

it('keeps the static request preview for a provider without a model router', () => {
  useProviderMock.mockReturnValue({
    provider: {
      id: 'custom-openai',
      name: 'Custom OpenAI',
      authType: 'api-key',
      apiKeys: [],
      reportsActualCost: false,
      isEnabled: true,
      settings: {},
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.openai.com/v1'
        }
      }
    }
  })

  render(<ApiHost providerId="custom-openai" />)

  expect(screen.getByText('https://api.openai.com/v1/chat/completions')).toBeInTheDocument()
  expect(screen.queryByText('settings.provider.api_host_model_routed_note')).not.toBeInTheDocument()
})

it.each([
  ['canonical Dmxapi', dmxapiProvider],
  [
    'cloned Dmxapi',
    {
      ...dmxapiProvider,
      id: 'custom-dmxapi',
      presetProviderId: 'dmxapi'
    }
  ]
])('keeps the generic API host field hidden for %s', (_label, provider) => {
  useProviderMock.mockReturnValue({ provider })

  const { container } = render(<ApiHost providerId={provider.id} />)

  expect(container).toBeEmptyDOMElement()
  expect(screen.queryByRole('textbox', { name: 'settings.provider.api_host' })).not.toBeInTheDocument()
  expect(screen.queryByText('settings.provider.api_host_model_routed_note')).not.toBeInTheDocument()
})
