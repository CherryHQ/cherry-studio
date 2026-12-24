import { fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type * as ReactI18next from 'react-i18next'
import { it, expect, vi } from 'vitest'

import type { VaultStatus } from '@shared/ipc/schemas/vault'

import SecuritySettings from '../SecuritySettings'

const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request, on: () => () => {} } }))
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } })
}))
vi.mock('@renderer/hooks/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))

async function open(status: VaultStatus['status'], reason?: string, hasRecoveryCodeSlot = false) {
  const current: VaultStatus = {
    status,
    hasPassphraseSlot: false,
    hasRecoveryCodeSlot,
    osKeyStore: { available: true, backend: 'test', reason }
  }
  request.mockReset().mockImplementation(async (route: string) => {
    switch (route) {
      case 'vault.status.get':
        return current
      case 'vault.passphrase.set':
        return { ...current, hasPassphraseSlot: true }
      case 'vault.recovery_code.generate':
        return { recoveryCode: 'test-code' }
      default:
        return { ...current, status: 'unlocked' }
    }
  })
  render(<SecuritySettings />)
  expect(await screen.findByText('settings.vault.state.' + status)).toBeVisible()
}
const click = (key: string) => fireEvent.click(screen.getByRole('button', { name: 'settings.vault.' + key }))
const fill = (key: string, value: string) =>
  fireEvent.change(screen.getByLabelText('settings.vault.' + key), { target: { value } })
it('sets and changes a passphrase and displays the generated recovery code', async () => {
  await open('unlocked')
  expect(screen.getByTestId('help-tooltip')).toHaveAttribute('content', 'settings.vault.localBackupOnly')
  expect(screen.getByRole('button', { name: 'settings.vault.removePassphrase' })).toBeDisabled()
  click('savePassphrase')
  fill('newPassphrase', 'first')
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'settings.vault.savePassphrase' }))
  fireEvent.click(await screen.findByRole('button', { name: 'common.edit' }))
  await screen.findByLabelText('settings.vault.currentPassphrase')
  expect(screen.queryByTestId('help-tooltip')).toBeNull()
  expect(request).toHaveBeenCalledWith('vault.passphrase.set', { passphrase: 'first', currentPassphrase: undefined })
  fill('currentPassphrase', 'first')
  fill('newPassphrase', 'second')
  click('savePassphrase')
  await waitFor(() => expect(screen.queryByLabelText('settings.vault.newPassphrase')).toBeNull())
  expect(request).toHaveBeenCalledWith('vault.passphrase.set', { passphrase: 'second', currentPassphrase: 'first' })
  click('generateCode')
  expect(await screen.findByText('test-code')).toBeVisible()
})
it('warns before replacing a saved recovery code', async () => {
  await open('unlocked', undefined, true)
  expect(screen.queryByTestId('help-tooltip')).toBeNull()
  expect(screen.getByText('settings.vault.secretSet')).toBeVisible()
  expect(screen.getByText('settings.vault.replaceCodeWarning')).toBeVisible()
  expect(request).not.toHaveBeenCalledWith('vault.recovery_code.generate')
  fireEvent.click(screen.getByRole('button', { name: 'common.regenerate' }))
  expect(await screen.findByText('test-code')).toBeVisible()
})

it('unlocks with the selected recovery method', async () => {
  await open('locked')
  expect(screen.getByRole('button', { name: 'settings.vault.savePassphrase' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'settings.vault.generateCode' })).toBeDisabled()
  click('recoveryCode')
  fill('recoveryCode', 'test-code')
  click('unlock')
  await screen.findByText('settings.vault.state.unlocked')
  expect(request).toHaveBeenCalledWith('vault.unlock', { kind: 'recovery-code', secret: 'test-code' })
})
it('requires confirmation before reset', async () => {
  await open('locked')
  click('reset')
  const dialog = within(await screen.findByRole('dialog'))
  expect(request).not.toHaveBeenCalledWith('vault.reset', expect.anything())
  fireEvent.click(dialog.getByRole('button', { name: 'settings.vault.reset' }))
  await screen.findByText('settings.vault.state.unlocked')
  expect(request).toHaveBeenCalledWith('vault.reset', { confirmed: true })
})
it('disables code generation while unavailable', async () => {
  await open('unavailable')
  expect(screen.getByRole('button', { name: 'settings.vault.generateCode' })).toBeDisabled()
})

it('warns when OS binding fails despite an available key store', async () => {
  await open('unlocked', 'slot_binding_failed')
  expect(screen.getByText(/settings\.vault\.bindingFailed/)).toBeVisible()
})
