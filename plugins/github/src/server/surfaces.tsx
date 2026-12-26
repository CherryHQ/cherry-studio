/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
import * as z from 'zod'

import { genUi, ui } from '@cherrystudio/plugin-sdk/gen-ui'
import type { SurfaceProvider, SurfaceDeclaration, SurfaceSnapshot } from '@cherrystudio/plugin-sdk/server'

import { countPullRequestChecksByState, getGitHubIdentityKey, reviewSettings, sessionOverviewPrKey } from '../review'
import type { GitHubAdapter } from './githubAdapter'
import { ExpectedGitHubRepoSchema, type PullRequestSummary } from './rpcContract'

export const reviewTarget = ExpectedGitHubRepoSchema.extend({ number: z.int().positive() })
export type ReviewTarget = z.infer<typeof reviewTarget>
type Row = ReviewTarget & Pick<PullRequestSummary, 'title' | 'checksFailed' | 'checksPending' | 'checksPassed'>
type Language = Readonly<Record<string, string>>
type Bindings = (sessionId: string, account: string) => Promise<readonly ReviewTarget[]>

function snapshot(rows: Row[], labels: Language): SurfaceSnapshot {
  if (!rows.length) return { actions: [] }
  const entries = rows.map((row) => {
    const { host, owner, repo, number, checksFailed, checksPending, checksPassed } = row
    const target = { host, owner, repo, number }
    const ref = host + '/' + owner + '/' + repo + '#' + number
    const tone = checksFailed ? 'error' : checksPending ? 'warning' : checksPassed ? 'success' : 'neutral'
    const key = checksFailed ? 'failure' : checksPending ? 'pending' : checksPassed ? 'success' : 'neutral'
    return { row, ref, target, tone, label: labels['pr.checks.state.' + key] } as const
  })
  const worst =
    entries.find((item) => item.tone === 'error') ?? entries.find((item) => item.tone === 'warning') ?? entries[0]
  const count = rows.reduce((n, row) => n + row.checksFailed, 0)
  return {
    badge: {
      tone: worst.tone,
      label: count ? labels['details.pr.checks_failed'].replace('{{count}}', String(count)) : worst.label
    },
    summary: genUi(
      <ui.Table
        id="pulls"
        columns={[
          { key: 'title', label: labels['panel.title'], width: 'fill', overflow: 'truncate', sort: 'text' },
          { key: 'checks', label: labels['pr.checks.section_title'], width: 'content' },
          { key: 'open', label: labels['details.pr.list_title'], width: 'content', sort: 'number' }
        ]}>
        {entries.map(({ ref, row, tone, label }) => (
          <ui.TableRow key={ref} id={ref} data={{ title: row.title, open: row.number }}>
            <ui.Text id={ref + '-title'} text={row.title} />
            <ui.Badge id={ref + '-checks'} label={label} tone={tone} />
            <ui.Button id={ref + '-open'} variant="outline" label={'#' + row.number} actionRef={ref} />
          </ui.TableRow>
        ))}
      </ui.Table>
    ),
    actions: entries.map(({ target, ref }) => ({ ref, target, route: 'detail' }))
  }
}

export function createReviewSurfaces(
  adapter: GitHubAdapter,
  bindings: Bindings,
  i18n: Readonly<Record<string, Language>>
): SurfaceProvider {
  const declaration: SurfaceDeclaration = {
    badge: { id: 'pr-status', label: 'sidebar.badge.pr_status.label' },
    summary: { id: 'reviews', label: 'details.pr.list_title' },
    header: { id: 'create', label: 'header.menu.create_pr', route: 'create' },
    routes: [
      { id: 'detail', label: 'panel.title' },
      { id: 'inbox', label: 'inbox.sidebar.title', launchpad: true },
      { id: 'issues', label: 'issues.sidebar.title', launchpad: true },
      { id: 'create', label: 'dialog.create_pr.title' }
    ],
    settings: { titleKey: 'plugin.title', schema: reviewSettings },
    i18n
  }
  const language = (locale: string) => i18n[locale.toLowerCase()] ?? i18n['en-us']
  const auth = async (signal: AbortSignal, force = false) =>
    getGitHubIdentityKey(await adapter.getAuthStatus(signal, force))
  const detail = async (target: ReviewTarget, signal: AbortSignal, force: boolean) => {
    const { owner, repo, number, host } = target
    const result = await adapter.getRepoPullRequestDetail(owner, repo, number, signal, force, host)
    if (
      !result ||
      sessionOverviewPrKey({ ...result, host: result.host ?? host }).toLowerCase() !==
        sessionOverviewPrKey(target).toLowerCase()
    )
      throw new Error('Pull request changed')
    return result
  }
  return {
    declaration,
    async identity(signal) {
      return (await auth(signal)) ?? 'signed-out'
    },
    async read(scope, signal) {
      const account = await auth(signal)
      if (!account) return { actions: [] }
      const rows: Row[] = []
      const { workspacePath, sessionId } = scope
      if (workspacePath) {
        const { isGitHubRepo, ghAuthenticated, pr, host, owner, repo } = await adapter.getWorkspaceStatus(
          workspacePath,
          { sessionId, signal }
        )
        if (isGitHubRepo && ghAuthenticated && owner && repo && host && account.startsWith(host + '::') && pr)
          rows.push({ ...pr, host, owner, repo })
      }
      const seen = new Set(rows.map((row) => sessionOverviewPrKey(row).toLowerCase()))
      for (const target of await bindings(sessionId, account)) {
        const key = sessionOverviewPrKey(target).toLowerCase()
        if (!account.startsWith(target.host + '::') || seen.has(key)) continue
        seen.add(key)
        const result = await detail(target, signal, false)
        rows.push({ ...target, title: result.title, ...countPullRequestChecksByState(result.checks) })
      }
      return snapshot(rows, language(scope.locale))
    },
    async readPage({ route, scope, target, locale }, signal) {
      const account = await auth(signal, true)
      if (!account) throw new Error('Sign in to GitHub')
      const labels = language(locale)
      if (route === 'inbox')
        return { labels, items: (await adapter.listAccountPullRequests({ force: true }, signal)).items }
      if (route === 'issues') return { labels, items: (await adapter.listAccountIssues({ force: true }, signal)).items }
      if (route === 'create' && scope?.workspacePath) {
        const status = await adapter.getWorkspaceStatus(scope.workspacePath, {
          sessionId: scope.sessionId,
          signal,
          force: true
        })
        if (!status.isGitHubRepo || !status.host || !account.startsWith(status.host + '::'))
          throw new Error('No GitHub repository')
        const { host, owner, repo, branch, targetBranch, prDefaultDraft } = status
        return { labels, host, owner, repo, branch, targetBranch, prDefaultDraft }
      }
      const selected = reviewTarget.parse(target)
      if (route !== 'detail' || !account.startsWith(selected.host + '::')) throw new Error('Invalid page')
      const { host, owner, repo, number } = selected
      const { baseRefOid, headRefOid, title, body, checks } = await detail(selected, signal, true)
      if (!headRefOid || !baseRefOid) throw new Error('Missing comparison')
      const { commitOid, diff, truncated } = await adapter.getRepoPullRequestDiff(
        owner,
        repo,
        number,
        undefined,
        signal,
        false,
        { baseRefOid, headRefOid, pinnedHost: host }
      )
      if (commitOid !== headRefOid) throw new Error('Comparison advanced')
      return { labels, ...selected, title, body, checks, baseRefOid, headRefOid, diff, truncated }
    }
  }
}
