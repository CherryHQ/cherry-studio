import type { AccountPullRequestDetail, GhAuthStatus, PullRequestCheck } from './server/rpcContract'

export function countPullRequestChecksByState(
  checks: readonly PullRequestCheck[],
  summary?: AccountPullRequestDetail['checksSummary']
): {
  readonly checksFailed: number
  readonly checksPending: number
  readonly checksPassed: number
} {
  if (summary && (summary.truncated || summary.total > checks.length)) {
    return { checksFailed: summary.failed, checksPending: summary.pending, checksPassed: summary.passed }
  }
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

export function sessionOverviewPrKey(entry: {
  readonly host?: string
  readonly owner?: string
  readonly repo?: string
  readonly number: number
}): string {
  const host = entry.host?.trim().toLowerCase()
  if (entry.owner && entry.repo) {
    const repoPart = `${entry.owner}/${entry.repo}#${entry.number}`
    return host ? `${host}\0${repoPart}` : repoPart
  }
  return `#${entry.number}`
}

export function getGitHubIdentityKey(
  auth: Pick<GhAuthStatus, 'installed' | 'authenticated' | 'host' | 'username'> | null
): string | null {
  if (!auth?.installed || !auth.authenticated || !auth.username?.trim()) return null
  return gitHubViewerKey(auth.host, auth.username)
}

export function gitHubViewerKey(host: string, login: string): string {
  return `${host.trim().toLowerCase()}::${login.trim().toLowerCase()}`
}

export const reviewSettings = [
  {
    key: 'pr.defaultDraft',
    type: 'boolean',
    sectionKey: 'settings.section.workflow',
    labelKey: 'settings.default_draft.label',
    descriptionKey: 'settings.default_draft.description',
    defaultValue: false
  },
  {
    key: 'pr.defaultMergeMethod',
    type: 'select',
    sectionKey: 'settings.section.workflow',
    labelKey: 'settings.default_merge.label',
    descriptionKey: 'settings.default_merge.description',
    defaultValue: 'squash',
    options: [
      { value: 'squash', labelKey: 'settings.default_merge.squash' },
      { value: 'merge', labelKey: 'settings.default_merge.merge' },
      { value: 'rebase', labelKey: 'settings.default_merge.rebase' }
    ]
  },
  {
    key: 'agent.injectContext',
    type: 'boolean',
    sectionKey: 'settings.section.workflow',
    labelKey: 'settings.inject_context.label',
    descriptionKey: 'settings.inject_context.description',
    defaultValue: true
  },
  {
    key: 'github.host',
    type: 'string',
    sectionKey: 'settings.section.connection',
    inputKind: 'code',
    labelKey: 'settings.host.label',
    descriptionKey: 'settings.host.description',
    placeholderKey: 'settings.host.placeholder',
    defaultValue: 'github.com'
  },
  {
    key: 'gh.executablePath',
    type: 'string',
    sectionKey: 'settings.section.connection',
    inputKind: 'path',
    labelKey: 'settings.gh_path.label',
    descriptionKey: 'settings.gh_path.description',
    placeholderKey: 'settings.gh_path.placeholder',
    defaultValue: ''
  }
] as const
