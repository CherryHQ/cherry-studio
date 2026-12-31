import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readlink, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import type { VcsChangedFile, VcsDiffScope, VcsFileChangeKind, VcsFileDiff } from '../contract'
import { type Git, GitCommandError } from './git'

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'
const EMPTY_TREE_OID = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
// The review panel parses unified diffs even when the user's Git config forces terminal colors.
const PATCH_ARGS = ['--patch', '--no-color'] as const
const MAX_PATCH_BYTES = 512 * 1024
const MAX_FULL_PATCH_BYTES = 8 * 1024 * 1024
const MAX_UNTRACKED_STAT_BYTES = 5 * 1024 * 1024
const MAX_FULL_UNTRACKED_STAT_BYTES = 6 * 1024 * 1024
const MAX_UNTRACKED_SUMMARY_STATS = 200
const UNTRACKED_STAT_CONCURRENCY = 8
const BINARY_SNIFF_BYTES = 8000
const CACHEINFO_CHUNK_SIZE = 100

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

interface RawDiffEntry {
  readonly path: string
  readonly previousPath: string | null
  readonly status: string
  readonly oldOid: string
  readonly newOid: string
}

interface NumstatEntry {
  readonly path: string
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
}

function buildArgs(
  revision: DiffRevision,
  mode: 'name-status' | 'raw' | 'numstat' | 'raw-numstat' | 'patch',
  pathFilter?: string | readonly string[],
  gitDirOverride?: string
): string[] {
  const args: string[] = []
  if (gitDirOverride) args.push('--git-dir', gitDirOverride)
  args.push('--literal-pathspecs', revision.subcommand, '--find-renames')
  if (mode === 'patch') args.push(...PATCH_ARGS)
  else if (mode === 'raw-numstat') args.push('--raw', '--numstat', '-z')
  else args.push(`--${mode}`, '-z')
  args.push(...revision.args)
  if (pathFilter !== undefined) args.push('--', ...(typeof pathFilter === 'string' ? [pathFilter] : pathFilter))
  return args
}

export interface DiffRevisionCache {
  get(key: string): DiffRevision | undefined
  set(key: string, value: DiffRevision): void
  clear(): void
}

/** Short-TTL cache shared by `readDiffSummary` and burst `readFileDiff` calls to avoid repeating `merge-base` per file. */
export function createDiffRevisionCache(ttlMs = 1500): DiffRevisionCache {
  const entries = new Map<string, { value: DiffRevision; expiresAt: number }>()
  return {
    get(key) {
      const hit = entries.get(key)
      if (!hit) return undefined
      if (Date.now() > hit.expiresAt) {
        entries.delete(key)
        return undefined
      }
      return hit.value
    },
    set(key, value) {
      if (entries.size >= 64) entries.clear()
      entries.set(key, { value, expiresAt: Date.now() + ttlMs })
    },
    clear() {
      entries.clear()
    }
  }
}

function makeRevisionCacheKey(root: string, scope: VcsDiffScope): string | null {
  switch (scope.kind) {
    case 'working':
    case 'staged':
    case 'unstaged':
      return `${root}\0${scope.kind}`
    case 'target':
      return `${root}\0target\0${scope.targetBranch}`
    default:
      return null
  }
}

interface ResolveRevisionHints {
  /** Known HEAD commit OID (`null` when unborn); avoids redundant `rev-parse HEAD` checks. */
  readonly knownHeadOid?: string | null
  /** Pre-resolved or cached merge-base lookup for `target` scopes. */
  readonly resolveMergeBase?: (targetBranch: string) => Promise<string>
}

