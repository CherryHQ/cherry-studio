import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { it, expect, vi } from 'vitest'

import VertexAiSettings from '../../ProviderSpecific/VertexAiSettings'
const save = vi.fn()
vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({ provider: {} }),
  useProviderAuthConfig: () => ({ data: { type: 'iam-gcp', hasSecret: true } }),
  useProviderMutations: () => ({ updateAuthConfig: save })
}))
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
  expect(save).not.toHaveBeenCalled()
})
