/**
 * DataApi-backed session queries and data mutations; lifecycle commands use IpcApi.
 *
 * Sessions are pure agent instances — only `id / agentId / model / name / description /
 * orderKey / timestamps` live here. For remaining config (instructions /
 * configuration / ...) call {@link import('./useAgent').useAgent}
 * with `session.agentId`.
 */

import { isEqual } from 'es-toolkit/compat'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { loggerService } from '@logger'
import {
  useDataChange,
  useInfiniteFlatItems,
  useInfiniteQuery,
  useInvalidateCache,
  useMutation,
  useQuery,
  useReadCache,
  useWriteCache
} from '@renderer/data/hooks/useDataApi'
import { useReorder } from '@renderer/data/hooks/useReorder'
import { useCloseConversationTabs } from '@renderer/hooks/tab'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { deleteAgentSessionAndRefresh } from '@renderer/services/deleteAgentSession'
import { toast } from '@renderer/services/toast'
import type { UpdateAgentBaseOptions } from '@renderer/types/agent'
import { conversationListSortQuery, getConversationListSortLocale } from '@renderer/utils/chat/conversationListSort'
import type { SessionListItem } from '@renderer/utils/chat/sessionListHelpers'
import { formatErrorMessageWithPrefix, getErrorMessage } from '@renderer/utils/error'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { OrderRequest } from '@shared/data/api/schemas/_endpointHelpers'
import type {
  AgentSessionEntity,
  CreateAgentSessionDto,
  DeleteAgentSessionsResult,
  ModelSwitchHandoff,
  SetAgentSessionWorkspaceDto,
  UpdateAgentSessionDto
} from '@shared/data/api/schemas/agentSessions'
import type { CursorPaginationResponse } from '@shared/data/api/types'
import type { ConversationListSort } from '@shared/data/types/conversationList'
import type { Pin } from '@shared/data/types/pin'

const DEFAULT_SESSION_PAGE_SIZE = 20
const SESSION_PINS_QUERY = { entityType: 'session' } as const
const getSessionListQuery = (agentId?: string | null) => (agentId ? { agentId } : undefined)
const logger = loggerService.withContext('useSession')
export type AgentSessionSource = 'query' | 'pending' | 'none'
type UseSessionsOptions = {
  pageSize?: number
  loadAll?: boolean
  enabled?: boolean
  sort?: ConversationListSort
}

export type SessionDeleteOutcome = { status: 'succeeded' } | { status: 'stale' } | { status: 'failed'; error: string }

type DeleteSessionOutcomeOptions = {
  showFeedback?: boolean
  permanent?: boolean
}

export type CreateSessionForm = Omit<CreateAgentSessionDto, 'agentId'>
export type UpdateSessionForm = UpdateAgentSessionDto & { id: string }

/**
 * Preserve entity identity across list refreshes when DataApi returns an
 * equivalent object graph. Order changes still publish a new array, while
 * unchanged rows retain their references for memoized consumers.
 */
function useStructurallySharedSessions(sessions: AgentSessionEntity[]): AgentSessionEntity[] {
  const previousSessionsRef = useRef<AgentSessionEntity[]>([])

  return useMemo(() => {
    const previousSessions = previousSessionsRef.current
    const previousById = new Map(previousSessions.map((session) => [session.id, session] as const))
    let arrayChanged = previousSessions.length !== sessions.length

    const nextSessions = sessions.map((session, index) => {
      const previous = previousById.get(session.id)
      const next = previous && isEqual(previous, session) ? previous : session
      if (next !== previousSessions[index]) {
        arrayChanged = true
      }
      return next
    })
    const sharedSessions = arrayChanged ? nextSessions : previousSessions
    previousSessionsRef.current = sharedSessions
    return sharedSessions
  }, [sessions])
}

/**
 * Fetch a single session by id. Remaining config (instructions / ...) lives on
 * the parent agent — fetch via `useAgent(session.agentId)` separately. The
 * session `model` is a per-session override falling back to the agent default.
 * For mutations call `useUpdateSession()` directly.
 */
