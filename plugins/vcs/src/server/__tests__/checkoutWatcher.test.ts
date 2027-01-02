import { execFileSync } from 'node:child_process'
import type { FSWatcher, watch } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import { createChangesReader } from '../changesReader'
import { CheckoutMetadataWatcher } from '../checkoutWatcher'
import { createDiffScopes } from '../diffScopes'
import { createGit, type Git } from '../git'
import { createGitRefReader } from '../gitRefReader'
import { REPO_PRIORITY, RepoEngineRegistry } from '../repoEngine'
import { createTurnSnapshotManager } from '../turnSnapshots'
import { createGitVcsProvider } from '../vcsProvider'

const env: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  ),
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null'
}

const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .trim()
  .split(/\r?\n/)[0]

function sh(cwd: string, ...args: string[]): string {
  return execFileSync(gitPath, args, { cwd, env, encoding: 'utf8' }).trim()
}

function instrumentGit(base: Git) {
  const calls: Array<readonly string[]> = []
  const git: Git = {
    getEnvironmentStatus: (signal) => base.getEnvironmentStatus(signal),
    run: (args, options) => {
      calls.push([...args])
      return base.run(args, options)
    },
    succeeds: (args, options) => {
      calls.push([...args])
      return base.succeeds(args, options)
    }
  }
  return {
    git,
    calls,
    clear: () => {
      calls.length = 0
    }
  }
}

