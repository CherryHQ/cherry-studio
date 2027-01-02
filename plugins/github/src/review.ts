import { parseUnifiedDiffFiles } from './diffFileTreeModel'
import type { ReviewComparison, ReviewRange } from './server/reviewDraft'
import type {
  ExpectedGitHubRepo,
  AccountPullRequestDetail,
  GhAuthStatus,
  PullRequestCheck,
  PullRequestSummary
} from './server/rpcContract'

export type PullRequestStatus = Pick<
  PullRequestSummary,
  'state' | 'isDraft' | 'mergeable' | 'mergeStateStatus' | 'isInMergeQueue'
>

export function hasMergeConflicts(pr: Pick<PullRequestStatus, 'mergeable' | 'mergeStateStatus'>) {
  return pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY'
}

const states = {
  merged: { labelKey: 'pr.state.merged', icon: { symbol: 'git-merge', tone: 'done' } },
  closed: { labelKey: 'pr.state.closed', icon: { symbol: 'git-pull-request-closed', tone: 'error' } },
  draft: { labelKey: 'pr.state.draft', icon: { symbol: 'git-pull-request-draft', tone: 'muted' } },
  conflicts: { labelKey: 'pr.primary.conflicts', icon: { symbol: 'pull-request', tone: 'error' } },
  queued: { labelKey: 'pr.state.queued', icon: { symbol: 'pull-request', tone: 'warning' } },
  open: { labelKey: 'inbox.state_filter.OPEN', icon: { symbol: 'pull-request', tone: 'success' } }
} as const

/** A closed draft is closed. Checks, auto-merge and branch protection do not imply a conflict or a queue entry. */
export function pullRequestStatus(pr: PullRequestStatus) {
  if (pr.state === 'MERGED') return states.merged
  if (pr.state === 'CLOSED') return states.closed
  if (pr.isDraft) return states.draft
  if (hasMergeConflicts(pr)) return states.conflicts
  if (pr.isInMergeQueue) return states.queued
  return states.open
}

export interface ChecksSummary {
  readonly failed: number
  readonly pending: number
  readonly passed: number
  readonly skipped: number
  readonly total: number
  readonly overallState: 'NONE' | 'FAILURE' | 'PENDING' | 'SUCCESS'
}

/** Counts checks by actionable outcome, keeping SKIPPED/NEUTRAL separate from passed runs. */
export function summarizeChecks(
  checks: readonly PullRequestCheck[],
  summary?: AccountPullRequestDetail['checksSummary']
): ChecksSummary {
  if (summary && (summary.truncated || summary.total > checks.length)) {
    const { failed, pending, passed, total, state } = summary
    return {
      failed,
      pending,
      passed,
      total,
      skipped: Math.max(0, total - failed - pending - passed),
      overallState: state
    }
  }
  let failed = 0
  let pending = 0
  let passed = 0
  let skipped = 0
  for (const check of checks) {
    if (check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED') failed += 1
    else if (check.normalizedState === 'PENDING') pending += 1
    else if (check.normalizedState === 'SUCCESS') passed += 1
    else skipped += 1
  }
  const total = checks.length
  const overallState: ChecksSummary['overallState'] =
    total === 0 ? 'NONE' : failed > 0 ? 'FAILURE' : pending > 0 ? 'PENDING' : 'SUCCESS'
  return { failed, pending, passed, skipped, total, overallState }
}

export function summarizePrChecks(
  checks: readonly PullRequestCheck[],
  summary?: AccountPullRequestDetail['checksSummary']
) {
  const { total, passed, failed, pending, overallState } = summarizeChecks(checks, summary)
  return {
    checksTotal: total,
    checksPassed: passed,
    checksFailed: failed,
    checksPending: pending,
    checksState: overallState
  }
}

export function repositoryName(owner: string, repo: string) {
  return (owner + '/' + repo).toLowerCase()
}

export function reviewKey(identityKey: string, owner: string, repo: string, number: number): string {
  return identityKey + '\0' + repositoryName(owner, repo) + '#' + number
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

export const reviewRowLimit = 10000

export function reviewFiles(diff: string, truncated = false) {
  // A byte-limited response can end halfway through a line. Never assign it a source position.
  const complete = truncated ? diff.slice(0, diff.lastIndexOf('\n') + 1) : diff
  let remaining = reviewRowLimit
  const files: ReviewComparison['files'] = []
  for (const { path, prevPath, patch, hunks } of parseUnifiedDiffFiles(complete)) {
    const lines: ReviewComparison['files'][number]['lines'] = []
    let hunk = 0
    let left = 0,
      right = 0,
      oldCount = 0,
      newCount = 0
    for (const text of patch.split('\n')) {
      if (!text) continue
      let row: ReviewComparison['files'][number]['lines'][number]
      if (!hunks.length) {
        row = { text }
      } else if (text.startsWith('@@ ')) {
        const range = hunks[hunk++]
        if (!range) break
        left = range.oldStart
        right = range.newStart
        oldCount = range.oldCount
        newCount = range.newCount
        row = { text }
      } else if (text.startsWith('-') && oldCount > 0) {
        row = { text, left: left++ }
        oldCount--
      } else if (text.startsWith('+') && newCount > 0) {
        row = { text, right: right++ }
        newCount--
      } else if (text.startsWith(' ') && oldCount > 0 && newCount > 0) {
        row = { text, left: left++, right: right++ }
        oldCount--
        newCount--
      } else continue
      if (remaining === 0) return { files, clipped: true }
      if (!lines.length) files.push({ path, previous: prevPath ?? path, lines })
      lines.push(row)
      remaining--
    }
  }
  return { files, clipped: false }
}

// Count exactly the text the host will present, including filenames and side-specific line numbers.
export function quotePreview(
  target: ExpectedGitHubRepo & { number: number },
  model: ReviewComparison,
  intent: ReviewRange
) {
  const { file: index, start, end, side, comment } = intent
  const { headRefOid, baseRefOid, files } = model
  const selected = files[index]
  if (!selected || end < start || end - start >= 100) return undefined
  const lines = selected.lines.filter((row) => {
    const n = row[side]
    return n !== undefined && n >= start && n <= end
  })
  if (lines.length !== end - start + 1 || lines.some((row, i) => row[side] !== start + i)) return undefined
  const path = side === 'left' ? selected.previous : selected.path
  const ref = `${target.host}/${target.owner}/${target.repo}#${target.number}`
  const source = `${ref} ${baseRefOid}...${headRefOid} ${JSON.stringify(path)} ${side.toUpperCase()} L${start}–${end}`
  const excerpt = source + '\n' + lines.map((l) => l.text.slice(1)).join('\n')
  const trimmedComment = comment?.trim()
  return trimmedComment ? `${excerpt}\n\n${trimmedComment}` : excerpt
}
