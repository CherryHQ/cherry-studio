// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ConfirmDialog } from '@cherrystudio/ui/components/composites/confirm-dialog'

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

const tabDirections = [
  { key: 'Tab', shift: false },
  { key: 'Shift+Tab', shift: true }
]

async function dismissWithTab(user: ReturnType<typeof userEvent.setup>, shift: boolean, trigger: HTMLElement) {
  const listbox = screen.getByRole('listbox')
  await user.tab({ shift })
  const activeAfterTab = document.activeElement?.outerHTML.split('>')[0]
  const focusMessage = `Active element immediately after Tab: ${activeAfterTab}>`
  await waitFor(() => {
    expect(listbox, focusMessage).not.toBeInTheDocument()
    expect(trigger, focusMessage).toHaveFocus()
  })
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

  describe('Tab dismissal', () => {
    it.each(tabDirections)('dismisses with $key and continues through the Batch Move dialog', async ({ shift }) => {
      const user = userEvent.setup()
      const onOpenChange = vi.fn()
      const onSelect = vi.fn()
      const { getByText } = render(
        <>
          <button type="button">Work</button>
          <ConfirmDialog
            open
            onOpenChange={onOpenChange}
            title="Move selected conversations"
            description="Choose the target assistant."
            confirmText="Move"
            content={<SelectDropdown {...defaultProps} onSelect={onSelect} placeholder="Choose assistant" />}
          />
        </>
      )
      const background = getByText('Work')
      const dialog = screen.getByRole('dialog', { name: 'Move selected conversations' })
      const trigger = within(dialog).getByRole('button', { name: 'Choose assistant' })
      const cancel = within(dialog).getByRole('button', { name: 'Cancel' })
      const move = within(dialog).getByRole('button', { name: 'Move' })

      trigger.focus()
      await user.keyboard('{ArrowDown}')
      const option = within(dialog).getByRole('option', { name: 'Alpha' })
      await waitFor(() => expect(option).toHaveFocus())

      const focusTargets: Element[] = []
      const focusTrace = new AbortController()
      document.addEventListener(
        'focusin',
        () => {
          if (document.activeElement) focusTargets.push(document.activeElement)
        },
        { capture: true, signal: focusTrace.signal }
      )
      try {
        await dismissWithTab(user, shift, trigger)
        for (const target of shift ? [move, cancel] : [cancel, move, trigger]) {
          await user.tab({ shift })
          expect(document.activeElement).toBe(target)
        }
        expect(dialog).toBeVisible()
        expect(onOpenChange).not.toHaveBeenCalled()
        expect(onSelect).not.toHaveBeenCalled()
        expect(focusTargets).not.toContain(background)
        expect(
          focusTargets.filter((target) => !dialog.contains(target) || target.hasAttribute('data-radix-focus-guard'))
        ).toEqual([])
      } finally {
        focusTrace.abort()
      }
    })

    it.each(tabDirections)('dismisses with $key and continues to the adjacent standalone button', async ({ shift }) => {
      const user = userEvent.setup()
      const onSelect = vi.fn()
      const onRemove = vi.fn()
      render(
        <>
          <button type="button">Before</button>
          <SelectDropdown
            {...defaultProps}
            selectedId="2"
            onSelect={onSelect}
            onRemove={onRemove}
            removeLabel="Remove"
          />
          <button type="button">After</button>
        </>
      )
      const trigger = screen.getByRole('button', { name: 'Beta' })
      const neighbor = screen.getByRole('button', { name: shift ? 'Before' : 'After' })

      trigger.focus()
      await user.keyboard('{ArrowDown}')
      await waitFor(() => expect(screen.getByRole('option', { name: 'Beta' })).toHaveFocus())
      await user.keyboard('{ArrowDown}')
      expect(screen.getByRole('option', { name: 'Gamma' })).toHaveFocus()

      await dismissWithTab(user, shift, trigger)
      expect(onSelect).not.toHaveBeenCalled()
      expect(onRemove).not.toHaveBeenCalled()
      await user.tab({ shift })
      expect(document.activeElement).toBe(neighbor)
    })

    it.each(tabDirections)('dismisses the empty list with $key from the popup surface', async ({ shift }) => {
      const user = userEvent.setup()
      render(<SelectDropdown {...defaultProps} items={[]} emptyText="Nothing here" placeholder="Choose assistant" />)
      const trigger = screen.getByRole('button', { name: 'Choose assistant' })

      trigger.focus()
      await user.keyboard('{ArrowDown}')
      const popup = screen.getByRole('dialog')
      expect(within(popup).getByText('Nothing here')).toBeVisible()
      await waitFor(() => expect(popup).toHaveFocus())

      await dismissWithTab(user, shift, trigger)
    })
  })
})
