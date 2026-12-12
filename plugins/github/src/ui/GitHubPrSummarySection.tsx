import { GitPullRequest } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { usePersistCache, usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import { type AgentSessionScope, useAgentSessionActions } from '@cherrystudio/plugin-sdk/ui/agent'

import type { GitHubRpcContract } from '../server/rpcContract'
import { setSelectedGitHubPr, subscribeGitHubWorkspaceRefresh } from './events'
import {
  dedupeSessionOverviewPrEntries,
  prDetailCache,
  prDetailCacheKey,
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

function parsePrKey(prKey: string): { readonly owner: string; readonly repo: string; readonly number: number } | null {
  const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(prKey)
  if (!match) return null
  const num = Number(match[3])
  return Number.isSafeInteger(num) && num > 0 ? { owner: match[1], repo: match[2], number: num } : null
}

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
export function GitHubPrSummarySection({ scope }: { readonly scope: AgentSessionScope }) {
  const { t } = usePluginTranslation()
  const client = usePluginRpcClient<GitHubRpcContract>()
  const { openRightPanel } = useAgentSessionActions()
  const [sessionsByPr] = usePersistCache<Record<string, readonly string[]>>('pr_agent_sessions', {})
  const workspacePath = scope.workspacePath
  const cacheKey = sessionPrListCacheKey(scope.sessionId, workspacePath)

  const boundPrRefs = useMemo(() => {
    const refs: Array<{ readonly owner: string; readonly repo: string; readonly number: number }> = []
    for (const [prKey, sessionIds] of Object.entries(sessionsByPr)) {
      if (!sessionIds.includes(scope.sessionId)) continue
      const parsed = parsePrKey(prKey)
      if (parsed) refs.push(parsed)
    }
    return refs
  }, [scope.sessionId, sessionsByPr])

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
          if (status.isGitHubRepo && status.ghInstalled && status.ghAuthenticated && status.pr) {
            const entry: SessionOverviewPrEntry = {
              owner: status.owner,
              repo: status.repo,
              number: status.pr.number,
              title: status.pr.title,
              state: status.pr.state,
              isDraft: status.pr.isDraft,
              checksFailed: status.pr.checksFailed,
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
              .map((ref) =>
                prDetailCache
                  .fetch(
                    prDetailCacheKey(ref.owner, ref.repo, ref.number),
                    async () => {
                      const detail = await client.inbox.detail({
                        owner: ref.owner,
                        repo: ref.repo,
                        number: ref.number,
                        force
                      })
                      if (!detail) throw new Error(`PR #${ref.number} not found`)
                      return detail
                    },
                    { force }
                  )
                  .catch(() => null)
              )
          )
          for (const detail of details) {
            if (!detail) continue
            const entryKey = sessionOverviewPrKey(detail)
            if (seen.has(entryKey)) continue
            seen.add(entryKey)
            const checksFailed = detail.checks.filter(
              (c) => c.normalizedState === 'FAILURE' || c.normalizedState === 'CANCELLED'
            ).length
            merged.push({
              owner: detail.owner,
              repo: detail.repo,
              number: detail.number,
              title: detail.title,
              state: detail.state,
              isDraft: detail.isDraft,
              checksFailed,
              reviewDecision: detail.reviewDecision
            })
          }
        }

        const deduped = dedupeSessionOverviewPrEntries(merged)
        sessionPrListCache.set(cacheKey, deduped)
        setEntries(deduped)
      } catch {
        if (!cached) setEntries([])
      }
    },
    [boundPrRefs, cacheKey, client, scope.sessionId, workspacePath]
  )

  useEffect(() => {
    void load(false)
  }, [load])

  useEffect(() => subscribeGitHubWorkspaceRefresh(workspacePath, () => void load(true)), [load, workspacePath])

  if (entries.length === 0) return null

  const visibleEntries = showAll ? entries : entries.slice(0, PREVIEW_ROW_LIMIT)
  const hasMore = entries.length > PREVIEW_ROW_LIMIT

  return (
    <section aria-label={t('details.pr.list_title')} className="border-t border-border-subtle px-3 py-2.5">
      <div className="mb-1.5 flex items-center gap-1.5">
        <span className="text-xs font-medium text-muted-foreground">{t('details.pr.list_title')}</span>
        <span className="text-xs text-foreground-tertiary tabular-nums">{entries.length}</span>
      </div>
      <div className="space-y-0.5">
        {visibleEntries.map((entry) => (
          <button
            key={sessionOverviewPrKey(entry)}
            type="button"
            title={`#${entry.number} ${entry.title}`}
            onClick={() => {
              setSelectedGitHubPr({
                workspacePath: workspacePath ?? undefined,
                owner: entry.owner,
                repo: entry.repo,
                number: entry.number
              })
              openRightPanel(GITHUB_PR_PANEL_ID)
            }}
            className="flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs transition-colors hover:bg-resource-list-row-hover focus-visible:bg-resource-list-row-hover focus-visible:outline-none">
            <GitPullRequest className={`size-3.5 shrink-0 ${getPrIconColor(entry)}`} strokeWidth={1.75} />
            <span className="shrink-0 font-medium text-foreground tabular-nums">#{entry.number}</span>
            <span className="min-w-0 flex-1 truncate text-foreground">{entry.title}</span>
          </button>
        ))}
      </div>
      {hasMore && (
        <button
          type="button"
          onClick={() => setShowAll((prev) => !prev)}
          className="mt-1 px-1.5 py-0.5 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:underline focus-visible:outline-none">
          {t(showAll ? 'details.pr.show_less' : 'details.pr.show_all')}
        </button>
      )}
    </section>
  )
}
