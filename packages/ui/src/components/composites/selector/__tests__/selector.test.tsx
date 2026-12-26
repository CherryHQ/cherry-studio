// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_SELECTOR_CONTENT_HEIGHT,
  Selector,
  SelectorSearch,
  useSelectorLayout,
  useSelectorOption
} from '../index'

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

function LayoutHeightProbe() {
  const { availableListHeight, portalContainer } = useSelectorLayout()
  return (
    <>
      <div data-testid="available-height">{String(availableListHeight)}</div>
      <div data-testid="has-portal-container">{String(Boolean(portalContainer))}</div>
    </>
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
  vi.useRealTimers()
  vi.restoreAllMocks()
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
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

  it('keeps the outer positioning shell bare and renders FloatingSurface on the inner panel', () => {
    render(
      <Selector.Root open onOpenChange={vi.fn()}>
        <Selector.Trigger>
          <button type="button">Choose</button>
        </Selector.Trigger>
        <Selector.Content>
          <Selector.Body>
            <div>Body</div>
          </Selector.Body>
        </Selector.Content>
      </Selector.Root>
    )

    const content = document.querySelector('[data-selector-content="true"]')
    const panel = document.querySelector('[data-selector-panel="true"]')

    expect(content).not.toBeNull()
    expect(panel).not.toBeNull()
    expect(content).not.toHaveClass('ring-1', 'ring-border/80', 'bg-popover', 'shadow-lg', 'dark:shadow-2xl')
    expect(panel).toHaveAttribute('data-slot', 'floating-surface')
    expect(panel).toHaveClass('rounded-lg', 'ring-1', 'ring-border/80', 'bg-popover')
  })

  it('keeps a lazy-kept selector mounted during exit, preserves input state on reopen, and does not hide if reopened early', async () => {
    vi.useFakeTimers()
    const view = (open: boolean) => (
      <Selector.Root open={open} onOpenChange={vi.fn()}>
        <Selector.Trigger>
          <button type="button">Choose</button>
        </Selector.Trigger>
        <Selector.Content mountStrategy="lazy-keep">
          <Selector.Body>
            <input aria-label="Selector draft" />
          </Selector.Body>
        </Selector.Content>
      </Selector.Root>
    )

    const { rerender } = render(view(false))
    expect(screen.queryByRole('textbox', { name: 'Selector draft' })).not.toBeInTheDocument()

    rerender(view(true))
    const input = screen.getByRole('textbox', { name: 'Selector draft' })
    fireEvent.change(input, { target: { value: 'Keep this' } })
    const content = screen.getByRole('dialog')

    rerender(view(false))
    expect(content).toHaveAttribute('data-state', 'closed')
    expect(content).toBeVisible()
    expect(content).toHaveAttribute('inert')

    await act(() => vi.advanceTimersByTime(119))
    expect(content).toBeVisible()
    await act(() => vi.advanceTimersByTime(1))
    expect(content).not.toBeVisible()

    // Reopen retains input value and removes inert
    rerender(view(true))
    expect(screen.getByRole('textbox', { name: 'Selector draft' })).toHaveValue('Keep this')
    expect(content).toBeVisible()
    expect(content).not.toHaveAttribute('inert')

    // Reopening mid-exit cancels hiding
    rerender(view(false))
    await act(() => vi.advanceTimersByTime(60))
    rerender(view(true))
    await act(() => vi.advanceTimersByTime(120))
    expect(content).toBeVisible()
    expect(content).toHaveAttribute('data-state', 'open')
  })

  it('subtracts registered chrome heights (search, filter, multi-select, footer) in useSelectorLayout()', async () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = originalGetComputedStyle(element)
      const isContent = element instanceof HTMLElement && element.getAttribute('data-selector-content') === 'true'
      const isPanel = element instanceof HTMLElement && element.getAttribute('data-selector-panel') === 'true'
      if (!isContent && !isPanel) return style

      if (isContent) {
        Object.defineProperties(style, {
          paddingTop: { configurable: true, value: '0px' },
          paddingBottom: { configurable: true, value: '0px' }
        })
      }
      if (isPanel) {
        Object.defineProperties(style, {
          paddingTop: { configurable: true, value: '4px' },
          paddingBottom: { configurable: true, value: '4px' }
        })
      }
      vi.spyOn(style, 'getPropertyValue').mockImplementation((property: string) =>
        property === '--radix-popover-content-available-height'
          ? '200px'
          : CSSStyleDeclaration.prototype.getPropertyValue.call(style, property)
      )
      return style
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const isChrome = this.hasAttribute('data-selector-chrome')
      return {
        x: 0,
        y: 0,
        width: 320,
        height: isChrome ? 20 : 0,
        top: 0,
        right: 320,
        bottom: isChrome ? 20 : 0,
        left: 0,
        toJSON: () => {}
      }
    })

    function Harness({ showFilter }: { showFilter: boolean }) {
      return (
        <Selector.Root open onOpenChange={vi.fn()}>
          <Selector.Trigger>
            <button type="button">Open</button>
          </Selector.Trigger>
          <Selector.Content contentHeight={DEFAULT_SELECTOR_CONTENT_HEIGHT}>
            <Selector.Search value="" onChange={vi.fn()} placeholder="Search" />
            {showFilter ? (
              <Selector.Filter>
                <span>Tag</span>
              </Selector.Filter>
            ) : null}
            <Selector.MultiSelectBar label="Multi" checked={false} onCheckedChange={vi.fn()} />
            <Selector.Body>
              <LayoutHeightProbe />
            </Selector.Body>
            <Selector.Footer className="p-1">
              <Selector.Action onClick={vi.fn()}>Create</Selector.Action>
            </Selector.Footer>
          </Selector.Content>
        </Selector.Root>
      )
    }

    const { rerender } = render(<Harness showFilter />)
    // 200 (popover available) - 8 (panel padding) - 4 * 20 (search + filter + multi-select + footer) = 112
    await waitFor(() => expect(screen.getByTestId('available-height')).toHaveTextContent('112'))

    // Unmounting Filter dynamically updates availableListHeight to 132
    rerender(<Harness showFilter={false} />)
    await waitFor(() => expect(screen.getByTestId('available-height')).toHaveTextContent('132'))
  })

  it('supports explicit DialogRoot and DialogContent variant with sr-only title, search autofocus, and portalContainer', () => {
    render(
      <Selector.DialogRoot open onOpenChange={vi.fn()}>
        <Selector.Trigger>
          <button type="button">Open dialog</button>
        </Selector.Trigger>
        <Selector.DialogContent label="Select model" width={560} contentHeight={560}>
          <Selector.Search value="" onChange={vi.fn()} placeholder="Search models" />
          <Selector.Body>
            <LayoutHeightProbe />
          </Selector.Body>
        </Selector.DialogContent>
      </Selector.DialogRoot>
    )

    expect(screen.getByRole('dialog', { name: 'Select model' })).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByPlaceholderText('Search models'))
    expect(screen.getByTestId('has-portal-container')).toHaveTextContent('true')
  })

  it('respects autoFocus={false} on Selector.Search', () => {
    render(
      <Selector.Root open onOpenChange={vi.fn()}>
        <Selector.Trigger>
          <button type="button">Open</button>
        </Selector.Trigger>
        <Selector.Content>
          <Selector.Search value="" onChange={vi.fn()} placeholder="Search" autoFocus={false} />
          <Selector.Body>
            <div>Body</div>
          </Selector.Body>
        </Selector.Content>
      </Selector.Root>
    )

    expect(document.activeElement).not.toBe(screen.getByPlaceholderText('Search'))
  })

  it('renders Selector.Action and Selector.SelectableAction with aria-pressed and click handlers', () => {
    const onConfigure = vi.fn()
    const onSelectNone = vi.fn()

    render(
      <Selector.Root open onOpenChange={vi.fn()}>
        <Selector.Trigger>
          <button type="button">Open</button>
        </Selector.Trigger>
        <Selector.Content>
          <Selector.Footer className="p-1">
            <Selector.Action onClick={onConfigure}>Configure</Selector.Action>
            <Selector.SelectableAction selected onClick={onSelectNone}>
              No model
            </Selector.SelectableAction>
          </Selector.Footer>
        </Selector.Content>
      </Selector.Root>
    )

    const configureBtn = screen.getByRole('button', { name: 'Configure' })
    const noneBtn = screen.getByRole('button', { name: 'No model' })
    expect(noneBtn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(configureBtn)
    fireEvent.click(noneBtn)
    expect(onConfigure).toHaveBeenCalledOnce()
    expect(onSelectNone).toHaveBeenCalledOnce()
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
