import { execFile } from 'node:child_process'
import { open } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { and, eq, inArray, isNull } from 'drizzle-orm'

import { application } from '@application'
import type {
  WorkspaceEnvironmentReleaseOption,
  WorkspaceEnvironmentReleaseRisk
} from '@cherrystudio/plugin-sdk/server/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import {
  type AgentWorkspaceEnvironmentRow,
  agentWorkspaceEnvironmentTable
} from '@data/db/schemas/agentWorkspaceEnvironment'
import type { AssistantWorkRow } from '@data/db/schemas/personalAssistant'
import { agentSessionService } from '@data/services/AgentSessionService'
import { findProjectTx } from '@data/services/assistantProjects'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { loggerService } from '@logger'
import {
  WorkspaceEnvironmentErrorCode,
  workspaceEnvironmentService,
  type WorkspaceEnvironmentReleaseInspection
} from '@main/ai/agents/WorkspaceEnvironmentService'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'

const execFileAsync = promisify(execFile)
const logger = loggerService.withContext('PaWorktreeLifecycle')

const GIT_TIMEOUT_MS = 30_000
const GIT_MERGE_TIMEOUT_MS = 60_000
const GIT_MAX_BUFFER_BYTES = 10 * 1024 * 1024
const MAX_UNTRACKED_INSPECT_BYTES = 2 * 1024 * 1024

const GIT_REPO_SELECTOR_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM'
])

const UNMERGED_STATUS_CODES = new Set(['UU', 'AA', 'DD', 'UD', 'DU', 'AU', 'UA'])

export type PaWorktreeFileKind = 'added' | 'untracked' | 'deleted' | 'modified' | 'renamed' | 'copied' | 'type-changed'

export interface PaWorktreeSummaryFile {
  readonly path: string
  readonly previousPath?: string | null
  readonly kind: PaWorktreeFileKind
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
}

export interface PaWorktreeSummary {
  readonly branch: string | null
  readonly baseRef: string | null
  readonly files: PaWorktreeSummaryFile[]
  readonly aheadCommits: number
  readonly hasUncommitted: boolean
}

export type PaWorktreeMergeResult =
  | { readonly status: 'merged'; readonly sha: string }
  | { readonly status: 'up_to_date' }
  | { readonly status: 'dirty_worktree' }
  | { readonly status: 'dirty_target' }
  | { readonly status: 'conflict'; readonly conflictFiles: string[] }

export interface PaWorktreeRequest {
  readonly workRef: string
  readonly coordinatorWorkspaceId?: string
}

export interface PaWorktreeReleaseRequest extends PaWorktreeRequest {
  readonly keepFiles: boolean
  readonly force: boolean
  readonly options: Readonly<Record<string, boolean>>
  readonly confirmedRisks?: readonly WorkspaceEnvironmentReleaseRisk[]
}

export interface ResolvedPaWorktreeContext {
  readonly work: AssistantWorkRow
  readonly environment: AgentWorkspaceEnvironmentRow
  readonly worktreePath: string
  readonly repoRoot: string | null
  readonly branch: string | null
  readonly baseRef: string | null
}

function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !GIT_REPO_SELECTOR_ENV_KEYS.has(key.toUpperCase())) {
      env[key] = value
    }
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.LC_ALL = 'C'
  return env
}

function isSafeGitRef(value: string | null | undefined): value is string {
  if (!value || value.trim() !== value || value.startsWith('-')) return false
  if (value.includes('..') || value.includes('@{') || value.includes('\\')) return false
  if (/\s/.test(value)) return false
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function parseProvisionerState(raw: string | null): { repoRoot?: string; branch?: string; baseRef?: string } {
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const record = parsed as Record<string, unknown>
    const readString = (key: string): string | undefined => {
      const value = record[key]
      return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
    }
    return {
      repoRoot: readString('repoRoot'),
      branch: readString('branch'),
      baseRef: readString('baseRef')
    }
  } catch {
    return {}
  }
}

async function gitRun(dir: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', dir, ...args], {
    env: buildGitEnv(),
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    timeout: timeoutMs,
    windowsHide: true
  })
  return stdout
}

async function gitSucceeds(dir: string, args: readonly string[], timeoutMs = GIT_TIMEOUT_MS): Promise<boolean> {
  try {
    await gitRun(dir, args, timeoutMs)
    return true
  } catch {
    return false
  }
}

