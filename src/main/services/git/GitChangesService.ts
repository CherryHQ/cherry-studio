import { randomUUID } from 'node:crypto'
import { access, lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { shell } from 'electron'

import { application } from '@application'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { agentWorkspaceWorktreeService } from '@data/services/AgentWorkspaceWorktreeService'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { type AgentWorkspaceEntity, AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { type GitChangesErrorCode, gitChangesErrorCodes } from '@shared/ipc/errors/gitChanges'
import type {
  GitBranchInfo,
  GitBranchSwitchDirtyStrategy,
  GitChangedFile,
  GitChangesStatus,
  GitCommitResult,
  GitFileDiff,
  GitGenerateCommitMessageResult,
  GitPathSelection,
  GitPushResult,
  GitStashActionResult,
  GitStashEntry,
  GitSwitchBranchResult,
  GitUndoResult
} from '@shared/ipc/schemas/gitChanges'
import { KeyedMutex } from '@shared/utils/async'

import { type GitCli, gitCli as defaultGitCli } from './gitCli'
import {
  buildFullAdditionPatch,
  countPatchStats,
  isBinaryBuffer,
  isGitBinaryPatch,
  MAX_AI_COMMIT_DIFF_CHARS,
  MAX_DIFF_FILE_BYTES,
  MAX_DIFF_LINES,
  sanitizeGeneratedCommitMessage
} from './gitDiff'
import { type GitExecutableResolver, gitExecutableResolver as defaultGitExecutableResolver } from './gitExecutable'
import { probeGitRepo } from './gitProbe'
import { classifyPushError, parseGitStatusPorcelainV2 } from './gitStatusParser'
import { GitCommandError } from './gitTypes'
import { isPathStrictlyInside } from './worktreePath'

const PUSH_TIMEOUT_MS = 60_000
const STASH_REF_PATTERN = /^stash@\{\d+\}$/u

function parseStashList(stdout: string): GitStashEntry[] {
  const entries: GitStashEntry[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue
    const [rawRef, rawCreatedAt, ...msgParts] = line.split('\t')
    const ref = rawRef?.trim() ?? ''
    if (!STASH_REF_PATTERN.test(ref)) continue
    entries.push({
      ref,
      message: msgParts.join('\t').trim(),
      ...(rawCreatedAt?.trim() ? { createdAt: rawCreatedAt.trim() } : {})
    })
  }
  return entries
}
const COMMIT_MESSAGE_SYSTEM_PROMPT = [
  'You write concise, accurate Git commit messages from unified diffs.',
  'Output only the commit message text with no surrounding quotes or markdown code fences.',
  'Use an imperative present-tense subject line (50-72 characters), optionally followed by a blank line and short bullet points when multiple distinct changes exist.'
].join('\n')

// User file names can contain git pathspec magic (e.g. `[id].tsx`); force literal matching so they cannot glob onto siblings.
const literalPathspec = (filePath: string): string => `:(literal)${filePath}`

export class GitChangesError extends Error {
  readonly code: GitChangesErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: GitChangesErrorCode, message: string, details?: Record<string, unknown>, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'GitChangesError'
    this.code = code
    this.details = details
  }
}

export interface GitChangesGenerateTextInput {
  modelId: string
  system: string
  prompt: string
}

export interface GitChangesServiceDeps {
  gitCli?: GitCli
  resolver?: GitExecutableResolver
  trashItem?: (targetPath: string) => Promise<void>
  isSessionBusy?: (sessionId: string) => boolean
  resolveWorkspace?: (workspaceId: string) => AgentWorkspaceEntity
  listSessionIdsByWorkspace?: (workspaceId: string) => string[]
  updateWorktreeBranch?: (workspaceId: string, branch: string, branchCreatedByCherry: boolean) => void
  generateText?: (input: GitChangesGenerateTextInput) => Promise<string>
}

interface ResolvedRepoContext {
  workspace: AgentWorkspaceEntity
  repoRoot: string
  gitDir: string
  kind: 'main' | 'worktree'
}

function isNonZeroExit(error: unknown, code?: number): error is GitCommandError {
  return (
    error instanceof GitCommandError &&
    error.code === 'non_zero_exit' &&
    (code === undefined || error.exitCode === code)
  )
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

async function safeLstat(targetPath: string) {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function validateNormalizedRepoRelPath(rawPath: string): string {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_INVALID_PATH, `Invalid repository path: ${rawPath}`)
  }
  if (path.isAbsolute(rawPath) || /^[A-Za-z]:/u.test(rawPath)) {
    throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_INVALID_PATH, `Invalid repository path: ${rawPath}`)
  }
  const normalized = path.posix.normalize(rawPath)
  const segments = normalized.split('/')
  if (
    !normalized ||
    normalized === '.' ||
    segments.some((segment) => !segment || segment === '.' || segment === '..' || segment === '.git')
  ) {
    throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_INVALID_PATH, `Invalid repository path: ${rawPath}`)
  }
  return normalized
}

