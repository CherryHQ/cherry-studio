import { execFileSync } from 'node:child_process'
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
})
