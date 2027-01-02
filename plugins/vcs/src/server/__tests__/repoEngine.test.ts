import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import { createGitContextProvider } from '../agentContext'
import { createChangesReader } from '../changesReader'
import { createDiffScopes } from '../diffScopes'
import { createGit, type Git, GitCommandError } from '../git'
import { createGitRefReader } from '../gitRefReader'
import { listCheckoutRefs } from '../refs'
import { resolveRepoFast } from '../repo'
import { GlobalReadSemaphore, REPO_PRIORITY, RepoEngineRegistry, RepoScheduler } from '../repoEngine'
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

function createInstrumentedGit(base: Git) {
  const calls: Array<{ readonly method: 'run' | 'succeeds'; readonly args: readonly string[] }> = []
  const wrapped: Git = {
    getEnvironmentStatus: (signal) => base.getEnvironmentStatus(signal),
    run: (args, options) => {
      calls.push({ method: 'run', args: [...args] })
      return base.run(args, options)
    },
    succeeds: (args, options) => {
      calls.push({ method: 'succeeds', args: [...args] })
      return base.succeeds(args, options)
    },
    forEachNulRecord: base.forEachNulRecord
      ? (args, options, onRecord) => {
          calls.push({ method: 'run', args: [...args] })
          return base.forEachNulRecord!(args, options, onRecord)
        }
      : undefined
  }
  return {
    git: wrapped,
    calls,
    clear: () => {
      calls.length = 0
    }
  }
}