async function resolveContainmentPath(repoRoot: string, repoRelPath: string): Promise<string> {
  const safeRel = validateNormalizedRepoRelPath(repoRelPath)
  const resolvedRoot = await realpath(repoRoot).catch(() => path.resolve(repoRoot))
  const absPath = path.resolve(resolvedRoot, safeRel)

  if (!isPathStrictlyInside(resolvedRoot, absPath)) {
    throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_INVALID_PATH, `Path escapes repository: ${repoRelPath}`)
  }

  let cursor = absPath
  while (cursor !== resolvedRoot) {
    const stat = await safeLstat(cursor)
    if (stat) {
      const realCursor = await realpath(cursor)
      if (realCursor !== resolvedRoot && !isPathStrictlyInside(resolvedRoot, realCursor)) {
        throw new GitChangesError(
          gitChangesErrorCodes.GIT_CHANGES_INVALID_PATH,
          `Symlink path escapes repository: ${repoRelPath}`
        )
      }
      break
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }

  return absPath
}

function parseCheckedOutWorktreeBranches(porcelainStdout: string, currentRepoRoot: string): Set<string> {
  const checkedOutElsewhere = new Set<string>()
  const blocks = porcelainStdout.split(/\r?\n\r?\n/u)
  for (const block of blocks) {
    const lines = block.split(/\r?\n/u)
    let worktreePath: string | null = null
    let branchName: string | null = null
    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        worktreePath = line.slice('worktree '.length).trim()
      } else if (line.startsWith('branch refs/heads/')) {
        branchName = line.slice('branch refs/heads/'.length).trim()
      }
    }
    if (worktreePath && branchName && path.resolve(worktreePath) !== path.resolve(currentRepoRoot)) {
      checkedOutElsewhere.add(branchName)
    }
  }
  return checkedOutElsewhere
}

function parseBranches(stdout: string, checkedOutElsewhere: ReadonlySet<string>): GitBranchInfo[] {
  const branches: GitBranchInfo[] = []
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line.trim()) continue
    const [name, fullRef, headMarker] = line.split('\t')
    if (!name || !fullRef) continue
    if (fullRef.endsWith('/HEAD') || name.endsWith('/HEAD')) continue
    const isRemote = fullRef.startsWith('refs/remotes/')
    branches.push({
      name,
      fullRef,
      isCurrent: headMarker?.trim() === '*',
      isRemote,
      ...(!isRemote && checkedOutElsewhere.has(name) ? { checkedOutInOtherWorktree: true } : {})
    })
  }
  return branches
}

async function defaultGenerateText(input: GitChangesGenerateTextInput): Promise<string> {
  if (!input.modelId.includes('::')) {
    throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_AI_UNAVAILABLE, 'A configured model is required')
  }
  const result = await application.get('AiService').generateText({
    uniqueModelId: input.modelId as `${string}::${string}`,
    conversation: { id: `git-changes:${randomUUID()}` },
    system: input.system,
    messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }],
    disableTools: true
  })
  return result.text
}

export class GitChangesService {
  private readonly git: GitCli
  private readonly resolver: GitExecutableResolver
  private readonly trashItemFn: (targetPath: string) => Promise<void>
  private readonly isSessionBusyFn: (sessionId: string) => boolean
  private readonly resolveWorkspaceFn: (workspaceId: string) => AgentWorkspaceEntity
  private readonly listSessionIdsFn: (workspaceId: string) => string[]
  private readonly updateWorktreeBranchFn: (workspaceId: string, branch: string, branchCreatedByCherry: boolean) => void
  private readonly generateTextFn: (input: GitChangesGenerateTextInput) => Promise<string>
  private readonly workspaceLocks = new KeyedMutex()

  constructor(deps: GitChangesServiceDeps = {}) {
    this.git = deps.gitCli ?? defaultGitCli
    this.resolver = deps.resolver ?? defaultGitExecutableResolver
    this.trashItemFn = deps.trashItem ?? ((targetPath) => shell.trashItem(targetPath))
    this.isSessionBusyFn =
      deps.isSessionBusy ??
      ((sid: string) =>
        application.get('AiStreamManager').hasUnsettledTopicWork(buildAgentSessionTopicId(sid)) ||
        application.get('AgentSessionRuntimeService').isSessionBusyForArchive(sid))
    this.resolveWorkspaceFn =
      deps.resolveWorkspace ?? ((id) => agentWorkspaceService.getById(id, { includeWorktree: true }))
    this.listSessionIdsFn = deps.listSessionIdsByWorkspace ?? ((id) => agentSessionService.listIdsByWorkspace(id))
    this.updateWorktreeBranchFn =
      deps.updateWorktreeBranch ??
      ((workspaceId, branch, branchCreatedByCherry) =>
        agentWorkspaceWorktreeService.updateBranch(workspaceId, branch, branchCreatedByCherry))
    this.generateTextFn = deps.generateText ?? defaultGenerateText
  }

