import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import VertexAiSettings from '../VertexAiSettings'

vi.unmock('@cherrystudio/ui')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: () => ({ provider: { id: 'vertexai' } }),
  useProviderAuthConfig: () => ({
    data: {
      type: 'iam-gcp',
      project: 'demo-project',
      location: 'us-central1',
      credentials: { privateKey: 'key', clientEmail: 'demo@example.com' }
    }
  }),
  useProviderMutations: () => ({ updateAuthConfig: vi.fn() })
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
})

const openLocationListbox = () => {
  fireEvent.click(screen.getByRole('button', { name: 'settings.provider.vertex_ai.select_location' }))
  return screen.getByRole('listbox')
}

describe('VertexAiSettings location listbox', () => {
  it('opens the location listbox with the current location active', () => {
    render(<VertexAiSettings providerId="vertexai" />)
    const listbox = openLocationListbox()
    const options = screen.getAllByRole('option')
    expect(options.length).toBeGreaterThan(3)
    expect(options[1]).toHaveAttribute('aria-selected', 'true')
    expect(listbox).toHaveAttribute('aria-activedescendant', options[1].id)
  })

  it('moves the active option with arrows and Home/End, selects with Enter', () => {
    render(<VertexAiSettings providerId="vertexai" />)
    const listbox = openLocationListbox()
    const options = screen.getAllByRole('option')

    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[2].id)
    fireEvent.keyDown(listbox, { key: 'ArrowUp' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[1].id)
    fireEvent.keyDown(listbox, { key: 'Home' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)
    fireEvent.keyDown(listbox, { key: 'ArrowUp' })
    // wraps to the last option
    expect(listbox).toHaveAttribute('aria-activedescendant', options[options.length - 1].id)
    fireEvent.keyDown(listbox, { key: 'End' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[options.length - 1].id)

    fireEvent.keyDown(listbox, { key: 'Home' })
    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    fireEvent.keyDown(listbox, { key: 'Enter' })
    // Home -> first option, ArrowDown -> us-central1, Enter selects it
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(screen.getByDisplayValue('us-central1')).toBeInTheDocument()
  })
})
