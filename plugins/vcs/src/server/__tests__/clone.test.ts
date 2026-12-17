import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, afterEach, describe, expect, it } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { isValidGitBranchName, parseGitRemoteUrl } from '../../remoteUrl'
import { cloneGitRepository } from '../clone'
import { createGit } from '../git'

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
      canonicalKey: 'github.com/cherryhq/cherry-studio'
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
      canonicalKey: 'gitlab.example.com:2222/team/sub/app'
    })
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

    for (const bad of ['', '-v', 'a b', 'a..b', 'refs@{0}', 'foo.lock', 'foo/bar.lock/', '/lead', 'trail.']) {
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
})
