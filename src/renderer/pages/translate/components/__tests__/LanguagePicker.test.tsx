import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import LanguagePicker from '@renderer/components/translate/LanguagePicker'

import { createLanguagesHookResult } from './testUtils'

const mockUseLanguages = vi.fn()

vi.mock('@renderer/hooks/translate', () => ({
  useLanguages: () => mockUseLanguages()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal())

const browserMethods = ['hasPointerCapture', 'setPointerCapture', 'releasePointerCapture', 'scrollIntoView'] as const
const originalMethods = new Map(
  browserMethods.map((name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)])
)
beforeAll(() => {
  for (const name of browserMethods) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      value: name === 'hasPointerCapture' ? () => false : () => {}
    })
  }
})
afterAll(() => {
  for (const name of browserMethods) {
    const descriptor = originalMethods.get(name)
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor)
    else Reflect.deleteProperty(HTMLElement.prototype, name)
  }
})

function Picker() {
  const [value, setValue] = useState('zh-cn')
  return <LanguagePicker value={value} onChange={setValue} />
}

describe('LanguagePicker', () => {
  beforeEach(() => {
    mockUseLanguages.mockReset()
    mockUseLanguages.mockReturnValue(createLanguagesHookResult())
  })

  it('focuses the selected language and navigates without changing the value until confirmed', async () => {
    const user = userEvent.setup()
    render(<Picker />)
    const trigger = screen.getByRole('combobox', { name: /Chinese/ })

    await user.tab()
    await user.keyboard('{Enter}')
    const listbox = await screen.findByRole('listbox')
    expect(trigger).toHaveAttribute('aria-controls', listbox.id)
    const chinese = screen.getByRole('option', { name: /Chinese/ })
    await waitFor(() => expect(chinese).toHaveFocus())
    expect(chinese).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{ArrowDown}')
    await waitFor(() => expect(screen.getByRole('option', { name: /Japanese/ })).toHaveFocus())
    await user.keyboard('{ArrowUp}')
    await waitFor(() => expect(chinese).toHaveFocus())
    await user.keyboard('{Home}')
    await waitFor(() => expect(screen.getByRole('option', { name: /English/ })).toHaveFocus())
    await user.keyboard('{End}')
    await waitFor(() => expect(screen.getByRole('option', { name: /Japanese/ })).toHaveFocus())
    expect(trigger).toHaveAccessibleName(/Chinese/)
    await user.keyboard(' ')
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
    expect(trigger).toHaveAccessibleName(/Japanese/)
    expect(trigger).toHaveFocus()
  })

  it('opens with arrow keys and cancels navigation with Escape, returning focus to the trigger', async () => {
    const user = userEvent.setup()
    render(<Picker />)
    const trigger = screen.getByRole('combobox', { name: /Chinese/ })

    await user.tab()
    await user.keyboard('{ArrowDown}')
    await screen.findByRole('listbox')
    await user.keyboard('{Home}{Escape}')
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAccessibleName(/Chinese/)
    await user.keyboard('{ArrowUp}')
    await waitFor(() => expect(screen.getByRole('option', { name: /Chinese/ })).toHaveFocus())
  })

  it('opens with Space and matches typed language names', async () => {
    const user = userEvent.setup()
    render(<Picker />)

    await user.tab()
    await user.keyboard(' ')
    await screen.findByRole('listbox')
    await user.keyboard('j')
    await waitFor(() => expect(screen.getByRole('option', { name: /Japanese/ })).toHaveFocus())
    await user.keyboard('{Enter}')
    expect(screen.getByRole('combobox', { name: /Japanese/ })).toHaveFocus()
  })

  it('preserves mouse selection and the unknown display without offering Unknown as a language', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<LanguagePicker value="xx-xx" onChange={onChange} />)
    const trigger = screen.getByRole('combobox', { name: /Unknown/ })
    expect(trigger).toHaveTextContent('🏳️')

    await user.click(trigger)
    const listbox = await screen.findByRole('listbox')
    expect(within(listbox).queryByRole('option', { name: /Unknown/ })).not.toBeInTheDocument()
    await user.click(screen.getByRole('option', { name: /Chinese/ }))
    expect(onChange).toHaveBeenCalledWith('zh-cn')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('prevents opening a disabled language picker', async () => {
    const user = userEvent.setup()
    render(<LanguagePicker value="en-us" onChange={vi.fn()} disabled />)
    const trigger = screen.getByRole('combobox', { name: /English/ })
    expect(trigger).toBeDisabled()
    await user.click(trigger)
    await user.tab()
    await user.keyboard('{ArrowDown}{Enter}')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })
})
