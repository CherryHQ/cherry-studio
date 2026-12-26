import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'
import {
  type CloneProgressUpdate,
  createCloneProgressStream,
  sanitizeCloneLogLine
} from '@cherrystudio/plugin-vcs/contract'

import { isValidGitBranchName, parseGitRemoteUrl } from '../../remoteUrl'
import { cloneGitRepository, getCloneLockPath, preflightGitClone } from '../clone'
import { createGit, GitCommandError } from '../git'

const cleanXdgConfigHome = mkdtempSync(path.join(tmpdir(), 'vcs-clone-xdg-'))
afterAll(() => {
  rmSync(cleanXdgConfigHome, { recursive: true, force: true })
})

const baseEnv: Record<string, string | undefined> = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  XDG_CONFIG_HOME: cleanXdgConfigHome,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t'
}
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) {
  delete baseEnv[key]
}
const cleanShellEnv = Object.fromEntries(
  Object.entries(baseEnv).filter((entry): entry is [string, string] => entry[1] !== undefined)
)
const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .split(/\r?\n/)[0]
  .trim()

function makeGit(extraEnv: Record<string, string> = {}) {
  return createGit({
    shellEnv: async () => ({ ...cleanShellEnv, ...extraEnv }),
    findExecutable: async (name) => (name === 'git' ? gitPath : null)
  })
}

function sh(cwd: string, ...args: string[]): string {
  return execFileSync(gitPath, args, { cwd, env: baseEnv, encoding: 'utf8' }).trim()
}

describe('parseGitRemoteUrl & isValidGitBranchName', () => {
  it('normalizes HTTPS and SSH GitHub remotes to owner/repo without a host directory', () => {
    const httpsParsed = parseGitRemoteUrl('https://github.com/CherryHQ/cherry-studio.git')
    const sshParsed = parseGitRemoteUrl('git@github.com:CherryHQ/cherry-studio.git')

    expect(httpsParsed).toEqual({
      url: 'https://github.com/CherryHQ/cherry-studio.git',
      host: 'github.com',
      segments: ['CherryHQ', 'cherry-studio'],
      repoName: 'cherry-studio',
      relativeTargetSegments: ['CherryHQ', 'cherry-studio'],
      canonicalKey: 'github.com/cherryhq/cherry-studio',
      repositoryKey: 'github.com/cherryhq/cherry-studio.git'
    })
    expect(sshParsed?.relativeTargetSegments).toEqual(['CherryHQ', 'cherry-studio'])
    expect(sshParsed?.canonicalKey).toBe(httpsParsed?.canonicalKey)
  })

  it('scopes non-github and custom-port remotes under a sanitized host folder', () => {
    const parsed = parseGitRemoteUrl('ssh://git@gitlab.example.com:2222/team/sub/app.git')
    expect(parsed).toEqual({
      url: 'ssh://git@gitlab.example.com:2222/team/sub/app.git',
      host: 'gitlab.example.com:2222',
      segments: ['team', 'sub', 'app'],
      repoName: 'app',
      relativeTargetSegments: ['gitlab.example.com_2222', 'team', 'sub', 'app'],
      canonicalKey: 'gitlab.example.com:2222/team/sub/app',
      repositoryKey: 'gitlab.example.com:2222/team/sub/app.git'
    })
  })

  it('preserves validated checkout paths while distinguishing full repository paths', () => {
    const plain = parseGitRemoteUrl('https://git.example.com/team/repo')!
    const suffixed = parseGitRemoteUrl('https://git.example.com/team/repo%2Egit/')!
    const nested = parseGitRemoteUrl('https://git.example.com/team/repo/.git')!
    expect([plain.relativeTargetSegments, suffixed.relativeTargetSegments, nested.relativeTargetSegments]).toEqual([
      ['git.example.com', 'team', 'repo'],
      ['git.example.com', 'team', 'repo'],
      ['git.example.com', 'team', 'repo']
    ])
    expect([plain.repositoryKey, suffixed.repositoryKey, nested.repositoryKey]).toEqual([
      'git.example.com/team/repo',
      'git.example.com/team/repo.git',
      'git.example.com/team/repo/.git'
    ])
    for (const url of ['https://git.example.com/team/..git', 'https://git.example.com/team/...git']) {
      expect(parseGitRemoteUrl(url)).toBeNull()
    }
  })

  it('rejects unsupported schemes, option injection, traversal segments, and windows drive paths', () => {
    for (const bad of [
      '',
      '   ',
      'file:///tmp/repo',
      'ext::sh -c id',
      'fd::1,2',
      '--upload-pack=touch /tmp/pwned',
      'https://github.com/org/../secret.git',
      'https://github.com/org/%ZZ.git',
      'https://github.com/org/repo?token=1',
      'C:\\work\\repo'
    ]) {
      expect(parseGitRemoteUrl(bad)).toBeNull()
    }
  })

  it('validates git branch names safely', () => {
    expect(isValidGitBranchName('main')).toBe(true)
    expect(isValidGitBranchName('feat/workspace-create')).toBe(true)
    expect(isValidGitBranchName('release-1.0')).toBe(true)

    for (const bad of ['', '-v', 'HEAD', 'a b', 'a..b', 'refs@{0}', 'foo.lock', 'foo/bar.lock/', '/lead', 'trail.']) {
      expect(isValidGitBranchName(bad)).toBe(false)
    }
  })
})

