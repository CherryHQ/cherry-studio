// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, configure, fireEvent, getConfig, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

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
      fireEvent.click(screen.getByRole('button'))
      // All items should be visible
      expect(screen.getByText('Alpha')).toBeInTheDocument()
      expect(screen.getByText('Beta')).toBeInTheDocument()
      expect(screen.getByText('Gamma')).toBeInTheDocument()
    })

    it('calls onSelect when an item is clicked', () => {
      const onSelect = vi.fn()
      render(<SelectDropdown {...defaultProps} onSelect={onSelect} />)
      fireEvent.click(screen.getByRole('button'))
      fireEvent.click(screen.getByText('Alpha'))
      expect(onSelect).toHaveBeenCalledWith('1')
    })

    it('handles wheel scrolling for non-virtualized lists rendered inside modal dialogs', () => {
      render(<SelectDropdown {...defaultProps} />)
      fireEvent.click(screen.getByRole('button'))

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
      fireEvent.click(screen.getByRole('button'))
      expect(screen.getByText('Nothing here')).toBeInTheDocument()
    })
  })

  describe('remove callback', () => {
    it('renders remove button and calls onRemove', () => {
      const onRemove = vi.fn()
      render(<SelectDropdown {...defaultProps} onRemove={onRemove} removeLabel="Delete" />)
      fireEvent.click(screen.getByRole('button'))
      // Find remove buttons by aria-label
      const removeBtns = screen.getAllByLabelText('Delete')
      expect(removeBtns).toHaveLength(3)
      fireEvent.click(removeBtns[0])
      expect(onRemove).toHaveBeenCalledWith('1')
    })
  })

  describe('keyboard navigation', () => {
    it('opens with ArrowDown on the trigger and focuses the selected option', async () => {
      const user = userEvent.setup()
      render(<SelectDropdown {...defaultProps} selectedId="2" />)
      screen.getByRole('button').focus()
      await user.keyboard('{ArrowDown}')
      await waitFor(() => expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus())
      expect(screen.getByRole('listbox')).toBeInTheDocument()
    })

    it('moves with arrow keys, Home and End and selects with Enter', async () => {
      const user = userEvent.setup()
      const onSelect = vi.fn()
      render(<SelectDropdown {...defaultProps} onSelect={onSelect} />)
      screen.getByRole('button').focus()
      await user.keyboard('{ArrowDown}')
      await waitFor(() => expect(screen.getByRole('option', { name: 'Alpha' })).toHaveFocus())
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
      await user.keyboard('{End}')
      expect(screen.getByRole('option', { name: 'Gamma' })).toHaveFocus()
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('option', { name: 'Gamma' })).toHaveFocus()
      await user.keyboard('{Home}')
      expect(screen.getByRole('option', { name: 'Alpha' })).toHaveFocus()
      await user.keyboard('{ArrowDown}{Enter}')
      expect(onSelect).toHaveBeenCalledWith('2')
    })

    it('skips the remove buttons while moving between options', async () => {
      const user = userEvent.setup()
      render(<SelectDropdown {...defaultProps} onRemove={vi.fn()} removeLabel="Remove" />)
      screen.getByRole('button').focus()
      await user.keyboard('{ArrowDown}')
      await waitFor(() => expect(screen.getByRole('option', { name: 'Alpha' })).toHaveFocus())
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
    })

    it('names the listbox and removes the focused option with Delete', async () => {
      const user = userEvent.setup()
      const onRemove = vi.fn()
      render(<SelectDropdown {...defaultProps} onRemove={onRemove} removeLabel="Remove" listboxLabel="Pick one" />)
      screen.getByRole('button').focus()
      await user.keyboard('{ArrowDown}')
      expect(await screen.findByRole('listbox', { name: 'Pick one' })).toBeInTheDocument()
      await waitFor(() => expect(screen.getByRole('option', { name: 'Alpha' })).toHaveFocus())
      await user.keyboard('{ArrowDown}{Delete}')
      expect(onRemove).toHaveBeenCalledWith('2')
      for (const btn of screen.getAllByRole('button', { name: 'Remove' })) expect(btn).toHaveAttribute('tabindex', '-1')
    })

    it('focuses the first option when the rows mount after the popup (virtualized lists)', async () => {
      const user = userEvent.setup()
      const Late = () => {
        const [ready, setReady] = useState(false)
        useEffect(() => {
          const t = setTimeout(() => setReady(true), 20)
          return () => clearTimeout(t)
        }, [])
        return <SelectDropdown {...defaultProps} items={ready ? items : []} emptyText={undefined} />
      }
      render(<Late />)
      screen.getByRole('button').focus()
      await user.keyboard('{ArrowDown}')
      await waitFor(() => expect(screen.getByRole('option', { name: 'Alpha' })).toHaveFocus())
    })
  })

  describe('focus restoration', () => {
    const { asyncWrapper } = getConfig()

    beforeEach(() => {
      // The default wrapper drains pending timers before returning from each user event.
      configure({ asyncWrapper: async (callback) => callback() })
    })

    afterEach(() => configure({ asyncWrapper }))

    it('focuses the selection on three quick keyboard reopens during the exit animation', async () => {
      const getComputedStyle = window.getComputedStyle
      const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudoElement) => {
        const styles = getComputedStyle(element, pseudoElement)
        if (element.getAttribute('data-slot') !== 'popover-content') return styles
        return new Proxy(styles, {
          get(target, property, receiver) {
            if (property === 'animationName') {
              return element.getAttribute('data-state') === 'closed' ? 'exit' : 'enter'
            }
            return Reflect.get(target, property, receiver)
          }
        })
      })

      try {
        const user = userEvent.setup({ delay: null })
        render(<SelectDropdown {...defaultProps} selectedId="3" />)
        const trigger = screen.getByRole('button')
        trigger.focus()

        await user.keyboard(' ')
        const firstListbox = screen.getByRole('listbox')

        for (let pass = 0; pass < 3; pass++) {
          if (pass > 0) await user.keyboard(' ')
          expect(screen.getByRole('option', { name: 'Gamma' })).toHaveFocus()

          await user.keyboard('{Escape}')
          expect(trigger).toHaveAttribute('aria-expanded', 'false')
          expect(firstListbox).toBeInTheDocument()
          expect(firstListbox.closest('[data-slot="popover-content"]')).toHaveAttribute('data-state', 'closed')
          expect(trigger).toHaveFocus()

          await user.keyboard('{Enter}')
          expect(trigger).toHaveAttribute('aria-expanded', 'true')
          expect(screen.getByRole('listbox')).toBe(firstListbox)
          expect(screen.getByRole('option', { name: 'Gamma' })).toHaveFocus()

          await user.keyboard('{ArrowUp}')
          expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
          await user.keyboard('{Escape}')
          expect(trigger).toHaveFocus()
        }
      } finally {
        styleSpy.mockRestore()
      }
    })

    it('keeps the selection focused after deferred close autofocus runs following a fresh reopen', async () => {
      const user = userEvent.setup({ delay: null })
      render(<SelectDropdown {...defaultProps} selectedId="3" />)
      const trigger = screen.getByRole('button')
      trigger.focus()
      await user.keyboard(' ')
      const firstListbox = screen.getByRole('listbox')
      expect(screen.getByRole('option', { name: 'Gamma' })).toHaveFocus()

      fireEvent.keyDown(screen.getByRole('option', { name: 'Gamma' }), { key: 'Escape' })
      expect(firstListbox).not.toBeInTheDocument()
      fireEvent.click(trigger)
      expect(screen.getByRole('listbox')).not.toBe(firstListbox)

      await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
      expect(screen.getByRole('option', { name: 'Gamma' })).toHaveFocus()
      await user.keyboard('{ArrowUp}')
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
    })

    it('keeps keyboard focus on the navigated option when the open list rerenders', async () => {
      const user = userEvent.setup()
      const { rerender } = render(<SelectDropdown {...defaultProps} selectedId="1" />)
      screen.getByRole('button').focus()
      await user.keyboard(' ')
      expect(screen.getByRole('option', { name: 'Alpha' })).toHaveFocus()
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()

      rerender(<SelectDropdown {...defaultProps} items={[...items]} selectedId="1" />)
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
    })

    it('returns focus to the trigger synchronously on Escape with a populated or empty list', async () => {
      const user = userEvent.setup({ delay: null })
      const { unmount } = render(<SelectDropdown {...defaultProps} selectedId="2" />)
      const populatedTrigger = screen.getByRole('button')
      populatedTrigger.focus()
      await user.keyboard(' ')
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
      await user.keyboard('{Escape}')
      expect(populatedTrigger).toHaveAttribute('aria-expanded', 'false')
      expect.soft(populatedTrigger).toHaveFocus()
      unmount()

      render(<SelectDropdown {...defaultProps} items={[]} emptyText="Nothing here" />)
      const emptyTrigger = screen.getByRole('button')
      emptyTrigger.focus()
      await user.keyboard(' ')
      expect(screen.getByText('Nothing here')).toBeInTheDocument()
      await user.keyboard('{Escape}')
      expect(emptyTrigger).toHaveAttribute('aria-expanded', 'false')
      expect(emptyTrigger).toHaveFocus()
    })

    it('returns focus on Enter, Space, and click selection and supports immediate keyboard reopen', async () => {
      const user = userEvent.setup({ delay: null })
      function StatefulSelectDropdown() {
        const [selectedId, setSelectedId] = useState<string | null>('1')
        return <SelectDropdown {...defaultProps} selectedId={selectedId} onSelect={setSelectedId} />
      }

      render(<StatefulSelectDropdown />)
      const trigger = screen.getByRole('button', { name: 'Alpha' })
      trigger.focus()
      await user.keyboard(' {ArrowDown}{Enter}')
      expect(trigger).toHaveTextContent('Beta')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveFocus()

      await user.keyboard('{Enter}')
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
      await user.keyboard('{ArrowDown} ')
      expect(trigger).toHaveTextContent('Gamma')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveFocus()

      await user.keyboard(' ')
      expect(screen.getByRole('option', { name: 'Gamma' })).toHaveFocus()
      await user.click(screen.getByRole('option', { name: 'Alpha' }))
      expect(trigger).toHaveTextContent('Alpha')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveFocus()
    })

    it('does not pull focus back to the trigger on outside click or non-primary pointerdown', async () => {
      const user = userEvent.setup()
      render(
        <>
          <button type="button">Outside</button>
          <SelectDropdown {...defaultProps} selectedId="2" />
        </>
      )
      const outsideButton = screen.getByRole('button', { name: 'Outside' })
      const trigger = screen.getByRole('button', { name: 'Beta' })
      trigger.focus()
      await user.keyboard(' ')
      await user.click(outsideButton)
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(outsideButton).toHaveFocus()

      trigger.focus()
      await user.keyboard(' ')
      expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus()
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
      vi.stubGlobal('PointerEvent', MouseEvent)
      try {
        fireEvent.pointerDown(outsideButton, { button: 2 })
      } finally {
        vi.unstubAllGlobals()
      }
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).not.toHaveFocus()
    })
  })
})
