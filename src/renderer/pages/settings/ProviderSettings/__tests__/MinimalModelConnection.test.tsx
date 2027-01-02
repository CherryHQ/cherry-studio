import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { getI18n } from 'react-i18next'
import { expect, it, vi } from 'vitest'

import type { Provider } from '@shared/data/types/provider'

import { MinimalModelConnection } from '../MinimalModelConnection'

vi.unmock('@cherrystudio/ui')

it('finds an enabled model service and opens its settings instead of restarting setup', async () => {
  const user = userEvent.setup()
  const { t } = getI18n()
  const providers = [
    { id: 'custom-ready', name: 'Ready Service', isEnabled: true },
    { id: 'custom-unconfigured', name: 'Other Service', isEnabled: false }
  ].map((provider) => ({ ...provider, authType: 'api-key', apiKeys: [] }) as unknown as Provider)
  let openedProviderId: string | undefined

  render(
    <MinimalModelConnection
      providers={providers}
      onClose={() => {}}
      onOpenProviders={(providerId) => {
        openedProviderId = providerId
      }}
    />
  )

  const dialog = screen.getByRole('dialog')
  await user.click(within(dialog).getByRole('button', { name: t('settings.provider.title'), expanded: false }))
  await user.type(screen.getByPlaceholderText(t('settings.provider.search')), 'ready')
  expect(screen.queryByRole('option', { name: 'Other Service' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('option', { name: 'Ready Service' }))
  await user.click(within(dialog).getByRole('button', { name: t('common.open') }))
  expect(openedProviderId).toBe('custom-ready')
})

it('finds a system provider by curated alias in the minimal connection picker', async () => {
  const user = userEvent.setup()
  const { t } = getI18n()
  const providers = [
    {
      id: 'dashscope',
      presetProviderId: 'dashscope',
      name: 'Qianwen AI platform - CN',
      isEnabled: false,
      authType: 'api-key',
      apiKeys: []
    }
  ] as unknown as Provider[]
  let openedProviderId: string | undefined

  render(
    <MinimalModelConnection
      providers={providers}
      onClose={() => {}}
      onOpenProviders={(providerId) => {
        openedProviderId = providerId
      }}
    />
  )

  const dialog = screen.getByRole('dialog')
  await user.click(within(dialog).getByRole('button', { name: t('settings.provider.title'), expanded: false }))
  await user.type(screen.getByPlaceholderText(t('settings.provider.search')), '阿里云百炼')
  const option = await screen.findByRole('option')
  await user.click(option)
  const next = within(dialog).getByRole('button', { name: t('settings.provider.api_setup.next') })
  expect(next).toBeEnabled()
  expect(openedProviderId).toBeUndefined()
})
