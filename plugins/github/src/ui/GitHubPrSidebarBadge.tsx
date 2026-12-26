import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { usePersistCache, usePluginRpcClient } from '@cherrystudio/plugin-sdk/ui'
import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'

import type { GitHubRpcContract } from '../server/rpcContract'
import { getSessionBoundPrs, subscribeGitHubWorkspaceRefresh, useVcsTargetBranchChanged } from './events'
import {
  clearGhUnavailableBackoff,
  countPullRequestChecksByState,
  dedupeSessionOverviewPrEntries,
  fetchWorkspaceStatusFresh,
  isGhUnavailableBackoffActive,
  markGhUnavailableBackoff,
  markSessionPrListStale,
  markWorkspaceStatusStale,
  scheduleSidebarPrFetch,
  type SessionOverviewPrEntry,
  sessionOverviewPrKey,
  sessionPrListCache,
  sessionPrListCacheKey,
  subscribeGitHubPrCacheReset,
  workspaceStatusCache,
  workspaceStatusCacheKey
} from './githubDataCache'
import { PrStateIcon } from './githubVisuals'

const EMPTY_SESSIONS_BY_PR: Readonly<Record<string, readonly string[]>> = {}
const EMPTY_ENTRIES: readonly SessionOverviewPrEntry[] = []
const EMPTY_BOUND_PR_REFS: ReturnType<typeof getSessionBoundPrs> = []

