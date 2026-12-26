import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import ApiHost from '../ApiHost'

const anthropic = ENDPOINT_TYPE.ANTHROPIC_MESSAGES
const savedHost = 'https://anthropic.example.com'
const openAIConfig = { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openai.example.com' } }
const provider = {
  id: 'custom',
  name: 'Custom',
  defaultChatEndpoint: anthropic,
  endpointConfigs: { ...openAIConfig, [anthropic]: { baseUrl: savedHost } }
}
const updateProvider = vi.fn().mockResolvedValue(undefined)

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({ provider }),
  useProviderMutations: () => ({ updateProvider }),
  useProviderPreset: () => ({}),
  useProviderAuthConfig: () => ({})
}))
vi.mock('../ProviderCustomHeaderDrawer', () => ({ default: () => null }))
vi.mock('../../ProviderSpecific/CherryInSettings', () => ({ default: () => null }))
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, options?: { url?: string }) => options?.url ?? key
  })
}))

it('rejects an invalid Anthropic address on Tab, then allows saving and clearing the address', async () => {
  const user = userEvent.setup()
  const requestGuide = vi.fn()
  render(<ApiHost providerId={provider.id} onRequestModelPullGuide={requestGuide} />)
  const input = screen.getByRole('textbox', { name: 'settings.provider.anthropic_api_host' })

  await user.clear(input)
  await user.paste('ftp://invalid')
  expect(screen.getByText('https://anthropic.example.com/v1/messages')).toBeVisible()
  await user.tab()
  expect(updateProvider).not.toHaveBeenCalled()
  expect(requestGuide).not.toHaveBeenCalled()
  expect(toast.error).toHaveBeenCalledWith('settings.provider.api_host_no_valid')
  expect(input).toHaveValue(savedHost)
  expect(screen.getByText('https://anthropic.example.com/v1/messages')).toBeVisible()

  const newHost = 'https://new-anthropic.example.com'
  await user.clear(input)
  await user.paste(newHost)
  await user.tab()
  expect(updateProvider).toHaveBeenCalledWith({
    endpointConfigs: { ...openAIConfig, [anthropic]: { baseUrl: newHost } }
  })
  expect(screen.getByText('https://new-anthropic.example.com/v1/messages')).toBeVisible()

  await user.clear(input)
  await user.tab()
  expect(updateProvider).toHaveBeenLastCalledWith({ endpointConfigs: openAIConfig })
  expect(input).toHaveValue('')
})
