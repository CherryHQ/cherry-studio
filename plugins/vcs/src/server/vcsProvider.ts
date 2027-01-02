import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, rm } from 'node:fs/promises'
import path from 'node:path'

import { type CallOptions, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

import type {
  VcsTargetBranch,
  VcsTargetBranchHintInput,
  VcsTargetBranchOptions,
  VcsTargetBranchSource,
  VcsBranch,
  VcsCommit,
  VcsConflictFile,
  VcsHead,
  VcsProvider,
  VcsPushTarget,
  VcsRemoteInfo,
  VcsStatus
} from '../contract'
import { gitProviderId, parseTargetBranchRef } from '../contract'
import { checkIgnoredPaths, createDiffRevisionCache, readDiffSummary, readFileDiff, readWorkingRenames } from './diff'
import type { Git } from './git'
import { listGitRefs } from './refs'
import { currentBranch, type GitRepo, readRepo } from './repo'
import { captureTreeSnapshot } from './snapshot'
import { type PorcelainEntry, readPorcelainStatus } from './status'
import { readBranchBaseRef, readBranchFetchSource } from './worktreeProvisioner'
import { createWorktree, listWorktrees, removeWorktree } from './worktrees'

const DEFAULT_COMMIT_LIMIT = 50
const MAX_COMMIT_LIMIT = 500
const WRITE_TIMEOUT_MS = 60_000

const WORKTREE_ENTITY_TYPE = 'session' as const
const WORKTREE_ENTITY_NAMESPACE = 'worktree'

export interface TargetBranchHintChangeEvent {
  readonly workspacePath: string
  readonly sessionId: string
  readonly target: VcsTargetBranch | null
}

export interface CreateGitVcsProviderOptions {
  /** Directory for the throwaway Git index files `captureTreeSnapshot` writes. */
  readonly tempDir: string
  readonly storage?: PluginStorageHandle
  readonly onTargetBranchHintChanged?: (event: TargetBranchHintChangeEvent) => void
}

export interface GitVcsProvider extends VcsProvider {
  setSessionTargetBranch(
    cwd: string,
    sessionId: string,
    targetBranch: string,
    opts?: CallOptions
  ): Promise<VcsTargetBranch>
  setSessionTargetBranchHint(
    cwd: string,
    sessionId: string,
    hint: VcsTargetBranchHintInput | null,
    opts?: CallOptions
  ): Promise<VcsTargetBranch | null>
}

/** `CallOptions.signal` is the cross-process signal shape; main-process callers pass a real `AbortSignal`. */
function toSignal(opts?: CallOptions): AbortSignal | undefined {
  return opts?.signal as AbortSignal | undefined
}

function uniquePaths(paths: Iterable<string>): string[] {
  return [...new Set(paths)]
}

function groupPorcelainByPath(entries: readonly PorcelainEntry[]): Map<string, PorcelainEntry[]> {
  const byPath = new Map<string, PorcelainEntry[]>()
  for (const entry of entries) {
    const list = byPath.get(entry.path) ?? []
    list.push(entry)
    byPath.set(entry.path, list)
  }
  return byPath
}

function hasAncestorIn(file: string, paths: ReadonlySet<string>): boolean {
  for (let end = file.indexOf('/'); end !== -1; end = file.indexOf('/', end + 1)) {
    if (paths.has(file.slice(0, end))) return true
  }
  return false
}

async function syncIndexPaths(git: Git, root: string, sha: string, commitPaths: ReadonlySet<string>): Promise<void> {
  const raw = await git.run(['diff-index', '--cached', '--no-renames', '-z', '--raw', sha], { cwd: root })
  const tokens = raw.split('\0')
  const removals: string[] = []
  const updates: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const header = tokens[i]
    if (!header) continue
    const filePath = tokens[++i]
    if (!filePath || !commitPaths.has(filePath)) continue
    const [oldMode, , oldSha] = header.slice(1).split(' ')
    if (oldMode === '000000') removals.push(`0 ${oldSha}\t${filePath}\0`)
    else updates.push(`${oldMode} ${oldSha}\t${filePath}\0`)
  }
  const input = removals.join('') + updates.join('')
  if (input) await git.run(['update-index', '-z', '--index-info'], { cwd: root, input })
}

// `git commit --only` rejects file/directory replacements and `add -N` can evict tracked entries.
async function commitWithTempIndex(
  git: Git,
  root: string,
  tempDir: string,
  args: readonly string[],
  commitPaths: ReadonlySet<string>,
  toRemove: readonly string[],
  toAdd: readonly string[],
  signal?: AbortSignal
): Promise<string> {
  await mkdir(tempDir, { recursive: true })
  const indexFile = path.join(tempDir, `index-${randomUUID()}`)
  const indexEnv = { GIT_INDEX_FILE: indexFile }
  try {
    if (await hasHead(git, root, signal)) {
      await git.run(['read-tree', 'HEAD'], { cwd: root, signal, env: indexEnv })
    }
    if (toRemove.length > 0) {
      await git.run(['update-index', '--force-remove', '-z', '--stdin'], {
        cwd: root,
        signal,
        env: indexEnv,
        input: toRemove.join('\0') + '\0'
      })
    }
    if (toAdd.length > 0) {
      await git.run(['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'], {
        cwd: root,
        signal,
        env: indexEnv,
        input: toAdd.join('\0') + '\0'
      })
    }
    await git.run(args, { cwd: root, signal, env: indexEnv, timeoutMs: WRITE_TIMEOUT_MS })
    const sha = (await git.run(['rev-parse', 'HEAD'], { cwd: root })).trim()
    await syncIndexPaths(git, root, sha, commitPaths)
    return sha
  } finally {
    await rm(indexFile, { force: true }).catch(() => {})
  }
}

