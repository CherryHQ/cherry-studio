import {
  createContext,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  use,
  useCallback,
  useRef
} from 'react'

export type SelectorPresentation = 'popover' | 'dialog'

export interface SelectorItemMeta {
  readonly id: string
  readonly disabled?: boolean
}

export interface SelectorState {
  readonly open: boolean
  readonly presentation: SelectorPresentation
  readonly selectedValue: string | null
  readonly activeIndex: number
  readonly activeOptionDomId: string | undefined
  readonly items: readonly SelectorItemMeta[]
}

export interface SelectorActions {
  readonly setOpen: (next: boolean) => void
  readonly selectValue: (id: string) => void
  readonly setActiveIndex: (index: number, scroll?: boolean) => void
  readonly registerItems: (items: readonly SelectorItemMeta[]) => void
  readonly registerScrollToIndex: (fn: ((index: number) => void) | null) => void
  readonly handleKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void
}

export interface SelectorMeta {
  readonly listboxId: string
  readonly searchInputRef: RefObject<HTMLInputElement | null>
  readonly searchAutoFocusRef: RefObject<boolean>
  readonly listRef: RefObject<HTMLDivElement | null>
  readonly localPortalContainer: HTMLElement | null
}

export interface SelectorContextValue {
  readonly state: SelectorState
  readonly actions: SelectorActions
  readonly meta: SelectorMeta
}

export const SelectorContext = createContext<SelectorContextValue | null>(null)

export function useOptionalSelector(): SelectorContextValue | null {
  return use(SelectorContext)
}

export function useSelector(): SelectorContextValue {
  const ctx = use(SelectorContext)
  if (!ctx) {
    throw new Error('Selector subcomponents must be rendered inside <Selector.Root> or <Selector.DialogRoot>')
  }
  return ctx
}

export interface SelectorLayout {
  readonly availableListHeight: number | undefined
  readonly portalContainer: HTMLElement | null
  readonly contentElement: HTMLDivElement | null
}

export const SelectorLayoutContext = createContext<SelectorLayout | null>(null)

export function useOptionalSelectorLayout(): SelectorLayout | null {
  return use(SelectorLayoutContext)
}

export function useSelectorLayout(): SelectorLayout {
  const ctx = use(SelectorLayoutContext)
  if (!ctx) {
    throw new Error('useSelectorLayout must be used inside <Selector.Content> or <Selector.DialogContent>')
  }
  return ctx
}

export interface SelectorSurfaceRegistry {
  readonly registerChrome: (element: HTMLElement | null, previous: HTMLElement | null) => void
  readonly setBodyElement: (element: HTMLDivElement | null) => void
}

export const SelectorSurfaceContext = createContext<SelectorSurfaceRegistry | null>(null)

/** Register a chrome element (search, filter, multi-select, footer) with the enclosing Selector surface height observer. */
export function useSelectorChromeRef<T extends HTMLElement = HTMLDivElement>() {
  const surface = use(SelectorSurfaceContext)
  const prevRef = useRef<T | null>(null)
  return useCallback(
    (node: T | null) => {
      surface?.registerChrome(node, prevRef.current)
      prevRef.current = node
    },
    [surface]
  )
}

export interface SelectorOptionContextValue {
  readonly value: string
  readonly isSelected: boolean
  readonly isActive: boolean
  readonly disabled: boolean
  readonly select: () => void
}

export const SelectorOptionContext = createContext<SelectorOptionContextValue | null>(null)

export function useSelectorOption(): SelectorOptionContextValue {
  const ctx = use(SelectorOptionContext)
  if (!ctx) {
    throw new Error('useSelectorOption must be used inside <Selector.Option>')
  }
  return ctx
}
