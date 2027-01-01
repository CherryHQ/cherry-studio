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

/** `ai.agent.session.delete` rejects more than 200 ids per request (src/shared/ipc/schemas/ai.ts). */
const DELETE_CHUNK_SIZE = 200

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
  const {
    activeSessionIdRef,
    deleteSessions,
    readSessionListItems,
    reload,
    requestFileNavigation,
    restoreSession,
    setActiveSessionId,
    setTrackedActiveSessionId,
    t,
    withOptimisticNames
  } = deps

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

    const allSessions = withOptimisticNames(readSessionListItems())
    const sessionsToArchive = allSessions.filter((session) => selectedSessionIds.has(session.id) && !session.pinned)
    if (sessionsToArchive.length === 0) return

    const sessionIds = sessionsToArchive.map((session) => session.id)
    const sessionIdSet = new Set(sessionIds)
    const activeSessionIdAtStart = activeSessionIdRef.current
    const wasActive = sessionIdSet.has(activeSessionIdAtStart ?? '')
    const replacement = wasActive
      ? findLatestActive(allSessions.filter((session) => !sessionIdSet.has(session.id)))
      : null

    const performArchive = async () => {
      if (bulkArchivingSessionsRef.current) return
      bulkArchivingSessionsRef.current = true
      setIsBulkArchivingSessions(true)
      try {
        // The delete route accepts at most DELETE_CHUNK_SIZE ids per request, and a fully loaded
        // session list can select more than that, so archive the selection in chunks.
        const deletedIds: string[] = []
        let failed = false
        for (let index = 0; index < sessionIds.length; index += DELETE_CHUNK_SIZE) {
          const result = await deleteSessions(sessionIds.slice(index, index + DELETE_CHUNK_SIZE))
          if (!result) {
            failed = true
            break
          }
          deletedIds.push(...result.deletedIds)
        }

        // A later chunk can fail after earlier ones archived, so the successful ids still need
        // their undo and their active-session bookkeeping. Never re-select a session that this
        // archive already moved to the recycle bin.
        const deletedIdSet = new Set(deletedIds)
        const archivedActiveSession = deletedIdSet.has(activeSessionIdAtStart ?? '')
        if (
          failed &&
          !archivedActiveSession &&
          replacement &&
          wasActive &&
          activeSessionIdRef.current === replacement.id
        ) {
          setActiveSessionId(activeSessionIdAtStart)
        }

        if (deletedIds.length === 0) {
          if (failed) toast.error(t('recycle_bin.move_failed'))
          else toast.info(t('recycle_bin.already_moved'))
          return
        }

        showRecycleBinBatchUndo({
          itemCount: deletedIds.length,
          onUndo: () =>
            restoreRecycleBinItems({
              ids: deletedIds,
              restore: restoreSession,
              getActive: (id) => dataApiService.get(`/agent-sessions/${id}`),
              isNotFound: isAgentSessionNotFoundError,
              refresh: reload
            })
        })

        const currentActiveSessionId = activeSessionIdRef.current
        if (wasActive && archivedActiveSession && !replacement) {
          setTrackedActiveSessionId(null, null)
        } else if (archivedActiveSession && (!currentActiveSessionId || deletedIdSet.has(currentActiveSessionId))) {
          setActiveSessionId(replacement?.id ?? null)
        }

        if (failed) toast.error(t('recycle_bin.move_failed'))
        handleCancelSessionSelection()
      } catch (err) {
        logger.error('Failed to batch archive sessions', { sessionIds, err })
        if (replacement && wasActive && activeSessionIdRef.current === replacement.id) {
          setActiveSessionId(activeSessionIdAtStart)
        }
        toast.error(t('recycle_bin.move_failed'))
      } finally {
        bulkArchivingSessionsRef.current = false
        setIsBulkArchivingSessions(false)
      }
    }

    if (replacement && wasActive) {
      const transition = () => {
        if (bulkArchivingSessionsRef.current) return
        setTrackedActiveSessionId(replacement.id, replacement)
        void performArchive()
      }
      const activeSession = allSessions.find((session) => session.id === activeSessionIdAtStart)
      const preservesFileWorkspace =
        activeSession &&
        buildAgentFileWorkspaceKey(activeSession.workspaceId, activeSession.workspace?.path) ===
          buildAgentFileWorkspaceKey(replacement.workspaceId, replacement.workspace?.path)
      if (!preservesFileWorkspace && requestFileNavigation) requestFileNavigation(transition)
      else transition()
    } else {
      await performArchive()
    }
  }, [
    activeSessionIdRef,
    deleteSessions,
    handleCancelSessionSelection,
    readSessionListItems,
    reload,
    requestFileNavigation,
    restoreSession,
    selectedSessionIds,
    setActiveSessionId,
    setTrackedActiveSessionId,
    t,
    withOptimisticNames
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
