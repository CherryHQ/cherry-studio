import { createContext, use, useState } from 'react'

export const OverviewDisclosureContext = createContext<{
  overrides: Record<string, boolean>
  setExpanded: (id: string, expanded: boolean) => void
} | null>(null)

export function useOverviewDisclosure(id: string, autoExpand = false) {
  const session = use(OverviewDisclosureContext)
  const [local, setLocal] = useState<boolean>()
  return {
    open: (session ? session.overrides[id] : local) ?? autoExpand,
    onOpenChange: (open: boolean) => (session ? session.setExpanded(id, open) : setLocal(open))
  }
}