function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => {})
    return Promise.reject(new DOMException('Aborted', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

function getCheckStatusDotClass(entry: SessionOverviewPrEntry): string | null {
  if (entry.state !== 'OPEN') return null
  if (entry.checksFailed > 0) return 'bg-error'
  if ((entry.checksPending ?? 0) > 0) return 'bg-warning'
  if ((entry.checksPassed ?? 0) > 0) return 'bg-success'
  return null
}

function readInitialEntries(
  cacheKey: string,
  workspacePath: string | null,
  sessionId: string
): readonly SessionOverviewPrEntry[] {
  const listCached = sessionPrListCache.get(cacheKey)
  if (listCached) return listCached.value
  if (workspacePath) {
    const statusCached = workspaceStatusCache.get(workspaceStatusCacheKey(workspacePath, sessionId))
    if (
      statusCached?.value.isGitHubRepo &&
      statusCached.value.ghInstalled &&
      statusCached.value.ghAuthenticated &&
      statusCached.value.pr
    ) {
      const pr = statusCached.value.pr
      return [
        {
          host: statusCached.value.host,
          owner: statusCached.value.owner,
          repo: statusCached.value.repo,
          number: pr.number,
          title: pr.title,
          state: pr.state,
          isDraft: pr.isDraft,
          checksFailed: pr.checksFailed,
          checksPending: pr.checksPending,
          checksPassed: pr.checksPassed,
          reviewDecision: pr.reviewDecision
        }
      ]
    }
  }
  return EMPTY_ENTRIES
}

/**
 * Compact sidebar badge showing the primary GitHub PR state and CI dot for a
 * session from workspace branch detection and existing PR-agent session bindings.
 */
export function GitHubPrSidebarBadge({ scope }: { readonly scope: AgentSessionScope }) {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const [sessionsByPr] = usePersistCache<Readonly<Record<string, readonly string[]>>>(
    'pr_agent_sessions',
    EMPTY_SESSIONS_BY_PR
  )
  const workspacePath = scope.workspacePath
  const cacheKey = sessionPrListCacheKey(scope.sessionId, workspacePath)
  const boundPrRefs = useMemo(() => {
    const refs = getSessionBoundPrs(sessionsByPr, scope.sessionId)
    return refs.length === 0 ? EMPTY_BOUND_PR_REFS : refs
  }, [scope.sessionId, sessionsByPr])

  const [entries, setEntries] = useState<readonly SessionOverviewPrEntry[]>(() =>
    readInitialEntries(cacheKey, workspacePath, scope.sessionId)
  )
  const [syncedKey, setSyncedKey] = useState(cacheKey)

  const clearEntries = useCallback(() => {
    setEntries((prev) => (prev.length === 0 ? prev : EMPTY_ENTRIES))
  }, [])

  if (syncedKey !== cacheKey) {
    setSyncedKey(cacheKey)
    setEntries(readInitialEntries(cacheKey, workspacePath, scope.sessionId))
  }

  const load = useCallback(
    (signal: AbortSignal, force = false) => {
      if (!workspacePath && boundPrRefs.length === 0) {
        clearEntries()
        return
      }
      const cached = sessionPrListCache.get(cacheKey)
      if (cached) {
        setEntries(cached.value)
        if (!force && !cached.isStale) return
      }
      if (!force && isGhUnavailableBackoffActive()) return
      const startGeneration = sessionPrListCache.getGeneration()

      void scheduleSidebarPrFetch(async () => {
        if (signal.aborted || sessionPrListCache.getGeneration() !== startGeneration) return
        if (!force && isGhUnavailableBackoffActive()) return

        try {
          const merged: SessionOverviewPrEntry[] = []
          const seen = new Set<string>()

          if (workspacePath) {
            const shouldForce = force || Boolean(cached?.isStale)
            const statusKey = workspaceStatusCacheKey(workspacePath, scope.sessionId)
            const fetcher = () =>
              client.workspace.status(
                { workspacePath, sessionId: scope.sessionId, force: shouldForce },
                shouldForce ? undefined : { signal }
              )
            const status = await awaitWithSignal(
              shouldForce
                ? fetchWorkspaceStatusFresh(statusKey, fetcher)
                : workspaceStatusCache.fetch(statusKey, fetcher),
              signal
            )
            if (signal.aborted || sessionPrListCache.getGeneration() !== startGeneration) return
            if (status.isGitHubRepo) {
              if (!status.ghInstalled || !status.ghAuthenticated) {
                markGhUnavailableBackoff()
              } else {
                clearGhUnavailableBackoff()
              }
            }
            if (status.isGitHubRepo && status.ghInstalled && status.ghAuthenticated && status.pr) {
              const entry: SessionOverviewPrEntry = {
                host: status.host,
                owner: status.owner,
                repo: status.repo,
                number: status.pr.number,
                title: status.pr.title,
                state: status.pr.state,
                isDraft: status.pr.isDraft,
                checksFailed: status.pr.checksFailed,
                checksPending: status.pr.checksPending,
                checksPassed: status.pr.checksPassed,
                reviewDecision: status.pr.reviewDecision
              }
              seen.add(sessionOverviewPrKey(entry))
              merged.push(entry)
            }
          }

          if (boundPrRefs.length > 0 && !isGhUnavailableBackoffActive()) {
            const details = await Promise.all(
              boundPrRefs
                .filter((ref) => !seen.has(sessionOverviewPrKey(ref)))
                .map(async (ref) => {
                  const detail = await client.inbox
                    .detail(
                      {
                        ...(ref.host ? { host: ref.host } : {}),
                        owner: ref.owner,
                        repo: ref.repo,
                        number: ref.number,
                        force
                      },
                      { signal }
                    )
                    .catch(() => null)
                  return detail ? { detail, boundHost: ref.host } : null
                })
            )
            if (signal.aborted || sessionPrListCache.getGeneration() !== startGeneration) return
            for (const resolved of details) {
              if (!resolved) continue
              const { detail, boundHost } = resolved
              const entryHost = detail.host ?? boundHost
              const entryKey = sessionOverviewPrKey({
                host: entryHost,
                owner: detail.owner,
                repo: detail.repo,
                number: detail.number
              })
              if (seen.has(entryKey)) continue
              seen.add(entryKey)
              merged.push({
                host: entryHost,
                owner: detail.owner,
                repo: detail.repo,
                number: detail.number,
                title: detail.title,
                state: detail.state,
                isDraft: detail.isDraft,
                ...countPullRequestChecksByState(detail.checks),
                reviewDecision: detail.reviewDecision
              })
            }
          }

          if (signal.aborted || sessionPrListCache.getGeneration() !== startGeneration) return
          const deduped = dedupeSessionOverviewPrEntries(merged)
          sessionPrListCache.set(cacheKey, deduped)
          setEntries(deduped)
        } catch {
          if (signal.aborted || sessionPrListCache.getGeneration() !== startGeneration) return
          if (!cached) clearEntries()
        }
      }, signal)
    },
    [boundPrRefs, cacheKey, clearEntries, client, scope.sessionId, workspacePath]
  )

  const activeRefreshControllerRef = useRef<AbortController | null>(null)

  const scheduleRefresh = useCallback(
    (force: boolean) => {
      activeRefreshControllerRef.current?.abort()
      const controller = new AbortController()
      activeRefreshControllerRef.current = controller
      load(controller.signal, force)
    },
    [load]
  )

  useEffect(() => {
    scheduleRefresh(false)
    return () => {
      activeRefreshControllerRef.current?.abort()
      activeRefreshControllerRef.current = null
    }
  }, [scheduleRefresh])

  useEffect(() => {
    return subscribeGitHubWorkspaceRefresh(workspacePath, () => {
      clearGhUnavailableBackoff()
      if (workspacePath) markWorkspaceStatusStale(workspacePath, scope.sessionId)
      markSessionPrListStale(scope.sessionId, workspacePath)
      scheduleRefresh(false)
    })
  }, [scheduleRefresh, scope.sessionId, workspacePath])

  useEffect(
    () =>
      subscribeGitHubPrCacheReset(() => {
        activeRefreshControllerRef.current?.abort()
        activeRefreshControllerRef.current = null
        clearEntries()
      }),
    [clearEntries]
  )

  useVcsTargetBranchChanged(workspacePath, scope.sessionId, () => {
    clearGhUnavailableBackoff()
    if (workspacePath) markWorkspaceStatusStale(workspacePath, scope.sessionId)
    markSessionPrListStale(scope.sessionId, workspacePath)
    scheduleRefresh(true)
  })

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
