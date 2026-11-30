import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import VertexAiSettings from '../VertexAiSettings'

vi.unmock('@cherrystudio/ui')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

const mocks = vi.hoisted(() => ({
  authConfig: {
    type: 'iam-gcp',
    project: 'demo-project',
    location: 'us-central1',
    credentials: { privateKey: 'key', clientEmail: 'demo@example.com' }
  },
  updateAuthConfig: vi.fn()
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({ provider: { id: 'vertexai' } }),
  useProviderAuthConfig: () => ({ data: mocks.authConfig }),
  useProviderMutations: () => ({ updateAuthConfig: mocks.updateAuthConfig })
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}))

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(() => {
  cleanup()
  mocks.updateAuthConfig.mockReset()
  mocks.authConfig.location = 'us-central1'
})

const locationInput = () => screen.getByRole('combobox')

describe('VertexAiSettings location editable combobox', () => {
  it('opens the suggestions on focus without taking focus from the input, so a custom location can be typed', async () => {
    const user = userEvent.setup()
    render(<VertexAiSettings providerId="vertexai" />)
    const input = locationInput()
    await user.click(input)

    const listbox = screen.getByRole('listbox')
    expect(input).toHaveAttribute('aria-expanded', 'true')
    expect(input).toHaveAttribute('aria-controls', listbox.id)
    expect(input).toHaveFocus()

    await user.clear(input)
    await user.type(input, 'my-region-1')
    expect(input).toHaveValue('my-region-1')
    expect(input).toHaveFocus()
    // Clicking the already focused input must not close and reopen the list in a loop.
    await user.click(input)
    expect(screen.getByRole('listbox')).toBeInTheDocument()
  })

  it('has no active option until an arrow key is pressed, and Enter then keeps its input meaning', async () => {
    const user = userEvent.setup()
    render(<VertexAiSettings providerId="vertexai" />)
    const input = locationInput()
    await user.click(input)
    expect(input).not.toHaveAttribute('aria-activedescendant')
    await user.keyboard('{Enter}')
    expect(screen.getByRole('listbox')).toBeInTheDocument()
    expect(input).toHaveValue('us-central1')
  })

  it('moves the active option with ArrowUp/ArrowDown from the input and selects with Enter', async () => {
    const user = userEvent.setup()
    render(<VertexAiSettings providerId="vertexai" />)
    const input = locationInput()
    await user.click(input)
    const options = screen.getAllByRole('option')

    await user.keyboard('{ArrowDown}')
    expect(input).toHaveAttribute('aria-activedescendant', options[0].id)
    await user.keyboard('{ArrowDown}')
    expect(input).toHaveAttribute('aria-activedescendant', options[1].id)
    await user.keyboard('{ArrowUp}{ArrowUp}')
    // wraps to the last option
    expect(input).toHaveAttribute('aria-activedescendant', options[options.length - 1].id)

    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(input).toHaveFocus()
  })

  it('clears the highlighted preset when the text is edited, so Enter keeps the custom location', async () => {
    const user = userEvent.setup()
    render(<VertexAiSettings providerId="vertexai" />)
    const input = locationInput()
    await user.click(input)

    await user.keyboard('{ArrowDown}')
    const options = screen.getAllByRole('option')
    expect(input).toHaveAttribute('aria-activedescendant', options[0].id)

    await user.clear(input)
    await user.type(input, 'europe-west4')
    // Editing the text drops the highlight...
    expect(input).not.toHaveAttribute('aria-activedescendant')
    // ...so Enter keeps its input meaning instead of saving the old highlighted preset.
    await user.keyboard('{Enter}')
    expect(input).toHaveValue('europe-west4')
    expect(screen.getByRole('listbox')).toBeInTheDocument()
  })

  it('opens with ArrowDown when closed and closes on Escape without leaving the field', async () => {
    const user = userEvent.setup()
    render(<VertexAiSettings providerId="vertexai" />)
    const input = locationInput()
    await user.click(input)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(input).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('listbox')).toBeInTheDocument()
  })

  it('keeps the list closed after a preset is chosen from the chevron with focus starting on the body', async () => {
    const user = userEvent.setup()
    render(<VertexAiSettings providerId="vertexai" />)
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(document.body).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'settings.provider.vertex_ai.select_location' }))
    const option = screen.getAllByRole('option')[1]
    await user.click(option)

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(locationInput()).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps a custom location typed while a preset save is pending when that save finishes and the config refetches', async () => {
    const user = userEvent.setup()
    let finishSave: () => void = () => {}
    mocks.updateAuthConfig.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishSave = resolve
        })
    )
    const { rerender } = render(<VertexAiSettings providerId="vertexai" />)
    await user.click(locationInput())
    await user.click(screen.getAllByRole('option')[1])
    await user.clear(locationInput())
    await user.type(locationInput(), 'my-region-1')

    finishSave()
    await Promise.resolve()
    mocks.authConfig.location = 'europe-west4'
    rerender(<VertexAiSettings providerId="vertexai" />)

    expect(locationInput()).toHaveValue('my-region-1')
  })
})
