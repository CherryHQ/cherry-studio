import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import type { VcsChangedFile, VcsDiffScope, VcsFileChangeKind, VcsFileDiff } from '../contract'
import { type Git, GitCommandError } from './git'
import { readPorcelainStatus } from './status'

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'
const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const MAX_PATCH_BYTES = 512 * 1024
const MAX_UNTRACKED_STAT_BYTES = 5 * 1024 * 1024
const MAX_UNTRACKED_SUMMARY_STATS = 200
const UNTRACKED_STAT_CONCURRENCY = 8
const BINARY_SNIFF_BYTES = 8000

function hasUnsafeControlOrSpace(value: string): boolean {
  return /\s/.test(value) || [...value].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
}

function assertSafeTargetBranch(branch: string): void {
  if (
    !branch ||
    branch.trim() !== branch ||
    branch.startsWith('-') ||
    hasUnsafeControlOrSpace(branch) ||
    branch.includes('..')
  ) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid target branch: "${branch}"`, {
      outcome: 'response-received'
    })
  }
}

function assertHexOid(oid: string, label: string): void {
  if (!/^[0-9a-f]{4,64}$/i.test(oid)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid ${label}: "${oid}"`, {
      outcome: 'response-received'
    })
  }
}

interface DiffRevision {
  readonly subcommand: 'diff' | 'show'
  /** Revision arguments placed after the mode flags. */
  readonly args: readonly string[]
  readonly includesUntracked: boolean
}

interface NameStatusEntry {
  readonly path: string
  readonly previousPath: string | null
  readonly status: string
}

interface NumstatEntry {
  readonly path: string
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
}

function buildArgs(
  revision: DiffRevision,
  mode: 'name-status' | 'numstat' | 'patch',
  pathFilter?: string | readonly string[]
): string[] {
  const args = ['--literal-pathspecs', revision.subcommand, '--find-renames']
  if (mode === 'patch') args.push('--patch')
  else args.push(`--${mode}`, '-z')
  args.push(...revision.args)
  if (pathFilter !== undefined) args.push('--', ...(typeof pathFilter === 'string' ? [pathFilter] : pathFilter))
  return args
}

async function resolveRevision(
  git: Git,
  root: string,
  scope: VcsDiffScope,
  signal?: AbortSignal
): Promise<DiffRevision> {
  switch (scope.kind) {
    case 'working':
      return (await git.succeeds(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, signal }))
        ? { subcommand: 'diff', args: ['HEAD'], includesUntracked: true }
        : { subcommand: 'diff', args: [EMPTY_TREE_OID], includesUntracked: true }
    case 'staged':
      return { subcommand: 'diff', args: ['--cached'], includesUntracked: false }
    case 'unstaged':
      return { subcommand: 'diff', args: [], includesUntracked: true }
    case 'target': {
      assertSafeTargetBranch(scope.targetBranch)
      const mergeBase = await git.run(['merge-base', scope.targetBranch, 'HEAD'], { cwd: root, signal }).then(
        (out) => out.trim(),
        () => scope.targetBranch
      )
      return { subcommand: 'diff', args: [mergeBase], includesUntracked: true }
    }
    case 'commit':
      assertHexOid(scope.sha, 'commit sha')
      return { subcommand: 'show', args: ['--format=', scope.sha], includesUntracked: false }
    case 'turn':
      assertHexOid(scope.beforeTreeOid, 'beforeTreeOid')
      assertHexOid(scope.afterTreeOid, 'afterTreeOid')
      return {
        subcommand: 'diff',
        args: [scope.beforeTreeOid, scope.afterTreeOid],
        includesUntracked: false
      }
  }
}

function parseNameStatus(stdout: string): NameStatusEntry[] {
  const tokens = stdout.split('\0')
  const entries: NameStatusEntry[] = []
  for (let index = 0; index < tokens.length; index++) {
    const status = tokens[index]
    if (!status) continue
    const letter = status[0]
    if (letter === 'R' || letter === 'C') {
      const from = tokens[index + 1]
      const to = tokens[index + 2]
      index += 2
      if (to) entries.push({ path: to, previousPath: from ?? null, status })
      continue
    }
    const filePath = tokens[index + 1]
    index += 1
    if (filePath) entries.push({ path: filePath, previousPath: null, status })
  }
  return entries
}

function parseNumstat(stdout: string): NumstatEntry[] {
  const tokens = stdout.split('\0')
  const entries: NumstatEntry[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (!token) continue
    const firstTab = token.indexOf('\t')
    const secondTab = token.indexOf('\t', firstTab + 1)
    if (firstTab < 0 || secondTab < 0) continue
    const addRaw = token.slice(0, firstTab)
    const delRaw = token.slice(firstTab + 1, secondTab)
    const binary = addRaw === '-' || delRaw === '-'
    const entry = {
      additions: binary ? 0 : Number.parseInt(addRaw, 10) || 0,
      deletions: binary ? 0 : Number.parseInt(delRaw, 10) || 0,
      binary
    }
    const filePath = token.slice(secondTab + 1)
    if (filePath) {
      entries.push({ path: filePath, ...entry })
      continue
    }
    // Renames and copies leave the path field empty and follow with from/to fields.
    const to = tokens[index + 2]
    index += 2
    if (to) entries.push({ path: to, ...entry })
  }
  return entries
}

function kindFromStatus(status: string): VcsFileChangeKind {
  switch (status[0]) {
    case 'A':
      return 'added'
    case 'D':
      return 'deleted'
    case 'R':
      return 'renamed'
    case 'C':
      return 'copied'
    case 'T':
      return 'type-changed'
    default:
      return 'modified'
  }
}