async function resolveRevision(
  git: Git,
  root: string,
  scope: VcsDiffScope,
  signal?: AbortSignal,
  revisionCache?: DiffRevisionCache,
  hints?: ResolveRevisionHints
): Promise<DiffRevision> {
  const cacheKey = revisionCache ? makeRevisionCacheKey(root, scope) : null
  if (cacheKey) {
    const cached = revisionCache?.get(cacheKey)
    if (cached) return cached
  }
  let resolved: DiffRevision
  switch (scope.kind) {
    case 'working':
      if (hints?.knownHeadOid !== undefined) {
        resolved = hints.knownHeadOid
          ? { subcommand: 'diff', args: ['HEAD'], includesUntracked: true }
          : { subcommand: 'diff', args: [EMPTY_TREE_OID], includesUntracked: true }
      } else {
        resolved = (await git.succeeds(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, signal }))
          ? { subcommand: 'diff', args: ['HEAD'], includesUntracked: true }
          : { subcommand: 'diff', args: [EMPTY_TREE_OID], includesUntracked: true }
      }
      break
    case 'staged':
      resolved = { subcommand: 'diff', args: ['--cached'], includesUntracked: false }
      break
    case 'unstaged':
      resolved = { subcommand: 'diff', args: [], includesUntracked: true }
      break
    case 'target': {
      assertSafeTargetBranch(scope.targetBranch)
      const mergeBase = hints?.resolveMergeBase
        ? await hints.resolveMergeBase(scope.targetBranch)
        : await git.run(['merge-base', scope.targetBranch, 'HEAD'], { cwd: root, signal }).then(
            (out) => out.trim(),
            () => scope.targetBranch
          )
      resolved = { subcommand: 'diff', args: [mergeBase], includesUntracked: true }
      break
    }
    case 'commit':
      assertHexOid(scope.sha, 'commit sha')
      return {
        subcommand: 'show',
        args: ['--format=', '--diff-merges=first-parent', scope.sha],
        includesUntracked: false
      }
    case 'turn':
      assertHexOid(scope.beforeTreeOid, 'beforeTreeOid')
      assertHexOid(scope.afterTreeOid, 'afterTreeOid')
      return {
        subcommand: 'diff',
        args: [scope.beforeTreeOid, scope.afterTreeOid],
        includesUntracked: false
      }
  }
  if (cacheKey) revisionCache?.set(cacheKey, resolved)
  return resolved
}

/** Parses combined `git diff --raw --numstat -z` output in a single pass. */
function parseRawAndNumstat(stdout: string): {
  readonly rawEntries: RawDiffEntry[]
  readonly stats: Map<string, NumstatEntry>
} {
  const tokens = stdout.split('\0')
  const rawEntries: RawDiffEntry[] = []
  const stats = new Map<string, NumstatEntry>()

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (!token) continue
    const trimmed = token.replace(/^\r?\n+/, '')
    if (trimmed.startsWith(':')) {
      const parts = trimmed.slice(1).split(' ')
      if (parts.length < 5) continue
      const oldOid = parts[2] ?? ''
      const newOid = parts[3] ?? ''
      const status = parts[4] ?? ''
      if (!status) continue
      const letter = status[0]
      if (letter === 'R' || letter === 'C') {
        const from = tokens[index + 1]
        const to = tokens[index + 2]
        index += 2
        if (to) rawEntries.push({ path: to, previousPath: from ?? null, status, oldOid, newOid })
        continue
      }
      const filePath = tokens[index + 1]
      index += 1
      if (filePath) rawEntries.push({ path: filePath, previousPath: null, status, oldOid, newOid })
      continue
    }

    const firstTab = token.indexOf('\t')
    const secondTab = firstTab >= 0 ? token.indexOf('\t', firstTab + 1) : -1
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
      stats.set(filePath, { path: filePath, ...entry })
      continue
    }
    const to = tokens[index + 2]
    index += 2
    if (to) stats.set(to, { path: to, ...entry })
  }

  return { rawEntries, stats }
}

function parseRawDiff(stdout: string): RawDiffEntry[] {
  const tokens = stdout.split('\0')
  const entries: RawDiffEntry[] = []
  for (let index = 0; index < tokens.length; index++) {
    const header = tokens[index]?.replace(/^\r?\n+/, '')
    if (!header || !header.startsWith(':')) continue
    const parts = header.slice(1).split(' ')
    if (parts.length < 5) continue
    const oldOid = parts[2] ?? ''
    const newOid = parts[3] ?? ''
    const status = parts[4] ?? ''
    if (!status) continue
    const letter = status[0]
    if (letter === 'R' || letter === 'C') {
      const from = tokens[index + 1]
      const to = tokens[index + 2]
      index += 2
      if (to) entries.push({ path: to, previousPath: from ?? null, status, oldOid, newOid })
      continue
    }
    const filePath = tokens[index + 1]
    index += 1
    if (filePath) entries.push({ path: filePath, previousPath: null, status, oldOid, newOid })
  }
  return entries
}

