import {
  createContext,
  use,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'

import { useRightPanelState } from '@renderer/components/chat/panes/Shell'

export interface HeaderMoreMenuContribution {
  readonly label?: string
  readonly items: ReactNode
  readonly onCloseAutoFocus?: (event: Event) => void
}

export const HeaderSlotContext = createContext<{
  prefix: string
  element: HTMLDivElement | null
  setElement: (node: HTMLDivElement | null) => void
  registerMoreMenu: (id: string, getter: () => HeaderMoreMenuContribution | null) => void
  unregisterMoreMenu: (id: string) => void
  getActiveMoreMenu: () => HeaderMoreMenuContribution | null
} | null>(null)

export function AgentResourceHeaderProvider({ children }: { children: ReactNode }) {
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const prefix = useId()
  const moreMenusRef = useRef(new Map<string, () => HeaderMoreMenuContribution | null>())
  const activeIdsRef = useRef<string[]>([])
  const [activeMenuId, setActiveMenuId] = useState<string | null>(null)

  const registerMoreMenu = useCallback((id: string, getter: () => HeaderMoreMenuContribution | null) => {
    moreMenusRef.current.set(id, getter)
    if (!activeIdsRef.current.includes(id)) {
      activeIdsRef.current = [...activeIdsRef.current, id]
    }
    setActiveMenuId(activeIdsRef.current.at(-1) ?? null)
  }, [])

  const unregisterMoreMenu = useCallback((id: string) => {
    moreMenusRef.current.delete(id)
    if (activeIdsRef.current.includes(id)) {
      activeIdsRef.current = activeIdsRef.current.filter((item) => item !== id)
    }
    setActiveMenuId(activeIdsRef.current.at(-1) ?? null)
  }, [])

  const getActiveMoreMenu = useCallback(() => {
    if (!activeMenuId) return null
    const direct = moreMenusRef.current.get(activeMenuId)?.()
    if (direct) return direct
    for (let i = activeIdsRef.current.length - 1; i >= 0; i -= 1) {
      const contribution = moreMenusRef.current.get(activeIdsRef.current[i])?.()
      if (contribution) return contribution
    }
    return null
  }, [activeMenuId])

  const value = useMemo(
    () => ({ prefix, element, setElement, registerMoreMenu, unregisterMoreMenu, getActiveMoreMenu }),
    [element, getActiveMoreMenu, prefix, registerMoreMenu, unregisterMoreMenu]
  )

  return <HeaderSlotContext value={value}>{children}</HeaderSlotContext>
}

export function useResourceTabPrefix() {
  const slot = use(HeaderSlotContext)
  const fallback = useId()
  return slot?.prefix ?? fallback
}

export function AgentResourceHeaderControls({
  children,
  panelId,
  active
}: {
  children: ReactNode
  panelId?: 'files' | 'terminal'
  active?: boolean
}) {
  const slot = use(HeaderSlotContext)
  const panel = useRightPanelState()
  const isVisible = active !== undefined ? active : Boolean(panelId && panel.activePanelId === panelId)
  return slot?.element && isVisible ? createPortal(children, slot.element) : null
}

/** Registers active-tab dropdown menu items with the owning group's Workbench More menu. */
export function AgentResourceHeaderMenu({
  active = true,
  label,
  onCloseAutoFocus,
  children
}: {
  readonly active?: boolean
  readonly label?: string
  readonly onCloseAutoFocus?: (event: Event) => void
  readonly children: ReactNode
}) {
  const slot = use(HeaderSlotContext)
  const id = useId()
  const contributionRef = useRef<HeaderMoreMenuContribution | null>(null)

  useLayoutEffect(() => {
    contributionRef.current = active ? { label, items: children, onCloseAutoFocus } : null
  })

  const registerMoreMenu = slot?.registerMoreMenu
  const unregisterMoreMenu = slot?.unregisterMoreMenu

  useEffect(() => {
    if (!active || !registerMoreMenu || !unregisterMoreMenu) return
    registerMoreMenu(id, () => contributionRef.current)
    return () => unregisterMoreMenu(id)
  }, [active, id, registerMoreMenu, unregisterMoreMenu])

  return null
}
