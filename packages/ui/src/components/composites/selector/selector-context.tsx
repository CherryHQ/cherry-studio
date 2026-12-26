import { createContext, type KeyboardEvent as ReactKeyboardEvent, type RefObject, use } from 'react'

export interface SelectorItemMeta {
  readonly id: string
  readonly disabled?: boolean
}

export interface SelectorState {
  readonly open: boolean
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
  readonly listRef: RefObject<HTMLDivElement | null>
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
    throw new Error('Selector subcomponents must be rendered inside <Selector.Root>')
  }
  return ctx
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