async function tryResolveCommit(dir: string, ref: string): Promise<string | null> {
  if (!isSafeGitRef(ref)) return null
  try {
    const out = await gitRun(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
    const sha = out.trim()
    return sha.length > 0 ? sha : null
  } catch {
    return null
  }
}

function isWorkerSessionBusy(sessionId: string): boolean {
  const runtime = application.getExisting('AgentSessionRuntimeService') as
    | { isSessionBusy?: (id: string) => boolean }
    | undefined
  return Boolean(runtime?.isSessionBusy?.(sessionId))
}

function mapGitStatusKind(code: string): PaWorktreeFileKind {
  if (code === '??') return 'untracked'
  if (code === 'A') return 'added'
  if (code === 'D') return 'deleted'
  if (code === 'M') return 'modified'
  if (code === 'T') return 'type-changed'
  if (code.startsWith('R')) return 'renamed'
  if (code.startsWith('C')) return 'copied'
  return 'modified'
}

interface ParsedPorcelain {
  readonly hasUncommitted: boolean
  readonly untrackedPaths: string[]
  readonly unmergedPaths: string[]
}

function parsePorcelainStatus(stdout: string): ParsedPorcelain {
  if (!stdout) return { hasUncommitted: false, untrackedPaths: [], unmergedPaths: [] }
  const tokens = stdout.split('\0')
  let hasUncommitted = false
  const untrackedPaths: string[] = []
  const unmergedPaths: string[] = []

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token || token.length < 4) continue
    hasUncommitted = true
    const xy = token.slice(0, 2)
    const filePath = token.slice(3)
    if (xy === '??') {
      untrackedPaths.push(filePath)
    } else if (UNMERGED_STATUS_CODES.has(xy)) {
      unmergedPaths.push(filePath)
    }
    // Porcelain v1 -z appends the original path as a second NUL record for renames/copies.
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      i += 1
    }
  }
  return { hasUncommitted, untrackedPaths, unmergedPaths }
}

interface NameStatusEntry {
  readonly path: string
  readonly previousPath?: string
  readonly kind: PaWorktreeFileKind
}

function parseNameStatusZ(stdout: string): NameStatusEntry[] {
  if (!stdout) return []
  const tokens = stdout.split('\0')
  const entries: NameStatusEntry[] = []

  for (let i = 0; i < tokens.length;) {
    const status = tokens[i]
    if (!status) {
      i += 1
      continue
    }
    const kind = mapGitStatusKind(status)
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i + 1]
      const newPath = tokens[i + 2]
      i += 3
      if (newPath) {
        entries.push({ path: newPath, previousPath: oldPath, kind })
      }
    } else {
      const filePath = tokens[i + 1]
      i += 2
      if (filePath) {
        entries.push({ path: filePath, kind })
      }
    }
  }
  return entries
}

interface NumstatValue {
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
}

function parseNumstatZ(stdout: string): Map<string, NumstatValue> {
  const stats = new Map<string, NumstatValue>()
  if (!stdout) return stats
  const tokens = stdout.split('\0')

  for (let i = 0; i < tokens.length;) {
    const token = tokens[i]
    if (!token) {
      i += 1
      continue
    }
    const firstTab = token.indexOf('\t')
    const secondTab = firstTab >= 0 ? token.indexOf('\t', firstTab + 1) : -1
    if (firstTab < 0 || secondTab < 0) {
      i += 1
      continue
    }
    const addRaw = token.slice(0, firstTab)
    const delRaw = token.slice(firstTab + 1, secondTab)
    const remainder = token.slice(secondTab + 1)
    const binary = addRaw === '-' || delRaw === '-'
    const additions = binary ? 0 : Math.max(0, Number.parseInt(addRaw, 10) || 0)
    const deletions = binary ? 0 : Math.max(0, Number.parseInt(delRaw, 10) || 0)

    if (remainder === '') {
      // Rename/copy format in --numstat -z emits `add\tdel\t\0oldPath\0newPath\0`.
      const newPath = tokens[i + 2]
      i += 3
      if (newPath) {
        stats.set(newPath, { additions, deletions, binary })
      }
    } else {
      i += 1
      stats.set(remainder, { additions, deletions, binary })
    }
  }
  return stats
}

