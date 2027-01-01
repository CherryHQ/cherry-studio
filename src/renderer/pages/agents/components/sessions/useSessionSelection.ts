import type { TFunction } from 'i18next'
import { useCallback, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { dataApiService } from '@renderer/data/DataApiService'
import { restoreRecycleBinItems, showRecycleBinBatchUndo } from '@renderer/services/recycleBinFeedback'
import { toast } from '@renderer/services/toast'
import { buildAgentFileWorkspaceKey } from '@renderer/utils/agentSession'
import type { SessionListItem } from '@renderer/utils/chat/sessionListHelpers'
import { findLatestActive } from '@renderer/utils/resourceEntity'
import { isAgentSessionNotFoundError } from '@shared/ipc/errors/ai'

const logger = loggerService.withContext('AgentSessions')

/** What the selection cluster needs from the list it sits above. */
export interface SessionSelectionDeps {
  activeSessionIdRef: { current: string | null }
  deleteSessions: (ids: string[]) => Promise<{ deletedIds: string[] } | null | undefined>
  readSessionListItems: () => SessionListItem[]
  reload: () => Promise<unknown>
  requestFileNavigation?: ((transition: () => void) => void) | null
  restoreSession: (id: string) => Promise<unknown>
  setActiveSessionId: (id: string | null) => void
  setTrackedActiveSessionId: (id: string | null, session: SessionListItem | null) => void
  t: TFunction
  withOptimisticNames: (items: readonly SessionListItem[]) => readonly SessionListItem[]
}

/**
 * Multi-select and batch archive for the session list. Lives here rather than in Sessions.tsx so the
 * component stays inside its renderer perf budget: the cluster owns its own state and callbacks.
 */
export function useSessionSelection(deps: SessionSelectionDeps) {
  const [isSessionSelectionMode, setIsSessionSelectionMode] = useState(false)
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(new Set())
  const [isBulkArchivingSessions, setIsBulkArchivingSessions] = useState(false)
  const bulkArchivingSessionsRef = useRef(false)

  const handleToggleSessionSelection = useCallback((sessionId: string, selected: boolean) => {
    setSelectedSessionIds((current) => {
      const next = new Set(current)
      if (selected) next.add(sessionId)
      else next.delete(sessionId)
      return next
    })
  }, [])

  const handleSelectAllFilteredSessions = useCallback((filteredItems: readonly SessionListItem[]) => {
    setSelectedSessionIds((current) => {
      const next = new Set(current)
      for (const session of filteredItems) {
        if (!session.pinned) next.add(session.id)
      }
      return next
    })
  }, [])

  const handleCancelSessionSelection = useCallback(() => {
    setSelectedSessionIds(new Set())
    setIsSessionSelectionMode(false)
  }, [])

  const handleArchiveSelectedSessions = useCallback(async () => {
    if (bulkArchivingSessionsRef.current) return

    const allSessions = deps.withOptimisticNames(deps.readSessionListItems())
    const sessionsToArchive = allSessions.filter((session) => selectedSessionIds.has(session.id) && !session.pinned)
    if (sessionsToArchive.length === 0) return

    const sessionIds = sessionsToArchive.map((session) => session.id)
    const sessionIdSet = new Set(sessionIds)
    const activeSessionIdAtStart = deps.activeSessionIdRef.current
    const wasActive = sessionIdSet.has(activeSessionIdAtStart ?? '')
    const replacement = wasActive
      ? findLatestActive(allSessions.filter((session) => !sessionIdSet.has(session.id)))
      : null

    const performArchive = async () => {
      if (bulkArchivingSessionsRef.current) return
      bulkArchivingSessionsRef.current = true
      setIsBulkArchivingSessions(true)
      try {
        const result = await deps.deleteSessions(sessionIds)
        if (!result) {
          if (replacement && wasActive && deps.activeSessionIdRef.current === replacement.id) {
            deps.setActiveSessionId(activeSessionIdAtStart)
          }
          return
        }

        const deletedIds = [...result.deletedIds]
        if (deletedIds.length === 0) {
          toast.info(deps.t('recycle_bin.already_moved'))
          return
        }

        showRecycleBinBatchUndo({
          itemCount: deletedIds.length,
          onUndo: () =>
            restoreRecycleBinItems({
              ids: deletedIds,
              restore: deps.restoreSession,
              getActive: (id) => dataApiService.get(`/agent-sessions/${id}`),
              isNotFound: isAgentSessionNotFoundError,
              refresh: deps.reload
            })
        })

        const deletedIdSet = new Set(deletedIds)
        const currentActiveSessionId = deps.activeSessionIdRef.current
        if (wasActive && deletedIdSet.has(activeSessionIdAtStart ?? '') && !replacement) {
          deps.setTrackedActiveSessionId(null, null)
        } else if (
          deletedIdSet.has(activeSessionIdAtStart ?? '') &&
          (!currentActiveSessionId || deletedIdSet.has(currentActiveSessionId))
        ) {
          deps.setActiveSessionId(replacement?.id ?? null)
        }

        handleCancelSessionSelection()
      } catch (err) {
        logger.error('Failed to batch archive sessions', { sessionIds, err })
        if (replacement && wasActive && deps.activeSessionIdRef.current === replacement.id) {
          deps.setActiveSessionId(activeSessionIdAtStart)
        }
        toast.error(deps.t('recycle_bin.move_failed'))
      } finally {
        bulkArchivingSessionsRef.current = false
        setIsBulkArchivingSessions(false)
      }
    }

    if (replacement && wasActive) {
      const transition = () => {
        if (bulkArchivingSessionsRef.current) return
        deps.setTrackedActiveSessionId(replacement.id, replacement)
        void performArchive()
      }
      const activeSession = allSessions.find((session) => session.id === activeSessionIdAtStart)
      const preservesFileWorkspace =
        activeSession &&
        buildAgentFileWorkspaceKey(activeSession.workspaceId, activeSession.workspace?.path) ===
          buildAgentFileWorkspaceKey(replacement.workspaceId, replacement.workspace?.path)
      if (!preservesFileWorkspace && deps.requestFileNavigation) deps.requestFileNavigation(transition)
      else transition()
    } else {
      await performArchive()
    }
  }, [
    deps.deleteSessions,
    handleCancelSessionSelection,
    deps.readSessionListItems,
    deps.reload,
    deps.requestFileNavigation,
    deps.restoreSession,
    selectedSessionIds,
    deps.setActiveSessionId,
    deps.setTrackedActiveSessionId,
    deps.t,
    deps.withOptimisticNames
  ])
  return {
    isSessionSelectionMode,
    setIsSessionSelectionMode,
    selectedSessionIds,
    isBulkArchivingSessions,
    bulkArchivingSessionsRef,
    handleToggleSessionSelection,
    handleSelectAllFilteredSessions,
    handleCancelSessionSelection,
    handleArchiveSelectedSessions
  }
}
