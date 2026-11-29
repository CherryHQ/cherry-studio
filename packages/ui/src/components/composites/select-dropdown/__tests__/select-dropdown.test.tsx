// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { SelectDropdown } from '../index'

type Item = { id: string; label: string }

const items: Item[] = [
  { id: '1', label: 'Alpha' },
  { id: '2', label: 'Beta' },
  { id: '3', label: 'Gamma' }
]

const defaultProps = {
  items,
  selectedId: null as string | null,
  onSelect: vi.fn(),
  renderSelected: (item: Item) => <span>{item.label}</span>,
  renderItem: (item: Item) => <span>{item.label}</span>
}

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('SelectDropdown', () => {
  describe('trigger', () => {
    it('renders placeholder when nothing is selected', () => {
      render(<SelectDropdown {...defaultProps} placeholder="Pick one" />)
      expect(screen.getByText('Pick one')).toBeInTheDocument()
    })

    it('renders selected item in trigger', () => {
      render(<SelectDropdown {...defaultProps} selectedId="2" />)
      expect(screen.getByText('Beta')).toBeInTheDocument()
    })
  })

  describe('dropdown interaction', () => {
    it('opens popover and shows items on trigger click', () => {
      render(<SelectDropdown {...defaultProps} />)
      // Click the trigger button to open
      fireEvent.click(screen.getByRole('combobox'))
      // All items should be visible
      expect(screen.getByText('Alpha')).toBeInTheDocument()
      expect(screen.getByText('Beta')).toBeInTheDocument()
      expect(screen.getByText('Gamma')).toBeInTheDocument()
    })

    it('calls onSelect when an item is clicked', () => {
      const onSelect = vi.fn()
      render(<SelectDropdown {...defaultProps} onSelect={onSelect} />)
      fireEvent.click(screen.getByRole('combobox'))
      fireEvent.click(screen.getByText('Alpha'))
      expect(onSelect).toHaveBeenCalledWith('1')
    })

    it('handles wheel scrolling for non-virtualized lists rendered inside modal dialogs', () => {
      render(<SelectDropdown {...defaultProps} />)
      fireEvent.click(screen.getByRole('combobox'))

      const scroller = screen.getByText('Alpha').closest('[data-slot=scroll-area-viewport]') as HTMLDivElement
      Object.defineProperties(scroller, {
        clientHeight: { configurable: true, value: 20 },
        scrollHeight: { configurable: true, value: 100 },
        scrollTop: { configurable: true, writable: true, value: 0 }
      })

      fireEvent.wheel(scroller, { deltaY: 2, deltaMode: 1 })

      expect(scroller.scrollTop).toBe(32)
    })
  })

  describe('empty state', () => {
    it('shows emptyText when items array is empty', () => {
      render(<SelectDropdown {...defaultProps} items={[]} emptyText="Nothing here" />)
      fireEvent.click(screen.getByRole('combobox'))
      expect(screen.getByText('Nothing here')).toBeInTheDocument()
    })
  })

  describe('keyboard navigation', () => {
    it('marks trigger as combobox and content as listbox with activedescendant', () => {
      render(<SelectDropdown {...defaultProps} selectedId="2" />)
      const trigger = screen.getByRole('combobox')
      expect(trigger).toHaveAttribute('aria-haspopup', 'listbox')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      trigger.focus()
      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      const listbox = screen.getByRole('listbox')
      const options = screen.getAllByRole('option')
      expect(options).toHaveLength(3)
      expect(options[1]).toHaveAttribute('aria-selected', 'true')
      // DOM focus stays on the combobox; the active option starts on the selected item
      expect(trigger).toHaveFocus()
      expect(trigger).toHaveAttribute('aria-activedescendant', options[1].id)
      expect(listbox).not.toHaveFocus()
    })

    it('opens the popup with ArrowDown on the closed trigger, keeping focus on the combobox', () => {
      render(<SelectDropdown {...defaultProps} selectedId="2" />)
      const trigger = screen.getByRole('combobox')
      trigger.focus()
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
      fireEvent.keyDown(trigger, { key: 'ArrowDown' })
      const options = screen.getAllByRole('option')
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      expect(trigger).toHaveFocus()
      // the selected option becomes the active descendant
      expect(trigger).toHaveAttribute('aria-activedescendant', options[1].id)
    })

    it('moves the active option with arrows and Home/End, selects with Enter', () => {
      const onSelect = vi.fn()
      render(<SelectDropdown {...defaultProps} onSelect={onSelect} />)
      const trigger = screen.getByRole('combobox')
      trigger.focus()
      fireEvent.click(trigger)
      const options = screen.getAllByRole('option')
      // nothing selected -> first option active; focus stays on the combobox
      expect(trigger).toHaveFocus()
      expect(trigger).toHaveAttribute('aria-activedescendant', options[0].id)
      fireEvent.keyDown(trigger, { key: 'ArrowDown' })
      expect(trigger).toHaveAttribute('aria-activedescendant', options[1].id)
      fireEvent.keyDown(trigger, { key: 'End' })
      expect(trigger).toHaveAttribute('aria-activedescendant', options[2].id)
      fireEvent.keyDown(trigger, { key: 'ArrowUp' })
      expect(trigger).toHaveAttribute('aria-activedescendant', options[1].id)
      fireEvent.keyDown(trigger, { key: 'Home' })
      expect(trigger).toHaveAttribute('aria-activedescendant', options[0].id)
      fireEvent.keyDown(trigger, { key: 'ArrowDown' })
      fireEvent.keyDown(trigger, { key: 'Enter' })
      expect(onSelect).toHaveBeenCalledWith('2')
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    })

    it('supports typeahead on the rendered option text', () => {
      render(<SelectDropdown {...defaultProps} />)
      const trigger = screen.getByRole('combobox')
      fireEvent.click(trigger)
      const options = screen.getAllByRole('option')
      fireEvent.keyDown(trigger, { key: 'g' })
      expect(trigger).toHaveAttribute('aria-activedescendant', options[2].id)
      // rapid consecutive keys accumulate into one search string, so reopen for a fresh buffer
      fireEvent.keyDown(trigger, { key: 'Escape' })
      fireEvent.click(screen.getByRole('combobox'))
      const reopenedOptions = screen.getAllByRole('option')
      fireEvent.keyDown(trigger, { key: 'b' })
      expect(trigger).toHaveAttribute('aria-activedescendant', reopenedOptions[1].id)
    })
  })

  describe('remove callback', () => {
    it('renders remove button and calls onRemove', () => {
      const onRemove = vi.fn()
      render(<SelectDropdown {...defaultProps} onRemove={onRemove} removeLabel="Delete" />)
      fireEvent.click(screen.getByRole('combobox'))
      // Find remove buttons by aria-label
      const removeBtns = screen.getAllByLabelText('Delete')
      expect(removeBtns).toHaveLength(3)
      fireEvent.click(removeBtns[0])
      expect(onRemove).toHaveBeenCalledWith('1')
    })
  })
})

