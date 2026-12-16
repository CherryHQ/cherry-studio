import { describe, expect, it } from 'vitest'

import type { AccountPullRequestDetail, PullRequestCheck } from '../../server/rpcContract'
import { reviewDraftStore } from '../prReviewDraftStore'
import {
  applyReactionToggle,
  buildConversation,
  findMarkdownTaskCheckboxOffset,
  groupChecks,
  resolvePrimaryAction,
  selectionToDraftAnchor,
  toggleMarkdownTaskAtOffset
} from '../prReviewLogic'

function check(name: string, normalizedState: PullRequestCheck['normalizedState']): PullRequestCheck {
  return {
    id: name,
    name,
    status: 'COMPLETED',
    conclusion: null,
    normalizedState,
    detailsUrl: null,
    runId: null,
    workflowName: null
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
