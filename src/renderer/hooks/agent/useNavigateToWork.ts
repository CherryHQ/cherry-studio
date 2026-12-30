import { useRouter } from '@tanstack/react-router'
import { useCallback } from 'react'

import { useWindowFrame } from '@renderer/hooks/useWindowFrame'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { CONVERSATION_ROUTES } from '@shared/utils/conversationRoute'

type WorkTarget = { agentId: string } | { sessionId: string; forkReturnSessionId?: string }

/** A detached form cannot become a Work editor by changing its local route. */
export function useNavigateToWork() {
  const router = useRouter()
  const detached = useWindowFrame().mode === 'window'
  return useCallback(
    async (search?: WorkTarget) => {
      const to = CONVERSATION_ROUTES.agent.path
      if (detached && router.state.location.pathname.replace(/\/$/, '') !== to) {
        openRoute(to, search)
        return
      }
      await router.navigate({ to, search })
    },
    [detached, router]
  )
}