  private async requireRepoAndGit(workspaceId: string): Promise<ResolvedRepoContext> {
    const workspace = this.resolveWorkspaceFn(workspaceId)
    const probe = await probeGitRepo(workspace.path)
    if (!probe.isRepo) {
      throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_NOT_GIT_REPO, 'Workspace is not a Git repository')
    }
    const resolution = await this.resolver.resolve()
    if (!resolution.available) {
      throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_UNAVAILABLE, 'Git CLI is not available', {
        reason: resolution.reason
      })
    }
    const repoRoot = await realpath(probe.rootDir).catch(() => path.resolve(probe.rootDir))
    const gitDir = path.isAbsolute(probe.gitDir) ? probe.gitDir : path.resolve(probe.rootDir, probe.gitDir)
    return { workspace, repoRoot, gitDir, kind: probe.kind }
  }

  private async readLiveStatus(ctx: ResolvedRepoContext): Promise<GitChangesStatus> {
    const [
      statusResult,
      remotesResult,
      refsResult,
      worktreeListResult,
      stashListResult,
      mergeInProgress,
      rebaseMerge,
      rebaseApply
    ] = await Promise.all([
      this.git.exec(
        ['-c', 'core.quotePath=false', 'status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'],
        { cwd: ctx.repoRoot }
      ),
      this.git.exec(['remote'], { cwd: ctx.repoRoot }),
      this.git.exec(['for-each-ref', '--format=%(refname:short)\t%(refname)\t%(HEAD)', 'refs/heads', 'refs/remotes'], {
        cwd: ctx.repoRoot
      }),
      this.git.exec(['worktree', 'list', '--porcelain'], { cwd: ctx.repoRoot }),
      this.git
        .exec(['stash', 'list', '--format=%gd%x09%cI%x09%gs'], { cwd: ctx.repoRoot })
        .catch(() => ({ stdout: '' })),
      pathExists(path.join(ctx.gitDir, 'MERGE_HEAD')),
      pathExists(path.join(ctx.gitDir, 'rebase-merge')),
      pathExists(path.join(ctx.gitDir, 'rebase-apply'))
    ])

    const parsed = parseGitStatusPorcelainV2(statusResult.stdout)
    const remotes = remotesResult.stdout
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
    const checkedOutElsewhere = parseCheckedOutWorktreeBranches(worktreeListResult.stdout, ctx.repoRoot)
    const branches = parseBranches(refsResult.stdout, checkedOutElsewhere)
    const stashes = parseStashList(stashListResult.stdout)
    const defaultRemote = remotes.includes('origin') ? 'origin' : (remotes[0] ?? null)

    return {
      isGitRepo: true,
      gitAvailable: true,
      repoRoot: ctx.repoRoot,
      kind: ctx.kind,
      branch: parsed.branch,
      headOid: parsed.headOid,
      isUnborn: parsed.isUnborn,
      isDetached: parsed.isDetached,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      mergeInProgress,
      rebaseInProgress: rebaseMerge || rebaseApply,
      hasRemote: remotes.length > 0,
      defaultRemote,
      files: parsed.files,
      branches,
      stashes
    }
  }

  async getStatus(workspaceId: string): Promise<GitChangesStatus> {
    const workspace = this.resolveWorkspaceFn(workspaceId)
    const probe = await probeGitRepo(workspace.path)
    if (!probe.isRepo) {
      return {
        isGitRepo: false,
        gitAvailable: false,
        branch: null,
        headOid: null,
        isUnborn: false,
        isDetached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        mergeInProgress: false,
        rebaseInProgress: false,
        hasRemote: false,
        defaultRemote: null,
        files: [],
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
        branch: null,
        headOid: null,
        isUnborn: false,
        isDetached: false,
        upstream: null,
        ahead: 0,
        behind: 0,
        mergeInProgress: false,
        rebaseInProgress: false,
        hasRemote: false,
        defaultRemote: null,
        files: [],
        branches: []
      }
    }

    const repoRoot = await realpath(probe.rootDir).catch(() => path.resolve(probe.rootDir))
    const gitDir = path.isAbsolute(probe.gitDir) ? probe.gitDir : path.resolve(probe.rootDir, probe.gitDir)
    return this.readLiveStatus({ workspace, repoRoot, gitDir, kind: probe.kind })
  }

  private async computeFileDiff(
    ctx: ResolvedRepoContext,
    status: GitChangesStatus,
    filePath: string,
    oldPath?: string
  ): Promise<GitFileDiff> {
    const absPath = await resolveContainmentPath(ctx.repoRoot, filePath)
    if (oldPath) {
      await resolveContainmentPath(ctx.repoRoot, oldPath)
    }

    const entry = status.files.find((f) => f.path === filePath && (!oldPath || f.oldPath === oldPath))
    const isUntracked = entry?.kind === 'untracked'
    const isUnbornHead = status.isUnborn

    if (isUntracked || isUnbornHead) {
      const stat = await safeLstat(absPath)
      if (!stat) {
        return {
          path: filePath,
          ...(oldPath ? { oldPath } : {}),
          summaryOnly: true,
          summaryReason: 'missing',
          isUntracked,
          isUnbornHead,
          patch: '',
          additions: 0,
          deletions: 0
        }
      }
      if (stat.size > MAX_DIFF_FILE_BYTES) {
        return {
          path: filePath,
          ...(oldPath ? { oldPath } : {}),
          summaryOnly: true,
          summaryReason: 'too_large',
          fileSizeBytes: stat.size,
          isUntracked,
          isUnbornHead,
          patch: '',
          additions: 0,
          deletions: 0
        }
      }
      const buffer = await readFile(absPath)
      if (isBinaryBuffer(buffer)) {
        return {
          path: filePath,
          ...(oldPath ? { oldPath } : {}),
          summaryOnly: true,
          summaryReason: 'binary',
          fileSizeBytes: buffer.length,
          isUntracked,
          isUnbornHead,
          patch: '',
          additions: 0,
          deletions: 0
        }
      }
      const built = buildFullAdditionPatch(filePath, buffer.toString('utf8'))
      if (built.lineCount > MAX_DIFF_LINES) {
        return {
          path: filePath,
          ...(oldPath ? { oldPath } : {}),
          summaryOnly: true,
          summaryReason: 'too_many_lines',
          fileSizeBytes: buffer.length,
          lineCount: built.lineCount,
          isUntracked,
          isUnbornHead,
          patch: '',
          additions: built.additions,
          deletions: 0
        }
      }
      return {
        path: filePath,
        ...(oldPath ? { oldPath } : {}),
        summaryOnly: false,
        fileSizeBytes: buffer.length,
        lineCount: built.lineCount,
        isUntracked,
        isUnbornHead,
        patch: built.patch,
        additions: built.additions,
        deletions: 0
      }
    }

    const worktreeStat = await safeLstat(absPath)
    if (worktreeStat && worktreeStat.size > MAX_DIFF_FILE_BYTES) {
      return {
        path: filePath,
        ...(oldPath ? { oldPath } : {}),
        summaryOnly: true,
        summaryReason: 'too_large',
        fileSizeBytes: worktreeStat.size,
        isUntracked: false,
        isUnbornHead: false,
        patch: '',
        additions: 0,
        deletions: 0
      }
    }

    const pathspecs = (oldPath && oldPath !== filePath ? [oldPath, filePath] : [filePath]).map(literalPathspec)
    let patch = ''
    try {
      const diffResult = await this.git.exec(
        ['-c', 'core.quotePath=false', 'diff', '--no-color', 'HEAD', '--', ...pathspecs],
        {
          cwd: ctx.repoRoot,
          maxBuffer: MAX_DIFF_FILE_BYTES * 2
        }
      )
      patch = diffResult.stdout
    } catch (error) {
      const code = (error as { cause?: { code?: string }; code?: string })?.cause?.code
      if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error instanceof RangeError) {
        return {
          path: filePath,
          ...(oldPath ? { oldPath } : {}),
          summaryOnly: true,
          summaryReason: 'too_large',
          isUntracked: false,
          isUnbornHead: false,
          patch: '',
          additions: 0,
          deletions: 0
        }
      }
      throw error
    }

    if (isGitBinaryPatch(patch)) {
      return {
        path: filePath,
        ...(oldPath ? { oldPath } : {}),
        summaryOnly: true,
        summaryReason: entry?.kind === 'deleted' ? 'deleted_binary' : 'binary',
        isUntracked: false,
        isUnbornHead: false,
        patch: '',
        additions: 0,
        deletions: 0
      }
    }

    const patchBytes = Buffer.byteLength(patch, 'utf8')
    if (patchBytes > MAX_DIFF_FILE_BYTES) {
      return {
        path: filePath,
        ...(oldPath ? { oldPath } : {}),
        summaryOnly: true,
        summaryReason: 'too_large',
        fileSizeBytes: patchBytes,
        isUntracked: false,
        isUnbornHead: false,
        patch: '',
        additions: 0,
        deletions: 0
      }
    }

    const stats = countPatchStats(patch)
    if (stats.lineCount > MAX_DIFF_LINES) {
      return {
        path: filePath,
        ...(oldPath ? { oldPath } : {}),
        summaryOnly: true,
        summaryReason: 'too_many_lines',
        fileSizeBytes: patchBytes,
        lineCount: stats.lineCount,
        isUntracked: false,
        isUnbornHead: false,
        patch: '',
        additions: stats.additions,
        deletions: stats.deletions
      }
    }

    return {
      path: filePath,
      ...(oldPath ? { oldPath } : {}),
      summaryOnly: false,
      fileSizeBytes: worktreeStat?.size ?? patchBytes,
      lineCount: stats.lineCount,
      isUntracked: false,
      isUnbornHead: false,
      patch,
      additions: stats.additions,
      deletions: stats.deletions
    }
  }

  async getFileDiff(workspaceId: string, filePath: string, oldPath?: string): Promise<GitFileDiff> {
    const ctx = await this.requireRepoAndGit(workspaceId)
    const status = await this.readLiveStatus(ctx)
    return this.computeFileDiff(ctx, status, filePath, oldPath)
  }

  async undoFile(workspaceId: string, filePath: string, oldPath?: string): Promise<GitUndoResult> {
    return this.workspaceLocks.runExclusive(workspaceId, async () => {
      const ctx = await this.requireRepoAndGit(workspaceId)
      const absPath = await resolveContainmentPath(ctx.repoRoot, filePath)
      const absOldPath = oldPath ? await resolveContainmentPath(ctx.repoRoot, oldPath) : undefined
      const status = await this.readLiveStatus(ctx)

      const entry = status.files.find((f) => f.path === filePath && (!oldPath || f.oldPath === oldPath))
      if (!entry) {
        throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_INVALID_PATH, `No pending changes for ${filePath}`)
      }

      const trashedPaths: string[] = []

      if (entry.undoStrategy === 'trash_untracked') {
        if (await safeLstat(absPath)) {
          await this.trashItemFn(absPath)
          trashedPaths.push(entry.path)
        }
        return { path: entry.path, strategy: 'trash_untracked', trashedPaths }
      }

      if (entry.undoStrategy === 'unstage_and_trash') {
        await this.git.exec(['rm', '--cached', '-f', '--ignore-unmatch', '--', literalPathspec(entry.path)], {
          cwd: ctx.repoRoot
        })
        if (await safeLstat(absPath)) {
          await this.trashItemFn(absPath)
          trashedPaths.push(entry.path)
        }
        return { path: entry.path, strategy: 'unstage_and_trash', trashedPaths }
      }

      if (entry.kind === 'copied') {
        await this.git.exec(['rm', '--cached', '-f', '--ignore-unmatch', '--', literalPathspec(entry.path)], {
          cwd: ctx.repoRoot
        })
        if (await safeLstat(absPath)) {
          await this.trashItemFn(absPath)
          trashedPaths.push(entry.path)
        }
        return { path: entry.path, strategy: 'restore_head', trashedPaths }
      }

      if (entry.kind === 'renamed' && entry.oldPath && entry.oldPath !== entry.path) {
        if (!absOldPath) {
          await resolveContainmentPath(ctx.repoRoot, entry.oldPath)
        }
        await this.git.exec(
          ['restore', '--source=HEAD', '--staged', '--worktree', '--', literalPathspec(entry.oldPath)],
          {
            cwd: ctx.repoRoot
          }
        )
        await this.git.exec(['rm', '--cached', '-f', '--ignore-unmatch', '--', literalPathspec(entry.path)], {
          cwd: ctx.repoRoot
        })
        if (await safeLstat(absPath)) {
          await this.trashItemFn(absPath)
          trashedPaths.push(entry.path)
        }
        return { path: entry.path, strategy: 'restore_head', trashedPaths }
      }

      await this.git.exec(['restore', '--source=HEAD', '--staged', '--worktree', '--', literalPathspec(entry.path)], {
        cwd: ctx.repoRoot
      })
      return { path: entry.path, strategy: 'restore_head', trashedPaths }
    })
  }

  async commit(input: {
    workspaceId: string
    message: string
    paths: GitPathSelection[]
    allowMixedStaged?: boolean
  }): Promise<GitCommitResult> {
    const trimmedMessage = input.message.trim()
    if (!trimmedMessage) {
      throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_EMPTY_MESSAGE, 'Commit message cannot be empty')
    }
    if (input.paths.length === 0) {
      throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_EMPTY_SELECTION, 'Select at least one file to commit')
    }

    return this.workspaceLocks.runExclusive(input.workspaceId, async () => {
      const ctx = await this.requireRepoAndGit(input.workspaceId)
      for (const selection of input.paths) {
        await resolveContainmentPath(ctx.repoRoot, selection.path)
        if (selection.oldPath) {
          await resolveContainmentPath(ctx.repoRoot, selection.oldPath)
        }
      }

      const status = await this.readLiveStatus(ctx)
      const selectedEntries: GitChangedFile[] = []
      const seenKeys = new Set<string>()
      for (const selection of input.paths) {
        const entry = status.files.find(
          (f) => f.path === selection.path && (!selection.oldPath || f.oldPath === selection.oldPath)
        )
        if (!entry) continue
        const key = `${entry.oldPath ?? ''}->${entry.path}`
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        selectedEntries.push(entry)
      }

      if (selectedEntries.length === 0) {
        throw new GitChangesError(
          gitChangesErrorCodes.GIT_CHANGES_NOTHING_TO_COMMIT,
          'No matching changed files remain to commit'
        )
      }

      if (status.mergeInProgress) {
        const hasUnmerged = status.files.some((f) => f.kind === 'unmerged')
        const trackedEntries = status.files.filter((f) => f.kind !== 'untracked')
        const selectedSet = new Set(selectedEntries)
        const coversAllTracked = trackedEntries.every((f) => selectedSet.has(f))
        if (hasUnmerged || !coversAllTracked) {
          throw new GitChangesError(
            gitChangesErrorCodes.GIT_CHANGES_MERGE_IN_PROGRESS,
            'Partial commits are blocked while a merge is in progress; resolve conflicts and commit all merged changes together.'
          )
        }
      }

      if (status.kind === 'main' && !input.allowMixedStaged) {
        const mixedPaths = selectedEntries.filter((f) => f.hasMixedChanges).map((f) => f.path)
        if (mixedPaths.length > 0) {
          throw new GitChangesError(
            gitChangesErrorCodes.GIT_CHANGES_MIXED_STAGED_WARNING,
            'Selected files have both staged and unstaged changes that will all be committed.',
            { paths: mixedPaths }
          )
        }
      }

      // Only stage entries with worktree modifications; staging a moved-away oldPath would fail pathspec resolution.
      const pathsToStage = Array.from(
        new Set(
          selectedEntries.filter((entry) => entry.worktreeStatus !== '.').map((entry) => literalPathspec(entry.path))
        )
      )
      if (pathsToStage.length > 0) {
        await this.git.exec(['add', '-A', '--', ...pathsToStage], { cwd: ctx.repoRoot })
      }

      const commitPathspecs = Array.from(
        new Set(
          selectedEntries.flatMap((entry) =>
            (entry.oldPath && entry.oldPath !== entry.path ? [entry.oldPath, entry.path] : [entry.path]).map(
              literalPathspec
            )
          )
        )
      )

      const msgFile = path.join(os.tmpdir(), `cherry-commit-${randomUUID()}.txt`)
      await writeFile(msgFile, `${trimmedMessage}\n`, 'utf8')
      try {
        await this.git.exec(['commit', '--cleanup=strip', '-F', msgFile, '--', ...commitPathspecs], {
          cwd: ctx.repoRoot
        })
      } catch (error) {
        if (isNonZeroExit(error)) {
          const combined = `${error.stderr}\n${error.stdout}`.toLowerCase()
          if (combined.includes('nothing to commit') || combined.includes('no changes added to commit')) {
            throw new GitChangesError(
              gitChangesErrorCodes.GIT_CHANGES_NOTHING_TO_COMMIT,
              error.message,
              undefined,
              error
            )
          }
        }
        throw error
      } finally {
        await unlink(msgFile).catch(() => {})
      }

      const [hashResult, shortResult, postBranch] = await Promise.all([
        this.git.exec(['rev-parse', 'HEAD'], { cwd: ctx.repoRoot }),
        this.git.exec(['rev-parse', '--short', 'HEAD'], { cwd: ctx.repoRoot }),
        this.git.exec(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: ctx.repoRoot }).catch(() => null)
      ])

      return {
        commitHash: hashResult.stdout.trim(),
        shortHash: shortResult.stdout.trim(),
        branch: postBranch ? postBranch.stdout.trim() || null : status.branch,
        committedPaths: selectedEntries.map((entry) => entry.path)
      }
    })
  }

  async generateCommitMessage(input: {
    workspaceId: string
    paths: GitPathSelection[]
    modelId?: string
  }): Promise<GitGenerateCommitMessageResult> {
    if (input.paths.length === 0) {
      throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_EMPTY_SELECTION, 'Select at least one file')
    }
    const modelId = input.modelId?.trim()
    if (!modelId || !modelId.includes('::')) {
      throw new GitChangesError(
        gitChangesErrorCodes.GIT_CHANGES_AI_UNAVAILABLE,
        'No active model is available to generate a commit message'
      )
    }

    const ctx = await this.requireRepoAndGit(input.workspaceId)
    const status = await this.readLiveStatus(ctx)

    const chunks: string[] = []
    for (const item of input.paths) {
      const diff = await this.computeFileDiff(ctx, status, item.path, item.oldPath)
      if (diff.summaryOnly) {
        chunks.push(`=== ${item.path} (${diff.summaryReason ?? 'summary'}) ===`)
      } else if (diff.patch) {
        chunks.push(`=== ${item.path} ===\n${diff.patch}`)
      }
    }

    const joined = chunks.join('\n')
    const truncated = joined.length > MAX_AI_COMMIT_DIFF_CHARS
    const diffForPrompt = truncated ? joined.slice(0, MAX_AI_COMMIT_DIFF_CHARS) : joined

    if (!diffForPrompt.trim()) {
      throw new GitChangesError(
        gitChangesErrorCodes.GIT_CHANGES_NOTHING_TO_COMMIT,
        'Selected files have no diff content to summarize'
      )
    }

    let rawText = ''
    try {
      rawText = await this.generateTextFn({
        modelId,
        system: COMMIT_MESSAGE_SYSTEM_PROMPT,
        prompt: `Generate a Git commit message for the following diff:\n\n${diffForPrompt}`
      })
    } catch (error) {
      if (error instanceof GitChangesError) throw error
      throw new GitChangesError(
        gitChangesErrorCodes.GIT_CHANGES_AI_UNAVAILABLE,
        error instanceof Error ? error.message : 'Failed to generate commit message',
        undefined,
        error
      )
    }

    const message = sanitizeGeneratedCommitMessage(rawText)
    if (!message) {
      throw new GitChangesError(
        gitChangesErrorCodes.GIT_CHANGES_AI_UNAVAILABLE,
        'Model returned an empty commit message'
      )
    }
    return { message, truncated }
  }

  async push(input: { workspaceId: string; remote?: string }): Promise<GitPushResult> {
    return this.workspaceLocks.runExclusive(input.workspaceId, async () => {
      const ctx = await this.requireRepoAndGit(input.workspaceId)
      const status = await this.readLiveStatus(ctx)

      if (status.isUnborn || status.isDetached) {
        throw new GitChangesError(
          gitChangesErrorCodes.GIT_CHANGES_PUSH_FAILED,
          status.isUnborn ? 'Cannot push an unborn branch before creating a commit' : 'Cannot push a detached HEAD'
        )
      }

      const targetRemote = input.remote?.trim() || status.defaultRemote
      if (!targetRemote) {
        throw new GitChangesError(
          gitChangesErrorCodes.GIT_CHANGES_PUSH_NO_REMOTE,
          'No Git remote is configured for this repository'
        )
      }

      try {
        const result = await this.git.exec(['push', '-u', targetRemote, 'HEAD'], {
          cwd: ctx.repoRoot,
          timeoutMs: PUSH_TIMEOUT_MS
        })
        return {
          remote: targetRemote,
          branch: status.branch,
          stdout: result.stdout,
          stderr: result.stderr
        }
      } catch (error) {
        if (error instanceof GitCommandError) {
          const code = classifyPushError(error.stderr, error.stdout)
          throw new GitChangesError(code, error.stderr.trim() || error.message, {
            remote: targetRemote,
            branch: status.branch,
            stderr: error.stderr
          })
        }
        throw error
      }
    })
  }

  async switchBranch(input: {
    workspaceId: string
    branch: string
    create?: boolean
    baseRef?: string
    dirtyStrategy?: GitBranchSwitchDirtyStrategy
  }): Promise<GitSwitchBranchResult> {
    const branchName = input.branch.trim()
    return this.workspaceLocks.runExclusive(input.workspaceId, async () => {
      const ctx = await this.requireRepoAndGit(input.workspaceId)

      const sessionIds = this.listSessionIdsFn(input.workspaceId)
      const activeSessionIds = sessionIds.filter((sid) => this.isSessionBusyFn(sid))
      if (activeSessionIds.length > 0) {
        throw new GitChangesError(
          gitChangesErrorCodes.GIT_CHANGES_BRANCH_ACTIVE_TURN,
          'Cannot switch branches while an Agent turn is active in this workspace',
          { activeSessionIds }
        )
      }

      try {
        await this.git.exec(['check-ref-format', '--branch', branchName], { cwd: ctx.repoRoot })
      } catch (error) {
        if (isNonZeroExit(error)) {
          throw new GitChangesError(
            gitChangesErrorCodes.GIT_CHANGES_BRANCH_INVALID,
            `Invalid branch name: ${branchName}`
          )
        }
        throw error
      }

      const status = await this.readLiveStatus(ctx)
      if (status.mergeInProgress || status.rebaseInProgress) {
        throw new GitChangesError(
          gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY,
          'Complete or abort the ongoing merge/rebase before switching branches'
        )
      }

      const localBranches = new Set(status.branches.filter((b) => !b.isRemote).map((b) => b.name))
      let remoteMatch: GitBranchInfo | undefined
      if (input.create) {
        if (localBranches.has(branchName)) {
          throw new GitChangesError(
            gitChangesErrorCodes.GIT_CHANGES_BRANCH_EXISTS,
            `Branch already exists: ${branchName}`
          )
        }
      } else if (!localBranches.has(branchName)) {
        remoteMatch = status.branches.find(
          (b) => b.isRemote && (b.name === branchName || b.name.endsWith(`/${branchName}`))
        )
        if (!remoteMatch) {
          throw new GitChangesError(
            gitChangesErrorCodes.GIT_CHANGES_BRANCH_NOT_FOUND,
            `Branch not found: ${branchName}`
          )
        }
      }

      const hasTrackedChanges = status.files.some((f) => f.kind !== 'untracked')
      const dirtyStrategy = input.dirtyStrategy ?? 'reject'
      let stashed = false

      if (hasTrackedChanges) {
        if (dirtyStrategy === 'reject') {
          throw new GitChangesError(
            gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY,
            'Commit or discard tracked changes before switching branches'
          )
        }
        if (dirtyStrategy === 'stash') {
          if (status.isUnborn) {
            throw new GitChangesError(
              gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY,
              'Cannot stash uncommitted changes before the initial commit'
            )
          }
          await this.git.exec(
            ['stash', 'push', '--include-untracked', '-m', `cherry: auto-stash before switching to ${branchName}`],
            { cwd: ctx.repoRoot }
          )
          stashed = true
        }
      }

      let created = false
      try {
        if (input.create) {
          if (status.isUnborn) {
            await this.git.exec(['checkout', '-b', branchName], { cwd: ctx.repoRoot })
          } else {
            const args = ['switch', '-c', branchName, ...(input.baseRef?.trim() ? [input.baseRef.trim()] : [])]
            await this.git.exec(args, { cwd: ctx.repoRoot })
          }
          created = true
        } else if (localBranches.has(branchName)) {
          await this.git.exec(['switch', branchName], { cwd: ctx.repoRoot })
        } else if (remoteMatch) {
          await this.git.exec(['switch', '--track', remoteMatch.name], { cwd: ctx.repoRoot })
        }
      } catch (error) {
        if (stashed) {
          await this.git.exec(['stash', 'pop'], { cwd: ctx.repoRoot }).catch(() => {})
        }
        if (dirtyStrategy === 'carry' && isNonZeroExit(error)) {
          const detail = `${error.stderr}\n${error.message}`
          if (/would be overwritten|conflict|local changes/i.test(detail)) {
            throw new GitChangesError(
              gitChangesErrorCodes.GIT_CHANGES_BRANCH_DIRTY,
              detail.trim() || `Cannot bring changes to ${branchName} due to file conflicts`,
              { carryConflict: true },
              error
            )
          }
        }
        throw error
      }

      // `git switch --track origin/x` checks out local `x`; persist the real HEAD, not the requested ref.
      const headBranch = (await this.git.exec(['symbolic-ref', '--short', 'HEAD'], { cwd: ctx.repoRoot })).stdout.trim()
      const resolvedBranch = headBranch || branchName

      if (ctx.workspace.type === AGENT_WORKSPACE_TYPE.WORKTREE) {
        this.updateWorktreeBranchFn(ctx.workspace.id, resolvedBranch, created)
      }

      return { branch: resolvedBranch, created, ...(stashed ? { stashed: true } : {}) }
    })
  }

  private assertNoActiveTurn(workspaceId: string): void {
    const activeSessionIds = this.listSessionIdsFn(workspaceId).filter((sid) => this.isSessionBusyFn(sid))
    if (activeSessionIds.length > 0) {
      throw new GitChangesError(
        gitChangesErrorCodes.GIT_CHANGES_BRANCH_ACTIVE_TURN,
        'Wait until the active Agent turn finishes before modifying Git state',
        { activeSessionIds }
      )
    }
  }

  private assertValidStashRef(rawRef: string): string {
    const ref = rawRef.trim()
    if (!STASH_REF_PATTERN.test(ref)) {
      throw new GitChangesError(gitChangesErrorCodes.GIT_CHANGES_STASH_INVALID_REF, `Invalid Git stash ref: ${rawRef}`)
    }
    return ref
  }

  async stashPop(workspaceId: string, rawRef: string): Promise<GitStashActionResult> {
    const ref = this.assertValidStashRef(rawRef)
    return this.workspaceLocks.runExclusive(workspaceId, async () => {
      const ctx = await this.requireRepoAndGit(workspaceId)
      this.assertNoActiveTurn(workspaceId)
      try {
        await this.git.exec(['stash', 'pop', ref], { cwd: ctx.repoRoot })
      } catch (error) {
        if (isNonZeroExit(error)) {
          const detail = `${error.stderr}\n${error.message}`
          if (/conflict|merge|overwritten/i.test(detail)) {
            throw new GitChangesError(
              gitChangesErrorCodes.GIT_CHANGES_STASH_CONFLICT,
              detail.trim() || `Restoring ${ref} produced conflicts`,
              { ref },
              error
            )
          }
        }
        throw error
      }
      return { ref }
    })
  }

  async stashDrop(workspaceId: string, rawRef: string): Promise<GitStashActionResult> {
    const ref = this.assertValidStashRef(rawRef)
    return this.workspaceLocks.runExclusive(workspaceId, async () => {
      const ctx = await this.requireRepoAndGit(workspaceId)
      this.assertNoActiveTurn(workspaceId)
      await this.git.exec(['stash', 'drop', ref], { cwd: ctx.repoRoot })
      return { ref }
    })
  }
}

export function createGitChangesService(deps: GitChangesServiceDeps = {}): GitChangesService {
  return new GitChangesService(deps)
}

export const gitChangesService = new GitChangesService()
