import { createContext } from 'react'

/** A scoped tool history can expose recorded results without granting access to live resources. */
export const ToolInspectionContext = createContext(false)
