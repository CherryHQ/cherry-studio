import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { CallContext } from '@cherrystudio/plugin-sdk/server'

import { createGitContextProvider } from '../agentContext'
import { createGit } from '../git'
import { DEFAULT_VCS_SETTINGS } from '../settings'
import {
  createWorktreeProvisioner,
  isFilesystemRootPath,
  isSafeManagedRoot,
  parseStatus,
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

  async function provision(options: { branch?: string; baseRef?: string } = {}) {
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
    expect(state).toMatchObject({ repoRoot: repo, baseRef: 'refs/heads/main', branchCreatedByCherry: true })
    expect(state.branch).toMatch(/^cherry\/worktree-/)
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
    const created = (await p.provision(
      { parentPath: repo, options: { branch: 'feat/submodules' }, onProgress: () => {} },
      call()
    )) as { path: string; state: WorktreeState }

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
})
