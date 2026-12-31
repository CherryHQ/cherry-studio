import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import type { VcsProvider } from '../../contract'
import type { VcsTurnSnapshotsUpdatedPayload } from '../../contract/events'
import { createDiffScopes } from '../diffScopes'
import { createGit } from '../git'
import { createTurnSnapshotManager } from '../turnSnapshots'
import { createGitVcsProvider } from '../vcsProvider'

const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t'
}
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .split(/\r?\n/)[0]
  .trim()

const git = createGit({
  shellEnv: async () => env,
  findExecutable: async (name) => (name === 'git' ? gitPath : null)
})

function createMemoryPersistCache() {
  const { cache, clearCache } = pluginServerFixture()
  return { ...cache, clear: clearCache }
}

describe('createTurnSnapshotManager', () => {
  let tmp: string
  let repo: string
  let provider: VcsProvider

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-turns-')))
    repo = path.join(tmp, 'repo')
    await mkdir(repo)
    sh(repo, 'init', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'line1\nline2\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'init')
    provider = createGitVcsProvider(git, { tempDir: path.join(tmp, 'git-tmp') })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('captures before and after tree snapshots in persistCache, notifies after write, and clears on cache clear', async () => {
    const cache = createMemoryPersistCache()
    const savedEvents: VcsTurnSnapshotsUpdatedPayload[] = []
    const manager = createTurnSnapshotManager({
      provider,
      cache,
      onSnapshotSaved: (payload) => savedEvents.push(payload)
    })

    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-1',
      workspacePath: repo,
      assistantMessageId: 'msg-1'
    })

    await writeFile(path.join(repo, 'a.txt'), 'line1\nline2-edited\nline3\n')
    await writeFile(path.join(repo, 'new.txt'), 'hello\nworld\n')

    await manager.onTurnAfter({
      sessionId: 'sess-1',
      workspacePath: repo,
      assistantMessageId: 'msg-1',
      status: 'completed'
    })

    const turns = await manager.listTurns(repo, { sessionId: 'sess-1' })
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({
      turnNumber: 1,
      assistantMessageId: 'msg-1',
      sessionId: 'sess-1',
      completeness: 'complete',
      status: 'completed',
      fileCount: 2,
      additions: 4,
      deletions: 1
    })
    expect('promptExcerpt' in turns[0]).toBe(false)
    expect(savedEvents).toEqual([{ sessionId: 'sess-1', workspacePath: repo, assistantMessageId: 'msg-1' }])

    if (turns[0].completeness !== 'complete') throw new Error('expected complete snapshot')
    const diff = await provider.getDiffSummary(repo, {
      kind: 'turn',
      assistantMessageId: 'msg-1',
      beforeTreeOid: turns[0].beforeTreeOid,
      afterTreeOid: turns[0].afterTreeOid
    })
    expect(diff.map((f) => f.path).sort()).toEqual(['a.txt', 'new.txt'])

    cache.clear()
    expect(await manager.listTurns(repo, { sessionId: 'sess-1' })).toEqual([])
  })

  it('round-trips immutable turn selections even after cache eviction and later working edits', async () => {
    const cache = createMemoryPersistCache()
    const manager = createTurnSnapshotManager({ provider, cache })
    const source = createDiffScopes(provider, { getCurrentBranch: async () => ({ branch: 'main' }) }, manager)
    const event = { sessionId: 's', workspacePath: repo, assistantMessageId: 'id:with/slash' }
    await manager.onTurnBefore({ ...event, timing: 'before-send' })
    await writeFile(path.join(repo, 'initial.txt'), 'changed in this turn')
    await manager.onTurnAfter({ ...event, status: 'completed' })
    const noOp = { ...event, assistantMessageId: 'other' }
    await manager.onTurnBefore({ ...noOp, timing: 'before-send' })
    await manager.onTurnAfter({ ...noOp, status: 'completed' })
    const signal = new AbortController().signal
    const scopes = await source.scopes({ workspacePath: repo, sessionId: 's', history: true }, signal)
    const turns = scopes.filter((scope) => scope.kind === 'turn')
    expect(turns).toHaveLength(1)
    cache.clear()
    await writeFile(path.join(repo, 'later.txt'), 'unrelated edit')
    expect((await source.files(repo, turns[0].id, signal)).map((file) => file.path)).toEqual(['initial.txt'])
    const history = await source.scopes({ workspacePath: repo, sessionId: 's', history: true }, signal)
    expect(history.some((scope) => scope.kind === 'turn')).toBe(false)
  })

  it('fences a turn that straddles Clear Cache and lets the next turn save normally', async () => {
    const { cache, clearCache } = pluginServerFixture()
    const onSnapshotSaved = vi.fn()
    const manager = createTurnSnapshotManager({ provider, cache, onSnapshotSaved })
    for (const assistantMessageId of ['old', 'new']) {
      const turn = { sessionId: 'session', workspacePath: repo, assistantMessageId }
      await manager.onTurnBefore({ ...turn, timing: 'before-send' })
      await writeFile(path.join(repo, 'tracked.txt'), assistantMessageId)
      if (assistantMessageId === 'old') clearCache()
      await manager.onTurnAfter({ ...turn, status: 'completed' })
    }
    expect(onSnapshotSaved).toHaveBeenCalledOnce()
    const reopened = createTurnSnapshotManager({ provider, cache })
    expect(await reopened.listTurns(repo, { sessionId: 'session' })).toMatchObject([{ assistantMessageId: 'new' }])
    expect(sh(repo, 'status', '--short')).toContain('tracked.txt')
  })

  it('keeps saved turns across a failed write, restart and recovery without announcing the failed turn', async () => {
    const disk = new Map<string, unknown>()
    const onSnapshotSaved = vi.fn()
    for (const assistantMessageId of ['first', 'failed', 'next']) {
      const { cache } = pluginServerFixture(disk, () => assistantMessageId !== 'failed')
      const manager = createTurnSnapshotManager({ provider, cache, onSnapshotSaved })
      const turn = { sessionId: 'sess-1', workspacePath: repo, assistantMessageId }
      await manager.onTurnBefore({ ...turn, timing: 'already-running' })
      await manager.onTurnAfter({ ...turn, status: 'completed' })

      const saved = (await manager.listTurns(repo)).map((entry) => entry.assistantMessageId)
      expect(saved).toEqual(assistantMessageId === 'next' ? ['next', 'first'] : ['first'])
      expect(disk.size).toBe(1)
    }
    expect(onSnapshotSaved.mock.calls.map(([event]) => event.assistantMessageId)).toEqual(['first', 'next'])
  })

  it('tracks multiple turns in newest-first order, isolates sequential sessions, and handles no-op turns', async () => {
    const cache = createMemoryPersistCache()
    const manager = createTurnSnapshotManager({ provider, cache })

    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'm1'
    })
    await writeFile(path.join(repo, 'a.txt'), 'changed\n')
    await manager.onTurnAfter({
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'm1',
      status: 'completed'
    })

    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'm2'
    })
    await manager.onTurnAfter({ sessionId: 'sess-a', workspacePath: repo, assistantMessageId: 'm2', status: 'stopped' })

    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-b',
      workspacePath: repo,
      assistantMessageId: 'm3'
    })
    await writeFile(path.join(repo, 'b.txt'), 'b\n')
    await manager.onTurnAfter({ sessionId: 'sess-b', workspacePath: repo, assistantMessageId: 'm3', status: 'failed' })

    const sessATurns = await manager.listTurns(repo, { sessionId: 'sess-a' })
    expect(
      sessATurns.map((t) => [
        t.turnNumber,
        t.assistantMessageId,
        t.status,
        t.completeness === 'complete' ? t.fileCount : -1
      ])
    ).toEqual([
      [2, 'm2', 'stopped', 0],
      [1, 'm1', 'completed', 1]
    ])

    const sessBTurns = await manager.listTurns(repo, { sessionId: 'sess-b' })
    expect(
      sessBTurns.map((t) => [
        t.turnNumber,
        t.assistantMessageId,
        t.status,
        t.completeness === 'complete' ? t.fileCount : -1
      ])
    ).toEqual([[1, 'm3', 'failed', 1]])
  })

  it('marks overlapping turns on a shared checkout as incomplete to prevent cross-session misattribution', async () => {
    const cache = createMemoryPersistCache()
    const manager = createTurnSnapshotManager({ provider, cache })

    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'a1'
    })
    await writeFile(path.join(repo, 'a.txt'), 'edited by A\n')

    // Session B starts in the same checkout while Session A is still active.
    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-b',
      workspacePath: repo,
      assistantMessageId: 'b1'
    })
    await writeFile(path.join(repo, 'b.txt'), 'edited by B\n')

    await manager.onTurnAfter({
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'a1',
      status: 'completed'
    })
    await manager.onTurnAfter({
      sessionId: 'sess-b',
      workspacePath: repo,
      assistantMessageId: 'b1',
      status: 'completed'
    })

    const aTurns = await manager.listTurns(repo, { sessionId: 'sess-a' })
    const bTurns = await manager.listTurns(repo, { sessionId: 'sess-b' })
    expect(aTurns[0]).toMatchObject({
      assistantMessageId: 'a1',
      completeness: 'incomplete',
      incompleteReason: 'concurrent-overlap'
    })
    expect(bTurns[0]).toMatchObject({
      assistantMessageId: 'b1',
      completeness: 'incomplete',
      incompleteReason: 'concurrent-overlap'
    })
  })

  it('allows overlapping turns on separate git worktrees without marking overlap', async () => {
    const wtPath = path.join(tmp, 'wt-b')
    sh(repo, 'worktree', 'add', '-b', 'feat-b', wtPath)

    const cache = createMemoryPersistCache()
    const manager = createTurnSnapshotManager({ provider, cache })

    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'a1'
    })
    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-b',
      workspacePath: wtPath,
      assistantMessageId: 'b1'
    })

    await writeFile(path.join(repo, 'only-a.txt'), 'A\n')
    await writeFile(path.join(wtPath, 'only-b.txt'), 'B\n')

    await manager.onTurnAfter({
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'a1',
      status: 'completed'
    })
    await manager.onTurnAfter({
      sessionId: 'sess-b',
      workspacePath: wtPath,
      assistantMessageId: 'b1',
      status: 'completed'
    })

    const [aTurn] = await manager.listTurns(repo, { sessionId: 'sess-a' })
    const [bTurn] = await manager.listTurns(wtPath, { sessionId: 'sess-b' })
    expect(aTurn).toMatchObject({ completeness: 'complete', fileCount: 1 })
    expect(bTurn).toMatchObject({ completeness: 'complete', fileCount: 1 })
  })

  it('marks baseline-timeout and baseline-skipped turns incomplete without blocking', async () => {
    const repository = await provider.detectRepository(repo)
    if (!repository) throw new Error('expected repo')

    const cache = createMemoryPersistCache()
    const slowCapture = Promise.withResolvers<{ treeOid: string; headOid: string | null }>()
    const manager = createTurnSnapshotManager({
      cache,
      beforeTimeoutMs: 25,
      provider: {
        detectRepository: async () => repository,
        captureTreeSnapshot: async (_cwd, _input, opts) => {
          return new Promise((resolve, reject) => {
            const signal = opts?.signal as AbortSignal | undefined
            if (signal?.aborted) {
              reject(new PluginError(PluginErrorCode.TIMEOUT, 'aborted'))
              return
            }
            signal?.addEventListener('abort', () => reject(new PluginError(PluginErrorCode.TIMEOUT, 'aborted')), {
              once: true
            })
            void slowCapture.promise.then(resolve, reject)
          })
        },
        getDiffSummary: async () => []
      }
    })

    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-timeout',
      workspacePath: repo,
      assistantMessageId: 'm-timeout'
    })
    await manager.onTurnAfter({
      sessionId: 'sess-timeout',
      workspacePath: repo,
      assistantMessageId: 'm-timeout',
      status: 'completed'
    })
    const [timedOutTurn] = await manager.listTurns(repo, { sessionId: 'sess-timeout' })
    expect(timedOutTurn).toMatchObject({
      assistantMessageId: 'm-timeout',
      completeness: 'incomplete',
      incompleteReason: 'baseline-timeout'
    })

    const quotaManager = createTurnSnapshotManager({
      cache,
      provider: {
        detectRepository: async () => repository,
        captureTreeSnapshot: async () => {
          throw new PluginError(PluginErrorCode.QUOTA_EXCEEDED, 'too many files')
        },
        getDiffSummary: async () => []
      }
    })
    await quotaManager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-quota',
      workspacePath: repo,
      assistantMessageId: 'm-quota'
    })
    await quotaManager.onTurnAfter({
      sessionId: 'sess-quota',
      workspacePath: repo,
      assistantMessageId: 'm-quota',
      status: 'completed'
    })
    const [quotaTurn] = await quotaManager.listTurns(repo, { sessionId: 'sess-quota' })
    expect(quotaTurn).toMatchObject({
      assistantMessageId: 'm-quota',
      completeness: 'incomplete',
      incompleteReason: 'baseline-skipped'
    })
  })

  it('orders same-session queued turn before-capture after the previous turn finishes after-capture', async () => {
    const repository = await provider.detectRepository(repo)
    if (!repository) throw new Error('expected repo')

    const order: string[] = []
    const releaseFirstAfter = Promise.withResolvers<void>()
    let call = 0
    const manager = createTurnSnapshotManager({
      cache: createMemoryPersistCache(),
      beforeTimeoutMs: 2_000,
      provider: {
        detectRepository: async () => repository,
        captureTreeSnapshot: async () => {
          const current = ++call
          if (current === 2) {
            order.push('t1-after-start')
            await releaseFirstAfter.promise
            order.push('t1-after-end')
          } else if (current === 3) {
            order.push('t2-before')
          }
          return { treeOid: `tree-${current}`, headOid: 'head-1' }
        },
        getDiffSummary: async () => []
      }
    })

    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-q',
      workspacePath: repo,
      assistantMessageId: 'm1'
    })
    const after1 = manager.onTurnAfter({
      sessionId: 'sess-q',
      workspacePath: repo,
      assistantMessageId: 'm1',
      status: 'completed'
    })
    const before2 = manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-q',
      workspacePath: repo,
      assistantMessageId: 'm2'
    })

    // Give after1 time to enter capture before releasing.
    await new Promise((r) => setTimeout(r, 15))
    expect(order).toEqual(['t1-after-start'])
    releaseFirstAfter.resolve()

    await Promise.all([after1, before2])
    await manager.onTurnAfter({
      sessionId: 'sess-q',
      workspacePath: repo,
      assistantMessageId: 'm2',
      status: 'completed'
    })

    expect(order).toEqual(['t1-after-start', 't1-after-end', 't2-before'])
    const turns = await manager.listTurns(repo, { sessionId: 'sess-q' })
    expect(turns.map((t) => [t.assistantMessageId, t.completeness])).toEqual([
      ['m2', 'complete'],
      ['m1', 'complete']
    ])
  })

  it('does not present an already running native turn as an exact pre-edit diff', async () => {
    const manager = createTurnSnapshotManager({ provider, cache: createMemoryPersistCache() })
    const turn = { sessionId: 'native', workspacePath: repo, assistantMessageId: 'msg-placed' }
    await manager.onTurnBefore({ ...turn, timing: 'already-running' })
    await manager.onTurnAfter({ ...turn, status: 'completed' })
    expect(await manager.listTurns(repo)).toMatchObject([
      { completeness: 'incomplete', incompleteReason: 'baseline-skipped' }
    ])
  })

  it('waits for an in-flight before capture when onTurnAfter arrives immediately', async () => {
    const manager = createTurnSnapshotManager({ provider, cache: createMemoryPersistCache() })
    const beforePromise = manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 'sess-race',
      workspacePath: repo,
      assistantMessageId: 'msg-race'
    })
    const afterPromise = manager.onTurnAfter({
      sessionId: 'sess-race',
      workspacePath: repo,
      assistantMessageId: 'msg-race',
      status: 'completed'
    })
    await Promise.all([beforePromise, afterPromise])

    const turns = await manager.listTurns(repo, { sessionId: 'sess-race' })
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ assistantMessageId: 'msg-race', completeness: 'complete' })
  })

  it('ignores non-git workspaces', async () => {
    const nonGit = path.join(tmp, 'plain')
    await mkdir(nonGit)

    const cache = createMemoryPersistCache()
    const manager = createTurnSnapshotManager({ provider, cache })
    await manager.onTurnBefore({
      timing: 'before-send',
      sessionId: 's',
      workspacePath: nonGit,
      assistantMessageId: 'm0'
    })
    await manager.onTurnAfter({ sessionId: 's', workspacePath: nonGit, assistantMessageId: 'm0', status: 'completed' })
    expect(await manager.listTurns(nonGit)).toEqual([])
  })

  it('retains the newest 50 turns for a workspace', async () => {
    const repository = await provider.detectRepository(repo)
    const snapshot = await provider.captureTreeSnapshot(repo, { maxFiles: 10000, timeoutMs: 5000 })
    const manager = createTurnSnapshotManager({
      cache: createMemoryPersistCache(),
      provider: {
        detectRepository: async () => repository,
        captureTreeSnapshot: async () => snapshot,
        getDiffSummary: async () => []
      }
    })
    for (let i = 1; i <= 55; i += 1) {
      await manager.onTurnBefore({
        timing: 'before-send',
        sessionId: 'sess-cap',
        workspacePath: repo,
        assistantMessageId: `m-${i}`
      })
      await manager.onTurnAfter({
        sessionId: 'sess-cap',
        workspacePath: repo,
        assistantMessageId: `m-${i}`,
        status: 'completed'
      })
    }

    const stored = await manager.listTurns(repo)
    expect(stored).toHaveLength(50)
    expect(stored[0].turnNumber).toBe(55)
    expect(stored[49].turnNumber).toBe(6)
  })
})