function isZeroOid(oid: string): boolean {
  return !oid || /^0+$/.test(oid)
}

async function computeWorkingFileHash(absolutePath: string): Promise<string> {
  const info = await lstat(absolutePath).catch(() => null)
  if (!info) return 'missing'
  if (info.isSymbolicLink()) {
    const target = await readlink(absolutePath).catch(() => null)
    if (target === null) return `symlink:stat:${Math.trunc(info.mtimeMs)}`
    const hash = createHash('sha1').update(`symlink:${target}`).digest('hex').slice(0, 16)
    return `symlink:${hash}`
  }
  if (!info.isFile()) return 'missing'
  if (info.size > MAX_UNTRACKED_STAT_BYTES) {
    return `stat:${info.size}:${Math.trunc(info.mtimeMs)}`
  }
  const buffer = await readFile(absolutePath).catch(() => null)
  if (!buffer) return `stat:${info.size}:${Math.trunc(info.mtimeMs)}`
  return createHash('sha1').update(buffer).digest('hex').slice(0, 16)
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

export async function readWorkingRenames(git: Git, root: string, signal?: AbortSignal) {
  const revision = await resolveRevision(git, root, { kind: 'working' }, signal)
  const status = await git.run(buildArgs(revision, 'name-status'), { cwd: root, signal })
  return parseNameStatus(status).filter((entry) => entry.status.startsWith('R'))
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
): Promise<{ readonly additions: number; readonly binary: boolean; readonly digest: string }> {
  const info = await lstat(absolutePath).catch(() => null)
  if (!info) return { additions: 0, binary: false, digest: 'untracked:missing' }
  if (info.isSymbolicLink()) {
    const target = await readlink(absolutePath).catch(() => null)
    if (target === null) {
      return { additions: 1, binary: false, digest: `untracked:symlink:stat:${Math.trunc(info.mtimeMs)}` }
    }
    const hash = createHash('sha1').update(`symlink:${target}`).digest('hex').slice(0, 16)
    return { additions: 1, binary: false, digest: `untracked:symlink:${hash}` }
  }
  if (!info.isFile()) return { additions: 0, binary: false, digest: 'untracked:missing' }
  if (info.size > MAX_UNTRACKED_STAT_BYTES) {
    return { additions: 0, binary: true, digest: `untracked:stat:${info.size}:${Math.trunc(info.mtimeMs)}` }
  }
  const buffer = await readFile(absolutePath).catch(() => null)
  if (!buffer) return { additions: 0, binary: false, digest: `untracked:stat:${info.size}:${Math.trunc(info.mtimeMs)}` }
  const hash = createHash('sha1').update(buffer).digest('hex').slice(0, 16)
  if (buffer.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    return { additions: 0, binary: true, digest: `untracked:bin:${hash}` }
  }
  const text = buffer.toString('utf8')
  if (!text) return { additions: 0, binary: false, digest: `untracked:empty:${hash}` }
  return {
    additions: text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length,
    binary: false,
    digest: `untracked:${hash}`
  }
}

async function isPathUntracked(git: Git, root: string, filePath: string, signal?: AbortSignal): Promise<boolean> {
  const stdout = await git
    .run(['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z', '--', filePath], {
      cwd: root,
      signal
    })
    .catch(() => '')
  return stdout.split('\0').includes(filePath)
}

async function readUntrackedPaths(git: Git, root: string, signal?: AbortSignal): Promise<readonly string[]> {
  // `ls-files --others` skips index-vs-HEAD and tracked-file statting, ~4x faster than full `git status`.
  const stdout = await git.run(['--literal-pathspecs', 'ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: root,
    signal
  })
  return stdout.split('\0').filter(Boolean)
}

/** `git diff --no-index` exits 1 whenever the two paths differ, which is the expected outcome here. */
async function readNoIndexPatch(git: Git, root: string, filePath: string, signal?: AbortSignal): Promise<string> {
  try {
    return await git.run(['--literal-pathspecs', 'diff', '--no-index', ...PATCH_ARGS, '--', NULL_DEVICE, filePath], {
      cwd: root,
      signal
    })
  } catch (err) {
    if (err instanceof GitCommandError && err.exitCode === 1) return err.stdout
    throw err
  }
}

function isBinaryPatch(patch: string): boolean {
  return /^Binary files .* differ\r?$/m.test(patch) || /^GIT binary patch\r?$/m.test(patch)
}

function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  let end = maxBytes
  // Back off to the start of a multi-byte sequence cut by maxBytes.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString('utf8')
}