async function inspectUntrackedFile(worktreePath: string, relativePath: string): Promise<NumstatValue> {
  const fullPath = path.resolve(worktreePath, relativePath)
  const rel = path.relative(worktreePath, fullPath)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { additions: 0, deletions: 0, binary: false }
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(fullPath, 'r')
    const info = await handle.stat()
    if (!info.isFile() || info.size === 0) {
      return { additions: 0, deletions: 0, binary: false }
    }
    const bytesToRead = Math.min(info.size, MAX_UNTRACKED_INSPECT_BYTES)
    const buf = Buffer.allocUnsafe(bytesToRead)
    const { bytesRead } = await handle.read(buf, 0, bytesToRead, 0)
    const slice = buf.subarray(0, bytesRead)
    if (slice.includes(0)) {
      return { additions: 0, deletions: 0, binary: true }
    }
    if (info.size > MAX_UNTRACKED_INSPECT_BYTES) {
      return { additions: 0, deletions: 0, binary: false }
    }
    let lines = 0
    for (let i = 0; i < slice.length; i += 1) {
      if (slice[i] === 0x0a) lines += 1
    }
    if (slice[slice.length - 1] !== 0x0a) lines += 1
    return { additions: lines, deletions: 0, binary: false }
  } catch {
    return { additions: 0, deletions: 0, binary: false }
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function collectDiffFiles(worktreePath: string, revSpec: string): Promise<PaWorktreeSummaryFile[]> {
  const [nameStatusOut, numstatOut] = await Promise.all([
    gitRun(worktreePath, ['diff', '--name-status', '--find-renames', '-z', revSpec, '--']),
    gitRun(worktreePath, ['diff', '--numstat', '--find-renames', '-z', revSpec, '--'])
  ])
  const entries = parseNameStatusZ(nameStatusOut)
  const stats = parseNumstatZ(numstatOut)
  return entries.map((entry) => {
    const stat = stats.get(entry.path) ?? { additions: 0, deletions: 0, binary: false }
    return {
      path: entry.path,
      ...(entry.previousPath !== undefined ? { previousPath: entry.previousPath } : {}),
      kind: entry.kind,
      additions: stat.additions,
      deletions: stat.deletions,
      binary: stat.binary
    }
  })
}

async function readConflictFiles(repoRoot: string): Promise<string[]> {
  const paths = new Set<string>()
  const unmergedDiff = await gitRun(repoRoot, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '')
  for (const filePath of unmergedDiff.split('\0')) {
    if (filePath) paths.add(filePath)
  }
  const statusOut = await gitRun(repoRoot, ['status', '--porcelain=v1', '-z']).catch(() => '')
  for (const filePath of parsePorcelainStatus(statusOut).unmergedPaths) {
    if (filePath) paths.add(filePath)
  }
  return [...paths].sort()
}

async function abortMergeIfInProgress(repoRoot: string): Promise<void> {
  const merging = await gitSucceeds(repoRoot, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
  if (!merging) return
  try {
    await gitRun(repoRoot, ['merge', '--abort'])
  } catch (error) {
    logger.warn('Failed to abort in-progress merge in repository root', { repoRoot, error })
  }
}

/**
 * Resolves and verifies ownership of an unreleased PA worktree environment
 * against the global or project coordinator scope.
 */
export function resolveWorktreeContext(input: PaWorktreeRequest): ResolvedPaWorktreeContext {
  const db = application.get('DbService').getDb()
  const work = assistantWorkService.currentTx(db, input.workRef)
  if (!work) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Work "${input.workRef}" was not found`)
  }

  const globalBinding = personalAssistantService.getGlobalBindingTx(db, 'empty')
  if (input.coordinatorWorkspaceId === undefined) {
    if (!globalBinding || work.ownerSessionId !== globalBinding.mainSessionId) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Work "${input.workRef}" is not accessible in global scope`)
    }
  } else {
    const project = findProjectTx(db, input.coordinatorWorkspaceId)
    const ownedByProject = project?.scope.binding === 'bound' && project.mainSessionId === work.ownerSessionId
    const ownedByGlobal = globalBinding?.mainSessionId === work.ownerSessionId
    if (!project || work.workspaceId !== input.coordinatorWorkspaceId || (!ownedByProject && !ownedByGlobal)) {
      throw new IpcError(
        IpcErrorCode.VALIDATION_FAILED,
        `Work "${input.workRef}" is not accessible in workspace "${input.coordinatorWorkspaceId}"`
      )
    }
  }

  if (!work.environmentId) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Work "${input.workRef}" has no worktree environment`)
  }

  const environment = db
    .select()
    .from(agentWorkspaceEnvironmentTable)
    .where(eq(agentWorkspaceEnvironmentTable.id, work.environmentId))
    .get()
  if (!environment) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Worktree environment "${work.environmentId}" was not found`)
  }
  if (environment.releasedAt !== null) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Worktree environment "${environment.id}" is already released`)
  }
  if (environment.workspaceId && environment.workspaceId !== work.workspaceId) {
    throw new IpcError(
      IpcErrorCode.VALIDATION_FAILED,
      `Worktree environment "${environment.id}" does not belong to work workspace`
    )
  }

  const state = parseProvisionerState(environment.provisionerStateJson)
  const workspaceRow = state.repoRoot
    ? undefined
    : db
        .select({ path: agentWorkspaceTable.path })
        .from(agentWorkspaceTable)
        .where(eq(agentWorkspaceTable.id, work.workspaceId))
        .get()

  return {
    work,
    environment,
    worktreePath: environment.path,
    repoRoot: state.repoRoot ?? workspaceRow?.path ?? null,
    branch: state.branch ?? null,
    baseRef: state.baseRef ?? null
  }
}

export async function summarizePaWorktree(input: PaWorktreeRequest): Promise<PaWorktreeSummary> {
  const ctx = resolveWorktreeContext(input)
  const statusOut = await gitRun(ctx.worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const { hasUncommitted, untrackedPaths } = parsePorcelainStatus(statusOut)

  let branch = ctx.branch
  if (!branch) {
    const abbrev = await gitRun(ctx.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])
      .then((out) => out.trim())
      .catch(() => '')
    if (abbrev && abbrev !== 'HEAD') branch = abbrev
  }

  const baseRef = ctx.baseRef
  const baseCommit = baseRef ? await tryResolveCommit(ctx.worktreePath, baseRef) : null
  let aheadCommits = 0
  if (baseCommit && baseRef && isSafeGitRef(baseRef)) {
    const countOut = await gitRun(ctx.worktreePath, ['rev-list', '--count', `${baseRef}..HEAD`, '--']).catch(() => '0')
    aheadCommits = Math.max(0, Number.parseInt(countOut.trim(), 10) || 0)
  }

  let files: PaWorktreeSummaryFile[] = []
  if (aheadCommits > 0 && baseCommit && baseRef && isSafeGitRef(baseRef)) {
    if (!hasUncommitted) {
      files = await collectDiffFiles(ctx.worktreePath, `${baseRef}...HEAD`)
    } else {
      const mergeBase =
        (await gitRun(ctx.worktreePath, ['merge-base', baseRef, 'HEAD']).catch(() => baseCommit)).trim() || baseCommit
      if (isSafeGitRef(mergeBase)) {
        files = await collectDiffFiles(ctx.worktreePath, mergeBase)
      }
    }
  } else if (hasUncommitted) {
    files = await collectDiffFiles(ctx.worktreePath, 'HEAD').catch(() => [])
  }

  if (untrackedPaths.length > 0) {
    const seen = new Set(files.map((file) => file.path))
    const pendingUntracked = untrackedPaths.filter((filePath) => !seen.has(filePath))
    const untrackedFiles = await Promise.all(
      pendingUntracked.map(async (filePath): Promise<PaWorktreeSummaryFile> => {
        const stat = await inspectUntrackedFile(ctx.worktreePath, filePath)
        return {
          path: filePath,
          kind: 'untracked',
          additions: stat.additions,
          deletions: stat.deletions,
          binary: stat.binary
        }
      })
    )
    files = [...files, ...untrackedFiles]
  }

  return {
    branch,
    baseRef,
    files,
    aheadCommits,
    hasUncommitted
  }
}

export async function mergePaWorktree(input: PaWorktreeRequest): Promise<PaWorktreeMergeResult> {
  const ctx = resolveWorktreeContext(input)
  if (!ctx.repoRoot) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Worktree repository root is unavailable')
  }
  if (isWorkerSessionBusy(ctx.work.sessionId)) {
    throw new IpcError(WorkspaceEnvironmentErrorCode.IN_USE, 'Worker session is currently active')
  }

  const worktreeStatus = await gitRun(ctx.worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (parsePorcelainStatus(worktreeStatus).hasUncommitted) {
    return { status: 'dirty_worktree' }
  }

  const targetStatus = await gitRun(ctx.repoRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (parsePorcelainStatus(targetStatus).hasUncommitted) {
    return { status: 'dirty_target' }
  }

  let branch = ctx.branch
  if (!branch) {
    const abbrev = (await gitRun(ctx.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
    if (abbrev && abbrev !== 'HEAD') branch = abbrev
  }
  if (!isSafeGitRef(branch)) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Worktree branch is detached or invalid')
  }
  if (!(await tryResolveCommit(ctx.repoRoot, branch))) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Worktree branch "${branch}" does not exist in repository`)
  }

  const aheadOut = await gitRun(ctx.repoRoot, ['rev-list', '--count', `HEAD..${branch}`, '--'])
  const aheadCount = Math.max(0, Number.parseInt(aheadOut.trim(), 10) || 0)
  if (aheadCount === 0) {
    return { status: 'up_to_date' }
  }

  try {
    await gitRun(ctx.repoRoot, ['merge', '--ff-only', '--', branch], GIT_MERGE_TIMEOUT_MS)
    const sha = (await gitRun(ctx.repoRoot, ['rev-parse', 'HEAD'])).trim()
    return { status: 'merged', sha }
  } catch {
    // Fast-forward failed (likely diverged histories); fall through to a non-ff merge.
  }

  try {
    await gitRun(ctx.repoRoot, ['merge', '--no-edit', '--', branch], GIT_MERGE_TIMEOUT_MS)
    const sha = (await gitRun(ctx.repoRoot, ['rev-parse', 'HEAD'])).trim()
    return { status: 'merged', sha }
  } catch (mergeError) {
    let conflictFiles: string[] = []
    try {
      conflictFiles = await readConflictFiles(ctx.repoRoot)
    } finally {
      await abortMergeIfInProgress(ctx.repoRoot)
    }
    if (conflictFiles.length > 0) {
      return { status: 'conflict', conflictFiles }
    }
    throw new IpcError(IpcErrorCode.INTERNAL, mergeError instanceof Error ? mergeError.message : 'Git merge failed')
  }
}

