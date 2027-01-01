import { describe, expect, it } from 'vitest'

import { summarizeChecks } from '../../review'
import type { AccountPullRequestDetail, PullRequestCheck } from '../../server/rpcContract'
import { reviewDraftStore } from '../prReviewDraftStore'
import {
  countUnresolvedThreadsByFile,
  formatCheckDuration,
  applyReactionToggle,
  buildActivityTimeline,
  buildConversation,
  findMarkdownTaskCheckboxOffset,
  groupChecks,
  groupChecksByWorkflow,
  canBypassMergeRequirements,
  resolveMergeBlock,
  resolvePrimaryAction,
  selectionToDraftAnchor,
  toggleMarkdownTaskAtOffset
} from '../prReviewLogic'

function check(
  name: string,
  normalizedState: PullRequestCheck['normalizedState'],
  workflowName: string | null = null
): PullRequestCheck {
  return {
    id: name,
    name,
    status: 'COMPLETED',
    conclusion: null,
    normalizedState,
    detailsUrl: null,
    runId: null,
    workflowName
  }
}

type PrimaryInput = Parameters<typeof resolvePrimaryAction>[0]

const openPr: PrimaryInput = {
  state: 'OPEN',
  isDraft: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  autoMerge: null,
  viewerCanEnableAutoMerge: true,
  checks: [check('build', 'SUCCESS')]
}

describe('groupChecks', () => {
  it('puts failing and cancelled checks first, then running, then finished ones', () => {
    const grouped = groupChecks([
      check('lint', 'SUCCESS'),
      check('test', 'PENDING'),
      check('e2e', 'FAILURE'),
      check('docs', 'SKIPPED'),
      check('deploy', 'CANCELLED')
    ])
    expect(grouped.attention.map((c) => c.name)).toEqual(['e2e', 'deploy'])
    expect(grouped.running.map((c) => c.name)).toEqual(['test'])
    expect(grouped.completed.map((c) => c.name)).toEqual(['lint', 'docs'])
  })
})

describe('resolvePrimaryAction', () => {
  it('offers merge only when the host says the PR can merge now and nothing is running', () => {
    expect(resolvePrimaryAction(openPr)).toBe('merge')
    expect(resolvePrimaryAction({ ...openPr, checks: [check('build', 'PENDING')] })).toBe('enable-auto-merge')
    expect(resolvePrimaryAction({ ...openPr, mergeStateStatus: 'BLOCKED' })).toBe('enable-auto-merge')
  })

  it('falls back to merge when auto-merge is not available so the blocked reason can explain why', () => {
    expect(resolvePrimaryAction({ ...openPr, mergeStateStatus: 'BLOCKED', viewerCanEnableAutoMerge: false })).toBe(
      'merge'
    )
  })

  it('prefers lifecycle states over merge readiness', () => {
    expect(resolvePrimaryAction({ ...openPr, state: 'MERGED' })).toBe('merged')
    expect(resolvePrimaryAction({ ...openPr, state: 'CLOSED' })).toBe('closed')
    expect(resolvePrimaryAction({ ...openPr, isDraft: true, mergeable: 'CONFLICTING' })).toBe('ready')
    expect(resolvePrimaryAction({ ...openPr, autoMerge: { method: 'squash', enabledBy: 'a' } })).toBe(
      'auto-merge-armed'
    )
    expect(resolvePrimaryAction({ ...openPr, mergeStateStatus: 'DIRTY' })).toBe('conflicts')
  })

  it('respects checksSummary when pending checks sit beyond the loaded 100 checks', () => {
    expect(
      resolvePrimaryAction({
        ...openPr,
        checksSummary: { state: 'PENDING', total: 105, passed: 104, failed: 0, pending: 1, truncated: true }
      })
    ).toBe('enable-auto-merge')
  })
})

