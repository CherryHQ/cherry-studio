import { createContext } from 'react'

/** Allows a host overlay to avoid the visible Find bar without changing terminal layout. */
export const TerminalFindAnchorContext = createContext<((anchor: HTMLDivElement | null) => void) | null>(null)
