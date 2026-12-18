import { act, render, screen } from '@testing-library/react'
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
const presetHost = 'https://api.anthropic.com'
const presetProvider = { ...provider, id: 'anthropic', endpointConfigs: { [anthropic]: { baseUrl: presetHost } } }
const openAIProvider = {
  ...provider,
  id: 'openai',
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  endpointConfigs: openAIConfig
}
const updateProvider = vi.fn().mockResolvedValue(undefined)

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: (id: string) => ({
    provider: [openAIProvider, presetProvider, provider].find((item) => item.id === id)
  }),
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

it('skips unchanged Anthropic blurs after fallback and save, then allows clearing the address', async () => {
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

  await user.click(input)
  await user.tab()
  expect(requestGuide).not.toHaveBeenCalled()
  expect(updateProvider).not.toHaveBeenCalled()
  expect(toast.error).toHaveBeenCalledTimes(1)
  expect(input).toHaveValue(savedHost)

  const newHost = 'https://new-anthropic.example.com'
  await user.clear(input)
  await user.paste(newHost)
  await user.tab()
  expect(requestGuide).toHaveBeenCalledTimes(1)
  expect(updateProvider).toHaveBeenCalledTimes(1)
  expect(updateProvider).toHaveBeenCalledWith({
    endpointConfigs: { ...openAIConfig, [anthropic]: { baseUrl: newHost } }
  })
  expect(screen.getByText('https://new-anthropic.example.com/v1/messages')).toBeVisible()

  await user.click(input)
  await user.tab()
  expect(requestGuide).toHaveBeenCalledTimes(1)
  expect(updateProvider).toHaveBeenCalledTimes(1)
  expect(input).toHaveValue(newHost)

  await user.clear(input)
  await user.tab()
  expect(updateProvider).toHaveBeenLastCalledWith({ endpointConfigs: openAIConfig })
  expect(input).toHaveValue('')
})

it('does not request a guide on unchanged blur after an invalid primary API address reverts', async () => {
  const user = userEvent.setup()
  const requestGuide = vi.fn()
  render(<ApiHost providerId={openAIProvider.id} onRequestModelPullGuide={requestGuide} />)
  const input = screen.getByRole('textbox', { name: 'settings.provider.api_host' })

  await user.clear(input)
  await user.paste('ftp://invalid')
  await user.tab()
  expect(input).toHaveValue('https://openai.example.com')
  expect(requestGuide).not.toHaveBeenCalled()

  await user.click(input)
  await user.tab()
  expect(requestGuide).not.toHaveBeenCalled()
})

it('restores the effective preset on invalid blur after clearing without requesting a guide', async () => {
  const user = userEvent.setup()
  const requestGuide = vi.fn()
  updateProvider.mockResolvedValueOnce(presetProvider)
  render(<ApiHost providerId={presetProvider.id} onRequestModelPullGuide={requestGuide} />)
  const input = screen.getByRole('textbox', { name: 'settings.provider.anthropic_api_host' })
  await user.clear(input)
  await user.tab()
  expect(updateProvider).toHaveBeenCalledWith({ endpointConfigs: {} })
  await user.clear(input)
  await user.paste('ftp://invalid')
  await user.tab()
  expect(input).toHaveValue(presetHost)
  expect(requestGuide).not.toHaveBeenCalled()
  expect(updateProvider).toHaveBeenCalledTimes(1)
})

it('persists and displays the restored address when the first blur is still saving', async () => {
  const user = userEvent.setup()
  const pending = Promise.withResolvers<typeof provider>()
  updateProvider.mockReturnValueOnce(pending.promise)
  render(<ApiHost providerId={provider.id} onRequestModelPullGuide={vi.fn()} />)
  const input = screen.getByRole('textbox', { name: 'settings.provider.anthropic_api_host' })
  const baseUrl = 'https://b.example.com'
  await user.clear(input)
  await user.paste(baseUrl)
  await user.tab()
  await user.clear(input)
  await user.paste(savedHost)
  await user.tab()
  expect(updateProvider).toHaveBeenCalledTimes(1)
  await act(async () => {
    pending.resolve({ ...provider, endpointConfigs: { ...openAIConfig, [anthropic]: { baseUrl } } })
  })
  expect.soft(input).toHaveValue(savedHost)
  expect(updateProvider).toHaveBeenCalledTimes(2)
  expect(updateProvider).toHaveBeenLastCalledWith({ endpointConfigs: provider.endpointConfigs })
})