describe('merge blockers and admin bypass', () => {
  const detail: Parameters<typeof resolveMergeBlock>[0] = {
    ...openPr,
    allowedMergeMethods: ['squash'],
    viewerIsAdmin: true
  } satisfies Parameters<typeof resolveMergeBlock>[0]

  it('classifies branch-protection requirements as bypassable only for admins', () => {
    expect(resolveMergeBlock({ ...detail, mergeStateStatus: 'BLOCKED' })).toEqual({
      kind: 'status',
      reasonKey: 'pr.merge.blocked_status',
      bypassable: true
    })
    expect(canBypassMergeRequirements({ ...detail, mergeStateStatus: 'BLOCKED' })).toBe(true)
    expect(canBypassMergeRequirements({ ...detail, mergeStateStatus: 'BLOCKED', viewerIsAdmin: false })).toBe(false)
    expect(canBypassMergeRequirements({ ...detail, mergeStateStatus: 'BEHIND' })).toBe(true)
    expect(canBypassMergeRequirements({ ...detail, mergeStateStatus: 'CLEAN' })).toBe(false)
  })

  it('never allows bypassing draft, conflict, or disabled-method blockers', () => {
    expect(resolveMergeBlock({ ...detail, isDraft: true })).toMatchObject({ kind: 'draft', bypassable: false })
    expect(resolveMergeBlock({ ...detail, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })).toMatchObject({
      kind: 'conflicts',
      bypassable: false
    })
    expect(resolveMergeBlock({ ...detail, allowedMergeMethods: [] })).toMatchObject({
      kind: 'no_methods',
      bypassable: false
    })
    expect(canBypassMergeRequirements({ ...detail, isDraft: true })).toBe(false)
    expect(canBypassMergeRequirements({ ...detail, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })).toBe(false)
    expect(canBypassMergeRequirements({ ...detail, allowedMergeMethods: [] })).toBe(false)
  })
})

describe('findMarkdownTaskCheckboxOffset & toggleMarkdownTaskAtOffset', () => {
  const body = [
    '+ [ ] first plus',
    '* [X] second star',
    '1. [ ] third ordered',
    '> - [ ] quoted task',
    'Line ending check\r',
    '- [ ] crlf task'
  ].join('\n')

  it('resolves exact checkbox offsets from AST positions across list styles and blockquotes', () => {
    const plusOffset = findMarkdownTaskCheckboxOffset(body, { offset: 0, line: 1, column: 1 }, false)
    expect(plusOffset).toBe(3)
    expect(toggleMarkdownTaskAtOffset(body, plusOffset!, true)?.startsWith('+ [x] first plus')).toBe(true)

    const quotedStart = body.indexOf('- [ ] quoted task')
    const quotedOffset = findMarkdownTaskCheckboxOffset(body, { offset: quotedStart }, false)
    expect(quotedOffset).toBe(quotedStart + 3)

    const starLineOffset = findMarkdownTaskCheckboxOffset(body, { line: 2, column: 1 }, true)
    expect(starLineOffset).toBe(body.indexOf('* [X]') + 3)
    expect(toggleMarkdownTaskAtOffset(body, starLineOffset!, false)).toContain('* [ ] second star')

    const orderedStart = body.indexOf('1. [ ]')
    const orderedOffset = findMarkdownTaskCheckboxOffset(body, { offset: orderedStart }, false)
    expect(toggleMarkdownTaskAtOffset(body, orderedOffset!, true)).toContain('1. [x] third ordered')
  })

  it('returns null when source checked state or bracket delimiters do not match', () => {
    expect(findMarkdownTaskCheckboxOffset(body, { offset: 0, line: 1, column: 1 }, true)).toBeNull()
    expect(toggleMarkdownTaskAtOffset(body, 0, true)).toBeNull()
    expect(toggleMarkdownTaskAtOffset(body, body.length, true)).toBeNull()
  })
})