describe('CheckoutTracker dirtyGeneration freshness, metadata watching, and disposal (AC9)', () => {
  let tmp: string
  let repo: string
  let baseGit: Git

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-watch-')))
    repo = path.join(tmp, 'repo')
    sh(tmp, 'init', '-b', 'main', repo)
    sh(repo, 'config', 'maintenance.auto', 'false')
    sh(repo, 'config', 'gc.auto', '0')
    await writeFile(path.join(repo, 'a.txt'), 'v1\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'init')

    baseGit = createGit({
      shellEnv: async () => env,
      findExecutable: async (name) => (name === 'git' ? gitPath : null)
    })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('serves unchanged overview and scopes reads with zero Git spawns and refreshes on external commits, checkouts, and dirty signals', async () => {
    const inst = instrumentGit(baseGit)
    const { query, cache } = pluginServerFixture()
    const lifetime = new AbortController()
    const metaEvents: Array<{ commonDir: string; worktreeRoot?: string }> = []

    const watcher = new CheckoutMetadataWatcher({
      debounceMs: 30,
      onGitMetaChanged: (event) => {
        metaEvents.push(event)
        const engine = engines.getEngineByCommonDir(event.commonDir)
        engine?.invalidateCheckout(event.worktreeRoot)
        query.removeQueries({ queryKey: ['changes'], predicate: (q) => q.state.fetchStatus === 'idle' })
      }
    })
    const engines = new RepoEngineRegistry(inst.git, {
      onRepoResolved: (resolvedRepo, engine) => {
        const tracker = engine.tracker(resolvedRepo.root, resolvedRepo.gitDir)
        tracker.setWatchingGitMeta(watcher.watchCheckout(engine.commonDir, resolvedRepo.gitDir, resolvedRepo.root))
      }
    })
    const refs = createGitRefReader(inst.git, query, lifetime.signal, engines)
    const provider = createGitVcsProvider(inst.git, { tempDir: path.join(tmp, 'tmp'), engines })
    const turns = createTurnSnapshotManager({ provider, engines, cache })
    const diff = createDiffScopes(provider, refs, turns, {
      readStatus: (workspacePath, signal) => changes.status(workspacePath, signal)
    })
    const changes = createChangesReader(query, provider, diff, { engines })

    try {
      const resolved = (await engines.resolve(repo))!
      const tracker = resolved.engine.tracker(resolved.repo.root, resolved.repo.gitDir)
      tracker.setWatchingWorktree(true)
      expect(tracker.isGenerationFreshnessEnabled).toBe(true)
      expect(watcher.activeWatcherCount).toBeGreaterThan(0)

      // Initial load populates caches.
      await writeFile(path.join(repo, 'a.txt'), 'v2\n')
      const firstOverview = await changes.overview(repo, 's1', lifetime.signal)
      expect(firstOverview?.status.dirtyCount).toBe(1)

      // Repeated unchanged overview & scopes complete with ZERO Git subprocesses!
      inst.clear()
      const secondOverview = await changes.overview(repo, 's1', lifetime.signal)
      const firstScopes = await diff.scopes({ workspacePath: repo, sessionId: 's1', history: false }, lifetime.signal)
      expect(secondOverview?.status.dirtyCount).toBe(1)
      expect(firstScopes.some((s) => s.id === 'vcs:working')).toBe(true)
      expect(inst.calls).toHaveLength(0)

      // External CLI commit advances gitMetaGen via watcher / fingerprint and refreshes cleanly.
      sh(repo, 'add', 'a.txt')
      sh(repo, 'commit', '-m', 'external commit')
      await vi.waitFor(() => expect(metaEvents.length).toBeGreaterThan(0), { timeout: 2_000 })
      const afterCommit = await changes.overview(repo, 's1', lifetime.signal)
      expect(afterCommit?.status.dirtyCount).toBe(0)

      // External CLI checkout updates head branch promptly.
      const prevEvents = metaEvents.length
      sh(repo, 'checkout', '-b', 'feat/external')
      await vi.waitFor(() => expect(metaEvents.length).toBeGreaterThan(prevEvents), { timeout: 2_000 })
      const afterCheckout = await changes.overview(repo, 's1', lifetime.signal)
      expect(afterCheckout?.status.head).toEqual({ kind: 'branch', name: 'feat/external' })

      // Worktree dirty signal advances worktreeGen and triggers fresh read.
      await writeFile(path.join(repo, 'new.txt'), 'dirty\n')
      tracker.bumpWorktree()
      const afterEdit = await changes.overview(repo, 's1', lifetime.signal)
      expect(afterEdit?.status.dirtyCount).toBe(1)
    } finally {
      lifetime.abort()
      watcher.dispose()
      engines.dispose()
    }
  })

  it('degrades gracefully on EMFILE and cleanly aborts queues and closes all watchers on dispose', async () => {
    const onGitMetaChanged = vi.fn()
    const failingWatcher = new CheckoutMetadataWatcher({
      debounceMs: 20,
      watchFn: () => {
        const err = Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
        throw err
      },
      onGitMetaChanged
    })

    const attached = failingWatcher.watchCheckout(path.join(repo, '.git'), path.join(repo, '.git'), repo)
    expect(attached).toBe(false)
    expect(failingWatcher.isDegraded).toBe(true)
    expect(failingWatcher.activeWatcherCount).toBe(0)
    failingWatcher.dispose()

    // Normal watcher + queued RepoScheduler task tear down cleanly with zero leaked watchers or post-dispose callbacks.
    const engines = new RepoEngineRegistry(baseGit, { maxRepoReads: 1, maxGlobalReads: 1 })
    const watcher = new CheckoutMetadataWatcher({ debounceMs: 50, onGitMetaChanged })
    const resolved = (await engines.resolve(repo))!
    expect(watcher.watchCheckout(resolved.engine.commonDir, resolved.repo.gitDir, resolved.repo.root)).toBe(true)
    expect(watcher.activeWatcherCount).toBeGreaterThan(0)

    const blocker = Promise.withResolvers<void>()
    const running = resolved.engine.scheduler.runRead(REPO_PRIORITY.P1, () => blocker.promise)
    const queued = resolved.engine.scheduler.runRead(REPO_PRIORITY.P2, async () => 'should-abort')

    watcher.dispose()
    engines.dispose()
    blocker.resolve()

    await expect(queued).rejects.toThrow()
    await running.catch(() => {})
    expect(watcher.activeWatcherCount).toBe(0)
    expect(watcher.pendingTimerCount).toBe(0)

    // Triggering fs change after dispose fires zero callbacks.
    sh(repo, 'checkout', '-b', 'after-dispose')
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(onGitMetaChanged).not.toHaveBeenCalled()
  })

  it('isolates multi-repo metadata invalidation, emits change events for main and linked checkouts, releases watchers on engine eviction, and backs off on EMFILE (F3–F6)', async () => {
    // 1. F3 + F5: Two independent repositories — external branch switch in Repo A must not evict Repo B
    //    and must emit change events for both ordinary main checkouts and linked worktrees.
    const repoB = path.join(tmp, 'repo-b')
    sh(tmp, 'init', '-b', 'main', repoB)
    sh(repoB, 'config', 'maintenance.auto', 'false')
    await writeFile(path.join(repoB, 'b.txt'), 'repo-b-v1\n')
    sh(repoB, 'add', '.')
    sh(repoB, 'commit', '-m', 'init b')

    const linkedA = path.join(tmp, 'repo-a-wt')
    sh(repo, 'worktree', 'add', '-b', 'feat/wt-a', linkedA, 'main')

    const { query, cache } = pluginServerFixture()
    const lifetime = new AbortController()
    const emittedWorkspaces: string[] = []
    const readerBCalls = vi.fn()

    const watcher = new CheckoutMetadataWatcher({
      debounceMs: 25,
      onGitMetaChanged: ({ commonDir, worktreeRoot }) => {
        const engine = engines.getEngineByCommonDir(commonDir)
        if (!engine) return
        const tracked = engine.getTrackedWorkspaces()
        const affected = worktreeRoot ? [worktreeRoot] : tracked
        engine.invalidateCheckout(worktreeRoot)
        if (affected.length > 0) {
          refs.invalidate(affected)
          for (const wsPath of affected) {
            query.removeQueries({
              queryKey: ['changes', wsPath],
              predicate: (q) => q.state.fetchStatus === 'idle'
            })
            emittedWorkspaces.push(wsPath)
          }
        }
      }
    })
    const engines = new RepoEngineRegistry(baseGit, {
      idleEvictMs: 0,
      onRepoResolved: (resolvedRepo, engine) => {
        const tracker = engine.tracker(resolvedRepo.root, resolvedRepo.gitDir)
        tracker.setWatchingGitMeta(watcher.watchCheckout(engine.commonDir, resolvedRepo.gitDir, resolvedRepo.root))
      },
      onEngineEvicted: (commonDir) => {
        watcher.unwatchRepo(commonDir)
      }
    })
    const refs = createGitRefReader(baseGit, query, lifetime.signal, engines)
    const provider = createGitVcsProvider(baseGit, { tempDir: path.join(tmp, 'tmp-multi'), engines })
    const turns = createTurnSnapshotManager({ provider, engines, cache })
    const diff = createDiffScopes(provider, refs, turns, {
      readStatus: (workspacePath, signal) => changes.status(workspacePath, signal)
    })
    const changes = createChangesReader(query, provider, diff, { engines })

    try {
      await changes.overview(repo, 's-a', lifetime.signal)
      await changes.overview(linkedA, 's-wt', lifetime.signal)
      await changes.overview(repoB, 's-b', lifetime.signal)
      await refs.listRefs({ parentPath: repo, limit: 20 }, lifetime.signal)
      await refs.listRefs({ parentPath: repoB, limit: 20 }, lifetime.signal)

      // Mount surface reader on Repo B and confirm its queries survive Repo A branch switch untouched.
      changes.watch(repoB, {
        demand: ['summary'],
        signal: lifetime.signal,
        changed: readerBCalls
      })
      const repoBQueriesBefore = query
        .getQueryCache()
        .getAll()
        .filter((q) => q.queryKey[1] === repoB).length
      expect(repoBQueriesBefore).toBeGreaterThan(0)

      // Switch branch externally in Repo A (ordinary main checkout).
      sh(repo, 'checkout', '-b', 'feat/switch-a')
      await vi.waitFor(() => expect(emittedWorkspaces).toContain(repo), { timeout: 2_000 })
      expect(emittedWorkspaces).not.toContain(repoB)
      expect(readerBCalls).not.toHaveBeenCalled()
      const repoBQueriesAfter = query
        .getQueryCache()
        .getAll()
        .filter((q) => q.queryKey[1] === repoB).length
      expect(repoBQueriesAfter).toBe(repoBQueriesBefore)

      // Stage file in linked worktree A -> emits change event for linked worktree A too.
      emittedWorkspaces.length = 0
      await writeFile(path.join(linkedA, 'wt.txt'), 'wt\n')
      sh(linkedA, 'add', 'wt.txt')
      await vi.waitFor(() => expect(emittedWorkspaces).toContain(linkedA), { timeout: 2_000 })
      expect(readerBCalls).not.toHaveBeenCalled()

      // 2. F4: Idle engine eviction closes ALL watchers owned by evicted engines, and next resolve reattaches.
      expect(watcher.activeWatcherCount).toBeGreaterThan(0)
      engines.evictIdleEngines()
      expect(engines.size).toBe(0)
      expect(watcher.activeWatcherCount).toBe(0)

      await engines.resolve(repo)
      expect(engines.size).toBe(1)
      expect(watcher.activeWatcherCount).toBeGreaterThan(0)
    } finally {
      lifetime.abort()
      watcher.dispose()
      engines.dispose()
    }

    // 3. F6: Bounded backoff on EMFILE prevents repeated fs.watch storms across consecutive reads,
    //    and recovers once the backoff window elapses.
    let fakeNow = 10_000
    let shouldFail = true
    let watchAttempts = 0
    const mockClose = vi.fn()
    const flakyWatcher = new CheckoutMetadataWatcher({
      debounceMs: 20,
      retryBackoffMs: 30_000,
      now: () => fakeNow,
      watchFn: ((_dir: string) => {
        watchAttempts += 1
        if (shouldFail) {
          throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
        }
        return { on: () => {}, close: mockClose } as unknown as FSWatcher
      }) as typeof watch,
      onGitMetaChanged: () => {}
    })

    try {
      for (let i = 0; i < 5; i++) {
        expect(flakyWatcher.watchCheckout(path.join(repo, '.git'), path.join(repo, '.git'), repo)).toBe(false)
        fakeNow += 1_000
      }
      // Only the very first attempt hit fs.watch; all subsequent reads during backoff made 0 attempts.
      expect(watchAttempts).toBe(1)
      expect(flakyWatcher.isDegraded).toBe(true)

      // Advance past retryBackoffMs and allow attachment to succeed -> recovers cleanly.
      shouldFail = false
      fakeNow += 30_000
      expect(flakyWatcher.watchCheckout(path.join(repo, '.git'), path.join(repo, '.git'), repo)).toBe(true)
      expect(flakyWatcher.isDegraded).toBe(false)
      expect(flakyWatcher.activeWatcherCount).toBeGreaterThan(0)
    } finally {
      flakyWatcher.dispose()
    }

    // 4. Failed linked-worktree EMFILE -> unwatchRepo -> unrelated repo recovers cleanly (no stuck degraded state).
    let wtNow = 20_000
    let failLinkedWt = true
    const linkedWtGitDir = path.join(repo, '.git', 'worktrees', 'wt-emfile')
    const wtRecoveryWatcher = new CheckoutMetadataWatcher({
      debounceMs: 20,
      retryBackoffMs: 30_000,
      now: () => wtNow,
      watchFn: ((dir: string) => {
        if (failLinkedWt && dir === linkedWtGitDir) {
          throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
        }
        return { on: () => {}, close: vi.fn() } as unknown as FSWatcher
      }) as typeof watch,
      onGitMetaChanged: () => {}
    })
    try {
      expect(wtRecoveryWatcher.watchCheckout(path.join(repo, '.git'), linkedWtGitDir, linkedA)).toBe(false)
      expect(wtRecoveryWatcher.isDegraded).toBe(true)
      wtRecoveryWatcher.unwatchRepo(path.join(repo, '.git'))
      failLinkedWt = false
      wtNow += 30_000
      expect(wtRecoveryWatcher.watchCheckout(path.join(repoB, '.git'), path.join(repoB, '.git'), repoB)).toBe(true)
      expect(wtRecoveryWatcher.isDegraded).toBe(false)
    } finally {
      wtRecoveryWatcher.dispose()
    }

    // 5. Hierarchical slash-branch ref-only update (`git reset --soft HEAD~1` on `feat/nested/topic`) fires watcher.
    sh(repoB, 'checkout', '-b', 'feat/nested/topic')
    await writeFile(path.join(repoB, 'b.txt'), 'repo-b-v2\n')
    sh(repoB, 'add', 'b.txt')
    sh(repoB, 'commit', '-m', 'second commit on nested branch')
    const nestedEvents: Array<{ commonDir: string; worktreeRoot?: string }> = []
    const nestedWatcher = new CheckoutMetadataWatcher({
      debounceMs: 25,
      onGitMetaChanged: (evt) => nestedEvents.push(evt)
    })
    try {
      expect(nestedWatcher.watchCheckout(path.join(repoB, '.git'), path.join(repoB, '.git'), repoB)).toBe(true)
      sh(repoB, 'reset', '--soft', 'HEAD~1')
      await vi.waitFor(() => expect(nestedEvents.length).toBeGreaterThan(0), { timeout: 2_000 })
    } finally {
      nestedWatcher.dispose()
    }
  })
})
