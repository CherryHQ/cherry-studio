import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

import type { VcsProvider } from '../../contract'
import { createGit } from '../git'
import { createTurnSnapshotManager } from '../turnSnapshots'
import { createGitVcsProvider } from '../vcsProvider'

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t'
}
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .split(/\r?\n/)[0]
  .trim()

const git = createGit({
  shellEnv: async () => env,
  findExecutable: async (name) => (name === 'git' ? gitPath : null)
})

function createMemoryStorage(): Pick<PluginStorageHandle, 'kv'> {
  const store = new Map<string, { value: unknown; revision: number; updatedAt: number }>()
  return {
    kv: {
      async get<T>(key: string) {
        return store.get(key) as { value: T; revision: number; updatedAt: number } | undefined
      },
      async set<T>(key: string, value: T) {
        const revision = (store.get(key)?.revision ?? 0) + 1
        store.set(key, { value, revision, updatedAt: Date.now() })
        return { revision }
      }
    } as unknown as PluginStorageHandle['kv']
  }
}

describe('createTurnSnapshotManager', () => {
  let tmp: string
  let repo: string
  let provider: VcsProvider

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-turns-')))
    repo = path.join(tmp, 'repo')
    await mkdir(repo)
    sh(repo, 'init', '-b', 'main')
    await writeFile(path.join(repo, 'a.txt'), 'line1\nline2\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'init')
    provider = createGitVcsProvider(git, { tempDir: path.join(tmp, 'git-tmp') })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('captures before and after tree snapshots and summarizes per-turn file stats', async () => {
    const storage = createMemoryStorage()
    const manager = createTurnSnapshotManager({ provider, storage })

    await manager.onTurnBefore({
      sessionId: 'sess-1',
      workspacePath: repo,
      assistantMessageId: 'msg-1',
      promptExcerpt: 'Update a.txt and add new.txt'
    })

    await writeFile(path.join(repo, 'a.txt'), 'line1\nline2-edited\nline3\n')
    await writeFile(path.join(repo, 'new.txt'), 'hello\nworld\n')

    await manager.onTurnAfter({
      sessionId: 'sess-1',
      workspacePath: repo,
      assistantMessageId: 'msg-1',
      status: 'completed'
    })

    const turns = await manager.listTurns(repo, { sessionId: 'sess-1' })
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({
      turnNumber: 1,
      assistantMessageId: 'msg-1',
      sessionId: 'sess-1',
      promptExcerpt: 'Update a.txt and add new.txt',
      status: 'completed',
      fileCount: 2,
      additions: 4,
      deletions: 1
    })

    const diff = await provider.getDiffSummary(repo, {
      kind: 'turn',
      assistantMessageId: 'msg-1',
      beforeTreeOid: turns[0].beforeTreeOid,
      afterTreeOid: turns[0].afterTreeOid
    })
    expect(diff.map((f) => f.path).sort()).toEqual(['a.txt', 'new.txt'])
  })

  it('tracks multiple turns in newest-first order, isolates sessions, and handles no-op turns', async () => {
    const storage = createMemoryStorage()
    const manager = createTurnSnapshotManager({ provider, storage })

    await manager.onTurnBefore({
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'm1',
      promptExcerpt: 'first'
    })
    await writeFile(path.join(repo, 'a.txt'), 'changed\n')
    await manager.onTurnAfter({
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'm1',
      status: 'completed'
    })

    await manager.onTurnBefore({
      sessionId: 'sess-a',
      workspacePath: repo,
      assistantMessageId: 'm2',
      promptExcerpt: 'noop'
    })
    await manager.onTurnAfter({ sessionId: 'sess-a', workspacePath: repo, assistantMessageId: 'm2', status: 'stopped' })

    await manager.onTurnBefore({
      sessionId: 'sess-b',
      workspacePath: repo,
      assistantMessageId: 'm3',
      promptExcerpt: 'other session'
    })
    await writeFile(path.join(repo, 'b.txt'), 'b\n')
    await manager.onTurnAfter({ sessionId: 'sess-b', workspacePath: repo, assistantMessageId: 'm3', status: 'failed' })

    const sessATurns = await manager.listTurns(repo, { sessionId: 'sess-a' })
    expect(sessATurns.map((t) => [t.turnNumber, t.assistantMessageId, t.status, t.fileCount])).toEqual([
      [2, 'm2', 'stopped', 0],
      [1, 'm1', 'completed', 1]
    ])

    const sessBTurns = await manager.listTurns(repo, { sessionId: 'sess-b' })
    expect(sessBTurns.map((t) => [t.turnNumber, t.assistantMessageId, t.status, t.fileCount])).toEqual([
      [1, 'm3', 'failed', 1]
    ])
  })

  it('waits for an in-flight before capture when onTurnAfter arrives immediately', async () => {
    const manager = createTurnSnapshotManager({ provider })
    const beforePromise = manager.onTurnBefore({
      sessionId: 'sess-race',
      workspacePath: repo,
      assistantMessageId: 'msg-race'
    })
    const afterPromise = manager.onTurnAfter({
      sessionId: 'sess-race',
      workspacePath: repo,
      assistantMessageId: 'msg-race',
      status: 'completed'
    })
    await Promise.all([beforePromise, afterPromise])

    const turns = await manager.listTurns(repo, { sessionId: 'sess-race' })
    expect(turns).toHaveLength(1)
    expect(turns[0].assistantMessageId).toBe('msg-race')
  })

  it('ignores non-git workspaces', async () => {
    const nonGit = path.join(tmp, 'plain')
    await mkdir(nonGit)

    const storage = createMemoryStorage()
    const manager = createTurnSnapshotManager({ provider, storage })
    await manager.onTurnBefore({ sessionId: 's', workspacePath: nonGit, assistantMessageId: 'm0' })
    await manager.onTurnAfter({ sessionId: 's', workspacePath: nonGit, assistantMessageId: 'm0', status: 'completed' })
    expect(await manager.listTurns(nonGit)).toEqual([])
  })

  it('retains the newest 50 turns for a workspace', async () => {
    const repository = await provider.detectRepository(repo)
    const snapshot = await provider.captureTreeSnapshot(repo, { maxFiles: 10000, timeoutMs: 5000 })
    const manager = createTurnSnapshotManager({
      storage: createMemoryStorage(),
      provider: {
        detectRepository: async () => repository,
        captureTreeSnapshot: async () => snapshot,
        getDiffSummary: async () => []
      }
    })
    for (let i = 1; i <= 55; i += 1) {
      await manager.onTurnBefore({ sessionId: 's', workspacePath: repo, assistantMessageId: `turn-${i}` })
      await manager.onTurnAfter({
        sessionId: 's',
        workspacePath: repo,
        assistantMessageId: `turn-${i}`,
        status: 'completed'
      })
    }

    const stored = await manager.listTurns(repo)
    expect(stored).toHaveLength(50)
    expect(stored[0].turnNumber).toBe(55)
    expect(stored[stored.length - 1].turnNumber).toBe(6)
  })
})