async function readUntrackedStat(
  absolutePath: string
): Promise<{ readonly additions: number; readonly binary: boolean }> {
  const info = await stat(absolutePath).catch(() => null)
  if (!info?.isFile()) return { additions: 0, binary: false }
  if (info.size > MAX_UNTRACKED_STAT_BYTES) return { additions: 0, binary: true }
  const buffer = await readFile(absolutePath).catch(() => null)
  if (!buffer) return { additions: 0, binary: false }
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) return { additions: 0, binary: true }
  const text = buffer.toString('utf8')
  if (!text) return { additions: 0, binary: false }
  return { additions: text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length, binary: false }
}

async function readUntrackedPaths(git: Git, root: string, signal?: AbortSignal): Promise<readonly string[]> {
  const entries = await readPorcelainStatus(git, root, signal)
  return entries.filter((entry) => entry.untracked).map((entry) => entry.path)
}

/** `git diff --no-index` exits 1 whenever the two paths differ, which is the expected outcome here. */
async function readNoIndexPatch(git: Git, root: string, filePath: string, signal?: AbortSignal): Promise<string> {
  try {
    return await git.run(['--literal-pathspecs', 'diff', '--no-index', '--patch', '--', NULL_DEVICE, filePath], {
      cwd: root,
      signal
    })
  } catch (err) {
    if (err instanceof GitCommandError && err.exitCode === 1) return err.stdout
    throw err
  }
}

function isBinaryPatch(patch: string): boolean {
  return /^Binary files .* differ$/m.test(patch) || patch.includes('GIT binary patch')
}

function formatPatchDiff(
  filePath: string,
  previousPath: string | null,
  kind: VcsFileChangeKind,
  patch: string
): VcsFileDiff {
  const binary = isBinaryPatch(patch)
  const truncated = patch.length > MAX_PATCH_BYTES
  return {
    path: filePath,
    previousPath,
    kind,
    binary,
    patch: binary ? '' : truncated ? patch.slice(0, MAX_PATCH_BYTES) : patch,
    truncated
  }
}

export async function readDiffSummary(
  git: Git,
  root: string,
  scope: VcsDiffScope,
  signal?: AbortSignal
): Promise<readonly VcsChangedFile[]> {
  const revision = await resolveRevision(git, root, scope, signal)
  const [nameStatusOut, numstatOut, untrackedPaths] = await Promise.all([
    git.run(buildArgs(revision, 'name-status'), { cwd: root, signal }),
    git.run(buildArgs(revision, 'numstat'), { cwd: root, signal }),
    revision.includesUntracked ? readUntrackedPaths(git, root, signal) : Promise.resolve([])
  ])

  const stats = new Map(parseNumstat(numstatOut).map((entry) => [entry.path, entry]))
  const tracked: VcsChangedFile[] = parseNameStatus(nameStatusOut).map((entry) => {
    const statEntry = stats.get(entry.path)
    return {
      path: entry.path,
      previousPath: entry.previousPath,
      kind: kindFromStatus(entry.status),
      additions: statEntry?.additions ?? 0,
      deletions: statEntry?.deletions ?? 0,
      binary: statEntry?.binary ?? false
    }
  })

  const statTargets = untrackedPaths.slice(0, MAX_UNTRACKED_SUMMARY_STATS)
  const untrackedStats = new Array<{ readonly additions: number; readonly binary: boolean }>(statTargets.length)
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(UNTRACKED_STAT_CONCURRENCY, statTargets.length) }, async () => {
      while (cursor < statTargets.length) {
        const index = cursor++
        untrackedStats[index] = await readUntrackedStat(path.join(root, statTargets[index]))
      }
    })
  )

  const untracked: VcsChangedFile[] = untrackedPaths.map((filePath, index) => {
    const untrackedStat = untrackedStats[index]
    return {
      path: filePath,
      previousPath: null,
      kind: 'untracked',
      additions: untrackedStat?.additions ?? 0,
      deletions: 0,
      binary: untrackedStat?.binary ?? false
    }
  })

  return [...tracked, ...untracked]
}

export async function readFileDiff(
  git: Git,
  root: string,
  scope: VcsDiffScope,
  filePath: string,
  signal?: AbortSignal
): Promise<VcsFileDiff> {
  const revision = await resolveRevision(git, root, scope, signal)
  // Renames are only detectable when both sides are visible, so the status pass must not be path-filtered.
  const nameStatusOut = await git.run(buildArgs(revision, 'name-status'), { cwd: root, signal })
  const entry = parseNameStatus(nameStatusOut).find((candidate) => candidate.path === filePath)

  if (!entry) {
    const untracked = revision.includesUntracked && (await readUntrackedPaths(git, root, signal)).includes(filePath)
    if (!untracked) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `No changes for "${filePath}" in the requested scope`, {
        outcome: 'response-received'
      })
    }
    const info = await stat(path.join(root, filePath)).catch(() => null)
    if (info && info.size > MAX_UNTRACKED_STAT_BYTES) {
      return {
        path: filePath,
        previousPath: null,
        kind: 'untracked',
        binary: false,
        patch: '',
        truncated: true
      }
    }
    const patch = await readNoIndexPatch(git, root, filePath, signal)
    return formatPatchDiff(filePath, null, 'untracked', patch)
  }

  const patch = await git.run(
    buildArgs(revision, 'patch', entry.previousPath ? [entry.previousPath, filePath] : filePath),
    { cwd: root, signal }
  )
  return formatPatchDiff(filePath, entry.previousPath, kindFromStatus(entry.status), patch)
}
