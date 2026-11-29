import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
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

  it('drives the listbox with arrows, Home/End and Enter, with focus inside the listbox', async () => {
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

    // Focus moves into the listbox; the selected option is the active descendant.
    const listbox = await screen.findByRole('listbox')
    await waitFor(() => expect(listbox).toHaveFocus())
    const options = screen.getAllByRole('option')
    expect(listbox).toHaveAttribute('aria-activedescendant', options[1].id)
    expect(options[1]).toHaveAttribute('data-active', 'true')

    // ArrowDown wraps around the disabled option; Home/End jump to the ends.
    await user.keyboard('{ArrowDown}')
    expect(listbox).toHaveAttribute('aria-activedescendant', options[3].id)
    await user.keyboard('{ArrowDown}')
    expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)
    await user.keyboard('{End}')
    expect(listbox).toHaveAttribute('aria-activedescendant', options[3].id)
    await user.keyboard('{Home}')
    expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)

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
    const listbox = await screen.findByRole('listbox')
    const options = screen.getAllByRole('option')

    await user.keyboard('f')
    expect(listbox).toHaveAttribute('aria-activedescendant', options[2].id)

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())

    await user.click(combobox)
    const reopened = await screen.findByRole('listbox')
    const reopenedOptions = screen.getAllByRole('option')
    await user.keyboard('c')
    expect(reopened).toHaveAttribute('aria-activedescendant', reopenedOptions[1].id)

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
    expect(onChange).not.toHaveBeenCalled()
    expect(combobox).toHaveFocus()
  })
})
