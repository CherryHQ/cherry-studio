import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { probeGitRepo } from '../index'

const tempDirs: string[] = []

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cherry-git-probe-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('probeGitRepo', () => {
  it('returns { isRepo: false } for non-git directories, missing paths, and blank inputs', async () => {
    const plainDir = await createTempDir()

    expect(await probeGitRepo('')).toEqual({ isRepo: false })
    expect(await probeGitRepo('   ')).toEqual({ isRepo: false })
    expect(await probeGitRepo(path.join(plainDir, 'missing-folder'))).toEqual({ isRepo: false })
    expect(await probeGitRepo(plainDir)).toEqual({ isRepo: false })
  })

  it('detects a main repository from root, nested subdirectory, or a file inside it', async () => {
    const repoRoot = await createTempDir()
    const dotGit = path.join(repoRoot, '.git')
    const nestedDir = path.join(repoRoot, 'packages', 'app', 'src')
    const nestedFile = path.join(nestedDir, 'index.ts')

    await mkdir(dotGit)
    await mkdir(nestedDir, { recursive: true })
    await writeFile(nestedFile, 'export const ok = true\n', 'utf8')

    const expected = {
      isRepo: true,
      kind: 'main',
      rootDir: repoRoot,
      dotGitPath: dotGit,
      gitDir: dotGit
    } as const

    expect(await probeGitRepo(repoRoot)).toEqual(expected)
    expect(await probeGitRepo(nestedDir)).toEqual(expected)
    expect(await probeGitRepo(nestedFile)).toEqual(expected)
  })

  it('detects a linked worktree from a .git file with relative or absolute gitdir', async () => {
    const baseDir = await createTempDir()
    const relativeWt = path.join(baseDir, 'wt-relative')
    const nestedRelative = path.join(relativeWt, 'src')
    await mkdir(nestedRelative, { recursive: true })
    await writeFile(path.join(relativeWt, '.git'), 'gitdir: ../.bare/worktrees/feat-a\n', 'utf8')

    expect(await probeGitRepo(nestedRelative)).toEqual({
      isRepo: true,
      kind: 'worktree',
      rootDir: relativeWt,
      dotGitPath: path.join(relativeWt, '.git'),
      gitDir: path.resolve(relativeWt, '../.bare/worktrees/feat-a')
    })

    const absoluteWt = path.join(baseDir, 'wt-absolute')
    const absoluteTarget = path.join(baseDir, 'git-admin', 'worktrees', 'feat-b')
    await mkdir(absoluteWt, { recursive: true })
    await writeFile(path.join(absoluteWt, '.git'), `gitdir: ${absoluteTarget}\r\n`, 'utf8')

    expect(await probeGitRepo(absoluteWt)).toEqual({
      isRepo: true,
      kind: 'worktree',
      rootDir: absoluteWt,
      dotGitPath: path.join(absoluteWt, '.git'),
      gitDir: absoluteTarget
    })
  })

  it('treats a malformed .git file as not a repository instead of walking further up', async () => {
    const outerRepo = await createTempDir()
    await mkdir(path.join(outerRepo, '.git'))

    const brokenChild = path.join(outerRepo, 'broken-child')
    await mkdir(brokenChild)
    await writeFile(path.join(brokenChild, '.git'), 'not-a-valid-gitdir-pointer\n', 'utf8')

    expect(await probeGitRepo(brokenChild)).toEqual({ isRepo: false })
  })
})
