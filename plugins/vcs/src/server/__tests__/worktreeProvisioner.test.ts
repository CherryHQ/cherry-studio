import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CallContext } from '@cherrystudio/plugin-sdk/server'

import { gitWorktreeHeadMoved } from '../../contract'
import { createGitContextProvider } from '../agentContext'
import { createGit, type Git, GitCommandError, normalizeGitStderr } from '../git'
import { listGitRefs } from '../refs'
import { DEFAULT_VCS_SETTINGS } from '../settings'
import { createGitVcsProvider } from '../vcsProvider'
import {
  createWorktreeProvisioner,
  isFilesystemRootPath,
  isSafeManagedRoot,
  parseStatus,
  readBranchBaseRef,
  readBranchFetchSource,
  type WorktreeState
} from '../worktreeProvisioner'

const cleanXdgConfigHome = mkdtempSync(path.join(tmpdir(), 'vcs-wt-xdg-'))
afterAll(() => {
  rmSync(cleanXdgConfigHome, { recursive: true, force: true })
})

const env: Record<string, string | undefined> = {
  ...process.env,
  XDG_CONFIG_HOME: cleanXdgConfigHome,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t'
}
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) {
  delete env[key]
}
const cleanShellEnv = Object.fromEntries(
  Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
)
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .split(/\r?\n/)[0]
  .trim()

const git = createGit({
  shellEnv: async () => cleanShellEnv,
  findExecutable: async (name) => (name === 'git' ? gitPath : null)
})
const call = (signal = new AbortController().signal): CallContext => ({
  signal,
  pluginId: 'cherry.git',
  generation: 1,
  requestId: 'r'
})

