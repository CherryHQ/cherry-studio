import { execFileSync } from 'node:child_process'
import { mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { pluginServerFixture } from '../../../../../tests/helpers/pluginServer'
import { createGit, type Git } from '../git'
import { resolveRepoFast } from '../repo'
import { RepoEngineRegistry } from '../repoEngine'
import { ShadowCheckpointStore } from '../shadowCheckpointStore'
import { createTurnSnapshotManager } from '../turnSnapshots'
import { createGitVcsProvider } from '../vcsProvider'

const env: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
  ),
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null'
}

const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
  .trim()
  .split(/\r?\n/)[0]

function sh(cwd: string, ...args: string[]): string {
  return execFileSync(gitPath, args, { cwd, env, encoding: 'utf8' }).trim()
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const results: string[] = []
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) await walk(path.join(current, entry.name), rel)
      else results.push(rel)
    }
  }
  await walk(dir, '')
  return results.sort()
}

function instrumentGit(base: Git) {
  const calls: Array<readonly string[]> = []
  const git: Git = {
    getEnvironmentStatus: (signal) => base.getEnvironmentStatus(signal),
    run: (args, options) => {
      calls.push([...args])
      return base.run(args, options)
    },
    succeeds: (args, options) => {
      calls.push([...args])
      return base.succeeds(args, options)
    }
  }
  return {
    git,
    calls,
    clear: () => {
      calls.length = 0
    }
  }
}

