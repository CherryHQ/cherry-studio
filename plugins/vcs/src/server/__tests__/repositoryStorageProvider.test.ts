import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { CallContext } from '@cherrystudio/plugin-sdk/server'

import { getCloneLockPath, normalizeCloneDirKey, preflightGitClone } from '../clone'
import type { Git } from '../git'
import { createRepositoryStorageProvider } from '../repositoryStorageProvider'

const execFileAsync = promisify(execFile)

function createRealGit(): Git {
  return {
    async run(args, opts) {
      const { stdout } = await execFileAsync('git', [...args], {
        cwd: opts.cwd,
        timeout: opts.timeoutMs ?? 15_000,
        signal: opts.signal
      })
      return stdout
    },
    async succeeds(args, opts) {
      try {
        await execFileAsync('git', [...args], {
          cwd: opts.cwd,
          timeout: opts.timeoutMs ?? 15_000,
          signal: opts.signal
        })
        return true
      } catch {
        return false
      }
    },
    getEnvironmentStatus: async () => ({ installed: true, version: '2.40.0', binaryPath: '/usr/bin/git', reason: null })
  } as unknown as Git
}

function createCallContext(): CallContext {
  return { signal: new AbortController().signal } as CallContext
}

async function initCommitRepo(repoPath: string): Promise<void> {
  await fs.mkdir(repoPath, { recursive: true })
  await execFileAsync('git', ['init', '-b', 'main'], { cwd: repoPath })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoPath })
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: repoPath })
  await fs.writeFile(path.join(repoPath, 'README.md'), 'hello\n')
  await execFileAsync('git', ['add', 'README.md'], { cwd: repoPath })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repoPath })
}

