/** @jsxImportSource @cherrystudio/plugin-sdk/gen-ui */
import * as z from 'zod'

import { genUi, ui } from '@cherrystudio/plugin-sdk/gen-ui'
import type {
  ServerPluginContext,
  SurfaceAction,
  SurfaceReader,
  SurfaceProvider,
  SurfaceDeclaration,
  SurfaceSnapshot
} from '@cherrystudio/plugin-sdk/server'
import { vcsTargetBranchChangedEvent } from '@cherrystudio/plugin-vcs/contract'

import { githubEvents } from '../events'
import {
  summarizePrChecks,
  getGitHubIdentityKey,
  gitHubViewerKey,
  pullRequestStatus,
  type PullRequestStatus,
  reviewSettings,
  sessionOverviewPrKey
} from '../review'
import type { ReviewSummaryProps } from '../reviewSummary'
import { githubSlots } from '../slots'
import type { GitHubAdapter } from './githubAdapter'
import type { GitHubModel } from './pageContract'
import { quoteReview, reviewFiles, reviewRowLimit } from './reviewDraft'
import {
  type ExpectedGitHubRepo,
  ExpectedGitHubRepoSchema,
  GitHubItemTargetSchema,
  type GitHubItemTarget,
  type GhAuthStatus,
  type PullRequestSummary
} from './rpcContract'

export const reviewSelection = GitHubItemTargetSchema.extend({ account: z.string().min(1) }).refine(
  ({ host, account }) => account.startsWith(host + '::') && account.length > host.length + 2
)
const createInput = z.strictObject({
  title: z.string().trim().min(1).max(256),
  body: z.string().max(6000),
  draft: z.boolean()
})
const publishedBranch = ExpectedGitHubRepoSchema.extend({
  branch: z.string().min(1),
  targetBranch: z.string().min(1),
  ready: z.literal(true)
})
type Row = GitHubItemTarget &
  PullRequestStatus & { current?: boolean } & Pick<
    PullRequestSummary,
    'title' | 'checksState' | 'checksFailed' | 'checksPending' | 'checksPassed'
  >
type Language = Readonly<Record<string, string>>
type Bindings = (sessionId: string, account: string) => Promise<readonly GitHubItemTarget[]>