async function hasHead(git: Git, cwd: string, signal?: AbortSignal): Promise<boolean> {
  return git.succeeds(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd, signal })
}

function assertSafeRef(ref: string, label: string): void {
  if (!ref.trim() || ref.trim().startsWith('-')) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid ${label}: "${ref}"`, {
      outcome: 'response-received'
    })
  }
}

function isSafeTargetBranchRef(ref: string): boolean {
  if (!ref || ref.trim() !== ref || ref.startsWith('-') || /\s/.test(ref)) return false
  for (let i = 0; i < ref.length; i += 1) {
    const code = ref.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

async function computeRepoKey(commonDir: string): Promise<string> {
  const resolved = path.resolve(commonDir)
  const canonical = await realpath(resolved).catch(() => resolved)
  const normalized = process.platform === 'win32' ? canonical.toLowerCase() : canonical
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

async function listRemotes(git: Git, cwd: string, signal?: AbortSignal): Promise<readonly VcsRemoteInfo[]> {
  const namesOutput = await git.run(['remote'], { cwd, signal }).catch(() => '')
  const rawNames = namesOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  // Always list origin first when present so callers see the primary remote first.
  const ordered = rawNames.includes('origin') ? ['origin', ...rawNames.filter((name) => name !== 'origin')] : rawNames

  const remotes: VcsRemoteInfo[] = []
  for (const name of ordered) {
    const [resolvedUrl, rawUrl] = await Promise.all([
      git
        .run(['remote', 'get-url', name], { cwd, signal })
        .then((out) => out.trim())
        .catch(() => ''),
      git
        .run(['config', '--local', '--get', `remote.${name}.url`], { cwd, signal })
        .then((out) => out.trim())
        .catch(() => '')
    ])
    const effectiveUrl = resolvedUrl || rawUrl
    if (effectiveUrl) {
      remotes.push({
        name,
        url: effectiveUrl,
        ...(rawUrl && rawUrl !== effectiveUrl ? { configuredUrl: rawUrl } : {})
      })
    }
  }
  return remotes
}

async function readTracking(
  git: Git,
  cwd: string,
  signal?: AbortSignal
): Promise<{ readonly upstream: string | null; readonly ahead: number; readonly behind: number }> {
  const upstreamRef = await git
    .run(['rev-parse', '--symbolic-full-name', '@{upstream}'], { cwd, signal })
    .then((out) => out.trim() || null)
    .catch(() => null)
  if (!upstreamRef) return { upstream: null, ahead: 0, behind: 0 }

  const prefix = ['refs/remotes/', 'refs/heads/'].find((candidate) => upstreamRef.startsWith(candidate))
  const upstream = prefix ? upstreamRef.slice(prefix.length) : upstreamRef

  const counts = await git
    .run(['rev-list', '--left-right', '--count', `${upstreamRef}...HEAD`], { cwd, signal })
    .catch(() => '')
  const [behindRaw, aheadRaw] = counts.trim().split(/\s+/)
  return {
    upstream,
    behind: Number.parseInt(behindRaw ?? '0', 10) || 0,
    ahead: Number.parseInt(aheadRaw ?? '0', 10) || 0
  }
}

async function readGitConfigValue(git: Git, cwd: string, key: string, signal?: AbortSignal): Promise<string | null> {
  return git
    .run(['config', '--get', key], { cwd, signal })
    .then((out) => out.trim() || null)
    .catch(() => null)
}

async function resolveCommitOid(git: Git, root: string, ref: string, signal?: AbortSignal): Promise<string | null> {
  return git
    .run(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: root, signal })
    .then((out) => out.trim() || null)
    .catch(() => null)
}

function refMatchesLocalBranch(ref: string, branch: string | null): boolean {
  return Boolean(branch && (ref === branch || ref === `refs/heads/${branch}`))
}

async function preferRemoteOrLocalDefault(
  git: Git,
  root: string,
  branch: string | null,
  remoteRef: string,
  localBranchName: string,
  signal?: AbortSignal
): Promise<string | null> {
  const localRef = `refs/heads/${localBranchName}`
  const [remoteOid, localOid] = await Promise.all([
    resolveCommitOid(git, root, remoteRef, signal),
    resolveCommitOid(git, root, localRef, signal)
  ])
  if (!remoteOid && !localOid) return null
  if (remoteOid && !localOid) return remoteRef
  if (!remoteOid && localOid) return localRef

  // Skip remote default on feature branches when local default has unpushed commits ahead of origin.
  if (branch !== localBranchName && localOid !== remoteOid) {
    const localStrictlyAhead = await git.succeeds(['merge-base', '--is-ancestor', remoteOid!, localOid!], {
      cwd: root,
      signal
    })
    if (localStrictlyAhead) return localRef
  }
  return remoteRef
}

async function resolveDefaultBranchName(
  git: Git,
  root: string,
  branch: string | null,
  signal?: AbortSignal
): Promise<string | null> {
  const originHead = await git
    .run(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { cwd: root, signal })
    .then((out) => out.trim())
    .catch(() => '')
  const originPrefix = 'refs/remotes/origin/'
  if (originHead.startsWith(originPrefix)) {
    const candidate = originHead.slice(originPrefix.length)
    if (candidate) {
      const preferred = await preferRemoteOrLocalDefault(git, root, branch, originHead, candidate, signal)
      if (preferred) return preferred
    }
  }

  for (const candidate of ['main', 'master']) {
    const preferred = await preferRemoteOrLocalDefault(
      git,
      root,
      branch,
      `refs/remotes/origin/${candidate}`,
      candidate,
      signal
    )
    if (preferred) return preferred
  }

  if (branch) {
    const localRef = `refs/heads/${branch}`
    if (await resolveCommitOid(git, root, localRef, signal)) return localRef
  }
  return branch
}

async function resolvePublishRemote(git: Git, cwd: string, branch: string, signal?: AbortSignal): Promise<string> {
  // Git resolves branch.pushRemote, remote.pushDefault and branch.remote even before the upstream exists.
  const configured = (
    await git.run(['for-each-ref', '--format=%(push:remotename)', `refs/heads/${branch}`], { cwd, signal })
  ).trim()
  if (configured) return configured

  const remotes = (await git.run(['remote'], { cwd, signal })).split(/\r?\n/).filter(Boolean)
  return remotes.length === 1 ? remotes[0] : 'origin'
}

async function readPushConfig(
  git: Git,
  root: string,
  branch: string | null,
  signal?: AbortSignal
): Promise<{ readonly pushTarget: VcsPushTarget | null; readonly pushDefaultRemote: string | null }> {
  const [rawPushDefaultRemote, rawPushDefaultMode, rawBranchPushRemote, rawBranchRemote, rawBranchMerge] =
    await Promise.all([
      readGitConfigValue(git, root, 'remote.pushDefault', signal),
      readGitConfigValue(git, root, 'push.default', signal),
      branch ? readGitConfigValue(git, root, `branch.${branch}.pushRemote`, signal) : Promise.resolve(null),
      branch ? readGitConfigValue(git, root, `branch.${branch}.remote`, signal) : Promise.resolve(null),
      branch ? readGitConfigValue(git, root, `branch.${branch}.merge`, signal) : Promise.resolve(null)
    ])

  const normalizeRemote = (value: string | null): string | null => {
    if (!value || value === '.') return null
    return value
  }
  const pushDefaultRemote = normalizeRemote(rawPushDefaultRemote)
  if (!branch) {
    return { pushTarget: null, pushDefaultRemote }
  }

  const branchPushRemote = normalizeRemote(rawBranchPushRemote)
  const branchRemote = normalizeRemote(rawBranchRemote)
  const effectiveRemote = branchPushRemote ?? pushDefaultRemote ?? branchRemote
  if (!effectiveRemote) {
    return { pushTarget: null, pushDefaultRemote }
  }

  const pushMode = rawPushDefaultMode?.toLowerCase() ?? 'simple'
  const mergeBranch = rawBranchMerge?.startsWith('refs/heads/') ? rawBranchMerge.slice('refs/heads/'.length) : null
  const isTriangular = Boolean(branchRemote && effectiveRemote !== branchRemote)

  if (isTriangular) {
    return { pushTarget: { remote: effectiveRemote, branch }, pushDefaultRemote }
  }

  if (branchRemote && pushMode === 'current') {
    return { pushTarget: { remote: effectiveRemote, branch }, pushDefaultRemote }
  }

  if (branchRemote && mergeBranch && mergeBranch !== branch && pushMode !== 'upstream' && pushMode !== 'tracking') {
    const defaultBranch = await resolveDefaultBranchName(git, root, branch, signal)
    const defaultBranchName = defaultBranch ? parseTargetBranchRef(defaultBranch).branchName : null
    if (
      mergeBranch === defaultBranch ||
      mergeBranch === defaultBranchName ||
      mergeBranch === 'main' ||
      mergeBranch === 'master'
    ) {
      // Do not treat `git checkout -b feat origin/main` base tracking as an instruction to push to `main`.
      return { pushTarget: null, pushDefaultRemote }
    }
  }

  return {
    pushTarget: {
      remote: effectiveRemote,
      branch: branchRemote ? (mergeBranch ?? branch) : branch
    },
    pushDefaultRemote
  }
}

export function createGitVcsProvider(git: Git, opts: CreateGitVcsProviderOptions): GitVcsProvider {
  const targetWriteQueues = new Map<string, Promise<unknown>>()

  const serializeTargetWrite = <T>(queueKey: string, task: () => Promise<T>): Promise<T> => {
    const previous = targetWriteQueues.get(queueKey) ?? Promise.resolve()
    const next = previous.then(task, task)
    targetWriteQueues.set(queueKey, next)
    return next.finally(() => {
      if (targetWriteQueues.get(queueKey) === next) targetWriteQueues.delete(queueKey)
    })
  }

  const classifyTargetRef = async (
    root: string,
    targetRef: string,
    signal?: AbortSignal,
    source?: VcsTargetBranchSource
  ): Promise<VcsTargetBranch> => {
    const [fullRefName, remotesOutput] = await Promise.all([
      git
        .run(['rev-parse', '--symbolic-full-name', targetRef], { cwd: root, signal })
        .then((out) => out.trim() || null)
        .catch(() => null),
      git
        .run(['remote'], { cwd: root, signal })
        .then((out) =>
          out
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        )
        .catch(() => [] as string[])
    ])
    const parsed = parseTargetBranchRef(targetRef, fullRefName, remotesOutput)
    return source ? { ...parsed, source } : parsed
  }

  const readStoredTargetState = async (
    sessionId: string,
    repoKey: string
  ): Promise<{
    readonly manualTarget: string | null
    readonly inferredTarget: { readonly branch: string; readonly ref: string } | null
  }> => {
    if (!opts.storage) return { manualTarget: null, inferredTarget: null }
    const stored = await opts.storage.entity
      .get<Record<string, unknown>>(WORKTREE_ENTITY_TYPE, sessionId, WORKTREE_ENTITY_NAMESPACE, repoKey)
      .catch(() => undefined)
    const value = stored?.value
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { manualTarget: null, inferredTarget: null }
    }
    const manualTarget =
      typeof value.targetBranch === 'string' && isSafeTargetBranchRef(value.targetBranch) ? value.targetBranch : null
    const rawInferred = value.inferredTargetBranch
    const inferredTarget =
      rawInferred &&
      typeof rawInferred === 'object' &&
      !Array.isArray(rawInferred) &&
      typeof (rawInferred as { branch?: unknown }).branch === 'string' &&
      typeof (rawInferred as { ref?: unknown }).ref === 'string' &&
      isSafeTargetBranchRef((rawInferred as { ref: string }).ref)
        ? {
            branch: (rawInferred as { branch: string }).branch,
            ref: (rawInferred as { ref: string }).ref
          }
        : null
    return { manualTarget, inferredTarget }
  }

  const resolveEffectiveTarget = async (
    repo: GitRepo,
    sessionId: string | undefined,
    signal?: AbortSignal
  ): Promise<VcsTargetBranch | null> => {
    const root = repo.root
    const [stored, branch] = await Promise.all([
      opts.storage && sessionId
        ? computeRepoKey(repo.commonDir).then((repoKey) => readStoredTargetState(sessionId, repoKey))
        : Promise.resolve({ manualTarget: null, inferredTarget: null }),
      currentBranch(git, root, signal)
    ])

    // P1: explicit session selection by the user.
    if (stored.manualTarget && (await resolveCommitOid(git, root, stored.manualTarget, signal))) {
      return classifyTargetRef(root, stored.manualTarget, signal, 'manual')
    }

    // P2: branch-bound external hint (e.g. an open PR's base branch).
    if (
      stored.inferredTarget &&
      branch &&
      stored.inferredTarget.branch === branch &&
      !refMatchesLocalBranch(stored.inferredTarget.ref, branch) &&
      (await resolveCommitOid(git, root, stored.inferredTarget.ref, signal))
    ) {
      return classifyTargetRef(root, stored.inferredTarget.ref, signal, 'inferred')
    }

    // P3: branch-scoped worktree creation base (excluding PR refs, SHAs, and self-refs).
    if (branch) {
      const worktreeBase = await readBranchBaseRef(git, root, branch, signal).catch(() => null)
      if (
        worktreeBase &&
        isSafeTargetBranchRef(worktreeBase) &&
        !refMatchesLocalBranch(worktreeBase, branch) &&
        (await resolveCommitOid(git, root, worktreeBase, signal))
      ) {
        return classifyTargetRef(root, worktreeBase, signal, 'worktree')
      }
    }

    // P4 & P5: repository default remote branch, falling back to local default branch.
    const defaultRef = await resolveDefaultBranchName(git, root, branch, signal)
    if (!defaultRef) return null
    return classifyTargetRef(root, defaultRef, signal, 'default')
  }

  const revisionCache = createDiffRevisionCache(1500)
  const repoCache = new Map<string, { repo: GitRepo; expiresAt: number }>()
  const REPO_CACHE_TTL_MS = 2000

  const invalidateCaches = () => {
    revisionCache.clear()
    repoCache.clear()
  }

  const requireRepo = async (cwd: string, callOpts?: CallOptions): Promise<GitRepo> => {
    const now = Date.now()
    const cached = repoCache.get(cwd)
    if (cached && now <= cached.expiresAt) return cached.repo
    const repo = await readRepo(git, cwd, toSignal(callOpts))
    if (!repo) {
      repoCache.delete(cwd)
      throw new PluginError('GIT_NOT_REPO', `Not a Git repository: ${cwd}`, { outcome: 'response-received' })
    }
    if (repoCache.size >= 64) repoCache.clear()
    repoCache.set(cwd, { repo, expiresAt: now + REPO_CACHE_TTL_MS })
    return repo
  }

  const requireRoot = async (cwd: string, callOpts?: CallOptions): Promise<string> => {
    const repo = await requireRepo(cwd, callOpts)
    return repo.root
  }

  return {
    id: gitProviderId,

    async detectRepository(cwd, callOpts) {
      const signal = toSignal(callOpts)
      const repo = await readRepo(git, cwd, signal)
      if (!repo) return null
      return {
        root: repo.root,
        commonDir: repo.commonDir,
        isLinkedWorktree: repo.isLinkedWorktree,
        remotes: await listRemotes(git, repo.root, signal)
      }
    },

    async getStatus(cwd, callOpts) {
      const signal = toSignal(callOpts)
      const repo = await requireRepo(cwd, callOpts)
      const { root } = repo
      const [branch, entries, tracking, headOid] = await Promise.all([
        currentBranch(git, root, signal),
        readPorcelainStatus(git, root, signal),
        readTracking(git, root, signal),
        git
          .run(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, signal })
          .then((out) => out.trim())
          .catch(() => undefined)
      ])
      const [pushConfig, fetchSource] = await Promise.all([
        readPushConfig(git, root, branch, signal),
        repo.isLinkedWorktree && branch ? readBranchFetchSource(git, root, branch, signal) : null
      ])

      const head: VcsHead = branch
        ? { kind: 'branch', name: branch }
        : { kind: 'detached', sha: headOid ?? (await git.run(['rev-parse', 'HEAD'], { cwd: root, signal })).trim() }

      const status: VcsStatus = {
        head,
        headOid,
        fetchSource,
        upstream: tracking.upstream,
        ahead: tracking.ahead,
        behind: tracking.behind,
        dirtyCount: entries.length,
        stagedCount: entries.filter((entry) => !entry.untracked && entry.index !== ' ').length,
        unstagedCount: entries.filter((entry) => !entry.untracked && entry.worktree !== ' ').length,
        untrackedCount: entries.filter((entry) => entry.untracked).length,
        hasConflicts: entries.some((entry) => entry.conflicted),
        pushTarget: pushConfig.pushTarget,
        pushDefaultRemote: pushConfig.pushDefaultRemote
      }
      return status
    },

    async listBranches(cwd, callOpts) {
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      const { items } = await listGitRefs(git, root, { limit: Number.MAX_SAFE_INTEGER }, signal)
      const branches: VcsBranch[] = items.map((item) => ({
        name: item.name,
        kind: item.kind,
        isCurrent: item.isCurrent,
        isDefault: item.isDefault,
        checkedOutInWorktree: item.isWorktree
      }))
      return branches
    },

    async resolveTargetBranch(cwd, callOpts?: VcsTargetBranchOptions) {
      const signal = toSignal(callOpts)
      const repo = await requireRepo(cwd, callOpts)
      const sessionId = callOpts?.sessionId?.trim() || undefined
      return resolveEffectiveTarget(repo, sessionId, signal)
    },

    async setSessionTargetBranch(cwd, sessionId, targetBranch, callOpts) {
      const signal = toSignal(callOpts)
      const normalizedSessionId = sessionId.trim()
      if (!normalizedSessionId) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid sessionId', {
          outcome: 'response-received'
        })
      }
      const normalizedBranch = targetBranch.trim()
      if (!isSafeTargetBranchRef(normalizedBranch)) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid target branch: "${targetBranch}"`, {
          outcome: 'response-received'
        })
      }

      const repo = await requireRepo(cwd, callOpts)
      const repoKey = await computeRepoKey(repo.commonDir)
      return serializeTargetWrite(`${normalizedSessionId}\0${repoKey}`, async () => {
        const exists = await resolveCommitOid(git, repo.root, normalizedBranch, signal)
        if (!exists) {
          throw new PluginError(
            PluginErrorCode.INVALID_ARGUMENT,
            `Target branch does not resolve to a commit: "${normalizedBranch}"`,
            { outcome: 'response-received' }
          )
        }

        const classified = await classifyTargetRef(repo.root, normalizedBranch, signal, 'manual')
        if (opts.storage) {
          const existing = await opts.storage.entity.get<Record<string, unknown>>(
            WORKTREE_ENTITY_TYPE,
            normalizedSessionId,
            WORKTREE_ENTITY_NAMESPACE,
            repoKey
          )
          const prev =
            existing?.value && typeof existing.value === 'object' && !Array.isArray(existing.value)
              ? existing.value
              : {}
          await opts.storage.entity.set(WORKTREE_ENTITY_TYPE, normalizedSessionId, WORKTREE_ENTITY_NAMESPACE, repoKey, {
            ...prev,
            targetBranch: normalizedBranch
          })
        }
        return classified
      }).finally(() => invalidateCaches())
    },

    async setSessionTargetBranchHint(cwd, sessionId, hint, callOpts) {
      const signal = toSignal(callOpts)
      const normalizedSessionId = sessionId.trim()
      if (!normalizedSessionId || !opts.storage) return null

      const repo = await requireRepo(cwd, callOpts)
      const repoKey = await computeRepoKey(repo.commonDir)
      return serializeTargetWrite(`${normalizedSessionId}\0${repoKey}`, async () => {
        const previous = await resolveEffectiveTarget(repo, normalizedSessionId, signal)
        let nextInferred: { readonly branch: string; readonly ref: string } | undefined
        if (hint) {
          const normalizedBranch = hint.branch.trim()
          if (normalizedBranch) {
            for (const rawCandidate of hint.candidates) {
              const candidate = rawCandidate.trim()
              if (
                !isSafeTargetBranchRef(candidate) ||
                refMatchesLocalBranch(candidate, normalizedBranch) ||
                !(await resolveCommitOid(git, repo.root, candidate, signal))
              ) {
                continue
              }
              nextInferred = { branch: normalizedBranch, ref: candidate }
              break
            }
          }
        }

        const existing = await opts
          .storage!.entity.get<Record<string, unknown>>(
            WORKTREE_ENTITY_TYPE,
            normalizedSessionId,
            WORKTREE_ENTITY_NAMESPACE,
            repoKey
          )
          .catch(() => undefined)
        const prev =
          existing?.value && typeof existing.value === 'object' && !Array.isArray(existing.value) ? existing.value : {}
        const rawPrevInferred = prev.inferredTargetBranch as { branch?: unknown; ref?: unknown } | undefined
        const prevInferredBranch = typeof rawPrevInferred?.branch === 'string' ? rawPrevInferred.branch : undefined
        const prevInferredRef = typeof rawPrevInferred?.ref === 'string' ? rawPrevInferred.ref : undefined

        const storageChanged = prevInferredBranch !== nextInferred?.branch || prevInferredRef !== nextInferred?.ref
        if (storageChanged) {
          if (nextInferred) {
            await opts.storage!.entity.set(
              WORKTREE_ENTITY_TYPE,
              normalizedSessionId,
              WORKTREE_ENTITY_NAMESPACE,
              repoKey,
              {
                ...prev,
                inferredTargetBranch: nextInferred
              }
            )
          } else if ('inferredTargetBranch' in prev) {
            const { inferredTargetBranch: _removed, ...rest } = prev
            await opts.storage!.entity.set(
              WORKTREE_ENTITY_TYPE,
              normalizedSessionId,
              WORKTREE_ENTITY_NAMESPACE,
              repoKey,
              rest
            )
          }
        }

        const next = await resolveEffectiveTarget(repo, normalizedSessionId, signal)
        if (previous?.ref !== next?.ref) {
          invalidateCaches()
          opts.onTargetBranchHintChanged?.({
            workspacePath: cwd,
            sessionId: normalizedSessionId,
            target: next
          })
        }
        return next
      })
    },

    async checkoutBranch(cwd, input, callOpts) {
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      assertSafeRef(input.branch, 'branch')
      if (input.baseRef) assertSafeRef(input.baseRef, 'base ref')
      const args = input.create ? ['checkout', '-b', input.branch] : ['checkout', input.branch]
      if (input.create && input.baseRef) args.push(input.baseRef)
      try {
        await git.run(args, { cwd: root, signal })
      } finally {
        invalidateCaches()
      }
    },

    async listCommits(cwd, input, callOpts) {
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      if (!(await git.succeeds(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: root, signal }))) return []

      let range = 'HEAD'
      if (input?.baseRef) {
        assertSafeRef(input.baseRef, 'base ref')
        const mergeBase = await git
          .run(['merge-base', input.baseRef, 'HEAD'], { cwd: root, signal })
          .then((out) => out.trim())
          .catch(() => '')
        range = `${mergeBase || input.baseRef}..HEAD`
      }

      const limit = Math.min(Math.max(input?.limit ?? DEFAULT_COMMIT_LIMIT, 1), MAX_COMMIT_LIMIT)
      const stdout = await git.run(['log', `--max-count=${limit}`, '--format=%H%x1f%h%x1f%s%x1f%an%x1f%at', range], {
        cwd: root,
        signal
      })

      const commits: VcsCommit[] = []
      for (const line of stdout.split('\n')) {
        if (!line) continue
        const [sha, shortSha, subject, author, authoredAt] = line.split('\x1f')
        if (!sha) continue
        commits.push({
          sha,
          shortSha: shortSha ?? '',
          subject: subject ?? '',
          author: author ?? '',
          authoredAt: (Number.parseInt(authoredAt ?? '0', 10) || 0) * 1000
        })
      }
      return commits
    },

    async getDiffSummary(cwd, scope, callOpts) {
      const root = await requireRoot(cwd, callOpts)
      return readDiffSummary(git, root, scope, {
        signal: toSignal(callOpts),
        tempDir: opts.tempDir,
        revisionCache
      })
    },

    async getFileDiff(cwd, scope, filePath, callOpts) {
      const root = await requireRoot(cwd, callOpts)
      return readFileDiff(git, root, scope, filePath, {
        signal: toSignal(callOpts),
        full: callOpts?.full,
        tempDir: opts.tempDir,
        revisionCache,
        hint: callOpts?.hint
      })
    },

    async checkIgnored(cwd, paths, callOpts) {
      // Validate Git repository membership while evaluating relative paths from the workspace directory itself.
      await requireRoot(cwd, callOpts)
      return checkIgnoredPaths(git, cwd, paths, toSignal(callOpts))
    },

    async stage(cwd, paths, callOpts) {
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      if (paths.length === 0) {
        await git.run(['add', '-A'], { cwd: root, signal })
        invalidateCaches()
        return
      }
      const entries = await readPorcelainStatus(git, root, signal)
      const entriesByPath = groupPorcelainByPath(entries)
      const stagedRenameSources = new Set(
        entries
          .filter((entry) => entry.index === 'R' && entry.previousPath && !entriesByPath.has(entry.previousPath))
          .map((entry) => entry.previousPath!)
      )
      const toStage = uniquePaths(paths).filter((filePath) => {
        if (stagedRenameSources.has(filePath)) return false
        const pathEntries = entriesByPath.get(filePath)
        if (
          pathEntries?.length === 1 &&
          pathEntries[0].index === 'D' &&
          pathEntries[0].worktree === ' ' &&
          !pathEntries[0].untracked
        ) {
          return false
        }
        return true
      })
      if (toStage.length === 0) return
      await git.run(['--literal-pathspecs', 'add', '--', ...toStage], { cwd: root, signal })
      invalidateCaches()
    },

    async unstage(cwd, paths, callOpts) {
      if (paths.length === 0) return
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      const wanted = new Set(paths)
      const entries = await readPorcelainStatus(git, root, signal)
      const stagedEntries = entries.filter((entry) => !entry.untracked && entry.index !== ' ' && wanted.has(entry.path))
      const stagedPaths = uniquePaths(
        stagedEntries.flatMap((entry) =>
          entry.index === 'R' && entry.previousPath ? [entry.path, entry.previousPath] : [entry.path]
        )
      )
      if (stagedPaths.length === 0) return

      if (await hasHead(git, root, signal)) {
        await git.run(['--literal-pathspecs', 'restore', '--staged', '--', ...stagedPaths], { cwd: root, signal })
      } else {
        await git.run(['--literal-pathspecs', 'rm', '--cached', '-f', '--', ...stagedPaths], { cwd: root, signal })
      }
    },

    async discard(cwd, paths, callOpts) {
      if (paths.length === 0) return
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      const wanted = new Set(paths)
      const matched = (await readPorcelainStatus(git, root, signal)).filter((entry) => wanted.has(entry.path))
      if (matched.length === 0) return
      const conflicted = matched.filter((entry) => entry.conflicted)
      if (conflicted.length > 0) {
        throw new PluginError(
          PluginErrorCode.CONFLICT,
          `Cannot discard unresolved conflict(s): ${uniquePaths(conflicted.map((entry) => entry.path)).join(', ')}`,
          { outcome: 'response-received' }
        )
      }

      const headExists = await hasHead(git, root, signal)
      const tracked: string[] = []
      const added: string[] = []
      const untracked: string[] = []
      const headCheckCandidates: string[] = []

      for (const entry of matched) {
        if (entry.untracked) {
          untracked.push(entry.path)
        } else if (!headExists || entry.index === 'A' || entry.worktree === 'A') {
          added.push(entry.path)
        } else if (entry.index === 'R' && entry.previousPath) {
          tracked.push(entry.previousPath)
          headCheckCandidates.push(entry.path)
        } else if (entry.index === 'C') {
          headCheckCandidates.push(entry.path)
        } else {
          tracked.push(entry.path)
        }
      }

      if (headCheckCandidates.length > 0) {
        const existingInHeadOut = await git.run(
          ['--literal-pathspecs', 'ls-tree', '-z', '--name-only', 'HEAD', '--', ...headCheckCandidates],
          { cwd: root, signal }
        )
        const existingInHead = new Set(existingInHeadOut.split('\0').filter(Boolean))
        for (const candidate of headCheckCandidates) {
          if (existingInHead.has(candidate)) tracked.push(candidate)
          else added.push(candidate)
        }
      }

      const uniqueTracked = uniquePaths(tracked)
      const uniqueAdded = uniquePaths(added)
      const trackedOrAdded = new Set([...uniqueTracked, ...uniqueAdded])
      const uniqueUntracked = uniquePaths(untracked).filter((filePath) => !trackedOrAdded.has(filePath))

      if (uniqueTracked.length > 0) {
        await git.run(['--literal-pathspecs', 'restore', '--staged', '--worktree', '--', ...uniqueTracked], {
          cwd: root,
          signal
        })
      }
      if (uniqueAdded.length > 0) {
        await git.run(['--literal-pathspecs', 'rm', '-f', '--', ...uniqueAdded], { cwd: root, signal })
      }
      if (uniqueUntracked.length > 0) {
        await git.run(['--literal-pathspecs', 'clean', '-f', '--', ...uniqueUntracked], { cwd: root, signal })
      }
      invalidateCaches()
    },

    async commit(cwd, input, callOpts) {
      invalidateCaches()
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      const message = input.message.trim()
      const args = ['commit']
      if (input.amend) args.push('--amend')
      if (message) args.push('-m', message)
      else if (input.amend) args.push('--no-edit')
      else {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Commit message must not be empty', {
          outcome: 'response-received'
        })
      }

      const entries = await readPorcelainStatus(git, root, signal)
      const requestedPaths = uniquePaths((input.paths ?? []).filter(Boolean))
      if (requestedPaths.length === 0) {
        const conflictedPaths = uniquePaths(entries.filter((entry) => entry.conflicted).map((entry) => entry.path))
        if (conflictedPaths.length > 0) {
          throw new PluginError(
            PluginErrorCode.CONFLICT,
            `Cannot commit unresolved conflict(s): ${conflictedPaths.join(', ')}`,
            { outcome: 'response-received' }
          )
        }
        await git.run(args, { cwd: root, signal, timeoutMs: WRITE_TIMEOUT_MS })
        return { sha: (await git.run(['rev-parse', 'HEAD'], { cwd: root, signal })).trim() }
      }

      const entriesByPath = groupPorcelainByPath(entries)
      const commitPaths = new Set(requestedPaths)
      const untrackedToTrack: string[] = []

      // The working diff can pair a staged addition with an unstaged deletion that porcelain reports separately.
      if (entries.some(({ index, worktree }) => index === 'R' || index === 'D' || worktree === 'D')) {
        for (const { path, previousPath } of await readWorkingRenames(git, root, signal)) {
          if (
            previousPath &&
            commitPaths.has(path) &&
            !entriesByPath.get(previousPath)?.some((entry) => entry.untracked)
          )
            commitPaths.add(previousPath)
        }
      }

      const conflictedPaths = uniquePaths(
        [...commitPaths].filter((filePath) => entriesByPath.get(filePath)?.some((entry) => entry.conflicted))
      )
      if (conflictedPaths.length > 0) {
        throw new PluginError(
          PluginErrorCode.CONFLICT,
          `Cannot commit unresolved conflict(s): ${conflictedPaths.join(', ')}`,
          { outcome: 'response-received' }
        )
      }

      for (const filePath of requestedPaths) {
        const pathEntries = entriesByPath.get(filePath)
        if (pathEntries?.some((entry) => entry.untracked) && !pathEntries.some((entry) => !entry.untracked)) {
          untrackedToTrack.push(filePath)
        }
      }

      // The whole selection must fit one commit, even when its path list exceeds the OS argument limit.
      const pathspec = ['--pathspec-from-file=-', '--pathspec-file-nul']
      if ([...commitPaths].some((name) => name.includes('\0'))) {
        throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid commit path', { outcome: 'response-received' })
      }

      const deleted = new Set<string>()
      const added = new Set<string>()
      for (const entry of entries) {
        const hasUntracked = entriesByPath.get(entry.path)?.some((item) => item.untracked) ?? false
        if (entry.untracked) {
          added.add(entry.path)
        } else if (entry.index === 'D' || entry.worktree === 'D') {
          if (!hasUntracked) deleted.add(entry.path)
        } else if (entry.index === 'A' || entry.index === 'R' || entry.index === 'C') {
          added.add(entry.path)
        }
        if (
          entry.previousPath &&
          (entry.index === 'R' || entry.worktree === 'R') &&
          !entriesByPath.get(entry.previousPath)?.some((item) => item.untracked)
        ) {
          deleted.add(entry.previousPath)
        }
      }

      const selectedAdded = new Set([...added].filter((file) => commitPaths.has(file)))
      const selectedDeleted = new Set([...deleted].filter((file) => commitPaths.has(file)))
      const unselectedDeleted = new Set([...deleted].filter((file) => !commitPaths.has(file)))
      if (
        [...selectedAdded].some((file) => hasAncestorIn(file, unselectedDeleted)) ||
        [...unselectedDeleted].some((file) => hasAncestorIn(file, selectedAdded))
      ) {
        throw new PluginError(
          PluginErrorCode.CONFLICT,
          'Include both sides of file and directory replacements when committing',
          { outcome: 'response-received', data: { labelKey: 'changes.commit.replacement_conflict' } }
        )
      }

      const hasReplacement =
        [...selectedAdded].some((file) => hasAncestorIn(file, selectedDeleted)) ||
        [...selectedDeleted].some((file) => hasAncestorIn(file, selectedAdded))
      if (hasReplacement) {
        const toRemove: string[] = []
        const toAdd: string[] = []
        for (const filePath of commitPaths) {
          if (deleted.has(filePath)) toRemove.push(filePath)
          else if (entriesByPath.has(filePath)) toAdd.push(filePath)
        }
        const sha = await commitWithTempIndex(git, root, opts.tempDir, args, commitPaths, toRemove, toAdd, signal)
        invalidateCaches()
        return { sha }
      }

      const untracked = untrackedToTrack.join('\0') + '\0'
      if (untrackedToTrack.length > 0) {
        await git.run(['--literal-pathspecs', 'add', '-N', ...pathspec], { cwd: root, signal, input: untracked })
      }

      try {
        await git.run(['--literal-pathspecs', ...args, '--only', ...pathspec], {
          cwd: root,
          signal,
          input: [...commitPaths].join('\0') + '\0',
          timeoutMs: WRITE_TIMEOUT_MS
        })
      } catch (err) {
        if (untrackedToTrack.length > 0) {
          await git
            .succeeds(['--literal-pathspecs', 'rm', '--cached', '-f', '--quiet', ...pathspec], {
              cwd: root,
              input: untracked
            })
            .catch(() => {})
        }
        throw err
      }

      invalidateCaches()
      return { sha: (await git.run(['rev-parse', 'HEAD'], { cwd: root, signal })).trim() }
    },

    async push(cwd, input, callOpts) {
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      const args = ['push']
      if (input?.forceWithLease) args.push('--force-with-lease')
      let remote = input?.remote?.trim()
      const branch = input?.branch?.trim()
      const remoteBranch = input?.remoteBranch?.trim()
      if (branch) assertSafeRef(branch, 'branch')
      if (remoteBranch) assertSafeRef(remoteBranch, 'remote branch')

      if (input?.setUpstream && branch) {
        if (!remote) remote = await resolvePublishRemote(git, root, branch, signal)
        if (remote === '.') {
          throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Cannot publish to the current repository (".").', {
            outcome: 'response-received',
            data: { reason: 'local_publish_target', labelKey: 'changes.push.local_target' }
          })
        }
      }
      if (remote) assertSafeRef(remote, 'remote')
      if (remote && branch) {
        if (input?.setUpstream) args.push('-u')
        const source = `refs/heads/${branch}`
        const refspec = remoteBranch && remoteBranch !== branch ? `${source}:refs/heads/${remoteBranch}` : source
        args.push(remote, refspec)
      }
      await git.run(args, { cwd: root, signal, timeoutMs: WRITE_TIMEOUT_MS })
    },

    async pull(cwd, input, callOpts) {
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      try {
        await git.run(['pull', input?.rebase ? '--rebase' : '--ff-only'], {
          cwd: root,
          signal,
          timeoutMs: WRITE_TIMEOUT_MS
        })
      } finally {
        invalidateCaches()
      }
    },

    async fetch(cwd, callOpts) {
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      try {
        await git.run(['fetch'], { cwd: root, signal, timeoutMs: WRITE_TIMEOUT_MS })
      } finally {
        invalidateCaches()
      }
    },

    async listConflicts(cwd, callOpts) {
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      const stdout = await git.run(['ls-files', '-u', '-z'], { cwd: root, signal })

      const stages = new Map<string, { base: string | null; ours: string | null; theirs: string | null }>()
      for (const field of stdout.split('\0')) {
        const tab = field.indexOf('\t')
        if (tab < 0) continue
        const meta = field.slice(0, tab).split(' ')
        const filePath = field.slice(tab + 1)
        const stage = Number.parseInt(meta[2] ?? '', 10)
        const sha = meta[1] ?? null
        const entry = stages.get(filePath) ?? { base: null, ours: null, theirs: null }
        if (stage === 1) entry.base = sha
        else if (stage === 2) entry.ours = sha
        else if (stage === 3) entry.theirs = sha
        stages.set(filePath, entry)
      }

      const conflicts: VcsConflictFile[] = [...stages].map(([filePath, entry]) => ({
        path: filePath,
        base: entry.base,
        ours: entry.ours,
        theirs: entry.theirs
      }))
      return conflicts
    },

    worktree: {
      list: (repoRoot, callOpts) => listWorktrees(git, repoRoot, toSignal(callOpts)),

      async create(repoRoot, input, callOpts) {
        assertSafeRef(input.branch, 'branch')
        if (input.baseRef) assertSafeRef(input.baseRef, 'base ref')
        return createWorktree(git, repoRoot, input, toSignal(callOpts))
      },

      remove: (repoRoot, worktreePath, input, callOpts) =>
        removeWorktree(git, repoRoot, worktreePath, input, toSignal(callOpts))
    },

    async captureTreeSnapshot(cwd, input, callOpts) {
      const root = await requireRoot(cwd, callOpts)
      return captureTreeSnapshot(git, root, opts.tempDir, input, toSignal(callOpts))
    }
  }
}
