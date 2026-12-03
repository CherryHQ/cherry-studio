import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { copyWorktreeIncludes, gitCli } from '../index'

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function initCommittedRepo(dir: string): Promise<void> {
  await gitCli.exec(['init', '-b', 'main'], { cwd: dir })
  await gitCli.exec(['config', 'user.name', 'Cherry Test'], { cwd: dir })
  await gitCli.exec(['config', 'user.email', 'test@cherry-ai.test'], { cwd: dir })
  await writeFile(path.join(dir, '.gitignore'), '.env\n*.secret\nignored-dir/\n')
  await writeFile(path.join(dir, 'tracked.txt'), 'original\n')
  await gitCli.exec(['add', '.gitignore', 'tracked.txt'], { cwd: dir })
  await gitCli.exec(['commit', '-m', 'init'], { cwd: dir })
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('copyWorktreeIncludes', () => {
  it('copies git-ignored .worktreeinclude matches while ignoring non-ignored files and never overwriting tracked files', async () => {
    const root = await createTempDir('cherry-wt-inc-')
    const repo = path.join(root, 'repo')
    const worktree = path.join(root, 'wt')
    await mkdir(repo, { recursive: true })
    await initCommittedRepo(repo)

    await writeFile(path.join(repo, '.worktreeinclude'), '.env\nignored-dir/**\n*.secret\nuntracked.txt\ntracked.txt\n')
    await writeFile(path.join(repo, '.env'), 'API_KEY=123\n')
    await mkdir(path.join(repo, 'ignored-dir/nested'), { recursive: true })
    await writeFile(path.join(repo, 'ignored-dir/nested/config.json'), '{"ok":true}\n')
    await writeFile(path.join(repo, 'untracked.txt'), 'not gitignored\n')

    await gitCli.exec(['worktree', 'add', '-b', 'feat/inc', worktree, 'main'], { cwd: repo })

    const res = await copyWorktreeIncludes({ repoRoot: repo, worktreePath: worktree })

    expect(res.copiedCount).toBe(2)
    expect(res.truncated).toBe(false)
    expect(await readFile(path.join(worktree, '.env'), 'utf8')).toBe('API_KEY=123\n')
    expect(await readFile(path.join(worktree, 'ignored-dir/nested/config.json'), 'utf8')).toBe('{"ok":true}\n')
    expect(await readFile(path.join(worktree, 'tracked.txt'), 'utf8')).toBe('original\n')
    await expect(readFile(path.join(worktree, 'untracked.txt'), 'utf8')).rejects.toThrow()
  })

  it('skips symlinks pointing outside the repository root', async () => {
    const root = await createTempDir('cherry-wt-sym-')
    const repo = path.join(root, 'repo')
    const worktree = path.join(root, 'wt')
    const outsideSecret = path.join(root, 'outside.secret')
    await mkdir(repo, { recursive: true })
    await initCommittedRepo(repo)

    await writeFile(outsideSecret, 'TOP_SECRET\n')
    await writeFile(path.join(repo, '.worktreeinclude'), '*.secret\n.env\n')
    await writeFile(path.join(repo, '.env'), 'SAFE=1\n')
    await symlink(outsideSecret, path.join(repo, 'leak.secret'))

    await gitCli.exec(['worktree', 'add', '-b', 'feat/sym', worktree, 'main'], { cwd: repo })

    const res = await copyWorktreeIncludes({ repoRoot: repo, worktreePath: worktree })

    expect(res.copiedCount).toBe(1)
    expect(res.skippedCount).toBeGreaterThanOrEqual(1)
    expect(res.warnings.some((w) => w.includes('escaping repository'))).toBe(true)
    await expect(readFile(path.join(worktree, 'leak.secret'), 'utf8')).rejects.toThrow()
  })

  it('enforces maxFiles and maxBytes caps', async () => {
    const root = await createTempDir('cherry-wt-cap-')
    const repo = path.join(root, 'repo')
    const worktree = path.join(root, 'wt')
    await mkdir(repo, { recursive: true })
    await initCommittedRepo(repo)

    await writeFile(path.join(repo, '.worktreeinclude'), 'ignored-dir/**\n')
    await mkdir(path.join(repo, 'ignored-dir'), { recursive: true })
    await writeFile(path.join(repo, 'ignored-dir/a.txt'), 'a'.repeat(50))
    await writeFile(path.join(repo, 'ignored-dir/b.txt'), 'b'.repeat(50))
    await writeFile(path.join(repo, 'ignored-dir/c.txt'), 'c'.repeat(50))

    await gitCli.exec(['worktree', 'add', '-b', 'feat/cap', worktree, 'main'], { cwd: repo })

    const fileCapped = await copyWorktreeIncludes({ repoRoot: repo, worktreePath: worktree, maxFiles: 2 })
    expect(fileCapped.copiedCount).toBe(2)
    expect(fileCapped.truncated).toBe(true)
    expect(fileCapped.truncatedReason).toBe('max_files')

    const worktree2 = path.join(root, 'wt2')
    await gitCli.exec(['worktree', 'add', '-b', 'feat/cap2', worktree2, 'main'], { cwd: repo })

    const byteCapped = await copyWorktreeIncludes({ repoRoot: repo, worktreePath: worktree2, maxBytes: 75 })
    expect(byteCapped.copiedCount).toBe(1)
    expect(byteCapped.truncated).toBe(true)
    expect(byteCapped.truncatedReason).toBe('max_bytes')
  })
})
