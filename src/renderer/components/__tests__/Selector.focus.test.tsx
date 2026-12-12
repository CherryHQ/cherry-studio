import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('@cherrystudio/ui')

import { Dialog, DialogContent, DialogTitle } from '@cherrystudio/ui'

import Selector from '../Selector'

const options = [
  { label: 'Plain', value: 'plain' },
  { label: 'Rich text', value: 'rich' }
]

async function openSelector() {
  const user = userEvent.setup()
  const onChange = vi.fn()
  const onDialogOpenChange = vi.fn()

  function SettingsDialog() {
    const [open, setOpen] = useState(true)

    return (
      <Dialog
        open={open}
        onOpenChange={(nextOpen) => {
          onDialogOpenChange(nextOpen)
          setOpen(nextOpen)
        }}>
        <DialogContent aria-describedby={undefined} showCloseButton={false}>
          <DialogTitle>More Settings</DialogTitle>
          <button type="button">Before selector</button>
          <Selector aria-label="Editor mode" options={options} value="rich" onChange={onChange} />
          <button type="button">After selector</button>
        </DialogContent>
      </Dialog>
    )
  }

  render(<SettingsDialog />)
  const dialog = screen.getByRole('dialog', { name: 'More Settings' })
  const trigger = within(dialog).getByRole('combobox', { name: 'Editor mode' })
  trigger.focus()
  await user.keyboard('{ArrowDown}')
  const listbox = within(dialog).getByRole('listbox')
  expect(within(listbox).getByRole('option', { name: 'Rich text', selected: true })).toHaveFocus()

  return { user, dialog, trigger, onChange, onDialogOpenChange }
}

describe('Selector focus inside a modal dialog', () => {
  it.each([
    { key: 'Tab', shift: false, nextButton: 'After selector' },
    { key: 'Shift+Tab', shift: true, nextButton: 'Before selector' }
  ])('closes the list and resumes dialog navigation with $key', async ({ shift, nextButton }) => {
    const { user, dialog, trigger, onChange } = await openSelector()

    await user.tab({ shift })

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    await waitFor(() => expect(trigger).toHaveFocus())
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(onChange).not.toHaveBeenCalled()

    await user.tab({ shift })

    expect(within(dialog).getByRole('button', { name: nextButton })).toHaveFocus()
  })

  it('closes only the list with Escape', async () => {
    const { user, onDialogOpenChange } = await openSelector()

    await user.keyboard('{Escape}')

    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'More Settings' })).toBeVisible()
    expect(onDialogOpenChange).not.toHaveBeenCalled()
  })
})
