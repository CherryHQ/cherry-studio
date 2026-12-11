import type {
  AccountPullRequestDetail,
  PrDiffSide,
  PrReactionContent,
  PrReactionGroup,
  PullRequestCheck,
  PullRequestComment,
  PullRequestReview,
  PullRequestReviewThread
} from '../server/rpcContract'

export interface GroupedChecks {
  readonly attention: readonly PullRequestCheck[]
  readonly running: readonly PullRequestCheck[]
  readonly completed: readonly PullRequestCheck[]
}

/** Failing first, then running, then finished, so the checks that need a reader lead. */
export function groupChecks(checks: readonly PullRequestCheck[]): GroupedChecks {
  const attention: PullRequestCheck[] = []
  const running: PullRequestCheck[] = []
  const completed: PullRequestCheck[] = []
  for (const check of checks) {
    if (check.normalizedState === 'FAILURE' || check.normalizedState === 'CANCELLED') attention.push(check)
    else if (check.normalizedState === 'PENDING') running.push(check)
    else completed.push(check)
  }
  return { attention, running, completed }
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
export function summarizeChecks(checks: readonly PullRequestCheck[]): ChecksSummary {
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

/** Formats elapsed runtime between ISO timestamps; ignores inverted timestamps GitHub emits on skipped runs. */
export function formatCheckDuration(startedAt?: string | null, completedAt?: string | null): string | null {
  if (!startedAt || !completedAt) return null
  const startedMs = Date.parse(startedAt)
  const completedMs = Date.parse(completedAt)
  if (!Number.isFinite(startedMs) || !Number.isFinite(completedMs) || completedMs < startedMs) return null
  const totalSec = Math.floor((completedMs - startedMs) / 1000)
  if (totalSec < 60) return `${totalSec}s`
  if (totalSec < 3600) {
    const mins = Math.floor(totalSec / 60)
    const secs = totalSec % 60
    return secs === 0 ? `${mins}m` : `${mins}m ${secs}s`
  }
  const hrs = Math.floor(totalSec / 3600)
  const mins = Math.floor((totalSec % 3600) / 60)
  return mins === 0 ? `${hrs}h` : `${hrs}h ${mins}m`
}

export interface WorkflowCheckGroup {
  readonly workflowName: string | null
  readonly checks: readonly PullRequestCheck[]
  readonly summary: ChecksSummary
  readonly skippedOnly: boolean
}

function checkSeverityRank(state: PullRequestCheck['normalizedState']): number {
  if (state === 'FAILURE' || state === 'CANCELLED') return 0
  if (state === 'PENDING') return 1
  if (state === 'SUCCESS') return 2
  return 3
}

function workflowGroupRank(summary: ChecksSummary, skippedOnly: boolean): number {
  if (summary.failed > 0) return 0
  if (summary.pending > 0) return 1
  if (!skippedOnly && summary.passed > 0) return 2
  return 3
}

/** Groups checks by workflow name, sorting failing and running groups/jobs first and skipped workflows last. */
export function groupChecksByWorkflow(checks: readonly PullRequestCheck[]): readonly WorkflowCheckGroup[] {
  const buckets = new Map<string, { readonly workflowName: string | null; readonly items: PullRequestCheck[] }>()
  for (const check of checks) {
    const workflowName = check.workflowName?.trim() || null
    const bucketKey = workflowName ?? '__other__'
    let bucket = buckets.get(bucketKey)
    if (!bucket) {
      bucket = { workflowName, items: [] }
      buckets.set(bucketKey, bucket)
    }
    bucket.items.push(check)
  }

  const groups: WorkflowCheckGroup[] = []
  for (const bucket of buckets.values()) {
    const sorted = bucket.items
      .map((item, idx) => ({ item, idx }))
      .sort((a, b) => {
        const diff = checkSeverityRank(a.item.normalizedState) - checkSeverityRank(b.item.normalizedState)
        return diff !== 0 ? diff : a.idx - b.idx
      })
      .map((entry) => entry.item)
    const summary = summarizeChecks(sorted)
    const skippedOnly = summary.total > 0 && summary.skipped === summary.total
    groups.push({ workflowName: bucket.workflowName, checks: sorted, summary, skippedOnly })
  }

  groups.sort((a, b) => {
    const rankDiff = workflowGroupRank(a.summary, a.skippedOnly) - workflowGroupRank(b.summary, b.skippedOnly)
    if (rankDiff !== 0) return rankDiff
    if (a.workflowName === b.workflowName) return 0
    if (a.workflowName === null) return 1
    if (b.workflowName === null) return -1
    return a.workflowName.localeCompare(b.workflowName)
  })

  return groups
}

export type PrPrimaryAction =
  | 'merged'
  | 'closed'
  | 'ready'
  | 'conflicts'
  | 'auto-merge-armed'
  | 'enable-auto-merge'
  | 'merge'

const MERGEABLE_NOW = new Set(['CLEAN', 'UNSTABLE', 'HAS_HOOKS'])

/** The header's one prominent control, which depends on where the pull request stands. */
export function resolvePrimaryAction(
  detail: Pick<
    AccountPullRequestDetail,
    'state' | 'isDraft' | 'mergeable' | 'mergeStateStatus' | 'autoMerge' | 'viewerCanEnableAutoMerge' | 'checks'
  >
): PrPrimaryAction {
  if (detail.state === 'MERGED') return 'merged'
  if (detail.state === 'CLOSED') return 'closed'
  if (detail.isDraft) return 'ready'
  if (detail.autoMerge) return 'auto-merge-armed'
  if (detail.mergeable === 'CONFLICTING' || detail.mergeStateStatus === 'DIRTY') return 'conflicts'
  const checksRunning = detail.checks.some((check) => check.normalizedState === 'PENDING')
  const canMergeNow = MERGEABLE_NOW.has(detail.mergeStateStatus) && !checksRunning
  if (!canMergeNow && detail.viewerCanEnableAutoMerge) return 'enable-auto-merge'
  return 'merge'
}

const TASK_LINE_RE = /^(\s*[-*]\s+\[)([ xX])(\]\s+)/

/**
 * Flips the `taskIndex`-th task list checkbox, counting tasks the way `IssueMarkdownBody`
 * renders them (fenced code is skipped). Returns null when the task no longer exists.
 */
export function toggleMarkdownTask(body: string, taskIndex: number, checked: boolean): string | null {
  const lines = body.split('\n')
  let inFence = false
  let seen = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = TASK_LINE_RE.exec(line.replace(/\r$/, ''))
    if (!match) continue
    if (seen === taskIndex) {
      lines[i] = line.replace(TASK_LINE_RE, `$1${checked ? 'x' : ' '}$3`)
      return lines.join('\n')
    }
    seen += 1
  }
  return null
}

export function isBotLogin(login: string): boolean {
  return /\[bot\]$/i.test(login)
}

/** Applies the viewer's reaction toggle locally so the bar updates before the host confirms. */
export function applyReactionToggle(
  groups: readonly PrReactionGroup[] | undefined,
  content: PrReactionContent,
  add: boolean
): PrReactionGroup[] {
  const list = [...(groups ?? [])]
  const index = list.findIndex((g) => g.content === content)
  if (index < 0) return add ? [...list, { content, count: 1, viewerHasReacted: true }] : list
  const group = list[index]
  if (group.viewerHasReacted === add) return list
  const count = group.count + (add ? 1 : -1)
  if (count <= 0) return list.filter((_, i) => i !== index)
  list[index] = { content, count, viewerHasReacted: add }
  return list
}

export type ConversationItem =
  | { readonly kind: 'comment'; readonly id: string; readonly createdAt: string; readonly comment: PullRequestComment }
  | { readonly kind: 'review'; readonly id: string; readonly createdAt: string; readonly review: PullRequestReview }
  | {
      readonly kind: 'thread'
      readonly id: string
      readonly createdAt: string
      readonly thread: PullRequestReviewThread
    }

export interface ConversationFilter {
  readonly showBots: boolean
  readonly showResolved: boolean
  readonly order: 'oldest' | 'newest'
}

function itemIsBot(item: ConversationItem): boolean {
  if (item.kind === 'comment') return Boolean(item.comment.isBot) || isBotLogin(item.comment.author)
  if (item.kind === 'review') return Boolean(item.review.isBot) || isBotLogin(item.review.author)
  const root = item.thread.comments[0]
  return root ? Boolean(root.isBot) || isBotLogin(root.author) : false
}

function itemIsFinished(item: ConversationItem): boolean {
  if (item.kind === 'thread') return item.thread.isResolved
  if (item.kind === 'review') return item.review.state === 'DISMISSED'
  return false
}

/**
 * One time-ordered conversation of top-level comments, reviews that carry a summary, and
 * line threads, with the filter's hidden count so the UI can say what it left out.
 */
export function buildConversation(
  detail: Pick<AccountPullRequestDetail, 'comments' | 'reviews' | 'reviewThreads'>,
  filter: ConversationFilter
): { readonly items: readonly ConversationItem[]; readonly hiddenCount: number } {
  const all: ConversationItem[] = [
    ...detail.comments.map((comment) => ({
      kind: 'comment' as const,
      id: comment.id,
      createdAt: comment.createdAt,
      comment
    })),
    ...detail.reviews
      .filter((review) => review.body.trim().length > 0)
      .map((review) => ({
        kind: 'review' as const,
        id: review.id,
        createdAt: review.submittedAt ?? '',
        review
      })),
    ...detail.reviewThreads.map((thread) => ({
      kind: 'thread' as const,
      id: thread.id,
      createdAt: thread.comments[0]?.createdAt ?? '',
      thread
    }))
  ]
  const visible = all.filter(
    (item) => (filter.showBots || !itemIsBot(item)) && (filter.showResolved || !itemIsFinished(item))
  )
  visible.sort((a, b) =>
    filter.order === 'oldest' ? a.createdAt.localeCompare(b.createdAt) : b.createdAt.localeCompare(a.createdAt)
  )
  return { items: visible, hiddenCount: all.length - visible.length }
}

export interface DraftAnchor {
  readonly line: number
  readonly side: PrDiffSide
  readonly startLine?: number
  readonly startSide?: PrDiffSide
}

/** Maps a diff viewer selection onto GitHub's review comment coordinates. */
export function selectionToDraftAnchor(range: {
  readonly start: number
  readonly side?: 'additions' | 'deletions'
  readonly end: number
  readonly endSide?: 'additions' | 'deletions'
}): DraftAnchor {
  const toSide = (side: 'additions' | 'deletions' | undefined): PrDiffSide => (side === 'deletions' ? 'LEFT' : 'RIGHT')
  const startSide = toSide(range.side)
  const endSide = toSide(range.endSide ?? range.side)
  let start = range.start
  let end = range.end
  // A drag upwards on one side reports the anchor below the end.
  if (startSide === endSide && start > end) [start, end] = [end, start]
  if (start === end && startSide === endSide) return { line: end, side: endSide }
  return { line: end, side: endSide, startLine: start, startSide }
}

/** Counts unresolved review threads keyed by file path for Code Tab badges. */
export function countUnresolvedThreadsByFile(threads: readonly PullRequestReviewThread[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const thread of threads) {
    if (thread.isResolved || !thread.path) continue
    counts.set(thread.path, (counts.get(thread.path) ?? 0) + 1)
  }
  return counts
}
