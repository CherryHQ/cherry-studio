import { createContext } from 'react'

export const ScheduledRunNavigationContext = createContext<((taskId: string, runId: string) => void) | null>(null)
