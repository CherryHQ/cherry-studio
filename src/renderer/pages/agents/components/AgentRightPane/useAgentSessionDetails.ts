import { createContext, use } from 'react'
import type { RefObject } from 'react'

export interface AgentSessionDetailsState {
  available: boolean
  showProjectGuide?: boolean
  popupOpen: boolean
  indicator?: 'warning' | 'active' | null
  triggerRef: RefObject<HTMLButtonElement | null>
  suppressCloseFocusRef: RefObject<boolean>
  setOpen: (open: boolean) => void
  openDetails: () => void
  dismissPopup: () => void
}

export const AgentSessionDetailsContext = createContext<AgentSessionDetailsState | null>(null)

export function useAgentSessionDetails() {
  const state = use(AgentSessionDetailsContext)
  if (!state) throw new Error('Session details require the Agent scope')
  return state
}
