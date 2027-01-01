import { mockUseMutation, mockUseQuery, MockUseDataApiUtils } from '@test-mocks/renderer/useDataApi'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'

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
const defaultQuery = mockUseQuery.getMockImplementation()!
const defaultMutation = mockUseMutation.getMockImplementation()!
const reviewPath = '/providers/:providerId/endpoint-review'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())

afterEach(() => {
  mockUseQuery.mockImplementation(defaultQuery)
  mockUseMutation.mockImplementation(defaultMutation)
})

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

it('requires a fresh Provider address review before applying a newer synced URL', async () => {
  const user = userEvent.setup()
  const apply = vi.fn().mockResolvedValue(undefined)
  const first = {
    endpoint: anthropic,
    baseUrl: 'https://first.example.invalid',
    revision: 1,
    localUpdatedAt: 7,
    canApply: true
  }
  MockUseDataApiUtils.mockQueryData(reviewPath, [first])
  MockUseDataApiUtils.mockMutationWithTrigger('POST', reviewPath, apply)
  const view = render(<ApiHost providerId={provider.id} />)
  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.title' }))
  expect(screen.getByText(first.baseUrl)).toBeVisible()
  const last = { ...first, baseUrl: 'https://last.example.invalid', revision: 2 }
  MockUseDataApiUtils.mockQueryData(reviewPath, [last])
  view.rerender(<ApiHost providerId={provider.id} />)
  expect(screen.getByRole('button', { name: 'library.config.sync_review.apply' })).toBeDisabled()
  expect(apply).not.toHaveBeenCalled()

  await user.click(screen.getByRole('button', { name: 'common.cancel' }))
  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.title' }))
  expect(screen.getByText(last.baseUrl)).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.apply' }))
  expect(apply).toHaveBeenCalledExactlyOnceWith({
    params: { providerId: provider.id },
    body: { endpoint: anthropic, revision: 2, localUpdatedAt: 7 }
  })
})

it('shows a synced URL without offering to apply it when local connection credentials are present', async () => {
  const user = userEvent.setup()
  const apply = vi.fn()
  const baseUrl = 'https://remote.example.invalid'
  MockUseDataApiUtils.mockQueryData(reviewPath, [
    { endpoint: anthropic, baseUrl, revision: 3, localUpdatedAt: 7, canApply: false }
  ])
  MockUseDataApiUtils.mockMutationWithTrigger('POST', reviewPath, apply)
  render(<ApiHost providerId={provider.id} />)
  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.title' }))
  expect(screen.getByText(baseUrl)).toBeVisible()
  expect(screen.getByText('settings.provider.endpoint_review.blocked')).toBeVisible()
  expect(screen.getByRole('button', { name: 'library.config.sync_review.apply' })).toBeDisabled()
  expect(apply).not.toHaveBeenCalled()
})

it('requires a new confirmation when a synced Provider can finally be activated on this device', async () => {
  const user = userEvent.setup()
  const apply = vi.fn().mockResolvedValue(undefined)
  const path = '/providers/:providerId/settings-review'
  const candidate = { setting: 'enabled', value: true, revision: 4, localUpdatedAt: 12, canApply: false } as const
  MockUseDataApiUtils.mockQueryData(path, [candidate])
  MockUseDataApiUtils.mockMutationWithTrigger('POST', path, apply)
  const { rerender } = render(<ApiHost providerId={provider.id} />)

  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.title' }))
  expect(screen.getByText('settings.provider.settings_review.blocked')).toBeVisible()
  expect(screen.getByRole('button', { name: 'library.config.sync_review.apply' })).toBeDisabled()
  MockUseDataApiUtils.mockQueryData(path, [{ ...candidate, canApply: true, localUpdatedAt: 13 }])
  rerender(<ApiHost providerId={provider.id} />)
  expect(screen.getByRole('button', { name: 'library.config.sync_review.apply' })).toBeDisabled()
  expect(apply).not.toHaveBeenCalled()

  await user.click(screen.getByRole('button', { name: 'common.cancel' }))
  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.title' }))
  await user.click(screen.getByRole('button', { name: 'library.config.sync_review.apply' }))
  expect(apply).toHaveBeenCalledExactlyOnceWith({
    params: { providerId: provider.id },
    body: { setting: 'enabled', revision: 4, localUpdatedAt: 13 }
  })
})