function snapshot(
  rows: Row[],
  labels: Language,
  account: string,
  repository?: ExpectedGitHubRepo,
  supportsBadgeAction?: boolean,
  supportsBadgeSummary?: boolean
): SurfaceSnapshot<SurfaceAction> {
  const entries = rows.map((row) => {
    const { host, owner, repo, number, checksFailed, checksPending, checksPassed } = row
    const target = { host, owner, repo, number, account }
    const ref = host + '/' + owner + '/' + repo + '#' + number
    const failed = checksFailed > 0 || row.checksState === 'FAILURE'
    const pending = checksPending > 0 || row.checksState === 'PENDING'
    const tone = failed ? 'error' : pending ? 'warning' : checksPassed ? 'success' : 'neutral'
    const key = failed ? 'failure' : pending ? 'pending' : checksPassed ? 'success' : 'neutral'
    const label = labels['pr.checks.state.' + key]
    const id = 'review-' + ref.toLowerCase()
    const { labelKey, icon } = pullRequestStatus(row)
    const tab = { label: '#' + number + ' · ' + labels[labelKey], icon }
    const state = labelKey === 'inbox.state_filter.OPEN' ? undefined : labels[labelKey]
    const iconTone = icon.tone === 'done' ? 'info' : icon.tone
    const name = ['#' + number + ' ' + row.title, state, label].filter(Boolean).join(' · ')
    return { row, id, ref, target, tone, label, state, name, icon, iconTone, tab } as const
  })
  const actions: SurfaceAction[] = entries.map(({ target, ref, tab }) => ({ ref, target, route: 'detail', tab }))
  let header: SurfaceSnapshot['header']
  if (repository && !rows.some((row) => row.current && row.state === 'OPEN')) {
    const create = labels['header.quick.create_pr']
    actions.push({ ref: 'create', route: 'create', target: repository })
    header = genUi(
      <ui.Button id="create" label={create} size="sm" width="fill" actionRef="create">
        <ui.Icon id="create-icon" name="plus" symbol="create-pull-request" size="sm" />
        <ui.Text id="create-label" variant="label" weight="medium" text={create} />
      </ui.Button>
    )
  }
  if (!entries.length) return { header, actions }
  const primary = entries[0]
  const count = primary.row.checksFailed
  const checks = count ? labels['details.pr.checks_failed'].replace('{{count}}', String(count)) : primary.label
  const number = '#' + primary.row.number
  const more = entries.length > 1 ? '+' + (entries.length - 1) : ''
  const badgeTarget = supportsBadgeAction
    ? entries.length > 1 && supportsBadgeSummary
      ? { opensSummary: true as const, icon: primary.icon }
      : { actionRef: primary.ref, icon: primary.icon }
    : undefined
  return {
    header,
    actions,
    badge: {
      tone: primary.tone,
      label: [number, primary.state, checks, more].filter(Boolean).join(' · '),
      ...badgeTarget,
      content: genUi(
        <ui.Stack id="status" direction="horizontal" align="center" gap="xs">
          {!supportsBadgeAction && (
            <ui.Icon id="state" name="code" symbol={primary.icon.symbol} size="sm" tone={primary.iconTone} />
          )}
          <ui.Text id="number" text={number} variant="caption" />
          {!!more && <ui.Text id="remaining" text={more} variant="caption" tone="muted" />}
        </ui.Stack>
      )
    },
    summaryCount: entries.length,
    viewProps: {
      summary: {
        items: entries.map(({ id, ref, tone, name }) => ({
          id,
          openRef: ref,
          failed: tone === 'error',
          label: name
        })),
        showAll: labels['details.pr.show_all'],
        showFailed: labels['details.pr.failed_only'],
        resetFilter: labels['inbox.filter.menu.reset'],
        empty: labels['details.pr.no_failed'],
        showLess: labels['details.pr.show_less']
      } satisfies ReviewSummaryProps
    },
    // Match the Worker's list parent so its first frame keeps a focused review button mounted.
    summary: genUi(
      <ui.Stack id="summary" gap="xs">
        <ui.List
          id="pulls"
          plain
          preview={{ count: 4, more: labels['details.pr.show_all'], less: labels['details.pr.show_less'] }}>
          {entries.map(({ id, ref, row, name, state, tone, label, icon, iconTone }) => (
            <ui.Button
              key={id}
              id={id}
              variant="ghost"
              width="fill"
              align="start"
              size="sm"
              label={name}
              actionRef={ref}>
              <ui.Grid columns={2} widths={['content', 'fill']} gap="sm" align="start" width="fill" padding="xs">
                <ui.Icon id={id + '-state'} name="code" symbol={icon.symbol} tone={iconTone} />
                <ui.Stack gap="xs">
                  <ui.Text id={id + '-title'} lineClamp={2} weight="regular">
                    {row.title}
                  </ui.Text>
                  <ui.Row gap="sm" wrap align="center">
                    <ui.Text id={id + '-number'} variant="caption">
                      {'#' + row.number}
                    </ui.Text>
                    {!!state && (
                      <ui.Text id={id + '-status'} variant="caption">
                        {state}
                      </ui.Text>
                    )}
                    <ui.Row gap="xs" align="center">
                      {tone !== 'neutral' && (
                        <ui.Icon
                          id={id + '-checks-icon'}
                          name={tone === 'warning' ? 'clock' : tone}
                          tone={tone}
                          size="sm"
                        />
                      )}
                      <ui.Text id={id + '-checks'} variant="caption">
                        {label}
                      </ui.Text>
                    </ui.Row>
                  </ui.Row>
                </ui.Stack>
              </ui.Grid>
            </ui.Button>
          ))}
        </ui.List>
      </ui.Stack>
    )
  }
}