describe('RepoScheduler concurrency, priority, single-flight, and write serialization (AC1)', () => {
  it('enforces per-repo and global heavy-I/O caps, priority ordering, and serialized writes', async () => {
    const globalSem = new GlobalReadSemaphore(4)
    const schedulerA = new RepoScheduler(globalSem, 2)
    const schedulerB = new RepoScheduler(globalSem, 2)

    let maxRepoA = 0
    let activeRepoA = 0
    let maxGlobal = 0
    let activeGlobal = 0
    const startedOrder: string[] = []
    const gates: Array<() => void> = []

    const makeRead = (
      scheduler: RepoScheduler,
      label: string,
      priority: (typeof REPO_PRIORITY)[keyof typeof REPO_PRIORITY],
      isA: boolean
    ) =>
      scheduler.runRead(priority, async () => {
        startedOrder.push(label)
        activeGlobal += 1
        maxGlobal = Math.max(maxGlobal, activeGlobal)
        if (isA) {
          activeRepoA += 1
          maxRepoA = Math.max(maxRepoA, activeRepoA)
        }
        await new Promise<void>((resolve) => {
          gates.push(resolve)
        })
        activeGlobal -= 1
        if (isA) activeRepoA -= 1
        return label
      })

    const tasks = [
      makeRead(schedulerA, 'A-1', REPO_PRIORITY.P1, true),
      makeRead(schedulerA, 'A-2', REPO_PRIORITY.P1, true),
      makeRead(schedulerA, 'A-low', REPO_PRIORITY.P3, true),
      makeRead(schedulerA, 'A-high', REPO_PRIORITY.P0, true),
      makeRead(schedulerB, 'B-1', REPO_PRIORITY.P1, false),
      makeRead(schedulerB, 'B-2', REPO_PRIORITY.P1, false),
      makeRead(schedulerB, 'B-3', REPO_PRIORITY.P1, false)
    ]

    // Wait for initial slots to fill (2 in A, 2 in B = 4 global).
    await vi.waitFor(() => expect(gates.length).toBe(4))
    expect(maxRepoA).toBe(2)
    expect(maxGlobal).toBe(4)

    // Release tasks one by one and confirm P0 preempts P3 in A.
    while (gates.length > 0 || startedOrder.length < 7) {
      const next = gates.shift()
      if (next) next()
      await new Promise((resolve) => setTimeout(resolve, 2))
    }

    await Promise.all(tasks)
    expect(maxRepoA).toBe(2)
    expect(maxGlobal).toBe(4)
    expect(startedOrder.indexOf('A-high')).toBeLessThan(startedOrder.indexOf('A-low'))

    // Verify strict write serialization per repo.
    const writeEvents: string[] = []
    await Promise.all([
      schedulerA.runWrite(async () => {
        writeEvents.push('w1:start')
        await new Promise((resolve) => setTimeout(resolve, 15))
        writeEvents.push('w1:end')
      }),
      schedulerA.runWrite(async () => {
        writeEvents.push('w2:start')
        writeEvents.push('w2:end')
      })
    ])
    expect(writeEvents).toEqual(['w1:start', 'w1:end', 'w2:start', 'w2:end'])
    expect(schedulerA.isIdle).toBe(true)

    schedulerA.dispose()
    schedulerB.dispose()
    globalSem.dispose()
  })

  it('deduplicates single-flight reads and aborts the underlying task only when the last waiter cancels', async () => {
    const globalSem = new GlobalReadSemaphore(4)
    const scheduler = new RepoScheduler(globalSem, 2)
    let taskExecutions = 0
    let underlyingAborted = false
    const deferred = Promise.withResolvers<string>()

    const c1 = new AbortController()
    const c2 = new AbortController()

    const load = (signal: AbortSignal) =>
      scheduler.runSingleFlight(
        'status:/repo',
        REPO_PRIORITY.P1,
        (runSignal) => {
          taskExecutions += 1
          runSignal.addEventListener('abort', () => {
            underlyingAborted = true
          })
          return deferred.promise
        },
        signal
      )

    const p1 = load(c1.signal)
    const p2 = load(c2.signal)
    await vi.waitFor(() => expect(taskExecutions).toBe(1))

    c1.abort()
    await expect(p1).rejects.toThrow()
    expect(underlyingAborted).toBe(false)

    deferred.resolve('ok')
    expect(await p2).toBe('ok')
    expect(underlyingAborted).toBe(false)

    // When all waiters abort, the underlying task aborts too.
    const c3 = new AbortController()
    let started3 = false
    const never = new Promise<string>(() => {})
    const p3 = scheduler.runSingleFlight(
      'status:/repo-2',
      REPO_PRIORITY.P1,
      (runSignal) => {
        started3 = true
        runSignal.addEventListener('abort', () => {
          underlyingAborted = true
        })
        return never
      },
      c3.signal
    )
    await vi.waitFor(() => expect(started3).toBe(true))
    c3.abort()
    await expect(p3).rejects.toThrow()
    expect(underlyingAborted).toBe(true)

    scheduler.dispose()
    globalSem.dispose()
  })
})