describe('buildConversation', () => {
  const detail = {
    comments: [
      { id: 'c1', author: 'alice', body: 'hi', createdAt: '2026-01-01T00:00:01Z' },
      { id: 'c2', author: 'codecov', body: 'report', createdAt: '2026-01-01T00:00:03Z', isBot: true }
    ],
    reviews: [
      { id: 'r1', author: 'bob', state: 'APPROVED', body: 'LGTM', submittedAt: '2026-01-01T00:00:02Z' },
      { id: 'r2', author: 'bob', state: 'COMMENTED', body: '  ', submittedAt: '2026-01-01T00:00:04Z' }
    ],
    reviewThreads: [
      {
        id: 't1',
        path: 'a.ts',
        line: 1,
        startLine: null,
        isResolved: true,
        isOutdated: false,
        comments: [{ id: 'tc1', author: 'carol', body: 'nit', createdAt: '2026-01-01T00:00:05Z' }]
      }
    ]
  } satisfies Pick<AccountPullRequestDetail, 'comments' | 'reviews' | 'reviewThreads'>

  it('interleaves comments, review summaries, and threads by time, dropping empty review bodies', () => {
    const { items, hiddenCount } = buildConversation(detail, { showBots: true, showResolved: true, order: 'oldest' })
    expect(items.map((i) => i.id)).toEqual(['c1', 'r1', 'c2', 't1'])
    expect(hiddenCount).toBe(0)
  })

  it('hides bot authors and resolved threads and reports how many were hidden', () => {
    const { items, hiddenCount } = buildConversation(detail, { showBots: false, showResolved: false, order: 'newest' })
    expect(items.map((i) => i.id)).toEqual(['r1', 'c1'])
    expect(hiddenCount).toBe(2)
  })
})

describe('buildActivityTimeline', () => {
  const detail = {
    commits: [
      {
        oid: 'a'.repeat(40),
        messageHeadline: 'feat: add timeline',
        committedDate: '2026-01-01T00:00:00Z',
        author: 'alice'
      }
    ],
    comments: [
      { id: 'c1', author: 'alice', body: 'Initial note', createdAt: '2026-01-01T00:00:01Z' },
      { id: 'c2', author: 'codecov[bot]', body: 'Coverage report', createdAt: '2026-01-01T00:00:03Z', isBot: true }
    ],
    reviews: [
      { id: 'r1', author: 'bob', state: 'APPROVED', body: '', submittedAt: '2026-01-01T00:00:02Z' },
      { id: 'r2', author: 'bob', state: 'COMMENTED', body: '   ', submittedAt: '2026-01-01T00:00:04Z' }
    ],
    reviewThreads: [
      {
        id: 't1',
        path: 'src/app.ts',
        line: 10,
        startLine: null,
        isResolved: false,
        isOutdated: false,
        comments: [{ id: 'tc1', author: 'carol', body: 'Rename variable', createdAt: '2026-01-01T00:00:05Z' }]
      }
    ]
  } satisfies Pick<AccountPullRequestDetail, 'commits' | 'comments' | 'reviews' | 'reviewThreads'>

  it('merges commits, body-less approval reviews, comments, and threads in chronological order', () => {
    const { items, hiddenCount } = buildActivityTimeline(detail, {
      showCommits: true,
      showBots: true,
      showResolved: true,
      order: 'oldest'
    })
    expect(items.map((i) => i.id)).toEqual([`commit:${'a'.repeat(40)}`, 'c1', 'r1', 'c2', 't1'])
    expect(hiddenCount).toBe(0)
  })

  it('supports hiding commits, filtering bots, and searching by query', () => {
    const noCommits = buildActivityTimeline(detail, {
      showCommits: false,
      showBots: false,
      showResolved: false,
      order: 'newest'
    })
    expect(noCommits.items.map((i) => i.id)).toEqual(['t1', 'r1', 'c1'])
    expect(noCommits.hiddenCount).toBe(2)

    const searched = buildActivityTimeline(detail, {
      showCommits: true,
      showBots: true,
      showResolved: true,
      order: 'oldest',
      query: 'src/app.ts'
    })
    expect(searched.items.map((i) => i.id)).toEqual(['t1'])
  })
})

