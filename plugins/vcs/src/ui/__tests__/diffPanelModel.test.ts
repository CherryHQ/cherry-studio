import { describe, expect, it } from 'vitest'

import type { VcsTurnSnapshotDto } from '../../server/rpcContract'
import {
  formatCommitShortAge,
  pickInitialDiffSelection,
  pickLatestTurn,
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
        afterTreeOid: 'after-1',
        promptExcerpt: 'Fix diff'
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

  it('picks the latest turn and converts turn snapshots to selection', () => {
    expect(pickLatestTurn([])).toBeNull()
    const t1: VcsTurnSnapshotDto = {
      turnNumber: 1,
      assistantMessageId: 'm1',
      sessionId: 's1',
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
      promptExcerpt: 'Polish UI',
      beforeTreeOid: 'a1',
      afterTreeOid: 'a2',
      status: 'completed',
      startedAt: 300,
      completedAt: 400,
      fileCount: 2,
      additions: 10,
      deletions: 3
    }
    expect(pickLatestTurn([t1, t2])).toEqual(t2)
    expect(turnToSelection(t2)).toEqual({
      mode: 'turn',
      assistantMessageId: 'm2',
      turnNumber: 2,
      beforeTreeOid: 'a1',
      afterTreeOid: 'a2',
      promptExcerpt: 'Polish UI'
    })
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

  it('formats short commit ages cleanly across ranges', () => {
    const now = Date.UTC(2026, 11, 10, 12, 0, 0)
    expect(formatCommitShortAge(0, now)).toBe('')
    expect(formatCommitShortAge(Number.NaN, now)).toBe('')
    expect(formatCommitShortAge(now - 25_000, now)).toBe('<1m')
    expect(formatCommitShortAge(now - 7 * 60_000, now)).toBe('7m')
    expect(formatCommitShortAge(now - 5 * 3600_000, now)).toBe('5h')
    expect(formatCommitShortAge(now - 12 * 86400_000, now)).toBe('12d')
    const oldMs = new Date(2026, 0, 15, 12, 0, 0).getTime()
    expect(formatCommitShortAge(oldMs, now)).toBe('01-15')
  })
})