export const useSession = (sessionId: string | null) => {
  const {
    data: session,
    error: queryError,
    isLoading: isQueryLoading,
    isRefreshing,
    mutate
  } = useQuery('/agent-sessions/:sessionId', {
    params: { sessionId: sessionId! },
    enabled: !!sessionId,
    swrOptions: { keepPreviousData: false }
  })
  // SWR replays the last error for a key until its refetch settles, so a session that was archived and
  // restored would look missing again.
  const [bound, setBound] = useState({ sessionId, error: queryError })
  if (bound.sessionId !== sessionId) setBound({ sessionId, error: queryError })
  const replayedError = bound.sessionId === sessionId ? bound.error : queryError
  const isReplayedError = queryError !== undefined && queryError === replayedError
  const error = isReplayedError ? undefined : queryError
  const isLoading = isQueryLoading || (isReplayedError && !session)
  // SWR skips the refetch on mount while another subscriber holds the error, so ask for it here.
  const needsRefetch = isReplayedError && !isRefreshing
  useEffect(() => {
    if (needsRefetch) void mutate()
  }, [needsRefetch, mutate])

  const sessionModelRef = useRef(session?.model ?? null)
  useEffect(() => {
    sessionModelRef.current = session?.model ?? null
  }, [session?.model])

  useDataChange('/agent-sessions/:sessionId', (effects) => {
    if (sessionId && effects.some((effect) => !effect.entityIds || effect.entityIds.includes(sessionId))) {
      void mutate()
    }
  })
  useDataChange('/models', (effects) => {
    const overrideModel = sessionModelRef.current
    if (!sessionId || !overrideModel) return
    if (effects.some((effect) => !effect.entityIds || effect.entityIds.includes(overrideModel))) {
      void mutate()
    }
  })

  return { session, error, isLoading, mutate }
}

/**
 * The globally most-recently-active session, for first-entry restore.
 *
 * Backed by a dedicated `lastActivityAt DESC LIMIT 1` server query, so it resumes the
 * last-active session without waiting for the full session history to paginate
 * in and without depending on the pinned-first `/agent-sessions` list order.
 *
 * Activity-bearing writes publish a scalar data-change signal so a mounted
 * first-entry surface cannot keep a stale winner from another window. Folding
 * `isRefreshing` into `isLoading` also makes the initial read wait for on-mount
 * revalidation rather than trust a stale cache.
 * `latestSession` is `undefined` while loading and when there are no sessions.
 */
export function useLatestSession(opts?: { enabled?: boolean }) {
  const { data, isLoading, isRefreshing, refetch, mutate } = useQuery('/agent-sessions/latest', {
    enabled: opts?.enabled
  })

  useDataChange('/agent-sessions/latest', () => {
    void refetch()
  })

  return {
    latestSession: data?.session ?? undefined,
    isLoading: isLoading || isRefreshing,
    refetch,
    mutate
  }
}

export interface UseActiveSessionOptions {
  /** External source of truth for the active session id (e.g. URL search). */
  activeSessionId: string | null
  /** Write back when callers select a different session. */
  setActiveSessionId: (id: string | null) => void
  /**
   * Optimistic session to paint before its by-id query resolves (e.g. a matching row from the
   * already-loaded session list). This value may arrive after mount; the by-id query remains
   * canonical and a not-found response disables this fallback.
   */
  initialSession?: AgentSessionEntity | null
}

/**
 * Resolves the active session (query-backed, with an optimistic fallback) and owns the pending
 * session itself — mirroring {@link import('@renderer/hooks/useTopic').useActiveTopic}. Callers pass
 * `activeSessionId` + `setActiveSessionId`, may provide a list-backed `initialSession`, and drive
 * selection through `setActiveSession` / `selectSession` / `clearActiveSession`; the hook keeps
 * explicitly selected pending entities in `useState` so stale optimistic state is ignored via the
 * id match rather than eagerly nulled at every call site.
 */
