import { GitPullRequest } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'

import { usePersistCache, usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import { type AgentSessionScope, useAgentSessionActions } from '@cherrystudio/plugin-sdk/ui/agent'

import type { GitHubRpcContract } from '../server/rpcContract'
import {
  getSessionBoundPrs,
  setSelectedGitHubPr,
  subscribeGitHubWorkspaceRefresh,
  useVcsTargetBranchChanged
} from './events'
import {
  countPullRequestChecksByState,
  dedupeSessionOverviewPrEntries,
  fetchWorkspaceStatusFresh,
  markSessionPrListStale,
  markWorkspaceStatusStale,
  type SessionOverviewPrEntry,
  sessionOverviewPrKey,
  sessionPrListCache,
  sessionPrListCacheKey,
  workspaceStatusCache,
  workspaceStatusCacheKey
} from './githubDataCache'
import { MERGED_TEXT_CLASS } from './githubVisuals'

export const GITHUB_PR_PANEL_ID = 'github-pr'
const PREVIEW_ROW_LIMIT = 4
const EMPTY_SESSIONS_BY_PR: Readonly<Record<string, readonly string[]>> = {}

function getPrIconColor(entry: SessionOverviewPrEntry): string {
  if (entry.state === 'MERGED') return MERGED_TEXT_CLASS
  if (entry.state === 'CLOSED') return 'text-error'
  if (entry.checksFailed > 0) return 'text-error'
  if (entry.isDraft) return 'text-muted-foreground'
  return 'text-success'
}

/**
 * Displays pull requests associated with the active Agent session (from the
 * workspace branch or PR-agent session bindings) using an SWR cache so toggling
 * Overview or switching sessions renders immediately without refetch flashes.
 */
export function GitHubPrSummarySection({
  scope,
  renderSection
}: {
  readonly scope: AgentSessionScope
  readonly renderSection?: (body: ReactNode, count?: ReactNode) => ReactNode
}) {
  const { t } = usePluginTranslation()
  const client = usePluginRpcClient<GitHubRpcContract>()
  const { openRightPanel } = useAgentSessionActions()
  const [sessionsByPr] = usePersistCache<Readonly<Record<string, readonly string[]>>>(
    'pr_agent_sessions',
    EMPTY_SESSIONS_BY_PR
  )
  const workspacePath = scope.workspacePath
  const cacheKey = sessionPrListCacheKey(scope.sessionId, workspacePath)

  const boundPrRefs = useMemo(() => getSessionBoundPrs(sessionsByPr, scope.sessionId), [scope.sessionId, sessionsByPr])

  const [entries, setEntries] = useState<readonly SessionOverviewPrEntry[]>(
    () => sessionPrListCache.get(cacheKey)?.value ?? []
  )
  const [syncedKey, setSyncedKey] = useState(cacheKey)
  const [showAll, setShowAll] = useState(false)

  if (syncedKey !== cacheKey) {
    setSyncedKey(cacheKey)
    setShowAll(false)
    setEntries(sessionPrListCache.get(cacheKey)?.value ?? [])
  }

  const load = useCallback(
    async (force = false) => {
      if (!workspacePath && boundPrRefs.length === 0) {
        setEntries([])
        return
      }
      const cached = sessionPrListCache.get(cacheKey)
      if (cached) {
        setEntries(cached.value)
        if (!force && !cached.isStale) return
      }
      const startGeneration = sessionPrListCache.getGeneration()

      try {
        const merged: SessionOverviewPrEntry[] = []
        const seen = new Set<string>()

        if (workspacePath) {
          const shouldForce = force || Boolean(cached?.isStale)
          const statusKey = workspaceStatusCacheKey(workspacePath, scope.sessionId)
          const fetcher = () =>
            client.workspace.status({ workspacePath, sessionId: scope.sessionId, force: shouldForce })
          const status = shouldForce
            ? await fetchWorkspaceStatusFresh(statusKey, fetcher)
            : await workspaceStatusCache.fetch(statusKey, fetcher)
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

        if (boundPrRefs.length > 0) {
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

        if (sessionPrListCache.getGeneration() !== startGeneration) return
        const deduped = dedupeSessionOverviewPrEntries(merged)
        sessionPrListCache.set(cacheKey, deduped)
        setEntries(deduped)
      } catch {
        if (sessionPrListCache.getGeneration() !== startGeneration) return
        if (!cached) setEntries([])
      }
    },
    [boundPrRefs, cacheKey, client, scope.sessionId, workspacePath]
  )

  useEffect(() => {
    void load(false)
  }, [load])

  useEffect(
    () =>
      subscribeGitHubWorkspaceRefresh(workspacePath, () => {
        if (workspacePath) markWorkspaceStatusStale(workspacePath, scope.sessionId)
        markSessionPrListStale(scope.sessionId, workspacePath)
        void load(false)
      }),
    [load, scope.sessionId, workspacePath]
  )

  useVcsTargetBranchChanged(workspacePath, scope.sessionId, () => {
    if (workspacePath) markWorkspaceStatusStale(workspacePath, scope.sessionId)
    markSessionPrListStale(scope.sessionId, workspacePath)
    void load(true)
  })

  if (entries.length === 0) return null

  const visibleEntries = showAll ? entries : entries.slice(0, PREVIEW_ROW_LIMIT)
  const hasMore = entries.length > PREVIEW_ROW_LIMIT

  const body = (
    <>
      <div className="space-y-0.5">
        {visibleEntries.map((entry) => (
          <button
            key={sessionOverviewPrKey(entry)}
            type="button"
            title={`#${entry.number} ${entry.title}`}
            onClick={() => {
              setSelectedGitHubPr({
                workspacePath: workspacePath ?? undefined,
                host: entry.host,
                owner: entry.owner,
                repo: entry.repo,
                number: entry.number
              })
              openRightPanel(GITHUB_PR_PANEL_ID)
            }}
            className="flex w-full min-w-0 items-center gap-1.5 rounded-md py-1 text-left text-xs transition-colors hover:bg-resource-list-row-hover focus-visible:bg-resource-list-row-hover focus-visible:outline-none">
            <GitPullRequest className={`size-3.5 shrink-0 ${getPrIconColor(entry)}`} strokeWidth={1.5} />
            <span className="shrink-0 font-normal tabular-nums">#{entry.number}</span>
            <span className="min-w-0 flex-1 truncate">{entry.title}</span>
          </button>
        ))}
      </div>
      {hasMore && (
        <button
          type="button"
          onClick={() => setShowAll((prev) => !prev)}
          className="mt-1 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:underline focus-visible:outline-none">
          {t(showAll ? 'details.pr.show_less' : 'details.pr.show_all')}
        </button>
      )}
    </>
  )
  return renderSection ? renderSection(body, entries.length) : body
}
