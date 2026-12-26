// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { Selector, SelectorSearch, useSelectorOption } from '../index'

interface DemoItem {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
}

const ITEMS: DemoItem[] = [
  { id: '1', label: 'Alpha' },
  { id: '2', label: 'Beta' },
  { id: '3', label: 'Gamma', disabled: true },
  { id: '4', label: 'Delta' }
]

function DemoRow({ label }: { readonly label: string }) {
  const { isSelected, isActive, disabled, select } = useSelectorOption()
  return (
    <button
      type="button"
      data-selected={isSelected || undefined}
      data-active={isActive || undefined}
      disabled={disabled}
      onClick={select}>
      {label}
    </button>
  )
}

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  HTMLElement.prototype.scrollIntoView = () => {}
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('Selector compound component', () => {
  it('composes search, non-virtualized list, option context, and footer with keyboard navigation and IME guard', () => {
    const onValueChange = vi.fn()
    function Harness() {
      const [query, setQuery] = useState('')
      const filtered = ITEMS.filter((item) => item.label.toLowerCase().includes(query.toLowerCase()))
      return (
        <Selector.Root value="1" onValueChange={onValueChange}>
          <Selector.Trigger>
            <button type="button">Open</button>
          </Selector.Trigger>
          <Selector.Content>
            <Selector.Search value={query} onChange={setQuery} placeholder="Search items" />
            <Selector.List items={filtered}>
              {filtered.map((item, index) => (
                <Selector.Option key={item.id} value={item.id} index={index} disabled={item.disabled}>
                  <DemoRow label={item.label} />
                </Selector.Option>
              ))}
            </Selector.List>
            <Selector.Footer>
              <div data-testid="footer-slot">Footer</div>
            </Selector.Footer>
          </Selector.Content>
        </Selector.Root>
      )
    }

    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))

    const input = screen.getByPlaceholderText<HTMLInputElement>('Search items')
    expect(document.activeElement).toBe(input)
    expect(screen.getByTestId('footer-slot')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveAttribute('data-selected', 'true')

    // ArrowDown -> Beta -> skips disabled Gamma -> Delta
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByRole('button', { name: 'Delta' })).toHaveAttribute('data-active', 'true')

    // Enter during IME composition must not commit
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(onValueChange).not.toHaveBeenCalled()

    // Enter after composition commits and closes
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onValueChange).toHaveBeenCalledWith('4')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })

  it('supports Selector.VirtualList with virtualization, onReachEnd, and tail slot', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(160)
    const onReachEnd = vi.fn()
    const onValueChange = vi.fn()
    const many: DemoItem[] = Array.from({ length: 80 }, (_, i) => ({ id: `item-${i}`, label: `Item ${i}` }))

    render(
      <Selector.Root value={null} onValueChange={onValueChange}>
        <Selector.Trigger>
          <button type="button">Open</button>
        </Selector.Trigger>
        <Selector.Content>
          <Selector.VirtualList
            items={many}
            itemHeight={32}
            overscan={2}
            maxHeight={160}
            onReachEnd={onReachEnd}
            tail={<div data-testid="tail">More</div>}>
            {(item, index) => (
              <Selector.Option value={item.id} index={index}>
                <DemoRow label={item.label} />
              </Selector.Option>
            )}
          </Selector.VirtualList>
        </Selector.Content>
      </Selector.Root>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByRole('button', { name: 'Item 0' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Item 79' })).not.toBeInTheDocument()
    expect(screen.getByTestId('tail')).toBeInTheDocument()

    const listbox = screen.getByRole('listbox')
    fireEvent.scroll(listbox, { target: { scrollTop: 80 * 32 } })
    await waitFor(() => expect(onReachEnd).toHaveBeenCalled())
    fireEvent.click(await screen.findByRole('button', { name: 'Item 79' }))
    expect(onValueChange).toHaveBeenCalledWith('item-79')
  })

  it('does not commit an option when Enter is pressed on the Clear button and returns focus to search after clearing', () => {
    const onValueChange = vi.fn()
    function Harness() {
      const [query, setQuery] = useState('')
      const filtered = ITEMS.filter((item) => item.label.toLowerCase().includes(query.toLowerCase()))
      return (
        <Selector.Root value="1" onValueChange={onValueChange}>
          <Selector.Trigger>
            <button type="button">Open</button>
          </Selector.Trigger>
          <Selector.Content>
            <Selector.Search value={query} onChange={setQuery} placeholder="Search items" clearLabel="Clear search" />
            <Selector.List items={filtered}>
              {filtered.map((item, index) => (
                <Selector.Option key={item.id} value={item.id} index={index} disabled={item.disabled}>
                  <DemoRow label={item.label} />
                </Selector.Option>
              ))}
            </Selector.List>
          </Selector.Content>
        </Selector.Root>
      )
    }

    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Open' }))
    const input = screen.getByPlaceholderText<HTMLInputElement>('Search items')
    fireEvent.change(input, { target: { value: 'Beta' } })

    const clearButton = screen.getByRole('button', { name: 'Clear search' })
    clearButton.focus()
    expect(document.activeElement).toBe(clearButton)

    // KeyDown Enter on Clear must not be prevented or commit the highlighted option.
    const enterEvent = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    clearButton.dispatchEvent(enterEvent)
    expect(enterEvent.defaultPrevented).toBe(false)
    expect(onValueChange).not.toHaveBeenCalled()
    expect(screen.getByRole('listbox')).toBeInTheDocument()

    // Activating Clear empties the search and restores keyboard focus to the input.
    fireEvent.click(clearButton)
    expect(input).toHaveValue('')
    expect(document.activeElement).toBe(input)
  })

  it('renders SelectorSearch standalone with clear button and trailing children', () => {
    const onChange = vi.fn()
    render(
      <SelectorSearch value="abc" onChange={onChange} placeholder="Search models" clearLabel="Clear search">
        <button type="button">Filter</button>
      </SelectorSearch>
    )
    const input = screen.getByPlaceholderText('Search models')
    expect(input).toHaveValue('abc')
    expect(screen.getByRole('button', { name: 'Filter' })).toBeInTheDocument()
    const clearButton = screen.getByRole('button', { name: 'Clear search' })
    clearButton.focus()
    fireEvent.click(clearButton)
    expect(onChange).toHaveBeenCalledWith('')
    expect(document.activeElement).toBe(input)
  })
})
