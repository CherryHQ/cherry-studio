import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { usePersistCache, usePluginRpcClient } from '@cherrystudio/plugin-sdk/ui'
import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'

import type { GitHubRpcContract, PullRequestCheck } from '../server/rpcContract'
import { getSessionBoundPrs, subscribeGitHubWorkspaceRefresh, useVcsTargetBranchChanged } from './events'
import {
  clearGhUnavailableBackoff,
  dedupeSessionOverviewPrEntries,
  isGhUnavailableBackoffActive,
  markGhUnavailableBackoff,
  scheduleSidebarPrFetch,
  type SessionOverviewPrEntry,
  sessionOverviewPrKey,
  sessionPrListCache,
  sessionPrListCacheKey,
  subscribeGitHubCacheCleared,
  workspaceStatusCache,
  workspaceStatusCacheKey
} from './githubDataCache'
import { PrStateIcon } from './githubVisuals'

function countChecksByState(checks: readonly PullRequestCheck[]): {
  readonly checksFailed: number
  readonly checksPending: number
  readonly checksPassed: number
} {
  let checksFailed = 0
  let checksPending = 0
  let checksPassed = 0
  for (const check of checks) {
    if (check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED') checksFailed += 1
    else if (check.normalizedState === 'PENDING') checksPending += 1
    else if (check.normalizedState === 'SUCCESS') checksPassed += 1
  }
  return { checksFailed, checksPending, checksPassed }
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
  return []
}

/**
 * Compact sidebar badge showing the primary GitHub PR state and CI dot for a
 * session from workspace branch detection and existing PR-agent session bindings.
 */
export function GitHubPrSidebarBadge({ scope }: { readonly scope: AgentSessionScope }) {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const [sessionsByPr] = usePersistCache<Record<string, readonly string[]>>('pr_agent_sessions', {})
  const workspacePath = scope.workspacePath
  const cacheKey = sessionPrListCacheKey(scope.sessionId, workspacePath)
  const boundPrRefs = useMemo(() => getSessionBoundPrs(sessionsByPr, scope.sessionId), [scope.sessionId, sessionsByPr])

  const [entries, setEntries] = useState<readonly SessionOverviewPrEntry[]>(() =>
    readInitialEntries(cacheKey, workspacePath, scope.sessionId)
  )
  const [syncedKey, setSyncedKey] = useState(cacheKey)

  if (syncedKey !== cacheKey) {
    setSyncedKey(cacheKey)
    setEntries(readInitialEntries(cacheKey, workspacePath, scope.sessionId))
  }

  const load = useCallback(
    (signal: AbortSignal, force = false) => {
      if (!workspacePath && boundPrRefs.length === 0) {
        setEntries([])
        return
      }
      const cached = sessionPrListCache.get(cacheKey)
      if (cached) {
        setEntries(cached.value)
        if (!force && !cached.isStale) return
      }
      if (!force && isGhUnavailableBackoffActive()) return

      void scheduleSidebarPrFetch(async () => {
        if (signal.aborted) return
        if (!force && isGhUnavailableBackoffActive()) return

        try {
          const merged: SessionOverviewPrEntry[] = []
          const seen = new Set<string>()

          if (workspacePath) {
            const shouldForce = force || Boolean(cached?.isStale)
            const status = await workspaceStatusCache.fetch(
              workspaceStatusCacheKey(workspacePath, scope.sessionId),
              () => client.workspace.status({ workspacePath, sessionId: scope.sessionId, force: shouldForce }),
              { force: shouldForce }
            )
            if (signal.aborted) return
            if (!status.ghInstalled || !status.ghAuthenticated) {
              markGhUnavailableBackoff()
            } else {
              clearGhUnavailableBackoff()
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
                    .detail({
                      ...(ref.host ? { host: ref.host } : {}),
                      owner: ref.owner,
                      repo: ref.repo,
                      number: ref.number,
                      force
                    })
                    .catch(() => null)
                  return detail ? { detail, boundHost: ref.host } : null
                })
            )
            if (signal.aborted) return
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
                ...countChecksByState(detail.checks),
                reviewDecision: detail.reviewDecision
              })
            }
          }

          const deduped = dedupeSessionOverviewPrEntries(merged)
          sessionPrListCache.set(cacheKey, deduped)
          if (!signal.aborted) setEntries(deduped)
        } catch {
          if (!signal.aborted && !cached) setEntries([])
        }
      }, signal)
    },
    [boundPrRefs, cacheKey, client, scope.sessionId, workspacePath]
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
      scheduleRefresh(true)
    })
  }, [scheduleRefresh, workspacePath])

  useEffect(
    () =>
      subscribeGitHubCacheCleared(() => {
        setEntries([])
      }),
    []
  )

  useVcsTargetBranchChanged(workspacePath, scope.sessionId, () => {
    clearGhUnavailableBackoff()
    if (workspacePath) workspaceStatusCache.delete(workspaceStatusCacheKey(workspacePath, scope.sessionId))
    sessionPrListCache.delete(cacheKey)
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
