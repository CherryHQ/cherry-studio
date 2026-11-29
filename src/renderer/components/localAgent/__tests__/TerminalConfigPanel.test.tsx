import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { TerminalConfigPanel } from '../TerminalConfigPanel'

vi.unmock('@cherrystudio/ui')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('@renderer/utils/platform', () => ({
  isMac: false,
  isWin: false,
  isLinux: true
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

const renderPanel = (overrides: Record<string, unknown> = {}) => {
  const onSelectDirectory = vi.fn()
  const onRemoveDirectory = vi.fn()
  render(
    <TerminalConfigPanel
      directory="/work/current"
      directoryHistory={['/work/current', '/work/other', '/work/third']}
      onSelectDirectory={onSelectDirectory}
      onRemoveDirectory={onRemoveDirectory}
      terminals={[]}
      selectedTerminal={undefined}
      onSelectFolder={vi.fn()}
      onSelectTerminal={vi.fn()}
      {...overrides}
    />
  )
  return { onSelectDirectory, onRemoveDirectory }
}

describe('TerminalConfigPanel directory history', () => {
  it('opens the history listbox from the trigger', () => {
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    const listbox = screen.getByRole('listbox')
    expect(listbox).toBeInTheDocument()
    expect(screen.getAllByRole('option')).toHaveLength(3)
  })

  it('marks the current directory as selected and active on open', () => {
    renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    const listbox = screen.getByRole('listbox')
    const options = screen.getAllByRole('option')
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)
  })

  it('moves the active option with arrows and Home/End, selects with Enter', () => {
    const { onSelectDirectory } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    const listbox = screen.getByRole('listbox')
    const options = screen.getAllByRole('option')

    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[1].id)
    fireEvent.keyDown(listbox, { key: 'End' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[2].id)
    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    // wraps to the first option
    expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)
    fireEvent.keyDown(listbox, { key: 'ArrowUp' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[2].id)
    fireEvent.keyDown(listbox, { key: 'Home' })
    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    fireEvent.keyDown(listbox, { key: 'Enter' })

    expect(onSelectDirectory).toHaveBeenCalledWith('/work/third')
  })

  it('keeps the remove button clickable', () => {
    const { onRemoveDirectory } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history.remove /work/other' }))
    expect(onRemoveDirectory).toHaveBeenCalledWith('/work/other')
  })

  it('exposes remove as an action outside the option semantics and names the listbox', () => {
    const { onSelectDirectory } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    const listbox = screen.getByRole('listbox', { name: 'code.directory_history' })
    // Options carry no interactive descendants; removal is a sibling action.
    for (const option of screen.getAllByRole('option')) {
      expect(option.querySelector('button')).toBeNull()
    }
    expect(within(listbox).getAllByRole('button', { name: /code.directory_history.remove/ })).toHaveLength(3)
    // The option itself is the select target.
    fireEvent.click(screen.getByRole('option', { name: '/work/other' }))
    expect(onSelectDirectory).toHaveBeenCalledWith('/work/other')
  })

  it('removes a directory by keyboard without changing the selection', async () => {
    const user = userEvent.setup()
    const { onSelectDirectory, onRemoveDirectory } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    const removeButton = screen.getByRole('button', { name: 'code.directory_history.remove /work/other' })
    removeButton.focus()
    await user.keyboard('{Enter}')
    // Enter activates the focused remove control itself; it does not bubble into a selection
    expect(onRemoveDirectory).toHaveBeenCalledWith('/work/other')
    expect(onSelectDirectory).not.toHaveBeenCalled()
    const options = screen.getAllByRole('option')
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(options[1]).toHaveAttribute('aria-selected', 'false')
  })
})
