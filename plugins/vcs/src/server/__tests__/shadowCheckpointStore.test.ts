import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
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
    sh(repo, 'config', 'maintenance.auto', 'false')
    sh(repo, 'config', 'gc.auto', '0')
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
      expect(turns1[0].skippedOversizedPaths).toEqual(['huge.bin'])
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

      // Steady-state Turn 2 capture calls (before + after, excluding diff summary & GC anchor ref update) <= 3.
      const captureCalls = inst.calls.filter((args) => !args.includes('--numstat') && !args.includes('update-ref'))
      expect(captureCalls.length).toBeLessThanOrEqual(3)

      const turns2 = await manager.listTurns(repo, { sessionId: 'sess-perf' })
      expect(turns2[0].completeness).toBe('complete')
      if (turns2[0].completeness !== 'complete') throw new Error('expected complete')
      expect(turns2[0].beforeTreeOid).toBe(turns1[0].afterTreeOid)

      // Production default mode (without worktree watcher enabled): consecutive dirty edit uses <= 4 capture calls.
      tracker.setWatchingWorktree(false)
      inst.clear()
      await manager.onTurnBefore({
        timing: 'before-send',
        sessionId: 'sess-perf',
        workspacePath: repo,
        assistantMessageId: 'msg-3'
      })
      await writeFile(path.join(repo, 'a.txt'), 'line1\nline2-turn3\n')
      await manager.onTurnAfter({
        sessionId: 'sess-perf',
        workspacePath: repo,
        assistantMessageId: 'msg-3',
        status: 'completed'
      })
      const prodCaptureCalls = inst.calls.filter((args) => !args.includes('--numstat') && !args.includes('update-ref'))
      expect(prodCaptureCalls.length).toBeLessThanOrEqual(4)
    } finally {
      engines.dispose()
    }
  })

  it('creates, restores with safety snapshot, repairs in-store alternates, fails closed on missing objects, and prunes strictly inside shadow repo (AC8)', async () => {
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

    // Corrupt alternates inside this shadow store and confirm ensureShadowRepo repairs it before restore.
    await writeFile(path.join(snap1.shadowRepoDir, 'objects', 'info', 'alternates'), '/nonexistent/old/objects\n')
    await writeFile(path.join(repo, 'a.txt'), 'changed-before-repair\n')

    await store.restoreCheckpoint(resolved, { sessionId: 'sess-restore', checkpointId: cp1.checkpointId })
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('checkpoint-1-content\n')

    // Missing checkpoint fails closed without modifying working tree.
    await writeFile(path.join(repo, 'a.txt'), 'untouched-on-error\n')
    await expect(
      store.restoreCheckpoint(resolved, { sessionId: 'sess-restore', checkpointId: 'does-not-exist' })
    ).rejects.toMatchObject({ code: PluginErrorCode.NOT_FOUND })
    expect(await readFile(path.join(repo, 'a.txt'), 'utf8')).toBe('untouched-on-error\n')

    // Prune checkpoints strictly inside shadow bare repo while keeping user objects untouched.
    const userObjectsBeforePrune = await listFilesRecursive(path.join(repo, '.git', 'objects'))
    await store.createCheckpoint(resolved, {
      sessionId: 'sess-prune',
      checkpointId: 'cp-prune-1',
      treeOid: snap1.treeOid
    })
    await store.createCheckpoint(resolved, {
      sessionId: 'sess-prune',
      checkpointId: 'cp-prune-2',
      treeOid: snap1.treeOid
    })
    const pruned = await store.pruneCheckpoints(resolved, { maxPerSession: 1, runGc: true })
    expect(pruned.deletedRefs.length).toBeGreaterThanOrEqual(1)
    expect((await store.listCheckpoints(resolved, 'sess-prune')).length).toBe(1)
    expect(await listFilesRecursive(path.join(repo, '.git', 'objects'))).toEqual(userObjectsBeforePrune)
  })

  it('protects colliding ignored and oversized files in safety checkpoint, reconciles warm index, preserves tracked ops with oversized artifacts, detects mode/cap changes, protects turn trees during GC, and supports SHA-256 repos', async () => {
    const engines = new RepoEngineRegistry(baseGit)
    const store = new ShadowCheckpointStore(baseGit, { checkpointsRoot, shadowIndexRoot }, engines)
    const provider = createGitVcsProvider(baseGit, {
      tempDir: path.join(tmp, 'tmp-edge'),
      engines,
      shadowStore: store,
      getMaxUntrackedFileBytes: async () => 1024
    })
    const { cache } = pluginServerFixture()
    const manager = createTurnSnapshotManager({ provider, engines, shadowStore: store, cache })

    try {
      const resolved = (await engines.resolve(repo))!.repo

      // I1: Restore colliding with ignored file and oversized file preserves exact bytes in safety checkpoint.
      await writeFile(path.join(repo, 'draft.txt'), 'small')
      const snapDraft = await store.captureWorktreeTree(resolved, {
        maxFiles: 1000,
        timeoutMs: 5000,
        maxUntrackedFileBytes: 1024
      })
      const cpDraft = await store.createCheckpoint(resolved, {
        sessionId: 'sess-safe',
        checkpointId: 'cp-draft',
        treeOid: snapDraft.treeOid
      })

      // Case 1a: draft.txt becomes .gitignore'd and edited.
      await writeFile(path.join(repo, '.gitignore'), 'ignored.log\ndraft.txt\n')
      await writeFile(path.join(repo, 'draft.txt'), 'private-ignored-content')
      const resIgnored = await store.restoreCheckpoint(resolved, {
        sessionId: 'sess-safe',
        checkpointId: cpDraft.checkpointId,
        maxUntrackedFileBytes: 1024
      })
      expect(await readFile(path.join(repo, 'draft.txt'), 'utf8')).toBe('small')
      // Restoring the safety checkpoint must recover the exact ignored content!
      await store.restoreCheckpoint(resolved, {
        sessionId: 'sess-safe',
        checkpointId: resIgnored.safetyCheckpoint.checkpointId,
        maxUntrackedFileBytes: 1024
      })
      expect(await readFile(path.join(repo, 'draft.txt'), 'utf8')).toBe('private-ignored-content')

      // Case 1b: draft.txt is unignored and grows above cap (2048 > 1024).
      await writeFile(path.join(repo, '.gitignore'), 'ignored.log\n')
      const oversizedPayload = 'Z'.repeat(2048)
      await writeFile(path.join(repo, 'draft.txt'), oversizedPayload)
      const resBig = await store.restoreCheckpoint(resolved, {
        sessionId: 'sess-safe',
        checkpointId: cpDraft.checkpointId,
        maxUntrackedFileBytes: 1024
      })
      expect(await readFile(path.join(repo, 'draft.txt'), 'utf8')).toBe('small')
      await store.restoreCheckpoint(resolved, {
        sessionId: 'sess-safe',
        checkpointId: resBig.safetyCheckpoint.checkpointId,
        maxUntrackedFileBytes: 1024
      })
      expect(await readFile(path.join(repo, 'draft.txt'), 'utf8')).toBe(oversizedPayload)
      await rm(path.join(repo, 'draft.txt'))

      // I2: Oversized untracked file present alongside newly `git add`ed file & `git mv` rename.
      await writeFile(path.join(repo, 'big-artifact.bin'), 'B'.repeat(2048))
      await writeFile(path.join(repo, 'brand-new.txt'), 'added\n')
      sh(repo, 'add', 'brand-new.txt')
      sh(repo, 'mv', 'keep.txt', 'moved.txt')
      const snapWithBig = await store.captureWorktreeTree(resolved, {
        maxFiles: 1000,
        timeoutMs: 5000,
        maxUntrackedFileBytes: 1024
      })
      expect(snapWithBig.skippedOversizedPaths).toEqual(['big-artifact.bin'])
      const treeFiles = sh(snapWithBig.shadowRepoDir, 'ls-tree', '-r', '--name-only', snapWithBig.treeOid).split('\n')
      expect(treeFiles).toContain('brand-new.txt')
      expect(treeFiles).toContain('moved.txt')
      expect(treeFiles).not.toContain('keep.txt')
      expect(treeFiles).not.toContain('big-artifact.bin')

      // Cleanup staged ops back to HEAD.
      sh(repo, 'reset', '--hard', 'HEAD')
      await rm(path.join(repo, 'big-artifact.bin'), { force: true })

      // I3: Warm index drops newly ignored and newly oversized files.
      await writeFile(path.join(repo, 'tool.txt'), 'small-tool')
      const snapTool1 = await store.captureWorktreeTree(resolved, {
        maxFiles: 1000,
        timeoutMs: 5000,
        maxUntrackedFileBytes: 1024
      })
      expect(sh(snapTool1.shadowRepoDir, 'ls-tree', '--name-only', snapTool1.treeOid).split('\n')).toContain('tool.txt')

      await writeFile(path.join(repo, '.gitignore'), 'ignored.log\ntool.txt\n')
      await writeFile(path.join(repo, 'tool.txt'), 'secret-after-ignore')
      const snapToolIgnored = await store.captureWorktreeTree(resolved, {
        maxFiles: 1000,
        timeoutMs: 5000,
        maxUntrackedFileBytes: 1024
      })
      expect(
        sh(snapToolIgnored.shadowRepoDir, 'ls-tree', '--name-only', snapToolIgnored.treeOid).split('\n')
      ).not.toContain('tool.txt')

      await writeFile(path.join(repo, '.gitignore'), 'ignored.log\n')
      await writeFile(path.join(repo, 'tool.txt'), 'small-again')
      await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000, maxUntrackedFileBytes: 1024 })
      await writeFile(path.join(repo, 'tool.txt'), 'X'.repeat(2048))
      const snapToolGrew = await store.captureWorktreeTree(resolved, {
        maxFiles: 1000,
        timeoutMs: 5000,
        maxUntrackedFileBytes: 1024
      })
      expect(snapToolGrew.skippedOversizedPaths).toEqual(['tool.txt'])
      expect(sh(snapToolGrew.shadowRepoDir, 'ls-tree', '--name-only', snapToolGrew.treeOid).split('\n')).not.toContain(
        'tool.txt'
      )
      await rm(path.join(repo, 'tool.txt'))

      // I4: Executable-bit change and cap change invalidate fingerprint reuse.
      if (process.platform !== 'win32') {
        await writeFile(path.join(repo, 'a.txt'), 'script-body\n')
        const snapMode1 = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
        await chmod(path.join(repo, 'a.txt'), 0o755)
        const snapMode2 = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
        expect(snapMode2.treeOid).not.toBe(snapMode1.treeOid)
        expect(sh(snapMode2.shadowRepoDir, 'ls-tree', snapMode2.treeOid, 'a.txt')).toContain('100755')
        await chmod(path.join(repo, 'a.txt'), 0o644)
      }
      await writeFile(path.join(repo, 'cap.bin'), 'C'.repeat(2048))
      const snapHighCap = await store.captureWorktreeTree(resolved, {
        maxFiles: 1000,
        timeoutMs: 5000,
        maxUntrackedFileBytes: 4096
      })
      expect(snapHighCap.skippedOversizedPaths).toEqual([])
      const snapLowCap = await store.captureWorktreeTree(resolved, {
        maxFiles: 1000,
        timeoutMs: 5000,
        maxUntrackedFileBytes: 1024
      })
      expect(snapLowCap.skippedOversizedPaths).toEqual(['cap.bin'])
      expect(snapLowCap.treeOid).not.toBe(snapHighCap.treeOid)
      await rm(path.join(repo, 'cap.bin'))

      // I6: Staged addition deleted from disk (`AD`) does not fail turn capture.
      await writeFile(path.join(repo, 'ephemeral.txt'), 'temp\n')
      sh(repo, 'add', 'ephemeral.txt')
      await rm(path.join(repo, 'ephemeral.txt'))
      await writeFile(path.join(repo, 'a.txt'), 'edited-alongside-AD\n')
      const snapAd = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
      const adFiles = sh(snapAd.shadowRepoDir, 'ls-tree', '--name-only', snapAd.treeOid).split('\n')
      expect(adFiles).not.toContain('ephemeral.txt')
      expect(sh(snapAd.shadowRepoDir, 'show', `${snapAd.treeOid}:a.txt`)).toBe('edited-alongside-AD')
      sh(repo, 'reset', '--hard', 'HEAD')

      // I5: Checkpoint GC must NOT delete objects needed by retained turn snapshots or poison cache.
      await manager.onTurnBefore({
        timing: 'before-send',
        sessionId: 'sess-gc',
        workspacePath: repo,
        assistantMessageId: 'msg-gc-1'
      })
      await writeFile(path.join(repo, 'a.txt'), 'retained-turn-content\n')
      await manager.onTurnAfter({
        sessionId: 'sess-gc',
        workspacePath: repo,
        assistantMessageId: 'msg-gc-1',
        status: 'completed'
      })
      const gcTurns = await manager.listTurns(repo, { sessionId: 'sess-gc' })
      expect(gcTurns[0].completeness).toBe('complete')
      if (gcTurns[0].completeness !== 'complete') throw new Error('expected complete')

      await store.pruneCheckpoints(resolved, { maxPerSession: 0, runGc: true })
      const postGcDiff = await provider.getDiffSummary(repo, {
        kind: 'turn',
        assistantMessageId: 'msg-gc-1',
        beforeTreeOid: gcTurns[0].beforeTreeOid,
        afterTreeOid: gcTurns[0].afterTreeOid
      })
      expect(postGcDiff.map((f) => f.path)).toEqual(['a.txt'])
      const postGcCapture = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
      expect(sh(postGcCapture.shadowRepoDir, 'cat-file', '-t', postGcCapture.treeOid)).toBe('tree')

      // I9: A turn that ONLY creates an oversized untracked file marks completeness incomplete with skippedOversizedPaths.
      await manager.onTurnBefore({
        timing: 'before-send',
        sessionId: 'sess-cap-only',
        workspacePath: repo,
        assistantMessageId: 'msg-cap-only'
      })
      await writeFile(path.join(repo, 'only-huge.bin'), 'H'.repeat(2048))
      await manager.onTurnAfter({
        sessionId: 'sess-cap-only',
        workspacePath: repo,
        assistantMessageId: 'msg-cap-only',
        status: 'completed'
      })
      const capTurns = await manager.listTurns(repo, { sessionId: 'sess-cap-only' })
      expect(capTurns[0]).toMatchObject({
        completeness: 'incomplete',
        incompleteReason: 'baseline-skipped',
        skippedOversizedPaths: ['only-huge.bin']
      })

      // I8: SHA-256 repository initializes a SHA-256 shadow repo and captures clean & dirty snapshots cleanly.
      const sha256Repo = path.join(tmp, 'sha256-repo')
      sh(tmp, 'init', '--object-format=sha256', '-b', 'main', sha256Repo)
      sh(sha256Repo, 'config', 'maintenance.auto', 'false')
      await writeFile(path.join(sha256Repo, 'hello.txt'), 'sha256-v1\n')
      sh(sha256Repo, 'add', '.')
      sh(sha256Repo, 'commit', '-m', 'init sha256')
      const resolved256 = (await resolveRepoFast(baseGit, sha256Repo))!
      const clean256 = await store.captureWorktreeTree(resolved256, { maxFiles: 1000, timeoutMs: 5000 })
      expect(clean256.treeOid).toHaveLength(64)
      await writeFile(path.join(sha256Repo, 'hello.txt'), 'sha256-v2\n')
      const dirty256 = await store.captureWorktreeTree(resolved256, { maxFiles: 1000, timeoutMs: 5000 })
      expect(dirty256.treeOid).toHaveLength(64)
      expect(dirty256.treeOid).not.toBe(clean256.treeOid)
    } finally {
      engines.dispose()
    }
  })

  it('protects file-vs-directory shape collisions in safety checkpoint and runs throttled idle shadow GC after turn eviction', async () => {
    const engines = new RepoEngineRegistry(baseGit)
    const store = new ShadowCheckpointStore(baseGit, { checkpointsRoot, shadowIndexRoot }, engines)

    try {
      const resolved = (await engines.resolve(repo))!.repo

      // Case A: Target checkpoint has nested `shapeDir/nested.txt`; disk later replaces `shapeDir` with an oversized regular file.
      await mkdir(path.join(repo, 'shapeDir'), { recursive: true })
      await writeFile(path.join(repo, 'shapeDir', 'nested.txt'), 'nested-v1\n')
      // Case B: Target checkpoint has regular file `shapeBox`; disk later replaces `shapeBox` with a directory holding ignored + oversized files.
      await writeFile(path.join(repo, 'shapeBox'), 'box-file-v1\n')
      const snapShape = await store.captureWorktreeTree(resolved, {
        maxFiles: 1000,
        timeoutMs: 5000,
        maxUntrackedFileBytes: 1024
      })
      const cpShape = await store.createCheckpoint(resolved, {
        sessionId: 'sess-shape',
        checkpointId: 'cp-shape',
        treeOid: snapShape.treeOid
      })

      // Replace `shapeDir/` with an oversized regular file `shapeDir`.
      await rm(path.join(repo, 'shapeDir'), { recursive: true, force: true })
      const oversizedDirFile = 'D'.repeat(2048)
      await writeFile(path.join(repo, 'shapeDir'), oversizedDirFile)

      // Replace regular file `shapeBox` with a directory containing ignored + oversized files.
      await rm(path.join(repo, 'shapeBox'), { force: true })
      await mkdir(path.join(repo, 'shapeBox'), { recursive: true })
      await writeFile(path.join(repo, '.gitignore'), 'ignored.log\nshapeBox/secret.log\n')
      await writeFile(path.join(repo, 'shapeBox', 'secret.log'), 'precious-ignored-in-dir\n')
      const oversizedInDir = 'B'.repeat(2048)
      await writeFile(path.join(repo, 'shapeBox', 'huge.bin'), oversizedInDir)

      const restored = await store.restoreCheckpoint(resolved, {
        sessionId: 'sess-shape',
        checkpointId: cpShape.checkpointId,
        maxUntrackedFileBytes: 1024
      })
      expect(await readFile(path.join(repo, 'shapeDir', 'nested.txt'), 'utf8')).toBe('nested-v1\n')
      expect(await readFile(path.join(repo, 'shapeBox'), 'utf8')).toBe('box-file-v1\n')

      // Restoring the pre-restore safety checkpoint must recover BOTH colliding shapes byte-for-byte!
      await store.restoreCheckpoint(resolved, {
        sessionId: 'sess-shape',
        checkpointId: restored.safetyCheckpoint.checkpointId,
        maxUntrackedFileBytes: 1024
      })
      expect(await readFile(path.join(repo, 'shapeDir'), 'utf8')).toBe(oversizedDirFile)
      expect(await readFile(path.join(repo, 'shapeBox', 'secret.log'), 'utf8')).toBe('precious-ignored-in-dir\n')
      expect(await readFile(path.join(repo, 'shapeBox', 'huge.bin'), 'utf8')).toBe(oversizedInDir)

      // Throttled shadow GC reclaims released turn trees while keeping anchored turns & user objects intact.
      await rm(path.join(repo, 'shapeDir'), { force: true })
      await rm(path.join(repo, 'shapeBox'), { recursive: true, force: true })
      await writeFile(path.join(repo, 'a.txt'), 'anchored-turn\n')
      const snapAnchored = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
      await store.anchorTurnTrees(resolved, 'turn-keep', [snapAnchored.treeOid])

      await writeFile(path.join(repo, 'a.txt'), 'evicted-turn\n')
      const snapEvicted = await store.captureWorktreeTree(resolved, { maxFiles: 1000, timeoutMs: 5000 })
      await store.anchorTurnTrees(resolved, 'turn-evict', [snapEvicted.treeOid])
      await store.releaseTurnTrees(resolved, ['turn-evict'])

      const userObjectsBefore = await listFilesRecursive(path.join(repo, '.git', 'objects'))
      const ran1 = await store.gcShadowRepo(resolved, { now: 1_000_000, minIntervalMs: 60_000 })
      expect(ran1).toBe(true)
      // Throttled inside minIntervalMs.
      const ran2 = await store.gcShadowRepo(resolved, { now: 1_005_000, minIntervalMs: 60_000 })
      expect(ran2).toBe(false)
      // Anchored turn tree still exists; evicted unreferenced tree was reclaimed; user objects untouched.
      expect(sh(snapAnchored.shadowRepoDir, 'cat-file', '-t', snapAnchored.treeOid)).toBe('tree')
      expect(() => sh(snapEvicted.shadowRepoDir, 'cat-file', '-t', snapEvicted.treeOid)).toThrow()
      expect(await listFilesRecursive(path.join(repo, '.git', 'objects'))).toEqual(userObjectsBefore)
    } finally {
      engines.dispose()
    }
  })
})