function formatPatchDiff(
  filePath: string,
  previousPath: string | null,
  kind: VcsFileChangeKind,
  patch: string,
  maxBytes: number = MAX_PATCH_BYTES
): VcsFileDiff {
  const binary = isBinaryPatch(patch)
  const truncated = !binary && Buffer.byteLength(patch, 'utf8') > maxBytes
  return {
    path: filePath,
    previousPath,
    kind,
    binary,
    patch: binary ? '' : truncated ? truncateToUtf8Bytes(patch, maxBytes) : patch,
    truncated
  }
}

interface LsTreeEntry {
  readonly mode: string
  readonly oid: string
  readonly path: string
}

function parseLsTree(stdout: string): LsTreeEntry[] {
  const entries: LsTreeEntry[] = []
  for (const record of stdout.split('\0')) {
    if (!record) continue
    const tab = record.indexOf('\t')
    if (tab < 0) continue
    const [mode, type, oid] = record.slice(0, tab).split(' ')
    const entryPath = record.slice(tab + 1)
    if (mode && type === 'blob' && oid && entryPath) {
      entries.push({ mode, oid, path: entryPath })
    }
  }
  return entries
}

function getReconcilableBaseTreeish(revision: DiffRevision): string | null {
  if (!revision.includesUntracked || revision.subcommand !== 'diff' || revision.args.length !== 1) return null
  const [base] = revision.args
  return base && base !== '--cached' && base !== EMPTY_TREE_OID ? base : null
}

/**
 * Seeds a throwaway index from `baseTreeish` for specific paths so paths that are
 * both `rm --cached` (deleted) and recreated in the working tree diff cleanly against
 * the base tree instead of surfacing as both deleted and untracked.
 */
async function withTempBaseIndex<T>(
  git: Git,
  root: string,
  tempDir: string | undefined,
  baseTreeish: string,
  filePaths: readonly string[],
  signal: AbortSignal | undefined,
  fn: (indexFile: string) => Promise<T>
): Promise<T | null> {
  if (filePaths.length === 0) return null
  const lsOut = await git.run(['--literal-pathspecs', 'ls-tree', '-r', '-z', baseTreeish, '--', ...filePaths], {
    cwd: root,
    signal
  })
  const entries = parseLsTree(lsOut)
  if (entries.length === 0) return null

  const dir = tempDir ?? tmpdir()
  await mkdir(dir, { recursive: true })
  const indexFile = path.join(dir, `diff-index-${randomUUID()}`)
  try {
    for (let offset = 0; offset < entries.length; offset += CACHEINFO_CHUNK_SIZE) {
      const chunk = entries.slice(offset, offset + CACHEINFO_CHUNK_SIZE)
      const cacheArgs = chunk.flatMap((entry) => ['--cacheinfo', entry.mode, entry.oid, entry.path])
      await git.run(['--literal-pathspecs', 'update-index', '--add', ...cacheArgs], {
        cwd: root,
        signal,
        env: { GIT_INDEX_FILE: indexFile }
      })
    }
    return await fn(indexFile)
  } finally {
    await rm(indexFile, { force: true }).catch(() => {})
  }
}

