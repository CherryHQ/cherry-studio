import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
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

  it('keeps the mouse remove button working and keeps focus on the listbox when it is pressed', () => {
    const { onRemoveDirectory } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    const listbox = screen.getByRole('listbox')
    listbox.focus()
    const remove = screen.getByLabelText('code.directory_history.remove /work/other')
    expect(fireEvent.mouseDown(remove)).toBe(false)
    expect(listbox).toHaveFocus()
    fireEvent.click(remove)
    expect(onRemoveDirectory).toHaveBeenCalledWith('/work/other')
  })

  it('keeps the listbox children valid: remove buttons are hidden from assistive technology and unfocusable', () => {
    const { onSelectDirectory } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    const listbox = screen.getByRole('listbox', { name: 'code.directory_history' })
    expect(within(listbox).queryAllByRole('button')).toHaveLength(0)
    const removes = within(listbox).getAllByLabelText(/code.directory_history.remove/)
    expect(removes).toHaveLength(3)
    for (const button of removes) {
      expect(button).toHaveAttribute('aria-hidden', 'true')
      expect(button).toHaveAttribute('tabindex', '-1')
    }
    fireEvent.click(screen.getByRole('option', { name: '/work/other' }))
    expect(onSelectDirectory).toHaveBeenCalledWith('/work/other')
  })

  it('removes the active directory with Delete or Backspace without changing the selection', async () => {
    const user = userEvent.setup()
    const { onSelectDirectory, onRemoveDirectory } = renderPanel()
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    await user.keyboard('{ArrowDown}{Delete}')
    expect(onRemoveDirectory).toHaveBeenLastCalledWith('/work/other')
    await user.keyboard('{Backspace}')
    expect(onRemoveDirectory).toHaveBeenCalledTimes(2)
    expect(onSelectDirectory).not.toHaveBeenCalled()
    expect(screen.getAllByRole('option')[0]).toHaveAttribute('aria-selected', 'true')
  })

  it('keeps the active row when the history array changes while open', () => {
    const history = ['/work/current', '/work/other', '/work/third']
    const props = {
      directory: '/work/current',
      onSelectDirectory: vi.fn(),
      onRemoveDirectory: vi.fn(),
      terminals: [],
      selectedTerminal: undefined,
      onSelectFolder: vi.fn(),
      onSelectTerminal: vi.fn()
    }
    const { rerender } = render(<TerminalConfigPanel {...props} directoryHistory={history} />)
    fireEvent.click(screen.getByRole('button', { name: 'code.directory_history' }))
    const listbox = screen.getByRole('listbox')
    fireEvent.keyDown(listbox, { key: 'End' })
    const last = screen.getAllByRole('option')[2].id
    expect(listbox).toHaveAttribute('aria-activedescendant', last)
    rerender(<TerminalConfigPanel {...props} directoryHistory={[...history]} />)
    expect(listbox).toHaveAttribute('aria-activedescendant', last)
  })

  it('keeps focus on the directory field when Delete removes the last history entry', async () => {
    const user = userEvent.setup()
    const Harness = () => {
      const [history, setHistory] = useState(['/work/current'])
      return (
        <TerminalConfigPanel
          directory="/work/current"
          directoryHistory={history}
          onSelectDirectory={vi.fn()}
          onRemoveDirectory={(path: string) => setHistory((items) => items.filter((item) => item !== path))}
          terminals={[]}
          selectedTerminal={undefined}
          onSelectFolder={vi.fn()}
          onSelectTerminal={vi.fn()}
        />
      )
    }
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'code.directory_history' }))
    expect(screen.getByRole('listbox')).toHaveFocus()

    await user.keyboard('{Delete}')

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(screen.getByLabelText('code.working_directory')).toHaveFocus()
  })
})