describe('SelectDropdown removable rows', () => {
  it('keeps the listbox children valid: Remove is a mouse-only affordance hidden from assistive technology', () => {
    const onRemove = vi.fn()
    render(<SelectDropdown {...defaultProps} selectedId="1" onRemove={onRemove} removeLabel="Remove" />)
    fireEvent.click(screen.getByRole('combobox'))

    expect(screen.queryAllByRole('button', { name: 'Remove' })).toHaveLength(0)
    const removeButtons = screen.getAllByLabelText('Remove')
    expect(removeButtons).toHaveLength(items.length)
    for (const button of removeButtons) {
      expect(button).toHaveAttribute('aria-hidden', 'true')
      expect(button).toHaveAttribute('tabindex', '-1')
      expect(button.closest('[role="option"]')).toBeNull()
    }
    fireEvent.click(removeButtons[0])
    expect(onRemove).toHaveBeenCalledWith('1')
    // The option itself still selects on click.
    fireEvent.click(screen.getByRole('option', { name: 'Beta' }))
    expect(defaultProps.onSelect).toHaveBeenCalledWith('2')
  })

  it('does not take focus from the combobox when Remove is pressed with the mouse', () => {
    render(<SelectDropdown {...defaultProps} onRemove={vi.fn()} removeLabel="Remove" />)
    const trigger = screen.getByRole('combobox')
    fireEvent.click(trigger)
    trigger.focus()
    const notPrevented = fireEvent.mouseDown(screen.getAllByLabelText('Remove')[0])
    expect(notPrevented).toBe(false)
    expect(trigger).toHaveFocus()
  })

  it('removes the active option with Delete or Backspace from the combobox', () => {
    const onRemove = vi.fn()
    render(<SelectDropdown {...defaultProps} onRemove={onRemove} removeLabel="Remove" />)
    const trigger = screen.getByRole('combobox')
    fireEvent.click(trigger)
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    fireEvent.keyDown(trigger, { key: 'Delete' })
    expect(onRemove).toHaveBeenLastCalledWith('2')
    fireEvent.keyDown(trigger, { key: 'Backspace' })
    expect(onRemove).toHaveBeenCalledTimes(2)
  })

  it('does not treat Delete as typeahead or removal when onRemove is absent', () => {
    render(<SelectDropdown {...defaultProps} />)
    const trigger = screen.getByRole('combobox')
    fireEvent.click(trigger)
    const before = trigger.getAttribute('aria-activedescendant')
    fireEvent.keyDown(trigger, { key: 'Delete' })
    expect(trigger.getAttribute('aria-activedescendant')).toBe(before)
  })

  it('keeps the active option when the items array changes while open, and clamps it after a removal', () => {
    const { rerender } = render(<SelectDropdown {...defaultProps} selectedId="1" onRemove={vi.fn()} />)
    const trigger = screen.getByRole('combobox')
    fireEvent.click(trigger)
    fireEvent.keyDown(trigger, { key: 'End' })
    const lastId = screen.getAllByRole('option')[2].id
    expect(trigger).toHaveAttribute('aria-activedescendant', lastId)

    rerender(<SelectDropdown {...defaultProps} items={[...items]} selectedId="1" onRemove={vi.fn()} />)
    expect(trigger).toHaveAttribute('aria-activedescendant', lastId)

    rerender(<SelectDropdown {...defaultProps} items={items.slice(0, 2)} selectedId="1" onRemove={vi.fn()} />)
    expect(trigger).toHaveAttribute('aria-activedescendant', screen.getAllByRole('option')[1].id)
  })
})

