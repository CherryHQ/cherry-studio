import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { PluginStorageHandle, PluginStoredRecord } from '@cherrystudio/plugin-sdk/server'

import { createGit } from '../git'
import { createGitVcsProvider } from '../vcsProvider'

function createDelayedMemoryStorage(opts?: {
  readonly onSetDelayMs?: (callIndex: number, value: unknown) => Promise<void>
}): PluginStorageHandle {
  const entities = new Map<string, PluginStoredRecord>()
  const entityKey = (entityType: string, entityId: string, namespace: string, key: string) =>
    `${entityType}\0${entityId}\0${namespace}\0${key}`
  let setCount = 0

  return {
    kv: {
      async get() {
        return undefined
      },
      async set() {
        return { revision: 1 }
      },
      async delete() {},
      async list() {
        return []
      }
    },
    entity: {
      async get<T>(entityType: string, entityId: string, namespace: string, key: string) {
        return entities.get(entityKey(entityType, entityId, namespace, key)) as PluginStoredRecord<T> | undefined
      },
      async set<T>(entityType: string, entityId: string, namespace: string, key: string, value: T) {
        const idx = ++setCount
        if (opts?.onSetDelayMs) {
          await opts.onSetDelayMs(idx, value)
        }
        const fullKey = entityKey(entityType, entityId, namespace, key)
        const prev = entities.get(fullKey)
        const revision = (prev?.revision ?? 0) + 1
        entities.set(fullKey, { value, revision, updatedAt: Date.now() })
        return { revision }
      },
      async delete(entityType, entityId, namespace, key) {
        entities.delete(entityKey(entityType, entityId, namespace, key))
      },
      async listByEntity() {
        return []
      },
      async listByEntities() {
        return {}
      }
    },
    async batch() {}
  }
}