export const useActiveSession = ({ activeSessionId, setActiveSessionId, initialSession }: UseActiveSessionOptions) => {
  const result = useSession(activeSessionId)
  const [pendingSession, setPendingSession] = useState<AgentSessionEntity | null>(null)

  // NOT_FOUND is authoritative even if SWR still exposes cached data or the caller has an
  // optimistic entity. Otherwise a concurrently deleted session can be resurrected indefinitely.
  const isNotFound = isDataApiNotFoundError(result.error)
  const querySession =
    !isNotFound && activeSessionId && result.session?.id === activeSessionId ? result.session : undefined
  // Only a pending session whose id matches the active id resolves; a leftover one is inert (never
  // returned, never counted as the source), so no path has to null it out to stay correct.
  const resolvedPendingSession =
    !isNotFound && activeSessionId && pendingSession?.id === activeSessionId ? pendingSession : undefined
  // Unlike an explicitly selected pending entity, a list-backed fallback is caller-owned and may
  // arrive after this hook mounts. Resolve it directly instead of copying it into state. A
  // not-found response proves the list snapshot is stale; transient failures do not.
  const resolvedInitialSession =
    !isNotFound && activeSessionId && initialSession?.id === activeSessionId ? initialSession : undefined
  const fallbackSession = resolvedPendingSession ?? resolvedInitialSession
  const session = querySession ?? fallbackSession
  const sessionSource: AgentSessionSource = querySession ? 'query' : fallbackSession ? 'pending' : 'none'

  // Set the active id and its optimistic session together. `entity` may be null to move to an id
  // whose row is fetched by query (e.g. history/global-search reveal), or the id may be null to clear.
  const selectSession = useCallback(
    (sessionId: string | null, entity?: AgentSessionEntity | null) => {
      setPendingSession(entity ?? null)
      setActiveSessionId(sessionId)
    },
    [setActiveSessionId]
  )
  const setActiveSession = useCallback(
    (entity: AgentSessionEntity) => selectSession(entity.id, entity),
    [selectSession]
  )
  const clearActiveSession = useCallback(() => selectSession(null, null), [selectSession])

  return {
    ...result,
    session,
    sessionSource,
    isLoading: !session && result.isLoading,
    activeSessionId,
    setActiveSessionId,
    setActiveSession,
    selectSession,
    clearActiveSession,
    pendingSession,
    setPendingSession
  }
}

export function useDeleteSessionWithOutcome(invalidate: ReturnType<typeof useInvalidateCache>) {
  const { t } = useTranslation()
  const closeConversationTabs = useCloseConversationTabs()
  return useCallback(
    async (
      id: string,
      { showFeedback = true, permanent = false }: DeleteSessionOutcomeOptions = {}
    ): Promise<SessionDeleteOutcome> => {
      const result = await deleteAgentSessionAndRefresh(id, {
        permanent,
        closeConversationTabs,
        invalidate
      })
      if (result.status === 'succeeded') return { status: 'succeeded' }
      if (result.status === 'stale') {
        if (showFeedback) toast.info(t('recycle_bin.already_moved'))
        return { status: 'stale' }
      }
      if (showFeedback) {
        toast.error(
          result.pinned
            ? t('recycle_bin.delete.pinned')
            : formatErrorMessageWithPrefix(result.error, t('agent.session.delete.error.failed'))
        )
      }
      return { status: 'failed', error: result.pinned ? t('recycle_bin.delete.pinned') : result.message }
    },
    [closeConversationTabs, invalidate, t]
  )
}

/**
 * Cursor-paginated session list. With `agentId` undefined / null the result
 * spans every agent (the global session view); pass an id to scope the
 * listing. Consumers that genuinely need every session can pass
 * `{ loadAll: true }` to auto-page to completion; grouped sidebars use this
 * so drag order is based on the complete list. Reorder uses the same cache key
 * so applying a new order syncs the infinite-query view.
 */
