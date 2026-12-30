import { execFile } from 'node:child_process'
import { lstat, open } from 'node:fs/promises'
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
const GIT_PUSH_TIMEOUT_MS = 60_000
const GH_TIMEOUT_MS = 60_000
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
  readonly headSha?: string | null
  readonly files: PaWorktreeSummaryFile[]
  readonly aheadCommits: number
  readonly hasUncommitted: boolean
}

export type PaWorktreeMergeResult =
  | { readonly status: 'merged'; readonly sha: string }
  | { readonly status: 'up_to_date' }
  | { readonly status: 'dirty_worktree' }
  | { readonly status: 'dirty_target' }
  | { readonly status: 'head_changed'; readonly currentHeadSha: string }
  | {
      readonly status: 'wrong_target_branch'
      readonly currentBranch: string | null
      readonly expectedBranch: string | null
    }
  | { readonly status: 'untracked_collision'; readonly collisionFiles: string[] }
  | { readonly status: 'conflict'; readonly conflictFiles: string[] }

export type PaWorktreeCreatePrResult =
  | { readonly status: 'created' | 'existing'; readonly url: string; readonly number?: number }
  | { readonly status: 'dirty_worktree' }
  | { readonly status: 'no_commits' }
  | { readonly status: 'head_changed'; readonly currentHeadSha: string }
  | { readonly status: 'fallback_needed'; readonly reason: string }

export type PaWorktreeCommandRunner = (
  command: 'git' | 'gh',
  args: readonly string[],
  options: { cwd: string; timeoutMs: number }
) => Promise<{ stdout: string; stderr: string }>

export interface PaWorktreeCreatePrDeps {
  readonly runCommand?: PaWorktreeCommandRunner
}

export interface PaWorktreeRequest {
  readonly workRef: string
  readonly coordinatorWorkspaceId?: string
  readonly expectedHeadSha?: string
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

const defaultWorktreeCommandRunner: PaWorktreeCommandRunner = async (command, args, options) => {
  const env = buildGitEnv()
  if (command === 'gh') {
    env.GH_PROMPT_DISABLED = '1'
  }
  const { stdout, stderr } = await execFileAsync(command, [...args], {
    cwd: options.cwd,
    env,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    timeout: options.timeoutMs,
    windowsHide: true
  })
  return { stdout, stderr }
}

function isEnoentError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT')
}

function extractCommandErrorMessage(error: unknown, fallback: string): string {
  const stderr =
    error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : ''
  const raw = stderr.trim() || (error instanceof Error ? error.message.trim() : '')
  if (!raw) return fallback
  const firstLine =
    raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? fallback
  return firstLine.length > 240 ? `${firstLine.slice(0, 237)}...` : firstLine
}

function parseGhPrJson(stdout: string): { url: string; number?: number } | null {
  try {
    const parsed: unknown = JSON.parse(stdout)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (typeof record.state === 'string' && record.state.trim().toUpperCase() !== 'OPEN') {
      return null
    }
    const url = typeof record.url === 'string' ? record.url.trim() : ''
    if (!url) return null
    const rawNumber = record.number
    const number = typeof rawNumber === 'number' && Number.isInteger(rawNumber) && rawNumber > 0 ? rawNumber : undefined
    return number !== undefined ? { url, number } : { url }
  } catch {
    return null
  }
}

