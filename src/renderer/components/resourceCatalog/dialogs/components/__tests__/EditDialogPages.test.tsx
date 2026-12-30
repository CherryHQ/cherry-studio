import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useForm } from 'react-hook-form'
import { describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'

vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal<typeof CherryStudioUi>())

import { EditDialogPageShell } from '../EditDialogPages'

function EditDialog() {
  const form = useForm({ defaultValues: { name: 'Assistant' } })
  return (
    <EditDialogPageShell
      open
      onOpenChange={() => {}}
      form={form}
      page="settings"
      title="Assistant settings"
      onBack={() => {}}
      setDialogContentElement={() => {}}>
      <label>
        Name
        <input {...form.register('name')} />
      </label>
      <textarea aria-label="Instructions" defaultValue="Keep this text" />
    </EditDialogPageShell>
  )
}

describe('EditDialogPageShell', () => {
  it('makes the scrolling page reachable before its editable fields in keyboard navigation', async () => {
    const user = userEvent.setup()
    render(<EditDialog />)

    // Focusing the viewport gives arrow keys a scroll target instead of moving a text caret.
    const page = screen.getByRole('region', { name: 'Assistant settings' })
    await user.tab()
    expect(page).toHaveFocus()
    await user.tab()
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus()
    await user.keyboard('{End}!')
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Assistant!')
    await user.tab()
    expect(screen.getByRole('textbox', { name: 'Instructions' })).toHaveFocus()
    await user.keyboard('{End}!')
    expect(screen.getByRole('textbox', { name: 'Instructions' })).toHaveValue('Keep this text!')
  })
})