describe('createRepositoryStorageProvider', () => {
  let rootDir: string
  let defaultWorktreesRoot: string
  let reposRoot: string
  let outsideDir: string
  let activeCloneDirs: Set<string>
  let logger: { warn: ReturnType<typeof vi.fn>; info: ReturnType<typeof vi.fn> }

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cherry-vcs-storage-'))
    defaultWorktreesRoot = path.join(rootDir, 'worktrees')
    reposRoot = path.join(rootDir, 'repos')
    outsideDir = path.join(rootDir, 'outside')
    activeCloneDirs = new Set()
    logger = { warn: vi.fn(), info: vi.fn() }
    await Promise.all([
      fs.mkdir(defaultWorktreesRoot, { recursive: true }),
      fs.mkdir(reposRoot, { recursive: true }),
      fs.mkdir(outsideDir, { recursive: true })
    ])
  })

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true })
  })

  it('protects a cloned repository whose linked worktree was retained after keepFiles + workspace deletion', async () => {
    const repoPath = path.join(reposRoot, 'github.com', 'org', 'retained-repo')
    const retainedWorktree = path.join(defaultWorktreesRoot, 'bucket', 'retained-wt')
    await initCommitRepo(repoPath)
    await fs.mkdir(path.dirname(retainedWorktree), { recursive: true })
    await execFileAsync('git', ['worktree', 'add', '-b', 'feat/unpushed', retainedWorktree], { cwd: repoPath })

    // Create an unpushed commit inside the retained linked worktree.
    await fs.writeFile(path.join(retainedWorktree, 'work.txt'), 'unpushed commit\n')
    await execFileAsync('git', ['add', 'work.txt'], { cwd: retainedWorktree })
    await execFileAsync('git', ['commit', '-m', 'unpushed work'], { cwd: retainedWorktree })

    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    // Host reports zero workspace/environment references after keepFiles release + workspace removal.
    const repos = await provider.listRepos(ctx)
    expect(repos).toHaveLength(1)
    expect(repos[0]).toMatchObject({
      name: 'retained-repo',
      inUse: true
    })

    await expect(provider.removeRepo({ path: repoPath, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })
    // Both the shared repository and the retained worktree's unpushed commit remain intact.
    await expect(fs.access(repoPath)).resolves.toBeUndefined()
    const { stdout: logOut } = await execFileAsync('git', ['log', '-n', '1', '--pretty=%s'], { cwd: retainedWorktree })
    expect(logOut.trim()).toBe('unpushed work')

    // Removing the worktree still leaves its unpublished branch in the clone.
    await execFileAsync('git', ['worktree', 'remove', '--force', retainedWorktree], { cwd: repoPath })
    const candidates = await provider.listRepos(ctx)
    expect(candidates[0]).toMatchObject({ inUse: false, hasLocalWork: true })
    await expect(provider.removeRepo({ path: repoPath, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })
    await provider.removeRepo({ path: repoPath, protectedPaths: [], confirmLocalWork: true }, ctx)
    await expect(fs.access(repoPath)).rejects.toThrow()
  })

  it('discovers cloned repositories nested deeper than 32 path segments and stops at .git roots', async () => {
    const deepSegments = ['gitlab.example', ...Array.from({ length: 34 }, (_, i) => `group-${i}`), 'deep-repo']
    const deepRepo = path.join(reposRoot, ...deepSegments)
    await initCommitRepo(deepRepo)
    // Nested directory with `.git` inside an existing repository must not be listed as a separate clone.
    await initCommitRepo(path.join(deepRepo, 'vendor', 'nested-git'))

    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const repos = await provider.listRepos(createCallContext())
    expect(repos.map((r) => r.displayPath)).toEqual([deepSegments.join('/')])
  })

  it('blocks removeRepo when active clone lock is present or path escapes via symlink', async () => {
    const repoPath = path.join(reposRoot, 'github.com', 'org', 'locked-repo')
    await initCommitRepo(repoPath)
    const symlinkEscape = path.join(reposRoot, 'link-escape')
    await fs.symlink(outsideDir, symlinkEscape)

    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    await expect(provider.removeRepo({ path: symlinkEscape, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })

    const lockPath = path.join(path.dirname(repoPath), `.${path.basename(repoPath)}.cherry-clone.lock`)
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid }))
    await expect(provider.removeRepo({ path: repoPath, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })
  })

  it('fails closed when a retained linked worktree path returns EACCES', async () => {
    const repoPath = path.join(reposRoot, 'github.com', 'org', 'eacces-repo')
    const retainedWorktree = path.join(defaultWorktreesRoot, 'bucket', 'eacces-wt')
    await initCommitRepo(repoPath)
    await fs.mkdir(path.dirname(retainedWorktree), { recursive: true })
    await execFileAsync('git', ['worktree', 'add', '-b', 'feat/perm', retainedWorktree], { cwd: repoPath })

    const originalLstat = fs.lstat.bind(fs)
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(retainedWorktree)) {
        const err = Object.assign(new Error('permission denied'), { code: 'EACCES' })
        throw err
      }
      return originalLstat(targetPath, ...rest)
    })

    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    try {
      const repos = await provider.listRepos(ctx)
      expect(repos[0]).toMatchObject({ inUse: true })
      await expect(provider.removeRepo({ path: repoPath, protectedPaths: [] }, ctx)).rejects.toMatchObject({
        code: PluginErrorCode.CONFLICT
      })
    } finally {
      lstatSpy.mockRestore()
    }
  })

  it('protects an outer clone when a nested clone inside it has a live linked worktree', async () => {
    const outerRepo = path.join(reposRoot, 'git.example', 'org', 'project')
    const innerRepo = path.join(outerRepo, 'inner')
    const innerWorktree = path.join(defaultWorktreesRoot, 'inner-bucket', 'retained-wt')
    await initCommitRepo(outerRepo)
    await initCommitRepo(innerRepo)
    await fs.mkdir(path.dirname(innerWorktree), { recursive: true })
    await execFileAsync('git', ['worktree', 'add', '-b', 'feat/inner', innerWorktree], { cwd: innerRepo })

    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    const repos = await provider.listRepos(ctx)
    expect(repos).toHaveLength(1)
    expect(repos[0]).toMatchObject({ name: 'project', inUse: true })

    await expect(provider.removeRepo({ path: outerRepo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })
    await expect(fs.access(outerRepo)).resolves.toBeUndefined()
    await expect(fs.access(innerRepo)).resolves.toBeUndefined()
  })

  it('protects an outer clone when a hidden nested clone inside it has a live linked worktree', async () => {
    const outerRepo = path.join(reposRoot, 'git.example', 'org', 'project')
    const hiddenInnerRepo = path.join(outerRepo, '.cherry-clone-inner')
    const innerWorktree = path.join(defaultWorktreesRoot, 'hidden-bucket', 'retained-wt')
    await initCommitRepo(outerRepo)
    await initCommitRepo(hiddenInnerRepo)
    await fs.mkdir(path.dirname(innerWorktree), { recursive: true })
    await execFileAsync('git', ['worktree', 'add', '-b', 'feat/hidden', innerWorktree], { cwd: hiddenInnerRepo })

    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    const repos = await provider.listRepos(ctx)
    expect(repos).toHaveLength(1)
    expect(repos[0]).toMatchObject({ name: 'project', inUse: true })

    await expect(provider.removeRepo({ path: outerRepo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })
    await expect(fs.access(outerRepo)).resolves.toBeUndefined()
    await expect(fs.access(hiddenInnerRepo)).resolves.toBeUndefined()
  })

  it('protects an outer clone for retained worktrees or active locks beneath a .cherry-clone-* namespace directory', async () => {
    const outerRepo = path.join(reposRoot, 'git.example', 'org', 'project')
    const hiddenNamespace = path.join(outerRepo, '.cherry-clone-x')
    const innerRepo = path.join(hiddenNamespace, 'inner')
    const innerWorktree = path.join(defaultWorktreesRoot, 'namespace-bucket', 'retained-wt')
    await initCommitRepo(outerRepo)
    await initCommitRepo(innerRepo)
    await fs.mkdir(path.dirname(innerWorktree), { recursive: true })
    await execFileAsync('git', ['worktree', 'add', '-b', 'feat/namespace', innerWorktree], { cwd: innerRepo })

    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    const repos = await provider.listRepos(ctx)
    expect(repos).toHaveLength(1)
    expect(repos[0]).toMatchObject({ name: 'project', inUse: true })
    await expect(provider.removeRepo({ path: outerRepo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })
    await expect(fs.access(outerRepo)).resolves.toBeUndefined()
    await expect(fs.access(innerRepo)).resolves.toBeUndefined()

    await execFileAsync('git', ['worktree', 'remove', '--force', innerWorktree], { cwd: innerRepo })
    const nestedLockPath = path.join(hiddenNamespace, '.inner.cherry-clone.lock')
    await fs.writeFile(nestedLockPath, JSON.stringify({ pid: process.pid }))
    try {
      const lockedRepos = await provider.listRepos(ctx)
      expect(lockedRepos[0]).toMatchObject({ name: 'project', hasActiveCloneLock: true, inUse: true })
      await expect(provider.removeRepo({ path: outerRepo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
        code: PluginErrorCode.CONFLICT
      })
      await expect(fs.access(outerRepo)).resolves.toBeUndefined()
    } finally {
      await fs.rm(nestedLockPath, { force: true })
    }

    await provider.removeRepo({ path: outerRepo, protectedPaths: [], confirmLocalWork: true }, ctx)
    await expect(fs.access(outerRepo)).rejects.toThrow()
  })

  it('protects an outer clone during an in-progress nested clone reservation or sibling lock before promotion', async () => {
    const outerRepo = path.join(reposRoot, 'git.example', 'org', 'project')
    const pendingChildRepo = path.join(outerRepo, 'child')
    await initCommitRepo(outerRepo)
    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    // Case A: in-memory reservation exists before child destination is promoted onto disk.
    activeCloneDirs.add(normalizeCloneDirKey(pendingChildRepo))
    try {
      const repos = await provider.listRepos(ctx)
      expect(repos[0]).toMatchObject({ hasActiveCloneLock: true, inUse: true })
      await expect(provider.removeRepo({ path: outerRepo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
        code: PluginErrorCode.CONFLICT
      })
    } finally {
      activeCloneDirs.clear()
    }

    // Case B: cross-process live sibling lock file + hidden staging directory.
    const lockPath = path.join(outerRepo, '.child.cherry-clone.lock')
    const stagingDir = path.join(outerRepo, '.cherry-clone-abc123')
    await fs.mkdir(stagingDir, { recursive: true })
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid }))
    try {
      const repos = await provider.listRepos(ctx)
      expect(repos[0]).toMatchObject({ hasActiveCloneLock: true, inUse: true })
      await expect(provider.removeRepo({ path: outerRepo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
        code: PluginErrorCode.CONFLICT
      })
    } finally {
      await fs.rm(lockPath, { force: true })
      await fs.rm(stagingDir, { recursive: true, force: true })
    }

    // Case C: sibling lock whose destination basename itself starts with cherry-clone-.
    const prefixedLockPath = path.join(outerRepo, '.cherry-clone-child.cherry-clone.lock')
    await fs.writeFile(prefixedLockPath, JSON.stringify({ pid: process.pid }))
    try {
      const repos = await provider.listRepos(ctx)
      expect(repos[0]).toMatchObject({ hasActiveCloneLock: true, inUse: true })
      await expect(provider.removeRepo({ path: outerRepo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
        code: PluginErrorCode.CONFLICT
      })
    } finally {
      await fs.rm(prefixedLockPath, { force: true })
    }
  })

  it('distinguishes initialized submodules without linked worktrees from submodules with retained linked worktrees', async () => {
    const subSource = path.join(outsideDir, 'sub-source')
    const outerRepo = path.join(reposRoot, 'git.example', 'org', 'with-submodule')
    await initCommitRepo(subSource)
    await initCommitRepo(outerRepo)
    await execFileAsync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'deps/sub'], {
      cwd: outerRepo
    })
    await execFileAsync('git', ['commit', '-m', 'add submodule'], { cwd: outerRepo })

    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    // Initialized submodule with zero linked worktrees must not falsely mark the outer clone as inUse.
    const unusedRepos = await provider.listRepos(ctx)
    expect(unusedRepos[0]).toMatchObject({ name: 'with-submodule', inUse: false })

    // Adding a linked worktree to the submodule must protect the outer clone until that worktree is removed.
    const subCheckout = path.join(outerRepo, 'deps', 'sub')
    const subWorktree = path.join(defaultWorktreesRoot, 'sub-bucket', 'retained-sub-wt')
    await fs.mkdir(path.dirname(subWorktree), { recursive: true })
    await execFileAsync('git', ['worktree', 'add', '-b', 'feat/sub-wt', subWorktree], { cwd: subCheckout })

    const protectedRepos = await provider.listRepos(ctx)
    expect(protectedRepos[0]).toMatchObject({ inUse: true })
    await expect(provider.removeRepo({ path: outerRepo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })

    await execFileAsync('git', ['worktree', 'remove', '--force', subWorktree], { cwd: subCheckout })
    await provider.removeRepo({ path: outerRepo, protectedPaths: [], confirmLocalWork: true }, ctx)
    await expect(fs.access(outerRepo)).rejects.toThrow()
  })

  it('protects an outer clone when a deinitialized submodule has a retained linked worktree', async () => {
    const subSource = path.join(outsideDir, 'sub-source')
    const outerRepo = path.join(reposRoot, 'git.example', 'org', 'deinit-submodule')
    await initCommitRepo(subSource)
    await initCommitRepo(outerRepo)
    await execFileAsync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', subSource, 'deps/sub'], {
      cwd: outerRepo
    })
    await execFileAsync('git', ['commit', '-m', 'add submodule'], { cwd: outerRepo })

    const subCheckout = path.join(outerRepo, 'deps', 'sub')
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: subCheckout })
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: subCheckout })
    const subWorktree = path.join(defaultWorktreesRoot, 'sub-bucket', 'retained-deinit-wt')
    await fs.mkdir(path.dirname(subWorktree), { recursive: true })
    await execFileAsync('git', ['worktree', 'add', '-b', 'feat/deinit-wt', subWorktree], { cwd: subCheckout })
    await execFileAsync('git', ['submodule', 'deinit', '-f', 'deps/sub'], { cwd: outerRepo })

    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    const repos = await provider.listRepos(ctx)
    expect(repos[0]).toMatchObject({ name: 'deinit-submodule', inUse: true })
    await expect(provider.removeRepo({ path: outerRepo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })
    await expect(fs.access(outerRepo)).resolves.toBeUndefined()
    await expect(fs.access(path.join(outerRepo, '.git', 'modules', 'deps', 'sub'))).resolves.toBeUndefined()
  })

  it('prevents concurrent preflightGitClone from reusing a repository while removeRepo is in flight', async () => {
    const repoUrl = 'https://github.com/org/race-repo.git'
    const repoPath = path.join(reposRoot, 'org', 'race-repo')
    await initCommitRepo(repoPath)
    await execFileAsync('git', ['remote', 'add', 'origin', repoUrl], { cwd: repoPath })

    const realGit = createRealGit()
    // Before removeRepo starts, preflightGitClone sees the existing checkout as ready for reuse.
    await expect(preflightGitClone(realGit, { url: repoUrl, reposRoot, activeCloneDirs })).resolves.toMatchObject({
      status: 'ready',
      path: repoPath,
      reused: true
    })
    let enteredWorktreeCheck!: () => void
    const worktreeCheckReached = new Promise<void>((resolve) => {
      enteredWorktreeCheck = resolve
    })
    let releaseWorktreeCheck!: () => void
    const worktreeCheckGate = new Promise<void>((resolve) => {
      releaseWorktreeCheck = resolve
    })

    const gatedGit: Git = {
      ...realGit,
      async run(args, opts) {
        if (args[0] === 'worktree' && args[1] === 'list') {
          enteredWorktreeCheck()
          await worktreeCheckGate
        }
        return realGit.run(args, opts)
      }
    }

    const provider = createRepositoryStorageProvider({
      git: gatedGit,
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()

    const removePromise = provider.removeRepo({ path: repoPath, protectedPaths: [], confirmLocalWork: true }, ctx)
    await worktreeCheckReached

    // Same-instance preflight (shared activeCloneDirs) and cross-caller preflight (lockfile only) both reject.
    await expect(
      preflightGitClone(realGit, {
        url: repoUrl,
        reposRoot,
        activeCloneDirs
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })
    await expect(
      preflightGitClone(realGit, {
        url: repoUrl,
        reposRoot,
        activeCloneDirs: new Set()
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })

    releaseWorktreeCheck()
    await removePromise

    await expect(fs.access(repoPath)).rejects.toThrow()
    await expect(fs.access(getCloneLockPath(repoPath))).rejects.toThrow()
    await expect(fs.readdir(path.dirname(repoPath))).resolves.toEqual([])
  })

  it('requires fresh confirmation if local files appear after the clean snapshot', async () => {
    const repo = path.join(reposRoot, 'clean')
    await initCommitRepo(repo)
    await execFileAsync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: repo })
    const provider = createRepositoryStorageProvider({
      git: createRealGit(),
      reposRoot,
      activeCloneDirs,
      logger: logger as never
    })
    const ctx = createCallContext()
    const repos = await provider.listRepos(ctx)
    expect(repos[0]).toMatchObject({ hasLocalWork: false, inUse: false })
    await fs.writeFile(path.join(repo, 'local.txt'), 'preserve')
    await expect(provider.removeRepo({ path: repo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })
    expect(await fs.readFile(path.join(repo, 'local.txt'), 'utf8')).toBe('preserve')
    const assertCurrent = () => {
      throw new Error('terminal moved')
    }
    const request = { path: repo, protectedPaths: [], confirmLocalWork: true }
    await expect(provider.removeRepo({ ...request, assertCurrent }, ctx)).rejects.toThrow('terminal moved')
    expect(await fs.readFile(path.join(repo, 'local.txt'), 'utf8')).toBe('preserve')
    await provider.removeRepo(request, ctx)
    await expect(fs.access(repo)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechecks local-only history retained in a deinitialized submodule before deleting the clone', async () => {
    const repo = path.join(reposRoot, 'parent')
    const source = path.join(outsideDir, 'module')
    await initCommitRepo(repo)
    await initCommitRepo(source)
    const git = createRealGit()
    const run = (cwd: string, ...args: string[]) => git.run(args, { cwd })
    await run(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', source, 'deps/sub')
    await run(repo, 'commit', '-m', 'add submodule')
    await run(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const provider = createRepositoryStorageProvider({ git, reposRoot, activeCloneDirs, logger: logger as never })
    const ctx = createCallContext()
    expect(await provider.listRepos(ctx)).toMatchObject([{ hasLocalWork: false, inUse: false }])

    const checkout = path.join(repo, 'deps/sub')
    await run(checkout, 'checkout', '-b', 'unpublished')
    await run(
      checkout,
      '-c',
      'user.name=Example',
      '-c',
      'user.email=test@example.com',
      'commit',
      '--allow-empty',
      '-m',
      'local'
    )
    await run(checkout, 'checkout', 'main')
    await run(repo, 'submodule', 'deinit', '-f', 'deps/sub')
    expect(await provider.listRepos(ctx)).toMatchObject([{ hasLocalWork: true, inUse: false }])
    await expect(provider.removeRepo({ path: repo, protectedPaths: [] }, ctx)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT
    })
    const moduleDir = path.join(repo, '.git/modules/deps/sub')
    expect(await run(repo, '--git-dir=' + moduleDir, 'log', '-1', '--format=%s', 'unpublished')).toContain('local')
  })

  // oxlint-disable-next-line native-platform/explicit-tags -- Windows cannot create this POSIX checkout name.
  it.skipIf(process.platform === 'win32')(
    'honors a linked checkout whose path contains a newline and ends with whitespace',
    async () => {
      const repo = path.join(reposRoot, 'paths')
      await initCommitRepo(repo)
      const checkout = path.join(defaultWorktreesRoot, 'other\ncheckout ')
      const git = createRealGit()
      await git.run(['worktree', 'add', '-b', 'extra', checkout], { cwd: repo })
      const provider = createRepositoryStorageProvider({ git, reposRoot, activeCloneDirs, logger: logger as never })
      const ctx = createCallContext()
      expect(await provider.listRepos(ctx)).toMatchObject([{ inUse: true }])
      await expect(
        provider.removeRepo({ path: repo, protectedPaths: [], confirmLocalWork: true }, ctx)
      ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })
      expect(await fs.readFile(path.join(checkout, 'README.md'), 'utf8')).toBe('hello\n')
    }
  )
})
