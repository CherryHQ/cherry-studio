import { execFileSync } from 'node:child_process'
import { lstat, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createGit, type Git, GitCommandError } from '../git'
import { RepoEngineRegistry } from '../repoEngine'
import { configureManagedWorktreeIndex, probeRepoHealth, RepoHealthAndMaintenance } from '../repoMaintenance'
import { createWorktreeProvisioner } from '../worktreeProvisioner'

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

describe('RepoHealthAndMaintenance and managed worktree index acceleration (AC5 & AC10)', () => {
  let tmp: string
  let repo: string
  let baseGit: Git

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-maint-')))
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

  async function createDistinctPacks(count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      await writeFile(path.join(repo, `f-${i}.txt`), `payload-${i}-${Math.random()}\n`)
      sh(repo, 'add', `f-${i}.txt`)
      sh(repo, 'commit', '-m', `commit ${i}`)
      // Pack only the latest commit's objects into a separate packfile without consolidating existing packs.
      const commitOid = sh(repo, 'rev-parse', 'HEAD')
      const treeOid = sh(repo, 'rev-parse', 'HEAD^{tree}')
      const packInput = `${commitOid}\n${treeOid}\n`
      execFileSync(gitPath, ['pack-objects', path.join(repo, '.git', 'objects', 'pack', `pack-test-${i}`)], {
        cwd: repo,
        env,
        input: packInput
      })
    }
  }

  it('probes health via pure Node fs (0 spawns on healthy repo) and runs only non-destructive derived indexes by default (AC5)', async () => {
    await createDistinctPacks(4)
    // Also create a dangling loose blob to prove maintenance never prunes unreferenced objects.
    const looseOid = execFileSync(gitPath, ['hash-object', '-w', '--stdin'], {
      cwd: repo,
      env,
      input: 'ephemeral-unreferenced-blob\n',
      encoding: 'utf8'
    }).trim()

    const inst = instrumentGit(baseGit)
    const engines = new RepoEngineRegistry(inst.git)
    const maint = new RepoHealthAndMaintenance(inst.git, engines, {
      thresholds: { midxPackThreshold: 3, repackPackThreshold: 10, commitGraphStaleMs: 24 * 60 * 60 * 1000 },
      minProbeIntervalMs: 0
    })

    try {
      const resolved = (await engines.resolve(repo))!
      const beforeReport = await probeRepoHealth(resolved.engine.commonDir, {
        midxPackThreshold: 3,
        repackPackThreshold: 10
      })
      expect(beforeReport.packCount).toBeGreaterThanOrEqual(4)
      expect(beforeReport.hasMidx).toBe(false)
      expect(beforeReport.needsMidx).toBe(true)
      expect(beforeReport.needsCommitGraph).toBe(true)
      expect(inst.calls).toHaveLength(0)

      // Default `derived-indexes` runs commit-graph + multi-pack-index write only.
      const result = await maint.runIfNeeded(resolved.repo, resolved.engine)
      expect(result.ran).toBe(true)
      if (result.ran) {
        expect(result.tasks).toEqual(['commit-graph', 'multi-pack-index'])
      }
      // Verify no destructive gc/prune or global config mutation ever occurred.
      for (const args of inst.calls) {
        expect(args).not.toContain('gc')
        expect(args).not.toContain('prune')
        expect(args).not.toContain('--global')
      }

      // Derived indexes exist on disk and unreferenced loose object is untouched.
      const packEntries = await readdir(path.join(repo, '.git', 'objects', 'pack'))
      expect(packEntries).toContain('multi-pack-index')
      expect(
        (await lstat(path.join(repo, '.git', 'objects', 'info', 'commit-graph')).catch(() => null))?.isFile()
      ).toBe(true)
      expect(sh(repo, 'cat-file', '-t', looseOid)).toBe('blob')

      // Healthy repo subsequent run spawns ZERO git commands.
      inst.clear()
      const healthy = await maint.runIfNeeded(resolved.repo, resolved.engine, { force: true })
      expect(healthy).toMatchObject({ ran: false, reason: 'healthy' })
      expect(inst.calls).toHaveLength(0)
    } finally {
      maint.dispose()
      engines.dispose()
    }
  })

  it('defers while turns are active, backs off on lock failure, and gates incremental-repack behind policy (AC5)', async () => {
    await createDistinctPacks(4)
    const looseOid = execFileSync(gitPath, ['hash-object', '-w', '--stdin'], {
      cwd: repo,
      env,
      input: 'keep-me-across-repack\n',
      encoding: 'utf8'
    }).trim()

    const inst = instrumentGit(baseGit)
    const engines = new RepoEngineRegistry(inst.git)
    let fakeNow = Date.now() + 10_000
    const maint = new RepoHealthAndMaintenance(inst.git, engines, {
      thresholds: { midxPackThreshold: 2, repackPackThreshold: 3 },
      minProbeIntervalMs: 0,
      cooldownMs: 30 * 60 * 1000,
      now: () => fakeNow
    })

    try {
      const resolved = (await engines.resolve(repo))!

      // Disabled mode does zero work.
      const off = await maint.runIfNeeded(resolved.repo, resolved.engine, { modeOverride: 'off' })
      expect(off).toEqual({ ran: false, reason: 'disabled' })
      expect(inst.calls).toHaveLength(0)

      // Active turn defers maintenance cleanly without running git.
      const endTurn = resolved.engine.scheduler.markTurnActive()
      const busy = await maint.runIfNeeded(resolved.repo, resolved.engine)
      expect(busy).toMatchObject({ ran: false, reason: 'busy' })
      expect(inst.calls).toHaveLength(0)
      endTurn()

      // Explicit `incremental-repack` runs geometric repack + pack-refs while preserving loose objects.
      const repacked = await maint.runIfNeeded(resolved.repo, resolved.engine, {
        modeOverride: 'incremental-repack'
      })
      expect(repacked.ran).toBe(true)
      expect(sh(repo, 'cat-file', '-t', looseOid)).toBe('blob')
      for (const args of inst.calls) {
        expect(args).not.toContain('gc')
        expect(args).not.toContain('prune')
      }

      // Lock error enters cooldown backoff and skips retries during cooldown window.
      const failingGit: Git = {
        ...baseGit,
        run: (args) => Promise.reject(new GitCommandError('lock busy', args, 128, 'Unable to create lock file'))
      }
      const failEngines = new RepoEngineRegistry(failingGit)
      const failMaint = new RepoHealthAndMaintenance(failingGit, failEngines, {
        thresholds: { midxPackThreshold: 1, repackPackThreshold: 100, commitGraphStaleMs: 0 },
        minProbeIntervalMs: 0,
        cooldownMs: 30 * 60 * 1000,
        now: () => fakeNow
      })
      try {
        const failResolved = (await failEngines.resolve(repo))!
        const failed = await failMaint.runIfNeeded(failResolved.repo, failResolved.engine)
        expect(failed).toMatchObject({ ran: false, reason: 'failed' })
        const cooled = await failMaint.runIfNeeded(failResolved.repo, failResolved.engine)
        expect(cooled).toEqual({ ran: false, reason: 'cooldown' })
        fakeNow += 31 * 60 * 1000
        const retried = await failMaint.runIfNeeded(failResolved.repo, failResolved.engine)
        expect(retried).toMatchObject({ ran: false, reason: 'failed' })
      } finally {
        failMaint.dispose()
        failEngines.dispose()
      }
    } finally {
      maint.dispose()
      engines.dispose()
    }
  })

  it('enables index.version=4 and untrackedCache on managed worktrees without enabling fsmonitor or mutating main checkout (AC10)', async () => {
    const worktreesRoot = path.join(tmp, 'managed-worktrees')
    const provisioner = createWorktreeProvisioner({
      git: baseGit,
      worktreesRoot
    })

    const mainIndexVersionBefore = sh(repo, 'update-index', '--show-index-version')
    const created = await provisioner.provision(
      {
        parentPath: repo,
        workspaceId: 'ws-1',
        options: { branch: 'feat/indexed-wt', baseRef: 'main' },
        onProgress: () => {}
      },
      { signal: new AbortController().signal }
    )

    expect(sh(created.path, 'update-index', '--show-index-version')).toBe('4')
    // Main checkout index version is untouched and fsmonitor is never enabled.
    expect(sh(repo, 'update-index', '--show-index-version')).toBe(mainIndexVersionBefore)
    expect(() => sh(created.path, 'config', '--get', 'core.fsmonitor')).toThrow()
  })

  it('writes worktree-local config keys when extensions.worktreeConfig is already enabled (AC10)', async () => {
    sh(repo, 'config', 'extensions.worktreeConfig', 'true')
    const wt = path.join(tmp, 'wt-config')
    sh(repo, 'worktree', 'add', '-b', 'feat/wt-cfg', wt, 'main')

    await configureManagedWorktreeIndex(baseGit, wt)
    expect(sh(wt, 'config', '--worktree', '--get', 'core.untrackedCache')).toBe('true')
    expect(sh(wt, 'config', '--worktree', '--get', 'index.version')).toBe('4')
    // Main checkout does not get polluted with worktree-specific config.
    expect(() => sh(repo, 'config', '--local', '--get', 'core.untrackedCache')).toThrow()
  })
})
