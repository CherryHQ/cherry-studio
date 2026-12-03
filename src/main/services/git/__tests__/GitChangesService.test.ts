import '@data/services/AgentSessionMessageService'
import '@data/services/AgentTaskService'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { agentWorkspaceWorktreeService } from '@data/services/AgentWorkspaceWorktreeService'
import { gitChangesErrorCodes } from '@shared/ipc/errors/gitChanges'

import { MAX_AI_COMMIT_DIFF_CHARS } from '../gitDiff'
import { createGitChangesService, type GitChangesGenerateTextInput, gitCli } from '../index'

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function initRepo(dir: string, options: { commit?: boolean } = {}): Promise<void> {
  await gitCli.exec(['init', '-b', 'main'], { cwd: dir })
  await gitCli.exec(['config', 'user.name', 'Cherry Test'], { cwd: dir })
  await gitCli.exec(['config', 'user.email', 'test@cherry-ai.test'], { cwd: dir })
  await writeFile(path.join(dir, 'README.md'), '# Repo\n', 'utf8')
  await writeFile(path.join(dir, 'keep.txt'), 'line1\nline2\n', 'utf8')
  if (options.commit !== false) {
    await gitCli.exec(['add', 'README.md', 'keep.txt'], { cwd: dir })
    await gitCli.exec(['commit', '-m', 'initial commit'], { cwd: dir })
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('GitChangesService', () => {
  const dbh = setupTestDatabase()

  function seedWorkspace(dir: string, name = 'Repo Workspace') {
    return agentWorkspaceService.findOrCreateByPathTx(dbh.db, dir, { name })
  }

  it('returns isGitRepo=false on non-Git folder and status/branches on Git repos', async () => {
    const root = await createTempDir('cherry-changes-status-')
    const plainDir = path.join(root, 'plain')
    const gitDir = path.join(root, 'git-repo')
    await mkdir(plainDir, { recursive: true })
    await mkdir(gitDir, { recursive: true })
    await initRepo(gitDir)

    const plainWs = seedWorkspace(plainDir, 'Plain')
    const gitWs = seedWorkspace(gitDir, 'Git')
    const service = createGitChangesService({ gitCli, isSessionBusy: () => false })

    const plainStatus = await service.getStatus(plainWs.id)
    expect(plainStatus.isGitRepo).toBe(false)
    expect(plainStatus.files).toEqual([])

    await writeFile(path.join(gitDir, 'README.md'), '# Updated\n', 'utf8')
    await writeFile(path.join(gitDir, 'scratch.txt'), 'temp\n', 'utf8')

    const status = await service.getStatus(gitWs.id)
    expect(status.isGitRepo).toBe(true)
    expect(status.gitAvailable).toBe(true)
    expect(status.branch).toBe('main')
    expect(status.isUnborn).toBe(false)
    expect(status.files.map((f) => f.path)).toEqual(['README.md', 'scratch.txt'])
  })

  it('computes unified diffs and falls back to summaryOnly for binary, >1MB, and >5000-line files', async () => {
    const repoDir = await createTempDir('cherry-changes-diff-')
    await initRepo(repoDir)
    const ws = seedWorkspace(repoDir)
    const service = createGitChangesService({ gitCli, isSessionBusy: () => false })

    await writeFile(path.join(repoDir, 'README.md'), '# Repo\nAdded line\n', 'utf8')
    await writeFile(path.join(repoDir, 'untracked.txt'), 'hello\nworld\n', 'utf8')
    await writeFile(path.join(repoDir, 'image.bin'), Buffer.from([0x89, 0x50, 0x00, 0x01]))
    await writeFile(path.join(repoDir, 'huge.txt'), 'x'.repeat(1024 * 1024 + 64), 'utf8')
    await writeFile(
      path.join(repoDir, 'many-lines.txt'),
      Array.from({ length: 5005 }, (_, i) => `line-${i}`).join('\n'),
      'utf8'
    )

    const trackedDiff = await service.getFileDiff(ws.id, 'README.md')
    expect(trackedDiff.summaryOnly).toBe(false)
    expect(trackedDiff.patch).toContain('+Added line')
    expect(trackedDiff.additions).toBe(1)

    const untrackedDiff = await service.getFileDiff(ws.id, 'untracked.txt')
    expect(untrackedDiff.summaryOnly).toBe(false)
    expect(untrackedDiff.isUntracked).toBe(true)
    expect(untrackedDiff.patch).toContain('+++ b/untracked.txt')
    expect(untrackedDiff.additions).toBe(2)

    expect((await service.getFileDiff(ws.id, 'image.bin')).summaryReason).toBe('binary')
    expect((await service.getFileDiff(ws.id, 'huge.txt')).summaryReason).toBe('too_large')
    expect((await service.getFileDiff(ws.id, 'many-lines.txt')).summaryReason).toBe('too_many_lines')

    await expect(service.getFileDiff(ws.id, '../outside.txt')).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_INVALID_PATH
    })
  })

  it('performs three-way undo (restore HEAD, unstage+trash staged new, trash untracked) safely', async () => {
    const repoDir = await createTempDir('cherry-changes-undo-')
    await initRepo(repoDir)
    const ws = seedWorkspace(repoDir)

    const trashed: string[] = []
    const service = createGitChangesService({
      gitCli,
      trashItem: async (target) => {
        trashed.push(path.basename(target))
        await rm(target, { recursive: true, force: true })
      },
      isSessionBusy: () => false
    })

    // 1. Tracked modification + staged modification -> git restore
    await writeFile(path.join(repoDir, 'README.md'), 'changed content\n', 'utf8')
    await gitCli.exec(['add', 'README.md'], { cwd: repoDir })

    // 2. Index-only new file (A) -> git rm --cached + trashItem
    await writeFile(path.join(repoDir, 'staged-new.txt'), 'staged new\n', 'utf8')
    await gitCli.exec(['add', 'staged-new.txt'], { cwd: repoDir })

    // 3. Untracked file -> trashItem only
    await writeFile(path.join(repoDir, 'untracked-new.txt'), 'untracked\n', 'utf8')

    const r1 = await service.undoFile(ws.id, 'README.md')
    expect(r1.strategy).toBe('restore_head')
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('# Repo\n')

    const r2 = await service.undoFile(ws.id, 'staged-new.txt')
    expect(r2.strategy).toBe('unstage_and_trash')

    const r3 = await service.undoFile(ws.id, 'untracked-new.txt')
    expect(r3.strategy).toBe('trash_untracked')

    expect(trashed).toEqual(['staged-new.txt', 'untracked-new.txt'])
    const statusAfter = await service.getStatus(ws.id)
    expect(statusAfter.files).toEqual([])
  })

  it('treats pathspec-magic file names literally for undo and partial commit', async () => {
    const repoDir = await createTempDir('cherry-changes-literal-')
    await initRepo(repoDir)
    const ws = seedWorkspace(repoDir)
    const service = createGitChangesService({ gitCli, isSessionBusy: () => false })

    // Commit sibling files whose names collide as git pathspecs (`[id].tsx` globs onto `i.tsx`).
    await writeFile(path.join(repoDir, '[id].tsx'), 'original-id\n', 'utf8')
    await writeFile(path.join(repoDir, 'i.tsx'), 'original-i\n', 'utf8')
    await gitCli.exec(['add', '--', '[id].tsx', 'i.tsx'], { cwd: repoDir })
    await gitCli.exec(['commit', '-m', 'add sibling files'], { cwd: repoDir })

    // Edit both, then undo only `[id].tsx`: the `i.tsx` edit must survive.
    await writeFile(path.join(repoDir, '[id].tsx'), 'edited-id\n', 'utf8')
    await writeFile(path.join(repoDir, 'i.tsx'), 'edited-i\n', 'utf8')
    const undoResult = await service.undoFile(ws.id, '[id].tsx')
    expect(undoResult.strategy).toBe('restore_head')
    expect(await readFile(path.join(repoDir, '[id].tsx'), 'utf8')).toBe('original-id\n')
    expect(await readFile(path.join(repoDir, 'i.tsx'), 'utf8')).toBe('edited-i\n')

    // Commit only `[x].ts` while `x.ts` is edited: the unchecked sibling must stay uncommitted.
    await service.undoFile(ws.id, 'i.tsx')
    await writeFile(path.join(repoDir, '[x].ts'), 'original-x\n', 'utf8')
    await writeFile(path.join(repoDir, 'x.ts'), 'original-x2\n', 'utf8')
    await gitCli.exec(['add', '--', '[x].ts', 'x.ts'], { cwd: repoDir })
    await gitCli.exec(['commit', '-m', 'add x files'], { cwd: repoDir })

    await writeFile(path.join(repoDir, '[x].ts'), 'edited-x\n', 'utf8')
    await writeFile(path.join(repoDir, 'x.ts'), 'edited-x2\n', 'utf8')
    const committed = await service.commit({
      workspaceId: ws.id,
      message: 'update [x].ts only',
      paths: [{ path: '[x].ts' }]
    })
    expect(committed.committedPaths).toEqual(['[x].ts'])
    const status = await service.getStatus(ws.id)
    expect(status.files.map((file) => file.path)).toEqual(['x.ts'])
  })

  it('commits only checked paths while preserving unchecked staged changes and handling renames and mixed warnings', async () => {
    const repoDir = await createTempDir('cherry-changes-commit-')
    await initRepo(repoDir)
    const ws = seedWorkspace(repoDir)
    const service = createGitChangesService({ gitCli, isSessionBusy: () => false })

    // Stage an unrelated change to README.md (must remain staged after partial commit of keep.txt)
    await writeFile(path.join(repoDir, 'README.md'), '# Unrelated staged\n', 'utf8')
    await gitCli.exec(['add', 'README.md'], { cwd: repoDir })

    // Mixed staged + unstaged change in keep.txt -> triggers warning unless allowMixedStaged=true
    await writeFile(path.join(repoDir, 'keep.txt'), 'line1\nline2\nstaged-edit\n', 'utf8')
    await gitCli.exec(['add', 'keep.txt'], { cwd: repoDir })
    await writeFile(path.join(repoDir, 'keep.txt'), 'line1\nline2\nstaged-edit\nunstaged-edit\n', 'utf8')

    await expect(
      service.commit({
        workspaceId: ws.id,
        message: 'update keep',
        paths: [{ path: 'keep.txt' }]
      })
    ).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_MIXED_STAGED_WARNING
    })

    const committed = await service.commit({
      workspaceId: ws.id,
      message: 'update keep',
      paths: [{ path: 'keep.txt' }],
      allowMixedStaged: true
    })
    expect(committed.committedPaths).toEqual(['keep.txt'])

    // README.md must remain staged and uncommitted!
    const statusMid = await service.getStatus(ws.id)
    expect(statusMid.files).toHaveLength(1)
    expect(statusMid.files[0]).toMatchObject({
      path: 'README.md',
      hasStagedChanges: true,
      hasUnstagedChanges: false
    })

    // Rename keep.txt -> renamed.txt and commit only the rename while README.md remains staged
    await gitCli.exec(['mv', 'keep.txt', 'renamed.txt'], { cwd: repoDir })
    const renamedCommit = await service.commit({
      workspaceId: ws.id,
      message: 'rename keep to renamed',
      paths: [{ path: 'renamed.txt', oldPath: 'keep.txt' }]
    })
    expect(renamedCommit.committedPaths).toEqual(['renamed.txt'])

    const statusEnd = await service.getStatus(ws.id)
    expect(statusEnd.files.map((f) => f.path)).toEqual(['README.md'])
  })

  it('blocks partial commits during MERGE_HEAD and supports unborn HEAD commits', async () => {
    const repoDir = await createTempDir('cherry-changes-merge-')
    await initRepo(repoDir)
    const ws = seedWorkspace(repoDir)
    const service = createGitChangesService({ gitCli, isSessionBusy: () => false })

    await writeFile(path.join(repoDir, 'README.md'), 'merged change\n', 'utf8')
    await writeFile(path.join(repoDir, 'keep.txt'), 'other change\n', 'utf8')
    await writeFile(path.join(repoDir, '.git/MERGE_HEAD'), '0000000000000000000000000000000000000000\n', 'utf8')

    await expect(
      service.commit({
        workspaceId: ws.id,
        message: 'partial during merge',
        paths: [{ path: 'README.md' }]
      })
    ).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_MERGE_IN_PROGRESS
    })

    // Also verify unborn-HEAD partial commit preserves unchecked staged file
    const unbornDir = await createTempDir('cherry-changes-unborn-')
    await initRepo(unbornDir, { commit: false })
    const unbornWs = seedWorkspace(unbornDir, 'Unborn')
    await gitCli.exec(['add', 'README.md', 'keep.txt'], { cwd: unbornDir })

    const firstCommit = await service.commit({
      workspaceId: unbornWs.id,
      message: 'initial README only',
      paths: [{ path: 'README.md' }]
    })
    expect(firstCommit.committedPaths).toEqual(['README.md'])
    const remaining = await service.getStatus(unbornWs.id)
    expect(remaining.isUnborn).toBe(false)
    expect(remaining.files.map((f) => f.path)).toEqual(['keep.txt'])
  })

  it('truncates diffs at 20k chars when generating AI commit messages', async () => {
    const repoDir = await createTempDir('cherry-changes-ai-')
    await initRepo(repoDir)
    const ws = seedWorkspace(repoDir)

    await writeFile(path.join(repoDir, 'large-diff.txt'), `${'line content 1234567890\n'.repeat(1200)}`, 'utf8')

    const promptSpy = vi.fn<(input: GitChangesGenerateTextInput) => Promise<string>>(
      async () => '```\nfeat: add large text fixture\n```'
    )
    const service = createGitChangesService({
      gitCli,
      generateText: promptSpy,
      isSessionBusy: () => false
    })

    const result = await service.generateCommitMessage({
      workspaceId: ws.id,
      paths: [{ path: 'large-diff.txt' }],
      modelId: 'openai::gpt-5'
    })

    expect(result.truncated).toBe(true)
    expect(result.message).toBe('feat: add large text fixture')
    const sentPrompt = promptSpy.mock.calls[0]?.[0]?.prompt ?? ''
    expect(sentPrompt).toContain('large-diff.txt')
    expect(sentPrompt.length).toBeLessThanOrEqual(MAX_AI_COMMIT_DIFF_CHARS + 120)
  })

  it('pushes to local bare remote and maps missing remote / non-fast-forward errors', async () => {
    const root = await createTempDir('cherry-changes-push-')
    const bareDir = path.join(root, 'remote.git')
    const cloneADir = path.join(root, 'clone-a')
    const cloneBDir = path.join(root, 'clone-b')
    await mkdir(bareDir, { recursive: true })
    await mkdir(cloneADir, { recursive: true })
    await initRepo(cloneADir)
    await gitCli.exec(['init', '--bare', '-b', 'main', bareDir], { cwd: root })

    const ws = seedWorkspace(cloneADir)
    const service = createGitChangesService({ gitCli, isSessionBusy: () => false })

    // No remote configured -> GIT_CHANGES_PUSH_NO_REMOTE
    await expect(service.push({ workspaceId: ws.id })).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_PUSH_NO_REMOTE
    })

    await gitCli.exec(['remote', 'add', 'origin', bareDir], { cwd: cloneADir })
    const pushRes = await service.push({ workspaceId: ws.id })
    expect(pushRes.remote).toBe('origin')
    expect(pushRes.branch).toBe('main')

    // Advance bare remote from cloneB, then push diverging commit from cloneA -> non-fast-forward
    await gitCli.exec(['clone', bareDir, cloneBDir], { cwd: root })
    await gitCli.exec(['config', 'user.name', 'Cherry B'], { cwd: cloneBDir })
    await gitCli.exec(['config', 'user.email', 'b@cherry-ai.test'], { cwd: cloneBDir })
    await writeFile(path.join(cloneBDir, 'README.md'), 'from b\n', 'utf8')
    await gitCli.exec(['commit', '-am', 'commit b'], { cwd: cloneBDir })
    await gitCli.exec(['push'], { cwd: cloneBDir })

    await writeFile(path.join(cloneADir, 'keep.txt'), 'diverged a\n', 'utf8')
    await gitCli.exec(['commit', '-am', 'commit a'], { cwd: cloneADir })

    await expect(service.push({ workspaceId: ws.id })).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_PUSH_NON_FAST_FORWARD
    })
  })

  it('switches and creates branches safely and guards against busy turns, dirty trees, and syncs worktree metadata', async () => {
    const repoDir = await createTempDir('cherry-changes-branch-')
    await initRepo(repoDir)

    const ws = agentWorkspaceService.createWorktreeWorkspaceTx(dbh.db, { name: 'WT Repo', path: repoDir })
    agentWorkspaceWorktreeService.createTx(dbh.db, {
      workspaceId: ws.id,
      parentWorkspaceId: null,
      repoCommonDir: path.join(repoDir, '.git'),
      branch: 'main',
      baseRef: 'main',
      branchCreatedByCherry: true
    })

    let busy = true
    const service = createGitChangesService({
      gitCli,
      listSessionIdsByWorkspace: () => ['session-1'],
      isSessionBusy: () => busy
    })

    await expect(service.switchBranch({ workspaceId: ws.id, branch: 'feat/new', create: true })).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_BRANCH_ACTIVE_TURN
    })

    busy = false
    await writeFile(path.join(repoDir, 'README.md'), 'dirty tracked\n', 'utf8')
    await expect(service.switchBranch({ workspaceId: ws.id, branch: 'feat/new', create: true })).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY
    })

    // dirtyStrategy: 'carry' preserves dirty changes onto the newly created branch.
    const carried = await service.switchBranch({
      workspaceId: ws.id,
      branch: 'feat/carry',
      create: true,
      dirtyStrategy: 'carry'
    })
    expect(carried).toEqual({ branch: 'feat/carry', created: true })
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('dirty tracked\n')

    // dirtyStrategy: 'stash' stashes tracked + untracked edits, switches cleanly, and keeps stash on stack.
    await writeFile(path.join(repoDir, 'untracked-note.md'), 'stash me too\n', 'utf8')
    const stashedSwitch = await service.switchBranch({
      workspaceId: ws.id,
      branch: 'main',
      dirtyStrategy: 'stash'
    })
    expect(stashedSwitch).toEqual({ branch: 'main', created: false, stashed: true })
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('# Repo\n')
    const statusWithStash = await service.getStatus(ws.id)
    expect(statusWithStash.stashes).toHaveLength(1)
    expect(statusWithStash.stashes?.[0]).toMatchObject({
      ref: 'stash@{0}',
      message: expect.stringContaining('cherry: auto-stash before switching to main')
    })

    await expect(service.stashPop(ws.id, 'bad-ref')).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_STASH_INVALID_REF
    })

    // stashPop restores both tracked edits and untracked files, and clears the stash stack.
    await expect(service.stashPop(ws.id, 'stash@{0}')).resolves.toEqual({ ref: 'stash@{0}' })
    expect(await readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('dirty tracked\n')
    expect(await readFile(path.join(repoDir, 'untracked-note.md'), 'utf8')).toBe('stash me too\n')
    expect((await service.getStatus(ws.id)).stashes).toEqual([])

    // Re-stash and verify stashDrop permanently removes the stash entry without restoring changes.
    await service.switchBranch({ workspaceId: ws.id, branch: 'feat/carry', dirtyStrategy: 'stash' })
    expect((await service.getStatus(ws.id)).stashes).toHaveLength(1)
    await expect(service.stashDrop(ws.id, 'stash@{0}')).resolves.toEqual({ ref: 'stash@{0}' })
    expect((await service.getStatus(ws.id)).stashes).toEqual([])
    await service.switchBranch({ workspaceId: ws.id, branch: 'main' })
    await gitCli.exec(['branch', '-D', 'feat/carry'], { cwd: repoDir })

    await expect(
      service.switchBranch({ workspaceId: ws.id, branch: 'invalid branch name', create: true })
    ).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_BRANCH_INVALID
    })

    const created = await service.switchBranch({ workspaceId: ws.id, branch: 'feat/new', create: true })
    expect(created).toEqual({ branch: 'feat/new', created: true })
    expect(agentWorkspaceWorktreeService.getByWorkspaceId(ws.id)).toMatchObject({
      branch: 'feat/new',
      branchCreatedByCherry: true
    })

    await expect(service.switchBranch({ workspaceId: ws.id, branch: 'feat/new', create: true })).rejects.toMatchObject({
      code: gitChangesErrorCodes.GIT_CHANGES_BRANCH_EXISTS
    })

    const switchedBack = await service.switchBranch({ workspaceId: ws.id, branch: 'main' })
    expect(switchedBack).toEqual({ branch: 'main', created: false })
    expect(agentWorkspaceWorktreeService.getByWorkspaceId(ws.id)).toMatchObject({
      branch: 'main',
      branchCreatedByCherry: false
    })

    // A remote-tracking switch checks out a local branch: store that name, not the remote ref, and drop ownership.
    const bareDir = await createTempDir('cherry-changes-bare-')
    await gitCli.exec(['init', '--bare', bareDir], { cwd: os.tmpdir() })
    await gitCli.exec(['remote', 'add', 'origin', bareDir], { cwd: repoDir })
    await gitCli.exec(['push', 'origin', 'main', 'feat/new'], { cwd: repoDir })
    await gitCli.exec(['branch', '-D', 'feat/new'], { cwd: repoDir })

    const remoteSwitch = await service.switchBranch({ workspaceId: ws.id, branch: 'origin/feat/new' })
    expect(remoteSwitch).toEqual({ branch: 'feat/new', created: false })
    expect(agentWorkspaceWorktreeService.getByWorkspaceId(ws.id)).toMatchObject({
      branch: 'feat/new',
      branchCreatedByCherry: false
    })
  })
})