describe('VcsProvider structured target branch refs (C1 & C2)', () => {
  const tempDirs: string[] = []
  const git = createGit({ findExecutable: async () => 'git', shellEnv: async () => ({}) }, process.platform)

  async function initRepoWithRemotes() {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'vcs-target-ref-'))
    tempDirs.push(tmp)
    const originBare = path.join(tmp, 'origin.git')
    const repo = path.join(tmp, 'repo')

    await git.run(['init', '--bare', originBare], { cwd: tmp })
    await git.run(['init', '-b', 'main', repo], { cwd: tmp })
    await git.run(['config', 'user.name', 'Test User'], { cwd: repo })
    await git.run(['config', 'user.email', 'test@example.com'], { cwd: repo })
    await git.run(['remote', 'add', 'origin', originBare], { cwd: repo })

    await writeFile(path.join(repo, 'README.md'), 'init\n')
    await git.run(['add', 'README.md'], { cwd: repo })
    await git.run(['commit', '-m', 'init'], { cwd: repo })
    await git.run(['push', '-u', 'origin', 'main'], { cwd: repo })

    // Local release branch + remote origin/release branch
    await git.run(['checkout', '-b', 'release'], { cwd: repo })
    await writeFile(path.join(repo, 'release.txt'), 'v1\n')
    await git.run(['add', 'release.txt'], { cwd: repo })
    await git.run(['commit', '-m', 'release base'], { cwd: repo })
    await git.run(['push', '-u', 'origin', 'release'], { cwd: repo })

    // Slashed remote branch origin/hotfix/v2
    await git.run(['checkout', '-b', 'hotfix/v2'], { cwd: repo })
    await git.run(['push', '-u', 'origin', 'hotfix/v2'], { cwd: repo })

    // Slashed local branch feat/sub/branch and local branch literally named origin/local-slash
    await git.run(['checkout', '-b', 'feat/sub/branch', 'main'], { cwd: repo })
    await git.run(['checkout', '-b', 'origin/local-slash', 'main'], { cwd: repo })

    // Active feature branch
    await git.run(['checkout', '-b', 'feat/work', 'release'], { cwd: repo })
    await writeFile(path.join(repo, 'feature.txt'), 'work\n')
    await git.run(['add', 'feature.txt'], { cwd: repo })
    await git.run(['commit', '-m', 'feature commit'], { cwd: repo })

    return { tmp, repo }
  }

  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  })

  it('preserves full Git refs while exposing unambiguous branchName and source for local, remote, and slashed branches', async () => {
    const { tmp, repo } = await initRepoWithRemotes()
    const storage = createDelayedMemoryStorage()
    const provider = createGitVcsProvider(git, { tempDir: path.join(tmp, 'tmp'), storage })

    const localTarget = await provider.setSessionTargetBranch(repo, 'sess-1', 'refs/heads/release')
    expect(localTarget).toEqual({
      ref: 'refs/heads/release',
      branchName: 'release',
      kind: 'local',
      remoteName: null,
      source: 'manual'
    })
    expect(await provider.resolveTargetBranch(repo, { sessionId: 'sess-1' })).toEqual(localTarget)

    const remoteTarget = await provider.setSessionTargetBranch(repo, 'sess-1', 'refs/remotes/origin/release')
    expect(remoteTarget).toEqual({
      ref: 'refs/remotes/origin/release',
      branchName: 'release',
      kind: 'remote',
      remoteName: 'origin',
      source: 'manual'
    })
    expect(await provider.resolveTargetBranch(repo, { sessionId: 'sess-1' })).toEqual(remoteTarget)
    // Local Git diff still consumes the full ref cleanly.
    const diffSummary = await provider.getDiffSummary(repo, {
      kind: 'target',
      targetBranch: remoteTarget.ref
    })
    expect(diffSummary.map((f) => f.path)).toEqual(['feature.txt'])

    const slashedLocal = await provider.setSessionTargetBranch(repo, 'sess-1', 'refs/heads/feat/sub/branch')
    expect(slashedLocal).toEqual({
      ref: 'refs/heads/feat/sub/branch',
      branchName: 'feat/sub/branch',
      kind: 'local',
      remoteName: null,
      source: 'manual'
    })

    // Local branch whose name starts with `origin/` must stay `local` with full branchName intact.
    const originPrefixedLocal = await provider.setSessionTargetBranch(repo, 'sess-1', 'refs/heads/origin/local-slash')
    expect(originPrefixedLocal).toEqual({
      ref: 'refs/heads/origin/local-slash',
      branchName: 'origin/local-slash',
      kind: 'local',
      remoteName: null,
      source: 'manual'
    })

    const slashedRemote = await provider.setSessionTargetBranch(repo, 'sess-1', 'refs/remotes/origin/hotfix/v2')
    expect(slashedRemote).toEqual({
      ref: 'refs/remotes/origin/hotfix/v2',
      branchName: 'hotfix/v2',
      kind: 'remote',
      remoteName: 'origin',
      source: 'manual'
    })
  })

  it('serializes concurrent target branch writes for the same session so an earlier slow write cannot overwrite a newer selection', async () => {
    const { tmp, repo } = await initRepoWithRemotes()
    let releaseFirstWrite!: () => void
    const firstWriteStarted = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve
    })
    let unblockFirstWrite!: () => void
    const firstWriteGate = new Promise<void>((resolve) => {
      unblockFirstWrite = resolve
    })

    const writeOrder: string[] = []
    const storage = createDelayedMemoryStorage({
      onSetDelayMs: async (callIndex, value) => {
        const target = (value as { targetBranch?: string }).targetBranch ?? ''
        writeOrder.push(`start:${target}`)
        if (callIndex === 1) {
          releaseFirstWrite()
          await firstWriteGate
        }
        writeOrder.push(`end:${target}`)
      }
    })
    const provider = createGitVcsProvider(git, { tempDir: path.join(tmp, 'tmp'), storage })

    const p1 = provider.setSessionTargetBranch(repo, 'sess-race', 'refs/heads/release')
    await firstWriteStarted
    const p2 = provider.setSessionTargetBranch(repo, 'sess-race', 'refs/remotes/origin/hotfix/v2')

    unblockFirstWrite()
    await Promise.all([p1, p2])

    expect(writeOrder).toEqual([
      'start:refs/heads/release',
      'end:refs/heads/release',
      'start:refs/remotes/origin/hotfix/v2',
      'end:refs/remotes/origin/hotfix/v2'
    ])
    expect(await provider.resolveTargetBranch(repo, { sessionId: 'sess-race' })).toEqual({
      ref: 'refs/remotes/origin/hotfix/v2',
      branchName: 'hotfix/v2',
      kind: 'remote',
      remoteName: 'origin',
      source: 'manual'
    })
  })
})
