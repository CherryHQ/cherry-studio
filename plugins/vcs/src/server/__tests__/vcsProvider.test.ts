import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

import type { VcsChangedFile, VcsProvider } from '../../contract'
import { executeAction, reviewRevision } from '../actions'
import { createGit } from '../git'
import { createGitVcsProvider } from '../vcsProvider'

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
    expect(await p1.setSessionTargetBranch(repo, 'sess-a', 'release')).toMatchObject({ ref: 'release' })

    const saved = await storage.entity.get<Record<string, unknown>>('session', 'sess-a', 'worktree', expectedRepoKey)
    expect(saved?.value).toEqual({ existingField: 1, targetBranch: 'release' })

    // Reload via a second provider instance and from a linked worktree sharing commonDir.
    const p2 = createGitVcsProvider(git, { tempDir: path.join(tmp, 'tmp-2'), storage })
    expect(await p2.resolveTargetBranch(repo, { sessionId: 'sess-a' })).toMatchObject({ ref: 'release' })
    expect(await p2.resolveTargetBranch(linkedWt, { sessionId: 'sess-a' })).toMatchObject({ ref: 'release' })

    // Session isolation and omitted sessionId still resolve the repository remote default.
    expect(await p2.resolveTargetBranch(repo, { sessionId: 'sess-b' })).toMatchObject({
      ref: 'refs/remotes/origin/main',
      branchName: 'main',
      kind: 'remote',
      source: 'default'
    })
    expect(await p2.resolveTargetBranch(repo)).toMatchObject({
      ref: 'refs/remotes/origin/main',
      branchName: 'main',
      kind: 'remote',
      source: 'default'
    })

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
    expect(await p2.resolveTargetBranch(repo, { sessionId: 'sess-bad' })).toMatchObject({
      ref: 'refs/remotes/origin/main',
      source: 'default'
    })

    // Deleting the persisted target branch falls back cleanly to repo default.
    sh(repo, 'branch', '-D', 'release')
    expect(await p2.resolveTargetBranch(repo, { sessionId: 'sess-a' })).toMatchObject({
      ref: 'refs/remotes/origin/main',
      source: 'default'
    })
  })
  it('detects the repository and reports a clean tracking status', async () => {
    expect(await provider.detectRepository(tmp)).toBeNull()

    const repository = await provider.detectRepository(repo)
    expect(repository).toMatchObject({ root: repo, isLinkedWorktree: false })
    expect(repository?.remotes).toEqual([{ name: 'origin', url: remote }])

    // When `insteadOf` rewrites remote URLs, preserve the raw repo-local configuredUrl as well.
    sh(repo, 'remote', 'add', 'mirror', 'ssh://git@mirror.example.com/acme/demo.git')
    const mirrorGit = createGit({
      shellEnv: async () => ({
        ...env,
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${remote}.insteadOf`,
        GIT_CONFIG_VALUE_0: 'ssh://git@mirror.example.com/acme/demo.git'
      }),
      findExecutable: async (name) => (name === 'git' ? gitPath : null)
    })
    const mirrorProvider = createGitVcsProvider(mirrorGit, { tempDir: path.join(tmp, 'tmp-mirror') })
    const mirroredRepo = await mirrorProvider.detectRepository(repo)
    expect(mirroredRepo?.remotes).toEqual([
      { name: 'origin', url: remote },
      { name: 'mirror', url: remote, configuredUrl: 'ssh://git@mirror.example.com/acme/demo.git' }
    ])
    sh(repo, 'remote', 'remove', 'mirror')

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

  it('resolves a remote-only default branch without selecting a shadowing tag', async () => {
    sh(repo, 'update-ref', 'refs/remotes/origin/release', 'HEAD')
    sh(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release')
    sh(repo, 'checkout', '-b', 'feature', 'origin/release')
    expect((await provider.getStatus(repo)).pushTarget).toBeNull()
    await writeFile(path.join(repo, 'feature.txt'), 'feature')
    sh(repo, 'add', 'feature.txt')
    sh(repo, 'commit', '-m', 'feature')
    sh(repo, 'tag', 'origin/release')
    const target = await provider.resolveTargetBranch(repo)
    expect(target).toEqual({
      ref: 'refs/remotes/origin/release',
      branchName: 'release',
      kind: 'remote',
      remoteName: 'origin',
      source: 'default'
    })
    const files = await provider.getDiffSummary(repo, { kind: 'target', targetBranch: target!.ref })
    expect(files.map((file) => file.path)).toEqual(['feature.txt'])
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

    expect(await provider.getDiffSummary(repo, { kind: 'staged' })).toMatchObject([
      { path: 'a.txt', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false }
    ])
    expect(byPath(await provider.getDiffSummary(repo, { kind: 'unstaged' }))).toMatchObject([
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

    expect(await provider.getDiffSummary(repo, { kind: 'staged' })).toMatchObject([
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
    expect(await provider.getDiffSummary(repo, { kind: 'commit', sha })).toMatchObject([
      { path: 'c.txt', previousPath: 'b.txt', kind: 'renamed', additions: 0, deletions: 0, binary: false }
    ])
  })

  it('shows what a merge brought into the current branch in both the summary and file patch', async () => {
    sh(repo, 'checkout', '-b', 'feature')
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2\na3\n')
    sh(repo, 'commit', '-am', 'extend a')
    sh(repo, 'checkout', 'main')
    await writeFile(path.join(repo, 'b.txt'), 'b1\nb2\n')
    sh(repo, 'commit', '-am', 'extend b')
    sh(repo, 'merge', '--no-ff', 'feature', '-m', 'merge feature')

    const [merge] = await provider.listCommits(repo, { limit: 1 })
    const scope = { kind: 'commit', sha: merge.sha } as const
    expect(await provider.getDiffSummary(repo, scope)).toMatchObject([
      { path: 'a.txt', kind: 'modified', additions: 1, deletions: 0 }
    ])
    expect((await provider.getFileDiff(repo, scope, 'a.txt')).patch).toContain('+a3')
  })

  it('keeps patch lines parseable with forced Git color for tracked, recreated and untracked files', async () => {
    sh(repo, 'config', 'color.diff', 'always')
    sh(repo, 'rm', '--cached', 'b.txt')

    for (const file of ['a.txt', 'b.txt', 'new.txt']) {
      await writeFile(path.join(repo, file), 'revised\n')
      const { patch } = await provider.getFileDiff(repo, { kind: 'working' }, file)
      expect.soft(patch, file).toContain('\n+revised\n')
    }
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

    expect(await provider.getDiffSummary(repo, { kind: 'target', targetBranch: 'main' })).toMatchObject([
      { path: 'a.txt', previousPath: null, kind: 'modified', additions: 1, deletions: 0, binary: false }
    ])
  })

  it('produces content-sensitive contentDigest that changes even when line counts stay equal, supports hint-based getFileDiff, and classifies ignored paths', async () => {
    await writeFile(path.join(repo, '.gitignore'), '.context/\n*.tmp\n')
    await writeFile(path.join(repo, 'a.txt'), 'a1\nalpha\n')
    const [first] = (await provider.getDiffSummary(repo, { kind: 'working' })).filter((f) => f.path === 'a.txt')
    expect(first?.contentDigest).toBeTruthy()

    await writeFile(path.join(repo, 'a.txt'), 'a1\nbeta1\n')
    const [second] = (await provider.getDiffSummary(repo, { kind: 'working' })).filter((f) => f.path === 'a.txt')
    expect(second?.additions).toBe(first?.additions)
    expect(second?.deletions).toBe(first?.deletions)
    expect(second?.contentDigest).toBeTruthy()
    expect(second?.contentDigest).not.toBe(first?.contentDigest)

    const hintDiff = await provider.getFileDiff(repo, { kind: 'working' }, 'a.txt', {
      hint: { kind: 'modified', previousPath: null }
    })
    expect(hintDiff.patch).toContain('+beta1')

    const ignored = await provider.checkIgnored?.(repo, ['.context/cherry-electron-dev/step2.mjs', 'a.txt', 'foo.tmp'])
    expect(ignored).toEqual(['.context/cherry-electron-dev/step2.mjs', 'foo.tmp'])
  })

  it('lists branches, resolves the target branch, and checks out a new branch', async () => {
    expect(await provider.resolveTargetBranch(repo)).toMatchObject({
      ref: 'refs/remotes/origin/main',
      branchName: 'main',
      kind: 'remote',
      source: 'default'
    })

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

  it('resolves the exact branch name when a tag shares the branch name', async () => {
    sh(repo, 'checkout', '-b', 'release')
    sh(repo, 'push', '-u', 'origin', 'release')
    sh(repo, 'tag', 'release')

    const status = await provider.getStatus(repo)
    expect(status.head).toEqual({ kind: 'branch', name: 'release' })
    expect(status.pushTarget).toEqual({ remote: 'origin', branch: 'release' })

    const branches = await provider.listBranches(repo)
    expect(branches.find((branch) => branch.isCurrent)?.name).toBe('release')

    sh(repo, 'checkout', '-b', 'heads/release')
    expect((await provider.getStatus(repo)).head).toEqual({ kind: 'branch', name: 'heads/release' })

    const standalone = path.join(tmp, 'standalone-tag-collision')
    await mkdir(standalone)
    sh(standalone, 'init', '-b', 'release')
    await writeFile(path.join(standalone, 'file.txt'), 'init\n')
    sh(standalone, 'add', '.')
    sh(standalone, 'commit', '-m', 'init')
    sh(standalone, 'tag', 'release')
    expect(await provider.resolveTargetBranch(standalone)).toMatchObject({
      ref: 'refs/heads/release',
      branchName: 'release',
      kind: 'local',
      source: 'default'
    })
  })

  it('resolves the default target branch when a tag shares the origin tracking ref name', async () => {
    sh(repo, 'remote', 'set-head', 'origin', 'main')
    sh(repo, 'tag', 'origin/main')

    expect(await provider.resolveTargetBranch(repo)).toEqual({
      ref: 'refs/remotes/origin/main',
      branchName: 'main',
      kind: 'remote',
      remoteName: 'origin',
      source: 'default'
    })
  })

  it('reports the upstream when a tag shares the origin tracking ref name', async () => {
    sh(repo, 'remote', 'set-head', 'origin', 'main')
    sh(repo, 'tag', 'origin/main')

    expect((await provider.getStatus(repo)).upstream).toBe('origin/main')
  })

  function setupUnpublishedTopic() {
    const fork = path.join(tmp, 'fork.git')
    sh(tmp, 'init', '--bare', '-b', 'main', fork)
    sh(repo, 'remote', 'add', 'fork', fork)
    sh(repo, 'checkout', '--no-track', '-b', 'topic')
    return fork
  }

  it.each(['remote.pushDefault', 'branch.topic.pushRemote'])(
    'publishes a new branch to %s instead of origin',
    async (key) => {
      const fork = setupUnpublishedTopic()
      sh(repo, 'config', 'remote.pushDefault', 'origin')
      sh(repo, 'config', key, 'fork')

      await provider.push(repo, { branch: 'topic', setUpstream: true })

      expect(sh(remote, 'branch', '--list', 'topic')).toBe('')
      expect(sh(fork, 'rev-parse', 'refs/heads/topic')).toBe(sh(repo, 'rev-parse', 'HEAD'))
      expect(sh(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('fork/topic')
    }
  )

  it.each(['configured', 'explicit'])('rejects the %s local publish target without falling back', async (source) => {
    const fork = setupUnpublishedTopic()
    sh(repo, 'config', 'remote.pushDefault', 'fork')
    if (source === 'configured') sh(repo, 'config', 'branch.topic.pushRemote', '.')

    await expect(
      provider.push(repo, { branch: 'topic', setUpstream: true, remote: source === 'explicit' ? '.' : undefined })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', data: { reason: 'local_publish_target' } })

    expect(sh(repo, 'for-each-ref', '--format=%(upstream)', 'refs/heads/topic')).toBe('')
    expect(sh(remote, 'branch', '--list', 'topic')).toBe('')
    expect(sh(fork, 'branch', '--list', 'topic')).toBe('')
  })

  it('publishes to the only remote when it is not named origin', async () => {
    sh(repo, 'remote', 'rename', 'origin', 'team')
    sh(repo, 'checkout', '--no-track', '-b', 'topic')
    await provider.push(repo, { branch: 'topic', setUpstream: true })
    expect(sh(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('team/topic')
  })

  it('publishes the branch and sets its upstream when a tag shares its name', async () => {
    sh(repo, 'tag', 'release')
    sh(repo, 'checkout', '--no-track', '-b', 'release')
    await writeFile(path.join(repo, 'a.txt'), 'release\n')
    await provider.stage(repo, [])
    await provider.commit(repo, { message: 'prepare release' })

    await provider.push(repo, { branch: 'release', setUpstream: true })

    expect(sh(remote, 'rev-parse', 'refs/heads/release')).toBe(sh(repo, 'rev-parse', 'HEAD'))
    expect(sh(remote, 'tag', '--list', 'release')).toBe('')
    expect(sh(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/release')
  })

  it('honors the configured push destination when publishing without an explicit destination', async () => {
    sh(repo, 'checkout', '--no-track', '-b', 'topic')
    sh(repo, 'config', 'remote.origin.push', 'refs/heads/topic:refs/heads/published')

    await provider.push(repo, { branch: 'topic', setUpstream: true })

    expect(sh(remote, 'branch', '--list', 'topic')).toBe('')
    expect(sh(remote, 'rev-parse', 'refs/heads/published')).toBe(sh(repo, 'rev-parse', 'HEAD'))
    expect(sh(repo, 'rev-parse', '--abbrev-ref', '@{upstream}')).toBe('origin/published')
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
    ).toMatchObject([
      { path: 'turn.txt', previousPath: null, kind: 'added', additions: 1, deletions: 0, binary: false }
    ])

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

  it('caps patches by UTF-8 byte length without splitting multibyte characters', async () => {
    await writeFile(path.join(repo, 'multibyte.txt'), `${'😀'.repeat(300 * 1024)}\n`)
    const diff = await provider.getFileDiff(repo, { kind: 'working' }, 'multibyte.txt')
    expect(diff).toMatchObject({ path: 'multibyte.txt', kind: 'untracked', binary: false, truncated: true })
    expect(Buffer.byteLength(diff.patch, 'utf8')).toBeLessThanOrEqual(512 * 1024)
    expect(diff.patch.isWellFormed()).toBe(true)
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

  it('commits one large literal selection without including unrelated staged files', async () => {
    const dir = process.platform === 'win32' ? 'd'.repeat(88) + '/' : ('d'.repeat(180) + '/').repeat(4)
    await mkdir(path.join(repo, dir), { recursive: true })
    const files = Array.from(
      { length: process.platform === 'win32' ? 360 : 1600 },
      (_, i) => dir + 'file #' + i + '.md'
    )
    for (const name of files) await writeFile(path.join(repo, name), 'changed\n')
    await writeFile(path.join(repo, 'b.txt'), 'keep outside\n')
    sh(repo, 'add', 'b.txt')
    const { sha } = await provider.commit(repo, { message: 'select long paths', paths: files })
    const actual = execFileSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', sha], {
      cwd: repo,
      encoding: 'utf8',
      env,
      maxBuffer: 4 * 1024 * 1024
    })
      .split('\0')
      .filter(Boolean)
    expect(actual.sort()).toEqual(files.sort())
    expect(sh(repo, 'diff', '--cached', '--name-only')).toEqual('b.txt')
    expect(sh(repo, 'rev-parse', 'HEAD^')).toEqual(sh(repo, 'rev-parse', 'origin/main'))
  }, 60000)

  it('rejects an embedded path separator before adding either untracked file', async () => {
    for (const name of ['x', 'y']) await writeFile(path.join(repo, name), name)
    await expect(provider.commit(repo, { message: 'invalid selection', paths: ['x\0y'] })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    })
    expect(sh(repo, 'status', '--porcelain')).toBe('?? x\n?? y')
  })

  it('reports Git rejection even when the process exits before consuming the path list', async () => {
    await expect(git.run(['add', '--invalid-flag'], { cwd: repo, input: 'x\0'.repeat(600000) })).rejects.toMatchObject({
      exitCode: 129
    })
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
    expect(workingSummary).toMatchObject([
      { path: 'draft.ts', previousPath: null, kind: 'added', additions: 1, deletions: 0, binary: false }
    ])

    const workingDiff = await provider.getFileDiff(unborn, { kind: 'working' }, 'draft.ts')
    expect(workingDiff.patch).toContain('+newer-working-line')
    expect(workingDiff.patch).not.toContain('+staged-line')

    const stagedDiff = await provider.getFileDiff(unborn, { kind: 'staged' }, 'draft.ts')
    expect(stagedDiff.patch).toContain('+staged-line')
    expect(stagedDiff.patch).not.toContain('+newer-working-line')
  })

  it('reconciles paths that were rm --cached and recreated or restored identically', async () => {
    sh(repo, 'rm', '--cached', 'a.txt', 'b.txt')
    await writeFile(path.join(repo, 'a.txt'), 'a1\nrecreated\n')
    await writeFile(path.join(repo, 'b.txt'), 'b1\n')

    const workingSummary = await provider.getDiffSummary(repo, { kind: 'working' })
    expect(workingSummary).toMatchObject([
      { path: 'a.txt', previousPath: null, kind: 'modified', additions: 1, deletions: 1, binary: false }
    ])

    const workingDiff = await provider.getFileDiff(repo, { kind: 'working' }, 'a.txt')
    expect(workingDiff).toMatchObject({ path: 'a.txt', kind: 'modified', binary: false, truncated: false })
    expect(workingDiff.patch).toContain('-a2')
    expect(workingDiff.patch).toContain('+recreated')

    await expect(provider.getFileDiff(repo, { kind: 'working' }, 'b.txt')).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })
    expect(await provider.getDiffSummary(repo, { kind: 'staged' })).toHaveLength(2)
    expect(byPath(await provider.getDiffSummary(repo, { kind: 'unstaged' })).map((item) => item.path)).toEqual([
      'a.txt',
      'b.txt'
    ])
  })

  it('rejects partial directory-to-file replacement with a localized conflict without modifying the index', async () => {
    await mkdir(path.join(repo, 'docs'))
    await writeFile(path.join(repo, 'docs', 'guide'), 'original')
    sh(repo, 'add', 'docs')
    sh(repo, 'commit', '-m', 'add guide')
    await rename(path.join(repo, 'docs'), path.join(tmp, 'saved-docs'))
    await writeFile(path.join(repo, 'docs'), 'replacement')
    await expect(provider.commit(repo, { message: 'replace', paths: ['docs'] })).rejects.toMatchObject({
      code: 'CONFLICT',
      data: { labelKey: 'changes.commit.replacement_conflict' }
    })
    expect(sh(repo, 'diff', '--cached', '--name-only')).toBe('')
  })

  it('rejects partial file-to-directory replacement with a localized conflict without modifying the index', async () => {
    const head = sh(repo, 'rev-parse', 'HEAD')
    await rm(path.join(repo, 'a.txt'))
    const replacement = path.join(repo, 'a.txt', 'guide', 'child')
    await mkdir(path.dirname(replacement), { recursive: true })
    await writeFile(replacement, 'replacement')
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(provider.commit(repo, { message: 'replace', paths: ['a.txt/guide/child'] })).rejects.toMatchObject({
        code: 'CONFLICT',
        data: { labelKey: 'changes.commit.replacement_conflict' }
      })
      expect(sh(repo, 'diff', '--cached', '--name-only')).toBe('')
      expect(sh(repo, 'rev-parse', 'HEAD')).toBe(head)
      expect(sh(remote, 'rev-parse', 'main')).toBe(head)
    }
  })

  it.each([
    { child: 'child', staged: false, actionId: 'commit-push' as const },
    { child: 'guide/sub/child', staged: false, actionId: 'commit-push' as const },
    { child: 'guide/sub/child', staged: true, actionId: 'commit' as const },
    { child: 'guide/sub/child', staged: true, actionId: 'commit-push' as const }
  ])('commits a.txt/$child replacement (staged=$staged) via $actionId cleanly', async ({ child, staged, actionId }) => {
    await rm(path.join(repo, 'a.txt'))
    const replacement = path.join(repo, 'a.txt', child)
    await mkdir(path.dirname(replacement), { recursive: true })
    await writeFile(replacement, 'replacement\n')
    if (staged) await provider.stage(repo, ['a.txt', `a.txt/${child}`])

    const files = await provider.getDiffSummary(repo, { kind: 'working' })
    const revision = reviewRevision(repo, await provider.getStatus(repo), files)
    const result = await executeAction(
      provider,
      { workspacePath: repo, actionId, target: 'main', message: 'replace file', revision },
      new AbortController().signal
    )
    expect(result.kind).toBe('success')
    expect(sh(repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual([`a.txt/${child}`, 'b.txt'])
    expect(sh(repo, 'status', '--porcelain')).toBe('')
    if (actionId === 'commit-push') expect(sh(remote, 'rev-parse', 'main')).toBe(sh(repo, 'rev-parse', 'HEAD'))
  })

  it.each([
    { staged: false, actionId: 'commit' as const },
    { staged: false, actionId: 'commit-push' as const },
    { staged: true, actionId: 'commit-push' as const }
  ])(
    'commits docs/guide -> docs directory-to-file replacement (staged=$staged) via $actionId cleanly',
    async ({ staged, actionId }) => {
      await mkdir(path.join(repo, 'docs'))
      await writeFile(path.join(repo, 'docs', 'guide'), 'original\n')
      sh(repo, 'add', 'docs')
      sh(repo, 'commit', '-m', 'add guide')
      await rename(path.join(repo, 'docs'), path.join(tmp, 'saved-docs'))
      await writeFile(path.join(repo, 'docs'), 'replacement\n')
      if (staged) await provider.stage(repo, ['docs/guide', 'docs'])

      const files = await provider.getDiffSummary(repo, { kind: 'working' })
      const revision = reviewRevision(repo, await provider.getStatus(repo), files)
      const result = await executeAction(
        provider,
        { workspacePath: repo, actionId, target: 'main', message: 'replace dir', revision },
        new AbortController().signal
      )
      expect(result.kind).toBe('success')
      expect(sh(repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(['a.txt', 'b.txt', 'docs'])
      expect(sh(repo, 'status', '--porcelain')).toBe('')
      if (actionId === 'commit-push') expect(sh(remote, 'rev-parse', 'main')).toBe(sh(repo, 'rev-parse', 'HEAD'))
    }
  )

  it('commits only selected replacement paths while preserving unrelated staged and untracked files', async () => {
    await writeFile(path.join(repo, 'b.txt'), 'staged-b\n')
    await rm(path.join(repo, 'a.txt'))
    await mkdir(path.join(repo, 'a.txt'))
    await writeFile(path.join(repo, 'a.txt', 'one'), 'one\n')
    await writeFile(path.join(repo, 'a.txt', 'two'), 'two\n')
    await provider.stage(repo, ['b.txt', 'a.txt/two'])

    const { sha } = await provider.commit(repo, {
      message: 'replace partial',
      paths: ['a.txt', 'a.txt/one']
    })
    expect(sh(repo, 'ls-tree', '-r', '--name-only', sha).split('\n')).toEqual(['a.txt/one', 'b.txt'])
    expect(sh(repo, 'show', `${sha}:b.txt`)).toBe('b1')
    expect(sh(repo, 'diff', '--cached', '--name-status').split('\n')).toEqual(['A\ta.txt/two', 'M\tb.txt'])
  })

  it('preserves the real index when a replacement commit fails during git commit', async () => {
    const head = sh(repo, 'rev-parse', 'HEAD')
    await rm(path.join(repo, 'a.txt'))
    await mkdir(path.join(repo, 'a.txt'))
    await writeFile(path.join(repo, 'a.txt', 'child'), 'child\n')
    const hook = path.join(repo, '.git', 'hooks', 'pre-commit')
    await mkdir(path.dirname(hook), { recursive: true })
    await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 })

    await expect(provider.commit(repo, { message: 'replace file', paths: ['a.txt', 'a.txt/child'] })).rejects.toThrow()
    expect(sh(repo, 'diff', '--cached', '--name-only')).toBe('')
    expect(sh(repo, 'rev-parse', 'HEAD')).toBe(head)
  })

  it.each(['commit', 'commit-push'])(
    'includes the unstaged source deletion and other staged files in a reviewed rename on %s',
    async (actionId) => {
      await rename(path.join(repo, 'a.txt'), path.join(repo, 'renamed a.txt'))
      await writeFile(path.join(repo, 'b.txt'), 'staged separately\n')
      await provider.stage(repo, ['renamed a.txt', 'b.txt'])
      const files = await provider.getDiffSummary(repo, { kind: 'working' })
      expect(files).toContainEqual(
        expect.objectContaining({ kind: 'renamed', previousPath: 'a.txt', path: 'renamed a.txt' })
      )
      const result = await executeAction(
        provider,
        {
          workspacePath: repo,
          actionId,
          target: 'main',
          message: 'move a',
          revision: reviewRevision(repo, await provider.getStatus(repo), files)
        },
        new AbortController().signal
      )
      expect(result.kind).toBe('success')
      expect(sh(repo, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).toEqual(['b.txt', 'renamed a.txt'])
      expect(sh(repo, 'show', 'HEAD:renamed a.txt')).toBe('a1\na2')
      expect(sh(repo, 'show', 'HEAD:b.txt')).toBe('staged separately')
      expect(sh(repo, 'status', '--porcelain')).toBe('')
      if (actionId === 'commit-push') expect(sh(remote, 'rev-parse', 'main')).toBe(sh(repo, 'rev-parse', 'HEAD'))
    }
  )

  it('does not include the new contents of a separately recreated rename source', async () => {
    sh(repo, 'mv', 'a.txt', 'moved.txt')
    await writeFile(path.join(repo, 'a.txt'), 'not selected\n')
    await provider.commit(repo, { message: 'move only', paths: ['moved.txt'] })
    expect(sh(repo, 'show', 'HEAD:moved.txt')).toBe('a1\na2')
    expect(sh(repo, 'show', 'HEAD:a.txt')).toBe('a1\na2')
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('not selected\n')
  })

  it('allows stage and selective commit for already-staged renames and deletions', async () => {
    sh(repo, 'mv', 'a.txt', 'moved-a.txt')
    sh(repo, 'rm', 'b.txt')

    await provider.stage(repo, ['moved-a.txt', 'a.txt', 'b.txt'])
    const { sha } = await provider.commit(repo, {
      message: 'refactor: commit staged rename and deletion',
      paths: ['moved-a.txt', 'a.txt', 'b.txt']
    })

    expect(sh(repo, 'show', '--name-only', '--format=', sha).split('\n').sort()).toEqual(['b.txt', 'moved-a.txt'])
    expect(await provider.getStatus(repo)).toMatchObject({ dirtyCount: 0 })
  })

  it('rejects discard and commit on unresolved merge conflicts without wiping stages', async () => {
    sh(repo, 'checkout', '-b', 'side')
    await writeFile(path.join(repo, 'a.txt'), 'side-change\n')
    sh(repo, 'add', 'a.txt')
    sh(repo, 'commit', '-m', 'side change')

    sh(repo, 'checkout', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'main-change\n')
    sh(repo, 'add', 'a.txt')
    sh(repo, 'commit', '-m', 'main change')

    shAllowFail(repo, 'merge', 'side')
    expect((await provider.getStatus(repo)).hasConflicts).toBe(true)

    await expect(provider.discard(repo, ['a.txt'])).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(
      provider.commit(repo, { message: 'selective conflict commit', paths: ['a.txt'] })
    ).rejects.toMatchObject({
      code: 'CONFLICT'
    })
    await expect(provider.commit(repo, { message: 'full conflict commit' })).rejects.toMatchObject({
      code: 'CONFLICT'
    })

    expect(await provider.listConflicts(repo)).toHaveLength(1)
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toContain('<<<<<<<')
    expect(sh(repo, 'rev-parse', '--verify', 'MERGE_HEAD')).toMatch(/^[0-9a-f]{40}$/)
  })

  it('commits worktree content for selected paths while preserving unrelated staged changes and supports unborn selective commit', async () => {
    await writeFile(path.join(repo, 'x.ts'), 'v1\n')
    await writeFile(path.join(repo, 'y.ts'), 'y1\n')
    await provider.stage(repo, ['x.ts', 'y.ts'])
    await provider.commit(repo, { message: 'chore: add x and y' })

    await writeFile(path.join(repo, 'x.ts'), 'v2-staged\n')
    await writeFile(path.join(repo, 'y.ts'), 'y2-staged\n')
    await provider.stage(repo, ['x.ts', 'y.ts'])
    await writeFile(path.join(repo, 'x.ts'), 'v3-worktree\n')

    const { sha } = await provider.commit(repo, { message: 'fix: commit worktree x', paths: ['x.ts'] })
    expect(sh(repo, 'show', '--name-only', '--format=', sha).split('\n')).toEqual(['x.ts'])
    expect(sh(repo, 'show', `${sha}:x.ts`)).toBe('v3-worktree')
    expect(sh(repo, 'diff', '--cached', '--name-only')).toBe('y.ts')
    expect(sh(repo, 'show', ':x.ts')).toBe('v3-worktree')

    const unborn = path.join(tmp, 'unborn-selective')
    await mkdir(unborn)
    sh(unborn, 'init', '-b', 'main')
    await writeFile(path.join(unborn, 'x.ts'), 'first-x\n')
    await writeFile(path.join(unborn, 'y.ts'), 'untracked-y\n')

    const first = await provider.commit(unborn, { message: 'feat: initial x only', paths: ['x.ts'] })
    expect(sh(unborn, 'show', '--name-only', '--format=', first.sha).split('\n')).toEqual(['x.ts'])
    expect(await provider.getStatus(unborn)).toMatchObject({ dirtyCount: 1, untrackedCount: 1 })
  })

  it('returns the full patch when getFileDiff is invoked with full: true', async () => {
    await writeFile(path.join(repo, 'large.txt'), `${'x'.repeat(600 * 1024)}\n`)

    const defaultDiff = await provider.getFileDiff(repo, { kind: 'working' }, 'large.txt')
    expect(defaultDiff.truncated).toBe(true)
    expect(defaultDiff.patch.length).toBe(512 * 1024)

    const fullDiff = await provider.getFileDiff(repo, { kind: 'working' }, 'large.txt', { full: true })
    expect(fullDiff.truncated).toBe(false)
    expect(fullDiff.patch.length).toBeGreaterThan(512 * 1024)
  })

  it('resolves pushTarget and pushDefaultRemote for triangular pushRemote, pushDefault, upstream, and non-remote tracking', async () => {
    const forkRemote = path.join(tmp, 'fork.git')
    await mkdir(forkRemote)
    sh(forkRemote, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'fork', forkRemote)

    // 1. Default-base tracking (`origin/main` from `feat/derived`) with default `push.default=simple` -> pushTarget: null
    sh(repo, 'checkout', '-b', 'feat/derived', 'origin/main')
    const derivedSimple = await provider.getStatus(repo)
    expect(derivedSimple.upstream).toBe('origin/main')
    expect(derivedSimple.pushTarget).toBeNull()
    expect(derivedSimple.pushDefaultRemote).toBeNull()

    // With `push.default=upstream`, upstream tracking resolves to `{ remote: 'origin', branch: 'main' }`
    sh(repo, 'config', 'push.default', 'upstream')
    const derivedUpstream = await provider.getStatus(repo)
    expect(derivedUpstream.pushTarget).toEqual({
      remote: 'origin',
      branch: 'main'
    })

    // With `push.default=current`, pushes to same-named branch `feat/derived` on `origin`
    sh(repo, 'config', 'push.default', 'current')
    const derivedCurrent = await provider.getStatus(repo)
    expect(derivedCurrent.pushTarget).toEqual({
      remote: 'origin',
      branch: 'feat/derived'
    })
    sh(repo, 'config', '--unset', 'push.default')

    // 2. `remote.pushDefault = fork` overrides upstream for pushTarget & exposes pushDefaultRemote
    sh(repo, 'config', 'remote.pushDefault', 'fork')
    const withPushDefault = await provider.getStatus(repo)
    expect(withPushDefault.pushDefaultRemote).toBe('fork')
    expect(withPushDefault.pushTarget).toEqual({
      remote: 'fork',
      branch: 'feat/derived'
    })

    // 3. `branch.<name>.pushRemote` overrides `remote.pushDefault`
    const mirrorRemote = path.join(tmp, 'mirror.git')
    await mkdir(mirrorRemote)
    sh(mirrorRemote, 'init', '--bare', '-b', 'main')
    sh(repo, 'remote', 'add', 'mirror', mirrorRemote)
    sh(repo, 'config', 'branch.feat/derived.pushRemote', 'mirror')
    const withBranchPushRemote = await provider.getStatus(repo)
    expect(withBranchPushRemote.pushTarget).toEqual({
      remote: 'mirror',
      branch: 'feat/derived'
    })

    // 4. Push to explicit remote + remoteBranch without `setUpstream` leaves `upstream` intact
    await writeFile(path.join(repo, 'tri.txt'), 'triangular push\n')
    await provider.stage(repo, ['tri.txt'])
    await provider.commit(repo, { message: 'feat: triangular commit' })
    await provider.push(repo, {
      remote: 'fork',
      branch: 'feat/derived',
      remoteBranch: 'feat/custom-dest'
    })
    expect(sh(forkRemote, 'rev-parse', '--verify', 'refs/heads/feat/custom-dest')).toMatch(/^[0-9a-f]{40}$/)
    expect((await provider.getStatus(repo)).upstream).toBe('origin/main')

    // 5. Local branch tracking (`remote = .`) must not invent a `.` remote pushTarget
    sh(repo, 'config', '--unset', 'branch.feat/derived.pushRemote')
    sh(repo, 'config', '--unset', 'remote.pushDefault')
    sh(repo, 'checkout', '-b', 'local-trk', '--track', 'main')
    const localTracking = await provider.getStatus(repo)
    expect(localTracking.upstream).toBe('main')
    expect(localTracking.pushTarget).toBeNull()
  })

  it('keeps text diffs mentioning binary patch markers non-binary while still classifying real binary patches', async () => {
    const existingText = await readFile(path.join(repo, 'a.txt'), 'utf8')
    await writeFile(
      path.join(repo, 'a.txt'),
      `${existingText}const marker = 'GIT binary patch'\nGIT binary patch\nBinary files a/a.txt and b/a.txt differ\n`
    )
    await writeFile(path.join(repo, 'notes.txt'), 'mentions GIT binary patch\n')
    await writeFile(path.join(repo, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]))

    const untrackedBinary = await provider.getFileDiff(repo, { kind: 'working' }, 'bin.dat')
    expect(untrackedBinary).toEqual({
      path: 'bin.dat',
      previousPath: null,
      kind: 'untracked',
      binary: true,
      patch: '',
      truncated: false
    })

    sh(repo, 'add', 'bin.dat')
    sh(repo, 'commit', '-m', 'add binary fixture')
    await writeFile(path.join(repo, 'bin.dat'), Buffer.from([0x00, 0x03, 0x04, 0xfe]))

    const summary = await provider.getDiffSummary(repo, { kind: 'working' })
    expect(summary.find((entry) => entry.path === 'a.txt')?.binary).toBe(false)
    expect(summary.find((entry) => entry.path === 'notes.txt')?.binary).toBe(false)
    expect(summary.find((entry) => entry.path === 'bin.dat')?.binary).toBe(true)

    const textDiff = await provider.getFileDiff(repo, { kind: 'working' }, 'a.txt')
    expect(textDiff).toMatchObject({ path: 'a.txt', kind: 'modified', binary: false, truncated: false })
    expect(textDiff.patch).toContain("+const marker = 'GIT binary patch'")
    expect(textDiff.patch).toContain('+GIT binary patch')

    const untrackedTextDiff = await provider.getFileDiff(repo, { kind: 'working' }, 'notes.txt')
    expect(untrackedTextDiff).toMatchObject({ path: 'notes.txt', kind: 'untracked', binary: false, truncated: false })
    expect(untrackedTextDiff.patch).toContain('+mentions GIT binary patch')

    const trackedBinary = await provider.getFileDiff(repo, { kind: 'working' }, 'bin.dat')
    expect(trackedBinary).toEqual({
      path: 'bin.dat',
      previousPath: null,
      kind: 'modified',
      binary: true,
      patch: '',
      truncated: false
    })

    // Also verify real `GIT binary patch` headers (emitted with `--binary`) remain classified as binary.
    const binaryPatchGit: typeof git = {
      ...git,
      run: (args, opts) => {
        const patchIdx = args.indexOf('--patch')
        const nextArgs =
          patchIdx >= 0 ? [...args.slice(0, patchIdx + 1), '--binary', ...args.slice(patchIdx + 1)] : args
        return git.run(nextArgs, opts)
      }
    }
    const binaryPatchProvider = createGitVcsProvider(binaryPatchGit, { tempDir: path.join(tmp, 'tmp-bin') })
    expect(await binaryPatchProvider.getFileDiff(repo, { kind: 'working' }, 'bin.dat')).toEqual({
      path: 'bin.dat',
      previousPath: null,
      kind: 'modified',
      binary: true,
      patch: '',
      truncated: false
    })
    const binaryModeTextDiff = await binaryPatchProvider.getFileDiff(repo, { kind: 'working' }, 'a.txt')
    expect(binaryModeTextDiff.binary).toBe(false)
    expect(binaryModeTextDiff.patch).toContain('+GIT binary patch')
  })

  it('reconciles git rm --cached plus worktree edits as a modification even with a modified hint', async () => {
    sh(repo, 'rm', '--cached', 'a.txt')
    await writeFile(path.join(repo, 'a.txt'), 'a1\na2-edited\n')

    const summary = await provider.getDiffSummary(repo, { kind: 'working' })
    const entry = summary.find((item) => item.path === 'a.txt')
    expect(entry?.kind).toBe('modified')

    // Production vcsDiffSource passes the reconciled `modified` hint; fast path must not return a deletion patch.
    const diff = await provider.getFileDiff(repo, { kind: 'working' }, 'a.txt', {
      hint: { kind: entry!.kind, previousPath: entry!.previousPath }
    })
    expect(diff.kind).toBe('modified')
    expect(diff.patch).not.toContain('deleted file mode')
    expect(diff.patch).toContain('+a2-edited')
  })

  it('evaluates checkIgnored relative to a subdirectory workspace rather than the repo root', async () => {
    await writeFile(path.join(repo, '.gitignore'), '/ignored.txt\n*.log\n')
    const subDir = path.join(repo, 'packages', 'app')
    await mkdir(subDir, { recursive: true })
    await writeFile(path.join(subDir, 'ignored.txt'), 'not root ignored\n')
    await writeFile(path.join(subDir, 'debug.log'), 'ignored by glob\n')

    const ignored = await provider.checkIgnored?.(subDir, ['ignored.txt', 'debug.log'])
    expect(ignored).toEqual(['debug.log'])
  })

  it('changes contentDigest when a tracked or untracked symlink is retargeted between equal-content files', async () => {
    await writeFile(path.join(repo, 'two.txt'), 'same content\n')
    await writeFile(path.join(repo, 'three.txt'), 'same content\n')
    await symlink('two.txt', path.join(repo, 'tracked-link'))
    sh(repo, 'add', 'two.txt', 'three.txt', 'tracked-link')
    sh(repo, 'commit', '-m', 'add symlink fixture')

    // Retarget tracked symlink to three.txt (same target file contents, different symlink target).
    await rm(path.join(repo, 'tracked-link'))
    await symlink('three.txt', path.join(repo, 'tracked-link'))
    await symlink('two.txt', path.join(repo, 'untracked-link'))

    const summary1 = await provider.getDiffSummary(repo, { kind: 'working' })
    const trackedDigest1 = summary1.find((f) => f.path === 'tracked-link')?.contentDigest
    const untrackedDigest1 = summary1.find((f) => f.path === 'untracked-link')?.contentDigest
    expect(trackedDigest1).toBeTruthy()
    expect(untrackedDigest1).toBeTruthy()

    // Retarget both symlinks to a third equal-content file.
    await writeFile(path.join(repo, 'four.txt'), 'same content\n')
    await rm(path.join(repo, 'tracked-link'))
    await symlink('four.txt', path.join(repo, 'tracked-link'))
    await rm(path.join(repo, 'untracked-link'))
    await symlink('three.txt', path.join(repo, 'untracked-link'))

    const summary2 = await provider.getDiffSummary(repo, { kind: 'working' })
    expect(summary2.find((f) => f.path === 'tracked-link')?.contentDigest).not.toBe(trackedDigest1)
    expect(summary2.find((f) => f.path === 'untracked-link')?.contentDigest).not.toBe(untrackedDigest1)
  })

  it('rejects stale untracked hints after git add or .gitignore addition while keeping live untracked fast path', async () => {
    await writeFile(path.join(repo, 'staged-later.txt'), 'staged content\n')
    await writeFile(path.join(repo, 'ignored-later.txt'), 'ignored content\n')
    await writeFile(path.join(repo, 'still-untracked.txt'), 'live untracked\n')

    const summary = await provider.getDiffSummary(repo, { kind: 'unstaged' })
    expect(summary.map((f) => f.path)).toEqual(
      expect.arrayContaining(['staged-later.txt', 'ignored-later.txt', 'still-untracked.txt'])
    )

    // Mutate repository state after summary capture: stage one file and gitignore another.
    sh(repo, 'add', 'staged-later.txt')
    await writeFile(path.join(repo, '.gitignore'), 'ignored-later.txt\n')

    const staleHint = { hint: { kind: 'untracked' as const, previousPath: null } }
    await expect(provider.getFileDiff(repo, { kind: 'unstaged' }, 'staged-later.txt', staleHint)).rejects.toMatchObject(
      { code: 'NOT_FOUND' }
    )
    await expect(provider.getFileDiff(repo, { kind: 'working' }, 'ignored-later.txt', staleHint)).rejects.toMatchObject(
      { code: 'NOT_FOUND' }
    )
    // In working scope, the newly staged file falls back to tracked `added` diff instead of `untracked`.
    const workingStaged = await provider.getFileDiff(repo, { kind: 'working' }, 'staged-later.txt', staleHint)
    expect(workingStaged).toMatchObject({ path: 'staged-later.txt', kind: 'added', binary: false })
    expect(workingStaged.patch).toContain('+staged content')

    // Genuinely untracked file still succeeds on the fast path.
    const liveUntracked = await provider.getFileDiff(repo, { kind: 'working' }, 'still-untracked.txt', staleHint)
    expect(liveUntracked).toMatchObject({ path: 'still-untracked.txt', kind: 'untracked', binary: false })
    expect(liveUntracked.patch).toContain('+live untracked')
  })

  it('resolves target branch with P1 manual > P2 inferred > P3 worktree base > P4 remote default > P5 local default', async () => {
    sh(repo, 'remote', 'set-head', 'origin', 'main')
    // Create release branch on origin and a stacked local parent branch.
    sh(repo, 'checkout', '-b', 'release')
    await writeFile(path.join(repo, 'release.txt'), 'r1\n')
    sh(repo, 'add', 'release.txt')
    sh(repo, 'commit', '-m', 'release base')
    sh(repo, 'push', '-u', 'origin', 'release')

    sh(repo, 'checkout', '-b', 'hotfix')
    await writeFile(path.join(repo, 'hotfix.txt'), 'h1\n')
    sh(repo, 'add', 'hotfix.txt')
    sh(repo, 'commit', '-m', 'hotfix base')
    sh(repo, 'push', '-u', 'origin', 'hotfix')

    sh(repo, 'checkout', '-b', 'feat/work', 'origin/main')
    await writeFile(path.join(repo, 'feat.txt'), 'f1\n')
    sh(repo, 'add', 'feat.txt')
    sh(repo, 'commit', '-m', 'feat work')

    const storage = createMemoryStorage()
    const hintEvents: Array<{ sessionId: string; ref: string | null }> = []
    const p = createGitVcsProvider(git, {
      tempDir: path.join(tmp, 'tmp-priority'),
      storage,
      onTargetBranchHintChanged: (event) => {
        hintEvents.push({ sessionId: event.sessionId, ref: event.target?.ref ?? null })
      }
    })

    // P4: default resolves to refs/remotes/origin/main when local main is synced or behind origin/main.
    expect(await p.resolveTargetBranch(repo, { sessionId: 's1' })).toEqual({
      ref: 'refs/remotes/origin/main',
      branchName: 'main',
      kind: 'remote',
      remoteName: 'origin',
      source: 'default'
    })

    // P3: branch-scoped worktree base overrides P4 default.
    sh(repo, 'config', '--local', 'branch.feat/work.cherryBaseRef', 'refs/remotes/origin/release')
    expect(await p.resolveTargetBranch(repo, { sessionId: 's1' })).toEqual({
      ref: 'refs/remotes/origin/release',
      branchName: 'release',
      kind: 'remote',
      remoteName: 'origin',
      source: 'worktree'
    })

    // P2: inferred hint (e.g. open PR targeting hotfix) overrides P3 worktree base and emits once.
    const hinted = await p.setSessionTargetBranchHint(repo, 's1', {
      branch: 'feat/work',
      candidates: ['refs/remotes/origin/does-not-exist', 'refs/remotes/origin/hotfix', 'refs/heads/hotfix']
    })
    expect(hinted).toEqual({
      ref: 'refs/remotes/origin/hotfix',
      branchName: 'hotfix',
      kind: 'remote',
      remoteName: 'origin',
      source: 'inferred'
    })
    expect(hintEvents).toEqual([{ sessionId: 's1', ref: 'refs/remotes/origin/hotfix' }])

    // Re-applying the same hint is a no-op (no duplicate notification).
    await p.setSessionTargetBranchHint(repo, 's1', {
      branch: 'feat/work',
      candidates: ['refs/remotes/origin/hotfix', 'refs/heads/hotfix']
    })
    expect(hintEvents).toHaveLength(1)

    // P1: manual selection overrides P2/P3/P4 and cannot be clobbered by later hints.
    await p.setSessionTargetBranch(repo, 's1', 'refs/heads/main')
    expect(await p.resolveTargetBranch(repo, { sessionId: 's1' })).toEqual({
      ref: 'refs/heads/main',
      branchName: 'main',
      kind: 'local',
      remoteName: null,
      source: 'manual'
    })
    const whileManual = await p.setSessionTargetBranchHint(repo, 's1', {
      branch: 'feat/work',
      candidates: ['refs/remotes/origin/release']
    })
    expect(whileManual).toMatchObject({ ref: 'refs/heads/main', source: 'manual' })
    expect(hintEvents).toHaveLength(1)

    // Switching branches invalidates P2 hints bound to the previous branch (tested on s2 without P1).
    await p.setSessionTargetBranchHint(repo, 's2', {
      branch: 'feat/work',
      candidates: ['refs/remotes/origin/hotfix']
    })
    expect(await p.resolveTargetBranch(repo, { sessionId: 's2' })).toMatchObject({
      ref: 'refs/remotes/origin/hotfix',
      source: 'inferred'
    })
    sh(repo, 'checkout', '-b', 'feat/other', 'origin/main')
    expect(await p.resolveTargetBranch(repo, { sessionId: 's2' })).toMatchObject({
      ref: 'refs/remotes/origin/main',
      source: 'default'
    })

    // Clearing the P2 hint falls back cleanly to P3 worktree base and notifies.
    sh(repo, 'checkout', 'feat/work')
    const cleared = await p.setSessionTargetBranchHint(repo, 's2', null)
    expect(cleared).toMatchObject({ ref: 'refs/remotes/origin/release', source: 'worktree' })
    expect(hintEvents.at(-1)).toEqual({ sessionId: 's2', ref: 'refs/remotes/origin/release' })

    // P3 excludes PR review fetch refs (`refs/pull/*/head`), falling through to P4.
    sh(repo, 'checkout', '-b', 'pr/42-review', 'origin/main')
    sh(repo, 'config', '--local', 'branch.pr/42-review.cherrySourceRemote', 'origin')
    sh(repo, 'config', '--local', 'branch.pr/42-review.cherrySourceRef', 'refs/pull/42/head')
    expect(await p.resolveTargetBranch(repo, { sessionId: 's3' })).toMatchObject({
      ref: 'refs/remotes/origin/main',
      source: 'default'
    })

    // Legacy remote-fetched worktrees (cherrySourceRemote/Ref pointing to refs/heads/*) still resolve P3.
    sh(repo, 'checkout', '-b', 'wt/legacy-release', 'origin/release')
    sh(repo, 'config', '--local', 'branch.wt/legacy-release.cherrySourceRemote', 'origin')
    sh(repo, 'config', '--local', 'branch.wt/legacy-release.cherrySourceRef', 'refs/heads/release')
    expect(await p.resolveTargetBranch(repo, { sessionId: 's3' })).toMatchObject({
      ref: 'refs/remotes/origin/release',
      source: 'worktree'
    })
  })

  it('falls back from P4 remote default to P5 local default on feature branches when local default is strictly ahead of origin, while keeping remote default when checked out on main', async () => {
    sh(repo, 'remote', 'set-head', 'origin', 'main')

    // Local main advances with an unpushed commit ahead of origin/main.
    await writeFile(path.join(repo, 'unpushed.txt'), 'local main only\n')
    sh(repo, 'add', 'unpushed.txt')
    sh(repo, 'commit', '-m', 'unpushed on main')

    // Option A: directly on main, target stays origin/main so unpushed commits on main remain visible.
    expect(await provider.resolveTargetBranch(repo)).toEqual({
      ref: 'refs/remotes/origin/main',
      branchName: 'main',
      kind: 'remote',
      remoteName: 'origin',
      source: 'default'
    })

    // On a feature branch branched from local main, local main is strictly ahead -> fall back to P5 local main.
    sh(repo, 'checkout', '-b', 'feat/from-unpushed-main')
    expect(await provider.resolveTargetBranch(repo)).toEqual({
      ref: 'refs/heads/main',
      branchName: 'main',
      kind: 'local',
      remoteName: null,
      source: 'default'
    })

    // Once origin/main catches up (push), P4 remote default wins again.
    sh(repo, 'push', 'origin', 'main')
    expect(await provider.resolveTargetBranch(repo)).toEqual({
      ref: 'refs/remotes/origin/main',
      branchName: 'main',
      kind: 'remote',
      remoteName: 'origin',
      source: 'default'
    })

    // Local-only repo without remotes falls back to P5 local main.
    const localOnly = path.join(tmp, 'local-only')
    await mkdir(localOnly)
    sh(localOnly, 'init', '-b', 'main')
    await writeFile(path.join(localOnly, 'init.txt'), 'hi\n')
    sh(localOnly, 'add', '.')
    sh(localOnly, 'commit', '-m', 'init')
    sh(localOnly, 'checkout', '-b', 'feat/offline')
    expect(await provider.resolveTargetBranch(localOnly)).toEqual({
      ref: 'refs/heads/main',
      branchName: 'main',
      kind: 'local',
      remoteName: null,
      source: 'default'
    })
  })
})
