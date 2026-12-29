import { GitPullRequest } from 'lucide-react'
import { type ReactNode, useMemo, useState } from 'react'

import { usePersistCache, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import { type AgentSessionScope, useAgentSessionActions } from '@cherrystudio/plugin-sdk/ui/agent'

import { getSessionBoundPrs, setSelectedGitHubPr } from './events'
import { dedupeSessionOverviewPrEntries, type SessionOverviewPrEntry, sessionOverviewPrKey } from './githubDataCache'
import {
  useSessionBoundPrDetailsQuery,
  useWorkspaceGitHubStatusQuery,
  workspaceStatusToOverviewEntry
} from './githubQueries'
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
 * workspace branch or PR-agent session bindings) using shared host-managed queries.
 */
export function GitHubPrSummarySection({
  scope,
  renderSection
}: {
  readonly scope: AgentSessionScope
  readonly renderSection?: (body: ReactNode, count?: ReactNode) => ReactNode
}) {
  const { t } = usePluginTranslation()
  const { openRightPanel } = useAgentSessionActions()
  const [sessionsByPr] = usePersistCache<Readonly<Record<string, readonly string[]>>>(
    'pr_agent_sessions',
    EMPTY_SESSIONS_BY_PR
  )
  const workspacePath = scope.workspacePath
  const boundPrRefs = useMemo(() => getSessionBoundPrs(sessionsByPr, scope.sessionId), [scope.sessionId, sessionsByPr])

  const workspaceQuery = useWorkspaceGitHubStatusQuery(workspacePath, scope.sessionId)
  const boundQuery = useSessionBoundPrDetailsQuery(boundPrRefs)

  const entries = useMemo(() => {
    const merged: SessionOverviewPrEntry[] = []
    const workspaceEntry = workspaceStatusToOverviewEntry(workspaceQuery.data)
    if (workspaceEntry) merged.push(workspaceEntry)
    if (boundQuery.data && boundQuery.data.length > 0) merged.push(...boundQuery.data)
    return dedupeSessionOverviewPrEntries(merged)
  }, [boundQuery.data, workspaceQuery.data])

  const scopeKey = `${scope.sessionId}\0${workspacePath ?? ''}`
  const [syncedScopeKey, setSyncedScopeKey] = useState(scopeKey)
  const [showAll, setShowAll] = useState(false)

  if (syncedScopeKey !== scopeKey) {
    setSyncedScopeKey(scopeKey)
    setShowAll(false)
  }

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
