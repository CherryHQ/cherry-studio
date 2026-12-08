import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createGit } from '../git'
import { getWorkspaceCurrentBranch, inspectBranchSwitch, listGitRefs, switchBranch } from '../refs'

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

  it('inspects dirty working trees and linked worktrees before switching', async () => {
    expect(await inspectBranchSwitch(git, repo, 'main', 'local')).toEqual({
      dirtyCount: 0,
      checkedOutInWorktree: false,
      targetBranchName: 'main'
    })

    expect(await inspectBranchSwitch(git, repo, 'feat/worktree-a', 'local')).toEqual({
      dirtyCount: 0,
      checkedOutInWorktree: true,
      targetBranchName: 'feat/worktree-a'
    })

    await writeFile(path.join(repo, 'untracked.txt'), 'draft')
    expect(await inspectBranchSwitch(git, repo, 'origin/origin-only', 'remote')).toEqual({
      dirtyCount: 1,
      checkedOutInWorktree: false,
      targetBranchName: 'origin-only'
    })
  })

  it('switches clean/remote branches, stashes dirty work on request, and never force-overwrites conflicts', async () => {
    expect(await switchBranch(git, repo, 'main', 'local', 'normal')).toEqual({ branch: 'main', stashed: false })
    expect(await switchBranch(git, repo, 'origin/origin-only', 'remote', 'normal')).toEqual({
      branch: 'origin-only',
      stashed: false
    })
    expect(await switchBranch(git, repo, 'main', 'local', 'normal')).toEqual({ branch: 'main', stashed: false })

    // Untracked file colliding with file added on target branch: non-forced carry fails cleanly without overwriting
    await writeFile(path.join(repo, 'b.txt'), 'local-uncommitted')
    await expect(switchBranch(git, repo, 'origin-only', 'local', 'normal')).rejects.toThrow()
    expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(await readFile(path.join(repo, 'b.txt'), 'utf8')).toBe('local-uncommitted')

    // Stash strategy safely stashes changes (including untracked) and switches cleanly
    expect(await switchBranch(git, repo, 'origin-only', 'local', 'stash')).toEqual({
      branch: 'origin-only',
      stashed: true
    })
    expect(sh(repo, 'stash', 'list')).toContain('Cherry Studio: switch to origin-only')
  })

  it('rejects option-like or nonexistent refs and preserves pre-existing stash on failure', async () => {
    for (const badRef of ['--force', '-f', 'main..origin/main', 'has space', '']) {
      await expect(switchBranch(git, repo, badRef, 'local', 'normal')).rejects.toThrow(/Invalid Git ref/)
    }
    await expect(switchBranch(git, repo, 'does-not-exist', 'local', 'normal')).rejects.toThrow(/Local branch not found/)
    await expect(switchBranch(git, repo, 'origin/does-not-exist', 'remote', 'normal')).rejects.toThrow(
      /Remote branch not found/
    )

    // Create a pre-existing stash, plus an ignored colliding file and dirty tracked file
    await writeFile(path.join(repo, 'a.txt'), 'preexisting-stash')
    sh(repo, 'stash', 'push', '-m', 'preexisting')
    const preexistingOid = sh(repo, 'rev-parse', '--verify', 'refs/stash')

    await writeFile(path.join(repo, '.gitignore'), 'b.txt\n')
    sh(repo, 'add', '.gitignore')
    sh(repo, 'commit', '-m', 'ignore b.txt')
    await writeFile(path.join(repo, 'b.txt'), 'ignored-colliding-file')
    await writeFile(path.join(repo, 'a.txt'), 'dirty-before-failed-switch')

    // Switch fails on ignored file collision; only the temporary stash is popped, keeping pre-existing stash intact
    await expect(switchBranch(git, repo, 'origin-only', 'local', 'stash')).rejects.toThrow()
    expect(sh(repo, 'rev-parse', '--verify', 'refs/stash')).toBe(preexistingOid)
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('dirty-before-failed-switch')
  })

  it('rejects switching when current branch ignores a file that target branch tracks and preserves local file', async () => {
    sh(repo, 'checkout', '-b', 'tracks-env')
    await writeFile(path.join(repo, '.env'), 'SECRET=from-target\n')
    sh(repo, 'add', '.env')
    sh(repo, 'commit', '-m', 'track .env')

    sh(repo, 'checkout', 'main')
    await writeFile(path.join(repo, '.gitignore'), '.env\n')
    sh(repo, 'add', '.gitignore')
    sh(repo, 'commit', '-m', 'ignore .env')
    await writeFile(path.join(repo, '.env'), 'LOCAL_SECRET=keep-me\n')

    await expect(switchBranch(git, repo, 'tracks-env', 'local', 'normal')).rejects.toThrow()
    expect(sh(repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main')
    expect(await readFile(path.join(repo, '.env'), 'utf8')).toBe('LOCAL_SECRET=keep-me\n')
  })
})
