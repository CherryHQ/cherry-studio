import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import Selector from '../Selector'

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

  it('opens with ArrowDown, focuses the selected option and moves with arrow keys, skipping disabled ones', async () => {
    const onChange = vi.fn()
    const user = userEvent.setup()

    render(
      <Selector
        value={2}
        onChange={onChange}
        options={[
          { label: 'One', value: 1 },
          { label: 'Two', value: 2 },
          { label: 'Three', value: 3, disabled: true },
          { label: 'Four', value: 4 }
        ]}
      />
    )

    screen.getByRole('combobox').focus()
    await user.keyboard('{ArrowDown}')

    expect(await screen.findByRole('option', { name: 'Two' })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('option', { name: 'Four' })).toHaveFocus()
    await user.keyboard('{Home}')
    expect(screen.getByRole('option', { name: 'One' })).toHaveFocus()
    await user.keyboard('{End}')
    expect(screen.getByRole('option', { name: 'Four' })).toHaveFocus()
    await user.keyboard('{ArrowUp}{ArrowUp}')
    expect(screen.getByRole('option', { name: 'One' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onChange).toHaveBeenCalledWith(1)
  })
})