describe('SelectDropdown virtualization', () => {
  // jsdom reports zero element sizes; give the virtualizer a real viewport height.
  let sizeSpy: ReturnType<typeof vi.spyOn>
  beforeAll(() => {
    sizeSpy = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(280)
  })
  afterAll(() => {
    sizeSpy.mockRestore()
  })

  it('typeahead matches labels beyond the rendered window and the active row stays mounted', () => {
    const many = Array.from({ length: 100 }, (_, i) => ({ id: `item-${i}`, label: `Model-${i}` }))
    render(
      <SelectDropdown
        {...defaultProps}
        items={many}
        selectedId="item-0"
        virtualize
        itemHeight={36}
        getItemLabel={(item) => item.label}
      />
    )
    const combobox = screen.getByRole('combobox')
    fireEvent.click(combobox)

    // Model 99 is far outside the overscan window; DOM text is unavailable there.
    for (const key of 'model-99') {
      fireEvent.keyDown(combobox, { key })
    }
    const activeId = combobox.getAttribute('aria-activedescendant')
    expect(activeId).toBeTruthy()
    // The published id must keep resolving: the active row is force-mounted.
    const activeRow = document.getElementById(activeId as string)
    expect(activeRow).not.toBeNull()
    expect(activeRow).toHaveTextContent('Model-99')
  })
})