export const useSessions = (
  agentId?: string | null,
  options: number | UseSessionsOptions = DEFAULT_SESSION_PAGE_SIZE
) => {
  const { t } = useTranslation()
  const closeConversationTabs = useCloseConversationTabs()
  const invalidate = useInvalidateCache()
  const readCache = useReadCache()
  const writeCache = useWriteCache()
  const pageSize = typeof options === 'number' ? options : (options.pageSize ?? DEFAULT_SESSION_PAGE_SIZE)
  const loadAll = typeof options === 'number' ? false : (options.loadAll ?? false)
  const enabled = typeof options === 'number' ? undefined : options.enabled
  const sort = typeof options === 'number' ? undefined : options.sort
  const sortLocale = getConversationListSortLocale()
  const query = useMemo(
    () =>
      sort
        ? { ...getSessionListQuery(agentId), ...conversationListSortQuery(sort, sortLocale) }
        : getSessionListQuery(agentId),
    [agentId, sort, sortLocale]
  )

  // A load-all source must refresh every loaded page once the chain is complete,
  // but it should fetch only the new page while the chain is growing. SWR
  // Infinite otherwise revalidates page 0 on every `setSize`, and `revalidateAll`
  // would re-fetch every previous page. Disable both growth-time behaviors;
  // once fully loaded, `revalidateAll` still keeps mutations/passive refreshes
  // complete. Progressive pagination retains SWR's first-page revalidation.
  const [revalidateAllPages, setRevalidateAllPages] = useState(false)
  const { pages, isLoading, isRefreshing, error, hasNext, loadNext, refresh } = useInfiniteQuery('/agent-sessions', {
    query,
    limit: pageSize,
    enabled,
    swrOptions: { revalidateAll: revalidateAllPages, revalidateFirstPage: !loadAll }
  })
  // Cache key includes the query, so reorder operates on the same key.
  const { applyReorderedList } = useReorder('/agent-sessions', { query, infinite: { limit: pageSize } })

  // AgentSessionService returns sessions pinned-first (by `pin.orderKey`) then by
  // the selected sort key and `id`. The `/pins` map is composed in the renderer
  // for row indicators, toggle handling, and display grouping/sorting that
  // promotes pinned sessions.
  const flatSessions = useInfiniteFlatItems(pages)
  const sessions = useStructurallySharedSessions(flatSessions)
  const {
    data: pinList,
    isLoading: isPinsLoading,
    isRefreshing: isPinsRefreshing,
    refetch: refetchPins
  } = useQuery('/pins', { query: SESSION_PINS_QUERY, enabled })
  useDataChange('/pins', () => {
    if (enabled !== false) void refetchPins()
  })
  const pinIdBySessionId = useMemo(
    () => new Map(Array.isArray(pinList) ? pinList.map((p) => [p.entityId, p.id] as const) : []),
    [pinList]
  )
  const pinIdBySessionIdRef = useRef(pinIdBySessionId)
  pinIdBySessionIdRef.current = pinIdBySessionId
  const readSessionListItems = useCallback((): SessionListItem[] => {
    const loadedPages = readCache<CursorPaginationResponse<AgentSessionEntity>[]>('/agent-sessions', query, {
      limit: pageSize
    })
    const pins = readCache<Pin[]>('/pins', SESSION_PINS_QUERY)
    const pinnedIds = new Set(pins?.map((pin) => pin.entityId))
    return (loadedPages ?? []).flatMap((page) =>
      page.items.map((session) => ({ ...session, pinned: pinnedIds.has(session.id) }))
    )
  }, [pageSize, query, readCache])
  const total = sessions.length
  const hasMore = hasNext
  const isFullyLoaded = !loadAll || (!isLoading && !hasMore)
  const isLoadingAll = isLoading || (loadAll && hasMore)
  const isLoadingMore = isRefreshing && pages.length > 1

  useEffect(() => {
    setRevalidateAllPages(loadAll && isFullyLoaded)
  }, [loadAll, isFullyLoaded])

  useEffect(() => {
    if (loadAll && hasMore && !isLoading && !isRefreshing) {
      loadNext()
    }
  }, [loadAll, hasMore, isLoading, isRefreshing, loadNext])

  const reload = useCallback(() => refresh(), [refresh])
  const refreshFromDataChange = useCallback(() => {
    if (enabled !== false) void refresh()
  }, [enabled, refresh])
  useDataChange('/agent-sessions', refreshFromDataChange)

  const loadMore = useCallback(() => {
    if (!isLoadingMore && hasMore) {
      loadNext()
    }
  }, [hasMore, isLoadingMore, loadNext])

  const { trigger: createTrigger } = useMutation('POST', '/agent-sessions', {
    refresh: ['/agent-sessions', '/agent-workspaces']
  })
  const createSession = useCallback(
    async (form: CreateSessionForm): Promise<AgentSessionEntity | null> => {
      if (!agentId) {
        toast.error(t('agent.session.create.error.failed'))
        return null
      }
      let result: AgentSessionEntity
      try {
        result = await createTrigger({
          body: {
            agentId,
            name: form.name,
            description: form.description,
            model: form.model,
            workspace: form.workspace
          }
        })
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.session.create.error.failed')))
        return null
      }

      await refresh().catch((error) => {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.session.get.error.failed')))
      })

      return result
    },
    [agentId, createTrigger, refresh, t]
  )

  const deleteSessionWithOutcome = useDeleteSessionWithOutcome(invalidate)
  const deleteSession = useCallback(
    async (id: string, options?: DeleteSessionOutcomeOptions): Promise<boolean> =>
      (await deleteSessionWithOutcome(id, options)).status === 'succeeded',
    [deleteSessionWithOutcome]
  )

  const restoreSession = useCallback(
    async (id: string): Promise<AgentSessionEntity> => {
      const session = await ipcApi.request('ai.agent.session.restore', { sessionId: id })
      try {
        // Inactive detail queries cannot revalidate a cached NOT_FOUND after undo.
        await writeCache(`/agent-sessions/${id}`, session)
        await invalidate(['/agent-sessions', `/agent-sessions/${id}`, '/agents/*'])
      } catch (error) {
        logger.warn('Failed to refresh after restoring Agent Session', error as Error, { sessionId: id })
      }
      logger.info('Restored Agent Session', { sessionId: id })
      return session
    },
    [invalidate, writeCache]
  )

  const deleteSessions = useCallback(
    async (ids: string[]): Promise<DeleteAgentSessionsResult | null> => {
      try {
        const result = await ipcApi.request('ai.agent.session.delete', { sessionIds: ids })
        closeConversationTabs('agents', result.deletedIds)
        try {
          await invalidate(['/agent-sessions', '/agent-workspaces', '/pins', '/agent-channels'])
        } catch (error) {
          logger.warn('Failed to refresh after deleting Agent Sessions', error as Error, {
            sessionIds: result.deletedIds
          })
        }
        return result
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.session.delete.error.failed')))
        return null
      }
    },
    [closeConversationTabs, invalidate, t]
  )

  const reorderSessions = useCallback(
    async (reorderedList: AgentSessionEntity[]) => {
      try {
        await applyReorderedList(reorderedList)
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.session.reorder.error.failed')))
      }
    },
    [applyReorderedList, t]
  )

  const { trigger: reorderTrigger } = useMutation('PATCH', '/agent-sessions/:id/order', {
    refresh: ['/agent-sessions']
  })
  const { trigger: moveTrigger } = useMutation('POST', '/agent-sessions/:sessionId/move')
  const reorderSession = useCallback(
    async (id: string, anchor: OrderRequest): Promise<boolean> => {
      try {
        await reorderTrigger({ params: { id }, body: anchor })
        return true
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.session.reorder.error.failed')))
        return false
      }
    },
    [reorderTrigger, t]
  )
  const moveSession = useCallback(
    async (id: string, { groupId, anchor }: { groupId?: string | null; anchor: OrderRequest }): Promise<boolean> => {
      if (groupId === undefined) {
        return reorderSession(id, anchor)
      }

      try {
        const session = await moveTrigger({ params: { sessionId: id }, body: { groupId, order: anchor } })
        await writeCache(`/agent-sessions/${id}`, session)
        await invalidate(['/agent-sessions', `/agent-sessions/${id}`])
        return true
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.session.reorder.error.failed')))
        try {
          await invalidate(['/agent-sessions', `/agent-sessions/${id}`])
        } catch (refreshError) {
          logger.warn('Failed to refresh sessions after session move error', refreshError as Error, { sessionId: id })
        }
        return false
      }
    },
    [invalidate, moveTrigger, reorderSession, t, writeCache]
  )

  // Server returns pinned-first via the two-section cursor in
  // `AgentSessionService.listByCursor`, so pin-state changes affect `/agent-sessions`
  // page ordering, not just `/pins` membership. Refresh both keys so the
  // row visibly relocates after pin/unpin.
  const { trigger: pinTrigger } = useMutation('POST', '/pins', { refresh: ['/pins', '/agent-sessions'] })
  const { trigger: unpinTrigger } = useMutation('DELETE', '/pins/:id', { refresh: ['/pins', '/agent-sessions'] })
  const togglePin = useCallback(
    async (sessionId: string) => {
      const pinId = pinIdBySessionIdRef.current.get(sessionId)
      try {
        if (pinId) {
          await unpinTrigger({ params: { id: pinId } })
        } else {
          await pinTrigger({ body: { entityType: 'session', entityId: sessionId } })
        }
        return true
      } catch (error) {
        toast.error(formatErrorMessageWithPrefix(error, t('agent.session.update.error.failed')))
        return false
      }
    },
    [pinTrigger, unpinTrigger, t]
  )

  return {
    sessions,
    pinIdBySessionId,
    total,
    hasMore,
    error,
    isLoading,
    isLoadingMore,
    isValidating: isRefreshing,
    reload,
    loadMore,
    createSession,
    deleteSession,
    deleteSessionWithOutcome,
    deleteSessions,
    readSessionListItems,
    restoreSession,
    moveSession,
    reorderSession,
    reorderSessions,
    togglePin,
    isFullyLoaded,
    isLoadingAll,
    isPinsLoading,
    isPinsRefreshing
  }
}

