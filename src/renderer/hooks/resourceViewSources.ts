import { createContext, use, useCallback } from 'react'

import { dataApiService } from '@data/DataApiService'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'

import { useSessions } from './agent/useSession'

/**
 * Window-level data sources shared by every kept-alive agent route.
 *
 * The raw hook is mounted once by ResourceViewSourceProvider. Route pages read
 * the provider's progressive cold-start data, then its last complete snapshot
 * during background refreshes. This keeps first-page content responsive without
 * letting multiple kept-alive tabs start competing load-all chains. Event handlers
 * that need the list when they fire use `readSessionListItems`, which reads the
 * SWR cache directly and can be ahead of that snapshot during a refresh.
 */

/** Full agent-session page size — kept in one place so the rail and right panel never drift. */
const AGENT_SESSIONS_LOAD_ALL_PAGE_SIZE = 200

export function useRawAgentSessionsSource({ enabled }: { enabled?: boolean } = {}) {
  const [sort] = usePreference('agent.session.sort')
  const listSource = useSessions(undefined, {
    sort,
    loadAll: true,
    pageSize: AGENT_SESSIONS_LOAD_ALL_PAGE_SIZE,
    enabled
  })
  const loadLatestSession = useCallback(async (agentId?: string | null) => {
    const result =
      agentId === undefined
        ? await dataApiService.get('/agent-sessions/latest')
        : await dataApiService.get('/agent-sessions/latest', { query: { agentId: agentId ?? 'unlinked' } })
    return result.session
  }, [])
  const reuseOrCreateSession = useCallback(
    async (agentId: string, workspace: AgentSessionWorkspaceSource, excludeSessionId?: string) => {
      return ipcApi.request('ai.agent.session.reuse_or_create', {
        agentId,
        workspace,
        ...(excludeSessionId ? { excludeSessionId } : {})
      })
    },
    []
  )

  return { ...listSource, loadLatestSession, reuseOrCreateSession }
}

type RawAgentSessionsSource = ReturnType<typeof useRawAgentSessionsSource>

/**
 * A background refresh that failed while a committed snapshot is still on
 * screen. It is deliberately separate from `error`: the snapshot stays served
 * (blowing a good list away into an error panel is worse), but the failure must
 * not be silent — nothing retries on its own, so the list would otherwise stay
 * stale for the window's lifetime with no visible cause.
 */
type RefreshError = { refreshError: RawAgentSessionsSource['error'] }

export type AgentSessionsSource = Pick<
  RawAgentSessionsSource,
  | 'sessions'
  | 'pinIdBySessionId'
  | 'hasMore'
  | 'error'
  | 'isLoading'
  | 'isLoadingMore'
  | 'isValidating'
  | 'reload'
  | 'deleteSession'
  | 'deleteSessionWithOutcome'
  | 'deleteSessions'
  | 'readSessionListItems'
  | 'restoreSession'
  | 'moveSession'
  | 'reorderSession'
  | 'togglePin'
  | 'isFullyLoaded'
  | 'isLoadingAll'
  | 'isPinsLoading'
  | 'loadLatestSession'
  | 'reuseOrCreateSession'
> &
  RefreshError

export const AgentSessionsSourceContext = createContext<AgentSessionsSource | null>(null)

export function useAgentSessionsSource(): AgentSessionsSource {
  const source = use(AgentSessionsSourceContext)
  if (!source) {
    throw new Error('useAgentSessionsSource must be used within ResourceViewSourceProvider')
  }
  return source
}
