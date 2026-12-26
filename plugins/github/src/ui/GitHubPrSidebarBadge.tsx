import { useCallback, useMemo } from 'react'

import { usePersistCache } from '@cherrystudio/plugin-sdk/ui'
import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'

import type { WorkspaceGitHubStatus } from '../server/rpcContract'
import { getSessionBoundPrs } from './events'
import {
  clearGhUnavailableBackoff,
  dedupeSessionOverviewPrEntries,
  isGhUnavailableBackoffActive,
  markGhUnavailableBackoff,
  scheduleSidebarPrFetch,
  type SessionOverviewPrEntry
} from './githubDataCache'
import {
  useSessionBoundPrDetailsQuery,
  useWorkspaceGitHubStatusQuery,
  workspaceStatusToOverviewEntry
} from './githubQueries'
import { PrStateIcon } from './githubVisuals'

const EMPTY_SESSIONS_BY_PR: Readonly<Record<string, readonly string[]>> = {}
const EMPTY_BOUND_PR_REFS: ReturnType<typeof getSessionBoundPrs> = []

function getCheckStatusDotClass(entry: SessionOverviewPrEntry): string | null {
  if (entry.state !== 'OPEN') return null
  if (entry.checksFailed > 0) return 'bg-error'
  if ((entry.checksPending ?? 0) > 0) return 'bg-warning'
  if ((entry.checksPassed ?? 0) > 0) return 'bg-success'
  return null
}

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      }
    )
  })
}

function runQueuedSidebarFetch<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    void scheduleSidebarPrFetch(async () => {
      if (signal.aborted) {
        if (!settled) {
          settled = true
          reject(new DOMException('Aborted', 'AbortError'))
        }
        return
      }
      try {
        const value = await awaitWithSignal(run(), signal)
        if (!settled) {
          settled = true
          resolve(value)
        }
      } catch (error) {
        if (!settled) {
          settled = true
          reject(error)
        }
      }
    }, signal).then(() => {
      if (!settled) {
        settled = true
        reject(new DOMException('Aborted', 'AbortError'))
      }
    })
  })
}

/**
 * Compact sidebar badge showing the primary GitHub PR state and CI dot for a
 * session from shared host-managed queries across workspace and PR-agent bindings.
 */
export function GitHubPrSidebarBadge({ scope }: { readonly scope: AgentSessionScope }) {
  const [sessionsByPr] = usePersistCache<Readonly<Record<string, readonly string[]>>>(
    'pr_agent_sessions',
    EMPTY_SESSIONS_BY_PR
  )
  const workspacePath = scope.workspacePath
  const boundPrRefs = useMemo(() => {
    const refs = getSessionBoundPrs(sessionsByPr, scope.sessionId)
    return refs.length === 0 ? EMPTY_BOUND_PR_REFS : refs
  }, [scope.sessionId, sessionsByPr])

  const runWorkspaceFetch = useCallback(
    (exec: () => Promise<WorkspaceGitHubStatus>, signal: AbortSignal) =>
      runQueuedSidebarFetch(async () => {
        const status = await exec()
        if (status.isGitHubRepo) {
          if (!status.ghInstalled || !status.ghAuthenticated) {
            markGhUnavailableBackoff()
          } else {
            clearGhUnavailableBackoff()
          }
        }
        return status
      }, signal),
    []
  )

  const runBoundFetch = useCallback(
    (exec: () => Promise<readonly SessionOverviewPrEntry[]>, signal: AbortSignal) =>
      runQueuedSidebarFetch(exec, signal),
    []
  )

  const backoffActive = isGhUnavailableBackoffActive()
  const workspaceQuery = useWorkspaceGitHubStatusQuery(workspacePath, scope.sessionId, {
    enabled: Boolean(workspacePath) && !backoffActive,
    runFetch: runWorkspaceFetch
  })
  const boundQuery = useSessionBoundPrDetailsQuery(boundPrRefs, {
    enabled: boundPrRefs.length > 0 && !backoffActive,
    runFetch: runBoundFetch
  })

  const entries = useMemo(() => {
    const merged: SessionOverviewPrEntry[] = []
    const workspaceEntry = workspaceStatusToOverviewEntry(workspaceQuery.data)
    if (workspaceEntry) merged.push(workspaceEntry)
    if (boundQuery.data && boundQuery.data.length > 0) merged.push(...boundQuery.data)
    return dedupeSessionOverviewPrEntries(merged)
  }, [boundQuery.data, workspaceQuery.data])

  if (entries.length === 0) return null

  const primary = entries[0]
  const checkDotClass = getCheckStatusDotClass(primary)

  return (
    <span
      data-testid="github-pr-sidebar-badge"
      title={`#${primary.number} ${primary.title}`}
      className="inline-flex shrink-0 items-center gap-0.5 rounded bg-secondary px-1 py-0 text-[10.5px] leading-4 text-secondary-foreground tabular-nums">
      <PrStateIcon state={primary.state} isDraft={primary.isDraft} className="size-3 shrink-0" />
      <span>#{primary.number}</span>
      {checkDotClass && <span aria-hidden="true" className={`ml-0.5 size-1.5 rounded-full ${checkDotClass}`} />}
      {entries.length > 1 && <span className="text-foreground-tertiary">+{entries.length - 1}</span>}
    </span>
  )
}