export interface ReadDiffSummaryOptions {
  readonly signal?: AbortSignal
  readonly tempDir?: string
  readonly revisionCache?: DiffRevisionCache
  /** Shadow bare repository path used to diff `turn` tree OIDs stored outside user `.git/objects`. */
  readonly shadowRepoDir?: string
  /** Pre-scanned untracked paths from a same-generation status snapshot; avoids redundant `ls-files --others`. */
  readonly untrackedPaths?: readonly string[]
  /** Known HEAD commit OID (`null` when unborn); avoids redundant `rev-parse HEAD` checks. */
  readonly knownHeadOid?: string | null
  /** Cached merge-base resolver for `target` scopes. */
  readonly resolveMergeBase?: (targetBranch: string) => Promise<string>
  /** Precomputed `working` summary reused when `target` scope resolves `mergeBase === headOid`. */
  readonly workingSummary?: readonly VcsChangedFile[]
}

export interface ReadFileDiffOptions {
  readonly signal?: AbortSignal
  readonly full?: boolean
  readonly tempDir?: string
  readonly shadowRepoDir?: string
  readonly revisionCache?: DiffRevisionCache
  readonly hint?: {
    readonly kind?: VcsFileChangeKind
    readonly previousPath?: string | null
  }
}

async function resolveTrackedDigests(root: string, entries: readonly RawDiffEntry[]): Promise<Map<string, string>> {
  const digests = new Map<string, string>()
  const needWorkingHash: RawDiffEntry[] = []

  for (const entry of entries) {
    const kind = kindFromStatus(entry.status)
    if (kind === 'deleted' || !isZeroOid(entry.newOid)) {
      digests.set(entry.path, `${kind}:${entry.oldOid}:${entry.newOid}`)
    } else {
      needWorkingHash.push(entry)
    }
  }

  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(UNTRACKED_STAT_CONCURRENCY, needWorkingHash.length) }, async () => {
      while (cursor < needWorkingHash.length) {
        const entry = needWorkingHash[cursor++]
        const kind = kindFromStatus(entry.status)
        const wtHash = await computeWorkingFileHash(path.join(root, entry.path))
        digests.set(entry.path, `${kind}:${entry.oldOid}:wt:${wtHash}`)
      }
    })
  )

  return digests
}

