import { realpath } from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import type { VcsCreateWorktreeInput, VcsHead, VcsRemoveWorktreeInput, VcsWorktreeInfo } from '../contract'
import { type Git, GitCommandError } from './git'

interface RawWorktree {
  path: string
  head: string | null
  branch: string | null
  detached: boolean
  locked: boolean
  prunable: boolean
}

function parseWorktreePorcelain(stdout: string, separator: '\0' | '\n'): RawWorktree[] {
  const entries: RawWorktree[] = []
  let current: RawWorktree | null = null
  for (const line of stdout.split(separator)) {
    // Legacy Git emits the path verbatim until the HEAD or bare field.
    if (separator === '\n' && current && current.head === null && !line.startsWith('HEAD ')) {
      if (line === 'bare') current = null
      else current.path += '\n' + line
      continue
    }
    if (line.startsWith('worktree ')) {
      current = {
        path: line.slice('worktree '.length),
        head: null,
        branch: null,
        detached: false,
        locked: false,
        prunable: false
      }
      entries.push(current)
      continue
    }
    if (!current) continue
    if (line.startsWith('HEAD ')) current.head = line.slice('HEAD '.length).trim()
    else if (line.startsWith('branch refs/heads/')) current.branch = line.slice('branch refs/heads/'.length)
    else if (line.trim() === 'detached') current.detached = true
    else if (line.startsWith('locked')) current.locked = true
    else if (line.startsWith('prunable')) current.prunable = true
  }
  return entries
}

function toWorktreeInfo(raw: RawWorktree, isMain: boolean): VcsWorktreeInfo {
  const head: VcsHead = raw.branch ? { kind: 'branch', name: raw.branch } : { kind: 'detached', sha: raw.head ?? '' }
  return { path: raw.path, head, isMain, isLocked: raw.locked, isPrunable: raw.prunable }
}

export async function listWorktrees(
  git: Git,
  repoRoot: string,
  signal?: AbortSignal,
  timeoutMs?: number
): Promise<VcsWorktreeInfo[]> {
  return readWorktrees((args) => git.run(args, { cwd: repoRoot, signal, timeoutMs }))
}

export async function readWorktrees(run: (args: readonly string[]) => Promise<string>): Promise<VcsWorktreeInfo[]> {
  const args = ['worktree', 'list', '--porcelain']
  let records: RawWorktree[]
  try {
    // NUL records preserve newlines and trailing whitespace in worktree paths.
    records = parseWorktreePorcelain(await run([...args, '-z']), '\0')
  } catch (error) {
    // Git before 2.36 lacks -z. Do not mask any other worktree failure.
    if (!(error instanceof GitCommandError && error.exitCode === 129 && error.stderr.includes("unknown switch `z'"))) {
      throw error
    }
    records = parseWorktreePorcelain(await run(args), '\n')
  }
  return records.map((raw, index) => toWorktreeInfo(raw, index === 0))
}

function assertSafeWorktreeRef(value: string, label: string): void {
  const hasControlOrSpace =
    /\s/.test(value) || [...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
  if (!value || value.trim() !== value || value.startsWith('-') || hasControlOrSpace || value.includes('..')) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid ${label}: "${value}"`, {
      outcome: 'response-received'
    })
  }
}

export async function createWorktree(
  git: Git,
  repoRoot: string,
  input: VcsCreateWorktreeInput,
  signal?: AbortSignal
): Promise<VcsWorktreeInfo> {
  if (!input.path.trim()) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Worktree path must not be empty', {
      outcome: 'response-received'
    })
  }
  assertSafeWorktreeRef(input.branch, 'branch')
  if (input.baseRef !== undefined) assertSafeWorktreeRef(input.baseRef, 'baseRef')

  const target = path.resolve(repoRoot, input.path)
  const args = ['worktree', 'add', '--quiet']
  if (input.createBranch) args.push('-b', input.branch, '--', target, input.baseRef ?? 'HEAD')
  else args.push('--', target, input.branch)
  await git.run(args, { cwd: repoRoot, signal, timeoutMs: 60_000, skipHooks: true })

  const canonicalTarget = await realpath(target).catch(() => target)
  const worktrees = await listWorktrees(git, repoRoot, signal)
  let created: VcsWorktreeInfo | undefined
  for (const entry of worktrees) {
    const canonicalEntry = await realpath(entry.path).catch(() => path.resolve(entry.path))
    if (canonicalEntry === canonicalTarget) {
      created = entry
      break
    }
  }
  if (!created) {
    throw new PluginError(PluginErrorCode.INTERNAL, `Worktree "${target}" is missing after creation`, {
      outcome: 'response-received'
    })
  }
  return created
}

export async function removeWorktree(
  git: Git,
  repoRoot: string,
  worktreePath: string,
  input: VcsRemoveWorktreeInput | undefined,
  signal?: AbortSignal
): Promise<void> {
  const target = path.resolve(repoRoot, worktreePath)
  const args = ['worktree', 'remove']
  if (input?.force) args.push('--force')
  args.push('--', target)
  await git.run(args, { cwd: repoRoot, signal, timeoutMs: 60_000 })
}