export async function inspectPaWorktreeRelease(
  input: PaWorktreeRequest
): Promise<WorkspaceEnvironmentReleaseInspection> {
  const ctx = resolveWorktreeContext(input)
  if (isWorkerSessionBusy(ctx.work.sessionId)) {
    return {
      available: true,
      inUse: true,
      pluginId: ctx.environment.pluginId,
      risks: [] as WorkspaceEnvironmentReleaseRisk[],
      options: [] as WorkspaceEnvironmentReleaseOption[]
    }
  }
  return workspaceEnvironmentService.inspectRelease(ctx.environment.id, ctx.work.sessionId)
}

export async function releasePaWorktree(input: PaWorktreeReleaseRequest): Promise<void> {
  const ctx = resolveWorktreeContext(input)
  if (isWorkerSessionBusy(ctx.work.sessionId)) {
    throw new IpcError(WorkspaceEnvironmentErrorCode.IN_USE, 'Worker session is currently active')
  }

  const runtime = application.getExisting('AgentSessionRuntimeService') as
    | { closeSession?: (sessionId: string) => Promise<void> }
    | undefined
  await runtime?.closeSession?.(ctx.work.sessionId)

  if (isWorkerSessionBusy(ctx.work.sessionId)) {
    throw new IpcError(WorkspaceEnvironmentErrorCode.IN_USE, 'Worker session is currently active')
  }

  const dbService = application.get('DbService')
  const environmentId = ctx.environment.id

  // Detach the worker session (and owned child sessions) directly so existing WorkProcess messages stay intact.
  const detachedSessionIds = dbService.withWriteTx((tx) => {
    const usage = tx
      .select({ id: agentSessionTable.id, ownerSessionId: agentSessionTable.ownerSessionId })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.environmentId, environmentId))
      .all()
    const owned = new Set<string>([ctx.work.sessionId])
    let added = true
    while (added) {
      added = false
      for (const row of usage) {
        if (row.ownerSessionId && owned.has(row.ownerSessionId) && !owned.has(row.id)) {
          owned.add(row.id)
          added = true
        }
      }
    }
    const toDetach = usage.filter((row) => owned.has(row.id)).map((row) => row.id)
    if (toDetach.length > 0) {
      tx.update(agentSessionTable)
        .set({ environmentId: null })
        .where(and(inArray(agentSessionTable.id, toDetach), eq(agentSessionTable.environmentId, environmentId)))
        .run()
    }
    return toDetach
  })

  try {
    await workspaceEnvironmentService.release(environmentId, {
      keepFiles: input.keepFiles,
      force: input.force,
      options: input.options,
      ...(input.confirmedRisks !== undefined ? { confirmedRisks: input.confirmedRisks } : {})
    })
  } catch (error) {
    if (detachedSessionIds.length > 0) {
      try {
        dbService.withWriteTx((tx) => {
          tx.update(agentSessionTable)
            .set({ environmentId })
            .where(and(inArray(agentSessionTable.id, detachedSessionIds), isNull(agentSessionTable.environmentId)))
            .run()
        })
      } catch (rollbackError) {
        logger.error('Failed to restore worker session environment binding after worktree release error', {
          environmentId,
          detachedSessionIds,
          rollbackError
        })
      }
    }
    throw error
  }

  if (detachedSessionIds.includes(ctx.work.sessionId)) {
    agentSessionService.notifyEnvironmentUpdated(ctx.work.sessionId)
  }
  assistantPublicationService.notify()
}
