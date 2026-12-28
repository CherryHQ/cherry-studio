import { Search, X } from 'lucide-react'
import {
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useLayoutEffect,
  useRef
} from 'react'

import { Button } from '@cherrystudio/ui/components/primitives/button'
import { Input } from '@cherrystudio/ui/components/primitives/input'
import { cn } from '@cherrystudio/ui/lib/utils'

import { useOptionalSelector, useSelectorChromeRef } from './selector-context'

export interface SelectorSearchProps extends Omit<ComponentPropsWithoutRef<'div'>, 'onChange' | 'onKeyDown'> {
  ref?: Ref<HTMLDivElement>
  value: string
  onChange: (value: string) => void
  placeholder?: string
  ariaLabel?: string
  clearLabel?: string
  inputRef?: Ref<HTMLInputElement>
  ariaControls?: string
  activeDescendant?: string
  dataTestId?: string
  autoFocus?: boolean
  spellCheck?: boolean
  onKeyDown?: (event: ReactKeyboardEvent<HTMLInputElement>) => void
  /** Trailing actions (filter buttons, multi-select badges, etc.) composed on the right side of the search bar. */
  children?: ReactNode
}

/**
 * Shared flush search bar for popover/dialog selectors.
 * Works both inside `<Selector.Root>` / `<Selector.DialogRoot>` (auto-wiring focus, chrome measurement,
 * and ARIA attributes from context) and standalone.
 */
export function SelectorSearch({
  ref,
  value,
  onChange,
  placeholder,
  ariaLabel,
  clearLabel = 'Clear',
  inputRef,
  ariaControls,
  activeDescendant,
  dataTestId,
  autoFocus = true,
  spellCheck = false,
  onKeyDown,
  className,
  children,
  ...rest
}: SelectorSearchProps) {
  const selector = useOptionalSelector()
  const registerChrome = useSelectorChromeRef<HTMLDivElement>()
  const localInputRef = useRef<HTMLInputElement | null>(null)

  useLayoutEffect(() => {
    if (!selector) return
    const autoFocusRef = selector.meta.searchAutoFocusRef
    autoFocusRef.current = autoFocus
    return () => {
      autoFocusRef.current = true
    }
  }, [autoFocus, selector])

  const setRootNode = useCallback(
    (node: HTMLDivElement | null) => {
      registerChrome(node)
      if (typeof ref === 'function') ref(node)
      else if (ref) ref.current = node
    },
    [ref, registerChrome]
  )

  const setInputNode = useCallback(
    (node: HTMLInputElement | null) => {
      localInputRef.current = node
      if (typeof inputRef === 'function') inputRef(node)
      else if (inputRef) inputRef.current = node
      if (selector) {
        selector.meta.searchInputRef.current = node
        if (node) selector.meta.searchAutoFocusRef.current = autoFocus
      }
    },
    [autoFocus, inputRef, selector]
  )

  const resolvedAriaControls =
    ariaControls ?? (selector && selector.state.items.length > 0 ? selector.meta.listboxId : undefined)
  const resolvedActiveDescendant = activeDescendant ?? selector?.state.activeOptionDomId

  return (
    <div
      ref={setRootNode}
      data-slot="selector-search"
      data-selector-chrome="search"
      className={cn('flex h-9 shrink-0 items-center gap-2 border-b border-border-subtle px-3', className)}
      {...rest}>
      <div className="relative min-w-0 flex-1">
        <Search
          className="pointer-events-none absolute top-1/2 left-0 size-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden="true"
        />
        <Input
          type="text"
          ref={setInputNode}
          value={value}
          autoFocus={autoFocus}
          spellCheck={spellCheck}
          placeholder={placeholder}
          aria-label={ariaLabel ?? placeholder}
          aria-activedescendant={resolvedActiveDescendant}
          aria-controls={resolvedAriaControls}
          data-testid={dataTestId}
          className={cn(
            'h-7 rounded-none border-0 bg-transparent! py-0 pr-6 pl-5 text-xs leading-7 shadow-none transition-none md:text-xs dark:bg-transparent!',
            'focus-visible:border-transparent focus-visible:ring-0 focus-visible:outline-none',
            'placeholder:text-muted-foreground'
          )}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {value ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={clearLabel}
            className="absolute top-1/2 right-0 size-[22px] -translate-y-1/2 rounded-md p-0 text-muted-foreground hover:bg-accent/40 hover:text-foreground"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              onChange('')
              localInputRef.current?.focus()
            }}>
            <X className="size-2.5" aria-hidden="true" />
          </Button>
        ) : null}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-1.5">{children}</div> : null}
    </div>
  )
}
