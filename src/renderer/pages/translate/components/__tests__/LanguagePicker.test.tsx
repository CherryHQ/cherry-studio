import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import LanguagePicker from '@renderer/components/translate/LanguagePicker'

import { createLanguagesHookResult } from './testUtils'

const mockUseLanguages = vi.fn()

vi.mock('@renderer/hooks/translate', () => ({
  useLanguages: () => mockUseLanguages()
}))

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  const { createContext, use, cloneElement, isValidElement } = await import('react')
  type Ctx = { open: boolean; onOpenChange: (next: boolean) => void }
  const PopoverContext = createContext<Ctx>({ open: false, onOpenChange: () => {} })

  const Popover = ({
    children,
    open,
    onOpenChange
  }: {
    children?: React.ReactNode
    open?: boolean
    onOpenChange?: (next: boolean) => void
  }) => (
    <PopoverContext value={{ open: open ?? false, onOpenChange: onOpenChange ?? (() => {}) }}>
      {children}
    </PopoverContext>
  )

  const PopoverTrigger = ({ children, asChild }: { children: React.ReactNode; asChild?: boolean }) => {
    const { open, onOpenChange } = use(PopoverContext)
    const toggle = () => onOpenChange(!open)
    if (asChild && isValidElement(children)) {
      const child = children as React.ReactElement<{ onClick?: (e: React.MouseEvent) => void }>
      // eslint-disable-next-line @eslint-react/no-clone-element -- mock reproduces Radix asChild slot behavior
      return cloneElement(child, {
        onClick: (e: React.MouseEvent) => {
          child.props.onClick?.(e)
          toggle()
        }
      })
    }
    return (
      <button type="button" onClick={toggle}>
        {children}
      </button>
    )
  }

  const PopoverContent = ({ children }: { children?: React.ReactNode }) => {
    const { open } = use(PopoverContext)
    return open ? <div data-testid="popover-content">{children}</div> : null
  }

  return { ...actual, Popover, PopoverTrigger, PopoverContent }
})

describe('LanguagePicker', () => {
  beforeEach(() => {
    mockUseLanguages.mockReset()
    mockUseLanguages.mockReturnValue(createLanguagesHookResult())
  })

  it('renders selected language emoji and label in trigger', () => {
    render(<LanguagePicker value="en-us" onChange={vi.fn()} />)
    const trigger = screen.getByRole('combobox', { expanded: false })
    expect(trigger.textContent).toContain('English')
    expect(trigger.textContent).toContain('🇬🇧')
  })

  it('opens listbox on trigger click and excludes UNKNOWN', () => {
    render(<LanguagePicker value="en-us" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('combobox', { expanded: false }))

    const listbox = screen.getByRole('listbox')
    const options = screen.getAllByRole('option')
    expect(listbox).toBeInTheDocument()
    expect(options).toHaveLength(3)
    expect(listbox.textContent).not.toContain('Unknown')
  })

  it('calls onChange with selected langCode and closes dropdown', () => {
    const onChange = vi.fn()
    render(<LanguagePicker value="en-us" onChange={onChange} />)
    fireEvent.click(screen.getByRole('combobox', { expanded: false }))

    const chineseOption = screen.getAllByRole('option').find((o) => o.textContent?.includes('Chinese'))
    fireEvent.click(chineseOption!)

    expect(onChange).toHaveBeenCalledWith('zh-cn')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('marks currently selected option with aria-selected', () => {
    render(<LanguagePicker value="zh-cn" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('combobox', { expanded: false }))

    const options = screen.getAllByRole('option')
    const selected = options.find((o) => o.getAttribute('aria-selected') === 'true')
    const unselected = options.filter((o) => o.getAttribute('aria-selected') === 'false')

    expect(selected?.textContent).toContain('Chinese')
    expect(unselected).toHaveLength(2)
  })

  it('supports arrow keys, Home/End and Enter selection via activedescendant', () => {
    const onChange = vi.fn()
    render(<LanguagePicker value="en-us" onChange={onChange} />)
    fireEvent.click(screen.getByRole('combobox', { expanded: false }))

    const listbox = screen.getByRole('listbox')
    const options = screen.getAllByRole('option')
    // selected option (English, index 0) is active on open
    expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)

    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[1].id)
    fireEvent.keyDown(listbox, { key: 'End' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[2].id)
    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    // wraps to the first option
    expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)
    fireEvent.keyDown(listbox, { key: 'Home' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)
    fireEvent.keyDown(listbox, { key: 'ArrowDown' })
    fireEvent.keyDown(listbox, { key: 'Enter' })

    expect(onChange).toHaveBeenCalledWith('zh-cn')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('opens the closed combobox with ArrowDown or ArrowUp and names the listbox', () => {
    render(<LanguagePicker value={'en-us' as never} onChange={vi.fn()} label="Source language" />)
    const trigger = screen.getByRole('combobox')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    expect(screen.getByRole('listbox', { name: 'Source language' })).toBeInTheDocument()
  })

  it('supports typeahead over language labels', () => {
    render(<LanguagePicker value="en-us" onChange={vi.fn()} />)
    fireEvent.click(screen.getByRole('combobox', { expanded: false }))

    const listbox = screen.getByRole('listbox')
    const options = screen.getAllByRole('option')
    fireEvent.keyDown(listbox, { key: 'j' })
    expect(listbox).toHaveAttribute('aria-activedescendant', options[2].id)
  })

  it('disables trigger when disabled prop is set', () => {
    render(<LanguagePicker value="en-us" onChange={vi.fn()} disabled />)
    expect(screen.getByRole('combobox', { expanded: false })).toBeDisabled()
  })

  it('falls back to UNKNOWN display when value is not in the language list', () => {
    render(<LanguagePicker value={'xx-xx'} onChange={vi.fn()} />)
    const trigger = screen.getByRole('combobox', { expanded: false })
    expect(trigger.textContent).toContain('Unknown')
    expect(trigger.textContent).toContain('🏳️')
  })
})
