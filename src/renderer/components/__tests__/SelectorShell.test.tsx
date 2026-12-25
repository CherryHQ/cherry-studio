import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, RefObject } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

const { interactOutsideHandlers, openAutoFocusEvents, popoverContentProps, portalContainerMock } = vi.hoisted(() => ({
  interactOutsideHandlers: [] as Array<(event: unknown) => void>,
  openAutoFocusEvents: [] as Array<{
    preventDefault: ReturnType<typeof vi.fn<(...args: any[]) => any>>
    defaultPrevented: boolean
  }>,
  popoverContentProps: [] as Array<{
    align?: string
    side?: string
    sideOffset?: number
    collisionPadding?: number
    portalContainer?: unknown
  }>,
  portalContainerMock: {
    current: null as HTMLElement | null
  }
}))

const originalResizeObserver = globalThis.ResizeObserver

vi.mock('@cherrystudio/ui', () => ({
  Button: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: string; size?: string }) => {
    const { variant, size, type = 'button', ...buttonProps } = props

    return (
      <button type={type} data-variant={variant} {...buttonProps}>
        {children}
      </button>
    )
  },
  FloatingSurface: ({ children, ref, ...props }: React.ComponentProps<'div'>) => (
    <div ref={ref} data-slot="floating-surface" {...props}>
      {children}
    </div>
  ),
  Input: ({ ref, ...props }: InputHTMLAttributes<HTMLInputElement> & { ref?: RefObject<HTMLInputElement | null> }) => (
    <input ref={ref} {...props} />
  ),
  PortalContainerProvider: ({ children, container }: { children: ReactNode; container: HTMLElement | null }) => {
    portalContainerMock.current = container
    return <>{children}</>
  },
  Popover: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PopoverContent: ({
    children,
    onOpenAutoFocus,
    align,
    side,
    sideOffset,
    collisionPadding,
    portalContainer,
    forceMount,
    surface,
    onInteractOutside,
    ...props
  }: {
    children: ReactNode
    onOpenAutoFocus?: (event: { preventDefault: () => void; defaultPrevented: boolean }) => void
    align?: string
    side?: string
    sideOffset?: number
    collisionPadding?: number
    portalContainer?: unknown
    forceMount?: unknown
    surface?: string
    onInteractOutside?: (event: unknown) => void
  }) => {
    popoverContentProps.push({ align, side, sideOffset, collisionPadding, portalContainer })
    if (onInteractOutside) interactOutsideHandlers.push(onInteractOutside)
    const event = {
      preventDefault: vi.fn(() => {
        event.defaultPrevented = true
      }),
      defaultPrevented: false
    }
    openAutoFocusEvents.push(event)
    onOpenAutoFocus?.(event)
    return <div {...props}>{children}</div>
  },
  PopoverTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectorSearch: ({
    ref,
    inputRef,
    value,
    onChange,
    placeholder,
    clearLabel = 'Clear',
    ariaControls,
    activeDescendant,
    dataTestId,
    autoFocus,
    spellCheck,
    onKeyDown,
    children,
    ...rest
  }: {
    ref?: RefObject<HTMLDivElement | null> | ((el: HTMLDivElement | null) => void)
    inputRef?: RefObject<HTMLInputElement | null> | ((el: HTMLInputElement | null) => void)
    value: string
    onChange: (value: string) => void
    placeholder?: string
    clearLabel?: string
    ariaControls?: string
    activeDescendant?: string
    dataTestId?: string
    autoFocus?: boolean
    spellCheck?: boolean
    onKeyDown?: InputHTMLAttributes<HTMLInputElement>['onKeyDown']
    children?: ReactNode
  }) => (
    <div ref={ref} {...rest}>
      <input
        ref={inputRef}
        value={value}
        autoFocus={autoFocus}
        spellCheck={spellCheck}
        placeholder={placeholder}
        aria-controls={ariaControls}
        aria-activedescendant={activeDescendant}
        data-testid={dataTestId}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
      />
      {value ? (
        <button type="button" aria-label={clearLabel} onClick={() => onChange('')}>
          x
        </button>
      ) : null}
      {children}
    </div>
  ),
  Switch: () => <button type="button" role="switch" />,
  Tooltip: ({ children, content, delay }: { children: ReactNode; content: ReactNode; delay?: number }) => (
    <div data-testid="tooltip" data-content={String(content)} data-delay={delay}>
      {children}
    </div>
  ),
  usePortalContainer: () => portalContainerMock.current
}))

