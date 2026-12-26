import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, expect, it, vi } from 'vitest'

import VertexAiSettings from '../VertexAiSettings'

const updateAuthConfig = vi.fn()

vi.unmock('@cherrystudio/ui')

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({}),
  useProviderAuthConfig: () => ({ data: { type: 'iam-gcp', location: 'us-central1' } }),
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