describe('worktree provisioner', () => {
  let tmp: string
  let repo: string
  let root: string
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-plugin-')))
    repo = path.join(tmp, 'repo')
    root = path.join(tmp, 'data', 'worktrees')
    await mkdir(repo)
    sh(repo, 'init', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'a')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'init')
  })

  afterEach(() => rm(tmp, { recursive: true, force: true }))

  const provisioner = () => createWorktreeProvisioner({ git, worktreesRoot: root, logger })

  async function provision(
    options: {
      branch?: string
      baseRef?: string
      fetchRemote?: string
      fetchRef?: string
      allowBranchFallback?: boolean
    } = {}
  ) {
    const result = await provisioner().provision({ parentPath: repo, options, onProgress: () => {} }, call())
    return result as typeof result & { state: WorktreeState }
  }

  it('keeps measured checkout updates and omits credentials, paths and remote text', async () => {
    const events: Array<{ logLine?: string; completed?: number; total?: number }> = []
    const instrumented: Git = {
      ...git,
      run: async (args, options) => {
        if (args[0] === 'worktree' && args[1] === 'add') {
          options.onOutputLine?.('Updating files:  42% (42/100)')
          options.onOutputLine?.('remote: secret-token')
          options.onOutputLine?.("error: external filter 'secret-token' failed 1")
          options.onOutputLine?.('fatal: fixture.txt: smudge filter secret-token failed')
          options.onOutputLine?.('fatal: Authentication failed for https://name:secret-token@example.com')
        }
        return git.run(args, options)
      }
    }
    await createWorktreeProvisioner({ git: instrumented, worktreesRoot: root, logger }).provision(
      { parentPath: repo, options: {}, onProgress: (event) => events.push(event) },
      call()
    )
    expect(events).toContainEqual(
      expect.objectContaining({ completed: 42, total: 100, logLine: 'Updating files: 42% (42/100)' })
    )
    expect(events).toContainEqual(expect.objectContaining({ logLine: 'Git: Authentication failed' }))
    expect(events.filter((event) => event.logLine === 'Git: checkout filter failed')).toHaveLength(1)
    expect(JSON.stringify(events)).not.toContain('secret-token')
  })

  it('applies only to repositories that have a commit', async () => {
    const empty = path.join(tmp, 'empty')
    await mkdir(empty)
    expect(await provisioner().isApplicable({ parentPath: repo }, call())).toBe(true)
    expect(await provisioner().isApplicable({ parentPath: empty }, call())).toBe(false)
    sh(empty, 'init', '-b', 'main')
    expect(await provisioner().isApplicable({ parentPath: empty }, call())).toBe(false)
  })

  it('stays applicable when the cached Git executable disappears and a fallback is available', async () => {
    const oldInstall = path.join(tmp, 'old install')
    const gitInstall = path.dirname(path.dirname(gitPath))
    const oldGit = path.join(oldInstall, path.relative(gitInstall, gitPath))
    // Git for Windows launchers may resolve dependencies in sibling directories.
    await symlink(gitInstall, oldInstall, process.platform === 'win32' ? 'junction' : 'dir')
    const findExecutable = vi.fn(async () => (existsSync(oldGit) ? oldGit : gitPath))
    const runner = createGit({ shellEnv: async () => cleanShellEnv, findExecutable })
    const provider = createWorktreeProvisioner({ git: runner, worktreesRoot: root, logger })

    await expect(provider.isApplicable({ parentPath: repo }, call())).resolves.toBe(true)
    expect(findExecutable).toHaveBeenCalledTimes(1)
    await rename(oldInstall, path.join(tmp, 'moved install'))
    await expect(git.run(['rev-parse', '--is-inside-work-tree'], { cwd: repo })).resolves.toBe('true\n')

    await expect(provider.isApplicable({ parentPath: repo }, call())).resolves.toBe(true)
    expect(findExecutable).toHaveBeenCalledTimes(2)
  })

  it('keeps the detected Git for a missing cwd or a nonzero Git exit', async () => {
    const findExecutable = vi.fn(async () => gitPath)
    const runner = createGit({ shellEnv: async () => cleanShellEnv, findExecutable })
    const args = ['rev-parse', '--verify', 'HEAD']
    await expect(runner.succeeds(args, { cwd: repo })).resolves.toBe(true)

    const missingCwd = path.join(tmp, 'missing')
    await expect(runner.run(args, { cwd: missingCwd })).rejects.toMatchObject({
      cause: expect.objectContaining({ code: 'ENOENT' })
    })
    const nonRepo = path.join(tmp, 'non-repo')
    await mkdir(nonRepo)
    await expect(runner.succeeds(args, { cwd: nonRepo })).resolves.toBe(false)
    await expect(runner.succeeds(args, { cwd: repo })).resolves.toBe(true)
    expect(findExecutable).toHaveBeenCalledTimes(1)
  })

  it('honors a missing explicit Git override without rediscovering a fallback', async () => {
    const findExecutable = vi.fn(async () => gitPath)
    const missingGit = path.join(tmp, path.basename(gitPath))
    const runner = createGit({ shellEnv: async () => cleanShellEnv, findExecutable }, process.platform, {
      getExecutableOverride: async () => missingGit
    })

    await expect(runner.run(['rev-parse', '--show-toplevel'], { cwd: repo })).rejects.toMatchObject({
      cause: expect.objectContaining({ code: 'ENOENT', path: missingGit })
    })
    expect(findExecutable).not.toHaveBeenCalled()
  })

  it('waits for a fork directory reservation before creating the branch or worktree', async () => {
    const prepareDirectory = vi.fn(async (directory: string, state: WorktreeState) => {
      expect(existsSync(directory)).toBe(false)
      expect(sh(repo, 'branch', '--list', state.branch)).toBe('')
      throw new Error('journal unavailable')
    })
    await expect(
      provisioner().provision(
        {
          parentPath: repo,
          options: { branch: 'reserved' },
          source: { kind: 'fork', workingDirectory: repo, prepareDirectory },
          onProgress: () => {}
        },
        call()
      )
    ).rejects.toThrow('journal unavailable')
    expect(prepareDirectory).toHaveBeenCalledOnce()
    expect(sh(repo, 'branch', '--list', 'reserved')).toBe('')
  })

  it.each([true, false])(
    'records branch ownership before checkout and preserves later commits (advanced: %s)',
    async (advanced) => {
      const { path: source } = await provision({ branch: 'source' })
      await writeFile(path.join(source, 'only-in-source'), 'source')
      sh(source, 'add', 'only-in-source')
      sh(source, 'commit', '-m', 'source')
      const checkpoints: boolean[] = []
      const result = await provisioner().provision(
        {
          parentPath: repo,
          options: { branch: 'fork' },
          source: {
            kind: 'fork',
            workingDirectory: source,
            async prepareDirectory(directory, state) {
              checkpoints.push(state.branchCreatedByCherry)
              await mkdir(directory)
              return {
                async checkpoint(next) {
                  checkpoints.push(next.branchCreatedByCherry)
                  expect(await readdir(directory)).toEqual([])
                }
              }
            }
          },
          onProgress: () => {}
        },
        call()
      )
      expect(checkpoints).toEqual([false, true])
      expect(sh(result.path, 'rev-parse', 'HEAD')).toBe(sh(source, 'rev-parse', 'HEAD'))
      if (advanced) sh(result.path, 'commit', '--allow-empty', '-m', 'new work')
      const tip = sh(result.path, 'rev-parse', 'HEAD')
      await provisioner().rollback(result, call())
      expect(existsSync(result.path)).toBe(false)
      if (advanced) expect(sh(repo, 'rev-parse', 'refs/heads/fork')).toBe(tip)
      else expect(sh(repo, 'branch', '--list', 'fork')).toBe('')
    }
  )

  it('checks out a new cherry branch from the current branch under the plugin root', async () => {
    const { path: worktree, state, name } = await provision()

    expect(path.relative(root, worktree).startsWith('..')).toBe(false)
    expect(existsSync(path.join(worktree, 'a.txt'))).toBe(true)
    expect(state).toMatchObject({ repoRoot: repo, baseRef: 'refs/heads/main', branchCreatedByCherry: true })
    expect(state.branch).toMatch(/^cherry\/worktree-/)
    expect(name).toBe(state.branch)
    expect(sh(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(state.branch)
  })

  it('reuses an existing branch but refuses one already checked out', async () => {
    sh(repo, 'branch', 'feature')
    const { state } = await provision({ branch: 'feature' })
    expect(state).toMatchObject({ branch: 'feature', branchCreatedByCherry: false })

    await expect(provision({ branch: 'main' })).rejects.toThrow(/already checked out/)
    await expect(provision({ branch: 'bad..name' })).rejects.toThrow(/Invalid branch name/)
    await expect(provision({ branch: '@{-1}' })).rejects.toThrow(/Invalid branch name/)
    await expect(provision({ branch: '@' })).rejects.toThrow(/Invalid branch name/)
    expect(sh(repo, 'branch', '--list', '@{-1}')).toBe('')
  })

  it('preserves a competing branch created concurrently before update-ref reserves it', async () => {
    sh(repo, 'checkout', '-b', 'competitor-base')
    await writeFile(path.join(repo, 'comp.txt'), 'competitor')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'competitor commit')
    const competitorSha = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'checkout', 'main')

    const racingGit: typeof git = {
      ...git,
      async run(args, opts) {
        if (args[0] === 'update-ref' && args[1] === 'refs/heads/race-branch') {
          sh(repo, 'branch', 'race-branch', competitorSha)
        }
        return git.run(args, opts)
      }
    }
    const racingProvisioner = createWorktreeProvisioner({ git: racingGit, worktreesRoot: root, logger })

    await expect(
      racingProvisioner.provision(
        { parentPath: repo, options: { branch: 'race-branch' }, onProgress: () => {} },
        call()
      )
    ).rejects.toThrow()
    expect(sh(repo, 'rev-parse', 'refs/heads/race-branch')).toBe(competitorSha)
  })

  it('aborts cleanly without resetting a competing branch update that happens after reservation', async () => {
    sh(repo, 'checkout', '-b', 'competitor-base-2')
    await writeFile(path.join(repo, 'comp2.txt'), 'competitor-2')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'competitor commit 2')
    const competitorSha = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'checkout', 'main')

    const racingGit: typeof git = {
      ...git,
      async run(args, opts) {
        if (args[0] === 'worktree' && args[1] === 'add' && args[3] === 'race-after-reserve') {
          sh(repo, 'update-ref', 'refs/heads/race-after-reserve', competitorSha)
        }
        return git.run(args, opts)
      }
    }
    const racingProvisioner = createWorktreeProvisioner({ git: racingGit, worktreesRoot: root, logger })

    await expect(
      racingProvisioner.provision(
        { parentPath: repo, options: { branch: 'race-after-reserve' }, onProgress: () => {} },
        call()
      )
    ).rejects.toThrow(/changed concurrently/i)
    expect(sh(repo, 'rev-parse', 'refs/heads/race-after-reserve')).toBe(competitorSha)
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain('race-after-reserve')
  })

  it('allows creating a worktree from qualified baseRefs over 200 characters (e.g. a 191-char local branch)', async () => {
    const longBranch = `feat/${'a'.repeat(186)}`
    expect(longBranch).toHaveLength(191)
    sh(repo, 'branch', longBranch)
    const qualifiedBaseRef = `refs/heads/${longBranch}`
    expect(qualifiedBaseRef).toHaveLength(202)

    const p = provisioner()
    const parsed = await p.optionsSchema['~standard'].validate({ baseRef: qualifiedBaseRef })
    expect('issues' in parsed).toBe(false)
    const created = (await p.provision(
      { parentPath: repo, options: { baseRef: qualifiedBaseRef }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    expect(created.state.baseRef).toBe(qualifiedBaseRef)
  })

  it('provisions a new cherry branch starting from a remote tracking ref', async () => {
    const remote = path.join(tmp, 'origin.git')
    await mkdir(remote)
    sh(remote, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'checkout', '-b', 'release')
    await writeFile(path.join(repo, 'release.txt'), 'release')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'release commit')
    const releaseSha = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'push', 'origin', 'release')
    sh(repo, 'checkout', 'main')
    sh(repo, 'branch', '-D', 'release')

    const { path: worktree, state } = await provision({ baseRef: 'origin/release' })

    expect(state).toMatchObject({ baseRef: 'origin/release', branchCreatedByCherry: true })
    expect(sh(worktree, 'rev-parse', 'HEAD')).toBe(releaseSha)
    expect(existsSync(path.join(worktree, 'release.txt'))).toBe(true)
  })

  it('fetches the latest upstream for a worktree without moving the selected local base', async () => {
    const remote = path.join(tmp, 'team.git')
    sh(repo, 'init', '--bare', remote)
    sh(repo, 'remote', 'add', 'team', remote)
    sh(repo, 'push', '-u', 'team', 'main:release')
    const local = sh(repo, 'rev-parse', 'main')
    // A push from the source repository can update its own remote-tracking ref.
    const publisher = path.join(tmp, 'publisher')
    sh(tmp, 'clone', '--branch', 'release', remote, publisher)
    sh(publisher, 'commit', '--allow-empty', '-m', 'remote update')
    const latest = sh(publisher, 'rev-parse', 'HEAD')
    sh(publisher, 'push', 'origin', 'release')
    expect(sh(repo, 'rev-parse', 'team/release')).toBe(local)
    const created = await provision({ baseRef: 'refs/heads/main', fetchRemote: 'team', fetchRef: 'refs/heads/release' })
    expect(sh(created.path, 'rev-parse', 'HEAD')).toBe(latest)
    expect(sh(repo, 'rev-parse', 'main')).toBe(local)
  })

  it('starts new worktree sessions from the remote upstream when configured', async () => {
    const remote = path.join(tmp, 'origin.git')
    sh(repo, 'init', '--bare', '-b', 'main', remote)
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')
    const publisher = path.join(tmp, 'publisher')
    sh(tmp, 'clone', remote, publisher)
    sh(publisher, 'commit', '--allow-empty', '-m', 'remote update')
    const latest = sh(publisher, 'rev-parse', 'HEAD')
    sh(publisher, 'push', 'origin', 'main')

    const configured = createWorktreeProvisioner({
      git,
      worktreesRoot: root,
      logger,
      getSettings: async () => ({ ...DEFAULT_VCS_SETTINGS, worktreeStartFromRemote: true })
    })
    const created = await configured.provision({ parentPath: repo, options: {}, onProgress: () => {} }, call())
    expect(sh(created.path, 'rev-parse', 'HEAD')).toBe(latest)
    expect(created.state).toMatchObject({ fetchRemote: 'origin', fetchRef: 'refs/heads/main' })
  })

  it('prefers the repository default remote branch over an incidental feature branch upstream when starting from remote', async () => {
    const remote = path.join(tmp, 'origin.git')
    sh(repo, 'init', '--bare', '-b', 'main', remote)
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')
    sh(repo, 'remote', 'set-head', 'origin', 'main')

    // Check out a feature branch that also tracks origin/feat/wip.
    sh(repo, 'checkout', '-b', 'feat/wip')
    await writeFile(path.join(repo, 'wip.txt'), 'wip')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'wip')
    sh(repo, 'push', '-u', 'origin', 'feat/wip')

    // Advance origin/main remotely so we verify the live fetch hits origin/main, not origin/feat/wip.
    const publisher = path.join(tmp, 'publisher')
    sh(tmp, 'clone', '--branch', 'main', remote, publisher)
    await writeFile(path.join(publisher, 'main-update.txt'), 'latest-main')
    sh(publisher, 'add', '.')
    sh(publisher, 'commit', '-m', 'main remote update')
    const latestMain = sh(publisher, 'rev-parse', 'HEAD')
    sh(publisher, 'push', 'origin', 'main')

    const configured = createWorktreeProvisioner({
      git,
      worktreesRoot: root,
      logger,
      getSettings: async () => ({ ...DEFAULT_VCS_SETTINGS, worktreeStartFromRemote: true })
    })
    const created = await configured.provision({ parentPath: repo, options: {}, onProgress: () => {} }, call())
    expect(sh(created.path, 'rev-parse', 'HEAD')).toBe(latestMain)
    expect(created.state).toMatchObject({ fetchRemote: 'origin', fetchRef: 'refs/heads/main' })
  })

  it('persists per-project mode and remembered worktree base, falling back cleanly when a remembered ref is deleted', async () => {
    const remote = path.join(tmp, 'origin.git')
    sh(repo, 'init', '--bare', '-b', 'main', remote)
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')
    sh(repo, 'remote', 'set-head', 'origin', 'main')
    sh(repo, 'checkout', '-b', 'feat/temp')
    sh(repo, 'push', '-u', 'origin', 'feat/temp')

    let saved: {
      mode: 'current' | 'worktree'
      defaultBase?: { baseRef?: string; fetchRemote?: string; fetchRef?: string; preferRemote?: boolean }
    } = { mode: 'current' }

    const configured = createWorktreeProvisioner({
      git,
      worktreesRoot: root,
      logger,
      readProjectSettings: async () => saved,
      writeProjectMode: async (_workspaceId, next) => {
        saved = { ...saved, mode: next }
        return next
      },
      writeProjectDefaultBase: async (_workspaceId, next) => {
        saved = { ...saved, defaultBase: next }
        return next
      }
    })

    // Mode off -> null.
    expect(await configured.getSessionDefault?.({ workspaceId: 'ws-1', parentPath: repo }, call())).toBeNull()

    // Enabling worktree mode without a saved base resolves to the repository default branch (main), not feat/temp.
    await configured.setSessionDefault?.({ workspaceId: 'ws-1', parentPath: repo, options: {} }, call())
    expect(await configured.getSessionDefault?.({ workspaceId: 'ws-1', parentPath: repo }, call())).toEqual({
      baseRef: 'refs/heads/main'
    })

    // Remembering origin/main survives switching back to current checkout and re-enabling worktree mode.
    await configured.setSessionDefault?.(
      {
        workspaceId: 'ws-1',
        parentPath: repo,
        options: {
          baseRef: 'refs/heads/main',
          fetchRemote: 'origin',
          fetchRef: 'refs/heads/main',
          preferRemote: true
        }
      },
      call()
    )
    await configured.setSessionDefault?.({ workspaceId: 'ws-1', parentPath: repo, options: null }, call())
    expect(await configured.getSessionDefault?.({ workspaceId: 'ws-1', parentPath: repo }, call())).toBeNull()
    await configured.setSessionDefault?.({ workspaceId: 'ws-1', parentPath: repo, options: {} }, call())
    expect(await configured.getSessionDefault?.({ workspaceId: 'ws-1', parentPath: repo }, call())).toEqual({
      baseRef: 'refs/heads/main',
      fetchRemote: 'origin',
      fetchRef: 'refs/heads/main',
      preferRemote: true
    })

    // Deleting a remembered feature branch falls back to origin/main while preserving preferRemote=true.
    await configured.setSessionDefault?.(
      {
        workspaceId: 'ws-1',
        parentPath: repo,
        options: {
          baseRef: 'refs/heads/feat/temp',
          fetchRemote: 'origin',
          fetchRef: 'refs/heads/feat/temp',
          preferRemote: true
        }
      },
      call()
    )
    sh(repo, 'checkout', 'main')
    sh(repo, 'branch', '-D', 'feat/temp')
    sh(repo, 'update-ref', '-d', 'refs/remotes/origin/feat/temp')
    expect(await configured.getSessionDefault?.({ workspaceId: 'ws-1', parentPath: repo }, call())).toEqual({
      baseRef: 'refs/heads/main',
      fetchRemote: 'origin',
      fetchRef: 'refs/heads/main',
      preferRemote: true
    })
  })

  it('does not silently restore a stale local branch when a remembered upstream is deleted (pruned or unpruned)', async () => {
    const remote = path.join(tmp, 'origin.git')
    sh(repo, 'init', '--bare', '-b', 'main', remote)
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')
    sh(repo, 'remote', 'set-head', 'origin', 'main')
    const mainHead = sh(repo, 'rev-parse', 'refs/heads/main')

    sh(repo, 'checkout', '-b', 'topic')
    await writeFile(path.join(repo, 'topic.txt'), 'topic')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'topic')
    sh(repo, 'push', '-u', 'origin', 'topic')

    let saved: {
      mode: 'current' | 'worktree'
      defaultBase?: { baseRef?: string; fetchRemote?: string; fetchRef?: string; preferRemote?: boolean }
    } = {
      mode: 'worktree',
      defaultBase: {
        baseRef: 'refs/heads/topic',
        fetchRemote: 'origin',
        fetchRef: 'refs/heads/topic',
        preferRemote: true
      }
    }

    const configured = createWorktreeProvisioner({
      git,
      worktreesRoot: root,
      logger,
      readProjectSettings: async () => saved,
      writeProjectDefaultBase: async (_ws, next) => {
        saved = { ...saved, defaultBase: next }
        return next
      }
    })

    // Delete origin/topic on the remote WITHOUT pruning the local tracking ref first.
    sh(remote, 'branch', '-D', 'topic')
    const created = await configured.provision(
      {
        workspaceId: 'ws-1',
        parentPath: repo,
        options: {
          baseRef: 'refs/heads/topic',
          fetchRemote: 'origin',
          fetchRef: 'refs/heads/topic',
          preferRemote: true
        },
        onProgress: () => {}
      },
      call()
    )
    expect(sh(created.path, 'rev-parse', 'HEAD')).toBe(mainHead)
    expect(created.state).toMatchObject({ fetchRemote: 'origin', fetchRef: 'refs/heads/main' })
    expect(saved.defaultBase).toEqual({ preferRemote: true })

    // Case 2: pruned tracking ref while local topic still exists must NOT fall back to local topic with remote=null.
    saved = {
      mode: 'worktree',
      defaultBase: {
        baseRef: 'refs/heads/topic',
        fetchRemote: 'origin',
        fetchRef: 'refs/heads/topic',
        preferRemote: true
      }
    }
    sh(repo, 'update-ref', '-d', 'refs/remotes/origin/topic')
    expect(await configured.getSessionDefault?.({ workspaceId: 'ws-1', parentPath: repo }, call())).toEqual({
      baseRef: 'refs/heads/main',
      fetchRemote: 'origin',
      fetchRef: 'refs/heads/main',
      preferRemote: true
    })
  })

  it('honors the project remembered local base when provisioning with empty options before UI defaults hydrate', async () => {
    sh(repo, 'checkout', '-b', 'release')
    await writeFile(path.join(repo, 'release.txt'), 'release')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'release')
    const releaseHead = sh(repo, 'rev-parse', 'HEAD')

    sh(repo, 'checkout', '-b', 'feature')
    await writeFile(path.join(repo, 'feature.txt'), 'feature')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'feature')

    const configured = createWorktreeProvisioner({
      git,
      worktreesRoot: root,
      logger,
      getSettings: async () => ({ ...DEFAULT_VCS_SETTINGS, worktreeStartFromRemote: false }),
      readProjectSettings: async () => ({
        mode: 'worktree',
        defaultBase: { baseRef: 'refs/heads/release', preferRemote: false }
      })
    })

    const created = await configured.provision(
      { workspaceId: 'ws-1', parentPath: repo, options: {}, onProgress: () => {} },
      call()
    )
    expect(sh(created.path, 'rev-parse', 'HEAD')).toBe(releaseHead)
  })

  it('resolves remote fetch source from custom Git fetch refspecs instead of splitting tracking names', async () => {
    const remote = path.join(tmp, 'custom-origin.git')
    sh(repo, 'init', '--bare', '-b', 'main', remote)
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')
    sh(repo, 'checkout', '-b', 'release/v1')
    await writeFile(path.join(repo, 'rel.txt'), 'v1')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'release v1')
    sh(repo, 'push', 'origin', 'release/v1')
    sh(repo, 'checkout', 'main')
    sh(repo, 'branch', '-D', 'release/v1')

    // Custom refspec maps remote refs/heads/release/* -> local refs/remotes/origin/releases/*
    sh(repo, 'config', '--replace-all', 'remote.origin.fetch', '+refs/heads/release/*:refs/remotes/origin/releases/*')
    sh(repo, 'fetch', 'origin')

    const listed = await listGitRefs(git, repo, { forPicker: true })
    const mapped = listed.items.find((item) => item.ref === 'refs/remotes/origin/releases/v1')
    expect(mapped?.upstream).toEqual({ remote: 'origin', ref: 'refs/heads/release/v1' })
  })

  it('reports uncommitted and unpushed work as release risks', async () => {
    const { path: worktree, state } = await provision()
    const inspect = () => provisioner().inspectRelease({ path: worktree, state }, call())

    expect(await inspect()).toEqual({
      risks: [],
      options: [{ id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: true }]
    })

    await writeFile(path.join(worktree, 'b.txt'), 'b')
    expect((await inspect()).risks).toEqual([{ messageKey: 'worktree.risk.uncommitted', params: { count: 1 } }])

    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'work')
    expect(await inspect()).toMatchObject({
      risks: [{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }],
      options: [{ id: 'deleteBranch', defaultChecked: false }]
    })
  })

  it('removes the worktree and, when asked, its branch', async () => {
    const { path: worktree, state } = await provision()

    await provisioner().release({ path: worktree, state, force: false, options: { deleteBranch: true } }, call())

    expect(existsSync(worktree)).toBe(false)
    expect(sh(repo, 'branch', '--list', state.branch)).toBe('')
  })

  it('refuses to remove a directory outside its worktree root', async () => {
    const { state } = await provision()
    await expect(provisioner().release({ path: repo, state, force: true, options: {} }, call())).rejects.toThrow(
      /outside/
    )
    expect(existsSync(repo)).toBe(true)
  })

  it('rolls back the checkout and the branch it created', async () => {
    const { path: worktree, state } = await provision()

    await provisioner().rollback({ path: worktree, state }, call())

    expect(existsSync(worktree)).toBe(false)
    expect(sh(repo, 'branch', '--list', state.branch)).toBe('')
  })

  it('finishes rollback after the worktree directory disappeared', async () => {
    const { path: worktree, state } = await provision()
    await rm(worktree, { recursive: true })
    const retry = { path: worktree, state, directoryMissing: true }
    await provisioner().rollback(retry, call())
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(worktree)
    expect(sh(repo, 'branch', '--list', state.branch)).toBe('')
  })

  it('retries rollback after a transient branch lock even after unregistering the missing checkout', async () => {
    const { path: worktree, state } = await provision({ branch: 'locked-rollback' })
    await rm(worktree, { recursive: true })
    const retry = { path: worktree, state, directoryMissing: true }
    const lock = path.join(state.commonDir, 'refs', 'heads', state.branch + '.lock')
    await writeFile(lock, '')
    await expect(provisioner().rollback(retry, call())).rejects.toThrow()
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(worktree)
    expect(sh(repo, 'rev-parse', 'refs/heads/locked-rollback')).toBe(state.createdBranchOid)
    await unlink(lock)
    await provisioner().rollback(retry, call())
    expect(sh(repo, 'branch', '--list', state.branch)).toBe('')
    await provisioner().rollback(retry, call())
  })

  it('preserves a replacement registered after the host observed a missing worktree', async () => {
    const { path: worktree, state } = await provision()
    sh(repo, 'worktree', 'remove', worktree)
    sh(repo, 'worktree', 'add', worktree, state.branch)
    const retry = { path: worktree, state, directoryMissing: true }
    await expect(provisioner().rollback(retry, call())).rejects.toThrow()
    expect(sh(worktree, 'branch', '--show-current')).toBe(state.branch)
    expect(sh(repo, 'worktree', 'list', '--porcelain')).toContain(worktree)
  })

  it('gives the Agent its branch and warns it off the main checkout inside a worktree', async () => {
    const context = createGitContextProvider(git)
    const { path: worktree, state } = await provision()

    expect((await context({ workspacePath: repo }, call()))?.content).toBe('Current Git branch: `main`.')
    const inWorktree = await context({ workspacePath: worktree }, call())
    expect(inWorktree?.content).toContain(`Current Git branch: \`${state.branch}\``)
    expect(inWorktree?.content).toContain(`isolated Git worktree of \`${repo}\``)
    expect(await context({ workspacePath: tmp }, call())).toBeNull()
  })

  it('reports the exact branch name in Agent context when a tag shares the branch name', async () => {
    const context = createGitContextProvider(git)
    sh(repo, 'checkout', '-b', 'release')
    sh(repo, 'tag', 'release')

    expect((await context({ workspacePath: repo }, call()))?.content).toBe('Current Git branch: `release`.')

    sh(repo, 'checkout', '--detach', 'HEAD')
    const shortSha = sh(repo, 'rev-parse', '--short', 'HEAD')
    expect((await context({ workspacePath: repo }, call()))?.content).toBe(`Detached HEAD at \`${shortSha}\`.`)
  })

  it('reports unpushed commits on Cherry-created branch after worktree switches to another branch', async () => {
    const remote = path.join(tmp, 'remote.git')
    sh(tmp, 'init', '--bare', remote)
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')

    const { path: worktree, state } = await provision({ branch: 'feat/switched-away' })
    await writeFile(path.join(worktree, 'c1.txt'), 'c1')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'c1')
    await writeFile(path.join(worktree, 'c2.txt'), 'c2')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'c2')

    sh(worktree, 'checkout', '-b', 'other-clean', 'main')

    const localOnlyInspect = await provisioner().inspectRelease({ path: worktree, state }, call())
    expect(localOnlyInspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 2 } }])
    expect(localOnlyInspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])

    // Partial push: c1 is pushed to origin/<branch> with upstream configured, c2 stays local-only.
    sh(worktree, 'checkout', state.branch)
    sh(worktree, 'reset', '--hard', 'HEAD~1')
    sh(worktree, 'push', '-u', 'origin', state.branch)
    await writeFile(path.join(worktree, 'c2.txt'), 'c2')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'c2-local')
    sh(worktree, 'checkout', 'other-clean')

    const partialPushInspect = await provisioner().inspectRelease({ path: worktree, state }, call())
    expect(partialPushInspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }])
    expect(partialPushInspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])

    // Once c2 is also pushed to origin/<branch>, deleteBranch becomes safe again.
    sh(worktree, 'push', 'origin', `${state.branch}:${state.branch}`)
    const fullyPushedInspect = await provisioner().inspectRelease({ path: worktree, state }, call())
    expect(fullyPushedInspect.risks).toEqual([])
    expect(fullyPushedInspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: true }
    ])

    // No false positive if the provisioned branch was already deleted manually.
    sh(repo, 'branch', '-D', state.branch)
    const deletedBranchInspect = await provisioner().inspectRelease({ path: worktree, state }, call())
    expect(deletedBranchInspect.risks).toEqual([])
    expect(deletedBranchInspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: true }
    ])
  })

  it('excludes retained remote and local branches when counting unpushed commits even with a resolved baseRef', async () => {
    const remote = path.join(tmp, 'remote-no-upstream.git')
    sh(tmp, 'init', '--bare', remote)
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')

    const { path: worktree, state } = await provision({ branch: 'feat/partial-push-no-upstream' })
    await writeFile(path.join(worktree, 'c1.txt'), 'c1')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'c1')
    // Push c1 to origin without setting an upstream (`-u`).
    sh(worktree, 'push', 'origin', state.branch)

    await writeFile(path.join(worktree, 'c2.txt'), 'c2')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'c2')

    sh(worktree, 'checkout', '--detach', 'main')
    await writeFile(path.join(worktree, 'd1.txt'), 'd1')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'd1')

    const beforeUpstreamInspect = await provisioner().inspectRelease({ path: worktree, state }, call())
    expect(beforeUpstreamInspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 2 } }])
    expect(beforeUpstreamInspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])

    // Setting an upstream and adding a second detached commit must increase the reported unpushed count.
    sh(worktree, 'branch', '-u', `origin/${state.branch}`, state.branch)
    await writeFile(path.join(worktree, 'd2.txt'), 'd2')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'd2')

    const afterCommitInspect = await provisioner().inspectRelease({ path: worktree, state }, call())
    expect(afterCommitInspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 3 } }])
    expect(afterCommitInspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])

    // Saving detached HEAD onto another local branch retains d1/d2 while still counting c2 on the provisioned branch.
    sh(worktree, 'branch', 'saved-detached')
    const savedDetachedInspect = await provisioner().inspectRelease({ path: worktree, state }, call())
    expect(savedDetachedInspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }])
  })

  it('deduplicates unpushed commits when HEAD is detached and Cherry branch diverged', async () => {
    const { path: worktree, state } = await provision({ branch: 'feat/diverged-head' })
    await writeFile(path.join(worktree, 'shared.txt'), 'shared')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'shared c1')
    await writeFile(path.join(worktree, 'branch-only.txt'), 'branch-only')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'branch c2')

    sh(worktree, 'checkout', '--detach', 'HEAD~1')
    await writeFile(path.join(worktree, 'detached-only.txt'), 'detached-only')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'detached d1')

    const inspect = await provisioner().inspectRelease({ path: worktree, state }, call())
    expect(inspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 3 } }])
    expect(inspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])
  })

  it('reports unpushed commits on Cherry-created branch even if worktree directory is missing', async () => {
    const { path: worktree, state } = await provision({ branch: 'feat/missing-dir' })
    await writeFile(path.join(worktree, 'c1.txt'), 'c1')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'c1')
    await writeFile(path.join(worktree, 'c2.txt'), 'c2')
    sh(worktree, 'add', '.')
    sh(worktree, 'commit', '-m', 'c2')

    await rm(worktree, { recursive: true, force: true })

    const inspect = await provisioner().inspectRelease({ path: worktree, state }, call())
    expect(inspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 2 } }])
    expect(inspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])
  })
})

