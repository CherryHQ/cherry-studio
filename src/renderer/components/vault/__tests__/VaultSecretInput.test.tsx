import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import type * as ReactI18next from 'react-i18next'
import { it, expect, vi } from 'vitest'

import { type SecretInputHandle, VaultSecretInput } from '../VaultSecretInput'

const request = vi.hoisted(() => vi.fn())
vi.mock('@renderer/ipc', () => ({ ipcApi: { request, on: vi.fn() } }))
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof ReactI18next>()),
  useTranslation: () => ({ t: (key: string) => key })
}))
const address = { partition: 'providers', secretKey: 'a/api-keys/k1' } as const

it('retains the saved value on blank blur and distinguishes replacement from clear', async () => {
  const commit = vi.fn()
  render(<VaultSecretInput saved="••••••••" label="Token" address={address} onCommit={commit} />)
  const field = screen.getByLabelText('Token')
  fireEvent.blur(field)
  expect(commit).not.toHaveBeenCalled()
  fireEvent.change(field, { target: { value: 'replacement' } })
  expect(screen.queryByRole('button', { name: 'settings.vault.copy' })).toBeNull()
  fireEvent.blur(field)
  await waitFor(() => expect(field).toHaveValue(''))
  expect(commit).toHaveBeenCalledExactlyOnceWith('replacement')
  fireEvent.click(screen.getByRole('button', { name: 'settings.vault.clearField' }))
  await waitFor(() => expect(commit).toHaveBeenLastCalledWith(null))
})
it('reveals only the requested slot and discards the value on unmount', async () => {
  const commit = vi.fn()
  const input = <VaultSecretInput saved label="Token" address={address} onCommit={commit} />
  const view = render(input)
  expect(request).not.toHaveBeenCalled()
  request.mockResolvedValueOnce({ value: 'test-secret' })
  fireEvent.click(screen.getByRole('button', { name: 'settings.vault.reveal' }))
  expect(await screen.findByDisplayValue('test-secret')).toBeVisible()
  expect(request).toHaveBeenCalledExactlyOnceWith('vault.secret.reveal', address)
  expect(screen.getByLabelText('Token')).toHaveValue('test-secret')
  view.unmount()
  render(input)
  expect(screen.queryByDisplayValue('test-secret')).toBeNull()
  expect(commit).not.toHaveBeenCalled()
})

it('waits for the blur save before a connection check', async () => {
  const ref: { current: SecretInputHandle | null } = { current: null }
  const pending = Promise.withResolvers<void>()
  const commit = vi.fn(() => pending.promise)
  render(
    <VaultSecretInput
      ref={ref}
      id="token"
      aria-describedby="hint"
      label="Token"
      saved
      address={address}
      onCommit={commit}
    />
  )
  const field = screen.getByLabelText('Token')
  expect(field).toHaveAttribute('id', 'token')
  expect(field).toHaveAttribute('aria-describedby', 'hint')
  fireEvent.change(field, { target: { value: 'replacement' } })
  fireEvent.blur(field)
  const done = ref.current!.flush()
  expect(screen.getByRole('button', { name: 'settings.vault.reveal' })).toBeDisabled()
  await act(async () => {
    pending.resolve()
    expect(await done).toBe(true)
  })
  expect(commit).toHaveBeenCalledExactlyOnceWith('replacement')
})
