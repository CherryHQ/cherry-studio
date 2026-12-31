import { use } from 'react'

import { QuickPanelContext, QuickPanelSessionContext } from './QuickPanelProvider'

export const useQuickPanel = () => {
  const context = use(QuickPanelContext)
  if (!context) {
    throw new Error('useQuickPanel must be used within a QuickPanelProvider')
  }
  return context
}

export const useOptionalQuickPanelSession = () => use(QuickPanelSessionContext)

export const useQuickPanelSession = () => {
  const session = useOptionalQuickPanelSession()
  if (!session) throw new Error('useQuickPanelSession must be used within a QuickPanelProvider')
  return session
}