describe('ShadowCheckpointStore and incremental turnSnapshots (AC6–AC8)', () => {
  let tmp: string
  let repo: string
  let checkpointsRoot: string
  let shadowIndexRoot: string
  let baseGit: Git

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(tmpdir(), 'vcs-shadow-')))
    repo = path.join(tmp, 'repo')
    checkpointsRoot = path.join(tmp, 'data', 'checkpoints')
    shadowIndexRoot = path.join(tmp, 'cache', 'vcs', 'shadow-indexes')

    sh(tmp, 'init', '-b', 'main', repo)
    await writeFile(path.join(repo, '.gitignore'), 'ignored.log\n')
    await writeFile(path.join(repo, 'a.txt'), 'line1\nline2\n')
    await writeFile(path.join(repo, 'keep.txt'), 'keep\n')
    sh(repo, 'add', '.')
    sh(repo, 'commit', '-m', 'init')

    baseGit = createGit({
      shellEnv: async () => env,
      findExecutable: async (name) => (name === 'git' ? gitPath : null)
    })
  })

  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it('isolates snapshot objects in shadow bare repo with zero user .git/objects pollution and rebuilds after Clear Cache (AC6)', async () => {
    const store = new ShadowCheckpointStore(baseGit, { checkpointsRoot, shadowIndexRoot })
    const resolved = (await resolveRepoFast(baseGit, repo))!

    const userObjectsBefore = await listFilesRecursive(path.join(repo, '.git', 'objects'))
    const userRefsBefore = await listFilesRecursive(path.join(repo, '.git', 'refs'))

    await writeFile(path.join(repo, 'a.txt'), 'line1\nline2-edited\n')
    await writeFile(path.join(repo, 'untracked.txt'), 'brand new\n')

    const snap1 = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
    const cp = await store.createCheckpoint(resolved, {
      sessionId: 'sess-1',
      checkpointId: 'cp-1',
      treeOid: snap1.treeOid
    })

    // User repository objects and refs must be 100% byte-unchanged.
    expect(await listFilesRecursive(path.join(repo, '.git', 'objects'))).toEqual(userObjectsBefore)
    expect(await listFilesRecursive(path.join(repo, '.git', 'refs'))).toEqual(userRefsBefore)

    // Alternates points to user's canonical objects directory and shadow index exists under cache root.
    const alternates = await readFile(path.join(snap1.shadowRepoDir, 'objects', 'info', 'alternates'), 'utf8')
    expect(alternates.trim()).toBe(await realpath(path.join(repo, '.git', 'objects')))
    const indexPath = await store.shadowIndexPathForCheckout(resolved.commonDir, resolved.root)
    expect(indexPath.startsWith(shadowIndexRoot)).toBe(true)

    // Simulate Clear Cache (wipe shadowIndexRoot) and corrupt index: capture rebuilds cleanly while checkpoint survives.
    await rm(shadowIndexRoot, { recursive: true, force: true })
    await writeFile(path.join(repo, 'a.txt'), 'line1\nline2-edited-2\n')
    const snap2 = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
    expect(snap2.treeOid).not.toBe(snap1.treeOid)

    await writeFile(indexPath, 'corrupt-index-bytes')
    await writeFile(path.join(repo, 'a.txt'), 'line1\nline2-edited-3\n')
    const snap3 = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
    expect(snap3.treeOid).not.toBe(snap2.treeOid)

    // Durable checkpoint in ctx.paths.data survived Clear Cache and corrupt index recovery.
    const listed = await store.listCheckpoints(resolved, 'sess-1')
    expect(listed.map((item) => item.checkpointId)).toEqual([cp.checkpointId])
    expect(await listFilesRecursive(path.join(repo, '.git', 'objects'))).toEqual(userObjectsBefore)
  })

  it('reduces per-turn CLI spawns to 0–3, skips oversized untracked files, and reuses unchanged prior afterTreeOid (AC7)', async () => {
    const inst = instrumentGit(baseGit)
    const engines = new RepoEngineRegistry(inst.git)
    const store = new ShadowCheckpointStore(inst.git, { checkpointsRoot, shadowIndexRoot })
    const provider = createGitVcsProvider(inst.git, {
      tempDir: path.join(tmp, 'tmp'),
      engines,
      shadowStore: store,
      getMaxUntrackedFileBytes: async () => 1024 // 1 KiB cap for test
    })
    const { cache } = pluginServerFixture()
    const manager = createTurnSnapshotManager({ provider, engines, cache })

    try {
      // Pre-initialize shadow bare repo so we measure steady-state turn capture.
      const resolved = (await engines.resolve(repo))!
      await store.ensureShadowRepo(resolved.repo.commonDir)
      const tracker = resolved.engine.tracker(resolved.repo.root, resolved.repo.gitDir)
      tracker.setWatchingWorktree(true)

      // Turn 1: starts clean -> short-circuits before to HEAD^{tree}; edits 1 file + adds 1 oversized artifact.
      inst.clear()
      await manager.onTurnBefore({
        timing: 'before-send',
        sessionId: 'sess-perf',
        workspacePath: repo,
        assistantMessageId: 'msg-1'
      })
      const beforeCalls = inst.calls.length
      expect(beforeCalls).toBeLessThanOrEqual(2) // status + rev-parse HEAD^{tree} (0 remote/detectRepository calls!)
      expect(inst.calls.some((args) => args[0] === 'remote')).toBe(false)

      await writeFile(path.join(repo, 'a.txt'), 'line1\nline2-turn1\n')
      await writeFile(path.join(repo, 'huge.bin'), 'x'.repeat(2048)) // exceeds 1 KiB cap
      tracker.bumpWorktree()

      await manager.onTurnAfter({
        sessionId: 'sess-perf',
        workspacePath: repo,
        assistantMessageId: 'msg-1',
        status: 'completed'
      })

      const turns1 = await manager.listTurns(repo, { sessionId: 'sess-perf' })
      expect(turns1).toHaveLength(1)
      expect(turns1[0].completeness).toBe('complete')
      if (turns1[0].completeness !== 'complete') throw new Error('expected complete')
      // Only a.txt was captured; huge.bin (> 1 KiB) was excluded.
      const diff1 = await provider.getDiffSummary(repo, {
        kind: 'turn',
        assistantMessageId: 'msg-1',
        beforeTreeOid: turns1[0].beforeTreeOid,
        afterTreeOid: turns1[0].afterTreeOid
      })
      expect(diff1.map((f) => f.path)).toEqual(['a.txt'])

      // Turn 2: worktreeGen unchanged since Turn 1 after -> before reuses Turn 1 afterTreeOid with ZERO Git spawns!
      inst.clear()
      await manager.onTurnBefore({
        timing: 'before-send',
        sessionId: 'sess-perf',
        workspacePath: repo,
        assistantMessageId: 'msg-2'
      })
      expect(inst.calls).toHaveLength(0)

      await writeFile(path.join(repo, 'a.txt'), 'line1\nline2-turn2\n')
      tracker.bumpWorktree()
      await manager.onTurnAfter({
        sessionId: 'sess-perf',
        workspacePath: repo,
        assistantMessageId: 'msg-2',
        status: 'completed'
      })

      // Steady-state Turn 2 total CLI spawns (before + after + diff summary): 0 + status + add + write-tree + diff
      // and specifically before + after capture (excluding diff summary) <= 3.
      const captureCalls = inst.calls.filter((args) => !args.includes('--numstat'))
      expect(captureCalls.length).toBeLessThanOrEqual(3)

      const turns2 = await manager.listTurns(repo, { sessionId: 'sess-perf' })
      expect(turns2[0].completeness).toBe('complete')
      if (turns2[0].completeness !== 'complete') throw new Error('expected complete')
      expect(turns2[0].beforeTreeOid).toBe(turns1[0].afterTreeOid)
    } finally {
      engines.dispose()
    }
  })

  it('creates, restores with safety snapshot, repairs alternates after repo move, fails closed on missing objects, and prunes strictly inside shadow repo (AC8)', async () => {
    const store = new ShadowCheckpointStore(baseGit, { checkpointsRoot, shadowIndexRoot })
    const resolved = (await resolveRepoFast(baseGit, repo))!

    await writeFile(path.join(repo, 'ignored.log'), 'keep ignored\n')
    await writeFile(path.join(repo, 'a.txt'), 'checkpoint-1-content\n')
    await writeFile(path.join(repo, 'cp1-untracked.txt'), 'from-cp1\n')

    const snap1 = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
    const cp1 = await store.createCheckpoint(resolved, {
      sessionId: 'sess-restore',
      checkpointId: 'cp-1',
      treeOid: snap1.treeOid
    })

    // Make subsequent mutations: edit a.txt, delete keep.txt, add extra-untracked.txt.
    await writeFile(path.join(repo, 'a.txt'), 'later-content\n')
    await rm(path.join(repo, 'keep.txt'))
    await writeFile(path.join(repo, 'extra-untracked.txt'), 'remove-on-restore\n')

    const headBefore = sh(repo, 'rev-parse', 'HEAD')
    const reflogBefore = sh(repo, 'reflog')

    const restored = await store.restoreCheckpoint(resolved, {
      sessionId: 'sess-restore',
      checkpointId: cp1.checkpointId
    })

    expect(restored.restoredTreeOid).toBe(cp1.treeOid)
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('checkpoint-1-content\n')
    expect(await readFile(path.join(repo, 'keep.txt'), 'utf8')).toBe('keep\n')
    expect(await readFile(path.join(repo, 'cp1-untracked.txt'), 'utf8')).toBe('from-cp1\n')
    expect(await readFile(path.join(repo, 'ignored.log'), 'utf8')).toBe('keep ignored\n')
    await expect(readFile(path.join(repo, 'extra-untracked.txt'), 'utf8')).rejects.toThrow()

    // User HEAD and reflog remain completely untouched, and pre-restore safety checkpoint can undo the restore!
    expect(sh(repo, 'rev-parse', 'HEAD')).toBe(headBefore)
    expect(sh(repo, 'reflog')).toBe(reflogBefore)
    const checkpoints = await store.listCheckpoints(resolved, 'sess-restore')
    expect(checkpoints.some((c) => c.checkpointId === restored.safetyCheckpoint.checkpointId)).toBe(true)

    // Relocate repository to a new directory path and confirm alternates is repaired cleanly.
    const movedRepo = path.join(tmp, 'moved-repo')
    await rename(repo, movedRepo)
    // Manually point old shadow repo key isn't reused since repoKey is by canonical commonDir; simulate
    // stale alternates inside the repo's own shadow dir (e.g. symlink target change or moved parent).
    const movedResolved = (await resolveRepoFast(baseGit, movedRepo))!
    const movedSnap = await store.captureWorktreeTree(movedResolved, { maxFiles: 1000, timeoutMs: 5000 })
    const movedCp = await store.createCheckpoint(movedResolved, {
      sessionId: 'sess-move',
      checkpointId: 'cp-move',
      treeOid: movedSnap.treeOid
    })
    await writeFile(path.join(movedSnap.shadowRepoDir, 'objects', 'info', 'alternates'), '/nonexistent/old/objects\n')
    await writeFile(path.join(movedRepo, 'a.txt'), 'changed-after-move\n')

    await store.restoreCheckpoint(movedResolved, { sessionId: 'sess-move', checkpointId: movedCp.checkpointId })
    expect(await readFile(path.join(movedRepo, 'a.txt'), 'utf8')).toBe('checkpoint-1-content\n')

    // Missing object in store fails closed without modifying working tree.
    await writeFile(path.join(movedRepo, 'a.txt'), 'untouched-on-error\n')
    await expect(
      store.restoreCheckpoint(movedResolved, { sessionId: 'sess-move', checkpointId: 'does-not-exist' })
    ).rejects.toMatchObject({ code: PluginErrorCode.NOT_FOUND })
    expect(await readFile(path.join(movedRepo, 'a.txt'), 'utf8')).toBe('untouched-on-error\n')

    // Prune checkpoints strictly inside shadow bare repo while keeping user objects untouched.
    const userObjectsBeforePrune = await listFilesRecursive(path.join(movedRepo, '.git', 'objects'))
    await store.createCheckpoint(movedResolved, {
      sessionId: 'sess-move',
      checkpointId: 'cp-move-2',
      treeOid: movedSnap.treeOid
    })
    await store.createCheckpoint(movedResolved, {
      sessionId: 'sess-move',
      checkpointId: 'cp-move-3',
      treeOid: movedSnap.treeOid
    })
    const pruned = await store.pruneCheckpoints(movedResolved, { maxPerSession: 1, runGc: true })
    expect(pruned.deletedRefs.length).toBeGreaterThanOrEqual(2)
    expect((await store.listCheckpoints(movedResolved, 'sess-move')).length).toBe(1)
    expect(await listFilesRecursive(path.join(movedRepo, '.git', 'objects'))).toEqual(userObjectsBeforePrune)
  })
})