function parsePrUrlFromOutput(stdout: string): { url: string; number?: number } | null {
  const matches = stdout.match(/https?:\/\/[^\s"'<>]+/g)
  if (!matches || matches.length === 0) return null
  const pullUrl = matches.find((candidate) => /\/pull\/\d+(?:[/?#]|$)/.test(candidate))
  const url = (pullUrl ?? matches[matches.length - 1]).replace(/[.,;:!?)]+$/, '')
  if (!url) return null
  const numberMatch = url.match(/\/pull\/(\d+)(?:[/?#]|$)/)
  const parsedNumber = numberMatch ? Number.parseInt(numberMatch[1], 10) : Number.NaN
  const number = Number.isInteger(parsedNumber) && parsedNumber > 0 ? parsedNumber : undefined
  return number !== undefined ? { url, number } : { url }
}

function extractBaseBranchName(baseRef: string, remote: string): string | null {
  let candidate = baseRef.trim()
  const prefixes = [`refs/remotes/${remote}/`, 'refs/remotes/origin/', 'refs/heads/', `${remote}/`, 'origin/']
  for (const prefix of prefixes) {
    if (candidate.startsWith(prefix)) {
      candidate = candidate.slice(prefix.length)
      break
    }
  }
  if (!candidate || /^[0-9a-f]{40}$/i.test(candidate) || !isSafeGitRef(candidate)) {
    return null
  }
  return candidate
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

async function listGitRemotes(dir: string): Promise<string[]> {
  try {
    const out = await gitRun(dir, ['remote'])
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  } catch {
    return []
  }
}

async function resolveExpectedTargetBranch(repoRoot: string, baseRef: string | null): Promise<string | null> {
  if (!baseRef || !isSafeGitRef(baseRef) || /^[0-9a-f]{40}$/i.test(baseRef)) {
    return null
  }
  if (baseRef.startsWith('refs/heads/')) {
    const branch = baseRef.slice('refs/heads/'.length)
    return branch.length > 0 ? branch : null
  }
  if (baseRef.startsWith('refs/remotes/')) {
    const remotes = (await listGitRemotes(repoRoot)).sort((a, b) => b.length - a.length)
    for (const remote of remotes) {
      const prefix = `refs/remotes/${remote}/`
      if (baseRef.startsWith(prefix)) {
        const branch = baseRef.slice(prefix.length)
        return branch.length > 0 ? branch : null
      }
    }
    const rest = baseRef.slice('refs/remotes/'.length)
    const slash = rest.indexOf('/')
    return slash > 0 && slash + 1 < rest.length ? rest.slice(slash + 1) : null
  }
  if (await gitSucceeds(repoRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${baseRef}`])) {
    return baseRef
  }
  const remotes = (await listGitRemotes(repoRoot)).sort((a, b) => b.length - a.length)
  for (const remote of remotes) {
    const prefix = `${remote}/`
    if (baseRef.startsWith(prefix)) {
      const branch = baseRef.slice(prefix.length)
      return branch.length > 0 ? branch : null
    }
  }
  return null
}

async function findUntrackedCollisionFiles(repoRoot: string, branch: string): Promise<string[]> {
  const diffOut = await gitRun(repoRoot, ['diff', '--name-only', '-z', `HEAD...${branch}`, '--'])
  const touchedPaths = diffOut.split('\0').filter((entry) => entry.length > 0)
  if (touchedPaths.length === 0) return []

  const trackedOut = await gitRun(repoRoot, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--'])
  const trackedInHead = new Set(trackedOut.split('\0').filter((entry) => entry.length > 0))

  const isInsideRepo = (candidate: string): boolean => {
    const rel = path.relative(repoRoot, candidate)
    return rel.length > 0 && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  }

  const collisions = new Set<string>()
  for (const relativePath of touchedPaths) {
    if (trackedInHead.has(relativePath)) continue
    const resolvedPath = path.resolve(repoRoot, relativePath)
    if (!isInsideRepo(resolvedPath)) continue

    const segments = relativePath.split('/')
    let parentCollided = false
    for (let i = 0; i < segments.length - 1; i += 1) {
      const parentFull = path.resolve(repoRoot, segments.slice(0, i + 1).join('/'))
      if (!isInsideRepo(parentFull)) continue
      try {
        const info = await lstat(parentFull)
        if (!info.isDirectory()) {
          collisions.add(relativePath)
          parentCollided = true
          break
        }
      } catch {
        // Missing parent segment cannot collide.
      }
    }
    if (parentCollided) continue

    try {
      await lstat(resolvedPath)
      collisions.add(relativePath)
    } catch {
      // Path does not exist on disk in repoRoot.
    }
  }

  return [...collisions].sort()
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

  const liveBranch = await gitRun(ctx.worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    .then((out) => out.trim() || null)
    .catch(() => null)
  const branch = liveBranch ?? ctx.branch
  const headSha = await gitRun(ctx.worktreePath, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    .then((out) => out.trim() || null)
    .catch(() => null)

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
    headSha,
    files,
    aheadCommits,
    hasUncommitted
  }
}

function isSafeGitSha(sha: string | null | undefined): sha is string {
  return Boolean(sha && /^[0-9a-f]{40}$/i.test(sha))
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

  const branch = await gitRun(ctx.worktreePath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
    .then((out) => out.trim() || null)
    .catch(() => null)
  if (!isSafeGitRef(branch)) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Worktree branch is detached or invalid')
  }
  let verifiedHeadSha: string | undefined
  if (input.expectedHeadSha) {
    const liveHeadSha = (await gitRun(ctx.worktreePath, ['rev-parse', 'HEAD'])).trim()
    if (liveHeadSha !== input.expectedHeadSha) {
      return { status: 'head_changed', currentHeadSha: liveHeadSha }
    }
    if (isSafeGitSha(liveHeadSha)) verifiedHeadSha = liveHeadSha
  }
  const mergeRef = verifiedHeadSha ?? branch
  if (!(await tryResolveCommit(ctx.repoRoot, mergeRef))) {
    throw new IpcError(IpcErrorCode.VALIDATION_FAILED, `Worktree branch "${branch}" does not exist in repository`)
  }

  const [currentBranch, expectedBranch] = await Promise.all([
    gitRun(ctx.repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      .then((s) => s.trim() || null)
      .catch(() => null),
    resolveExpectedTargetBranch(ctx.repoRoot, ctx.baseRef)
  ])
  if (!currentBranch || !expectedBranch || currentBranch !== expectedBranch) {
    return { status: 'wrong_target_branch', currentBranch, expectedBranch }
  }

  const aheadOut = await gitRun(ctx.repoRoot, ['rev-list', '--count', `HEAD..${mergeRef}`, '--'])
  const aheadCount = Math.max(0, Number.parseInt(aheadOut.trim(), 10) || 0)
  if (aheadCount === 0) {
    return { status: 'up_to_date' }
  }

  const collisionFiles = await findUntrackedCollisionFiles(ctx.repoRoot, mergeRef)
  if (collisionFiles.length > 0) {
    return { status: 'untracked_collision', collisionFiles }
  }

  try {
    await gitRun(ctx.repoRoot, ['merge', '--ff-only', '--', mergeRef], GIT_MERGE_TIMEOUT_MS)
    const sha = (await gitRun(ctx.repoRoot, ['rev-parse', 'HEAD'])).trim()
    return { status: 'merged', sha }
  } catch {
    // Fast-forward failed (likely diverged histories); fall through to a non-ff merge.
  }

  try {
    const mergeArgs = verifiedHeadSha
      ? ['merge', '--no-edit', '-m', `Merge branch '${branch}'`, '--', verifiedHeadSha]
      : ['merge', '--no-edit', '--', branch]
    await gitRun(ctx.repoRoot, mergeArgs, GIT_MERGE_TIMEOUT_MS)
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

export async function createPaWorktreePr(
  input: PaWorktreeRequest,
  deps?: PaWorktreeCreatePrDeps
): Promise<PaWorktreeCreatePrResult> {
  const ctx = resolveWorktreeContext(input)
  const runCommand = deps?.runCommand ?? defaultWorktreeCommandRunner
  const runGit = (args: readonly string[], timeoutMs = GIT_TIMEOUT_MS) =>
    runCommand('git', args, { cwd: ctx.worktreePath, timeoutMs })
  const runGh = (args: readonly string[], timeoutMs = GH_TIMEOUT_MS) =>
    runCommand('gh', args, { cwd: ctx.worktreePath, timeoutMs })

  let statusOut: string
  try {
    statusOut = (await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).stdout
  } catch (error) {
    return { status: 'fallback_needed', reason: extractCommandErrorMessage(error, 'Failed to inspect worktree status') }
  }
  if (parsePorcelainStatus(statusOut).hasUncommitted) {
    return { status: 'dirty_worktree' }
  }

  let branch = await runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'])
    .then((res) => res.stdout.trim() || null)
    .catch(() => null)
  if (!branch) {
    const abbrev = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'])
      .then((res) => res.stdout.trim())
      .catch(() => '')
    if (abbrev && abbrev !== 'HEAD') branch = abbrev
  }
  if (!isSafeGitRef(branch)) {
    return { status: 'fallback_needed', reason: 'Worktree branch is detached or invalid' }
  }
  let verifiedHeadSha: string | undefined
  if (input.expectedHeadSha) {
    const liveHeadSha = await runGit(['rev-parse', 'HEAD'])
      .then((res) => res.stdout.trim())
      .catch(() => '')
    if (liveHeadSha && liveHeadSha !== input.expectedHeadSha) {
      return { status: 'head_changed', currentHeadSha: liveHeadSha }
    }
    if (isSafeGitSha(liveHeadSha)) verifiedHeadSha = liveHeadSha
  }
  const revEnd = verifiedHeadSha ?? 'HEAD'
  const pushTarget = verifiedHeadSha ? `${verifiedHeadSha}:refs/heads/${branch}` : branch

  let baseRef = ctx.baseRef
  if (!baseRef) {
    baseRef = await runGit(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
      .then((res) => res.stdout.trim() || null)
      .catch(() => null)
  }
  const hasBaseCommit =
    baseRef !== null &&
    isSafeGitRef(baseRef) &&
    (await runGit(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`])
      .then((res) => res.stdout.trim().length > 0)
      .catch(() => false))
  if (!baseRef || !hasBaseCommit) {
    return { status: 'fallback_needed', reason: 'Worktree base reference is unavailable' }
  }

  let aheadCommits = 0
  try {
    const countOut = (await runGit(['rev-list', '--count', `${baseRef}..${revEnd}`, '--'])).stdout
    aheadCommits = Math.max(0, Number.parseInt(countOut.trim(), 10) || 0)
  } catch (error) {
    return { status: 'fallback_needed', reason: extractCommandErrorMessage(error, 'Failed to count commits ahead') }
  }
  if (aheadCommits === 0) {
    return { status: 'no_commits' }
  }

  let remotes: string[] = []
  try {
    const remoteOut = (await runGit(['remote'])).stdout
    remotes = remoteOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  } catch (error) {
    return { status: 'fallback_needed', reason: extractCommandErrorMessage(error, 'Failed to inspect git remotes') }
  }
  if (remotes.length === 0) {
    return { status: 'fallback_needed', reason: 'No git remote configured' }
  }
  const remote = remotes.includes('origin') ? 'origin' : remotes[0]
  if (!isSafeGitRef(remote)) {
    return { status: 'fallback_needed', reason: 'Invalid git remote name' }
  }

  let existingPr: ReturnType<typeof parseGhPrJson> = null
  try {
    const viewOut = (await runGh(['pr', 'view', branch, '--json', 'url,number,state'])).stdout
    existingPr = parseGhPrJson(viewOut)
  } catch (error) {
    if (isEnoentError(error)) {
      return { status: 'fallback_needed', reason: 'GitHub CLI (gh) is not installed' }
    }
    const lower = extractCommandErrorMessage(error, '').toLowerCase()
    if (
      lower.includes('gh auth login') ||
      lower.includes('not logged into') ||
      lower.includes('authentication') ||
      lower.includes('bad credentials') ||
      lower.includes('http 401')
    ) {
      return { status: 'fallback_needed', reason: extractCommandErrorMessage(error, 'GitHub CLI is not authenticated') }
    }
    if (
      lower.includes('known github host') ||
      lower.includes('could not resolve to a repository') ||
      lower.includes('not a git repository')
    ) {
      return {
        status: 'fallback_needed',
        reason: extractCommandErrorMessage(error, 'Repository is not linked to a GitHub remote')
      }
    }
  }

  try {
    await runGit(['push', '-u', remote, pushTarget], GIT_PUSH_TIMEOUT_MS)
  } catch (error) {
    return { status: 'fallback_needed', reason: extractCommandErrorMessage(error, 'Failed to push branch to remote') }
  }

  if (existingPr) {
    return {
      status: 'existing',
      url: existingPr.url,
      ...(existingPr.number !== undefined ? { number: existingPr.number } : {})
    }
  }

  const title = ctx.work.title.trim() || branch
  const commitLines = await runGit(['log', '--oneline', '--no-decorate', '-n', '30', `${baseRef}..${revEnd}`, '--'])
    .then((res) =>
      res.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
    )
    .catch(() => [])
  const bodySections = [`## Summary\n${title}`]
  if (commitLines.length > 0) {
    bodySections.push(`## Commits\n${commitLines.map((line) => `- ${line}`).join('\n')}`)
  }
  const body = bodySections.join('\n\n')

  const baseBranch = extractBaseBranchName(baseRef, remote)
  const createArgs = [
    'pr',
    'create',
    '--head',
    branch,
    ...(baseBranch ? ['--base', baseBranch] : []),
    '--title',
    title,
    '--body',
    body
  ]

  try {
    const createOut = (await runGh(createArgs)).stdout
    const created =
      parsePrUrlFromOutput(createOut) ??
      (await runGh(['pr', 'view', branch, '--json', 'url,number'])
        .then((res) => parseGhPrJson(res.stdout))
        .catch(() => null))
    if (!created) {
      return { status: 'fallback_needed', reason: 'Pull request was created but its URL could not be determined' }
    }
    return {
      status: 'created',
      url: created.url,
      ...(created.number !== undefined ? { number: created.number } : {})
    }
  } catch (error) {
    if (isEnoentError(error)) {
      return { status: 'fallback_needed', reason: 'GitHub CLI (gh) is not installed' }
    }
    return { status: 'fallback_needed', reason: extractCommandErrorMessage(error, 'Failed to create pull request') }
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