describe('selectionToDraftAnchor', () => {
  it('maps a single added line onto the RIGHT side without a range', () => {
    expect(selectionToDraftAnchor({ start: 7, side: 'additions', end: 7 })).toEqual({ line: 7, side: 'RIGHT' })
  })

  it('normalizes an upward drag so the comment anchors on the lower line', () => {
    expect(selectionToDraftAnchor({ start: 12, side: 'deletions', end: 9, endSide: 'deletions' })).toEqual({
      line: 12,
      side: 'LEFT',
      startLine: 9,
      startSide: 'LEFT'
    })
  })

  it('keeps a cross-side range in selection order', () => {
    expect(selectionToDraftAnchor({ start: 4, side: 'deletions', end: 6, endSide: 'additions' })).toEqual({
      line: 6,
      side: 'RIGHT',
      startLine: 4,
      startSide: 'LEFT'
    })
  })
})

describe('applyReactionToggle', () => {
  it('adds a new reaction, joins an existing one, and drops a group the viewer empties', () => {
    const start = [{ content: 'THUMBS_UP' as const, count: 2, viewerHasReacted: false }]
    expect(applyReactionToggle(start, 'HEART', true)).toEqual([
      ...start,
      { content: 'HEART', count: 1, viewerHasReacted: true }
    ])
    expect(applyReactionToggle(start, 'THUMBS_UP', true)).toEqual([
      { content: 'THUMBS_UP', count: 3, viewerHasReacted: true }
    ])
    expect(applyReactionToggle([{ content: 'EYES', count: 1, viewerHasReacted: true }], 'EYES', false)).toEqual([])
  })

  it('ignores a repeated toggle in the same direction so double clicks do not double count', () => {
    const reacted = [{ content: 'ROCKET' as const, count: 1, viewerHasReacted: true }]
    expect(applyReactionToggle(reacted, 'ROCKET', true)).toEqual(reacted)
  })
})

describe('reviewDraftStore', () => {
  const oid = 'a'.repeat(40)

  it('keeps pending comments per pull request, binds commitOid, removes targeted items, and clears all on clearAll', () => {
    reviewDraftStore.clearAll()
    reviewDraftStore.addComment('o/r#1', { path: 'a.ts', line: 1, side: 'RIGHT', body: 'one', commitOid: oid })
    reviewDraftStore.addComment('o/r#1', { path: 'a.ts', line: 2, side: 'RIGHT', body: 'two', commitOid: oid })
    reviewDraftStore.addComment('o/r#2', { path: 'b.ts', line: 3, side: 'LEFT', body: 'other', commitOid: oid })

    const [first] = reviewDraftStore.get('o/r#1').comments
    expect(first.commitOid).toBe(oid)
    reviewDraftStore.removeComment('o/r#1', first.id)

    expect(reviewDraftStore.get('o/r#1').comments.map((c) => c.body)).toEqual(['two'])
    expect(reviewDraftStore.get('o/r#2').comments.map((c) => c.body)).toEqual(['other'])

    reviewDraftStore.clearAll()
    expect(reviewDraftStore.get('o/r#1').comments).toEqual([])
    expect(reviewDraftStore.get('o/r#2').comments).toEqual([])
  })
})

describe('countUnresolvedThreadsByFile', () => {
  const thread = (id: string, path: string, isResolved: boolean) => ({
    id,
    path,
    line: 10,
    startLine: null,
    side: 'RIGHT' as const,
    isResolved,
    isOutdated: false,
    comments: []
  })

  it('counts only unresolved threads per non-empty file path', () => {
    const counts = countUnresolvedThreadsByFile([
      thread('t1', 'src/a.ts', false),
      thread('t2', 'src/a.ts', true),
      thread('t3', 'src/a.ts', false),
      thread('t4', 'src/b.ts', false),
      thread('t5', '', false)
    ])

    expect(counts.get('src/a.ts')).toBe(2)
    expect(counts.get('src/b.ts')).toBe(1)
    expect(counts.has('')).toBe(false)
  })

  it('returns an empty map when every thread is resolved', () => {
    expect(countUnresolvedThreadsByFile([thread('t1', 'src/a.ts', true)]).size).toBe(0)
  })
})

