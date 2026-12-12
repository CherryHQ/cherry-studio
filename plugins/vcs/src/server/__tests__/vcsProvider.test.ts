import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

import type { VcsChangedFile, VcsProvider } from '../../contract'
import { createGit } from '../git'
import { createGitVcsProvider } from '../vcsProvider'

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t'
}
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
const shAllowFail = (cwd: string, ...args: string[]) => {
  try {
    execFileSync('git', args, { cwd, env, encoding: 'utf8' })
  } catch {
    // Conflicts and other expected non-zero exits.
  }
}
const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .split(/\r?\n/)[0]
  .trim()

const git = createGit({
  shellEnv: async () => env,
  findExecutable: async (name) => (name === 'git' ? gitPath : null)
})

const byPath = (files: readonly VcsChangedFile[]) => [...files].sort((a, b) => a.path.localeCompare(b.path))

function createMemoryStorage(): PluginStorageHandle {
  const entities = new Map<string, { value: unknown; revision: number; updatedAt: number }>()
  const entityKey = (entityType: string, entityId: string, namespace: string, key: string) =>
    `${entityType}\0${entityId}\0${namespace}\0${key}`
  return {
    kv: {
      get: async () => undefined,
      set: async () => ({ revision: 1 }),
      delete: async () => {},
      list: async () => []
    },
    entity: {
      get: async <T>(entityType: string, entityId: string, namespace: string, key: string) =>
        entities.get(entityKey(entityType, entityId, namespace, key)) as
          | { value: T; revision: number; updatedAt: number }
          | undefined,
      set: async <T>(entityType: string, entityId: string, namespace: string, key: string, value: T) => {
        const k = entityKey(entityType, entityId, namespace, key)
        const revision = (entities.get(k)?.revision ?? 0) + 1
        entities.set(k, { value, revision, updatedAt: Date.now() })
        return { revision }
      },
      delete: async (entityType, entityId, namespace, key) => {
        entities.delete(entityKey(entityType, entityId, namespace, key))
      },
      listByEntity: async () => [],
      listByEntities: async () => ({})
    },
    batch: async () => {}
  }
}

