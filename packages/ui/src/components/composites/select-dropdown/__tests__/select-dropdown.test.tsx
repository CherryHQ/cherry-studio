// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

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
      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      const listbox = screen.getByRole('listbox')
      const options = screen.getAllByRole('option')
      expect(options).toHaveLength(3)
      expect(options[1]).toHaveAttribute('aria-selected', 'true')
      // active option starts on the selected item
      expect(listbox).toHaveAttribute('aria-activedescendant', options[1].id)
    })

    it('moves the active option with arrows and Home/End, selects with Enter', () => {
      const onSelect = vi.fn()
      render(<SelectDropdown {...defaultProps} onSelect={onSelect} />)
      fireEvent.click(screen.getByRole('combobox'))
      const listbox = screen.getByRole('listbox')
      const options = screen.getAllByRole('option')
      // nothing selected -> first option active
      expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)
      fireEvent.keyDown(listbox, { key: 'ArrowDown' })
      expect(listbox).toHaveAttribute('aria-activedescendant', options[1].id)
      fireEvent.keyDown(listbox, { key: 'End' })
      expect(listbox).toHaveAttribute('aria-activedescendant', options[2].id)
      fireEvent.keyDown(listbox, { key: 'ArrowUp' })
      expect(listbox).toHaveAttribute('aria-activedescendant', options[1].id)
      fireEvent.keyDown(listbox, { key: 'Home' })
      expect(listbox).toHaveAttribute('aria-activedescendant', options[0].id)
      fireEvent.keyDown(listbox, { key: 'ArrowDown' })
      fireEvent.keyDown(listbox, { key: 'Enter' })
      expect(onSelect).toHaveBeenCalledWith('2')
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
    })

    it('supports typeahead on the rendered option text', () => {
      render(<SelectDropdown {...defaultProps} />)
      fireEvent.click(screen.getByRole('combobox'))
      const listbox = screen.getByRole('listbox')
      const options = screen.getAllByRole('option')
      fireEvent.keyDown(listbox, { key: 'g' })
      expect(listbox).toHaveAttribute('aria-activedescendant', options[2].id)
      // rapid consecutive keys accumulate into one search string, so reopen for a fresh buffer
      fireEvent.keyDown(listbox, { key: 'Escape' })
      fireEvent.click(screen.getByRole('combobox'))
      const reopened = screen.getByRole('listbox')
      const reopenedOptions = screen.getAllByRole('option')
      fireEvent.keyDown(reopened, { key: 'b' })
      expect(reopened).toHaveAttribute('aria-activedescendant', reopenedOptions[1].id)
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