describe('cloneGitRepository', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) await rm(dir, { recursive: true, force: true })
    }
  })

  async function createBareRepo(prefix: string) {
    const tmp = await mkdtemp(path.join(tmpdir(), prefix))
    tempDirs.push(tmp)
    const bare = path.join(tmp, 'remote.git')
    const seed = path.join(tmp, 'seed')
    const reposRoot = path.join(tmp, 'repos')
    await mkdir(bare, { recursive: true })
    await mkdir(seed, { recursive: true })

    sh(bare, 'init', '--bare', '-b', 'main')
    sh(seed, 'init', '-b', 'main')
    await writeFile(path.join(seed, 'hello.txt'), 'main branch\n')
    sh(seed, 'add', 'hello.txt')
    sh(seed, 'commit', '-m', 'init main')
    sh(seed, 'remote', 'add', 'origin', bare)
    sh(seed, 'push', 'origin', 'main')

    sh(seed, 'checkout', '-b', 'feat/demo')
    await writeFile(path.join(seed, 'hello.txt'), 'feature branch\n')
    sh(seed, 'add', 'hello.txt')
    sh(seed, 'commit', '-m', 'init feat')
    sh(seed, 'push', 'origin', 'feat/demo')

    return { tmp, bare, reposRoot }
  }

  const url = 'https://github.com/acme/refs-demo.git'

  async function createBranchFixture() {
    const { bare, reposRoot } = await createBareRepo('vcs-clone-refs-')
    sh(bare, 'tag', 'qa-release', 'main')
    sh(bare, 'tag', '-a', 'qa-annotated', '-m', 'release', 'main')
    sh(bare, 'branch', 'dual-ref', 'feat/demo')
    sh(bare, 'tag', 'dual-ref', 'main')
    const git = makeGit({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: url
    })
    return { bare, reposRoot, git }
  }

  it.each(['qa-release', 'qa-annotated', 'missing'])(
    'rejects %s before creating any directories on every submission',
    async (branch) => {
      const { git, reposRoot } = await createBranchFixture()
      const input = { url, branch, reposRoot }
      const error = {
        code: PluginErrorCode.INVALID_ARGUMENT,
        outcome: 'not-dispatched',
        data: { reason: branch === 'missing' ? 'branch_not_found' : 'tag_not_branch', branch },
        message:
          branch === 'missing'
            ? 'Remote branch "missing" was not found.'
            : `"${branch}" is a Git tag, not a branch. Enter a remote branch name.`
      }
      await expect(preflightGitClone(git, input)).rejects.toMatchObject(error)
      await expect(cloneGitRepository(git, input)).rejects.toMatchObject(error)
      await expect(cloneGitRepository(git, input)).rejects.toMatchObject(error)
      expect(existsSync(reposRoot)).toBe(false)
    }
  )

  it.each(['feat/demo', 'dual-ref', undefined])('clones %s and reuses the checkout offline', async (branch) => {
    const { git, bare, reposRoot } = await createBranchFixture()
    const input = { url, branch, reposRoot }
    const first = await cloneGitRepository(git, input)
    expect(first.reused).toBe(false)
    expect(sh(first.path, 'branch', '--show-current')).toBe(branch ?? 'main')
    await rm(bare, { recursive: true })
    await expect(preflightGitClone(git, input)).resolves.toMatchObject({ status: 'ready', path: first.path })
    await expect(cloneGitRepository(git, input)).resolves.toEqual({ ...first, reused: true })
  })

  it('rejects a tag on an existing detached checkout without disturbing it', async () => {
    const { git, bare, reposRoot } = await createBranchFixture()
    const { path: cwd } = await cloneGitRepository(git, { url, reposRoot })
    sh(cwd, 'checkout', '--detach', 'qa-release')
    const input = { url, reposRoot, branch: 'qa-release' }
    const error = {
      code: PluginErrorCode.INVALID_ARGUMENT,
      message: '"qa-release" is a Git tag, not a branch. Enter a remote branch name.'
    }
    await expect(preflightGitClone(git, input)).rejects.toMatchObject(error)
    await expect(cloneGitRepository(git, input)).rejects.toMatchObject(error)
    expect(sh(cwd, 'branch', '--show-current')).toBe('')
    expect(sh(cwd, 'rev-parse', 'HEAD')).toBe(sh(bare, 'rev-parse', 'qa-release'))
    await rm(bare, { recursive: true })
    await expect(preflightGitClone(git, input)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT,
      message: expect.stringContaining('detached HEAD')
    })
  })

  it('never publishes a detached checkout if the branch disappears after preflight', async () => {
    const { git, bare, reposRoot } = await createBranchFixture()
    const runStreaming = git.runStreaming!
    vi.spyOn(git, 'runStreaming').mockImplementationOnce((args, options) => {
      sh(bare, 'branch', '-D', 'dual-ref')
      return runStreaming(args, options)
    })
    await expect(cloneGitRepository(git, { url, reposRoot, branch: 'dual-ref' })).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })
    expect(await readdir(path.join(reposRoot, 'acme'))).toEqual([])
  })

  it('sanitizes remote lookup failures and distinguishes timeout and cancellation', async () => {
    const { git, reposRoot } = await createBranchFixture()
    const input = { url, reposRoot, branch: 'main' }
    const run = vi.spyOn(git, 'run')
    run.mockRejectedValueOnce(
      new GitCommandError('failed', [], 128, '\x1b[31mfatal: https://user:secret@example.com/demo.git\x1b[0m')
    )
    await expect(preflightGitClone(git, input)).rejects.toMatchObject({
      code: PluginErrorCode.INTERNAL,
      message: 'fatal: https://***@example.com/demo.git'
    })
    run.mockRejectedValueOnce(
      new GitCommandError('timeout', [], null, '', '', { cause: { killed: true, signal: 'SIGTERM' } })
    )
    await expect(preflightGitClone(git, input)).rejects.toMatchObject({ code: PluginErrorCode.TIMEOUT })
    run.mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'))
    await expect(preflightGitClone(git, input)).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
    await expect(preflightGitClone(git, { ...input, signal: AbortSignal.abort() })).rejects.toMatchObject({
      code: PluginErrorCode.CANCELLED
    })
  })

  it('clones a repository into reposRoot, reuses matching clones, and cleans up failed clones', async () => {
    const { bare, reposRoot } = await createBareRepo('vcs-clone-ok-')
    const git = makeGit({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/acme/demo.git'
    })

    const first = await cloneGitRepository(git, {
      url: 'https://github.com/acme/demo.git',
      branch: 'feat/demo',
      reposRoot
    })
    const expectedPath = path.join(reposRoot, 'acme', 'demo')
    expect(first).toEqual({ path: expectedPath, reused: false, defaultName: 'demo' })
    expect(await readFile(path.join(expectedPath, 'hello.txt'), 'utf8')).toBe('feature branch\n')
    expect(sh(expectedPath, 'branch', '--show-current')).toBe('feat/demo')

    const reused = await cloneGitRepository(git, {
      url: 'git@github.com:acme/demo.git',
      reposRoot
    })
    expect(reused).toEqual({ path: expectedPath, reused: true, defaultName: 'demo' })

    sh(expectedPath, 'remote', 'set-url', 'origin', 'mirror:acme/demo.git')
    sh(expectedPath, 'config', 'url.https://github.com/acme/demo.git.insteadOf', 'mirror:acme/demo.git')
    await expect(preflightGitClone(git, { url: 'https://github.com/acme/demo.git', reposRoot })).resolves.toMatchObject(
      {
        status: 'ready',
        path: expectedPath,
        reused: true
      }
    )
    await expect(cloneGitRepository(git, { url: 'https://github.com/acme/demo.git', reposRoot })).resolves.toEqual(
      reused
    )

    const controller = new AbortController()
    controller.abort()
    await expect(
      cloneGitRepository(git, {
        url: 'https://github.com/acme/aborted.git',
        reposRoot,
        signal: controller.signal
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
    expect(existsSync(path.join(reposRoot, 'acme', 'aborted'))).toBe(false)
  })

  it('rejects conflicting existing directories or files at the clone target', async () => {
    const { reposRoot } = await createBareRepo('vcs-clone-conflict-')
    const git = makeGit()

    const otherDir = path.join(reposRoot, 'acme', 'conflict-repo')
    await mkdir(otherDir, { recursive: true })
    sh(otherDir, 'init', '-b', 'main')
    sh(otherDir, 'remote', 'add', 'origin', 'https://github.com/acme/different.git')

    await expect(
      cloneGitRepository(git, {
        url: 'https://github.com/acme/conflict-repo.git',
        reposRoot
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })

    const fileConflict = path.join(reposRoot, 'acme', 'file-conflict')
    await writeFile(fileConflict, 'not a dir')
    await expect(
      cloneGitRepository(git, {
        url: 'https://github.com/acme/file-conflict.git',
        reposRoot
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })
  })

  it('sanitizes ANSI escapes and credentials in clone logs and differentiates CR progress from LF log commits', () => {
    expect(
      sanitizeCloneLogLine(
        '\x1b[32mfatal: unable to access https://x-access-token:ghp_secret123@github.com/org/repo.git\x1b[0m\n'
      )
    ).toBe('fatal: unable to access https://***@github.com/org/repo.git')

    const updates: CloneProgressUpdate[] = []
    const stream = createCloneProgressStream((update) => updates.push(update), 0)
    stream.push('Cloning into repo...\n')
    stream.push('Receiving objects:  25% (1/4)\rReceiving objects:  50% (2/4)\rReceiving objects: 100% (4/4), done.\n')
    stream.flush()
    stream.dispose()

    expect(updates).toEqual([
      { statusLine: 'Cloning into repo...', logLines: ['Cloning into repo...'] },
      { statusLine: 'Receiving objects:  25% (1/4)', percent: 25 },
      { statusLine: 'Receiving objects:  50% (2/4)', percent: 50 },
      {
        statusLine: 'Receiving objects: 100% (4/4), done.',
        percent: 100,
        logLines: ['Receiving objects: 100% (4/4), done.']
      }
    ])
  })

  it('preflights reused, conflicting, active-locked, and aborted clones safely and streams real git --progress output', async () => {
    const { bare, reposRoot } = await createBareRepo('vcs-preflight-stream-')
    const git = makeGit({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/acme/stream-demo.git'
    })
    const activeCloneDirs = new Set<string>()

    const preflight = await preflightGitClone(git, {
      url: 'https://github.com/acme/stream-demo.git',
      branch: 'feat/demo',
      reposRoot,
      activeCloneDirs
    })
    expect(preflight.status).toBe('clone')
    if (preflight.status !== 'clone') throw new Error('Expected clone status')

    const updates: CloneProgressUpdate[] = []
    const cloned = await cloneGitRepository(git, {
      url: 'https://github.com/acme/stream-demo.git',
      branch: 'feat/demo',
      reposRoot,
      activeCloneDirs,
      onProgress: (update) => updates.push(update)
    })
    expect(cloned.reused).toBe(false)
    expect(activeCloneDirs.size).toBe(0)
    expect(updates.some((u) => (u.logLines?.length ?? 0) > 0 || u.statusLine !== undefined)).toBe(true)

    const reusedPreflight = await preflightGitClone(git, {
      url: 'https://github.com/acme/stream-demo.git',
      reposRoot,
      activeCloneDirs
    })
    expect(reusedPreflight).toMatchObject({ status: 'ready', path: cloned.path, reused: true })

    // Reused preflight aborts must return CANCELLED without removing the existing directory.
    const abortCtrl = new AbortController()
    abortCtrl.abort()
    await expect(
      preflightGitClone(git, {
        url: 'https://github.com/acme/stream-demo.git',
        reposRoot,
        signal: abortCtrl.signal,
        activeCloneDirs
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
    expect(existsSync(cloned.path)).toBe(true)

    // Simulated concurrent clone lock rejects duplicate clone attempts for the same target path.
    const lockedTarget = path.join(reposRoot, 'acme', 'locked-repo')
    activeCloneDirs.add(path.resolve(lockedTarget).toLowerCase())
    await expect(
      preflightGitClone(git, {
        url: 'https://github.com/acme/locked-repo.git',
        reposRoot,
        activeCloneDirs
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })

    const customGit = {
      ...git,
      runStreaming: vi.fn(async (args: readonly string[]) => {
        const stagingTarget = args[args.length - 1]
        await mkdir(stagingTarget, { recursive: true })
        return ''
      })
    }
    const stagedResult = await cloneGitRepository(customGit, {
      url: 'https://github.com/acme/other-demo.git',
      reposRoot
    })
    expect(stagedResult).toEqual({
      path: path.join(reposRoot, 'acme', 'other-demo'),
      reused: false,
      defaultName: 'other-demo'
    })
    expect(customGit.runStreaming).toHaveBeenCalledWith(
      [
        'clone',
        '--progress',
        '--',
        'https://github.com/acme/other-demo.git',
        expect.stringContaining(`${path.sep}.cherry-clone-`)
      ],
      expect.objectContaining({ cwd: path.join(reposRoot, 'acme') })
    )
    const entriesAfterClone = await readdir(path.join(reposRoot, 'acme'))
    expect(entriesAfterClone.some((entry) => entry.startsWith('.cherry-clone'))).toBe(false)
  })

  it('prevents concurrent or failed clones from deleting winning checkouts and respects cross-writer lockfiles', async () => {
    const { bare, reposRoot } = await createBareRepo('vcs-clone-race-')
    const git = makeGit({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/acme/race-demo.git'
    })
    const targetDir = path.join(reposRoot, 'acme', 'race-demo')
    const activeCloneDirs = new Set<string>()

    // Concurrent in-process calls: one wins, the other fails with CONFLICT and never removes the checkout.
    const [first, second] = await Promise.allSettled([
      cloneGitRepository(git, {
        url: 'https://github.com/acme/race-demo.git',
        reposRoot,
        activeCloneDirs
      }),
      cloneGitRepository(git, {
        url: 'https://github.com/acme/race-demo.git',
        reposRoot,
        activeCloneDirs
      })
    ])
    const fulfilled = [first, second].filter((r) => r.status === 'fulfilled')
    const rejected = [first, second].filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toMatchObject({ code: PluginErrorCode.CONFLICT })
    expect(existsSync(path.join(targetDir, '.git'))).toBe(true)

    // External writer holding .cherry-clone.lock blocks new clone attempts cleanly without touching existing files.
    const externalTarget = path.join(reposRoot, 'acme', 'locked-by-peer')
    await mkdir(path.dirname(externalTarget), { recursive: true })
    const lockPath = getCloneLockPath(externalTarget)
    const lockHandle = await open(lockPath, 'wx')
    try {
      await lockHandle.writeFile(JSON.stringify({ pid: process.pid, token: 'peer-token' }), 'utf8')
      await lockHandle.close()
      await expect(
        cloneGitRepository(git, {
          url: 'https://github.com/acme/locked-by-peer.git',
          reposRoot
        })
      ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })
    } finally {
      await rm(lockPath, { force: true })
    }
  })

  it('rejects symlinked segments beneath reposRoot without writing or deleting outside reposRoot', async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'vcs-clone-symlink-'))
    tempDirs.push(tmp)
    const reposRoot = path.join(tmp, 'repos')
    const outsideDir = path.join(tmp, 'outside')
    await mkdir(reposRoot, { recursive: true })
    await mkdir(outsideDir, { recursive: true })
    await writeFile(path.join(outsideDir, 'keep.txt'), 'safe\n')
    await symlink(outsideDir, path.join(reposRoot, 'acme'))

    const git = makeGit()
    await expect(
      cloneGitRepository(git, {
        url: 'https://github.com/acme/secret.git',
        reposRoot
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.INVALID_ARGUMENT })
    expect(existsSync(path.join(outsideDir, 'keep.txt'))).toBe(true)
    expect(existsSync(path.join(outsideDir, 'secret'))).toBe(false)
  })

  it.each(
    [false, true].flatMap((suffixFirst) => [
      { suffixFirst, operation: 'preflight' },
      { suffixFirst, operation: 'clone' }
    ])
  )('rejects a .git suffix collision ($operation, suffix first=$suffixFirst)', async ({ suffixFirst, operation }) => {
    const firstRepo = await createBareRepo('vcs-clone-suffix-first-')
    const secondRepo = await createBareRepo('vcs-clone-suffix-second-')
    const plainUrl = 'https://git.example.com/team/warehouse'
    const suffixedUrl = `${plainUrl}.git`
    const git = makeGit({
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: `url.${firstRepo.bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: plainUrl,
      GIT_CONFIG_KEY_1: `url.${secondRepo.bare}.insteadOf`,
      GIT_CONFIG_VALUE_1: suffixedUrl
    })
    sh(secondRepo.bare, 'update-ref', 'refs/heads/main', 'refs/heads/feat/demo')
    const firstUrl = suffixFirst ? suffixedUrl : plainUrl
    const secondUrl = suffixFirst ? plainUrl : suffixedUrl
    const input = { url: firstUrl, reposRoot: firstRepo.reposRoot, branch: 'main' }
    const first = await cloneGitRepository(git, input)
    const before = {
      head: sh(first.path, 'rev-parse', 'HEAD'),
      config: await readFile(path.join(first.path, '.git', 'config'), 'utf8'),
      body: await readFile(path.join(first.path, 'hello.txt'), 'utf8')
    }
    expect(sh(secondRepo.bare, 'rev-parse', 'main')).not.toBe(sh(firstRepo.bare, 'rev-parse', 'main'))
    const collision = { ...input, url: secondUrl }
    const request = operation === 'preflight' ? preflightGitClone : cloneGitRepository
    await expect(request(git, collision)).rejects.toMatchObject({
      code: PluginErrorCode.CONFLICT,
      outcome: 'not-dispatched'
    })
    expect({
      head: sh(first.path, 'rev-parse', 'HEAD'),
      config: await readFile(path.join(first.path, '.git', 'config'), 'utf8'),
      body: await readFile(path.join(first.path, 'hello.txt'), 'utf8')
    }).toEqual(before)
    await expect(preflightGitClone(git, input)).resolves.toMatchObject({
      status: 'ready',
      path: first.path,
      reused: true
    })
    await expect(cloneGitRepository(git, input)).resolves.toEqual({ ...first, reused: true })
  })

  it('verifies checkout root, local origin, and requested branch before reusing an existing directory', async () => {
    const { bare, reposRoot } = await createBareRepo('vcs-clone-reuse-verify-')
    const git = makeGit({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: `url.${bare}.insteadOf`,
      GIT_CONFIG_VALUE_0: 'https://github.com/acme/branch-demo.git'
    })

    const cloned = await cloneGitRepository(git, {
      url: 'https://github.com/acme/branch-demo.git',
      branch: 'main',
      reposRoot
    })
    expect(cloned.reused).toBe(false)

    // Matching branch reuses cleanly, while requesting a different or detached branch rejects with CONFLICT.
    expect(
      await preflightGitClone(git, {
        url: 'https://github.com/acme/branch-demo.git',
        branch: 'main',
        reposRoot
      })
    ).toMatchObject({ status: 'ready', path: cloned.path, reused: true })

    await expect(
      preflightGitClone(git, {
        url: 'https://github.com/acme/branch-demo.git',
        branch: 'feat/demo',
        reposRoot
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })

    sh(cloned.path, 'checkout', '--detach')
    await expect(
      preflightGitClone(git, {
        url: 'https://github.com/acme/branch-demo.git',
        branch: 'main',
        reposRoot
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })

    // Pre-existing directory inside an enclosing Git repo with matching remote is NOT accepted as a checkout root.
    const enclosingOwner = path.join(reposRoot, 'nested-org')
    const nestedTarget = path.join(enclosingOwner, 'subrepo')
    await mkdir(nestedTarget, { recursive: true })
    sh(enclosingOwner, 'init', '-b', 'main')
    sh(enclosingOwner, 'remote', 'add', 'origin', 'https://github.com/nested-org/subrepo.git')
    await expect(
      preflightGitClone(git, {
        url: 'https://github.com/nested-org/subrepo.git',
        reposRoot
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })

    // Standalone checkout lacking a repository-local origin remote (only global config) is rejected.
    const globalOriginRepo = path.join(reposRoot, 'global-org', 'only-global')
    await mkdir(globalOriginRepo, { recursive: true })
    sh(globalOriginRepo, 'init', '-b', 'main')
    const gitWithGlobalOrigin = makeGit({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'remote.origin.url',
      GIT_CONFIG_VALUE_0: 'https://github.com/global-org/only-global.git'
    })
    await expect(
      preflightGitClone(gitWithGlobalOrigin, {
        url: 'https://github.com/global-org/only-global.git',
        reposRoot
      })
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })
  })
})
