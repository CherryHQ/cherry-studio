import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CallContext } from '@cherrystudio/plugin-sdk/server'

import { createGitContextProvider } from '../agentContext'
import { createGit, normalizeGitStderr } from '../git'
import { DEFAULT_VCS_SETTINGS } from '../settings'
import { createWorktreeProvisioner, parseStatus, type WorktreeState } from '../worktreeProvisioner'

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
const call = (signal = new AbortController().signal): CallContext => ({
  signal,
  pluginId: 'builtin.vcs',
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
    options: { branch?: string; baseRef?: string; fetchRemote?: string; fetchRef?: string } = {}
  ) {
    const result = await provisioner().provision({ parentPath: repo, options, onProgress: () => {} }, call())
    return result as typeof result & { state: WorktreeState }
  }

  it('applies only to repositories that have a commit', async () => {
    const empty = path.join(tmp, 'empty')
    await mkdir(empty)
    expect(await provisioner().isApplicable({ parentPath: repo }, call())).toBe(true)
    expect(await provisioner().isApplicable({ parentPath: empty }, call())).toBe(false)
    sh(empty, 'init', '-b', 'main')
    expect(await provisioner().isApplicable({ parentPath: empty }, call())).toBe(false)
  })

  it('checks out a new cherry branch from the current branch under the plugin root', async () => {
    const { path: worktree, state } = await provision()

    expect(path.relative(root, worktree).startsWith('..')).toBe(false)
    expect(existsSync(path.join(worktree, 'a.txt'))).toBe(true)
    expect(state).toMatchObject({ repoRoot: repo, baseRef: 'main', branchCreatedByCherry: true })
    expect(state.branch).toMatch(/^cherry\/worktree-/)
    expect(sh(worktree, 'symbolic-ref', '--short', 'HEAD')).toBe(state.branch)
  })

  it('reuses an existing branch but refuses one already checked out', async () => {
    sh(repo, 'branch', 'feature')
    const { state } = await provision({ branch: 'feature' })
    expect(state).toMatchObject({ branch: 'feature', branchCreatedByCherry: false })

    await expect(provision({ branch: 'main' })).rejects.toThrow(/already checked out/)
    await expect(provision({ branch: 'bad..name' })).rejects.toThrow(/Invalid branch name/)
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

  it('gives the Agent its branch and warns it off the main checkout inside a worktree', async () => {
    const context = createGitContextProvider(git)
    const { path: worktree, state } = await provision()

    expect((await context({ workspacePath: repo }, call()))?.content).toBe('Current Git branch: `main`.')
    const inWorktree = await context({ workspacePath: worktree }, call())
    expect(inWorktree?.content).toContain(`Current Git branch: \`${state.branch}\``)
    expect(inWorktree?.content).toContain(`isolated Git worktree of \`${repo}\``)
    expect(await context({ workspacePath: tmp }, call())).toBeNull()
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
    const created = (await legacyProvisioner.provision(
      { parentPath: repo, options: { branch: 'feat/legacy-wt' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }
    expect(created.path.startsWith(legacyRoot)).toBe(true)

    const migratedProvisioner = createWorktreeProvisioner({
      git,
      worktreesRoot: path.join(homeRoot, 'worktrees'),
      legacyWorktreesRoot: legacyRoot,
      logger: silentLogger
    })

    await migratedProvisioner.release(
      { path: created.path, state: created.state, force: false, options: { deleteBranch: true } },
      call()
    )
    expect(existsSync(created.path)).toBe(false)

    await expect(
      migratedProvisioner.release(
        { path: path.join(tmp, 'outside-root'), state: created.state, force: false, options: {} },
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
    const created = (await p.provision(
      {
        parentPath: repo,
        options: { branch: 'pr/42', fetchRemote: 'origin', fetchRef: 'refs/pull/42/head' },
        onProgress: (prog) => stages.push(prog.stageKey)
      },
      call()
    )) as { path: string; state: WorktreeState }

    expect(stages).toEqual(['worktree.progress.fetching', 'worktree.progress.creating'])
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
})
