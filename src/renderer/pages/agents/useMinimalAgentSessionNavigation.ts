import { useEffect, useLayoutEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import { useOwnerResourceActivation } from '@renderer/components/chat/resourceList/useOwnerResourceActivation'
import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { useAgentSessionHistoryQuery } from '@renderer/hooks/useAgentSessionParts'
import { toast } from '@renderer/services/toast'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'

const logger = loggerService.withContext('MinimalAgentSessionNavigation')

export function useMinimalAgentSessionNavigation({
  enabled,
  activeSessionId,
  loadLatestSession,
  onCreate,
  onSelect
}: {
  enabled: boolean
  activeSessionId: string | null
  loadLatestSession: AgentSessionsSource['loadLatestSession']
  onCreate: (agentId: string) => Promise<AgentSessionEntity>
  onSelect: (session: AgentSessionEntity, created: boolean) => void
}) {
  const { t } = useTranslation()
  const [drawerAgentId, setDrawerAgentId] = useState<string | null>(null)
  const [resolvingSession, setResolvingSession] = useState(false)
  const [pendingSelection, setPendingSelection] = useState<{
    from: string | null
    session: AgentSessionEntity
  } | null>(null)
  const pendingSession = enabled && pendingSelection?.from === activeSessionId ? pendingSelection.session : null
  const { pages, error: historyError } = useAgentSessionHistoryQuery(pendingSession?.id ?? '')
  const canShowSession = pages.length > 0 || !!historyError
  const opening = resolvingSession || !!pendingSession
  const { activateOwnerResource, cancelOwnerResourceActivation } = useOwnerResourceActivation<
    { agentId: string; target: 'latest' | 'new' | AgentSessionEntity },
    { session: AgentSessionEntity; created: boolean }
  >({
    loadResourceForOwner: async ({ agentId, target }) => {
      if (target === 'new') return null
      const session = target === 'latest' ? await loadLatestSession(agentId) : target
      return session ? { session, created: false } : null
    },
    createResourceForOwner: async ({ agentId }) => ({ session: await onCreate(agentId), created: true }),
    onActivateResource: ({ session, created }) => {
      if (created || session.id === activeSessionId) onSelect(session, created)
      else setPendingSelection({ from: activeSessionId, session })
    },
    onError: (error) => {
      logger.error('Failed to open agent conversation', error instanceof Error ? error : { error })
      toast.error(t('agent.session.get.error.failed'))
    }
  })

  // External navigation can change the selection while a session lookup is in flight.
  useLayoutEffect(() => cancelOwnerResourceActivation, [activeSessionId, cancelOwnerResourceActivation, enabled])

  useEffect(() => {
    if (!enabled) setDrawerAgentId(null)
  }, [enabled])

  useEffect(() => {
    if (!pendingSelection) return
    if (!pendingSession) {
      setPendingSelection(null)
    } else if (canShowSession) {
      setPendingSelection(null)
      onSelect(pendingSession, false)
    }
  }, [canShowSession, onSelect, pendingSelection, pendingSession])

  const openLatestSession = async (agentId: string) => {
    if (!enabled || opening) return
    setResolvingSession(true)
    try {
      await activateOwnerResource({ agentId, target: 'latest' })
    } finally {
      setResolvingSession(false)
    }
  }

  return {
    opening,
    drawerAgentId: enabled ? drawerAgentId : null,
    openLatestSession,
    openSessionList: (agentId: string) => {
      if (enabled && !opening) setDrawerAgentId(agentId)
    },
    closeSessionList: () => setDrawerAgentId(null),
    selectFromSessionList: (target: AgentSessionEntity | 'new') => {
      if (!enabled || !drawerAgentId) return
      setDrawerAgentId(null)
      void activateOwnerResource({ agentId: drawerAgentId, target })
    }
  }
}
