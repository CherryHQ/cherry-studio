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
  if (detail.mergeable === 'CONFLICTING' || detail.mergeStateStatus === 'DIRTY') return 'conflicts'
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
