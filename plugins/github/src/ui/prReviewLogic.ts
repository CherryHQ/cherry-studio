import { type ChecksSummary, hasMergeConflicts, summarizeChecks } from '../review'
import type {
  AccountPullRequestDetail,
  PrCommitSummary,
  PullRequestDetail,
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

export const CHECK_STATE_LABEL_KEYS: Record<PullRequestCheck['normalizedState'], string> = {
  FAILURE: 'pr.checks.state.failure',
  CANCELLED: 'pr.checks.state.cancelled',
  PENDING: 'pr.checks.state.pending',
  SUCCESS: 'pr.checks.state.success',
  SKIPPED: 'pr.checks.state.skipped',
  NEUTRAL: 'pr.checks.state.neutral'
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
  const buckets = new Map<string | null, { readonly workflowName: string | null; readonly items: PullRequestCheck[] }>()
  for (const check of checks) {
    const workflowName = check.workflowName?.trim() || null
    let bucket = buckets.get(workflowName)
    if (!bucket) {
      bucket = { workflowName, items: [] }
      buckets.set(workflowName, bucket)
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

export type MergeBlockKind = 'draft' | 'conflicts' | 'status' | 'no_methods'

export interface MergeBlockState {
  readonly kind: MergeBlockKind
  readonly reasonKey: string
  readonly bypassable: boolean
}

type MergeRequirementDetail = Pick<
  PullRequestDetail,
  'isDraft' | 'mergeable' | 'mergeStateStatus' | 'allowedMergeMethods' | 'viewerIsAdmin'
>

/** Hard blockers cannot be bypassed; branch-protection requirements can be attempted by admins. */
export function resolveMergeBlock(detail: MergeRequirementDetail): MergeBlockState | null {
  if (detail.isDraft) {
    return { kind: 'draft', reasonKey: 'pr.merge.blocked_draft', bypassable: false }
  }
  if (hasMergeConflicts(detail)) {
    return { kind: 'conflicts', reasonKey: 'pr.merge.blocked_conflicts', bypassable: false }
  }
  if (detail.mergeStateStatus === 'BLOCKED') {
    return { kind: 'status', reasonKey: 'pr.merge.blocked_status', bypassable: true }
  }
  if (detail.allowedMergeMethods && detail.allowedMergeMethods.length === 0) {
    return { kind: 'no_methods', reasonKey: 'pr.merge.blocked_no_methods', bypassable: false }
  }
  return null
}

export function canBypassMergeRequirements(detail: MergeRequirementDetail): boolean {
  if (!detail.viewerIsAdmin) return false
  const block = resolveMergeBlock(detail)
  if (block) return block.bypassable
  return detail.mergeStateStatus === 'BEHIND'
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
    | 'state'
    | 'isDraft'
    | 'mergeable'
    | 'mergeStateStatus'
    | 'autoMerge'
    | 'viewerCanEnableAutoMerge'
    | 'checks'
    | 'checksSummary'
  >
): PrPrimaryAction {
  if (detail.state === 'MERGED') return 'merged'
  if (detail.state === 'CLOSED') return 'closed'
  if (detail.isDraft) return 'ready'
  if (detail.autoMerge) return 'auto-merge-armed'
  if (hasMergeConflicts(detail)) return 'conflicts'
  const checksRunning = detail.checksSummary
    ? detail.checksSummary.pending > 0 || detail.checksSummary.state === 'PENDING'
    : detail.checks.some((check) => check.normalizedState === 'PENDING')
  const canMergeNow = MERGEABLE_NOW.has(detail.mergeStateStatus) && !checksRunning
  if (!canMergeNow && detail.viewerCanEnableAutoMerge) return 'enable-auto-merge'
  return 'merge'
}

export interface MarkdownTaskSourcePosition {
  readonly offset?: number
  readonly line?: number
  readonly column?: number
}

const TASK_ITEM_PREFIX_RE = /^([ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+\[)([ xX])(\](?=[ \t\r\n]|$))/

function offsetFromLineColumn(body: string, line: number, column: number): number | null {
  if (!Number.isInteger(line) || line < 1 || !Number.isInteger(column) || column < 1) return null
  let curLine = 1
  let index = 0
  while (curLine < line && index < body.length) {
    const nl = body.indexOf('\n', index)
    if (nl < 0) return null
    index = nl + 1
    curLine += 1
  }
  if (curLine !== line) return null
  const target = index + (column - 1)
  return target >= 0 && target <= body.length ? target : null
}

/**
 * Resolves the exact character offset of a task checkbox (` `, `x`, `X`) from the AST list-item
 * start position emitted by the Markdown parser. Returns null if the source no longer matches.
 */
export function findMarkdownTaskCheckboxOffset(
  body: string,
  position: MarkdownTaskSourcePosition,
  expectedChecked?: boolean
): number | null {
  const candidates: number[] = []
  if (
    typeof position.offset === 'number' &&
    Number.isInteger(position.offset) &&
    position.offset >= 0 &&
    position.offset < body.length
  ) {
    candidates.push(position.offset)
  }
  if (position.line !== undefined && position.column !== undefined) {
    const fromLc = offsetFromLineColumn(body, position.line, position.column)
    if (fromLc !== null && !candidates.includes(fromLc)) candidates.push(fromLc)
  }
  for (const startIndex of candidates) {
    const match = TASK_ITEM_PREFIX_RE.exec(body.slice(startIndex))
    if (!match) continue
    if (expectedChecked !== undefined && (match[2] !== ' ') !== expectedChecked) continue
    return startIndex + match[1].length
  }
  return null
}

/** Flips the checkbox character at `checkboxOffset` inside `[ ]` / `[x]`, returning null if invalid. */
export function toggleMarkdownTaskAtOffset(body: string, checkboxOffset: number, checked: boolean): string | null {
  if (!Number.isInteger(checkboxOffset) || checkboxOffset <= 0 || checkboxOffset + 1 >= body.length) return null
  if (body[checkboxOffset - 1] !== '[' || body[checkboxOffset + 1] !== ']' || !/[ xX]/.test(body[checkboxOffset])) {
    return null
  }
  return `${body.slice(0, checkboxOffset)}${checked ? 'x' : ' '}${body.slice(checkboxOffset + 1)}`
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

export type TimelineItem =
  | { readonly kind: 'commit'; readonly id: string; readonly createdAt: string; readonly commit: PrCommitSummary }
  | ConversationItem

export interface TimelineFilter extends ConversationFilter {
  readonly showCommits: boolean
  readonly query?: string
}

function timelineItemIsBot(item: TimelineItem): boolean {
  if (item.kind === 'commit') return isBotLogin(item.commit.author)
  return itemIsBot(item)
}

function timelineItemIsFinished(item: TimelineItem): boolean {
  if (item.kind === 'commit') return false
  return itemIsFinished(item)
}

function timelineItemMatchesQuery(item: TimelineItem, needle: string): boolean {
  if (!needle) return true
  if (item.kind === 'commit') {
    return (
      item.commit.messageHeadline.toLowerCase().includes(needle) ||
      item.commit.oid.toLowerCase().includes(needle) ||
      item.commit.author.toLowerCase().includes(needle)
    )
  }
  if (item.kind === 'comment') {
    return item.comment.author.toLowerCase().includes(needle) || item.comment.body.toLowerCase().includes(needle)
  }
  if (item.kind === 'review') {
    return (
      item.review.author.toLowerCase().includes(needle) ||
      item.review.body.toLowerCase().includes(needle) ||
      item.review.state.toLowerCase().includes(needle)
    )
  }
  return (
    item.thread.path.toLowerCase().includes(needle) ||
    item.thread.comments.some((c) => c.author.toLowerCase().includes(needle) || c.body.toLowerCase().includes(needle))
  )
}

/**
 * GitHub-style single vertical timeline combining commits, reviews (including body-less
 * state changes such as approvals/change requests), conversation comments, and review threads.
 */
export function buildActivityTimeline(
  detail: Pick<AccountPullRequestDetail, 'commits' | 'comments' | 'reviews' | 'reviewThreads'>,
  filter: TimelineFilter
): { readonly items: readonly TimelineItem[]; readonly hiddenCount: number } {
  const all: TimelineItem[] = [
    ...detail.commits.map((commit) => ({
      kind: 'commit' as const,
      id: `commit:${commit.oid}`,
      createdAt: commit.committedDate,
      commit
    })),
    ...detail.comments.map((comment) => ({
      kind: 'comment' as const,
      id: comment.id,
      createdAt: comment.createdAt,
      comment
    })),
    ...detail.reviews
      .filter((review) => review.body.trim().length > 0 || review.state !== 'COMMENTED')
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
  const needle = filter.query?.trim().toLowerCase() ?? ''
  const visible = all.filter(
    (item) =>
      (filter.showCommits || item.kind !== 'commit') &&
      (filter.showBots || !timelineItemIsBot(item)) &&
      (filter.showResolved || !timelineItemIsFinished(item)) &&
      timelineItemMatchesQuery(item, needle)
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