describe('summarizeChecks', () => {
  it('separates skipped/neutral from passed checks and derives overallState', () => {
    expect(summarizeChecks([])).toEqual({
      failed: 0,
      pending: 0,
      passed: 0,
      skipped: 0,
      total: 0,
      overallState: 'NONE'
    })

    expect(
      summarizeChecks([
        check('build', 'SUCCESS'),
        check('lint', 'SKIPPED'),
        check('notes', 'NEUTRAL'),
        check('unit', 'FAILURE'),
        check('cancel', 'CANCELLED'),
        check('e2e', 'PENDING')
      ])
    ).toEqual({
      failed: 2,
      pending: 1,
      passed: 1,
      skipped: 2,
      total: 6,
      overallState: 'FAILURE'
    })

    expect(summarizeChecks([check('skip', 'SKIPPED'), check('neutral', 'NEUTRAL')])).toEqual({
      failed: 0,
      pending: 0,
      passed: 0,
      skipped: 2,
      total: 2,
      overallState: 'SUCCESS'
    })
  })
})

describe('formatCheckDuration', () => {
  it('formats durations cleanly and ignores inverted or invalid timestamps', () => {
    expect(formatCheckDuration('2026-12-11T04:25:00Z', '2026-12-11T04:25:42Z')).toBe('42s')
    expect(formatCheckDuration('2026-12-11T04:25:00Z', '2026-12-11T04:28:00Z')).toBe('3m')
    expect(formatCheckDuration('2026-12-11T04:25:00Z', '2026-12-11T04:28:09Z')).toBe('3m 9s')
    expect(formatCheckDuration('2026-12-11T04:00:00Z', '2026-12-11T05:05:00Z')).toBe('1h 5m')
    expect(formatCheckDuration('2026-12-11T04:28:28Z', '2026-12-11T04:28:19Z')).toBeNull()
    expect(formatCheckDuration(null, '2026-12-11T04:28:19Z')).toBeNull()
    expect(formatCheckDuration('not-a-date', '2026-12-11T04:28:19Z')).toBeNull()
  })
})

describe('groupChecksByWorkflow', () => {
  it('orders workflow groups by severity, sorts jobs inside each group, and marks skipped-only groups', () => {
    const groups = groupChecksByWorkflow([
      check('translate', 'SKIPPED', 'GitHub Content Translator'),
      check('changes', 'SUCCESS', 'CI'),
      check('test-1', 'PENDING', 'Build'),
      check('vercel', 'SUCCESS', null),
      check('test-2', 'FAILURE', 'CI'),
      check('lint', 'SKIPPED', 'CI')
    ])

    expect(groups.map((g) => g.workflowName)).toEqual(['CI', 'Build', null, 'GitHub Content Translator'])
    expect(groups[0].checks.map((c) => c.name)).toEqual(['test-2', 'changes', 'lint'])
    expect(groups[0].skippedOnly).toBe(false)
    expect(groups[3].skippedOnly).toBe(true)
  })

  it('keeps a workflow literally named __other__ separate from unnamed checks', () => {
    const groups = groupChecksByWorkflow([check('unnamed', 'SUCCESS', null), check('named', 'FAILURE', '__other__')])

    expect(groups).toHaveLength(2)
    expect(groups.find((group) => group.workflowName === '__other__')?.checks.map((c) => c.name)).toEqual(['named'])
    expect(groups.find((group) => group.workflowName === null)?.checks.map((c) => c.name)).toEqual(['unnamed'])
  })
})