export async function readDiffSummary(
  git: Git,
  root: string,
  scope: VcsDiffScope,
  options?: ReadDiffSummaryOptions
): Promise<readonly VcsChangedFile[]> {
  const signal = options?.signal
  const revision = await resolveRevision(git, root, scope, signal, options?.revisionCache, {
    knownHeadOid: options?.knownHeadOid,
    resolveMergeBase: options?.resolveMergeBase
  })
  if (
    scope.kind === 'target' &&
    options?.workingSummary !== undefined &&
    options.knownHeadOid &&
    revision.subcommand === 'diff' &&
    revision.args.length === 1 &&
    revision.args[0] === options.knownHeadOid
  ) {
    return options.workingSummary
  }
  const gitDirOverride = scope.kind === 'turn' ? options?.shadowRepoDir : undefined
  const [combinedOut, rawUntrackedPaths] = await Promise.all([
    git.run(buildArgs(revision, 'raw-numstat', undefined, gitDirOverride), { cwd: root, signal }),
    revision.includesUntracked
      ? options?.untrackedPaths !== undefined
        ? Promise.resolve(options.untrackedPaths)
        : readUntrackedPaths(git, root, signal)
      : Promise.resolve([])
  ])

  const { rawEntries, stats } = parseRawAndNumstat(combinedOut)
  const trackedDigests = await resolveTrackedDigests(root, rawEntries)
  let tracked: VcsChangedFile[] = rawEntries.map((entry) => {
    const statEntry = stats.get(entry.path)
    const kind = kindFromStatus(entry.status)
    return {
      path: entry.path,
      previousPath: entry.previousPath,
      kind,
      additions: statEntry?.additions ?? 0,
      deletions: statEntry?.deletions ?? 0,
      binary: statEntry?.binary ?? false,
      contentDigest: trackedDigests.get(entry.path)
    }
  })

  let untrackedPaths = rawUntrackedPaths
  const untrackedSet = new Set(rawUntrackedPaths)
  const baseTreeish = getReconcilableBaseTreeish(revision)
  const collidingPaths = baseTreeish
    ? tracked.filter((entry) => entry.kind === 'deleted' && untrackedSet.has(entry.path)).map((entry) => entry.path)
    : []

  if (baseTreeish && collidingPaths.length > 0) {
    const collidingSet = new Set(collidingPaths)
    const reconciled = await withTempBaseIndex(
      git,
      root,
      options?.tempDir,
      baseTreeish,
      collidingPaths,
      signal,
      async (indexFile) => {
        const indexEnv = { GIT_INDEX_FILE: indexFile }
        const [reconciledRaw, reconciledNumstat] = await Promise.all([
          git.run(['--literal-pathspecs', 'diff', '--raw', '-z', '--', ...collidingPaths], {
            cwd: root,
            signal,
            env: indexEnv
          }),
          git.run(['--literal-pathspecs', 'diff', '--numstat', '-z', '--', ...collidingPaths], {
            cwd: root,
            signal,
            env: indexEnv
          })
        ])
        const reconciledEntries = parseRawDiff(reconciledRaw)
        const reconciledStats = new Map(parseNumstat(reconciledNumstat).map((entry) => [entry.path, entry]))
        const reconciledDigests = await resolveTrackedDigests(root, reconciledEntries)
        return new Map<string, VcsChangedFile>(
          reconciledEntries.map((entry) => {
            const statEntry = reconciledStats.get(entry.path)
            return [
              entry.path,
              {
                path: entry.path,
                previousPath: entry.previousPath,
                kind: kindFromStatus(entry.status),
                additions: statEntry?.additions ?? 0,
                deletions: statEntry?.deletions ?? 0,
                binary: statEntry?.binary ?? false,
                contentDigest: reconciledDigests.get(entry.path)
              }
            ]
          })
        )
      }
    )

    if (reconciled) {
      tracked = tracked.flatMap((entry) => {
        if (!collidingSet.has(entry.path)) return [entry]
        const merged = reconciled.get(entry.path)
        return merged ? [merged] : []
      })
      untrackedPaths = rawUntrackedPaths.filter((filePath) => !collidingSet.has(filePath))
    }
  }

  const statTargets = untrackedPaths.slice(0, MAX_UNTRACKED_SUMMARY_STATS)
  const untrackedStats = new Array<{ readonly additions: number; readonly binary: boolean; readonly digest: string }>(
    statTargets.length
  )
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
      binary: untrackedStat?.binary ?? false,
      contentDigest: untrackedStat?.digest
    }
  })

  return [...tracked, ...untracked]
}

