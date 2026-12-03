import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { access, lstat, mkdir, realpath, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import { application } from '@application'
import { agentSessionService, type CreateDirectAgentSessionDto } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { agentWorkspaceWorktreeService } from '@data/services/AgentWorkspaceWorktreeService'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentWorkspaceWorktreeEntity,
  type WorktreeWorkspaceSource
} from '@shared/data/api/schemas/agentWorkspaces'
import { type GitWorktreeErrorCode, gitWorktreeErrorCodes } from '@shared/ipc/errors/gitWorktree'
import type {
  GitWorktreeBranch,
  GitWorktreeBulkCleanResult,
  GitWorktreeCreateProgressEvent,
  GitWorktreeCreateProgressStage,
  GitWorktreeManagedItem,
  GitWorktreeOverview,
  GitWorktreeReconcileResult,
  GitWorktreeRemovalInspection,
  GitWorktreeRemovalResult,
  GitWorktreeWorkspaceInfo
} from '@shared/ipc/schemas/gitWorktree'
import { KeyedMutex } from '@shared/utils/async'

import { type GitCli, gitCli as defaultGitCli } from './gitCli'
import { type GitExecutableResolver, gitExecutableResolver as defaultGitExecutableResolver } from './gitExecutable'
import { probeGitRepo } from './gitProbe'
import { GitCommandError } from './gitTypes'
import { copyWorktreeIncludes } from './worktreeInclude'
import {
  buildRepoBucketName,
  buildWorktreeDirectoryPath,
  DEFAULT_WORKTREE_BRANCH_PREFIX,
  generateDefaultBranchName,
  isPathStrictlyInside
} from './worktreePath'

const logger = loggerService.withContext('GitWorktreeService')
const STARTUP_RECONCILE_DELAY_MS = 1_500
const IDLE_CLEAN_INTERVAL_MS = 6 * 60 * 60 * 1_000
const DAY_MS = 24 * 60 * 60 * 1_000

export type CreateWorktreeAgentSessionDto = Omit<CreateDirectAgentSessionDto, 'workspace'> & {
  workspace: WorktreeWorkspaceSource
}

export interface GitWorktreeServiceDeps {
  gitCli?: GitCli
  resolver?: GitExecutableResolver
  getWorktreesRoot?: () => string
  getBranchPrefix?: () => string
  getAutoCleanIdleDays?: () => number
  getAutoCleanDeleteBranch?: () => boolean
  isSessionBusy?: (sessionId: string) => boolean
  onCreateProgress?: (event: GitWorktreeCreateProgressEvent) => void
}

export class GitWorktreeError extends Error {
  readonly code: GitWorktreeErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: GitWorktreeErrorCode, message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'GitWorktreeError'
    this.code = code
    this.details = details
  }
}

function isNonZeroExit(error: unknown, code?: number): error is GitCommandError {
  return (
    error instanceof GitCommandError &&
    error.code === 'non_zero_exit' &&
    (code === undefined || error.exitCode === code)
  )
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof GitWorktreeError && error.code === gitWorktreeErrorCodes.GIT_WORKTREE_CANCELLED) ||
    (error instanceof GitCommandError && error.code === 'aborted') ||
    (error instanceof Error && error.name === 'AbortError')
  )
}

function parseBranchRefs(stdout: string): GitWorktreeBranch[] {
  const branches: GitWorktreeBranch[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue
    const [name, fullRef, headMarker] = line.split('\t')
    if (!name || !fullRef) continue
    if (fullRef.endsWith('/HEAD') || name.endsWith('/HEAD')) continue
    branches.push({
      name,
      fullRef,
      isCurrent: headMarker?.trim() === '*',
      isRemote: fullRef.startsWith('refs/remotes/')
    })
  }
  return branches
}

function parsePorcelainStatusV2(stdout: string): {
  dirtyCount: number
  untrackedCount: number
  hasUpstream: boolean
} {
  const parts = stdout.split('\0')
  let dirtyCount = 0
  let untrackedCount = 0
  let hasUpstream = false

  for (let i = 0; i < parts.length; i++) {
    const record = parts[i]
    if (!record) continue
    if (record.startsWith('# ')) {
      if (record.startsWith('# branch.upstream ')) {
        hasUpstream = true
      }
      continue
    }
    if (record.startsWith('1 ') || record.startsWith('u ')) {
      dirtyCount++
      continue
    }
    if (record.startsWith('2 ')) {
      dirtyCount++
      // Porcelain v2 rename/copy entries append an extra NUL-separated origPath field.
      i++
      continue
    }
    if (record.startsWith('? ')) {
      untrackedCount++
    }
  }

  return { dirtyCount, untrackedCount, hasUpstream }
}

function parseCheckedOutBranches(porcelainStdout: string): Set<string> {
  const checkedOut = new Set<string>()
  for (const line of porcelainStdout.split(/\r?\n/u)) {
    if (line.startsWith('branch refs/heads/')) {
      checkedOut.add(line.slice('branch refs/heads/'.length).trim())
    }
  }
  return checkedOut
}

