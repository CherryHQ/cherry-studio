import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import Selector from '../Selector'

vi.unmock('@cherrystudio/ui')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { count?: number }) => {
      if (key === 'common.selectedItems') {
        return `${params?.count ?? 0} selected`
      }
      return key
    }
  })
}))

vi.mock('@renderer/i18n/label', () => ({
  getProviderLabel: (id: string) => id
}))

vi.mock('@renderer/i18n/resolver', () => ({
  default: {
    t: (key: string) => key
  }
}))

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

describe('Selector', () => {
  it('keeps the field name when its selected value changes', () => {
    const props = {
      'aria-label': 'Auto Backup',
      onChange: vi.fn(),
      options: [
        { label: 'Off', value: 0 },
        { label: 'Every minute', value: 1 }
      ]
    }
    const { rerender } = render(<Selector {...props} value={0} />)
    expect(screen.getByRole('combobox', { name: 'Auto Backup' })).toHaveTextContent('Off')
    rerender(<Selector {...props} value={1} />)
    expect(screen.getByRole('combobox', { name: 'Auto Backup' })).toHaveTextContent('Every minute')
  })

  it('renders the selected single option and emits the original option value', async () => {
    const onChange = vi.fn()

    render(
      <Selector
        value={1}
        onChange={onChange}
        options={[
          { label: 'One', value: 1 },
          { label: 'Two', value: 2 }
        ]}
      />
    )

    const trigger = screen.getByRole('combobox', { name: /one/i })
    expect(trigger).toBeInTheDocument()

    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('option', { name: /two/i }))

    expect(onChange).toHaveBeenCalledWith(2)
  })

  it('keeps multiple selections open and toggles values', async () => {
    const onChange = vi.fn()

    render(
      <Selector
        multiple
        value={['en-US', 'zh-CN']}
        onChange={onChange}
        placeholder="Languages"
        options={[
          { label: 'English', value: 'en-US' },
          { label: 'Chinese', value: 'zh-CN' },
          { label: 'French', value: 'fr-FR' }
        ]}
      />
    )

    const trigger = screen.getByRole('combobox', { name: /2 selected/i })
    expect(trigger).toBeInTheDocument()

    await userEvent.click(trigger)
    await userEvent.click(screen.getByRole('option', { name: /french/i }))

    expect(onChange).toHaveBeenCalledWith(['en-US', 'zh-CN', 'fr-FR'])
  })

  it('keeps the active option after a multi-select toggle and preserves trigger focus on click', async () => {
    const user = userEvent.setup()

    function Harness() {
      const [value, setValue] = useState<string[]>(['en-US'])
      return (
        <Selector
          multiple
          aria-label="Spell check"
          value={value}
          onChange={setValue}
          options={[
            { label: 'English', value: 'en-US' },
            { label: 'Français', value: 'fr-FR' },
            { label: 'Deutsch', value: 'de-DE' }
          ]}
        />
      )
    }

    render(<Harness />)

    const combobox = screen.getByRole('combobox', { name: 'Spell check' })
    combobox.focus()
    await user.keyboard('{ArrowDown}')
    await screen.findByRole('listbox')
    const options = screen.getAllByRole('option')

    // English is selected, so it starts active; navigate to Français and toggle it.
    expect(combobox).toHaveAttribute('aria-activedescendant', options[0].id)
    await user.keyboard('{ArrowDown}')
    expect(combobox).toHaveAttribute('aria-activedescendant', options[1].id)
    await user.keyboard(' ')
    // The selection update must not reset the active row back to English.
    expect(combobox).toHaveAttribute('aria-activedescendant', options[1].id)

    // Clicking an option keeps DOM focus on the trigger and makes the clicked row active, so the next
    // keyboard action targets it, not the row keyboard navigation left behind.
    const deutsch = screen.getByRole('option', { name: /Deutsch/ })
    await user.click(deutsch)
    expect(combobox).toHaveFocus()
    expect(combobox).toHaveAttribute('aria-activedescendant', deutsch.id)
    const before = deutsch.getAttribute('aria-selected')
    await user.keyboard(' ')
    expect(screen.getByRole('option', { name: /Deutsch/ }).getAttribute('aria-selected')).not.toBe(before)
    expect(screen.getByRole('option', { name: /Fran/ })).toHaveAttribute('aria-selected', 'true')
  })

  it('matches typeahead against option text without a decorative flag prefix', async () => {
    const user = userEvent.setup()
    render(
      <Selector
        multiple
        aria-label="Spell check"
        value={[]}
        onChange={vi.fn()}
        options={[
          { label: '🇬🇧 English', value: 'en-US' },
          { label: '🇫🇷 Français', value: 'fr-FR' }
        ]}
      />
    )

    const combobox = screen.getByRole('combobox', { name: 'Spell check' })
    combobox.focus()
    await user.keyboard('{ArrowDown}')
    await screen.findByRole('listbox')
    const options = screen.getAllByRole('option')

    await user.keyboard('f')
    expect(combobox).toHaveAttribute('aria-activedescendant', options[1].id)
  })

  it('does not emit changes when disabled', async () => {
    const onChange = vi.fn()

    render(
      <Selector
        disabled
        value="plain"
        onChange={onChange}
        options={[
          { label: 'Plain', value: 'plain' },
          { label: 'Bubble', value: 'bubble' }
        ]}
      />
    )

    const combobox = screen.getByRole('combobox', { name: /plain/i })
    expect(combobox).toHaveAttribute('aria-disabled', 'true')
    expect(combobox).toHaveAttribute('aria-expanded', 'false')

    await userEvent.click(combobox)

    // Disabled trigger ignores the click — popover stays closed and no value emits.
    expect(combobox).toHaveAttribute('aria-expanded', 'false')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('supports ReactNode labels in the trigger', () => {
    render(
      <Selector
        value="system"
        onChange={vi.fn()}
        options={[
          {
            value: 'system',
            label: (
              <span>
                <span aria-hidden>EN</span>
                System
              </span>
            )
          }
        ]}
      />
    )

    expect(screen.getByRole('combobox', { name: /system/i })).toBeInTheDocument()
  })

  it('opens the closed combobox with ArrowDown and keeps DOM focus on the trigger', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(
      <Selector
        aria-label="Backup"
        value={1}
        onChange={onChange}
        options={[
          { label: 'Off', value: 0 },
          { label: 'Every minute', value: 1 },
          { label: 'Hourly', value: 2, disabled: true },
          { label: 'Daily', value: 3 }
        ]}
      />
    )

    const combobox = screen.getByRole('combobox', { name: 'Backup' })
    combobox.focus()
    // ArrowDown on the closed trigger opens the popup; focus stays on the combobox.
    await user.keyboard('{ArrowDown}')
    await screen.findByRole('listbox')
    expect(combobox).toHaveFocus()
    expect(combobox).toHaveAttribute('aria-expanded', 'true')
  })

  it('drives the listbox with arrows, Home/End and Enter, with focus on the combobox', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(
      <Selector
        aria-label="Backup"
        value={1}
        onChange={onChange}
        options={[
          { label: 'Off', value: 0 },
          { label: 'Every minute', value: 1 },
          { label: 'Hourly', value: 2, disabled: true },
          { label: 'Daily', value: 3 }
        ]}
      />
    )

    const combobox = screen.getByRole('combobox', { name: 'Backup' })
    await user.click(combobox)

    // Focus stays on the combobox; the selected option is the active descendant.
    await screen.findByRole('listbox')
    expect(combobox).toHaveFocus()
    const options = screen.getAllByRole('option')
    expect(combobox).toHaveAttribute('aria-activedescendant', options[1].id)
    expect(options[1]).toHaveAttribute('data-active', 'true')

    // ArrowDown wraps around the disabled option; Home/End jump to the ends.
    await user.keyboard('{ArrowDown}')
    expect(combobox).toHaveAttribute('aria-activedescendant', options[3].id)
    await user.keyboard('{ArrowDown}')
    expect(combobox).toHaveAttribute('aria-activedescendant', options[0].id)
    await user.keyboard('{End}')
    expect(combobox).toHaveAttribute('aria-activedescendant', options[3].id)
    await user.keyboard('{Home}')
    expect(combobox).toHaveAttribute('aria-activedescendant', options[0].id)

    await user.keyboard('{ArrowDown}{Enter}')
    expect(onChange).toHaveBeenCalledWith(1)
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
  })

  it('supports typeahead and closes with Escape, returning focus to the trigger', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()
    render(
      <Selector
        aria-label="Language"
        onChange={onChange}
        placeholder="Languages"
        options={[
          { label: 'English', value: 'en-US' },
          { label: 'Chinese', value: 'zh-CN' },
          { label: 'French', value: 'fr-FR' }
        ]}
      />
    )

    const combobox = screen.getByRole('combobox', { name: 'Language' })
    await user.click(combobox)
    await screen.findByRole('listbox')
    const options = screen.getAllByRole('option')

    expect(combobox).toHaveFocus()
    await user.keyboard('f')
    expect(combobox).toHaveAttribute('aria-activedescendant', options[2].id)

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())

    await user.click(combobox)
    await screen.findByRole('listbox')
    const reopenedOptions = screen.getAllByRole('option')
    await user.keyboard('c')
    expect(combobox).toHaveAttribute('aria-activedescendant', reopenedOptions[1].id)

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
    expect(onChange).not.toHaveBeenCalled()
    expect(combobox).toHaveFocus()
  })
})