export async function readFileDiff(
  git: Git,
  root: string,
  scope: VcsDiffScope,
  filePath: string,
  options?: ReadFileDiffOptions
): Promise<VcsFileDiff> {
  const signal = options?.signal
  const maxPatchBytes = options?.full ? MAX_FULL_PATCH_BYTES : MAX_PATCH_BYTES
  const maxUntrackedBytes = options?.full ? MAX_FULL_UNTRACKED_STAT_BYTES : MAX_UNTRACKED_STAT_BYTES
  const hint = options?.hint

  // Fast path: when summary metadata is available, diff the path directly without a full-repo status scan.
  if (
    hint?.kind === 'untracked' &&
    (scope.kind === 'working' || scope.kind === 'unstaged' || scope.kind === 'target')
  ) {
    const info = await lstat(path.join(root, filePath)).catch(() => null)
    if ((info?.isFile() || info?.isSymbolicLink()) && (await isPathUntracked(git, root, filePath, signal))) {
      if (info.isFile() && info.size > maxUntrackedBytes) {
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
      if (patch) return formatPatchDiff(filePath, null, 'untracked', patch, maxPatchBytes)
    }
  }

  const revision = await resolveRevision(git, root, scope, signal, options?.revisionCache)
  const gitDirOverride = scope.kind === 'turn' ? options?.shadowRepoDir : undefined

  if (hint?.kind && hint.kind !== 'untracked') {
    const pathArgs = hint.previousPath ? [hint.previousPath, filePath] : filePath
    const directPatch = await git
      .run(buildArgs(revision, 'patch', pathArgs, gitDirOverride), { cwd: root, signal })
      .catch(() => '')
    const headerEnd = directPatch.indexOf('\n@@ ')
    const patchHeader = headerEnd >= 0 ? directPatch.slice(0, headerEnd) : directPatch
    // Fall through to temp-index reconciliation when a cached-deleted file still exists on disk.
    const isStaleIndexDeletion =
      Boolean(getReconcilableBaseTreeish(revision)) &&
      hint.kind !== 'deleted' &&
      /^deleted file mode /m.test(patchHeader)
    if (directPatch && !isStaleIndexDeletion) {
      return formatPatchDiff(filePath, hint.previousPath ?? null, hint.kind, directPatch, maxPatchBytes)
    }
  }

  // Fallback: re-resolve rename/untracked collisions with a full status pass when hints are missing or stale.
  const nameStatusOut = await git.run(buildArgs(revision, 'name-status', undefined, gitDirOverride), {
    cwd: root,
    signal
  })
  const entry = parseNameStatus(nameStatusOut).find((candidate) => candidate.path === filePath)

  if (!entry) {
    const untracked = revision.includesUntracked && (await readUntrackedPaths(git, root, signal)).includes(filePath)
    if (!untracked) {
      throw new PluginError(PluginErrorCode.NOT_FOUND, `No changes for "${filePath}" in the requested scope`, {
        outcome: 'response-received'
      })
    }
    const info = await lstat(path.join(root, filePath)).catch(() => null)
    if (info?.isFile() && info.size > maxUntrackedBytes) {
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
    return formatPatchDiff(filePath, null, 'untracked', patch, maxPatchBytes)
  }

  const baseTreeish = getReconcilableBaseTreeish(revision)
  if (entry.status[0] === 'D' && baseTreeish && (await readUntrackedPaths(git, root, signal)).includes(filePath)) {
    const reconciledDiff = await withTempBaseIndex(
      git,
      root,
      options?.tempDir,
      baseTreeish,
      [filePath],
      signal,
      async (indexFile) => {
        const indexEnv = { GIT_INDEX_FILE: indexFile }
        const reconciledOut = await git.run(['--literal-pathspecs', 'diff', '--name-status', '-z', '--', filePath], {
          cwd: root,
          signal,
          env: indexEnv
        })
        const reconciled = parseNameStatus(reconciledOut).find((candidate) => candidate.path === filePath)
        if (!reconciled) {
          throw new PluginError(PluginErrorCode.NOT_FOUND, `No changes for "${filePath}" in the requested scope`, {
            outcome: 'response-received'
          })
        }
        const info = await lstat(path.join(root, filePath)).catch(() => null)
        if (info?.isFile() && info.size > maxUntrackedBytes) {
          return {
            path: filePath,
            previousPath: null,
            kind: kindFromStatus(reconciled.status),
            binary: false,
            patch: '',
            truncated: true
          }
        }
        const patch = await git.run(['--literal-pathspecs', 'diff', ...PATCH_ARGS, '--', filePath], {
          cwd: root,
          signal,
          env: indexEnv
        })
        return formatPatchDiff(filePath, null, kindFromStatus(reconciled.status), patch, maxPatchBytes)
      }
    )
    if (reconciledDiff) return reconciledDiff
  }

  const patch = await git.run(
    buildArgs(revision, 'patch', entry.previousPath ? [entry.previousPath, filePath] : filePath, gitDirOverride),
    { cwd: root, signal }
  )
  return formatPatchDiff(filePath, entry.previousPath, kindFromStatus(entry.status), patch, maxPatchBytes)
}

/** Returns the subset of repository-relative paths ignored by `.gitignore`, `.git/info/exclude`, or global excludes. */
export async function checkIgnoredPaths(
  git: Git,
  root: string,
  paths: readonly string[],
  signal?: AbortSignal
): Promise<readonly string[]> {
  if (paths.length === 0) return []
  const cleaned = [...new Set(paths.map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean))]
  if (cleaned.length === 0) return []
  try {
    const stdout = await git.run(['check-ignore', '--stdin', '-z'], {
      cwd: root,
      signal,
      input: `${cleaned.join('\0')}\0`
    })
    return stdout.split('\0').filter(Boolean)
  } catch (err) {
    // Exit code 1 means none of the given paths are ignored.
    if (err instanceof GitCommandError && err.exitCode === 1) return []
    throw err
  }
}