/**
 * Patch session-level fields (`name`, `description`, `model`). Remaining
 * config fields (instructions, configuration, ...) live on the parent agent — use
 * {@link import('./useAgent').useUpdateAgent} for those. The workspace binding
 * is changed separately via {@link setSessionWorkspace} (only while empty), and
 * the owning agent via {@link reassignSessionAgent}.
 */
export const useUpdateSession = () => {
  const { t } = useTranslation()
  const invalidate = useInvalidateCache()
  const { trigger: updateTrigger } = useMutation('PATCH', '/agent-sessions/:sessionId', {
    // `args.params.sessionId` is always supplied by `updateSession` below.
    // The non-null assertion mirrors useTopic.ts and crashes loud
    // if the contract is ever broken instead of silently producing
    // '/agent-sessions/undefined' (which would miss every cache entry).
    refresh: ({ args }) => ['/agent-sessions', `/agent-sessions/${args!.params.sessionId}`]
  })
  const { trigger: switchHandoffTrigger } = useMutation('POST', '/agent-sessions/:sessionId/model-switch', {
    refresh: ({ args }) => [
      '/agent-sessions',
      `/agent-sessions/${args!.params.sessionId}`,
      `/agent-sessions/${args!.params.sessionId}/messages/*`
    ]
  })
  const updateSession = useCallback(
    async (form: UpdateSessionForm, options?: UpdateAgentBaseOptions): Promise<AgentSessionEntity | undefined> => {
      try {
        const { id, ...patch } = form
        const result = await updateTrigger({ params: { sessionId: id }, body: patch })
        if (options?.showSuccessToast ?? true) {
          toast.success(t('common.update_success'))
        }
        return result
      } catch (error) {
        toast.error({ title: t('agent.session.update.error.failed'), description: getErrorMessage(error) })
        return undefined
      }
    },
    [updateTrigger, t]
  )

  /**
   * Replace a session's workspace. Backend rejects this once the session has
   * any message (only empty sessions may rebind), so callers should gate on an
   * untouched session.
   */
  const setSessionWorkspace = useCallback(
    async (id: string, workspace: SetAgentSessionWorkspaceDto): Promise<AgentSessionEntity | undefined> => {
      try {
        const session = await ipcApi.request('ai.agent.session.workspace.set', { sessionId: id, workspace })
        await invalidate(['/agent-sessions', `/agent-sessions/${id}`, '/agent-workspaces'])
        return session
      } catch (error) {
        toast.error({ title: t('agent.session.update.error.failed'), description: getErrorMessage(error) })
        return undefined
      }
    },
    [invalidate, t]
  )

  const switchModelWithHandoff = useCallback(
    async (id: string, body: ModelSwitchHandoff) => {
      try {
        return await switchHandoffTrigger({ params: { sessionId: id }, body })
      } catch (error) {
        toast.error({ title: t('agent.session.update.error.failed'), description: getErrorMessage(error) })
        return undefined
      }
    },
    [switchHandoffTrigger, t]
  )

  const reassignSessionAgent = useCallback(
    async (sessionId: string, agentId: string): Promise<AgentSessionEntity | undefined> => {
      try {
        const session = await ipcApi.request('ai.agent.session.reassign', { sessionId, agentId })
        await invalidate(['/agent-sessions', `/agent-sessions/${sessionId}`])
        return session
      } catch (error) {
        toast.error({ title: t('agent.session.update.error.failed'), description: getErrorMessage(error) })
        return undefined
      }
    },
    [invalidate, t]
  )

  return { updateSession, setSessionWorkspace, switchModelWithHandoff, reassignSessionAgent }
}

/**
 * Listens for `ai.agent.session.auto_renamed` and invalidates the
 * renamed session's SWR cache so the new name appears without manual refetch.
 */
export function useAgentSessionAutoRenameSync() {
  const invalidate = useInvalidateCache()

  useIpcOn(
    'ai.agent.session.auto_renamed',
    ({ sessionId }) => void invalidate(['/agent-sessions', `/agent-sessions/${sessionId}`])
  )
}
