import { GitPullRequest } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import { type AgentSessionScope, useAgentSessionActions } from '@cherrystudio/plugin-sdk/ui/agent'
import { AccordionContent, AccordionItem, AccordionTrigger, Button } from '@cherrystudio/ui'

import type { GitHubRpcContract, PullRequestSummary } from '../server/rpcContract'
import { subscribeGitHubWorkspaceRefresh } from './events'

export const GITHUB_PR_PANEL_ID = 'github-pr'

type Translate = (key: string, vars?: Record<string, unknown>) => string

function checksText(t: Translate, pr: PullRequestSummary): string {
  if (pr.checksFailed > 0) return t('details.pr.checks_failed', { count: pr.checksFailed })
  if (pr.checksPending > 0) return t('details.pr.checks_pending', { count: pr.checksPending })
  if (pr.checksTotal > 0) return t('details.pr.checks_passed')
  return ''
}

function reviewText(t: Translate, decision: PullRequestSummary['reviewDecision']): string {
  if (decision === 'APPROVED') return t('details.pr.review_approved')
  if (decision === 'CHANGES_REQUESTED') return t('details.pr.review_changes')
  if (decision === 'REVIEW_REQUIRED') return t('details.pr.review_required')
  return ''
}

/**
 * One-line status of the pull request opened from the session's current branch.
 * A pull request is branch scoped and outlives the session, so only the summary
 * lives here and the full PR view stays in its own right panel.
 */
export function GitHubPrSummarySection({ scope }: { readonly scope: AgentSessionScope }) {
  const { t } = usePluginTranslation()
  const client = usePluginRpcClient<GitHubRpcContract>()
  const { openRightPanel } = useAgentSessionActions()
  const workspacePath = scope.workspacePath
  const [pr, setPr] = useState<PullRequestSummary | null>(null)
  const [loaded, setLoaded] = useState(false)
  const latestWorkspaceRef = useRef<string | undefined>(workspacePath)
  const loadSeqRef = useRef(0)

  const load = useCallback(async () => {
    const targetWorkspace = workspacePath
    const seq = ++loadSeqRef.current
    if (!targetWorkspace) return
    try {
      const status = await client.workspace.status({ workspacePath: targetWorkspace })
      if (latestWorkspaceRef.current !== targetWorkspace || loadSeqRef.current !== seq) return
      setPr(status.pr)
    } catch {
      if (latestWorkspaceRef.current !== targetWorkspace || loadSeqRef.current !== seq) return
      setPr(null)
    } finally {
      if (latestWorkspaceRef.current === targetWorkspace && loadSeqRef.current === seq) {
        setLoaded(true)
      }
    }
  }, [client, workspacePath])

  useEffect(() => {
    latestWorkspaceRef.current = workspacePath
    loadSeqRef.current += 1
    setPr(null)
    setLoaded(false)
    void load()
  }, [load, workspacePath])

  useEffect(() => {
    return () => {
      latestWorkspaceRef.current = undefined
      loadSeqRef.current += 1
    }
  }, [])

  useEffect(() => subscribeGitHubWorkspaceRefresh(workspacePath, () => void load()), [load, workspacePath])

  if (!workspacePath || !loaded || !pr) return null

  const summary = [checksText(t, pr), reviewText(t, pr.reviewDecision)].filter(Boolean).join(' · ')
  const subtitle = `#${pr.number} ${pr.title}${pr.isDraft ? ` (${t('pr.state.draft')})` : ''}`

  return (
    <AccordionItem value="github-pr" className="mx-3 border-border-subtle last:border-0">
      <AccordionTrigger className="gap-2 py-2.5 text-xs font-medium">
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-2 text-muted-foreground [&>svg]:size-3.5 [&>svg]:shrink-0 [&>svg]:stroke-[1.5]">
            <GitPullRequest />
            <span className="shrink-0">{t('panel.title')}</span>
            <span className="ms-auto text-right text-xs font-normal tabular-nums">{summary}</span>
          </span>
          <span title={subtitle} className="mt-1 block truncate ps-5.5 text-muted-foreground">
            {subtitle}
          </span>
        </span>
      </AccordionTrigger>
      <AccordionContent className="pb-3">
        <Button size="sm" variant="outline" className="w-full" onClick={() => openRightPanel(GITHUB_PR_PANEL_ID)}>
          {t('header.menu.view_pr')}
        </Button>
      </AccordionContent>
    </AccordionItem>
  )
}
