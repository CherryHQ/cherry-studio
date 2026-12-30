import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import EditNameDialog from '../EditNameDialog'

vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        ({
          'common.cancel': 'Cancel',
          'common.name': 'Name',
          'common.required_field': 'Required field',
          'common.save': 'Save'
        }) as Record<string, string>
      )[key] ?? key
  })
}))

describe('EditNameDialog', () => {
  const onOpenChange = vi.fn()
  const onSubmit = vi.fn().mockResolvedValue(undefined)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  function renderDialog(initialName = 'Alpha') {
    render(
      <EditNameDialog
        open
        title="Edit name"
        initialName={initialName}
        onSubmit={onSubmit}
        onOpenChange={onOpenChange}
      />
    )
  }

  it('shows the initial name and autofocuses the input when opened', async () => {
    renderDialog()

    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByLabelText('Name')

    expect(input).toHaveValue('Alpha')
    await waitFor(() => expect(input).toHaveFocus())
  })

  it('does not submit an empty name', () => {
    renderDialog()

    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByLabelText('Name')
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(onSubmit).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(within(dialog).getByText('Required field')).toBeInTheDocument()
  })

  it('closes without submitting when the trimmed name is unchanged', () => {
    renderDialog('Alpha')

    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByLabelText('Name')
    fireEvent.change(input, { target: { value: '  Alpha  ' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    expect(onSubmit).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('submits the trimmed name from Enter and the save button', async () => {
    const { rerender } = render(
      <EditNameDialog open title="Edit name" initialName="Alpha" onSubmit={onSubmit} onOpenChange={onOpenChange} />
    )

    const firstDialog = screen.getByRole('dialog')
    const firstInput = within(firstDialog).getByLabelText('Name')
    fireEvent.change(firstInput, { target: { value: '  Beta  ' } })
    fireEvent.keyDown(firstInput, { key: 'Enter' })

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Beta'))
    expect(onOpenChange).toHaveBeenCalledWith(false)

    vi.clearAllMocks()
    rerender(
      <EditNameDialog open title="Edit name" initialName="Alpha" onSubmit={onSubmit} onOpenChange={onOpenChange} />
    )

    const secondDialog = screen.getByRole('dialog')
    const secondInput = within(secondDialog).getByLabelText('Name')
    fireEvent.change(secondInput, { target: { value: '  Gamma  ' } })
    fireEvent.click(within(secondDialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('Gamma'))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('validates an unchanged historical long name before closing from Save or Enter', async () => {
    const user = userEvent.setup()
    const longName = 'A'.repeat(65)
    render(
      <EditNameDialog
        open
        title="Edit name"
        initialName={longName}
        onSubmit={onSubmit}
        onOpenChange={onOpenChange}
        validateName={(name) => (name.length > 64 ? 'Use at most 64 characters' : null)}
      />
    )

    const dialog = within(screen.getByRole('dialog'))
    const input = dialog.getByRole('textbox', { name: 'Name' })
    await user.click(dialog.getByRole('button', { name: 'Save' }))
    expect(onOpenChange).not.toHaveBeenCalled()
    await user.click(input)
    await user.keyboard('{Enter}')

    expect(onSubmit).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(input).toHaveValue(longName)
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(dialog.getByRole('alert')).toHaveTextContent('Use at most 64 characters')
  })

  it('preserves the input on false and closes when the same name is accepted on retry', async () => {
    const user = userEvent.setup()
    onSubmit.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    renderDialog()

    const dialog = within(screen.getByRole('dialog'))
    const input = dialog.getByRole('textbox', { name: 'Name' })
    const save = dialog.getByRole('button', { name: 'Save' })
    await user.clear(input)
    await user.type(input, 'Beta')
    await user.click(save)

    expect(onSubmit).toHaveBeenCalledExactlyOnceWith('Beta')
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(input).toHaveValue('Beta')
    await user.click(save)

    expect(onSubmit).toHaveBeenNthCalledWith(2, 'Beta')
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false)
  })

  it('does not submit the raw pinyin buffer when Enter confirms an IME candidate', async () => {
    renderDialog()
    const input = within(screen.getByRole('dialog')).getByLabelText('Name')

    // Confirming a CJK candidate types Enter while the input still holds the raw pinyin.
    fireEvent.change(input, { target: { value: "dui'bi" } })
    expect(fireEvent.keyDown(input, { key: 'Enter', isComposing: true })).toBe(true)
    // Legacy fallback: browsers that don't expose isComposing report keyCode 229.
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true)
    expect(onSubmit).not.toHaveBeenCalled()

    // Composition ends, the composed text lands in the input, and Enter submits it.
    fireEvent.change(input, { target: { value: '对比' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith('对比'))
  })

  it('keeps spaces when nested under a keyboard-activatable parent', async () => {
    const user = userEvent.setup()

    render(
      <div
        onKeyDown={(event) => {
          if (event.key === ' ' || event.key === 'Spacebar') event.preventDefault()
        }}>
        <EditNameDialog open title="Edit name" initialName="Alpha" onSubmit={onSubmit} onOpenChange={onOpenChange} />
      </div>
    )

    const input = within(screen.getByRole('dialog')).getByLabelText('Name')
    await user.clear(input)
    await user.type(input, 'Alpha Beta')

    expect(input).toHaveValue('Alpha Beta')
  })
})