describe('createGitVcsProvider', () => {
  let tmp: string
  let repo: string
  let remote: string
  let provider: VcsProvider

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-provider-')))
    remote = path.join(tmp, 'origin.git')
    repo = path.join(tmp, 'repo')
    await mkdir(remote)
    await mkdir(repo)

    sh(remote, 'init', '--bare', '-b', 'main')
    sh(repo, 'init', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2\n')
    await writeFile(path.join(repo, 'b.txt'), 'b1\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'init')
    sh(repo, 'remote', 'add', 'origin', remote)
    sh(repo, 'push', '-u', 'origin', 'main')

    provider = createGitVcsProvider(git, { tempDir: path.join(tmp, 'tmp') })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('detects the repository and reports a clean tracking status', async () => {
    expect(await provider.detectRepository(tmp)).toBeNull()

    const repository = await provider.detectRepository(repo)
    expect(repository).toMatchObject({ root: repo, isLinkedWorktree: false })
    expect(repository?.remotes).toEqual([{ name: 'origin', url: remote }])

    const status = await provider.getStatus(repo)
    expect(status).toMatchObject({
      head: { kind: 'branch', name: 'main' },
      upstream: 'origin/main',
      ahead: 0,
      behind: 0,
      dirtyCount: 0,
      hasConflicts: false
    })
  })

  it('counts staged, unstaged, and untracked paths separately', async () => {
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2\na3\n')
    sh(repo, 'add', 'a.txt')
    await writeFile(path.join(repo, 'b.txt'), 'b1\nb2\n')
    await writeFile(path.join(repo, 'new.txt'), 'n1\n')

    expect(await provider.getStatus(repo)).toMatchObject({
      dirtyCount: 3,
      stagedCount: 1,
      unstagedCount: 1,
      untrackedCount: 1
    })
  })

  it('commits only what was staged and rejects an empty message', async () => {
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2\na3\n')
    await writeFile(path.join(repo, 'b.txt'), 'b1\nb2\n')
    await provider.stage(repo, ['a.txt'])

    await expect(provider.commit(repo, { message: '   ' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    const { sha } = await provider.commit(repo, { message: 'feat: update a' })
    expect(sha).toMatch(/^[0-9a-f]{40}$/)

    const [latest] = await provider.listCommits(repo, { limit: 1 })
    expect(latest).toMatchObject({ sha, subject: 'feat: update a', author: 't' })

    // b.txt was never staged, so it must stay uncommitted.
    expect(await provider.getStatus(repo)).toMatchObject({ dirtyCount: 1, stagedCount: 0, unstagedCount: 1 })
  })

  it('unstages paths and discards tracked, staged-new, and untracked changes', async () => {
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2\na3\n')
    await provider.stage(repo, ['a.txt'])
    await provider.unstage(repo, ['a.txt'])
    expect(await provider.getStatus(repo)).toMatchObject({ stagedCount: 0, unstagedCount: 1 })

    await provider.discard(repo, ['a.txt'])
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('a1\na2\n')

    await writeFile(path.join(repo, 'added.txt'), 'x\n')
    await provider.stage(repo, ['added.txt'])
    await provider.discard(repo, ['added.txt'])
    expect(await provider.getStatus(repo)).toMatchObject({ dirtyCount: 0 })

    await writeFile(path.join(repo, 'untracked.txt'), 'y\n')
    await provider.discard(repo, ['untracked.txt'])
    expect(await provider.getStatus(repo)).toMatchObject({ dirtyCount: 0 })
  })

  it('summarizes staged, unstaged, and working scopes with per-file stats', async () => {
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2\na3\n')
    await provider.stage(repo, ['a.txt'])
    await writeFile(path.join(repo, 'b.txt'), 'b1\nb2\n')
    await writeFile(path.join(repo, 'new.txt'), 'n1\nn2\n')

    expect(await provider.getDiffSummary(repo, { kind: 'staged' })).toEqual([
      { path: 'a.txt', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false }
    ])
    expect(byPath(await provider.getDiffSummary(repo, { kind: 'unstaged' }))).toEqual([
      { path: 'b.txt', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false },
      { path: 'new.txt', previousPath: null, kind: 'untracked', additions: 2, deletions: 0, binary: false }
    ])
    expect(byPath(await provider.getDiffSummary(repo, { kind: 'working' })).map((file) => file.path)).toEqual([
      'a.txt',
      'b.txt',
      'new.txt'
    ])
  })

  it('reports renames with their original path and diffs a single file', async () => {
    sh(repo, 'mv', 'b.txt', 'c.txt')

    expect(await provider.getDiffSummary(repo, { kind: 'staged' })).toEqual([
      { path: 'c.txt', previousPath: 'b.txt', kind: 'renamed', additions: 0, deletions: 0, binary: false }
    ])

    const diff = await provider.getFileDiff(repo, { kind: 'staged' }, 'c.txt')
    expect(diff).toMatchObject({
      path: 'c.txt',
      previousPath: 'b.txt',
      kind: 'renamed',
      binary: false,
      truncated: false
    })
    expect(diff.patch).toContain('rename from b.txt')

    const { sha } = await provider.commit(repo, { message: 'refactor: rename b to c' })
    expect(await provider.getDiffSummary(repo, { kind: 'commit', sha })).toEqual([
      { path: 'c.txt', previousPath: 'b.txt', kind: 'renamed', additions: 0, deletions: 0, binary: false }
    ])
  })

  it('diffs an untracked file only in scopes that include untracked paths', async () => {
    await writeFile(path.join(repo, 'new.txt'), 'n1\n')

    const diff = await provider.getFileDiff(repo, { kind: 'unstaged' }, 'new.txt')
    expect(diff).toMatchObject({ kind: 'untracked', binary: false, truncated: false })
    expect(diff.patch).toContain('+n1')

    await expect(provider.getFileDiff(repo, { kind: 'staged' }, 'new.txt')).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })
  })

  it('diffs against the merge base with the target branch', async () => {
    sh(repo, 'checkout', '-b', 'feat/target')
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2\na3\n')
    sh(repo, 'commit', '-am', 'feat: extend a')
    sh(repo, 'checkout', 'main')
    await writeFile(path.join(repo, 'b.txt'), 'b1\nb2\n')
    sh(repo, 'commit', '-am', 'main: extend b')
    sh(repo, 'checkout', 'feat/target')

    expect(await provider.getDiffSummary(repo, { kind: 'target', targetBranch: 'main' })).toEqual([
      { path: 'a.txt', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false }
    ])
  })

  it('lists branches, resolves the target branch, and checks out a new branch', async () => {
    expect(await provider.resolveTargetBranch(repo)).toBe('main')

    await provider.checkoutBranch(repo, { branch: 'feat/new', create: true })
    const branches = await provider.listBranches(repo)
    expect(
      branches
        .filter((branch) => branch.kind === 'local')
        .map((branch) => branch.name)
        .sort()
    ).toEqual(['feat/new', 'main'])
    expect(branches.find((branch) => branch.name === 'feat/new')).toMatchObject({
      isCurrent: true,
      isDefault: false
    })
    expect(branches.find((branch) => branch.name === 'main')).toMatchObject({ isCurrent: false, isDefault: true })

    await expect(provider.checkoutBranch(repo, { branch: '-x', create: true })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
  })

  it('pushes a new branch with upstream, then fetches and pulls a peer commit', async () => {
    await provider.checkoutBranch(repo, { branch: 'feat/push', create: true })
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2\na3\n')
    await provider.stage(repo, [])
    await provider.commit(repo, { message: 'feat: extend a' })
    await provider.push(repo, { setUpstream: true, branch: 'feat/push' })

    expect(await provider.getStatus(repo)).toMatchObject({ upstream: 'origin/feat/push', ahead: 0, behind: 0 })

    const peer = path.join(tmp, 'peer')
    sh(tmp, 'clone', remote, peer)
    sh(peer, 'checkout', 'feat/push')
    await writeFile(path.join(peer, 'peer.txt'), 'p\n')
    sh(peer, 'add', '.')
    sh(peer, 'commit', '-m', 'peer commit')
    sh(peer, 'push')

    await provider.fetch(repo)
    expect(await provider.getStatus(repo)).toMatchObject({ behind: 1 })

    await provider.pull(repo)
    expect(await readFile(path.join(repo, 'peer.txt'), 'utf8')).toBe('p\n')
  })

  it('lists conflicted paths with their base, ours, and theirs blobs', async () => {
    const peer = path.join(tmp, 'peer')
    sh(tmp, 'clone', remote, peer)
    await writeFile(path.join(repo, 'a.txt'), 'repo\n')
    sh(repo, 'commit', '-am', 'repo change')
    await writeFile(path.join(peer, 'a.txt'), 'peer\n')
    sh(peer, 'commit', '-am', 'peer change')
    sh(peer, 'push')

    sh(repo, 'fetch', 'origin')
    shAllowFail(repo, 'merge', 'origin/main')

    const conflicts = await provider.listConflicts(repo)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0].path).toBe('a.txt')
    expect(conflicts[0].base).toMatch(/^[0-9a-f]{40}$/)
    expect(conflicts[0].ours).toMatch(/^[0-9a-f]{40}$/)
    expect(conflicts[0].theirs).toMatch(/^[0-9a-f]{40}$/)
    expect((await provider.getStatus(repo)).hasConflicts).toBe(true)
  })

  it('creates, lists, and removes linked worktrees', async () => {
    const target = path.join(tmp, 'wt')
    const created = await provider.worktree.create(repo, { branch: 'feat/wt', path: target, createBranch: true })
    expect(created).toMatchObject({ path: target, isMain: false, head: { kind: 'branch', name: 'feat/wt' } })

    const all = await provider.worktree.list(repo)
    expect(all).toHaveLength(2)
    expect(all[0]).toMatchObject({ path: repo, isMain: true })

    await provider.worktree.remove(repo, target)
    expect(await provider.worktree.list(repo)).toHaveLength(1)
  })

  it('captures tree snapshots without touching the real index and diffs them as a turn', async () => {
    const before = await provider.captureTreeSnapshot(repo, { maxFiles: 100, timeoutMs: 30_000 })
    expect(before.headOid).toMatch(/^[0-9a-f]{40}$/)

    await writeFile(path.join(repo, 'turn.txt'), 't1\n')
    const after = await provider.captureTreeSnapshot(repo, { maxFiles: 100, timeoutMs: 30_000 })
    expect(after.treeOid).not.toBe(before.treeOid)

    expect(
      await provider.getDiffSummary(repo, {
        kind: 'turn',
        assistantMessageId: 'm1',
        beforeTreeOid: before.treeOid,
        afterTreeOid: after.treeOid
      })
    ).toEqual([{ path: 'turn.txt', previousPath: null, kind: 'added', additions: 1, deletions: 0, binary: false }])

    // The snapshot wrote to a throwaway index, so the real one must still be clean.
    expect(await provider.getStatus(repo)).toMatchObject({ dirtyCount: 1, stagedCount: 0, untrackedCount: 1 })

    await expect(provider.captureTreeSnapshot(repo, { maxFiles: 0, timeoutMs: 30_000 })).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED'
    })
  })

  it('rejects option-like diff revisions and truncates oversized untracked patches', async () => {
    await expect(provider.getDiffSummary(repo, { kind: 'target', targetBranch: '--ext-diff' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
    await expect(provider.getFileDiff(repo, { kind: 'commit', sha: '--format=evil' }, 'a.txt')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
    await expect(
      provider.getDiffSummary(repo, {
        kind: 'turn',
        assistantMessageId: 'm1',
        beforeTreeOid: 'not-a-hex-oid',
        afterTreeOid: 'abcdef1'
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    // Large untracked file (> 512 KiB) returns a truncated patch cleanly
    await writeFile(path.join(repo, 'huge.txt'), `${'x'.repeat(600 * 1024)}\n`)
    const diff = await provider.getFileDiff(repo, { kind: 'working' }, 'huge.txt')
    expect(diff).toMatchObject({ path: 'huge.txt', kind: 'untracked', binary: false, truncated: true })
    expect(diff.patch.length).toBeLessThanOrEqual(512 * 1024)
  })

  it('validates createWorktree refs and matches canonical paths across symlinks', async () => {
    await expect(
      provider.worktree.create(repo, { branch: '--orphan', path: path.join(tmp, 'bad-wt'), createBranch: true })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    const symlinkParent = path.join(tmp, 'link-dir')
    await symlink(tmp, symlinkParent)
    const viaSymlink = path.join(symlinkParent, 'wt-via-link')
    const created = await provider.worktree.create(repo, {
      branch: 'feat/wt-link',
      path: viaSymlink,
      createBranch: true
    })
    expect(created.head).toEqual({ kind: 'branch', name: 'feat/wt-link' })
    await provider.worktree.remove(repo, created.path)
  })

  it('skips untracked files on unstage and handles unstage/discard before the first commit', async () => {
    // Unstaging an untracked file alongside committing a tracked edit must succeed cleanly
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2\na3\n')
    await writeFile(path.join(repo, 'untracked.txt'), 'draft\n')
    await provider.unstage(repo, ['untracked.txt'])
    await provider.stage(repo, ['a.txt'])
    const { sha } = await provider.commit(repo, { message: 'feat: commit tracked only', paths: ['a.txt'] })
    expect(sh(repo, 'show', '--name-only', '--format=', sha).split('\n')).toEqual(['a.txt'])
    expect(await provider.getStatus(repo)).toMatchObject({ dirtyCount: 1, untrackedCount: 1 })

    // Before first commit (unborn HEAD): unstage and discard staged additions (including re-edited AM files)
    const unborn = path.join(tmp, 'unborn')
    await mkdir(unborn)
    sh(unborn, 'init', '-b', 'main')
    await writeFile(path.join(unborn, 'first.txt'), 'v1\n')
    await provider.stage(unborn, ['first.txt'])
    await writeFile(path.join(unborn, 'first.txt'), 'v2\n')
    await provider.unstage(unborn, ['first.txt', 'never-staged.txt'])
    expect(await provider.getStatus(unborn)).toMatchObject({
      dirtyCount: 1,
      stagedCount: 0,
      untrackedCount: 1
    })

    await writeFile(path.join(unborn, 'discard-me.txt'), 'bye\n')
    await provider.stage(unborn, ['discard-me.txt'])
    await provider.discard(unborn, ['discard-me.txt'])
    expect(await provider.getStatus(unborn)).toMatchObject({ dirtyCount: 1, stagedCount: 0, untrackedCount: 1 })
    expect(sh(unborn, 'ls-files')).toBe('')
  })

  it('unstages both sides of a rename, excludes it from selective commit, and restores on discard', async () => {
    sh(repo, 'mv', 'a.txt', 'renamed-a.txt')
    await writeFile(path.join(repo, 'c.txt'), 'c1\n')

    await provider.unstage(repo, ['renamed-a.txt', 'a.txt'])
    expect(await provider.getStatus(repo)).toMatchObject({ stagedCount: 0 })
    await provider.stage(repo, ['c.txt'])
    const { sha } = await provider.commit(repo, { message: 'feat: add c only', paths: ['c.txt'] })

    expect(sh(repo, 'show', '--name-only', '--format=', sha).split('\n')).toEqual(['c.txt'])
    expect(sh(repo, 'cat-file', '-p', `${sha}:a.txt`)).toBe('a1\na2')

    // Re-stage rename and discard it: original file is restored and renamed target is removed
    await provider.stage(repo, ['renamed-a.txt', 'a.txt'])
    await provider.discard(repo, ['renamed-a.txt'])
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('a1\na2\n')
    await expect(readFile(path.join(repo, 'renamed-a.txt'), 'utf8')).rejects.toThrow()
    expect(await provider.getStatus(repo)).toMatchObject({ dirtyCount: 0 })
  })

  it('does not leak hidden staged edits when committing selected paths', async () => {
    await writeFile(path.join(repo, 'hidden.ts'), 'staged-only\n')
    await writeFile(path.join(repo, 'other.ts'), 'o1\n')
    await provider.stage(repo, ['hidden.ts', 'other.ts'])
    await provider.commit(repo, { message: 'chore: add ts files' })

    // Stage an edit to hidden.ts, then restore its working copy to HEAD (invisible in working diff)
    await writeFile(path.join(repo, 'hidden.ts'), 'hidden-staged-edit\n')
    await provider.stage(repo, ['hidden.ts'])
    await writeFile(path.join(repo, 'hidden.ts'), 'staged-only\n')

    await writeFile(path.join(repo, 'other.ts'), 'o2\n')
    await provider.stage(repo, ['other.ts'])
    const { sha } = await provider.commit(repo, { message: 'fix: update other', paths: ['other.ts'] })

    expect(sh(repo, 'show', '--name-only', '--format=', sha).split('\n')).toEqual(['other.ts'])
    expect(sh(repo, 'show', `${sha}:hidden.ts`)).toBe('staged-only')
    // Hidden staged edit remains intact in the index
    expect(sh(repo, 'show', ':hidden.ts')).toBe('hidden-staged-edit')
  })

  it('shows working copy content in working diff before the first commit when a staged file is edited', async () => {
    const unborn = path.join(tmp, 'unborn-diff')
    await mkdir(unborn)
    sh(unborn, 'init', '-b', 'main')

    await writeFile(path.join(unborn, 'draft.ts'), 'staged-line\n')
    await provider.stage(unborn, ['draft.ts'])
    await writeFile(path.join(unborn, 'draft.ts'), 'newer-working-line\n')

    const workingSummary = await provider.getDiffSummary(unborn, { kind: 'working' })
    expect(workingSummary).toEqual([
      { path: 'draft.ts', previousPath: null, kind: 'added', additions: 1, deletions: 0, binary: false }
    ])

    const workingDiff = await provider.getFileDiff(unborn, { kind: 'working' }, 'draft.ts')
    expect(workingDiff.patch).toContain('+newer-working-line')
    expect(workingDiff.patch).not.toContain('+staged-line')

    const stagedDiff = await provider.getFileDiff(unborn, { kind: 'staged' }, 'draft.ts')
    expect(stagedDiff.patch).toContain('+staged-line')
    expect(stagedDiff.patch).not.toContain('+newer-working-line')
  })

  it('inspects the resolved git executable and reports missing executables cleanly', async () => {
    const installedStatus = await git.getEnvironmentStatus()
    expect(installedStatus.installed).toBe(true)
    expect(installedStatus.binaryPath).toBe(gitPath)
    expect(installedStatus.version).toMatch(/^\d+\.\d+/)

    const missingGit = createGit({
      shellEnv: async () => env,
      findExecutable: async () => null
    })
    expect(await missingGit.getEnvironmentStatus()).toEqual({
      installed: false,
      reason: 'not_found',
      binaryPath: null,
      version: null
    })
  })

  it('persists session-scoped targetBranch overrides, shares across worktrees, validates refs, and falls back when deleted', async () => {
    sh(repo, 'checkout', '-b', 'release')
    sh(repo, 'checkout', 'main')
    const linkedWt = path.join(tmp, 'linked-wt')
    sh(repo, 'worktree', 'add', '-b', 'feat/wt', linkedWt, 'main')

    const commonDir = await realpath(path.join(repo, '.git'))
    const normalizedCommonDir = process.platform === 'win32' ? commonDir.toLowerCase() : commonDir
    const expectedRepoKey = createHash('sha256').update(normalizedCommonDir).digest('hex').slice(0, 16)

    const storage = createMemoryStorage()
    await storage.entity.set('session', 'sess-a', 'worktree', expectedRepoKey, { existingField: 1 })

    const p1 = createGitVcsProvider(git, { tempDir: path.join(tmp, 'tmp-1'), storage })
    expect(await p1.setSessionTargetBranch(repo, 'sess-a', 'release')).toBe('release')

    const saved = await storage.entity.get<Record<string, unknown>>('session', 'sess-a', 'worktree', expectedRepoKey)
    expect(saved?.value).toEqual({ existingField: 1, targetBranch: 'release' })

    // Reload via a second provider instance and from a linked worktree sharing commonDir.
    const p2 = createGitVcsProvider(git, { tempDir: path.join(tmp, 'tmp-2'), storage })
    expect(await p2.resolveTargetBranch(repo, { sessionId: 'sess-a' })).toBe('release')
    expect(await p2.resolveTargetBranch(linkedWt, { sessionId: 'sess-a' })).toBe('release')

    // Session isolation and omitted sessionId still resolve the repository default.
    expect(await p2.resolveTargetBranch(repo, { sessionId: 'sess-b' })).toBe('main')
    expect(await p2.resolveTargetBranch(repo)).toBe('main')

    // Invalid inputs are rejected.
    await expect(p1.setSessionTargetBranch(repo, '   ', 'main')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
    await expect(p1.setSessionTargetBranch(repo, 'sess-a', '-upload-pack=evil')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
    await expect(p1.setSessionTargetBranch(repo, 'sess-a', 'bad branch')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
    await expect(p1.setSessionTargetBranch(repo, 'sess-a', 'bad\nbranch')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
    await expect(p1.setSessionTargetBranch(repo, 'sess-a', 'does-not-exist')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })

    // Corrupted stored targetBranch is ignored cleanly.
    await storage.entity.set('session', 'sess-bad', 'worktree', expectedRepoKey, { targetBranch: '-bad' })
    expect(await p2.resolveTargetBranch(repo, { sessionId: 'sess-bad' })).toBe('main')

    // Deleting the persisted target branch falls back cleanly to repo default.
    sh(repo, 'branch', '-D', 'release')
    expect(await p2.resolveTargetBranch(repo, { sessionId: 'sess-a' })).toBe('main')
  })
})
