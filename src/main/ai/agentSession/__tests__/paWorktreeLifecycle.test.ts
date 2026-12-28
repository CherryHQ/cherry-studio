import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTargetModel } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { WorkspaceEnvironmentErrorCode, workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { aiHandlers } from '@main/ipc/handlers/ai'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'

import {
  createPaWorktreePr,
  inspectPaWorktreeRelease,
  mergePaWorktree,
  releasePaWorktree,
  resolveWorktreeContext,
  summarizePaWorktree,
  type PaWorktreeCommandRunner
} from '../paWorktreeLifecycle'

const GIT_TEST_ENV_BASE = {
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_AUTHOR_NAME: 'Test Author',
  GIT_AUTHOR_EMAIL: 'author@example.invalid',
  GIT_COMMITTER_NAME: 'Test Committer',
  GIT_COMMITTER_EMAIL: 'committer@example.invalid'
}

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    env: { ...process.env, ...GIT_TEST_ENV_BASE },
    encoding: 'utf8',
    stdio: 'pipe'
  })
}

describe('PA Worktree Lifecycle', () => {
  const dbh = setupTestDatabase()

  let tmpRoot: string
  let repoRoot: string
  let worktreePath: string
  let workspaceId: string
  let workerSessionId: string
  let environmentId: string
  let globalMainSessionId: string
  let savedGitConfigGlobal: string | undefined
  let savedGitConfigNoSystem: string | undefined
  let runtimeBusy = false
  let closeSessionMock: ReturnType<typeof vi.fn>

  const WORK_REF = 'work-wt-1'
  const BRANCH_NAME = 'cherry/work-wt-1'

  beforeEach(async () => {
    savedGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL
    savedGitConfigNoSystem = process.env.GIT_CONFIG_NOSYSTEM
    process.env.GIT_CONFIG_GLOBAL = GIT_TEST_ENV_BASE.GIT_CONFIG_GLOBAL
    process.env.GIT_CONFIG_NOSYSTEM = '1'

    runtimeBusy = false
    closeSessionMock = vi.fn(async () => {})
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      isSessionBusy: () => runtimeBusy,
      closeSession: closeSessionMock
    })

    tmpRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-pa-worktree-')))
    repoRoot = path.join(tmpRoot, 'repo')
    worktreePath = path.join(tmpRoot, 'wt-1')
    await mkdir(repoRoot, { recursive: true })

    runGit(repoRoot, 'init', '-b', 'main')
    runGit(repoRoot, 'config', 'user.name', 'Test User')
    runGit(repoRoot, 'config', 'user.email', 'test@example.invalid')
    await writeFile(path.join(repoRoot, 'base.txt'), 'line 1\nline 2\nline 3\n')
    await writeFile(path.join(repoRoot, 'to-rename.txt'), 'alpha\nbeta\ngamma\n')
    await writeFile(path.join(repoRoot, 'to-delete.txt'), 'remove me\n')
    runGit(repoRoot, 'add', '.')
    runGit(repoRoot, 'commit', '-m', 'initial commit')
    runGit(repoRoot, 'worktree', 'add', '-b', BRANCH_NAME, worktreePath, 'main')

    const globalBinding = personalAssistantService.ensureGlobal()
    globalMainSessionId = globalBinding.mainSessionId
    const model = seedCoordinatorTargetModel(dbh.db)

    const workerAgent = agentService.createAgentWithId('wt-worker-agent', {
      type: 'pi-durable',
      name: 'Worktree Worker',
      model
    })
    workspaceId = agentWorkspaceService.findOrCreateByPath(repoRoot).id

    environmentId = 'env-wt-1'
    dbh.db
      .insert(agentWorkspaceEnvironmentTable)
      .values({
        id: environmentId,
        workspaceId,
        name: BRANCH_NAME,
        path: worktreePath,
        pluginId: 'builtin.vcs',
        provisionerId: 'worktree',
        provisionerStateJson: JSON.stringify({
          repoRoot,
          branch: BRANCH_NAME,
          baseRef: 'main'
        }),
        releasedAt: null
      })
      .run()

    const session = agentSessionService.create({
      agentId: workerAgent.id,
      name: 'Worker session',
      workspace: { type: 'user', workspaceId }
    })
    workerSessionId = session.id
    dbh.db
      .update(agentSessionTable)
      .set({ purpose: 'worker', environmentId })
      .where(eq(agentSessionTable.id, workerSessionId))
      .run()

    insertAgentSessionMessages(dbh.db, [
      {
        id: 'delivery-wt-1',
        sessionId: workerSessionId,
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Implement feature' }] }
      },
      {
        id: 'reply-wt-1',
        sessionId: workerSessionId,
        parentId: 'delivery-wt-1',
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Done implementing feature' }] }
      }
    ])

    dbh.db
      .insert(assistantWorkTable)
      .values({
        deliveryId: 'delivery-wt-1',
        workRef: WORK_REF,
        revision: 1,
        ownerSessionId: globalMainSessionId,
        sourceId: 'source-1',
        item: 1,
        fingerprint: 'fp-1',
        title: 'Worktree task',
        sessionId: workerSessionId,
        agentId: workerAgent.id,
        workspaceId,
        environmentId
      })
      .run()
  })

  afterEach(async () => {
    if (savedGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedGitConfigGlobal
    if (savedGitConfigNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM
    else process.env.GIT_CONFIG_NOSYSTEM = savedGitConfigNoSystem

    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    await rm(tmpRoot, { recursive: true, force: true })
  })

  describe('resolveWorktreeContext', () => {
    it('rejects work from an unauthorized scope or an already-released environment', () => {
      const otherDir = path.join(tmpRoot, 'other-ws')
      const otherWsId = agentWorkspaceService.findOrCreateByPath(otherDir).id
      personalAssistantService.enableProject({ workspaceId: otherWsId })

      expect(() => resolveWorktreeContext({ workRef: WORK_REF, coordinatorWorkspaceId: otherWsId })).toThrow(IpcError)

      dbh.db
        .update(agentWorkspaceEnvironmentTable)
        .set({ releasedAt: Date.now() })
        .where(eq(agentWorkspaceEnvironmentTable.id, environmentId))
        .run()

      expect(() => resolveWorktreeContext({ workRef: WORK_REF })).toThrow(IpcError)
    })

    it('allows project scope when global PA dispatched work into that enabled project', () => {
      personalAssistantService.enableProject({ workspaceId })
      const ctx = resolveWorktreeContext({ workRef: WORK_REF, coordinatorWorkspaceId: workspaceId })
      expect(ctx.environment.id).toBe(environmentId)
      expect(ctx.repoRoot).toBe(repoRoot)
    })
  })

  describe('summarizePaWorktree', () => {
    it('lists committed and uncommitted changed files with accurate additions, deletions, and kinds', async () => {
      // Clean initial state
      const initial = await summarizePaWorktree({ workRef: WORK_REF })
      expect(initial).toEqual({
        branch: BRANCH_NAME,
        baseRef: 'main',
        files: [],
        aheadCommits: 0,
        hasUncommitted: false
      })

      // Uncommitted only (aheadCommits === 0)
      await writeFile(path.join(worktreePath, 'base.txt'), 'line 1\nline 2 modified\nline 3\nline 4\n')
      await writeFile(path.join(worktreePath, 'untracked.txt'), 'u1\nu2\nu3\n')

      const uncommittedOnly = await summarizePaWorktree({ workRef: WORK_REF })
      expect(uncommittedOnly.aheadCommits).toBe(0)
      expect(uncommittedOnly.hasUncommitted).toBe(true)
      expect(uncommittedOnly.files).toEqual(
        expect.arrayContaining([
          { path: 'base.txt', kind: 'modified', additions: 2, deletions: 1, binary: false },
          { path: 'untracked.txt', kind: 'untracked', additions: 3, deletions: 0, binary: false }
        ])
      )

      // Commit changes (added, modified, deleted, renamed, binary)
      await writeFile(path.join(worktreePath, 'added.txt'), 'a1\na2\n')
      await rename(path.join(worktreePath, 'to-rename.txt'), path.join(worktreePath, 'renamed.txt'))
      await unlink(path.join(worktreePath, 'to-delete.txt'))
      await writeFile(path.join(worktreePath, 'blob.bin'), Buffer.from([0, 1, 2, 3, 4]))
      await unlink(path.join(worktreePath, 'untracked.txt'))
      runGit(worktreePath, 'add', '-A')
      runGit(worktreePath, 'commit', '-m', 'worktree changes')

      const committedOnly = await summarizePaWorktree({ workRef: WORK_REF })
      expect(committedOnly.aheadCommits).toBe(1)
      expect(committedOnly.hasUncommitted).toBe(false)
      expect(committedOnly.files).toEqual(
        expect.arrayContaining([
          { path: 'added.txt', kind: 'added', additions: 2, deletions: 0, binary: false },
          { path: 'base.txt', kind: 'modified', additions: 2, deletions: 1, binary: false },
          { path: 'to-delete.txt', kind: 'deleted', additions: 0, deletions: 1, binary: false },
          {
            path: 'renamed.txt',
            previousPath: 'to-rename.txt',
            kind: 'renamed',
            additions: 0,
            deletions: 0,
            binary: false
          },
          { path: 'blob.bin', kind: 'added', additions: 0, deletions: 0, binary: true }
        ])
      )

      // Both committed AND uncommitted changes together
      await writeFile(path.join(worktreePath, 'wip-untracked.txt'), 'w1\nw2')
      const combined = await summarizePaWorktree({ workRef: WORK_REF })
      expect(combined.aheadCommits).toBe(1)
      expect(combined.hasUncommitted).toBe(true)
      expect(combined.files).toEqual(
        expect.arrayContaining([
          { path: 'added.txt', kind: 'added', additions: 2, deletions: 0, binary: false },
          { path: 'wip-untracked.txt', kind: 'untracked', additions: 2, deletions: 0, binary: false }
        ])
      )
    })
  })

  describe('mergePaWorktree', () => {
    it('returns up_to_date when worktree branch has no commits ahead of repoRoot HEAD', async () => {
      const result = await mergePaWorktree({ workRef: WORK_REF })
      expect(result).toEqual({ status: 'up_to_date' })
    })

    it('performs a clean fast-forward merge', async () => {
      await writeFile(path.join(worktreePath, 'ff.txt'), 'fast-forward\n')
      runGit(worktreePath, 'add', 'ff.txt')
      runGit(worktreePath, 'commit', '-m', 'ff commit')
      const expectedSha = runGit(worktreePath, 'rev-parse', 'HEAD').trim()

      const result = await mergePaWorktree({ workRef: WORK_REF })
      expect(result).toEqual({ status: 'merged', sha: expectedSha })
      expect(runGit(repoRoot, 'rev-parse', 'HEAD').trim()).toBe(expectedSha)
      expect(await readFile(path.join(repoRoot, 'ff.txt'), 'utf8')).toBe('fast-forward\n')
      expect(runGit(repoRoot, 'status', '--porcelain')).toBe('')
    })

    it('performs a clean non-fast-forward merge when histories diverge without conflict', async () => {
      // Advance main with a non-conflicting commit
      await writeFile(path.join(repoRoot, 'main-only.txt'), 'from main\n')
      runGit(repoRoot, 'add', 'main-only.txt')
      runGit(repoRoot, 'commit', '-m', 'main diverges')

      // Advance worktree branch with a non-conflicting commit
      await writeFile(path.join(worktreePath, 'wt-only.txt'), 'from worktree\n')
      runGit(worktreePath, 'add', 'wt-only.txt')
      runGit(worktreePath, 'commit', '-m', 'worktree diverges')

      const result = await mergePaWorktree({ workRef: WORK_REF })
      expect(result.status).toBe('merged')
      if (result.status !== 'merged') throw new Error('Expected merged result')
      expect(result.sha).toBe(runGit(repoRoot, 'rev-parse', 'HEAD').trim())
      expect(await readFile(path.join(repoRoot, 'main-only.txt'), 'utf8')).toBe('from main\n')
      expect(await readFile(path.join(repoRoot, 'wt-only.txt'), 'utf8')).toBe('from worktree\n')
      expect(runGit(repoRoot, 'status', '--porcelain')).toBe('')
    })

    it('aborts cleanly on real Git conflict, leaving repoRoot clean and returning conflictFiles', async () => {
      // Diverge on the exact same line of base.txt
      await writeFile(path.join(repoRoot, 'base.txt'), 'main version\nline 2\nline 3\n')
      runGit(repoRoot, 'add', 'base.txt')
      runGit(repoRoot, 'commit', '-m', 'main edits base.txt')
      const headBeforeMerge = runGit(repoRoot, 'rev-parse', 'HEAD').trim()

      await writeFile(path.join(worktreePath, 'base.txt'), 'worktree version\nline 2\nline 3\n')
      runGit(worktreePath, 'add', 'base.txt')
      runGit(worktreePath, 'commit', '-m', 'worktree edits base.txt')

      const result = await mergePaWorktree({ workRef: WORK_REF })
      expect(result).toEqual({ status: 'conflict', conflictFiles: ['base.txt'] })

      // Non-destructive verification: repoRoot working tree and HEAD remain untouched
      expect(runGit(repoRoot, 'status', '--porcelain')).toBe('')
      expect(runGit(repoRoot, 'rev-parse', 'HEAD').trim()).toBe(headBeforeMerge)
      expect(await readFile(path.join(repoRoot, 'base.txt'), 'utf8')).toBe('main version\nline 2\nline 3\n')
    })

    it('refuses dirty_worktree and dirty_target', async () => {
      await writeFile(path.join(worktreePath, 'dirty-wt.txt'), 'uncommitted\n')
      expect(await mergePaWorktree({ workRef: WORK_REF })).toEqual({ status: 'dirty_worktree' })
      await unlink(path.join(worktreePath, 'dirty-wt.txt'))

      await writeFile(path.join(repoRoot, 'dirty-root.txt'), 'uncommitted\n')
      expect(await mergePaWorktree({ workRef: WORK_REF })).toEqual({ status: 'dirty_target' })
    })

    it('rejects merge when worker session is busy', async () => {
      runtimeBusy = true
      await expect(mergePaWorktree({ workRef: WORK_REF })).rejects.toMatchObject({
        code: WorkspaceEnvironmentErrorCode.IN_USE
      })
    })
  })

  describe('inspectPaWorktreeRelease & releasePaWorktree', () => {
    it('reports inUse when worker session is busy and delegates when idle', async () => {
      runtimeBusy = true
      const busyInspection = await inspectPaWorktreeRelease({ workRef: WORK_REF })
      expect(busyInspection).toEqual({
        available: true,
        inUse: true,
        pluginId: 'builtin.vcs',
        risks: [],
        options: []
      })

      runtimeBusy = false
      const inspectSpy = vi.spyOn(workspaceEnvironmentService, 'inspectRelease').mockResolvedValueOnce({
        available: true,
        inUse: false,
        pluginId: 'builtin.vcs',
        risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 1 } }],
        options: [{ id: 'deleteBranch', labelKey: 'worktree.release.delete_branch', defaultChecked: true }]
      })
      const idleInspection = await inspectPaWorktreeRelease({ workRef: WORK_REF })
      expect(inspectSpy).toHaveBeenCalledWith(environmentId, workerSessionId)
      expect(idleInspection.inUse).toBe(false)
      expect(idleInspection.risks).toHaveLength(1)
    })

    it('detaches idle worker session, releases environment, preserves worker messages, and notifies', async () => {
      const notifySpy = vi.spyOn(assistantPublicationService, 'notify')
      let envIdDuringRelease: string | null | undefined
      const releaseSpy = vi.spyOn(workspaceEnvironmentService, 'release').mockImplementationOnce(async () => {
        envIdDuringRelease = dbh.db
          .select({ environmentId: agentSessionTable.environmentId })
          .from(agentSessionTable)
          .where(eq(agentSessionTable.id, workerSessionId))
          .get()?.environmentId
      })

      await releasePaWorktree({
        workRef: WORK_REF,
        keepFiles: false,
        force: false,
        options: { deleteBranch: true }
      })

      expect(closeSessionMock).toHaveBeenCalledWith(workerSessionId)
      expect(envIdDuringRelease).toBeNull()
      expect(releaseSpy).toHaveBeenCalledWith(environmentId, {
        keepFiles: false,
        force: false,
        options: { deleteBranch: true }
      })
      expect(notifySpy).toHaveBeenCalledTimes(1)

      // Worker session detached, but all WorkProcess messages remain intact
      const sessionRow = dbh.db
        .select({ environmentId: agentSessionTable.environmentId })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, workerSessionId))
        .get()
      expect(sessionRow?.environmentId).toBeNull()

      const preservedMessages = dbh.db
        .select({ id: agentSessionMessageTable.id, role: agentSessionMessageTable.role })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.sessionId, workerSessionId))
        .all()
      expect(
        preservedMessages
          .filter((m) => m.role !== 'root')
          .map((m) => m.id)
          .sort()
      ).toEqual(['delivery-wt-1', 'reply-wt-1'])
    })

    it('restores environmentId on worker session when WorkspaceEnvironmentService.release rejects with RELEASE_RISKS', async () => {
      const risksError = new IpcError(WorkspaceEnvironmentErrorCode.RELEASE_RISKS, 'Releasing would lose work', {
        risks: [{ messageKey: 'worktree.risk.uncommitted', params: { count: 2 } }]
      })
      let envIdDuringRelease: string | null | undefined
      vi.spyOn(workspaceEnvironmentService, 'release').mockImplementationOnce(async () => {
        envIdDuringRelease = dbh.db
          .select({ environmentId: agentSessionTable.environmentId })
          .from(agentSessionTable)
          .where(eq(agentSessionTable.id, workerSessionId))
          .get()?.environmentId
        throw risksError
      })

      await expect(
        releasePaWorktree({
          workRef: WORK_REF,
          keepFiles: false,
          force: false,
          options: {}
        })
      ).rejects.toBe(risksError)

      expect(envIdDuringRelease).toBeNull()

      // Rollback restored environmentId so user can retry or inspect again
      const restoredRow = dbh.db
        .select({ environmentId: agentSessionTable.environmentId })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, workerSessionId))
        .get()
      expect(restoredRow?.environmentId).toBe(environmentId)
    })

    it('rejects release with IN_USE when worker session is busy', async () => {
      runtimeBusy = true
      const releaseSpy = vi.spyOn(workspaceEnvironmentService, 'release')
      await expect(
        releasePaWorktree({
          workRef: WORK_REF,
          keepFiles: false,
          force: false,
          options: {}
        })
      ).rejects.toMatchObject({ code: WorkspaceEnvironmentErrorCode.IN_USE })
      expect(releaseSpy).not.toHaveBeenCalled()
    })
  })

  describe('createPaWorktreePr', () => {
    function makeGitPassThroughRunner(
      onGh: (args: readonly string[], cwd: string) => Promise<{ stdout: string; stderr: string }>,
      onGitOverride?: (args: readonly string[], cwd: string) => Promise<{ stdout: string; stderr: string } | undefined>
    ): PaWorktreeCommandRunner {
      return async (command, args, options) => {
        if (command === 'gh') {
          return onGh(args, options.cwd)
        }
        const overridden = onGitOverride ? await onGitOverride(args, options.cwd) : undefined
        if (overridden) return overridden
        const stdout = runGit(options.cwd, ...args)
        return { stdout, stderr: '' }
      }
    }

    async function addLocalBareOrigin(): Promise<string> {
      const barePath = path.join(tmpRoot, 'origin.git')
      await mkdir(barePath, { recursive: true })
      runGit(barePath, 'init', '--bare')
      runGit(repoRoot, 'remote', 'add', 'origin', barePath)
      runGit(repoRoot, 'push', '-u', 'origin', 'main')
      return barePath
    }

    it('returns dirty_worktree when uncommitted files exist without calling gh', async () => {
      await writeFile(path.join(worktreePath, 'dirty.txt'), 'uncommitted\n')
      const ghSpy = vi.fn(async () => ({ stdout: '', stderr: '' }))

      const result = await createPaWorktreePr({ workRef: WORK_REF }, { runCommand: makeGitPassThroughRunner(ghSpy) })
      expect(result).toEqual({ status: 'dirty_worktree' })
      expect(ghSpy).not.toHaveBeenCalled()
    })

    it('returns no_commits when branch has zero commits ahead of baseRef', async () => {
      const ghSpy = vi.fn(async () => ({ stdout: '', stderr: '' }))

      const result = await createPaWorktreePr({ workRef: WORK_REF }, { runCommand: makeGitPassThroughRunner(ghSpy) })
      expect(result).toEqual({ status: 'no_commits' })
      expect(ghSpy).not.toHaveBeenCalled()
    })

    it('returns existing when gh pr view finds an open PR without pushing', async () => {
      await addLocalBareOrigin()
      await writeFile(path.join(worktreePath, 'feat.txt'), 'new feature\n')
      runGit(worktreePath, 'add', 'feat.txt')
      runGit(worktreePath, 'commit', '-m', 'add feat')

      const gitPushSpy = vi.fn()
      const ghCalls: string[][] = []
      const runner = makeGitPassThroughRunner(
        async (args) => {
          ghCalls.push([...args])
          return {
            stdout: JSON.stringify({ url: 'https://github.com/org/repo/pull/108', number: 108 }),
            stderr: ''
          }
        },
        async (args) => {
          if (args[0] === 'push') {
            gitPushSpy(args)
            throw new Error('push should not be called when PR already exists')
          }
          return undefined
        }
      )

      const result = await createPaWorktreePr({ workRef: WORK_REF }, { runCommand: runner })
      expect(result).toEqual({
        status: 'existing',
        url: 'https://github.com/org/repo/pull/108',
        number: 108
      })
      expect(ghCalls).toEqual([['pr', 'view', BRANCH_NAME, '--json', 'url,number']])
      expect(gitPushSpy).not.toHaveBeenCalled()
    })

    it('pushes branch to real remote and creates PR via gh when none exists yet', async () => {
      const barePath = await addLocalBareOrigin()
      await writeFile(path.join(worktreePath, 'feat.txt'), 'implemented pr feature\n')
      runGit(worktreePath, 'add', 'feat.txt')
      runGit(worktreePath, 'commit', '-m', 'implement pr feature')

      const ghCalls: string[][] = []
      const runner = makeGitPassThroughRunner(async (args) => {
        ghCalls.push([...args])
        if (args[0] === 'pr' && args[1] === 'view') {
          const err = Object.assign(new Error('no pull requests found for branch'), {
            stderr: `no pull requests found for branch "${BRANCH_NAME}"`
          })
          throw err
        }
        if (args[0] === 'pr' && args[1] === 'create') {
          return { stdout: 'https://github.com/org/repo/pull/245\n', stderr: '' }
        }
        throw new Error(`Unexpected gh args: ${args.join(' ')}`)
      })

      const result = await createPaWorktreePr({ workRef: WORK_REF }, { runCommand: runner })
      expect(result).toEqual({
        status: 'created',
        url: 'https://github.com/org/repo/pull/245',
        number: 245
      })

      // Branch was actually pushed to the bare origin repository.
      const pushedRef = runGit(barePath, 'rev-parse', `refs/heads/${BRANCH_NAME}`).trim()
      expect(pushedRef).toBe(runGit(worktreePath, 'rev-parse', 'HEAD').trim())

      expect(ghCalls).toHaveLength(2)
      expect(ghCalls[0]).toEqual(['pr', 'view', BRANCH_NAME, '--json', 'url,number'])
      expect(ghCalls[1]).toEqual([
        'pr',
        'create',
        '--head',
        BRANCH_NAME,
        '--base',
        'main',
        '--title',
        'Worktree task',
        '--body',
        expect.stringContaining('implement pr feature')
      ])
    })

    it('returns fallback_needed without throwing when remote is missing, gh is missing/unauthenticated, or push/create fails', async () => {
      await writeFile(path.join(worktreePath, 'feat.txt'), 'commit for fallback\n')
      runGit(worktreePath, 'add', 'feat.txt')
      runGit(worktreePath, 'commit', '-m', 'fallback test commit')

      // 1) No git remote configured
      const noRemote = await createPaWorktreePr(
        { workRef: WORK_REF },
        { runCommand: makeGitPassThroughRunner(async () => ({ stdout: '', stderr: '' })) }
      )
      expect(noRemote).toEqual({ status: 'fallback_needed', reason: 'No git remote configured' })

      // 2) gh binary missing (ENOENT)
      await addLocalBareOrigin()
      const enoentRes = await createPaWorktreePr(
        { workRef: WORK_REF },
        {
          runCommand: makeGitPassThroughRunner(async () => {
            throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })
          })
        }
      )
      expect(enoentRes).toEqual({ status: 'fallback_needed', reason: 'GitHub CLI (gh) is not installed' })

      // 3) gh not authenticated
      const unauthRes = await createPaWorktreePr(
        { workRef: WORK_REF },
        {
          runCommand: makeGitPassThroughRunner(async () => {
            throw Object.assign(new Error('Command failed'), {
              stderr: 'To get started with GitHub CLI, please run:  gh auth login'
            })
          })
        }
      )
      expect(unauthRes.status).toBe('fallback_needed')
      if (unauthRes.status === 'fallback_needed') {
        expect(unauthRes.reason).toContain('gh auth login')
      }

      // 4) git push fails
      const pushFailRes = await createPaWorktreePr(
        { workRef: WORK_REF },
        {
          runCommand: makeGitPassThroughRunner(
            async () => {
              throw Object.assign(new Error('no pr'), { stderr: 'no pull requests found for branch' })
            },
            async (args) => {
              if (args[0] === 'push') {
                throw Object.assign(new Error('push failed'), { stderr: 'remote rejected: permission denied' })
              }
              return undefined
            }
          )
        }
      )
      expect(pushFailRes).toEqual({ status: 'fallback_needed', reason: 'remote rejected: permission denied' })

      // 5) gh pr create fails
      const createFailRes = await createPaWorktreePr(
        { workRef: WORK_REF },
        {
          runCommand: makeGitPassThroughRunner(async (args) => {
            if (args[1] === 'view') {
              throw Object.assign(new Error('no pr'), { stderr: 'no pull requests found for branch' })
            }
            throw Object.assign(new Error('create failed'), { stderr: 'pull request create failed: validation error' })
          })
        }
      )
      expect(createFailRes).toEqual({
        status: 'fallback_needed',
        reason: 'pull request create failed: validation error'
      })
    })
  })

  describe('IPC handler authorization', () => {
    it('enforces requirePersonalAssistantSender on all 5 worktree IPC handlers', async () => {
      MockApplicationUtils.setService('WindowManager', {
        getWindowType: () => undefined,
        getWindow: () => undefined
      })

      await expect(
        aiHandlers['ai.personal_assistant.worktree.summary']({ workRef: WORK_REF }, { senderId: null })
      ).rejects.toMatchObject({ code: IpcErrorCode.FORBIDDEN_SENDER })
      await expect(
        aiHandlers['ai.personal_assistant.worktree.merge']({ workRef: WORK_REF }, { senderId: null })
      ).rejects.toMatchObject({ code: IpcErrorCode.FORBIDDEN_SENDER })
      await expect(
        aiHandlers['ai.personal_assistant.worktree.create_pr']({ workRef: WORK_REF }, { senderId: null })
      ).rejects.toMatchObject({ code: IpcErrorCode.FORBIDDEN_SENDER })
      await expect(
        aiHandlers['ai.personal_assistant.worktree.inspect_release']({ workRef: WORK_REF }, { senderId: null })
      ).rejects.toMatchObject({ code: IpcErrorCode.FORBIDDEN_SENDER })
      await expect(
        aiHandlers['ai.personal_assistant.worktree.release'](
          { workRef: WORK_REF, keepFiles: false, force: false, options: {} },
          { senderId: null }
        )
      ).rejects.toMatchObject({ code: IpcErrorCode.FORBIDDEN_SENDER })
    })
  })
})