describe('VCS RepoEngine CLI consolidation and fast metadata reads (AC1–AC4)', () => {
  let tmp: string
  let repo: string
  let remote: string
  let worktree: string
  let baseGit: Git
  let engines: RepoEngineRegistry

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-engine-')))
    remote = path.join(tmp, 'origin.git')
    repo = path.join(tmp, 'repo')
    worktree = path.join(tmp, 'wt-feature')

    sh(tmp, 'init', '--bare', '-b', 'main', remote)
    sh(tmp, 'init', '-b', 'main', repo)
    sh(repo, 'config', 'maintenance.auto', 'false')
    sh(repo, 'config', 'gc.auto', '0')
    await writeFile(path.join(repo, 'a.txt'), 'line1\nline2\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'init')
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')
    sh(repo, 'remote', 'set-head', 'origin', 'main')
    sh(repo, 'worktree', 'add', '-b', 'feat/wt', worktree, 'main')

    baseGit = createGit({
      shellEnv: async () => env,
      findExecutable: async (name) => (name === 'git' ? gitPath : null)
    })
    engines = new RepoEngineRegistry(baseGit)
  })

  afterEach(async () => {
    engines.dispose()
    await rm(tmp, { recursive: true, force: true })
  })

  it('resolves standard, linked-worktree, and special-character repos plus agentContext with zero Git spawns (AC2)', async () => {
    const inst = createInstrumentedGit(baseGit)
    const testEngines = new RepoEngineRegistry(inst.git)

    try {
      const mainRepo = await resolveRepoFast(inst.git, repo)
      expect(mainRepo).toMatchObject({ root: repo, isLinkedWorktree: false })

      const linkedRepo = await resolveRepoFast(inst.git, worktree)
      expect(linkedRepo).toMatchObject({
        root: worktree,
        commonDir: path.join(repo, '.git'),
        isLinkedWorktree: true
      })

      // Repository path containing spaces and embedded newline resolves without spawning Git.
      if (process.platform !== 'win32') {
        const weirdRepo = path.join(tmp, 'dir with space', 'line1\nline2')
        await mkdir(weirdRepo, { recursive: true })
        sh(weirdRepo, 'init', '-b', 'main')
        const weirdResolved = await resolveRepoFast(inst.git, weirdRepo)
        expect(weirdResolved).toMatchObject({ root: weirdRepo, isLinkedWorktree: false })
      }

      // Agent context provider reads branch and detached HEAD with 0 git subprocesses.
      const contextProvider = createGitContextProvider(inst.git, { engines: testEngines })
      const callCtx = { signal: new AbortController().signal, pluginId: 'cherry.git', generation: 1 }
      const ctxBranch = await contextProvider({ workspacePath: worktree }, callCtx)
      expect(ctxBranch?.content).toContain('Current Git branch: `feat/wt`.')
      expect(ctxBranch?.content).toContain('isolated Git worktree')

      sh(worktree, 'checkout', '--detach', 'HEAD')
      const ctxDetached = await contextProvider({ workspacePath: worktree }, callCtx)
      expect(ctxDetached?.content).toMatch(/Detached HEAD at `[0-9a-f]{7}`\./)
      expect(inst.calls).toHaveLength(0)

      // Symlinked `.git` falls back safely to `git rev-parse`.
      const symTarget = path.join(tmp, 'sym-git')
      const symRepo = path.join(tmp, 'sym-repo')
      await mkdir(symRepo, { recursive: true })
      sh(symRepo, 'init', '-b', 'main')
      await mkdir(symTarget, { recursive: true })
      const linked = path.join(tmp, 'sym-wrapper')
      await mkdir(linked, { recursive: true })
      await symlink(path.join(symRepo, '.git'), path.join(linked, '.git'))
      const fallbackRepo = await resolveRepoFast(inst.git, linked)
      expect(fallbackRepo).not.toBeNull()
      expect(inst.calls.some((c) => c.args[0] === 'rev-parse')).toBe(true)
    } finally {
      testEngines.dispose()
    }
  })

  it('reduces steady-state getStatus to 1 CLI call and invalidates config cache on external edits (AC3)', async () => {
    const inst = createInstrumentedGit(baseGit)
    const testEngines = new RepoEngineRegistry(inst.git)
    const provider = createGitVcsProvider(inst.git, {
      tempDir: path.join(tmp, 'tmp'),
      engines: testEngines
    })

    try {
      // Cold call warms config cache (2 calls: porcelain=v2 + config --list).
      const cold = await provider.getStatus(repo)
      expect(cold.head).toEqual({ kind: 'branch', name: 'main' })
      expect(cold.upstream).toBe('origin/main')
      expect(inst.calls.length).toBe(2)

      // Steady-state call executes ONLY 1 git subprocess (`status --porcelain=v2`).
      inst.clear()
      await writeFile(path.join(repo, 'untracked.txt'), 'hello\n')
      const warm = await provider.getStatus(repo)
      expect(warm).toMatchObject({ dirtyCount: 1, untrackedCount: 1, upstream: 'origin/main' })
      expect(inst.calls).toHaveLength(1)
      expect(inst.calls[0].args).toContain('--porcelain=v2')

      // External config edit busts config cache cleanly via nanosecond stat fingerprint.
      sh(repo, 'config', 'remote.pushDefault', 'custom-remote')
      inst.clear()
      const afterConfig = await provider.getStatus(repo)
      expect(afterConfig.pushDefaultRemote).toBe('custom-remote')
      expect(inst.calls.some((c) => c.args[0] === 'config')).toBe(true)
    } finally {
      testEngines.dispose()
    }
  })

  it('shares CheckoutStatusSnapshot across overview & scopes, eliminates duplicate untracked scans, and uses 1 for-each-ref (AC4)', async () => {
    const inst = createInstrumentedGit(baseGit)
    const testEngines = new RepoEngineRegistry(inst.git)
    const { query, cache } = pluginServerFixture()
    const lifetime = new AbortController()
    const refs = createGitRefReader(inst.git, query, lifetime.signal, testEngines)
    const provider = createGitVcsProvider(inst.git, {
      tempDir: path.join(tmp, 'tmp'),
      engines: testEngines
    })
    const turns = createTurnSnapshotManager({ provider, cache })
    const diff = createDiffScopes(provider, refs, turns, {
      readStatus: (workspacePath, signal) => changes.status(workspacePath, signal)
    })
    const changes = createChangesReader(query, provider, diff)

    try {
      await writeFile(path.join(worktree, 'a.txt'), 'edited\n')
      await writeFile(path.join(worktree, 'new.txt'), 'untracked\n')

      // Warm config + target branch once, then measure steady-state overview.
      await changes.overview(worktree, 's1', lifetime.signal)
      changes.invalidate(worktree)
      inst.clear()

      const overview = await changes.overview(worktree, 's1', lifetime.signal)
      expect(overview?.working.map((f) => f.path).sort()).toEqual(['a.txt', 'new.txt'])
      expect(overview?.files.map((f) => f.path).sort()).toEqual(['a.txt', 'new.txt'])
      expect(overview?.comparison?.id).toContain('origin%2Fmain')

      // Zero `ls-files --others` calls; `target` reused `working` (mergeBase === headOid) -> <= 3 CLI calls total.
      expect(inst.calls.filter((c) => c.args.includes('ls-files'))).toHaveLength(0)
      expect(inst.calls.filter((c) => c.args.includes('--numstat'))).toHaveLength(1)
      expect(inst.calls.length).toBeLessThanOrEqual(3)

      // When feature branch adds a commit ahead of main, `target` diffs against merge-base with <= 3 total calls and 0 `ls-files`.
      sh(worktree, 'add', 'a.txt')
      sh(worktree, 'commit', '-m', 'feat: commit on wt')
      await writeFile(path.join(worktree, 'a.txt'), 'edited again\n')
      await changes.overview(worktree, 's1', lifetime.signal)
      changes.invalidate(worktree)
      inst.clear()

      const diverged = await changes.overview(worktree, 's1', lifetime.signal)
      expect(diverged?.working.map((f) => f.path).sort()).toEqual(['a.txt', 'new.txt'])
      expect(diverged?.files.map((f) => f.path).sort()).toEqual(['a.txt', 'new.txt'])
      expect(inst.calls.filter((c) => c.args.includes('ls-files'))).toHaveLength(0)
      expect(inst.calls.length).toBeLessThanOrEqual(3)

      // listCheckoutRefs uses 1 `for-each-ref` call (no `worktree list` or `symbolic-ref origin/HEAD`).
      inst.clear()
      const refList = await listCheckoutRefs(
        inst.git,
        repo,
        { limit: 50, forPicker: true },
        Promise.resolve('main'),
        lifetime.signal,
        testEngines
      )
      expect(refList.items.find((item) => item.name === 'feat/wt')?.isWorktree).toBe(true)
      expect(refList.items.find((item) => item.name === 'main')?.isDefault).toBe(true)
      expect(inst.calls).toHaveLength(1)
      expect(inst.calls[0].args[0]).toBe('for-each-ref')

      // Fallback when Git < 2.23 rejects `%(worktreepath)` with exit code 129.
      const legacyGit: Git = {
        ...inst.git,
        run: (args, options) => {
          if (args[0] === 'for-each-ref' && args.some((a) => a.includes('worktreepath'))) {
            return Promise.reject(
              new GitCommandError('unknown field', args, 129, 'fatal: unknown field name: worktreepath')
            )
          }
          return inst.git.run(args, options)
        }
      }
      const legacyList = await listCheckoutRefs(
        legacyGit,
        repo,
        { limit: 50, forPicker: true },
        Promise.resolve('main'),
        lifetime.signal,
        testEngines
      )
      expect(legacyList.items.find((item) => item.name === 'feat/wt')?.isWorktree).toBe(true)

      // Inactive background worktree starts inactive and stays idle until explicitly queried.
      const engine = await testEngines.getEngineForRepo((await testEngines.resolveRepo(repo))!)
      const bgTracker = engine.tracker(path.join(tmp, 'bg-wt'), path.join(repo, '.git', 'worktrees', 'bg'))
      expect(bgTracker.isActive).toBe(false)
      inst.clear()
      bgTracker.bumpWorktree()
      expect(inst.calls).toHaveLength(0)
    } finally {
      lifetime.abort()
      testEngines.dispose()
    }
  })

  it('revalidates nested repo boundaries, preserves individual untracked paths, isolates worktree config, and guards cancelled merge-base', async () => {
    const inst = createInstrumentedGit(baseGit)
    const testEngines = new RepoEngineRegistry(inst.git)
    const provider = createGitVcsProvider(inst.git, {
      tempDir: path.join(tmp, 'tmp-regressions'),
      engines: testEngines
    })

    try {
      // 1. Nested repo initialized inside a cached parent subdirectory must not stage files in the parent repo.
      const parent = path.join(tmp, 'parent-repo')
      const child = path.join(parent, 'child-dir')
      await mkdir(child, { recursive: true })
      sh(parent, 'init', '-b', 'main')
      sh(parent, 'config', 'user.email', 'test@example.com')
      sh(parent, 'config', 'user.name', 'Test User')
      await writeFile(path.join(parent, 'outer.txt'), 'outer\n')
      sh(parent, 'add', 'outer.txt')
      sh(parent, 'commit', '-m', 'init parent')
      await writeFile(path.join(parent, 'outer.txt'), 'outer dirty\n')

      expect((await provider.detectRepository(child))?.root).toBe(parent)
      sh(child, 'init', '-b', 'main')
      sh(child, 'config', 'user.email', 'test@example.com')
      sh(child, 'config', 'user.name', 'Test User')
      await writeFile(path.join(child, 'inner.txt'), 'inner\n')

      expect((await provider.detectRepository(child))?.root).toBe(child)
      await provider.stage(child, [])
      expect(sh(child, 'diff', '--cached', '--name-only').trim()).toBe('inner.txt')
      expect(sh(parent, 'diff', '--cached', '--name-only').trim()).toBe('')

      // 2. Main checkout `config.worktree` must not leak into linked worktrees without `config.worktree`.
      const wtRepo = path.join(tmp, 'wt-config-repo')
      const wtLinked = path.join(tmp, 'wt-config-linked')
      await mkdir(wtRepo, { recursive: true })
      sh(wtRepo, 'init', '-b', 'main')
      sh(wtRepo, 'config', 'user.email', 'test@example.com')
      sh(wtRepo, 'config', 'user.name', 'Test User')
      await writeFile(path.join(wtRepo, 'f.txt'), 'v1\n')
      sh(wtRepo, 'add', '.')
      sh(wtRepo, 'commit', '-m', 'init')
      sh(wtRepo, 'config', 'extensions.worktreeConfig', 'true')
      sh(wtRepo, 'worktree', 'add', '-b', 'feat', wtLinked)
      sh(wtRepo, 'config', '--worktree', 'remote.pushDefault', 'mainOnly')

      const mainStatus = await provider.getStatus(wtRepo)
      const linkedStatus = await provider.getStatus(wtLinked)
      expect(mainStatus.pushDefaultRemote).toBe('mainOnly')
      expect(linkedStatus.pushDefaultRemote).toBeNull()

      // 3. Multiple remote fetch URLs preserve `git remote get-url` first-URL semantics.
      sh(wtRepo, 'remote', 'add', 'origin', 'https://a.example/repo.git')
      sh(wtRepo, 'config', '--add', 'remote.origin.url', 'https://b.example/repo.git')
      const detected = await provider.detectRepository(wtRepo)
      expect(detected?.remotes.find((r) => r.name === 'origin')?.url).toBe('https://a.example/repo.git')

      // 4. Deleted upstream tracking ref reports `upstream: null` (preserving Publish action),
      //    and feature branch tracking `origin/main` keeps warm `getStatus` to 1 CLI call.
      const bareOrigin = path.join(tmp, 'bare-origin.git')
      await mkdir(bareOrigin, { recursive: true })
      sh(bareOrigin, 'init', '--bare', '-b', 'main')
      const trackRepo = path.join(tmp, 'track-repo')
      await mkdir(trackRepo, { recursive: true })
      sh(trackRepo, 'init', '-b', 'main')
      sh(trackRepo, 'config', 'user.email', 'test@example.com')
      sh(trackRepo, 'config', 'user.name', 'Test User')
      await writeFile(path.join(trackRepo, 'a.txt'), 'v1\n')
      sh(trackRepo, 'add', '.')
      sh(trackRepo, 'commit', '-m', 'init')
      sh(trackRepo, 'remote', 'add', 'origin', bareOrigin)
      sh(trackRepo, 'push', '-u', 'origin', 'main')
      sh(trackRepo, 'checkout', '-b', 'feat-track', '--track', 'origin/main')

      await provider.getStatus(trackRepo)
      inst.clear()
      const trackStatus = await provider.getStatus(trackRepo)
      expect(trackStatus.upstream).toBe('origin/main')
      expect(trackStatus.pushTarget).toBeNull()
      expect(inst.calls).toHaveLength(1)

      sh(trackRepo, 'update-ref', '-d', 'refs/remotes/origin/main')
      const deletedUpstreamStatus = await provider.getStatus(trackRepo)
      expect(deletedUpstreamStatus.upstream).toBeNull()

      // 5. Cancelled merge-base read must propagate abort and never poison the cache.
      const mbRepo = path.join(tmp, 'mb-repo')
      await mkdir(mbRepo, { recursive: true })
      sh(mbRepo, 'init', '-b', 'main')
      sh(mbRepo, 'config', 'user.email', 'test@example.com')
      sh(mbRepo, 'config', 'user.name', 'Test User')
      await writeFile(path.join(mbRepo, 'base.txt'), 'base\n')
      sh(mbRepo, 'add', '.')
      sh(mbRepo, 'commit', '-m', 'base')
      const baseOid = sh(mbRepo, 'rev-parse', 'HEAD').trim()
      sh(mbRepo, 'checkout', '-b', 'feat')
      sh(mbRepo, 'checkout', 'main')
      await writeFile(path.join(mbRepo, 'main-only.txt'), 'main\n')
      sh(mbRepo, 'add', '.')
      sh(mbRepo, 'commit', '-m', 'main only')
      sh(mbRepo, 'checkout', 'feat')

      const resolvedMb = (await testEngines.resolve(mbRepo))!
      const aborted = new AbortController()
      aborted.abort()
      await expect(
        resolvedMb.engine.meta.getMergeBase(resolvedMb.repo, 'main', baseOid, aborted.signal)
      ).rejects.toThrow()
      const actualMb = await resolvedMb.engine.meta.getMergeBase(resolvedMb.repo, 'main', baseOid)
      expect(actualMb).toBe(baseOid)
    } finally {
      testEngines.dispose()
    }
  })
})
