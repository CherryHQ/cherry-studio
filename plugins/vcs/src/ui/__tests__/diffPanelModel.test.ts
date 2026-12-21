import { describe, expect, it } from 'vitest'

import type { VcsTurnSnapshotDto } from '../../server/rpcContract'
import {
  dropLoadingDiffEntries,
  formatCommitShortAge,
  isCompleteTurnSnapshot,
  isImmutableDiffSelection,
  pickInitialDiffSelection,
  pickLatestTurn,
  prepareDiffCacheForScope,
  selectionCacheKey,
  selectionToVcsScope,
  turnToSelection
} from '../diffPanelModel'

describe('diffPanelModel', () => {
  it('maps each selection mode to its VcsDiffScopeDto', () => {
    expect(selectionToVcsScope({ mode: 'branch', targetBranch: 'origin/main' })).toEqual({
      kind: 'target',
      targetBranch: 'origin/main'
    })
    expect(selectionToVcsScope({ mode: 'working' })).toEqual({ kind: 'working' })
    expect(selectionToVcsScope({ mode: 'staged' })).toEqual({ kind: 'staged' })
    expect(
      selectionToVcsScope({
        mode: 'turn',
        assistantMessageId: 'msg-1',
        turnNumber: 1,
        beforeTreeOid: 'before-1',
        afterTreeOid: 'after-1'
      })
    ).toEqual({
      kind: 'turn',
      assistantMessageId: 'msg-1',
      beforeTreeOid: 'before-1',
      afterTreeOid: 'after-1'
    })
    expect(selectionToVcsScope({ mode: 'commit', sha: 'abc123456', shortSha: 'abc1234', subject: 'fix bug' })).toEqual({
      kind: 'commit',
      sha: 'abc123456'
    })
  })

  it('builds distinct cache keys for workspace, base ref, turn, and commit sha', () => {
    const a = selectionCacheKey('/repo-a', { mode: 'branch', targetBranch: 'main' })
    const b = selectionCacheKey('/repo-a', { mode: 'branch', targetBranch: 'origin/main' })
    const c = selectionCacheKey('/repo-b', { mode: 'branch', targetBranch: 'main' })
    const d = selectionCacheKey('/repo-a', { mode: 'commit', sha: '1111111', shortSha: '1111111', subject: 'x' })
    const e = selectionCacheKey('/repo-a', {
      mode: 'turn',
      assistantMessageId: 'msg-1',
      turnNumber: 1,
      beforeTreeOid: 'before-1',
      afterTreeOid: 'after-1'
    })
    expect(new Set([a, b, c, d, e]).size).toBe(5)
  })

  it('picks the latest turn, distinguishes incomplete snapshots, and converts complete snapshots without promptExcerpt', () => {
    expect(pickLatestTurn([])).toBeNull()
    const t1: VcsTurnSnapshotDto = {
      turnNumber: 1,
      assistantMessageId: 'm1',
      sessionId: 's1',
      completeness: 'complete',
      beforeTreeOid: 'b1',
      afterTreeOid: 'a1',
      status: 'completed',
      startedAt: 100,
      completedAt: 200,
      fileCount: 1,
      additions: 2,
      deletions: 0
    }
    const t2: VcsTurnSnapshotDto = {
      turnNumber: 2,
      assistantMessageId: 'm2',
      sessionId: 's1',
      completeness: 'complete',
      beforeTreeOid: 'a1',
      afterTreeOid: 'a2',
      status: 'completed',
      startedAt: 300,
      completedAt: 400,
      fileCount: 2,
      additions: 10,
      deletions: 3
    }
    const t3: VcsTurnSnapshotDto = {
      turnNumber: 3,
      assistantMessageId: 'm3',
      sessionId: 's1',
      completeness: 'incomplete',
      incompleteReason: 'concurrent-overlap',
      status: 'completed',
      startedAt: 500,
      completedAt: 600
    }
    expect(pickLatestTurn([t1, t2])).toEqual(t2)
    expect(isCompleteTurnSnapshot(t2)).toBe(true)
    expect(isCompleteTurnSnapshot(t3)).toBe(false)
    expect(pickLatestTurn([t1, t2, t3])).toEqual(t3)
    expect(turnToSelection(t2)).toEqual({
      mode: 'turn',
      assistantMessageId: 'm2',
      turnNumber: 2,
      beforeTreeOid: 'a1',
      afterTreeOid: 'a2'
    })
  })

  it('drops loading entries on abort, invalidates mutable scopes on re-entry, and retains immutable completed diffs', () => {
    expect(isImmutableDiffSelection({ mode: 'working' })).toBe(false)
    expect(isImmutableDiffSelection({ mode: 'staged' })).toBe(false)
    expect(isImmutableDiffSelection({ mode: 'branch', targetBranch: 'main' })).toBe(false)
    expect(isImmutableDiffSelection({ mode: 'commit', sha: 'abc', shortSha: 'abc', subject: 's' })).toBe(true)
    expect(
      isImmutableDiffSelection({
        mode: 'turn',
        assistantMessageId: 'm1',
        turnNumber: 1,
        beforeTreeOid: 'b',
        afterTreeOid: 'a'
      })
    ).toBe(true)

    const cache = {
      '/repo::working::a.ts': { loading: true },
      '/repo::working::b.ts': { loading: false },
      '/repo::commit::sha1::c.ts': { loading: false },
      '/repo::commit::sha1::err.ts': { loading: false, error: 'transient' }
    }

    expect(Object.keys(dropLoadingDiffEntries(cache)).sort()).toEqual([
      '/repo::commit::sha1::c.ts',
      '/repo::commit::sha1::err.ts',
      '/repo::working::b.ts'
    ])

    // Re-activating mutable working scope drops both loading and stale completed entries for working,
    // while keeping completed commit diffs intact.
    const afterWorking = prepareDiffCacheForScope(cache, '/repo::working', { mode: 'working' })
    expect(Object.keys(afterWorking).sort()).toEqual(['/repo::commit::sha1::c.ts', '/repo::commit::sha1::err.ts'])

    // Re-activating immutable commit scope preserves successful entries and clears transient errors for retry.
    const afterCommit = prepareDiffCacheForScope(afterWorking, '/repo::commit::sha1', {
      mode: 'commit',
      sha: 'sha1',
      shortSha: 'sha1',
      subject: 'commit'
    })
    expect(Object.keys(afterCommit)).toEqual(['/repo::commit::sha1::c.ts'])
  })

  it('picks initial scope from branch state and pending working-file click', () => {
    expect(
      pickInitialDiffSelection({ currentBranch: 'feat/x', targetBranch: 'main', hasSelectedWorkingFile: false })
    ).toEqual({ mode: 'branch', targetBranch: 'main' })

    expect(
      pickInitialDiffSelection({ currentBranch: 'main', targetBranch: 'main', hasSelectedWorkingFile: false })
    ).toEqual({ mode: 'working' })

    expect(
      pickInitialDiffSelection({ currentBranch: 'feat/x', targetBranch: 'main', hasSelectedWorkingFile: true })
    ).toEqual({ mode: 'working' })

    expect(
      pickInitialDiffSelection({ currentBranch: 'feat/x', targetBranch: null, hasSelectedWorkingFile: false })
    ).toEqual({ mode: 'working' })
  })

  it('recognizes a qualified current branch while keeping remote and other local targets distinct', () => {
    expect(
      pickInitialDiffSelection({
        currentBranch: 'release',
        targetBranch: 'refs/heads/release',
        hasSelectedWorkingFile: false
      })
    ).toEqual({ mode: 'working' })
    for (const targetBranch of ['refs/heads/main', 'refs/remotes/origin/release']) {
      expect(
        pickInitialDiffSelection({ currentBranch: 'release', targetBranch, hasSelectedWorkingFile: false })
      ).toEqual({ mode: 'branch', targetBranch })
    }
  })

  it('formats short commit ages cleanly across ranges', () => {
    const now = Date.UTC(2026, 11, 10, 12, 0, 0)
    expect(formatCommitShortAge(0, now)).toBe('')
    expect(formatCommitShortAge(Number.NaN, now)).toBe('')
    expect(formatCommitShortAge(now - 25_000, now)).toBe('<1m')
    expect(formatCommitShortAge(now - 7 * 60_000, now)).toBe('7m')
    expect(formatCommitShortAge(now - 3 * 3600_000, now)).toBe('3h')
    expect(formatCommitShortAge(now - 5 * 86400_000, now)).toBe('5d')
    expect(formatCommitShortAge(now - 45 * 86400_000, now)).toMatch(/^\d{2}-\d{2}$/)
  })
})