export function createReviewSurfaces(
  adapter: GitHubAdapter,
  bindings: Bindings,
  i18n: Readonly<Record<string, Language>>,
  events?: ServerPluginContext['events']
): SurfaceProvider<GitHubModel, SurfaceAction> {
  const declaration: SurfaceDeclaration = {
    workspace: {
      ...githubSlots.workspace,
      search: 'workspace.source.github_repo.search_placeholder',
      empty: 'workspace.source.github_repo.empty',
      more: 'workspace.source.github_repo.load_more'
    },
    badge: { ...githubSlots.badge, icon: 'pull-request' },
    summary: { ...githubSlots.summary, icon: 'pull-request' },
    header: { ...githubSlots.header, icon: 'create-pull-request' },
    panel: { ...githubSlots.panel, icon: 'pull-request', requiresWorkspace: true },
    launchpad: [
      { ...githubSlots.inbox, route: 'inbox', artwork: 'pr-review.svg' },
      { ...githubSlots.issues, route: 'issues', artwork: 'issues.svg' }
    ],
    setup: { titleKey: githubSlots.setup.titleKey, recheckKey: 'common.recheck' },
    settings: { ...githubSlots.settings, schema: reviewSettings },
    i18n
  }
  const language = (locale: string) => i18n[locale.toLowerCase()] ?? i18n['en-us']
  const logins = new Map<string, { account: string; credential: string }>()
  let generation = 0
  let configuredHost: string | undefined
  const observe = async (signal: AbortSignal, host?: string) => {
    const status = await adapter.getAuthStatus(signal, true, host)
    if (host && status.host !== host) throw new Error('Wrong GitHub host')
    const account = getGitHubIdentityKey(status)
    const credential = account && (await adapter.getPrArtifactCredential(status.host, signal))
    signal.throwIfAborted()
    if (!host && status.host !== configuredHost) {
      configuredHost = status.host
      logins.clear()
    }
    const previous = logins.get(status.host)
    if (previous && (previous.account !== account || previous.credential !== credential)) generation++
    if (account && credential) logins.set(status.host, { account, credential })
    else logins.delete(status.host)
    return status
  }
  const workspace = async (
    path: string,
    sessionId: string,
    signal: AbortSignal,
    configured: GhAuthStatus,
    reader?: SurfaceReader,
    onAuth?: (status: GhAuthStatus) => void
  ) => {
    let initialHost = true
    const status = await adapter.getWorkspaceStatus(path, {
      sessionId,
      signal,
      reader,
      authForHost: async (host) => {
        const auth = host === configured.host ? configured : await observe(signal, host)
        if (initialHost) {
          initialHost = false
          onAuth?.(auth)
        }
        return auth
      }
    })
    const account =
      status.host && status.host !== configured.host
        ? logins.get(status.host)?.account
        : getGitHubIdentityKey(configured)
    return { status, account }
  }
  const detail = async (target: GitHubItemTarget, account: string, signal: AbortSignal, reader?: SurfaceReader) => {
    const { owner, repo, number, host } = target
    const result = await adapter.getRepoPullRequestDetail(owner, repo, number, signal, false, host, reader)
    if (
      !result ||
      (result.viewerLogin && gitHubViewerKey(host, result.viewerLogin) !== account) ||
      sessionOverviewPrKey({ ...result, host: result.host ?? host }).toLowerCase() !==
        sessionOverviewPrKey(target).toLowerCase()
    )
      throw new Error('Pull request changed')
    return result
  }
  return {
    declaration,
    shouldRefresh(view, matches) {
      const { tokens } = githubEvents
      if (matches(tokens['github.auth.changed'])) return true
      const page = 'route' in view ? view : undefined
      // Session ownership is durable storage, independent of the remote PR result.
      if (page?.route === 'inbox')
        return matches(
          tokens['github.pr.sessions.changed'],
          (change) => !configuredHost || change.host.toLowerCase() === configuredHost.toLowerCase()
        )
      return (
        (!page || page.route === 'create') &&
        !!view.scope?.workspacePath &&
        matches(vcsTargetBranchChangedEvent, (payload) => payload.source !== 'inferred')
      )
    },
    async readStatus(locale, signal) {
      const labels = language(locale)
      const status = await adapter.getAuthStatus(signal)
      if (getGitHubIdentityKey(status)) {
        const label = [labels['settings.status.connected'], status.username, status.host].join(' · ')
        return {
          ready: true,
          label,
          content: genUi(
            <ui.Stack id="account" gap="xs">
              <ui.Text id="connected" variant="label" text={label} />
              <ui.Text id="hint" variant="caption" tone="muted" text={labels['settings.status.subtitle']} />
            </ui.Stack>
          )
        }
      }
      const missing = !status.installed && !status.binaryPath
      if (
        !missing &&
        (!status.installed ||
          (status.error && !/not logged in|gh auth login|authentication failed/i.test(status.error)))
      )
        throw new Error('GitHub CLI unavailable')
      const label = labels[missing ? 'setup.install_title' : 'setup.login_title']
      return {
        ready: false,
        label,
        content: genUi(
          <ui.Stack id="setup" gap="xs">
            <ui.Text id="title" variant="label" weight="medium" text={label} />
            <ui.Text
              id="hint"
              variant="caption"
              tone="muted"
              text={labels[missing ? 'setup.install_hint' : 'setup.login_hint']}
            />
          </ui.Stack>
        )
      }
    },
    workspace: {
      async list(cursor, signal) {
        const account = getGitHubIdentityKey(await adapter.getAuthStatus(signal))
        if (!account) throw new Error('Sign in to GitHub')
        const result = await adapter.listAccountRepos({ cursor, limit: 100, force: true }, signal)
        const { host } = result
        if (result.stale || !result.viewerLogin || account !== gitHubViewerKey(host, result.viewerLogin))
          throw new Error('Stale repository list')
        return {
          next: result.hasMore ? (result.endCursor ?? undefined) : undefined,
          items: result.items.map(
            ({ owner, repo, nameWithOwner, localPath, description, ownerAvatarUrl, isPrivate }) => ({
              avatarUrl: ownerAvatarUrl ?? undefined,
              suggestAvatarAsIcon: !!ownerAvatarUrl,
              badgeKey: isPrivate ? 'workspace.source.github_repo.private' : undefined,
              name: repo,
              label: nameWithOwner,
              path: localPath,
              description: description?.slice(0, 1024),
              async preflight(signal) {
                const status = await adapter.preflightCloneRepo(owner, repo, signal, host)
                return status.status === 'ready' ? status : { status: 'background' as const }
              },
              async prepare({ signal, reportProgress }) {
                return (await adapter.cloneRepo(owner, repo, signal, { host, onProgress: reportProgress })).path
              }
            })
          )
        }
      }
    },
    async identity(signal) {
      const configured = await observe(signal)
      // A first enterprise workspace adds a login without retiring existing views. Changing a login retires them.
      const others = [...logins.keys()].filter((host) => host !== configured.host)
      await Promise.all(others.map((host) => observe(signal, host)))
      return JSON.stringify([configured.host, getGitHubIdentityKey(configured), generation])
    },
    async read(scope, signal, reader) {
      const configured = await adapter.getAuthStatus(signal)
      let account = getGitHubIdentityKey(configured)
      const rows: Row[] = []
      let repository: ExpectedGitHubRepo | undefined
      let unavailable: unknown
      let workspacePrUnavailable = false
      const { workspacePath, sessionId } = scope
      let badgeCacheIdentity: string | undefined
      const restoreBadge = (host: string, account: string | null | undefined) => {
        if (!reader?.setBadgeCacheKey) return
        const login = logins.get(host)
        const credential =
          login && login.account === account ? adapter.getBadgeCacheCredential?.(host, login.credential) : undefined
        const identity = credential ? JSON.stringify([account, credential]) : undefined
        if (identity !== badgeCacheIdentity) {
          badgeCacheIdentity = identity
          reader.setBadgeCacheKey(identity)
        }
      }
      if (workspacePath) {
        const current = await workspace(workspacePath, sessionId, signal, configured, reader, (auth) =>
          restoreBadge(auth.host, getGitHubIdentityKey(auth))
        )
        const { isGitHubRepo, ghAuthenticated, pr, prError, host, owner, repo } = current.status
        account = current.account ?? null
        workspacePrUnavailable = !!prError
        restoreBadge(host ?? configured.host, account)
        if (account && isGitHubRepo && ghAuthenticated && owner && repo && host) {
          repository = { host, owner, repo }
          if (pr) rows.push({ ...pr, host, owner, repo, current: true })
        }
      } else restoreBadge(configured.host, account)
      if (!account) return { actions: [] }
      const seen = new Set(rows.map((row) => sessionOverviewPrKey(row).toLowerCase()))
      for (const target of await bindings(sessionId, account)) {
        const key = sessionOverviewPrKey(target).toLowerCase()
        if (!account.startsWith(target.host + '::') || seen.has(key)) continue
        seen.add(key)
        try {
          const result = await detail(target, account, signal, reader)
          rows.push({
            ...target,
            title: result.title,
            state: result.state,
            isDraft: result.isDraft,
            mergeable: result.mergeable,
            mergeStateStatus: result.mergeStateStatus,
            isInMergeQueue: result.isInMergeQueue,
            ...summarizePrChecks(result.checks, result.checksSummary)
          })
        } catch (error) {
          signal.throwIfAborted()
          unavailable = error
        }
      }
      if (!rows.length && unavailable && !workspacePrUnavailable) throw unavailable
      const result = snapshot(
        rows,
        language(scope.locale),
        account,
        repository,
        reader?.supportsBadgeAction,
        reader?.supportsBadgeSummary
      )
      return !rows.length && workspacePrUnavailable && reader?.setBadgeCacheKey
        ? { ...result, badgeUnavailable: true }
        : result
    },
    async readPage({ route, scope, target, locale }, signal, reader) {
      const configured = await adapter.getAuthStatus(signal, true)
      const account = getGitHubIdentityKey(configured)
      const labels = language(locale)
      if (route === 'inbox' || route === 'issues') return { labels, account, host: configured.host }
      if (route === 'create' && scope?.workspacePath) {
        const { status, account: viewer } = await workspace(
          scope.workspacePath,
          scope.sessionId,
          signal,
          configured,
          reader
        )
        if (!status.isGitHubRepo || !status.host || !status.owner || !status.repo || !status.ghAuthenticated || !viewer)
          throw new Error('No GitHub repository')
        const { host, owner, repo, branch, prDefaultDraft, pr } = status
        const targetBranch = status.targetBranch || status.defaultBranch
        const existing =
          pr?.state === 'OPEN' && pr.headRefName === branch && pr.baseRefName === targetBranch ? pr.number : undefined
        const ready = Boolean(
          branch &&
          targetBranch &&
          branch !== targetBranch &&
          !existing &&
          !status.isDefaultBranch &&
          status.publishedBranch &&
          !status.hasConflicts
        )
        return {
          labels,
          host,
          owner,
          repo,
          branch,
          targetBranch,
          prDefaultDraft: prDefaultDraft ?? false,
          ready,
          existing
        }
      }
      const { account: issued, ...selected } = reviewSelection.parse(target)
      const viewer = selected.host === configured.host ? account : logins.get(selected.host)?.account
      if (route !== 'detail' || viewer !== issued) throw new Error('Invalid page')
      const { host, owner, repo, number } = selected
      const pullRequest = await detail(selected, issued, signal, reader)
      const { baseRefOid, headRefOid } = pullRequest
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
      const { files, clipped } = reviewFiles(diff, truncated)
      return {
        labels,
        ...selected,
        pullRequest: { ...pullRequest, host },
        baseRefOid,
        headRefOid,
        files,
        truncated,
        rowLimit: clipped ? reviewRowLimit : undefined
      }
    },
    async preparePageAction({ route, target, scope, locale }, model, intent) {
      if (route === 'detail' && scope) return quoteReview(GitHubItemTargetSchema.parse(target), model, intent)
      if (route !== 'create' || !scope?.workspacePath) throw new Error('Not a create page')
      const { title, body, draft } = createInput.parse(intent)
      const { host, owner, repo, branch, targetBranch } = publishedBranch.parse(model)
      const workspacePath = scope.workspacePath
      const labels = language(locale)
      const preview = [
        labels['dialog.create_pr.submit'] + (draft ? ' · ' + labels['inbox.filter.menu.draft'] : ''),
        host + '/' + owner + '/' + repo + ' · ' + branch + ' → ' + targetBranch,
        title,
        body
      ].join('\n')
      return {
        kind: 'command',
        preview,
        async run(signal) {
          const result = await adapter.runStackedAction(
            {
              workspacePath,
              sessionId: scope.sessionId,
              action: 'create_pr',
              expectedRepo: { host, owner, repo },
              expectedBranch: branch,
              baseBranch: targetBranch,
              prTitle: title,
              prBody: body,
              draft
            },
            signal
          )
          if (events)
            githubEvents.emit(events, 'github.pr.updated', {
              workspacePath,
              host,
              owner,
              repo,
              number: result.prNumber
            })
        }
      }
    }
  }
}
