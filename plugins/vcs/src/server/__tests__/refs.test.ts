import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createGit } from '../git'
import { getWorkspaceCurrentBranch, listGitRefs } from '../refs'

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t'
}
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
const shWithEnv = (cwd: string, extraEnv: Record<string, string>, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8' }).trim()
const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .split(/\r?\n/)[0]
  .trim()

const git = createGit({
  shellEnv: async () => env,
  findExecutable: async (name) => (name === 'git' ? gitPath : null)
})

describe('listGitRefs and getWorkspaceCurrentBranch', () => {
  let tmp: string
  let repo: string
  let remote: string

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-refs-')))
    remote = path.join(tmp, 'origin.git')
    repo = path.join(tmp, 'repo')
    await mkdir(remote)
    await mkdir(repo)

    sh(remote, 'init', '--bare', '-b', 'main')
    sh(repo, 'init', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'a')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'init')
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')

    sh(repo, 'checkout', '-b', 'origin-only')
    await writeFile(path.join(repo, 'b.txt'), 'b')
    sh(repo, 'add', '.')
    shWithEnv(
      repo,
      { GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z', GIT_AUTHOR_DATE: '2030-01-01T00:00:00Z' },
      'commit',
      '-m',
      'remote branch'
    )
    sh(repo, 'push', 'origin', 'origin-only')
    sh(repo, 'checkout', 'main')
    sh(repo, 'branch', '-D', 'origin-only')
    sh(repo, 'remote', 'set-head', 'origin', 'main')

    sh(repo, 'branch', 'feat/worktree-a')
    sh(repo, 'worktree', 'add', path.join(tmp, 'wt-a'), 'feat/worktree-a')
    sh(repo, 'checkout', '-b', 'feat/current')
  })

  afterEach(() => rm(tmp, { recursive: true, force: true }))

  it('lists local and remote refs without symbolic HEAD, flagging current, default, worktree, and remote', async () => {
    const res = await listGitRefs(git, repo)

    expect(res.currentBranch).toBe('feat/current')
    expect(res.items.some((item) => item.ref.endsWith('/HEAD'))).toBe(false)
    expect(res.items).toEqual([
      {
        ref: 'feat/current',
        name: 'feat/current',
        kind: 'local',
        isCurrent: true,
        isDefault: false,
        isWorktree: false
      },
      {
        ref: 'main',
        name: 'main',
        kind: 'local',
        isCurrent: false,
        isDefault: true,
        isWorktree: false
      },
      {
        ref: 'feat/worktree-a',
        name: 'feat/worktree-a',
        kind: 'local',
        isCurrent: false,
        isDefault: false,
        isWorktree: true
      },
      {
        ref: 'origin/origin-only',
        name: 'origin/origin-only',
        kind: 'remote',
        isCurrent: false,
        isDefault: false,
        isWorktree: false
      },
      {
        ref: 'origin/main',
        name: 'origin/main',
        kind: 'remote',
        isCurrent: false,
        isDefault: false,
        isWorktree: false
      }
    ])
    expect(res.totalCount).toBe(res.items.length)
  })

  it('filters refs case-insensitively and reports totalCount when truncated by limit', async () => {
    const filtered = await listGitRefs(git, repo, { query: 'ORIGIN' })
    expect(filtered.items.map((item) => item.ref)).toEqual(['origin/origin-only', 'origin/main'])
    expect(filtered.totalCount).toBe(2)

    const limited = await listGitRefs(git, repo, { limit: 2 })
    expect(limited.items).toHaveLength(2)
    expect(limited.totalCount).toBe(5)
  })

  it('returns empty refs and null branch outside a git repository', async () => {
    const nonGit = path.join(tmp, 'plain')
    await mkdir(nonGit)

    expect(await listGitRefs(git, nonGit)).toEqual({ items: [], totalCount: 0, currentBranch: null })
    expect(await getWorkspaceCurrentBranch(git, nonGit)).toEqual({ branch: null })
    expect(await getWorkspaceCurrentBranch(git, repo)).toEqual({ branch: 'feat/current' })
  })
})
