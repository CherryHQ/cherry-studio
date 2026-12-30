import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import VertexAiSettings from '../VertexAiSettings'

const updateAuthConfig = vi.fn()

vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({}),
  useProviderAuthConfig: () => ({ data: { type: 'iam-gcp', hasSecret: true, location: 'us-central1' } }),
  useProviderMutations: () => ({ updateAuthConfig })
}))

beforeEach(() => {
  updateAuthConfig.mockClear()
})

it('keeps focus for manual Vertex AI location entry and still saves a selected preset', async () => {
  const user = userEvent.setup()
  render(<VertexAiSettings providerId="vertexai" />)
  const input = screen.getByDisplayValue('us-central1')

  await user.click(input)
  await screen.findByRole('listbox')
  expect(input).toHaveFocus()
  expect(updateAuthConfig).not.toHaveBeenCalled()

  await user.clear(input)
  await user.keyboard('europe-west1{Enter}')
  expect(updateAuthConfig).toHaveBeenCalledTimes(1)
  expect(updateAuthConfig).toHaveBeenLastCalledWith(expect.objectContaining({ location: 'europe-west1' }))

  await user.click(input)
  await user.clear(input)
  await user.keyboard('asia')
  await user.click(await screen.findByRole('option', { name: 'asia-east1' }))
  expect(input).toHaveValue('asia-east1')
  expect(updateAuthConfig).toHaveBeenCalledTimes(2)
  expect(updateAuthConfig).toHaveBeenLastCalledWith(expect.objectContaining({ location: 'asia-east1' }))
})

it('saves a custom location after a preset click is cancelled', async () => {
  const user = userEvent.setup()
  render(<VertexAiSettings providerId="vertexai" />)
  const input = screen.getByDisplayValue('us-central1')
  await user.click(input)
  const preset = await screen.findByRole('option', { name: 'global' })
  await user.pointer([
    { target: preset, keys: '[MouseLeft>]' },
    { target: document.body, keys: '[/MouseLeft]' }
  ])
  await user.keyboard('{Escape}')

  await user.click(input)
  await user.clear(input)
  await user.keyboard('us-east4{Enter}')
  expect(updateAuthConfig).toHaveBeenLastCalledWith(expect.objectContaining({ location: 'us-east4' }))
})

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    on: vi.fn(),
    request: vi.fn(async () => ({ value: JSON.stringify({ credentials: { privateKey: 'saved-private' } }) }))
  }
}))
vi.mock('react-i18next', async (original) => ({
  ...(await original<object>()),
  useTranslation: () => ({ t: (key: string) => key })
}))
it('reveals the Vertex private key in place without blur or save', async () => {
  const user = userEvent.setup()
  render(<VertexAiSettings providerId="vertex" />)
  const button = screen.getByRole('button', {
    name: 'settings.provider.vertex_ai.service_account.toggle_private_key_visibility'
  })
  const field = screen.getAllByPlaceholderText('settings.vault.secretSet').at(-1)!
  await user.click(field)
  await user.click(button)
  expect(await screen.findByDisplayValue('saved-private')).toBe(field)
  expect(document.activeElement).toBe(field)
  await user.click(button)
  expect(field).toHaveValue('')
  expect(updateAuthConfig).not.toHaveBeenCalled()
})

it('clears saved and unsaved credentials across provider changes', async () => {
  const view = render(<VertexAiSettings providerId="vertex" />)
  const field = screen.getAllByPlaceholderText('settings.vault.secretSet').at(-1)!
  fireEvent.change(field, { target: { value: 'replacement' } })
  fireEvent.blur(field)
  await waitFor(() => expect(field).toHaveValue(''))
  expect(updateAuthConfig).toHaveBeenCalledWith(expect.objectContaining({ credentials: { privateKey: 'replacement' } }))
  fireEvent.change(field, { target: { value: 'draft' } })
  view.rerender(<VertexAiSettings providerId="other" />)
  expect(field).toHaveValue('')
  fireEvent.click(screen.getByText('settings.vault.clear'))
  expect(updateAuthConfig).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'iam-gcp' }), true)
})
