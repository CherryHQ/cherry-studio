import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'

import '@data/services/AgentSessionMessageService'
import '@data/services/AgentTaskService'

import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceWorktreeTable } from '@data/db/schemas/agentWorkspaceWorktree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { agentWorkspaceWorktreeService } from '@data/services/AgentWorkspaceWorktreeService'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { gitWorktreeErrorCodes } from '@shared/ipc/errors/gitWorktree'

import { createGitCli, GitWorktreeService, gitCli } from '../index'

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
  await writeFile(path.join(dir, '.gitignore'), '.env\n')
  await writeFile(path.join(dir, 'README.md'), '# Repo\n')
  await gitCli.exec(['add', '.gitignore', 'README.md'], { cwd: dir })
  await gitCli.exec(['commit', '-m', 'initial commit'], { cwd: dir })
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  BaseService.resetInstances()
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('GitWorktreeService', () => {
  const dbh = setupTestDatabase()

  function seedAgent(agentId = 'agent-1'): string {
    dbh.db
      .insert(agentTable)
      .values({
        id: agentId,
        type: 'pi',
        name: 'Test Agent',
        instructions: 'Help user',
        orderKey: 'a0'
      })
      .run()
    return agentId
  }

  function createService(
    managedRoot: string,
    overrides: {
      isSessionBusy?: (sessionId: string) => boolean
      getBranchPrefix?: () => string
      getAutoCleanDeleteBranch?: () => boolean
    } = {}
  ): GitWorktreeService {
    BaseService.resetInstances()
    return new GitWorktreeService({
      gitCli,
      getWorktreesRoot: () => managedRoot,
      getBranchPrefix: overrides.getBranchPrefix,
      getAutoCleanDeleteBranch: overrides.getAutoCleanDeleteBranch ?? (() => false),
      isSessionBusy: overrides.isSessionBusy ?? (() => false),
      onCreateProgress: () => {}
    })
  }

  it('inspectWorkspace skips git binary on non-Git directories and reports branches for Git repos', async () => {
    const root = await createTempDir('cherry-wt-inspect-')
    const nonGit = path.join(root, 'plain-dir')
    const gitRepo = path.join(root, 'git-repo')
    await mkdir(nonGit, { recursive: true })
    await mkdir(gitRepo, { recursive: true })
    await initCommittedRepo(gitRepo)

    const nonGitWs = agentWorkspaceService.findOrCreateByPath(nonGit)
    const gitWs = agentWorkspaceService.findOrCreateByPath(gitRepo)

    const resolveSpy = vi.fn(async () => ({
      available: true as const,
      executablePath: '/usr/bin/git',
      source: 'shell' as const
    }))
    const fakeResolver = { resolve: resolveSpy, reset: () => {} }
    BaseService.resetInstances()
    const guardedService = new GitWorktreeService({
      gitCli: createGitCli({ resolver: fakeResolver }),
      resolver: fakeResolver,
      getWorktreesRoot: () => path.join(root, 'worktrees'),
      isSessionBusy: () => false,
      onCreateProgress: () => {}
    })

    const plainInfo = await guardedService.inspectWorkspace(nonGitWs.id)
    expect(plainInfo.isGitRepo).toBe(false)
    expect(resolveSpy).not.toHaveBeenCalled()

    const service = createService(path.join(root, 'worktrees'))
    const gitInfo = await service.inspectWorkspace(gitWs.id)
    expect(gitInfo.isGitRepo).toBe(true)
    expect(gitInfo.gitAvailable).toBe(true)
    expect(gitInfo.hasCommits).toBe(true)
    expect(gitInfo.currentBranch).toBe('main')
    expect(gitInfo.defaultBaseRef).toBe('main')
    expect(gitInfo.defaultStoragePath).toMatch(
      new RegExp(`^${path.join(root, 'worktrees').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/git-repo-[0-9a-f]{8}$`)
    )
    expect(gitInfo.branches.some((b) => b.name === 'main' && b.isCurrent)).toBe(true)
  })

  it('creates an isolated worktree session with .worktreeinclude copies and links parent workspace in cursor queries', async () => {
    const root = await createTempDir('cherry-wt-create-')
    const repo = path.join(root, 'repo')
    const managedRoot = path.join(root, 'worktrees')
    await mkdir(repo, { recursive: true })
    await mkdir(managedRoot, { recursive: true })
    await initCommittedRepo(repo)
    await writeFile(path.join(repo, '.worktreeinclude'), '.env\n')
    await writeFile(path.join(repo, '.env'), 'SECRET=ok\n')

    const agentId = seedAgent()
    const parentWs = agentWorkspaceService.findOrCreateByPath(repo)
    const service = createService(managedRoot)

    const session = await service.createWorktreeSession({
      agentId,
      name: 'Worktree Session',
      workspace: {
        type: AGENT_WORKSPACE_TYPE.WORKTREE,
        parentWorkspaceId: parentWs.id,
        branch: 'feat/isolated'
      }
    })

    expect(session.workspace.type).toBe(AGENT_WORKSPACE_TYPE.WORKTREE)
    expect(session.workspace.path.startsWith(managedRoot)).toBe(true)
    expect(session.worktree?.branch).toBe('feat/isolated')
    expect(session.worktree?.baseRef).toBe('main')
    expect(session.worktree?.parentWorkspaceId).toBe(parentWs.id)
    expect(await pathExists(path.join(session.workspace.path, '.env'))).toBe(true)

    // Worktree workspace stays hidden from default user workspace listings.
    expect(agentWorkspaceService.list().map((w) => w.id)).toEqual([parentWs.id])

    // Sessions filtered by parent workspace include isolated child worktree sessions.
    const listed = agentSessionService.listByCursor({ workspaceId: parentWs.id, scope: 'ordinary' })
    expect(listed.items.map((s) => s.id)).toEqual([session.id])
  })

  it('deduplicates concurrent creation retries that share an operationId', async () => {
    const root = await createTempDir('cherry-wt-dedupe-')
    const repo = path.join(root, 'repo')
    const managedRoot = path.join(root, 'worktrees')
    await mkdir(repo, { recursive: true })
    await mkdir(managedRoot, { recursive: true })
    await initCommittedRepo(repo)

    const agentId = seedAgent()
    const parentWs = agentWorkspaceService.findOrCreateByPath(repo)
    const service = createService(managedRoot)
    const dto = {
      agentId,
      name: 'Retried Worktree',
      workspace: {
        type: AGENT_WORKSPACE_TYPE.WORKTREE,
        parentWorkspaceId: parentWs.id,
        branch: 'feat/retried',
        operationId: 'op-retried'
      }
    }

    const [first, second] = await Promise.all([service.createWorktreeSession(dto), service.createWorktreeSession(dto)])

    expect(second.id).toBe(first.id)
    expect(dbh.db.select().from(agentWorkspaceWorktreeTable).all()).toHaveLength(1)
    expect(agentSessionService.listByCursor({ workspaceId: parentWs.id, scope: 'ordinary' }).items).toHaveLength(1)
    const branches = await gitCli.exec(['branch', '--list', 'feat/retried'], { cwd: repo })
    expect(branches.stdout.trim().split('\n')).toHaveLength(1)
  })

  it('rolls back worktree checkout and newly created branch when DB persistence fails', async () => {
    const root = await createTempDir('cherry-wt-rollback-')
    const repo = path.join(root, 'repo')
    const managedRoot = path.join(root, 'worktrees')
    await mkdir(repo, { recursive: true })
    await mkdir(managedRoot, { recursive: true })
    await initCommittedRepo(repo)

    const agentId = seedAgent()
    const parentWs = agentWorkspaceService.findOrCreateByPath(repo)
    const service = createService(managedRoot)

    const createWorktreeSpy = vi.spyOn(agentWorkspaceWorktreeService, 'createTx').mockImplementationOnce(() => {
      throw new Error('simulated sqlite write failure')
    })

    await expect(
      service.createWorktreeSession({
        agentId,
        name: 'Will Fail',
        workspace: {
          type: AGENT_WORKSPACE_TYPE.WORKTREE,
          parentWorkspaceId: parentWs.id,
          branch: 'feat/rollback-branch'
        }
      })
    ).rejects.toThrow('simulated sqlite write failure')
    createWorktreeSpy.mockRestore()

    const branchesAfter = await gitCli.exec(['branch', '--list', 'feat/rollback-branch'], { cwd: repo })
    expect(branchesAfter.stdout.trim()).toBe('')

    const worktreeList = await gitCli.exec(['worktree', 'list', '--porcelain'], { cwd: repo })
    expect(worktreeList.stdout).not.toContain('feat/rollback-branch')
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual([])
    expect(dbh.db.select().from(agentWorkspaceWorktreeTable).all()).toEqual([])
  })

  it('enforces containment, active-turn, and dirty/unpushed force gates on removal while preserving session history', async () => {
    const root = await createTempDir('cherry-wt-remove-')
    const repo = path.join(root, 'repo')
    const managedRoot = path.join(root, 'worktrees')
    await mkdir(repo, { recursive: true })
    await mkdir(managedRoot, { recursive: true })
    await initCommittedRepo(repo)

    const agentId = seedAgent()
    const parentWs = agentWorkspaceService.findOrCreateByPath(repo)

    let busy = true
    const service = createService(managedRoot, { isSessionBusy: () => busy })

    const session = await service.createWorktreeSession({
      agentId,
      name: 'Guarded Session',
      workspace: {
        type: AGENT_WORKSPACE_TYPE.WORKTREE,
        parentWorkspaceId: parentWs.id,
        branch: 'feat/guarded'
      }
    })

    // 1. Refuse removal unconditionally while a turn is active.
    await expect(service.removeWorktree({ workspaceId: session.workspaceId, force: true })).rejects.toMatchObject({
      code: gitWorktreeErrorCodes.GIT_WORKTREE_ACTIVE_TURN
    })
    busy = false

    // 2. Refuse dirty / untracked worktree unless force is explicitly passed.
    await writeFile(path.join(session.workspace.path, 'dirty.txt'), 'uncommitted\n')
    const inspection = await service.inspectRemoval(session.workspaceId)
    expect(inspection.untrackedCount).toBe(1)
    expect(inspection.isClean).toBe(false)
    expect(inspection.canRemoveWithoutForce).toBe(false)

    await expect(service.removeWorktree({ workspaceId: session.workspaceId, force: false })).rejects.toMatchObject({
      code: gitWorktreeErrorCodes.GIT_WORKTREE_REQUIRES_FORCE
    })
    expect(await pathExists(session.workspace.path)).toBe(true)

    // 3. Forced removal deletes directory, stamps removedAt, preserves agent_workspace + session.
    const removed = await service.removeWorktree({
      workspaceId: session.workspaceId,
      force: true,
      deleteBranch: true
    })
    expect(removed.removed).toBe(true)
    expect(removed.branchDeleted).toBe(true)
    expect(await pathExists(session.workspace.path)).toBe(false)

    const reloaded = agentSessionService.getById(session.id)
    expect(reloaded.worktree?.removedAt).not.toBeNull()

    // 4. Purging the trashed session removes the now-unreferenced agent_workspace row.
    agentSessionService.delete(session.id, { permanent: false })
    agentSessionService.delete(session.id, { permanent: true })
    expect(
      dbh.db.select().from(agentWorkspaceTable).where(eq(agentWorkspaceTable.id, session.workspaceId)).all()
    ).toEqual([])
  })

  it('autoCleanIfCleanAndPushed removes clean pushed worktrees and preserves dirty ones', async () => {
    const root = await createTempDir('cherry-wt-autoclean-')
    const repo = path.join(root, 'repo')
    const bareRemote = path.join(root, 'remote.git')
    const managedRoot = path.join(root, 'worktrees')
    await mkdir(repo, { recursive: true })
    await mkdir(managedRoot, { recursive: true })
    await initCommittedRepo(repo)
    await gitCli.exec(['init', '--bare', bareRemote], { cwd: root })
    await gitCli.exec(['remote', 'add', 'origin', bareRemote], { cwd: repo })
    await gitCli.exec(['push', '-u', 'origin', 'main'], { cwd: repo })

    const agentId = seedAgent()
    const parentWs = agentWorkspaceService.findOrCreateByPath(repo)
    const service = createService(managedRoot)

    const cleanSession = await service.createWorktreeSession({
      agentId,
      name: 'Clean Session',
      workspace: { type: AGENT_WORKSPACE_TYPE.WORKTREE, parentWorkspaceId: parentWs.id, branch: 'feat/clean' }
    })
    const dirtySession = await service.createWorktreeSession({
      agentId,
      name: 'Dirty Session',
      workspace: { type: AGENT_WORKSPACE_TYPE.WORKTREE, parentWorkspaceId: parentWs.id, branch: 'feat/dirty' }
    })
    await writeFile(path.join(dirtySession.workspace.path, 'wip.txt'), 'keep me\n')

    // Detach sessions via permanent purge helper simulation (delete session rows, leave cleanup check to autoClean).
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, cleanSession.id)).run()
    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, dirtySession.id)).run()

    expect(await service.autoCleanIfCleanAndPushed(cleanSession.workspaceId)).toBe(true)
    expect(await pathExists(cleanSession.workspace.path)).toBe(false)

    expect(await service.autoCleanIfCleanAndPushed(dirtySession.workspaceId)).toBe(false)
    expect(await pathExists(dirtySession.workspace.path)).toBe(true)
  })

  async function setupPushedRepo(prefix: string) {
    const root = await createTempDir(prefix)
    const repo = path.join(root, 'repo')
    const bareRemote = path.join(root, 'remote.git')
    const managedRoot = path.join(root, 'worktrees')
    await mkdir(repo, { recursive: true })
    await mkdir(managedRoot, { recursive: true })
    await initCommittedRepo(repo)
    await gitCli.exec(['init', '--bare', bareRemote], { cwd: root })
    await gitCli.exec(['remote', 'add', 'origin', bareRemote], { cwd: repo })
    await gitCli.exec(['push', '-u', 'origin', 'main'], { cwd: repo })
    return { repo, managedRoot, parentWs: agentWorkspaceService.findOrCreateByPath(repo) }
  }

  it('bulk cleanup removes safe copies that still have a session, keeps unsafe ones and every branch', async () => {
    const { repo, managedRoot, parentWs } = await setupPushedRepo('cherry-wt-bulk-')
    const agentId = seedAgent()
    const busySessionIds = new Set<string>()
    const service = createService(managedRoot, { isSessionBusy: (sessionId) => busySessionIds.has(sessionId) })
    const create = (name: string, branch: string) =>
      service.createWorktreeSession({
        agentId,
        name,
        workspace: { type: AGENT_WORKSPACE_TYPE.WORKTREE, parentWorkspaceId: parentWs.id, branch }
      })

    const clean = await create('Clean', 'feat/bulk-clean')
    const dirty = await create('Dirty', 'feat/bulk-dirty')
    const unpushed = await create('Unpushed', 'feat/bulk-unpushed')
    const busy = await create('Busy', 'feat/bulk-busy')
    await writeFile(path.join(dirty.workspace.path, 'wip.txt'), 'keep me\n')
    await writeFile(path.join(unpushed.workspace.path, 'done.txt'), 'committed\n')
    await gitCli.exec(['add', 'done.txt'], { cwd: unpushed.workspace.path })
    await gitCli.exec(['commit', '-m', 'local only'], { cwd: unpushed.workspace.path })
    busySessionIds.add(busy.id)

    const result = await service.cleanSafeWorktrees()

    expect(result).toEqual({ removedWorkspaceIds: [clean.workspaceId], keptCount: 3 })
    expect(await pathExists(clean.workspace.path)).toBe(false)
    expect(await pathExists(dirty.workspace.path)).toBe(true)
    expect(await pathExists(unpushed.workspace.path)).toBe(true)
    expect(await pathExists(busy.workspace.path)).toBe(true)
    // The session survives and reports its copy as removed.
    expect(agentSessionService.getById(clean.id).worktree?.removedAt).not.toBeNull()
    const branches = await gitCli.exec(['branch', '--list', 'feat/bulk-clean'], { cwd: repo })
    expect(branches.stdout).toContain('feat/bulk-clean')
  })

  it('idle cleanup only removes copies unused since the threshold', async () => {
    const { managedRoot, parentWs } = await setupPushedRepo('cherry-wt-idle-')
    const agentId = seedAgent()
    const service = createService(managedRoot)
    const session = await service.createWorktreeSession({
      agentId,
      name: 'Recent',
      workspace: { type: AGENT_WORKSPACE_TYPE.WORKTREE, parentWorkspaceId: parentWs.id, branch: 'feat/idle' }
    })

    const dayMs = 24 * 60 * 60 * 1000
    expect(await service.cleanSafeWorktrees({ idleSince: Date.now() - 7 * dayMs })).toEqual({
      removedWorkspaceIds: [],
      keptCount: 1
    })
    expect(await pathExists(session.workspace.path)).toBe(true)

    // A session used recently keeps a copy that was created long ago.
    dbh.db
      .update(agentWorkspaceWorktreeTable)
      .set({ createdAt: Date.now() - 30 * dayMs })
      .where(eq(agentWorkspaceWorktreeTable.workspaceId, session.workspaceId))
      .run()
    expect((await service.cleanSafeWorktrees({ idleSince: Date.now() - 7 * dayMs })).removedWorkspaceIds).toEqual([])

    dbh.db
      .update(agentSessionTable)
      .set({ lastActivityAt: Date.now() - 20 * dayMs })
      .where(eq(agentSessionTable.id, session.id))
      .run()
    expect((await service.cleanSafeWorktrees({ idleSince: Date.now() - 7 * dayMs })).removedWorkspaceIds).toEqual([
      session.workspaceId
    ])
    expect(await pathExists(session.workspace.path)).toBe(false)
  })

  it('deletes the branch on automatic cleanup only when opted in and only for Cherry-created branches', async () => {
    const { repo, managedRoot, parentWs } = await setupPushedRepo('cherry-wt-branch-')
    await gitCli.exec(['branch', 'user/existing'], { cwd: repo })
    const agentId = seedAgent()
    const service = createService(managedRoot, { getAutoCleanDeleteBranch: () => true })
    for (const branch of ['feat/created', 'user/existing']) {
      await service.createWorktreeSession({
        agentId,
        name: branch,
        workspace: { type: AGENT_WORKSPACE_TYPE.WORKTREE, parentWorkspaceId: parentWs.id, branch }
      })
    }

    expect((await service.cleanSafeWorktrees()).removedWorkspaceIds).toHaveLength(2)

    const branches = await gitCli.exec(['branch', '--format=%(refname:short)'], { cwd: repo })
    expect(branches.stdout.split('\n').filter(Boolean).sort()).toEqual(['main', 'user/existing'])
  })

  it('blocks auto-clean when .worktreeinclude copies change and keeps the branch afterward', async () => {
    const root = await createTempDir('cherry-wt-includes-')
    const repo = path.join(root, 'repo')
    const managedRoot = path.join(root, 'worktrees')
    await mkdir(repo, { recursive: true })
    await mkdir(managedRoot, { recursive: true })
    await initCommittedRepo(repo)
    await writeFile(path.join(repo, '.worktreeinclude'), '.env\n')
    await writeFile(path.join(repo, '.env'), 'SECRET=ok\n')

    const agentId = seedAgent()
    const parentWs = agentWorkspaceService.findOrCreateByPath(repo)
    const service = createService(managedRoot)
    const session = await service.createWorktreeSession({
      agentId,
      name: 'Includes Session',
      workspace: { type: AGENT_WORKSPACE_TYPE.WORKTREE, parentWorkspaceId: parentWs.id, branch: 'feat/includes' }
    })

    expect(agentWorkspaceWorktreeService.getByWorkspaceId(session.workspaceId)?.includeFiles).toEqual(['.env'])

    const includeCopy = path.join(session.workspace.path, '.env')
    await writeFile(includeCopy, 'SECRET=edited-in-worktree\n')
    const inspection = await service.inspectRemoval(session.workspaceId)
    expect(inspection.isClean).toBe(false)
    expect(inspection.dirtyCount).toBeGreaterThan(0)

    dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, session.id)).run()
    expect(await service.autoCleanIfCleanAndPushed(session.workspaceId)).toBe(false)
    expect(await pathExists(session.workspace.path)).toBe(true)

    // Restoring the copy to the repo source makes it clean again, so auto-clean may proceed.
    await writeFile(includeCopy, 'SECRET=ok\n')
    expect(await service.autoCleanIfCleanAndPushed(session.workspaceId)).toBe(true)
    expect(await pathExists(session.workspace.path)).toBe(false)

    const branches = await gitCli.exec(['branch', '--list', 'feat/includes'], { cwd: repo })
    expect(branches.stdout).toContain('feat/includes')
  })

  it('rejects removal outside managed root even with force=true and reconciles missing directories', async () => {
    const root = await createTempDir('cherry-wt-reconcile-')
    const repo = path.join(root, 'repo')
    const managedRoot = path.join(root, 'worktrees')
    const externalDir = path.join(root, 'external-checkout')
    await mkdir(repo, { recursive: true })
    await mkdir(managedRoot, { recursive: true })
    await mkdir(externalDir, { recursive: true })
    await initCommittedRepo(repo)

    const agentId = seedAgent()
    const parentWs = agentWorkspaceService.findOrCreateByPath(repo)
    const service = createService(managedRoot)

    // Register a row pointing outside managedRoot.
    const externalWs = dbh.db.transaction((tx) => {
      const ws = agentWorkspaceService.createWorktreeWorkspaceTx(tx, { path: externalDir, name: 'external' })
      agentWorkspaceWorktreeService.createTx(tx, {
        workspaceId: ws.id,
        parentWorkspaceId: parentWs.id,
        repoCommonDir: path.join(repo, '.git'),
        branch: 'feat/outside',
        baseRef: 'main'
      })
      return ws
    })

    await expect(service.removeWorktree({ workspaceId: externalWs.id, force: true })).rejects.toMatchObject({
      code: gitWorktreeErrorCodes.GIT_WORKTREE_OUTSIDE_MANAGED_ROOT
    })

    // Create real worktree session then delete directory externally -> reconcileNow marks removedAt.
    const session = await service.createWorktreeSession({
      agentId,
      name: 'Externally Deleted',
      workspace: { type: AGENT_WORKSPACE_TYPE.WORKTREE, parentWorkspaceId: parentWs.id, branch: 'feat/missing' }
    })
    await rm(session.workspace.path, { recursive: true, force: true })

    const reconciled = await service.reconcileNow()
    expect(reconciled.markedRemovedWorkspaceIds).toContain(session.workspaceId)
    expect(reconciled.prunedRepoCount).toBe(1)
    expect(agentWorkspaceWorktreeService.getByWorkspaceId(session.workspaceId)?.removedAt).not.toBeNull()
  })

  it('uses custom branch prefix in inspectWorkspace and lists active managed worktrees in getOverview', async () => {
    const root = await createTempDir('cherry-wt-overview-')
    const repo = path.join(root, 'repo')
    const managedRoot = path.join(root, 'worktrees')
    await mkdir(repo, { recursive: true })
    await mkdir(managedRoot, { recursive: true })
    await initCommittedRepo(repo)

    const agentId = seedAgent()
    const parentWs = agentWorkspaceService.findOrCreateByPath(repo)
    const service = createService(managedRoot, { getBranchPrefix: () => 'custom/wt' })

    const info = await service.inspectWorkspace(parentWs.id)
    expect(info.defaultBranchName.startsWith('custom/wt/worktree-')).toBe(true)

    const session = await service.createWorktreeSession({
      agentId,
      name: 'Overview Copy',
      workspace: { type: AGENT_WORKSPACE_TYPE.WORKTREE, parentWorkspaceId: parentWs.id }
    })
    expect(session.worktree?.branch).toBe('custom/wt/overview-copy')

    const overview = await service.getOverview()
    expect(overview.gitAvailable).toBe(true)
    expect(overview.gitExecutablePath).toBeTruthy()
    expect(overview.gitVersion).toMatch(/git version/i)
    expect(overview.worktreesRoot).toBe(managedRoot)
    expect(overview.worktrees).toHaveLength(1)
    expect(overview.worktrees[0]).toMatchObject({
      workspaceId: session.workspaceId,
      parentWorkspaceId: parentWs.id,
      parentWorkspaceName: parentWs.name,
      branch: 'custom/wt/overview-copy',
      existsOnDisk: true
    })
  })
})
