import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import i18n from 'i18next'
import { useState } from 'react'
import { beforeAll, expect, it, vi } from 'vitest'

import { TerminalConfigPanel } from '../TerminalConfigPanel'

vi.unmock('@cherrystudio/ui')

beforeAll(async () => {
  await i18n.changeLanguage('en-US')
})

function Harness({ history = ['/projects/alpha', '/projects/beta', '/projects/gamma'], disabled = false }) {
  const [directory, setDirectory] = useState('/projects/beta')
  const [directories, setDirectories] = useState(history)
  return (
    <TerminalConfigPanel
      directory={directory}
      directoryHistory={directories}
      disabled={disabled}
      onSelectDirectory={setDirectory}
      onRemoveDirectory={(path) => setDirectories((current) => current.filter((entry) => entry !== path))}
      terminals={[]}
      selectedTerminal={undefined}
      onSelectTerminal={() => {}}
      onSelectFolder={() => {}}
    />
  )
}

it('opens on an arrow key and navigates directory and remove cells before selecting with Enter', async () => {
  const user = userEvent.setup()
  render(<Harness />)
  const trigger = screen.getByRole('button', { name: 'Recent folders' })
  trigger.focus()
  await user.keyboard('{ArrowDown}')
  expect(await screen.findByRole('grid', { name: 'Recent folders' })).toBeVisible()
  expect(screen.getByRole('button', { name: '/projects/beta' })).toHaveFocus()
  await user.keyboard('{ArrowDown}')
  expect(screen.getByRole('button', { name: '/projects/gamma' })).toHaveFocus()
  await user.keyboard('{ArrowUp}{ArrowRight}')
  expect(screen.getByRole('button', { name: 'Remove from history /projects/beta' })).toHaveFocus()
  await user.keyboard('{Home}')
  expect(screen.getByRole('button', { name: '/projects/alpha' })).toHaveFocus()
  await user.keyboard('{End}')
  expect(screen.getByRole('button', { name: 'Remove from history /projects/gamma' })).toHaveFocus()
  await user.keyboard('{ArrowLeft}{Enter}')
  expect(screen.getByRole('textbox', { name: 'Working Directory' })).toHaveValue('/projects/gamma')
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(screen.queryByRole('grid')).not.toBeInTheDocument()
})

it('removes with Space without selecting, keeps focus on a surviving remove action, and returns to the folder button when empty', async () => {
  const user = userEvent.setup()
  render(<Harness history={['/projects/alpha', '/projects/beta']} />)
  await user.click(screen.getByRole('button', { name: 'Recent folders' }))
  screen.getByRole('button', { name: 'Remove from history /projects/beta' }).focus()
  await user.keyboard(' ')
  expect(screen.queryByRole('button', { name: 'Remove from history /projects/beta' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Remove from history /projects/alpha' })).toHaveFocus()
  expect(screen.getByRole('textbox', { name: 'Working Directory' })).toHaveValue('/projects/beta')
  await user.keyboard('{Enter}')
  await waitFor(() => expect(screen.getByRole('button', { name: 'Select Folder' })).toHaveFocus())
  expect(screen.queryByRole('button', { name: 'Recent folders' })).not.toBeInTheDocument()
})

it('cancels with Escape without changing the current directory and restores the trigger', async () => {
  const user = userEvent.setup()
  render(<Harness />)
  const trigger = screen.getByRole('button', { name: 'Recent folders' })
  await user.click(trigger)
  await user.keyboard('{ArrowDown}{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(screen.getByRole('textbox', { name: 'Working Directory' })).toHaveValue('/projects/beta')
  expect(screen.queryByRole('grid')).not.toBeInTheDocument()
})

it('keeps history and folder selection unavailable while disabled', async () => {
  const user = userEvent.setup()
  render(<Harness disabled />)
  const trigger = screen.getByRole('button', { name: 'Recent folders' })
  expect(trigger).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Select Folder' })).toBeDisabled()
  await user.click(trigger)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