describe('parseStatus', () => {
  it('counts a rename once', () => {
    expect(parseStatus('R  new.txt\0old.txt\0?? x\0 M y\0')).toEqual({ changed: 3 })
  })
})

describe('createWorktreeProvisioner with settings', () => {
  let tmp: string
  let repo: string
  let worktreesRoot: string
  let customRoot: string

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-settings-')))
    repo = path.join(tmp, 'repo')
    worktreesRoot = path.join(tmp, 'default-wt')
    customRoot = path.join(tmp, 'custom-wt')
    await mkdir(repo)
    sh(repo, 'init', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'init')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'init')
  })

  afterEach(() => rm(tmp, { recursive: true, force: true }))

  it('applies configured branchPrefix, rootDir, and deleteBranchDefault', async () => {
    let deleteDefault: 'when-safe' | 'always' | 'never' = 'never'
    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      getSettings: async () => ({
        ...DEFAULT_VCS_SETTINGS,
        worktreeBranchPrefix: 'ai/',
        worktreeRootDir: customRoot,
        worktreeDeleteBranchDefault: deleteDefault
      })
    })

    const created = await p.provision({ parentPath: repo, options: {}, onProgress: () => {} }, call())
    expect(created.state.branch.startsWith('ai/worktree-')).toBe(true)
    expect(created.path.startsWith(customRoot)).toBe(true)

    const inspectNever = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(inspectNever.options[0]?.defaultChecked).toBe(false)

    deleteDefault = 'always'
    await writeFile(path.join(created.path, 'dirty.txt'), 'uncommitted')
    const inspectAlways = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(inspectAlways.options[0]?.defaultChecked).toBe(true)

    await p.release({ path: created.path, state: created.state, force: true, options: { deleteBranch: true } }, call())
  })

  it('cleans up partial directory and created branch when provision fails or is aborted mid-flight', async () => {
    const controller = new AbortController()
    let sawWorktreeAdd = false
    const abortingGit = {
      ...git,
      async run(args: readonly string[], opts: Parameters<typeof git.run>[1]) {
        if (args[0] === 'worktree' && args[1] === 'add') {
          sawWorktreeAdd = true
          // Let git create the worktree, then abort as if cancellation arrived mid-step
          await git.run(args, { cwd: opts.cwd, timeoutMs: opts.timeoutMs })
          controller.abort(new Error('cancelled'))
          throw new Error('Aborted during worktree add')
        }
        return git.run(args, opts)
      }
    }

    const p = createWorktreeProvisioner({
      git: abortingGit,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    await expect(
      p.provision(
        { parentPath: repo, options: { branch: 'abort-branch' }, onProgress: () => {} },
        call(controller.signal)
      )
    ).rejects.toThrow(/Aborted/)

    expect(sawWorktreeAdd).toBe(true)
    expect(sh(repo, 'branch', '--list', 'abort-branch')).toBe('')
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain('abort-branch')
    const buckets = await readdir(worktreesRoot)
    for (const bucket of buckets) {
      expect(await readdir(path.join(worktreesRoot, bucket))).toEqual([])
    }
  })

  it('allows releasing worktrees in legacyWorktreesRoot after migrating the default worktreesRoot', async () => {
    const legacyRoot = path.join(tmp, 'legacy-wt')
    const homeRoot = path.join(tmp, 'home-wt')
    const silentLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }

    const legacyProvisioner = createWorktreeProvisioner({ git, worktreesRoot: legacyRoot, logger: silentLogger })
    const createdLegacy = (await legacyProvisioner.provision(
      { parentPath: repo, options: { branch: 'feat/legacy-wt' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    expect(createdLegacy.path.startsWith(legacyRoot)).toBe(true)

    // Historical persisted states lacked `managedRoot`.
    const withoutLegacyRoot = createWorktreeProvisioner({
      git,
      worktreesRoot: path.join(homeRoot, 'worktrees'),
      logger: silentLogger
    })
    const historicalRaw = {
      repoRoot: createdLegacy.state.repoRoot,
      commonDir: createdLegacy.state.commonDir,
      branch: createdLegacy.state.branch,
      baseRef: createdLegacy.state.baseRef,
      branchCreatedByCherry: createdLegacy.state.branchCreatedByCherry
    }
    const validated = await withoutLegacyRoot.stateSchema['~standard'].validate(historicalRaw)
    if (validated.issues) {
      throw new Error(`Expected historical state to validate: ${JSON.stringify(validated.issues)}`)
    }
    const historicalState: WorktreeState = validated.value

    await expect(
      withoutLegacyRoot.release(
        { path: createdLegacy.path, state: historicalState, force: false, options: { deleteBranch: true } },
        call()
      )
    ).rejects.toThrow(/Refusing to remove/)
    expect(existsSync(createdLegacy.path)).toBe(true)

    const migratedProvisioner = createWorktreeProvisioner({
      git,
      worktreesRoot: path.join(homeRoot, 'worktrees'),
      legacyWorktreesRoot: legacyRoot,
      logger: silentLogger
    })

    await migratedProvisioner.release(
      { path: createdLegacy.path, state: historicalState, force: false, options: { deleteBranch: true } },
      call()
    )
    expect(existsSync(createdLegacy.path)).toBe(false)

    await expect(
      migratedProvisioner.release(
        { path: path.join(tmp, 'outside-root'), state: historicalState, force: false, options: {} },
        call()
      )
    ).rejects.toThrow(/Refusing to remove/)
  })

  it('releases worktrees created under a custom root even after Clear Data resets or changes worktreeRootDir', async () => {
    let configuredRoot = customRoot
    const silentLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: silentLogger,
      getSettings: async () => ({ ...DEFAULT_VCS_SETTINGS, worktreeRootDir: configuredRoot })
    })

    const created = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/custom-root' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    expect(created.path.startsWith(customRoot)).toBe(true)
    expect(created.state.managedRoot).toBe(path.resolve(customRoot))

    // Simulate Clear Data resetting plugin KV (`worktreeRootDir` becomes empty) and then changing to another custom root.
    configuredRoot = ''
    await p.release({ path: created.path, state: created.state, force: false, options: { deleteBranch: true } }, call())
    expect(existsSync(created.path)).toBe(false)

    configuredRoot = customRoot
    const created2 = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/changed-root' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    configuredRoot = path.join(tmp, 'other-custom-wt')
    await p.release(
      { path: created2.path, state: created2.state, force: false, options: { deleteBranch: true } },
      call()
    )
    expect(existsSync(created2.path)).toBe(false)

    // A forged filesystem-root managedRoot must never authorize removing arbitrary paths.
    await expect(
      p.release(
        {
          path: repo,
          state: { ...created2.state, managedRoot: path.parse(tmp).root },
          force: true,
          options: {}
        },
        call()
      )
    ).rejects.toThrow(/Refusing to remove/)
    expect(existsSync(repo)).toBe(true)
  })

  it('leaves disconnected sibling worktrees and their staged indexes intact during release and rollback', async () => {
    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const w1 = (await p.provision({ parentPath: repo, options: { branch: 'wt-1' }, onProgress: () => {} }, call())) as {
      path: string
      state: WorktreeState
    }
    const w2 = (await p.provision({ parentPath: repo, options: { branch: 'wt-2' }, onProgress: () => {} }, call())) as {
      path: string
      state: WorktreeState
    }
    const w3 = (await p.provision({ parentPath: repo, options: { branch: 'wt-3' }, onProgress: () => {} }, call())) as {
      path: string
      state: WorktreeState
    }

    await writeFile(path.join(w2.path, 'staged.txt'), 'staged content')
    sh(w2.path, 'add', 'staged.txt')

    // Disconnect w2 temporarily so its worktree path disappears from disk.
    const disconnectedW2 = `${w2.path}.offline`
    await rename(w2.path, disconnectedW2)

    await rm(w1.path, { recursive: true, force: true })
    await p.release({ path: w1.path, state: w1.state, force: false, options: { deleteBranch: true } }, call())
    await p.rollback({ path: w3.path, state: w3.state }, call())

    await rename(disconnectedW2, w2.path)
    const porcelain = sh(repo, 'worktree', 'list', '--porcelain')
    expect(porcelain).toContain(w2.path)
    expect(porcelain).not.toContain(w1.path)
    expect(porcelain).not.toContain(w3.path)
    expect(sh(w2.path, 'diff', '--cached', '--name-only')).toBe('staged.txt')
  })

  it('resolves qualified branch refs unambiguously when a tag shares the same short name', async () => {
    const baseSha = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'checkout', '--detach', baseSha)
    await writeFile(path.join(repo, 'tag-only.txt'), 'from-tag')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'tag commit')
    const tagSha = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'tag', 'release', tagSha)

    sh(repo, 'checkout', '-b', 'release', baseSha)
    await writeFile(path.join(repo, 'branch-only.txt'), 'from-branch')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'branch commit')
    const branchSha = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'checkout', 'main')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await p.provision(
      { parentPath: repo, options: { baseRef: 'refs/heads/release' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }

    expect(sh(created.path, 'rev-parse', 'HEAD')).toBe(branchSha)
    expect(existsSync(path.join(created.path, 'branch-only.txt'))).toBe(true)
    expect(existsSync(path.join(created.path, 'tag-only.txt'))).toBe(false)

    const cleanInspect = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(cleanInspect.risks).toEqual([])
    expect(cleanInspect.options[0]?.defaultChecked).toBe(true)

    sh(created.path, 'reset', '--hard', tagSha)
    const divergedInspect = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(divergedInspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }])
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates POSIX directory symlinks without Developer Mode.
  it.skipIf(process.platform === 'win32')(
    'releases worktrees via persisted canonical root even after a custom symlink root is retargeted and reset',
    async () => {
      const dirA = path.join(tmp, 'dir-a')
      const dirB = path.join(tmp, 'dir-b')
      const linkRoot = path.join(tmp, 'link-root')
      await mkdir(dirA)
      await mkdir(dirB)
      await writeFile(path.join(dirB, 'sentinel.txt'), 'keep-b')
      await symlink(dirA, linkRoot)

      let configuredRoot = linkRoot
      const p = createWorktreeProvisioner({
        git,
        worktreesRoot,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        getSettings: async () => ({ ...DEFAULT_VCS_SETTINGS, worktreeRootDir: configuredRoot })
      })
      const created = (await p.provision(
        { parentPath: repo, options: { branch: 'feat/symlink-root' }, onProgress: () => {} },
        call()
      )) as { path: string; state: WorktreeState }

      expect(created.path.startsWith(dirA)).toBe(true)
      expect(created.state.managedRoot).toBe(dirA)

      await unlink(linkRoot)
      await symlink(dirB, linkRoot)
      configuredRoot = ''

      await expect(
        p.release({ path: path.join(dirB, 'sentinel-dir'), state: created.state, force: true, options: {} }, call())
      ).rejects.toThrow(/Refusing to remove/)

      await p.release(
        { path: created.path, state: created.state, force: false, options: { deleteBranch: true } },
        call()
      )
      expect(existsSync(created.path)).toBe(false)
      expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(dirA)
      expect(existsSync(path.join(dirB, 'sentinel.txt'))).toBe(true)
    }
  )

  it('reports initialized submodules as release risks and requires force to remove clean or dirty submodules', async () => {
    const subRepo = path.join(tmp, 'sub-repo')
    await mkdir(subRepo)
    sh(subRepo, 'init', '-b', 'main')
    await writeFile(path.join(subRepo, 'sub.txt'), 'sub')
    sh(subRepo, 'add', '.')
    sh(subRepo, 'commit', '-m', 'init sub')

    sh(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'mods/sub')
    sh(repo, 'commit', '-m', 'add submodule')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const logs: string[] = []
    const created = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'feat/submodules' },
        onProgress: ({ logLine }) => {
          if (logLine) logs.push(logLine)
        }
      },
      call()
    )) as { path: string; state: WorktreeState }

    expect(logs).toContain('Submodules: 1, uninitialized: 1, mismatched: 0, conflicts: 0')
    expect(sh(created.path, 'submodule', 'status')).toMatch(/^-/)
    sh(created.path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init')

    const cleanInspect = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(cleanInspect.risks).toEqual([{ messageKey: 'worktree.risk.submodules', params: { count: 1 } }])
    expect(cleanInspect.options[0]?.defaultChecked).toBe(false)

    await expect(
      p.release({ path: created.path, state: created.state, force: false, options: { deleteBranch: true } }, call())
    ).rejects.toThrow()
    expect(existsSync(path.join(created.path, 'mods/sub/sub.txt'))).toBe(true)

    await writeFile(path.join(created.path, 'mods/sub/dirty.txt'), 'dirty')
    const dirtyInspect = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(dirtyInspect.risks).toEqual([
      { messageKey: 'worktree.risk.uncommitted', params: { count: 1 } },
      { messageKey: 'worktree.risk.submodules', params: { count: 1 } }
    ])

    await expect(
      p.release({ path: created.path, state: created.state, force: false, options: { deleteBranch: true } }, call())
    ).rejects.toThrow()
    expect(existsSync(path.join(created.path, 'mods/sub/dirty.txt'))).toBe(true)

    await p.release({ path: created.path, state: created.state, force: true, options: { deleteBranch: true } }, call())
    expect(existsSync(created.path)).toBe(false)
    expect(sh(repo, 'branch', '--list', created.state.branch)).toBe('')
  })

  it('deletes clean branches from diverging baseRefs on non-forced release and surfaces unmerged branch deletion errors', async () => {
    sh(repo, 'checkout', '-b', 'other-base')
    await writeFile(path.join(repo, 'other.txt'), 'other')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'diverge from main')
    sh(repo, 'checkout', 'main')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    const cleanDiverged = (await p.provision(
      { parentPath: repo, options: { baseRef: 'refs/heads/other-base' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    expect(await p.inspectRelease({ path: cleanDiverged.path, state: cleanDiverged.state }, call())).toEqual({
      risks: [],
      options: [{ id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: true }]
    })
    await p.release(
      { path: cleanDiverged.path, state: cleanDiverged.state, force: false, options: { deleteBranch: true } },
      call()
    )
    expect(existsSync(cleanDiverged.path)).toBe(false)
    expect(sh(repo, 'branch', '--list', cleanDiverged.state.branch)).toBe('')

    const withUnmergedCommit = (await p.provision(
      { parentPath: repo, options: { baseRef: 'refs/heads/main', branch: 'feat/unmerged-work' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    await writeFile(path.join(withUnmergedCommit.path, 'work.txt'), 'unmerged')
    sh(withUnmergedCommit.path, 'add', '.')
    sh(withUnmergedCommit.path, 'commit', '-m', 'unmerged commit')

    await expect(
      p.release(
        {
          path: withUnmergedCommit.path,
          state: withUnmergedCommit.state,
          force: false,
          options: { deleteBranch: true }
        },
        call()
      )
    ).rejects.toThrow(/failed to delete branch/i)
    expect(existsSync(withUnmergedCommit.path)).toBe(false)
    expect(sh(repo, 'branch', '--list', 'feat/unmerged-work')).toContain('feat/unmerged-work')
  })

  it('falls back cleanly to state.commonDir even if state.repoRoot was removed and worktreesRoot is a regular file', async () => {
    const linkedParent = path.join(tmp, 'linked-parent')
    sh(repo, 'worktree', 'add', '-b', 'parent-wt', linkedParent)

    const p1 = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await p1.provision(
      { parentPath: linkedParent, options: { branch: 'feat/from-linked-parent' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }

    sh(repo, 'worktree', 'remove', '--force', linkedParent)

    const fileAtDefaultRoot = path.join(tmp, 'file-blocking-default-root')
    await writeFile(fileAtDefaultRoot, 'not-a-directory')
    const p2 = createWorktreeProvisioner({
      git,
      worktreesRoot: fileAtDefaultRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    await p2.release(
      { path: created.path, state: created.state, force: false, options: { deleteBranch: true } },
      call()
    )
    expect(existsSync(created.path)).toBe(false)
    expect(sh(repo, 'branch', '--list', created.state.branch)).toBe('')
  })

  it('falls back to state.commonDir during missing-worktree inspectRelease when linked state.repoRoot loses or corrupts its .git file', async () => {
    const linkedParent = path.join(tmp, 'linked-parent-invalid-git')
    sh(repo, 'worktree', 'add', '-b', 'parent-wt-invalid-git', linkedParent)

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await p.provision(
      { parentPath: linkedParent, options: { branch: 'feat/lost-linked-parent-git' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }

    await writeFile(path.join(created.path, 'lost.txt'), 'unpushed work')
    sh(created.path, 'add', '.')
    sh(created.path, 'commit', '-m', 'unpushed commit')
    await rm(created.path, { recursive: true, force: true })

    // Remove linked parent's .git file while keeping the directory present.
    await rm(path.join(linkedParent, '.git'), { force: true })
    const removedGitInspect = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(removedGitInspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }])
    expect(removedGitInspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])

    // Corrupt linked parent's .git file while keeping the directory present.
    await writeFile(path.join(linkedParent, '.git'), 'gitdir: /nonexistent/invalid/gitdir\n')
    const corruptedGitInspect = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(corruptedGitInspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }])
    expect(corruptedGitInspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])

    // Replace linked parent with an unrelated Git repository at the same directory path.
    await rm(path.join(linkedParent, '.git'), { force: true })
    sh(linkedParent, 'init', '-b', 'main')
    const unrelatedRepoInspect = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(unrelatedRepoInspect.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }])
    expect(unrelatedRepoInspect.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])
  })

  it('rejects filesystem and Windows drive roots at provision time before writing anything', async () => {
    expect(isFilesystemRootPath('/')).toBe(true)
    expect(isFilesystemRootPath('D:\\')).toBe(true)
    expect(await isSafeManagedRoot('D:\\')).toBe(false)
    expect(await isSafeManagedRoot(path.parse(tmp).root)).toBe(false)

    for (const rootCandidate of [path.parse(tmp).root, 'D:\\']) {
      const p = createWorktreeProvisioner({
        git,
        worktreesRoot,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
        getSettings: async () => ({ ...DEFAULT_VCS_SETTINGS, worktreeRootDir: rootCandidate })
      })
      await expect(p.provision({ parentPath: repo, options: {}, onProgress: () => {} }, call())).rejects.toThrow(
        /filesystem root/
      )
    }
    expect(existsSync(worktreesRoot)).toBe(false)
  })

  it('preserves locked offline worktree admin registrations and staged indexes during inspect and release', async () => {
    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/locked-offline' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }

    await writeFile(path.join(created.path, 'staged.txt'), 'precious-staged')
    sh(created.path, 'add', 'staged.txt')
    sh(repo, 'worktree', 'lock', '--reason', 'usb drive detached', created.path)

    const offlinePath = `${created.path}.offline`
    await rename(created.path, offlinePath)

    const inspected = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(inspected.risks).toContainEqual({ messageKey: 'worktree.risk.locked' })
    expect(inspected.options[0]?.defaultChecked).toBe(false)

    await expect(
      p.release({ path: created.path, state: created.state, force: false, options: { deleteBranch: true } }, call())
    ).rejects.toThrow(/locked/i)

    await rename(offlinePath, created.path)
    expect(sh(repo, 'worktree', 'list', '--porcelain')).toContain('locked')
    expect(sh(created.path, 'diff', '--cached', '--name-only')).toBe('staged.txt')

    // Explicit forced release ("Delete anyway") removes a locked worktree and deletes its Cherry-created branch.
    await p.release({ path: created.path, state: created.state, force: true, options: {} }, call())
    expect(existsSync(created.path)).toBe(false)
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(created.path)
    expect(sh(repo, 'branch', '--list', 'feat/locked-offline')).toBe('')
  })

  it('requires reachability from a retained branch or upstream before defaulting to safe branch deletion on detached HEAD bases', async () => {
    const mainSha = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'checkout', '--detach', mainSha)
    await writeFile(path.join(repo, 'detached-only.txt'), 'detached')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'unique detached commit')
    const detachedSha = sh(repo, 'rev-parse', 'HEAD')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await p.provision({ parentPath: repo, options: {}, onProgress: () => {} }, call())) as {
      path: string
      state: WorktreeState
    }
    sh(repo, 'checkout', 'main')

    expect(created.state.baseRef).toBe(detachedSha)
    const inspected = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(inspected.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }])
    expect(inspected.options).toEqual([
      { id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: false }
    ])

    await expect(
      p.release({ path: created.path, state: created.state, force: false, options: { deleteBranch: true } }, call())
    ).rejects.toThrow(/failed to delete branch/i)
    expect(sh(repo, 'rev-parse', '--verify', `refs/heads/${created.state.branch}`)).toBe(detachedSha)
  })

  it('counts unpushed commits in one rev-list pass without per-ref ancestry scans', async () => {
    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/unpushed-scan' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    await writeFile(path.join(created.path, 'unpushed.txt'), 'unpushed')
    sh(created.path, 'add', '.')
    sh(created.path, 'commit', '-m', 'unpushed commit')

    const gitCommands: string[][] = []
    const observedGit: Git = {
      ...git,
      run: async (args, options) => {
        gitCommands.push([...args])
        return git.run(args, options)
      }
    }
    const inspected = await createWorktreeProvisioner({
      git: observedGit,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    }).inspectRelease({ path: created.path, state: created.state }, call())

    expect(inspected.risks).toEqual([{ messageKey: 'worktree.risk.unpushed', params: { count: 1 } }])
    expect(gitCommands.some((args) => args.includes('--contains'))).toBe(false)
    expect(gitCommands.filter((args) => args[0] === 'rev-list' && args[1] === '--count')).toHaveLength(1)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture creates POSIX directory symlinks without Developer Mode.
  it.skipIf(process.platform === 'win32')(
    'rejects preexisting live or dangling repository-bucket symlinks before creating the branch or checkout',
    async () => {
      const p = createWorktreeProvisioner({
        git,
        worktreesRoot,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
      })
      const probe = (await p.provision(
        { parentPath: repo, options: { branch: 'feat/probe-bucket' }, onProgress: () => {} },
        call()
      )) as { path: string; state: WorktreeState }
      const bucketDir = path.dirname(probe.path)
      await p.release({ path: probe.path, state: probe.state, force: false, options: { deleteBranch: true } }, call())
      await rm(bucketDir, { recursive: true, force: true })

      const escapeTarget = path.join(tmp, 'outside-bucket')
      await mkdir(escapeTarget)
      await symlink(escapeTarget, bucketDir)

      await expect(
        p.provision({ parentPath: repo, options: { branch: 'feat/symlink-escape' }, onProgress: () => {} }, call())
      ).rejects.toThrow(/symlinked worktree bucket/i)
      expect(sh(repo, 'branch', '--list', 'feat/symlink-escape')).toBe('')
      expect(await readdir(escapeTarget)).toEqual([])

      // Also verify dangling symlink buckets are rejected before branch reservation.
      await unlink(bucketDir)
      await symlink(path.join(tmp, 'nonexistent-outside-bucket'), bucketDir)
      await expect(
        p.provision({ parentPath: repo, options: { branch: 'feat/dangling-escape' }, onProgress: () => {} }, call())
      ).rejects.toThrow(/symlinked worktree bucket/i)
      expect(sh(repo, 'branch', '--list', 'feat/dangling-escape')).toBe('')
    }
  )

  it('detects deinitialized submodules, conservative ls-files failures, and newline submodule paths', async () => {
    const subRepo = path.join(tmp, 'sub-repo-deinit')
    await mkdir(subRepo)
    sh(subRepo, 'init', '-b', 'main')
    await writeFile(path.join(subRepo, 'sub.txt'), 'sub')
    sh(subRepo, 'add', '.')
    sh(subRepo, 'commit', '-m', 'init sub')

    sh(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'mods/sub')
    sh(repo, 'commit', '-m', 'add submodule')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/deinit-submodules' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }

    sh(created.path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init')
    sh(created.path, 'submodule', 'deinit', '-f', 'mods/sub')

    const deinitInspect = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(deinitInspect.risks).toContainEqual({ messageKey: 'worktree.risk.submodules', params: { count: 1 } })
    expect(deinitInspect.options[0]?.defaultChecked).toBe(false)

    await expect(
      p.release({ path: created.path, state: created.state, force: false, options: { deleteBranch: true } }, call())
    ).rejects.toThrow()
    await p.release({ path: created.path, state: created.state, force: true, options: { deleteBranch: true } }, call())

    // Simulate ls-files failure (e.g., >10 MiB output / command failure): inspectRelease must report conservative risk.
    const createdClean = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/ls-files-fail' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    const failingLsFilesGit: typeof git = {
      ...git,
      async forEachNulRecord(args, opts, onRecord) {
        if (args[0] === 'ls-files') {
          throw new GitCommandError('ls-files overflow', args, null, 'maxBuffer exceeded')
        }
        return git.forEachNulRecord!(args, opts, onRecord)
      }
    }
    const failingProvisioner = createWorktreeProvisioner({
      git: failingLsFilesGit,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const failedInspect = await failingProvisioner.inspectRelease(
      { path: createdClean.path, state: createdClean.state },
      call()
    )
    expect(failedInspect.risks).toContainEqual({ messageKey: 'worktree.risk.submodules_unknown' })
    expect(failedInspect.options[0]?.defaultChecked).toBe(false)
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- POSIX supports embedded newlines in submodule paths.
  it.skipIf(process.platform === 'win32')(
    'detects initialized submodules whose path contains an embedded newline',
    async () => {
      const subRepo = path.join(tmp, 'sub-repo-newline')
      await mkdir(subRepo)
      sh(subRepo, 'init', '-b', 'main')
      await writeFile(path.join(subRepo, 'sub.txt'), 'sub')
      sh(subRepo, 'add', '.')
      sh(subRepo, 'commit', '-m', 'init sub')

      const newlineSubPath = 'mods/sub\nline'
      sh(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--name', 'mods_nl', subRepo, newlineSubPath)
      sh(repo, 'commit', '-m', 'add newline submodule')

      const p = createWorktreeProvisioner({
        git,
        worktreesRoot,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
      })
      const created = (await p.provision(
        { parentPath: repo, options: { branch: 'feat/newline-submodules' }, onProgress: () => {} },
        call()
      )) as { path: string; state: WorktreeState }

      sh(created.path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', '--', newlineSubPath)
      const inspect = await p.inspectRelease({ path: created.path, state: created.state }, call())
      expect(inspect.risks).toContainEqual({ messageKey: 'worktree.risk.submodules', params: { count: 1 } })
    }
  )

  it('streams NUL-delimited Git records via forEachNulRecord across multiple chunks and supports abort', async () => {
    const records: string[] = []
    await git.forEachNulRecord!(['ls-files', '--stage', '-z'], { cwd: repo }, (record) => records.push(record))
    expect(records.some((r) => r.endsWith('\ta.txt'))).toBe(true)

    const aborted = new AbortController()
    aborted.abort()
    await expect(
      git.forEachNulRecord!(['ls-files', '--stage', '-z'], { cwd: repo, signal: aborted.signal }, () => {})
    ).rejects.toThrow()
  })

  it('fetches a remote ref into FETCH_HEAD and falls back when requested branch collides', async () => {
    const remote = path.join(tmp, 'origin.git')
    await mkdir(remote)
    sh(remote, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'checkout', '-b', 'pr-head')
    await writeFile(path.join(repo, 'pr.txt'), 'from pr 42')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'pr 42 commit')
    const prSha = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'push', 'origin', 'HEAD:refs/pull/42/head')
    sh(repo, 'checkout', 'main')
    sh(repo, 'branch', '-D', 'pr-head')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const stages: string[] = []
    const logs: string[] = []
    const created = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'pr/42', fetchRemote: 'origin', fetchRef: 'refs/pull/42/head' },
        onProgress: (prog) => {
          if (stages.at(-1) !== prog.stageKey) stages.push(prog.stageKey)
          if (prog.logLine) logs.push(prog.logLine)
        }
      },
      call()
    )) as { path: string; state: WorktreeState }

    expect(logs).toContain('Preparing worktree')
    expect(logs).toContainEqual(expect.stringMatching(/^HEAD is now at [a-f0-9]+$/))
    expect(logs.join(' ')).not.toContain(repo)
    expect(stages).toEqual(['worktree.progress.preparing', 'worktree.progress.fetching', 'worktree.progress.creating'])
    expect(created.state.branch).toBe('pr/42')
    expect(created.state.branchCreatedByCherry).toBe(true)
    expect(sh(created.path, 'rev-parse', 'HEAD')).toBe(prSha)
    expect(existsSync(path.join(created.path, 'pr.txt'))).toBe(true)

    const fallback = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'pr/42', fetchRemote: 'origin', fetchRef: 'refs/pull/42/head' },
        onProgress: () => {}
      },
      call()
    )) as { path: string; state: WorktreeState }
    expect(fallback.state.branch).toMatch(/^pr\/42-[a-f0-9]{6}$/)
    expect(sh(fallback.path, 'rev-parse', 'HEAD')).toBe(prSha)

    await expect(
      p.provision({ parentPath: repo, options: { fetchRef: '--upload-pack=evil' }, onProgress: () => {} }, call())
    ).rejects.toThrow(/Invalid fetchRef/)
  })
  // oxlint-disable-next-line native-platform/explicit-tags -- The fixture uses a POSIX shell script hook and mode bits.
  it.skipIf(process.platform === 'win32')(
    'ignores broken post-checkout hooks in the source repository when creating a worktree',
    async () => {
      const hookPath = path.join(repo, '.git', 'hooks', 'post-checkout')
      await writeFile(hookPath, '#!/bin/sh\necho "exec: prek: not found" >&2\nexit 127\n')
      await chmod(hookPath, 0o755)

      const p = createWorktreeProvisioner({
        git,
        worktreesRoot,
        logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
      })
      const { path: worktree } = await p.provision(
        { parentPath: repo, options: { branch: 'pr/27180' }, onProgress: () => {} },
        call()
      )
      expect(existsSync(path.join(worktree, 'a.txt'))).toBe(true)
    }
  )

  it('collapses terminal carriage-return progress overwrites in Git stderr', () => {
    const raw =
      'Updating files: 12% (1800/15330)\rUpdating files: 64% (9812/15330)\rUpdating files: 100% (15330/15330), done.\nfatal: failed\r\n'
    expect(normalizeGitStderr(raw)).toBe('Updating files: 100% (15330/15330), done.\nfatal: failed')
  })

  it('isolates fetched commits with a per-operation temp ref so concurrent fetches cannot hijack FETCH_HEAD', async () => {
    const bare = path.join(tmp, 'remote-concurrent.git')
    await mkdir(bare)
    sh(bare, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'origin', bare)
    sh(repo, 'push', '-u', 'origin', 'main')

    const makeRemotePr = async (name: string, file: string, content: string, ref: string) => {
      const work = path.join(tmp, name)
      sh(tmp, 'clone', bare, work)
      await writeFile(path.join(work, file), content)
      sh(work, 'add', '.')
      sh(work, 'commit', '-m', name)
      const sha = sh(work, 'rev-parse', 'HEAD')
      sh(work, 'push', 'origin', `HEAD:${ref}`)
      return sha
    }

    const pr1Sha = await makeRemotePr('pr-1', 'pr1.txt', 'one', 'refs/pull/1/head')
    const pr2Sha = await makeRemotePr('pr-2', 'pr2.txt', 'two', 'refs/pull/2/head')

    let hijackedFetchHead = false
    const racingGit: typeof git = {
      ...git,
      async run(args, opts) {
        const result = await git.run(args, opts)
        // Immediately overwrite FETCH_HEAD with PR #2 right after PR #1 finishes fetching.
        if (args[0] === 'fetch' && !hijackedFetchHead) {
          hijackedFetchHead = true
          await git.run(['fetch', '--no-tags', 'origin', 'refs/pull/2/head'], { cwd: repo })
          expect(sh(repo, 'rev-parse', 'FETCH_HEAD^{commit}')).toBe(pr2Sha)
        }
        return result
      }
    }

    const p = createWorktreeProvisioner({
      git: racingGit,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    const created = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'pr/1-first', fetchRemote: 'origin', fetchRef: 'refs/pull/1/head' },
        onProgress: () => {}
      },
      call()
    )) as { path: string; state: WorktreeState }

    expect(hijackedFetchHead).toBe(true)
    expect(sh(created.path, 'rev-parse', 'HEAD')).toBe(pr1Sha)
    expect(existsSync(path.join(created.path, 'pr1.txt'))).toBe(true)
    expect(existsSync(path.join(created.path, 'pr2.txt'))).toBe(false)
    // Temporary per-operation fetch ref must be cleaned up.
    expect(sh(repo, 'for-each-ref', '--format=%(refname)', 'refs/cherry/fetch')).toBe('')
  })

  it('aborts and cleans up temp fetch ref when expectedCommitOid does not match fetched PR head', async () => {
    const bare = path.join(tmp, 'remote-oid.git')
    await mkdir(bare)
    sh(bare, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'origin', bare)
    sh(repo, 'push', '-u', 'origin', 'main')

    const work = path.join(tmp, 'pr-oid-work')
    sh(tmp, 'clone', bare, work)
    await writeFile(path.join(work, 'v1.txt'), 'v1')
    sh(work, 'add', '.')
    sh(work, 'commit', '-m', 'v1')
    const oldSha = sh(work, 'rev-parse', 'HEAD')
    await writeFile(path.join(work, 'v2.txt'), 'v2')
    sh(work, 'add', '.')
    sh(work, 'commit', '-m', 'v2')
    const newSha = sh(work, 'rev-parse', 'HEAD')
    sh(work, 'push', 'origin', 'HEAD:refs/pull/77/head')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    await expect(
      p.provision(
        {
          parentPath: repo,
          options: {
            branch: 'pr/77-stale',
            fetchRemote: 'origin',
            fetchRef: 'refs/pull/77/head',
            expectedCommitOid: oldSha
          },
          onProgress: () => {}
        },
        call()
      )
    ).rejects.toMatchObject({
      code: gitWorktreeHeadMoved,
      message: expect.stringContaining(`resolved to ${newSha}, expected ${oldSha}`)
    })

    expect(sh(repo, 'branch', '--list', 'pr/77-stale')).toBe('')
    expect(sh(repo, 'for-each-ref', '--format=%(refname)', 'refs/cherry/fetch')).toBe('')
  })

  it('records generic Git fetch provenance for upstream-provisioned worktrees and clears it on branch deletion', async () => {
    const bare = path.join(tmp, 'upstream.git')
    await mkdir(bare)
    sh(bare, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'upstream', bare)
    sh(repo, 'push', 'upstream', 'main')

    const work = path.join(tmp, 'pr-upstream-work')
    sh(tmp, 'clone', bare, work)
    await writeFile(path.join(work, 'upstream.txt'), 'from-upstream')
    sh(work, 'add', '.')
    sh(work, 'commit', '-m', 'upstream pr')
    sh(work, 'push', 'origin', 'HEAD:refs/pull/99/head')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    const created = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'pr/99-upstream', fetchRemote: 'upstream', fetchRef: 'refs/pull/99/head' },
        onProgress: () => {}
      },
      call()
    )) as { path: string; state: WorktreeState }

    expect(created.state.fetchRemote).toBe('upstream')
    expect(created.state.fetchRef).toBe('refs/pull/99/head')
    const provider = createGitVcsProvider(git, { tempDir: tmp })
    expect((await provider.getStatus(created.path)).fetchSource).toEqual({
      remote: 'upstream',
      ref: 'refs/pull/99/head'
    })
    // Must not configure a bogus upstream tracking branch.
    expect(() => sh(created.path, 'rev-parse', '--abbrev-ref', '@{upstream}')).toThrow()

    await p.release({ path: created.path, state: created.state, force: true, options: { deleteBranch: true } }, call())
    expect(await readBranchFetchSource(git, repo, created.state.branch)).toBeNull()
  })

  it('falls back to a non-conflicting prefix when local branch `pr` blocks `pr/*` and handles `.lock` fallback names', async () => {
    const bare = path.join(tmp, 'remote-df.git')
    await mkdir(bare)
    sh(bare, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'origin', bare)
    sh(repo, 'push', '-u', 'origin', 'main')

    const work = path.join(tmp, 'pr-df-work')
    sh(tmp, 'clone', bare, work)
    await writeFile(path.join(work, 'df.txt'), 'df')
    sh(work, 'add', '.')
    sh(work, 'commit', '-m', 'df pr')
    const prSha = sh(work, 'rev-parse', 'HEAD')
    sh(work, 'push', 'origin', 'HEAD:refs/pull/42/head')

    // User already has a local branch named `pr` (blocks all `pr/*` refs) AND `cherry` (blocks `cherry/*`).
    sh(repo, 'branch', 'pr')
    const originalPrRef = sh(repo, 'rev-parse', 'refs/heads/pr')
    sh(repo, 'branch', 'cherry')
    const originalCherryRef = sh(repo, 'rev-parse', 'refs/heads/cherry')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    const created = (await p.provision(
      {
        parentPath: repo,
        options: {
          branch: 'pr/42-fix.lock',
          fetchRemote: 'origin',
          fetchRef: 'refs/pull/42/head',
          allowBranchFallback: true
        },
        onProgress: () => {}
      },
      call()
    )) as { path: string; state: WorktreeState }

    expect(created.state.branch).not.toMatch(/^pr\//)
    expect(created.state.branch).not.toMatch(/^cherry\//)
    expect(created.state.branch).not.toMatch(/\.lock$/i)
    expect(sh(created.path, 'rev-parse', 'HEAD')).toBe(prSha)
    // Existing user branches must stay intact.
    expect(sh(repo, 'rev-parse', 'refs/heads/pr')).toBe(originalPrRef)
    expect(sh(repo, 'rev-parse', 'refs/heads/cherry')).toBe(originalCherryRef)

    // Without allowBranchFallback, invalid `.lock` branch names are still rejected.
    await expect(
      p.provision({ parentPath: repo, options: { branch: 'feat/fix.lock' }, onProgress: () => {} }, call())
    ).rejects.toThrow(/Invalid branch name/)
  })

  it('falls back to non-conflicting branches when blocking local branches share names with tags', async () => {
    sh(repo, 'branch', 'pr')
    const originalPrRef = sh(repo, 'rev-parse', 'refs/heads/pr')
    sh(repo, 'tag', 'pr')
    sh(repo, 'branch', 'cherry')
    const originalCherryRef = sh(repo, 'rev-parse', 'refs/heads/cherry')
    sh(repo, 'tag', 'cherry')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    const autoCreated = (await p.provision({ parentPath: repo, options: {}, onProgress: () => {} }, call())) as {
      path: string
      state: WorktreeState
    }
    expect(autoCreated.state.branch).toMatch(/^cherry-worktree-[0-9a-f]{6}$/)

    const fallbackCreated = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'pr/42-fix', allowBranchFallback: true },
        onProgress: () => {}
      },
      call()
    )) as { path: string; state: WorktreeState }
    expect(fallbackCreated.state.branch).not.toMatch(/^pr\//)
    expect(fallbackCreated.state.branch).not.toMatch(/^cherry\//)

    expect(sh(repo, 'rev-parse', 'refs/heads/pr')).toBe(originalPrRef)
    expect(sh(repo, 'rev-parse', 'refs/heads/cherry')).toBe(originalCherryRef)
  })

  it('rejects conflicting requested branches cleanly when the blocking local branch shares its name with a tag', async () => {
    sh(repo, 'branch', 'pr')
    sh(repo, 'tag', 'pr')
    sh(repo, 'branch', 'release/v1')
    sh(repo, 'tag', 'release/v1')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    await expect(
      p.provision({ parentPath: repo, options: { branch: 'pr/42' }, onProgress: () => {} }, call())
    ).rejects.toThrow(/Branch pr\/42 conflicts with an existing Git ref/)

    await expect(
      p.provision({ parentPath: repo, options: { branch: 'release' }, onProgress: () => {} }, call())
    ).rejects.toThrow(/Branch release conflicts with an existing Git ref/)
  })

  it('records branch-scoped cherryBaseRef for remote and local branch worktrees, excludes PR refs and SHAs, and cleans up on rollback', async () => {
    const bare = path.join(tmp, 'base-origin.git')
    await mkdir(bare)
    sh(bare, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'origin', bare)
    sh(repo, 'push', '-u', 'origin', 'main')

    sh(repo, 'checkout', '-b', 'release/1.0')
    await writeFile(path.join(repo, 'rel.txt'), 'rel')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'release 1.0')
    sh(repo, 'push', '-u', 'origin', 'release/1.0')
    const relSha = sh(repo, 'rev-parse', 'HEAD')
    sh(repo, 'push', 'origin', 'HEAD:refs/pull/55/head')
    sh(repo, 'checkout', 'main')

    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    // Remote branch fetch -> records refs/remotes/origin/release/1.0.
    const remoteWt = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'feat/from-remote', fetchRemote: 'origin', fetchRef: 'refs/heads/release/1.0' },
        onProgress: () => {}
      },
      call()
    )) as { path: string; state: WorktreeState }
    expect(remoteWt.state.recordedBaseRef).toBe('refs/remotes/origin/release/1.0')
    expect(await readBranchBaseRef(git, repo, remoteWt.state.branch)).toBe('refs/remotes/origin/release/1.0')

    // Local branch base -> records refs/heads/release/1.0.
    const localWt = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'feat/from-local', baseRef: 'release/1.0' },
        onProgress: () => {}
      },
      call()
    )) as { path: string; state: WorktreeState }
    expect(localWt.state.recordedBaseRef).toBe('refs/heads/release/1.0')
    expect(await readBranchBaseRef(git, repo, localWt.state.branch)).toBe('refs/heads/release/1.0')

    // PR review ref (`refs/pull/55/head`) -> excluded from cherryBaseRef.
    const prWt = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'pr/55-review', fetchRemote: 'origin', fetchRef: 'refs/pull/55/head' },
        onProgress: () => {}
      },
      call()
    )) as { path: string; state: WorktreeState }
    expect(prWt.state.recordedBaseRef).toBeUndefined()
    expect(await readBranchBaseRef(git, repo, prWt.state.branch)).toBeNull()

    // Bare commit SHA -> excluded from cherryBaseRef.
    const shaWt = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'feat/from-sha', baseRef: relSha },
        onProgress: () => {}
      },
      call()
    )) as { path: string; state: WorktreeState }
    expect(shaWt.state.recordedBaseRef).toBeUndefined()
    expect(await readBranchBaseRef(git, repo, shaWt.state.branch)).toBeNull()

    // Rollback clears cherryBaseRef along with branch creation state.
    await p.rollback({ path: remoteWt.path, state: remoteWt.state }, call())
    expect(await readBranchBaseRef(git, repo, remoteWt.state.branch)).toBeNull()
  })

  it('falls back to removing the managed directory and admin registration when forced git removal fails or times out', async () => {
    const baseProvisioner = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await baseProvisioner.provision(
      { parentPath: repo, options: { branch: 'feat/force-fallback' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    await writeFile(path.join(created.path, 'dirty.txt'), 'uncommitted')
    sh(repo, 'worktree', 'lock', '--reason', 'locked before failure', created.path)

    const failingRemoveGit: Git = {
      ...git,
      run: async (args, options) => {
        if (args[0] === 'worktree' && args[1] === 'remove') {
          throw new GitCommandError('git worktree remove timed out', args, null, '', '', { timedOut: true })
        }
        return git.run(args, options)
      }
    }
    const fallbackProvisioner = createWorktreeProvisioner({
      git: failingRemoveGit,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })

    await fallbackProvisioner.release({ path: created.path, state: created.state, force: true, options: {} }, call())
    expect(existsSync(created.path)).toBe(false)
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(created.path)
    expect(sh(repo, 'branch', '--list', 'feat/force-fallback')).toBe('')
  })

  it('honors worktreeDeleteBranchDefault=never when forced release omits explicit options', async () => {
    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      getSettings: async () => ({
        ...DEFAULT_VCS_SETTINGS,
        worktreeDeleteBranchDefault: 'never'
      })
    })
    const created = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/keep-branch-on-force' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }

    await p.release({ path: created.path, state: created.state, force: true, options: {} }, call())
    expect(existsSync(created.path)).toBe(false)
    expect(sh(repo, 'branch', '--list', 'feat/keep-branch-on-force')).toContain('feat/keep-branch-on-force')
  })

  it('retains unmerged branches under default when-safe when forced release omits explicit options, and deletes them only under always', async () => {
    const whenSafeProvisioner = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const unmerged = (await whenSafeProvisioner.provision(
      { parentPath: repo, options: { branch: 'feat/unmerged-when-safe' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    await writeFile(path.join(unmerged.path, 'work.txt'), 'unmerged commit')
    sh(unmerged.path, 'add', '.')
    sh(unmerged.path, 'commit', '-m', 'keep my branch')

    await whenSafeProvisioner.release({ path: unmerged.path, state: unmerged.state, force: true, options: {} }, call())
    expect(existsSync(unmerged.path)).toBe(false)
    expect(sh(repo, 'branch', '--list', 'feat/unmerged-when-safe')).toContain('feat/unmerged-when-safe')

    // Under `always`, omitted options force-delete even unmerged Cherry branches.
    const alwaysProvisioner = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
      getSettings: async () => ({
        ...DEFAULT_VCS_SETTINGS,
        worktreeDeleteBranchDefault: 'always'
      })
    })
    const unmergedAlways = (await alwaysProvisioner.provision(
      { parentPath: repo, options: { branch: 'feat/unmerged-always' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    await writeFile(path.join(unmergedAlways.path, 'work.txt'), 'unmerged commit')
    sh(unmergedAlways.path, 'add', '.')
    sh(unmergedAlways.path, 'commit', '-m', 'delete under always')

    await alwaysProvisioner.release(
      { path: unmergedAlways.path, state: unmergedAlways.state, force: true, options: {} },
      call()
    )
    expect(existsSync(unmergedAlways.path)).toBe(false)
    expect(sh(repo, 'branch', '--list', 'feat/unmerged-always')).toBe('')
  })

  it('preserves a replacement repository cloned into a former worktree path instead of deleting it in forced fallback', async () => {
    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/replaced-path' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }

    // Externally remove the original worktree and replace the directory with a separate Git repo.
    sh(repo, 'worktree', 'remove', '--force', created.path)
    await mkdir(created.path, { recursive: true })
    sh(created.path, 'init', '-b', 'main')
    await writeFile(path.join(created.path, 'precious.txt'), 'unrelated repo')
    sh(created.path, 'add', '.')
    sh(created.path, 'commit', '-m', 'unrelated commit')

    await expect(
      p.release({ path: created.path, state: created.state, force: true, options: {} }, call())
    ).rejects.toThrow()
    expect(existsSync(path.join(created.path, 'precious.txt'))).toBe(true)
  })

  it('counts individual files inside untracked directories during inspectRelease', async () => {
    const p = createWorktreeProvisioner({
      git,
      worktreesRoot,
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
    })
    const created = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/untracked-count' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    const nestedDir = path.join(created.path, 'new-dir')
    await mkdir(nestedDir, { recursive: true })
    await writeFile(path.join(nestedDir, 'a.txt'), 'a')
    await writeFile(path.join(nestedDir, 'b.txt'), 'b')
    await writeFile(path.join(nestedDir, 'c.txt'), 'c')

    const inspected = await p.inspectRelease({ path: created.path, state: created.state }, call())
    expect(inspected.risks).toContainEqual({ messageKey: 'worktree.risk.uncommitted', params: { count: 3 } })
  })
})