async function directoryExistsOnDisk(targetPath: string): Promise<boolean> {
  try {
    const info = await lstat(targetPath)
    return info.isDirectory()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

async function hashFileContent(targetPath: string): Promise<string | null> {
  const info = await stat(targetPath).catch(() => null)
  if (!info?.isFile()) return null
  return new Promise<string | null>((resolve) => {
    const hash = createHash('sha256')
    createReadStream(targetPath)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', () => resolve(null))
      .on('end', () => resolve(hash.digest('hex')))
  })
}

@Injectable('GitWorktreeService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['AiStreamManager', 'AgentSessionRuntimeService'])
export class GitWorktreeService extends BaseService {
  private readonly git: GitCli
  private readonly resolver: GitExecutableResolver
  private readonly getWorktreesRoot: () => string
  private readonly getBranchPrefix: () => string
  private readonly getAutoCleanIdleDays: () => number
  private readonly getAutoCleanDeleteBranch: () => boolean
  private readonly isSessionBusyFn: (sessionId: string) => boolean
  private readonly onCreateProgressFn: (event: GitWorktreeCreateProgressEvent) => void
  private readonly activeCreations = new Map<
    string,
    { controller: AbortController; promise: Promise<AgentSessionEntity> }
  >()
  private readonly workspaceLocks = new KeyedMutex()

  constructor(deps: GitWorktreeServiceDeps = {}) {
    super()
    this.git = deps.gitCli ?? defaultGitCli
    this.resolver = deps.resolver ?? defaultGitExecutableResolver
    this.getWorktreesRoot = deps.getWorktreesRoot ?? (() => application.getPath('feature.agents.worktrees'))
    this.getBranchPrefix =
      deps.getBranchPrefix ??
      (() => {
        try {
          return application.get('PreferenceService').get('agent.git.worktree.branch_prefix')
        } catch {
          return DEFAULT_WORKTREE_BRANCH_PREFIX
        }
      })
    this.getAutoCleanIdleDays =
      deps.getAutoCleanIdleDays ??
      (() => application.get('PreferenceService').get('agent.git.worktree.auto_clean_idle_days'))
    this.getAutoCleanDeleteBranch =
      deps.getAutoCleanDeleteBranch ??
      (() => application.get('PreferenceService').get('agent.git.worktree.auto_clean_delete_branch'))
    this.isSessionBusyFn =
      deps.isSessionBusy ??
      ((sid: string) =>
        application.get('AiStreamManager').hasUnsettledTopicWork(buildAgentSessionTopicId(sid)) ||
        application.get('AgentSessionRuntimeService').isSessionBusyForArchive(sid))
    this.onCreateProgressFn =
      deps.onCreateProgress ??
      ((event) => {
        application.get('IpcApiService').broadcast('git.worktree.create_progress', event)
      })
  }

  protected override onReady(): void {
    const timer = setTimeout(() => {
      void this.reconcileNow()
        .catch((error) => {
          logger.warn('Startup Git worktree reconciliation failed', { error })
        })
        .then(() => this.autoCleanIdleWorktrees())
        .catch((error) => {
          logger.warn('Startup idle Git worktree cleanup failed', { error })
        })
    }, STARTUP_RECONCILE_DELAY_MS)
    timer.unref?.()
    this.registerDisposable(() => clearTimeout(timer))
    this.registerInterval(() => this.autoCleanIdleWorktrees(), IDLE_CLEAN_INTERVAL_MS)
  }

  protected override onStop(): void {
    for (const { controller } of this.activeCreations.values()) {
      controller.abort(new Error('Application shutting down'))
    }
    this.activeCreations.clear()
  }

  /**
   * Inspect a workspace for Git worktree eligibility without spawning `git` on
   * non-Git directories or missing macOS Command Line Tools.
   */
  async inspectWorkspace(workspaceId: string): Promise<GitWorktreeWorkspaceInfo> {
    const workspace = agentWorkspaceService.getById(workspaceId)
    const probe = await probeGitRepo(workspace.path)
    if (!probe.isRepo) {
      return {
        isGitRepo: false,
        gitAvailable: false,
        hasCommits: false,
        currentBranch: null,
        defaultBaseRef: null,
        defaultBranchName: '',
        branches: []
      }
    }

    const resolution = await this.resolver.resolve()
    if (!resolution.available) {
      return {
        isGitRepo: true,
        gitAvailable: false,
        unavailableReason: resolution.reason,
        repoRoot: probe.rootDir,
        kind: probe.kind,
        hasCommits: false,
        currentBranch: null,
        defaultBaseRef: null,
        defaultBranchName: '',
        branches: []
      }
    }

    const repoRoot = await realpath(probe.rootDir).catch(() => path.resolve(probe.rootDir))
    const repoCommonDir = await this.resolveRepoCommonDir(repoRoot, probe.gitDir)
    const hasCommits = await this.hasCommits(repoRoot)
    const currentBranch = await this.getCurrentBranch(repoRoot)
    const branchesResult = await this.git.exec(
      ['for-each-ref', '--format=%(refname:short)%09%(refname)%09%(HEAD)', 'refs/heads', 'refs/remotes'],
      { cwd: repoRoot }
    )
    const branches = parseBranchRefs(branchesResult.stdout)

    let defaultBaseRef: string | null = null
    if (hasCommits) {
      defaultBaseRef = currentBranch ?? (await this.getShortHeadSha(repoRoot))
    }

    return {
      isGitRepo: true,
      gitAvailable: true,
      repoRoot,
      repoCommonDir,
      kind: probe.kind,
      hasCommits,
      currentBranch,
      defaultBaseRef,
      defaultBranchName: generateDefaultBranchName(undefined, undefined, this.getBranchPrefix()),
      defaultStoragePath: path.join(this.getWorktreesRoot(), buildRepoBucketName(repoRoot, repoCommonDir)),
      branches
    }
  }

  /**
   * Return Git CLI availability, version, managed worktrees storage path, and active worktrees
   * for the Settings → Git overview panel.
   */
  async getOverview(): Promise<GitWorktreeOverview> {
    const resolution = await this.resolver.resolve()
    let gitVersion: string | undefined
    if (resolution.available) {
      try {
        const res = await this.git.exec(['--version'], { cwd: process.cwd(), timeoutMs: 5_000 })
        gitVersion = res.stdout.trim() || undefined
      } catch (error) {
        logger.warn('Failed to query Git version', { error })
      }
    }

    const worktreesRoot = this.getWorktreesRoot()
    const activeRecords = agentWorkspaceWorktreeService.listActive()
    const mapped = await Promise.all(
      activeRecords.map(async (record): Promise<GitWorktreeManagedItem | null> => {
        let workspaceName = record.branch
        let workspacePath = record.workspacePath
        try {
          const workspace = agentWorkspaceService.getById(record.workspaceId, { includeWorktree: true })
          workspaceName = workspace.name
          workspacePath = workspace.path
        } catch {
          return null
        }

        let parentWorkspaceName = path.basename(record.repoCommonDir)
        let parentWorkspacePath = ''
        if (record.parentWorkspaceId) {
          try {
            const parent = agentWorkspaceService.getById(record.parentWorkspaceId)
            parentWorkspaceName = parent.name
            parentWorkspacePath = parent.path
          } catch {
            // Parent workspace may have been deleted while retaining worktree metadata.
          }
        }

        const existsOnDisk = await directoryExistsOnDisk(workspacePath).catch(() => false)
        const parsedCreatedAt = Date.parse(record.createdAt)
        return {
          workspaceId: record.workspaceId,
          workspaceName,
          workspacePath,
          parentWorkspaceId: record.parentWorkspaceId,
          parentWorkspaceName,
          parentWorkspacePath,
          branch: record.branch,
          baseRef: record.baseRef,
          branchCreatedByCherry: record.branchCreatedByCherry,
          existsOnDisk,
          createdAt: Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : 0
        }
      })
    )

    const worktrees = mapped
      .filter((item): item is GitWorktreeManagedItem => item !== null)
      .sort((a, b) => b.createdAt - a.createdAt)

    return {
      gitAvailable: resolution.available,
      ...(resolution.available
        ? {
            gitExecutablePath: resolution.executablePath,
            ...(gitVersion ? { gitVersion } : {})
          }
        : { unavailableReason: resolution.reason }),
      worktreesRoot,
      worktrees
    }
  }

  cancelCreate(operationId: string): boolean {
    const entry = this.activeCreations.get(operationId)
    if (!entry) return false
    entry.controller.abort(
      new GitWorktreeError(gitWorktreeErrorCodes.GIT_WORKTREE_CANCELLED, 'Worktree creation was cancelled')
    )
    return true
  }

  /**
   * Create a new isolated Git worktree checkout, copy `.worktreeinclude` files,
   * and atomically persist workspace, metadata, and session rows in SQLite.
   * Rolls back the worktree checkout and any newly created branch if anything fails.
   */
  createWorktreeSession(dto: CreateWorktreeAgentSessionDto): Promise<AgentSessionEntity> {
    const { operationId } = dto.workspace
    if (!operationId) {
      return this.runCreateWorktreeSession(dto, new AbortController())
    }

    // A retried create request reuses the operationId; share the in-flight run instead of checking out twice.
    const inFlight = this.activeCreations.get(operationId)
    if (inFlight) return inFlight.promise

    const controller = new AbortController()
    const promise = this.runCreateWorktreeSession(dto, controller)
    this.activeCreations.set(operationId, { controller, promise })
    const cleanup = () => {
      if (this.activeCreations.get(operationId)?.promise === promise) {
        this.activeCreations.delete(operationId)
      }
    }
    promise.then(cleanup, cleanup)
    return promise
  }

  private async runCreateWorktreeSession(
    dto: CreateWorktreeAgentSessionDto,
    controller: AbortController
  ): Promise<AgentSessionEntity> {
    const { parentWorkspaceId, branch: requestedBranch, baseRef: requestedBaseRef, operationId } = dto.workspace

    const emitProgress = (stage: GitWorktreeCreateProgressStage, detail?: string) => {
      if (!operationId) return
      const payload: GitWorktreeCreateProgressEvent = detail ? { operationId, stage, detail } : { operationId, stage }
      this.onCreateProgressFn(payload)
    }

    let worktreeCreated = false
    let rollbackBranch: string | null = null
    let repoRoot = ''
    let worktreePath = ''

    try {
      emitProgress('probing')

      const parentWorkspace = agentWorkspaceService.getById(parentWorkspaceId)
      if (parentWorkspace.type !== AGENT_WORKSPACE_TYPE.USER) {
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_NOT_GIT_REPO,
          'Worktree parent must be a user workspace'
        )
      }

      agentSessionService.assertCanCreateSession(dto.agentId, dto.model)

      const probe = await probeGitRepo(parentWorkspace.path)
      if (!probe.isRepo) {
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_NOT_GIT_REPO,
          'Selected workspace is not a Git repository'
        )
      }

      const resolution = await this.resolver.resolve(controller.signal)
      if (!resolution.available) {
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_UNAVAILABLE,
          resolution.reason === 'macos_clt_missing'
            ? 'Git is unavailable because macOS Command Line Tools are not installed'
            : 'Git executable was not found',
          { unavailableReason: resolution.reason }
        )
      }

      repoRoot = await realpath(probe.rootDir).catch(() => path.resolve(probe.rootDir))
      const repoCommonDir = await this.resolveRepoCommonDir(repoRoot, probe.gitDir)

      if (!(await this.hasCommits(repoRoot, controller.signal))) {
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_NO_COMMITS,
          'Repository has no commits yet; make an initial commit before creating an isolated copy'
        )
      }

      const currentBranch = await this.getCurrentBranch(repoRoot, controller.signal)
      const baseRef =
        requestedBaseRef?.trim() || currentBranch || (await this.getShortHeadSha(repoRoot, controller.signal))
      if (!baseRef) {
        throw new GitWorktreeError(gitWorktreeErrorCodes.GIT_WORKTREE_INVALID_BASE_REF, 'Unable to resolve base ref')
      }

      try {
        await this.git.exec(['rev-parse', '--verify', `${baseRef}^{commit}`], {
          cwd: repoRoot,
          signal: controller.signal
        })
      } catch (error) {
        if (isAbortError(error)) throw error
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_INVALID_BASE_REF,
          `Base ref is invalid or has no commits: ${baseRef}`,
          { baseRef },
          error
        )
      }

      const { branch, branchCreatedByCherry } = await this.resolveTargetBranch(
        repoRoot,
        requestedBranch,
        dto.name,
        controller.signal
      )

      this.throwIfAborted(controller.signal)

      const worktreesRoot = this.getWorktreesRoot()
      const shortId = randomUUID().slice(0, 8)
      worktreePath = buildWorktreeDirectoryPath(worktreesRoot, repoRoot, repoCommonDir, branch, shortId)
      await mkdir(path.dirname(worktreePath), { recursive: true })

      emitProgress('creating_worktree', branch)
      const addArgs = branchCreatedByCherry
        ? ['worktree', 'add', '-b', branch, worktreePath, baseRef]
        : ['worktree', 'add', worktreePath, branch]

      await this.git.exec(addArgs, { cwd: repoRoot, signal: controller.signal })
      worktreeCreated = true
      if (branchCreatedByCherry) rollbackBranch = branch

      emitProgress('copying_includes')
      const includeResult = await copyWorktreeIncludes({
        repoRoot,
        worktreePath,
        gitCli: this.git,
        signal: controller.signal
      })
      if (includeResult.warnings.length > 0) {
        logger.warn('Worktree include copy completed with warnings', {
          worktreePath,
          warnings: includeResult.warnings
        })
      }

      this.throwIfAborted(controller.signal)

      emitProgress('saving_session')
      const sessionId = randomUUID()
      const now = Date.now()
      application.get('DbService').withWriteTx((tx) => {
        const worktreeWorkspace = agentWorkspaceService.createWorktreeWorkspaceTx(tx, {
          path: worktreePath,
          name: `${parentWorkspace.name} (${branch})`
        })
        agentWorkspaceWorktreeService.createTx(tx, {
          workspaceId: worktreeWorkspace.id,
          parentWorkspaceId: parentWorkspace.id,
          repoCommonDir,
          branch,
          baseRef,
          branchCreatedByCherry,
          includeFiles: includeResult.copiedPaths
        })
        agentSessionService.createWithPreparedWorkspaceTx(
          tx,
          sessionId,
          {
            agentId: dto.agentId,
            name: dto.name,
            description: dto.description,
            model: dto.model
          },
          worktreeWorkspace.id,
          'conversation',
          now,
          null
        )
      })

      agentSessionService.notifyReadModelChange([sessionId], 'membership')
      emitProgress('completed', sessionId)
      return agentSessionService.getById(sessionId)
    } catch (error) {
      if (worktreeCreated && repoRoot && worktreePath) {
        emitProgress('rolling_back')
        await this.rollbackWorktreeCheckout(repoRoot, worktreePath, rollbackBranch)
      }
      if (isAbortError(error)) {
        emitProgress('cancelled')
        if (error instanceof GitWorktreeError) throw error
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_CANCELLED,
          'Worktree creation was cancelled',
          undefined,
          error
        )
      }
      emitProgress('failed', error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  /**
   * Inspect safety guarantees, dirty state, unpushed commits, and active turns
   * before removing a worktree directory.
   */
  async inspectRemoval(workspaceId: string): Promise<GitWorktreeRemovalInspection> {
    const metadata = agentWorkspaceWorktreeService.getByWorkspaceId(workspaceId)
    let workspace
    try {
      workspace = agentWorkspaceService.getById(workspaceId, { includeWorktree: true })
    } catch {
      workspace = null
    }
    if (!metadata || !workspace || workspace.type !== AGENT_WORKSPACE_TYPE.WORKTREE) {
      throw new GitWorktreeError(gitWorktreeErrorCodes.GIT_WORKTREE_NOT_FOUND, `Worktree not found: ${workspaceId}`)
    }

    const worktreesRoot = this.getWorktreesRoot()
    const directoryExists = await directoryExistsOnDisk(workspace.path)
    const containedInManagedRoot = await this.isContainedInManagedRoot(worktreesRoot, workspace.path, directoryExists)

    const sessionIds = agentSessionService.listIdsByWorkspace(workspaceId)
    const activeSessionIds = sessionIds.filter((sid) => this.isSessionBusyFn(sid))

    if (!directoryExists || !containedInManagedRoot) {
      return {
        workspaceId,
        workspacePath: workspace.path,
        branch: metadata.branch,
        baseRef: metadata.baseRef,
        branchCreatedByCherry: metadata.branchCreatedByCherry,
        alreadyRemoved: metadata.removedAt !== null,
        directoryExists,
        containedInManagedRoot,
        activeSessionIds,
        dirtyCount: 0,
        untrackedCount: 0,
        unpushedCount: 0,
        hasUpstream: false,
        isClean: true,
        isPushedOrMerged: directoryExists ? false : true,
        canRemoveWithoutForce: !directoryExists && containedInManagedRoot && activeSessionIds.length === 0,
        defaultDeleteBranch: false
      }
    }

    const probe = await probeGitRepo(workspace.path)
    if (!probe.isRepo) {
      return {
        workspaceId,
        workspacePath: workspace.path,
        branch: metadata.branch,
        baseRef: metadata.baseRef,
        branchCreatedByCherry: metadata.branchCreatedByCherry,
        alreadyRemoved: metadata.removedAt !== null,
        directoryExists: true,
        containedInManagedRoot,
        activeSessionIds,
        dirtyCount: 0,
        untrackedCount: 0,
        unpushedCount: 1,
        hasUpstream: false,
        isClean: true,
        isPushedOrMerged: false,
        canRemoveWithoutForce: false,
        defaultDeleteBranch: false
      }
    }

    const resolution = await this.resolver.resolve()
    if (!resolution.available) {
      throw new GitWorktreeError(
        gitWorktreeErrorCodes.GIT_WORKTREE_UNAVAILABLE,
        'Git executable is unavailable to inspect worktree state',
        { unavailableReason: resolution.reason }
      )
    }

    const statusResult = await this.git.exec(
      [
        '-c',
        'core.quotePath=false',
        '-c',
        'status.showUntrackedFiles=all',
        'status',
        '--porcelain=v2',
        '--branch',
        '-z',
        '--ignore-submodules=none'
      ],
      { cwd: workspace.path }
    )
    const { dirtyCount: trackedDirtyCount, untrackedCount, hasUpstream } = parsePorcelainStatusV2(statusResult.stdout)
    // Included copies are git-ignored, so porcelain hides edits to them.
    const includeDirtyCount = await this.countModifiedIncludeFiles(workspace.path, metadata)
    const dirtyCount = trackedDirtyCount + includeDirtyCount

    const unpushedCount = await this.countUnpushedCommits(workspace.path, metadata.baseRef, hasUpstream)
    const isMergedIntoBase = await this.isMergedIntoRef(workspace.path, metadata.baseRef)

    const isClean = dirtyCount === 0 && untrackedCount === 0
    const isPushedOrMerged = (hasUpstream && unpushedCount === 0) || isMergedIntoBase
    const canRemoveWithoutForce =
      containedInManagedRoot && activeSessionIds.length === 0 && isClean && unpushedCount === 0
    const defaultDeleteBranch = metadata.branchCreatedByCherry && isClean && isPushedOrMerged

    return {
      workspaceId,
      workspacePath: workspace.path,
      branch: metadata.branch,
      baseRef: metadata.baseRef,
      branchCreatedByCherry: metadata.branchCreatedByCherry,
      alreadyRemoved: metadata.removedAt !== null,
      directoryExists: true,
      containedInManagedRoot,
      activeSessionIds,
      dirtyCount,
      untrackedCount,
      unpushedCount,
      hasUpstream,
      isClean,
      isPushedOrMerged,
      canRemoveWithoutForce,
      defaultDeleteBranch
    }
  }

  private async countModifiedIncludeFiles(
    worktreePath: string,
    metadata: AgentWorkspaceWorktreeEntity
  ): Promise<number> {
    if (metadata.includeFiles.length === 0) return 0
    const parentPath = metadata.parentWorkspaceId
      ? agentWorkspaceService.getById(metadata.parentWorkspaceId).path
      : null
    let modified = 0
    for (const relPath of metadata.includeFiles) {
      const worktreeHash = await hashFileContent(path.join(worktreePath, relPath))
      const sourceHash = parentPath ? await hashFileContent(path.join(parentPath, relPath)) : null
      if (worktreeHash !== sourceHash) modified++
    }
    return modified
  }

  /**
   * Remove a managed worktree checkout safely and mark `removed_at` in SQLite.
   * Refuses containment violations and active turns unconditionally; refuses
   * dirty/unpushed checkouts unless `force: true` is supplied.
   */
  async removeWorktree(input: {
    workspaceId: string
    force?: boolean
    deleteBranch?: boolean
  }): Promise<GitWorktreeRemovalResult> {
    return this.workspaceLocks.runExclusive(input.workspaceId, async () => {
      const inspection = await this.inspectRemoval(input.workspaceId)
      const metadata = agentWorkspaceWorktreeService.getByWorkspaceId(input.workspaceId)
      if (!metadata) {
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_NOT_FOUND,
          `Worktree not found: ${input.workspaceId}`
        )
      }

      if (!inspection.containedInManagedRoot) {
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_OUTSIDE_MANAGED_ROOT,
          `Refusing to remove worktree outside managed root: ${inspection.workspacePath}`,
          { workspacePath: inspection.workspacePath }
        )
      }

      if (inspection.activeSessionIds.length > 0) {
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_ACTIVE_TURN,
          'Cannot remove worktree while an Agent turn is running',
          { activeSessionIds: inspection.activeSessionIds }
        )
      }

      if (!input.force && !inspection.canRemoveWithoutForce) {
        throw new GitWorktreeError(
          gitWorktreeErrorCodes.GIT_WORKTREE_REQUIRES_FORCE,
          'Worktree has uncommitted changes or unpushed commits; explicit confirmation is required',
          { inspection }
        )
      }

      const repoCwd = await this.resolveRepoGitExecutionTarget(metadata.repoCommonDir)

      if (inspection.directoryExists) {
        const removeArgs = input.force
          ? ['worktree', 'remove', '--force', inspection.workspacePath]
          : ['worktree', 'remove', inspection.workspacePath]
        await this.execAgainstRepo(repoCwd, removeArgs)
        await this.execAgainstRepo(repoCwd, ['worktree', 'prune']).catch((error) => {
          logger.warn('git worktree prune failed after removal', { workspaceId: input.workspaceId, error })
        })
      } else {
        await this.execAgainstRepo(repoCwd, ['worktree', 'prune']).catch((error) => {
          logger.warn('git worktree prune failed for missing directory', { workspaceId: input.workspaceId, error })
        })
      }

      let branchDeleted = false
      let branchDeleteWarning: string | undefined
      if (input.deleteBranch) {
        try {
          await this.execAgainstRepo(repoCwd, ['branch', input.force ? '-D' : '-d', metadata.branch])
          branchDeleted = true
        } catch (error) {
          branchDeleteWarning = error instanceof Error ? error.message : String(error)
          logger.warn('Optional worktree branch delete failed', {
            workspaceId: input.workspaceId,
            branch: metadata.branch,
            error
          })
        }
      }

      agentWorkspaceWorktreeService.markRemoved(input.workspaceId)
      const sessionIds = agentSessionService.listIdsByWorkspace(input.workspaceId)
      agentWorkspaceWorktreeService.cleanupIfUnreferenced(input.workspaceId, inspection.workspacePath)
      if (sessionIds.length > 0) {
        agentSessionService.notifyReadModelChange(sessionIds, 'projection')
      }

      return {
        workspaceId: input.workspaceId,
        removed: true,
        branchDeleted,
        ...(branchDeleteWarning ? { branchDeleteWarning } : {})
      }
    })
  }

  /**
   * Auto-clean an unreferenced worktree during bulk permanent session purge ONLY
   * when it is strictly clean and pushed/merged; leaves dirty or unpushed copies
   * intact so user work is never lost. The branch goes only when the user opted in.
   */
  async autoCleanIfCleanAndPushed(workspaceId: string): Promise<boolean> {
    if (agentSessionService.listIdsByWorkspace(workspaceId).length > 0) {
      return false
    }
    return this.cleanIfSafe(workspaceId)
  }

  /**
   * Remove every managed worktree that is clean, pushed or merged, and has no
   * running turn. With `idleSince`, only copies unused since that time qualify.
   */
  async cleanSafeWorktrees(options: { idleSince?: number } = {}): Promise<GitWorktreeBulkCleanResult> {
    const removedWorkspaceIds: string[] = []
    let keptCount = 0
    for (const record of agentWorkspaceWorktreeService.listActive()) {
      let removed = false
      if (options.idleSince === undefined || this.lastUsedAt(record) < options.idleSince) {
        removed = await this.cleanIfSafe(record.workspaceId).catch((error) => {
          logger.warn('Skipped worktree during bulk cleanup', { workspaceId: record.workspaceId, error })
          return false
        })
      }
      if (removed) removedWorkspaceIds.push(record.workspaceId)
      else keptCount++
    }
    return { removedWorkspaceIds, keptCount }
  }

  private lastUsedAt(record: AgentWorkspaceWorktreeEntity): number {
    const createdAt = Date.parse(record.createdAt)
    return Math.max(
      Number.isFinite(createdAt) ? createdAt : 0,
      agentSessionService.getLastActivityAtByWorkspace(record.workspaceId) ?? 0
    )
  }

  private async autoCleanIdleWorktrees(): Promise<void> {
    const idleDays = this.getAutoCleanIdleDays()
    if (!(idleDays > 0)) return
    const { removedWorkspaceIds } = await this.cleanSafeWorktrees({ idleSince: Date.now() - idleDays * DAY_MS })
    if (removedWorkspaceIds.length > 0) {
      logger.info('Removed idle Git worktrees', { idleDays, removedWorkspaceIds })
    }
  }

  private async cleanIfSafe(workspaceId: string): Promise<boolean> {
    let inspection: GitWorktreeRemovalInspection
    try {
      inspection = await this.inspectRemoval(workspaceId)
    } catch (error) {
      if (error instanceof GitWorktreeError && error.code === gitWorktreeErrorCodes.GIT_WORKTREE_NOT_FOUND) {
        return false
      }
      logger.warn('Skipped automatic worktree cleanup after inspection error', { workspaceId, error })
      return false
    }

    if (inspection.alreadyRemoved) {
      agentWorkspaceWorktreeService.cleanupIfUnreferenced(workspaceId, inspection.workspacePath)
      return true
    }

    if (!inspection.directoryExists) {
      const metadata = agentWorkspaceWorktreeService.getByWorkspaceId(workspaceId)
      if (metadata) {
        const repoTarget = await this.resolveRepoGitExecutionTarget(metadata.repoCommonDir)
        await this.execAgainstRepo(repoTarget, ['worktree', 'prune']).catch(() => {})
      }
      agentWorkspaceWorktreeService.markRemoved(workspaceId)
      agentWorkspaceWorktreeService.cleanupIfUnreferenced(workspaceId, inspection.workspacePath)
      return true
    }

    if (
      !inspection.containedInManagedRoot ||
      inspection.activeSessionIds.length > 0 ||
      !inspection.isClean ||
      !inspection.isPushedOrMerged ||
      inspection.unpushedCount > 0
    ) {
      return false
    }

    await this.removeWorktree({
      workspaceId,
      force: false,
      deleteBranch: inspection.branchCreatedByCherry && this.getAutoCleanDeleteBranch()
    })
    return true
  }

  /**
   * Mark worktree metadata entries whose checkout directory no longer exists on
   * disk and run `git worktree prune` on affected repositories.
   */
  async reconcileNow(): Promise<GitWorktreeReconcileResult> {
    const activeWorktrees = agentWorkspaceWorktreeService.listActive()
    const markedRemovedWorkspaceIds: string[] = []
    const reposToPrune = new Set<string>()

    for (const item of activeWorktrees) {
      let exists = true
      try {
        await access(item.workspacePath)
        exists = await directoryExistsOnDisk(item.workspacePath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          exists = false
        } else {
          logger.warn('Skipped worktree reconcile entry due to filesystem access error', {
            workspaceId: item.workspaceId,
            workspacePath: item.workspacePath,
            error
          })
          continue
        }
      }

      const canonicalCommonDir = await realpath(item.repoCommonDir).catch(() => path.resolve(item.repoCommonDir))
      if (exists) {
        reposToPrune.add(canonicalCommonDir)
        continue
      }

      agentWorkspaceWorktreeService.markRemoved(item.workspaceId)
      const sessionIds = agentSessionService.listIdsByWorkspace(item.workspaceId)
      agentWorkspaceWorktreeService.cleanupIfUnreferenced(item.workspaceId, item.workspacePath)
      if (sessionIds.length > 0) {
        agentSessionService.notifyReadModelChange(sessionIds, 'projection')
      }
      markedRemovedWorkspaceIds.push(item.workspaceId)
      reposToPrune.add(canonicalCommonDir)
    }

    let prunedRepoCount = 0
    const resolution = await this.resolver.resolve()
    if (resolution.available) {
      for (const repoCommonDir of reposToPrune) {
        try {
          const target = await this.resolveRepoGitExecutionTarget(repoCommonDir)
          await this.execAgainstRepo(target, ['worktree', 'prune'])
          prunedRepoCount++
        } catch (error) {
          logger.warn('git worktree prune failed during reconciliation', { repoCommonDir, error })
        }
      }
    }

    return { markedRemovedWorkspaceIds, prunedRepoCount }
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) {
      throw new GitWorktreeError(
        gitWorktreeErrorCodes.GIT_WORKTREE_CANCELLED,
        'Worktree creation was cancelled',
        undefined,
        signal.reason
      )
    }
  }

  private async resolveRepoCommonDir(repoRoot: string, fallbackGitDir: string): Promise<string> {
    try {
      const res = await this.git.exec(['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: repoRoot })
      const trimmed = res.stdout.trim()
      if (trimmed) {
        const resolved = path.isAbsolute(trimmed) ? trimmed : path.resolve(repoRoot, trimmed)
        return await realpath(resolved).catch(() => path.resolve(resolved))
      }
    } catch {
      // Fallback for older Git binaries lacking --path-format=absolute
      const res = await this.git.exec(['rev-parse', '--git-common-dir'], { cwd: repoRoot }).catch(() => null)
      const raw = res?.stdout.trim()
      if (raw) {
        const resolved = path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw)
        return await realpath(resolved).catch(() => path.resolve(resolved))
      }
    }
    return await realpath(fallbackGitDir).catch(() => path.resolve(fallbackGitDir))
  }

  private async hasCommits(repoRoot: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.git.exec(['rev-parse', '--verify', 'HEAD'], { cwd: repoRoot, signal })
      return true
    } catch (error) {
      if (isNonZeroExit(error)) return false
      throw error
    }
  }

  private async getCurrentBranch(repoRoot: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const res = await this.git.exec(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: repoRoot, signal })
      return res.stdout.trim() || null
    } catch (error) {
      if (isNonZeroExit(error)) return null
      throw error
    }
  }

  private async getShortHeadSha(repoRoot: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const res = await this.git.exec(['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, signal })
      return res.stdout.trim() || null
    } catch (error) {
      if (isNonZeroExit(error)) return null
      throw error
    }
  }

  private async resolveTargetBranch(
    repoRoot: string,
    requestedBranch: string | undefined,
    sessionName: string,
    signal: AbortSignal
  ): Promise<{ branch: string; branchCreatedByCherry: boolean }> {
    const worktreeListResult = await this.git.exec(['worktree', 'list', '--porcelain'], { cwd: repoRoot, signal })
    const checkedOutBranches = parseCheckedOutBranches(worktreeListResult.stdout)

    if (!requestedBranch?.trim()) {
      const baseCandidate = generateDefaultBranchName(sessionName, undefined, this.getBranchPrefix())
      let candidate = baseCandidate
      let suffix = 2
      while (checkedOutBranches.has(candidate) || (await this.localBranchExists(repoRoot, candidate, signal))) {
        candidate = `${baseCandidate}-${suffix}`
        suffix++
      }
      return { branch: candidate, branchCreatedByCherry: true }
    }

    const branch = requestedBranch.trim()
    try {
      await this.git.exec(['check-ref-format', '--branch', branch], { cwd: repoRoot, signal })
    } catch (error) {
      if (isAbortError(error)) throw error
      throw new GitWorktreeError(
        gitWorktreeErrorCodes.GIT_WORKTREE_INVALID_BRANCH,
        `Invalid Git branch name: ${branch}`,
        { branch },
        error
      )
    }

    if (checkedOutBranches.has(branch)) {
      throw new GitWorktreeError(
        gitWorktreeErrorCodes.GIT_WORKTREE_BRANCH_IN_USE,
        `Branch '${branch}' is already checked out in another worktree`,
        { branch }
      )
    }

    const exists = await this.localBranchExists(repoRoot, branch, signal)
    return { branch, branchCreatedByCherry: !exists }
  }

  private async localBranchExists(repoRoot: string, branch: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.git.exec(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repoRoot, signal })
      return true
    } catch (error) {
      if (isNonZeroExit(error, 1)) return false
      throw error
    }
  }

  private async rollbackWorktreeCheckout(
    repoRoot: string,
    worktreePath: string,
    rollbackBranch: string | null
  ): Promise<void> {
    try {
      await this.git.exec(['worktree', 'remove', '--force', worktreePath], { cwd: repoRoot })
    } catch {
      await rm(worktreePath, { recursive: true, force: true }).catch(() => {})
      await this.git.exec(['worktree', 'prune'], { cwd: repoRoot }).catch(() => {})
    }
    if (rollbackBranch) {
      await this.git.exec(['branch', '-D', rollbackBranch], { cwd: repoRoot }).catch((error) => {
        logger.warn('Failed to delete rolled-back worktree branch', { rollbackBranch, error })
      })
    }
  }

  private async isContainedInManagedRoot(
    worktreesRoot: string,
    targetPath: string,
    directoryExists: boolean
  ): Promise<boolean> {
    const resolvedRoot = path.resolve(worktreesRoot)
    const realRoot = await realpath(worktreesRoot).catch(() => resolvedRoot)
    if (directoryExists) {
      const realTarget = await realpath(targetPath)
      return isPathStrictlyInside(realRoot, realTarget)
    }
    const resolvedTarget = path.resolve(targetPath)
    return isPathStrictlyInside(resolvedRoot, resolvedTarget) || isPathStrictlyInside(realRoot, resolvedTarget)
  }

  private async countUnpushedCommits(worktreePath: string, baseRef: string, hasUpstream: boolean): Promise<number> {
    if (hasUpstream) {
      try {
        const res = await this.git.exec(['rev-list', '--count', '@{u}..HEAD'], { cwd: worktreePath })
        const count = Number.parseInt(res.stdout.trim(), 10)
        if (Number.isFinite(count)) return count
      } catch {
        // Fall through to baseRef comparison if @{u} cannot be resolved.
      }
    }

    try {
      const res = await this.git.exec(['rev-list', '--count', `${baseRef}..HEAD`], { cwd: worktreePath })
      const count = Number.parseInt(res.stdout.trim(), 10)
      return Number.isFinite(count) ? count : 1
    } catch {
      // Conservative fallback when neither upstream nor baseRef can be resolved.
      return 1
    }
  }

  private async isMergedIntoRef(worktreePath: string, baseRef: string): Promise<boolean> {
    try {
      await this.git.exec(['merge-base', '--is-ancestor', 'HEAD', baseRef], { cwd: worktreePath })
      return true
    } catch {
      return false
    }
  }

  private async resolveRepoGitExecutionTarget(repoCommonDir: string): Promise<{ cwd: string; prefixArgs: string[] }> {
    const candidateRoot = path.basename(repoCommonDir) === '.git' ? path.dirname(repoCommonDir) : repoCommonDir
    if (await directoryExistsOnDisk(candidateRoot)) {
      if (path.basename(repoCommonDir) === '.git') {
        return { cwd: candidateRoot, prefixArgs: [] }
      }
      return { cwd: candidateRoot, prefixArgs: [`--git-dir=${repoCommonDir}`] }
    }
    return { cwd: this.getWorktreesRoot(), prefixArgs: [`--git-dir=${repoCommonDir}`] }
  }

  private execAgainstRepo(target: { cwd: string; prefixArgs: string[] }, args: readonly string[]) {
    return this.git.exec([...target.prefixArgs, ...args], { cwd: target.cwd })
  }
}
