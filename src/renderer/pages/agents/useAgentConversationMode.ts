import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import type { AgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'

import type { AgentConversationMode } from './routeSearch'
import type { CreateAgentSessionDefaults } from './types'

const logger = loggerService.withContext('useAgentConversationMode')

export function isUserWorkspaceSession(session: AgentSessionEntity | null | undefined): boolean {
  return !!session?.workspaceId && session.workspace?.type !== 'system'
}

export function isSystemWorkspaceSession(session: AgentSessionEntity | null | undefined): boolean {
  return (
    !!session &&
    (session.workspace?.type === AGENT_WORKSPACE_TYPE.SYSTEM ||
      (!session.workspaceId && session.workspace?.type !== AGENT_WORKSPACE_TYPE.USER))
  )
}

export function matchesConversationMode(session: AgentSessionEntity, mode: AgentConversationMode): boolean {
  return mode === 'work' ? isUserWorkspaceSession(session) : isSystemWorkspaceSession(session)
}

interface UseAgentConversationModeOptions {
  routeMode: AgentConversationMode | undefined
  routeSessionId: string | undefined
  visibleSession: AgentSessionEntity | null | undefined
  agentSessionsSource: AgentSessionsSource
  openTab: (url: string, options?: { forceNew?: boolean }) => unknown
  syncRouteMode?: (mode: AgentConversationMode) => void
  closeHistoryRecords: () => void
  activateSession: (session: AgentSessionEntity) => void
  createAndActivateEmptySession: (defaults?: CreateAgentSessionDefaults) => Promise<AgentSessionEntity | null>
}

export function useAgentConversationMode({
  routeMode,
  routeSessionId,
  visibleSession,
  agentSessionsSource,
  openTab,
  syncRouteMode,
  closeHistoryRecords,
  activateSession,
  createAndActivateEmptySession
}: UseAgentConversationModeOptions) {
  const { sessions: agentSessions } = agentSessionsSource
  const visibleSessionId = visibleSession?.id ?? null
  const [explicitModeOverride, setExplicitModeOverride] = useState<{
    sessionId: string | null
    routeMode: AgentConversationMode | undefined
    mode: AgentConversationMode | null
  }>(() => ({ sessionId: visibleSessionId, routeMode, mode: routeMode ?? null }))
  const lastSessionIdByModeRef = useRef<{ chat: string | null; work: string | null }>({ chat: null, work: null })

  const explicitMode =
    explicitModeOverride.sessionId === visibleSessionId && explicitModeOverride.routeMode === routeMode
      ? explicitModeOverride.mode
      : (routeMode ?? null)

  useEffect(() => {
    if (!visibleSession) return
    if (isUserWorkspaceSession(visibleSession)) {
      lastSessionIdByModeRef.current.work = visibleSession.id
    } else {
      lastSessionIdByModeRef.current.chat = visibleSession.id
    }
  }, [visibleSession])

  const conversationMode: AgentConversationMode = visibleSession
    ? explicitMode === 'work' && isSystemWorkspaceSession(visibleSession)
      ? 'work'
      : isUserWorkspaceSession(visibleSession)
        ? 'work'
        : 'chat'
    : (explicitMode ?? routeMode ?? 'chat')

  const onSyncRouteMode = useEffectEvent((mode: AgentConversationMode) => {
    syncRouteMode?.(mode)
  })

  useEffect(() => {
    if (visibleSession && routeSessionId && routeSessionId !== visibleSession.id) return
    if (!visibleSession && !explicitMode) return
    if (routeMode === conversationMode) return
    onSyncRouteMode(conversationMode)
  }, [conversationMode, explicitMode, routeMode, routeSessionId, visibleSession])

  const clearExplicitMode = useCallback(() => {
    setExplicitModeOverride({ sessionId: visibleSessionId, routeMode, mode: null })
  }, [routeMode, visibleSessionId])

  const handleConversationModeChange = useCallback(
    async (nextMode: AgentConversationMode) => {
      if (nextMode === conversationMode) return
      closeHistoryRecords()
      setExplicitModeOverride({ sessionId: visibleSessionId, routeMode, mode: nextMode })

      if (nextMode === 'chat') {
        const rememberedId = lastSessionIdByModeRef.current.chat
        const targetSession =
          (rememberedId
            ? agentSessions.find((session) => session.id === rememberedId && isSystemWorkspaceSession(session))
            : undefined) ?? agentSessions.find((session) => isSystemWorkspaceSession(session))
        if (targetSession) {
          activateSession(targetSession)
          return
        }
        await createAndActivateEmptySession({ workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM } })
        return
      }

      const rememberedId = lastSessionIdByModeRef.current.work
      const targetSession =
        (rememberedId
          ? agentSessions.find((session) => session.id === rememberedId && isUserWorkspaceSession(session))
          : undefined) ?? agentSessions.find((session) => isUserWorkspaceSession(session))
      if (targetSession) {
        activateSession(targetSession)
        return
      }

      let targetWorkspaceId: string | undefined
      try {
        const workspaces = await dataApiService.get('/agent-workspaces')
        const firstUserWorkspace = workspaces.find((workspace) => workspace.type !== AGENT_WORKSPACE_TYPE.SYSTEM)
        if (firstUserWorkspace) {
          targetWorkspaceId = firstUserWorkspace.id
        }
      } catch (err) {
        logger.warn('Failed to list agent workspaces while switching to work mode', err as Error)
      }

      if (targetWorkspaceId) {
        await createAndActivateEmptySession({
          workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: targetWorkspaceId }
        })
      }
    },
    [
      activateSession,
      agentSessions,
      closeHistoryRecords,
      conversationMode,
      createAndActivateEmptySession,
      routeMode,
      visibleSessionId
    ]
  )

  const handleOpenConversationModeInNewTab = useCallback(
    (nextMode: AgentConversationMode) => {
      openTab(`/app/agents?mode=${nextMode}`, { forceNew: true })
    },
    [openTab]
  )

  const modeScopedSessions = useMemo(
    () => agentSessions.filter((session) => matchesConversationMode(session, conversationMode)),
    [agentSessions, conversationMode]
  )

  const modeScopedSessionsSource = useMemo<AgentSessionsSource>(
    () => ({
      ...agentSessionsSource,
      sessions: modeScopedSessions,
      readSessionListItems: () =>
        agentSessionsSource
          .readSessionListItems()
          .filter((session) => matchesConversationMode(session, conversationMode))
    }),
    [agentSessionsSource, conversationMode, modeScopedSessions]
  )

  return {
    conversationMode,
    clearExplicitMode,
    modeScopedSessions,
    modeScopedSessionsSource,
    handleConversationModeChange,
    handleOpenConversationModeInNewTab
  }
}