vi.mock('@cherrystudio/ui/lib/utils', () => ({
  cn: (...classes: Array<string | false | null | undefined>) => classes.filter(Boolean).join(' ')
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (key === 'common.clear' ? 'Clear' : key)
  })
}))

import { DEFAULT_SELECTOR_CONTENT_HEIGHT, SelectorShell } from '../SelectorShell'

describe('SelectorShell', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    globalThis.ResizeObserver = originalResizeObserver
    openAutoFocusEvents.length = 0
    popoverContentProps.length = 0
    portalContainerMock.current = null
  })

  it('uses contentHeight when measuring available list height', async () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = originalGetComputedStyle(element)
      const isContent = element instanceof HTMLElement && element.getAttribute('data-selector-shell-content') === 'true'
      const isPanel = element instanceof HTMLElement && element.getAttribute('data-selector-shell-panel') === 'true'
      if (!isContent && !isPanel) return style

      if (isContent) {
        Object.defineProperties(style, {
          height: { configurable: true, value: `${DEFAULT_SELECTOR_CONTENT_HEIGHT}px` },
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
          ? '500px'
          : CSSStyleDeclaration.prototype.getPropertyValue.call(style, property)
      )
      return style
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const isChrome = this.hasAttribute('data-selector-shell-chrome')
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

    render(
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open
        onOpenChange={vi.fn()}
        contentHeight={DEFAULT_SELECTOR_CONTENT_HEIGHT}
        search={{ value: '', onChange: vi.fn(), placeholder: 'Search' }}>
        {({ availableListHeight }) => <div data-testid="available-height">{availableListHeight}</div>}
      </SelectorShell>
    )

    await waitFor(() =>
      expect(screen.getByTestId('available-height')).toHaveTextContent(String(DEFAULT_SELECTOR_CONTENT_HEIGHT - 28))
    )
  })

  it('subtracts selector chrome from available list height', async () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = originalGetComputedStyle(element)
      const isContent = element instanceof HTMLElement && element.getAttribute('data-selector-shell-content') === 'true'
      const isPanel = element instanceof HTMLElement && element.getAttribute('data-selector-shell-panel') === 'true'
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
      const isChrome = this.hasAttribute('data-selector-shell-chrome')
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

    render(
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open
        onOpenChange={vi.fn()}
        search={{ value: '', onChange: vi.fn(), placeholder: 'Search' }}
        filterContent={<span>Filter</span>}
        multiSelect={{ label: 'Multi', checked: false, onCheckedChange: vi.fn() }}
        bottomAction={{ label: 'Create', onClick: vi.fn() }}>
        {({ availableListHeight }) => <div data-testid="available-height">{availableListHeight}</div>}
      </SelectorShell>
    )

    await waitFor(() => expect(screen.getByTestId('available-height')).toHaveTextContent('112'))
  })

  it('renders selectable bottom actions with selected state and native keyboard behavior', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()

    render(
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open
        onOpenChange={vi.fn()}
        bottomAction={[
          { label: 'Configure', onClick: vi.fn() },
          { type: 'selectable', label: 'No model', selected: true, onClick: onSelect }
        ]}>
        <div />
      </SelectorShell>
    )

    const configureAction = screen.getByRole('button', { name: 'Configure' })
    const noneOption = screen.getByRole('button', { name: 'No model' })
    expect(noneOption).toHaveAttribute('aria-pressed', 'true')

    configureAction.focus()
    await user.tab()
    expect(noneOption).toHaveFocus()
    await user.keyboard('{Enter}')

    expect(onSelect).toHaveBeenCalledOnce()
  })

  it('can render multi-select as a search badge', () => {
    const onCheckedChange = vi.fn()

    render(
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open
        onOpenChange={vi.fn()}
        search={{ value: '', onChange: vi.fn(), placeholder: 'Search' }}
        multiSelect={{
          label: 'Multi',
          ariaLabel: 'Multi model',
          tooltip: 'Multi-model simultaneous responses',
          checked: false,
          placement: 'search-badge',
          dataTestId: 'multi-badge',
          rowTestId: 'multi-row',
          onCheckedChange
        }}>
        <div />
      </SelectorShell>
    )

    expect(screen.queryByTestId('multi-row')).not.toBeInTheDocument()
    expect(screen.getByTestId('multi-badge')).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByTestId('multi-badge')).toHaveAttribute('aria-label', 'Multi model')
    expect(screen.getByTestId('multi-badge')).toHaveTextContent('Multi')

    screen.getByTestId('multi-badge').click()

    expect(onCheckedChange).toHaveBeenCalledWith(true)
  })

  it('shows a clear button when search has text', () => {
    const onChange = vi.fn()

    render(
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open
        onOpenChange={vi.fn()}
        search={{ value: 'qwen', onChange, placeholder: 'Search' }}>
        <div />
      </SelectorShell>
    )

    const clearButton = screen.getByRole('button', { name: 'Clear' })

    clearButton.click()

    expect(onChange).toHaveBeenCalledWith('')
    expect(screen.getByRole('textbox')).toHaveFocus()
  })

  it('uses maxContentHeight as the popover cap before measuring list height', async () => {
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = originalGetComputedStyle(element)
      const isContent = element instanceof HTMLElement && element.getAttribute('data-selector-shell-content') === 'true'
      const isPanel = element instanceof HTMLElement && element.getAttribute('data-selector-shell-panel') === 'true'
      if (!isContent && !isPanel) return style

      if (isContent) {
        Object.defineProperties(style, {
          maxHeight: { configurable: true, value: '160px' },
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
          ? '500px'
          : CSSStyleDeclaration.prototype.getPropertyValue.call(style, property)
      )
      return style
    })
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const isChrome = this.hasAttribute('data-selector-shell-chrome')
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

    render(
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open
        onOpenChange={vi.fn()}
        maxContentHeight={160}
        search={{ value: '', onChange: vi.fn(), placeholder: 'Search' }}>
        {({ availableListHeight }) => <div data-testid="available-height">{availableListHeight}</div>}
      </SelectorShell>
    )

    await waitFor(() => expect(screen.getByTestId('available-height')).toHaveTextContent('132'))
  })

  it('does not force focus into search when search autoFocus is false', () => {
    const focusSpy = vi.spyOn(HTMLInputElement.prototype, 'focus')

    render(
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open
        onOpenChange={vi.fn()}
        search={{
          value: '',
          onChange: vi.fn(),
          placeholder: 'Search',
          autoFocus: false
        }}>
        <div />
      </SelectorShell>
    )

    expect(screen.getByPlaceholderText('Search')).toBeVisible()
    expect(openAutoFocusEvents.every((event) => !event.defaultPrevented)).toBe(true)
    expect(focusSpy).not.toHaveBeenCalled()
  })

  it('does not build lazy-kept content before the first open', () => {
    const renderContent = vi.fn(() => <div data-testid="lazy-body" />)

    render(
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open={false}
        onOpenChange={vi.fn()}
        mountStrategy="lazy-keep">
        {renderContent}
      </SelectorShell>
    )

    expect(renderContent).not.toHaveBeenCalled()
    expect(screen.queryByTestId('lazy-body')).not.toBeInTheDocument()
  })

  it('does not let the outside press that opened lazy-kept content dismiss it', () => {
    const shell = (open: boolean) => (
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open={open}
        onOpenChange={vi.fn()}
        mountStrategy="lazy-keep">
        <div />
      </SelectorShell>
    )
    const { rerender } = render(shell(true))
    rerender(shell(false))
    const pressedAt = performance.now()
    rerender(shell(true))
    const outsideInteraction = (timeStamp: number) => ({
      target: document.body,
      detail: { originalEvent: { target: document.body, timeStamp } },
      preventDefault: vi.fn()
    })

    const openingPress = outsideInteraction(pressedAt)
    interactOutsideHandlers.at(-1)?.(openingPress)
    expect(openingPress.preventDefault).toHaveBeenCalled()

    const laterPress = outsideInteraction(performance.now() + 1)
    interactOutsideHandlers.at(-1)?.(laterPress)
    expect(laterPress.preventDefault).not.toHaveBeenCalled()
  })

  it('does not expose a lazy-kept placement placeholder as available height', () => {
    render(
      <SelectorShell
        trigger={<button type="button">Open</button>}
        open
        onOpenChange={vi.fn()}
        mountStrategy="lazy-keep"
        side="bottom">
        {({ availableListHeight }) => <div data-testid="available-height">{String(availableListHeight)}</div>}
      </SelectorShell>
    )

    expect(screen.getByTestId('available-height')).toHaveTextContent('undefined')
  })
})
