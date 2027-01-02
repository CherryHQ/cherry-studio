import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import path from 'node:path'

import { type CallOptions, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { PluginStorageHandle } from '@cherrystudio/plugin-sdk/server'

import type {
  VcsBranch,
  VcsChangedFile,
  VcsCommit,
  VcsConflictFile,
  VcsDiffScope,
  VcsHead,
  VcsProvider,
  VcsPushTarget,
  VcsRemoteInfo,
  VcsStatus,
  VcsTargetBranch,
  VcsTargetBranchHintInput,
  VcsTargetBranchOptions,
  VcsTargetBranchSource
} from '../contract'
import { gitProviderId, parseTargetBranchRef } from '../contract'
import {
  checkIgnoredPaths,
  createDiffRevisionCache,
  readDiffSummary,
  type ReadDiffSummaryOptions,
  readFileDiff,
  readWorkingRenames
} from './diff'
import type { Git } from './git'
import { extractRemoteFetchRefspecs, listGitRefs, resolveTrackingRefForFetchSource } from './refs'
import { type GitRepo, readHeadFast } from './repo'
import {
  type CheckoutStatusSnapshot,
  REPO_PRIORITY,
  type RepoConfigSnapshot,
  type RepoEngine,
  RepoEngineRegistry
} from './repoEngine'
import { ShadowCheckpointStore } from './shadowCheckpointStore'
import { type PorcelainEntry, readPorcelainStatus, readPorcelainV2Status } from './status'
import {
  BRANCH_BASE_REF_CONFIG_KEY,
  BRANCH_SOURCE_REF_CONFIG_KEY,
  BRANCH_SOURCE_REMOTE_CONFIG_KEY
} from './worktreeProvisioner'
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
  /** Directory for throwaway diff/temp files (`ctx.paths.data/tmp`). */
  readonly tempDir: string
  readonly storage?: PluginStorageHandle
  readonly engines?: RepoEngineRegistry
  /** Isolated shadow checkpoint store; defaults under `tempDir` when omitted. */
  readonly shadowStore?: ShadowCheckpointStore
  readonly getMaxUntrackedFileBytes?: () => Promise<number>
  readonly onTargetBranchHintChanged?: (event: TargetBranchHintChangeEvent) => void
}

export interface GitVcsProvider extends VcsProvider {
  readonly engines: RepoEngineRegistry
  readonly shadowStore: ShadowCheckpointStore
  getStatusSnapshot(cwd: string, opts?: CallOptions): Promise<CheckoutStatusSnapshot>
  getDiffSummaryWithHints(
    cwd: string,
    scope: VcsDiffScope,
    opts?: CallOptions & Pick<ReadDiffSummaryOptions, 'untrackedPaths' | 'knownHeadOid' | 'workingSummary'>
  ): Promise<readonly VcsChangedFile[]>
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

function extractRemoteNamesFromConfig(config: RepoConfigSnapshot): string[] {
  const seen = new Set<string>()
  for (const entry of config.getByPrefixAndSuffix('remote.', '.url')) {
    const name = entry.key.slice('remote.'.length, -'.url'.length)
    if (name) seen.add(name)
  }
  const rawNames = [...seen]
  return rawNames.includes('origin') ? ['origin', ...rawNames.filter((name) => name !== 'origin')] : rawNames
}

async function listRemotes(
  git: Git,
  cwd: string,
  config: RepoConfigSnapshot,
  signal?: AbortSignal
): Promise<readonly VcsRemoteInfo[]> {
  const ordered = extractRemoteNamesFromConfig(config)
  if (ordered.length === 0) return []
  const hasInsteadOf = config.entries.some((entry) => entry.key.startsWith('url.') && entry.key.endsWith('.insteadof'))

  const remotes: VcsRemoteInfo[] = []
  for (const name of ordered) {
    // Match `git remote get-url` by selecting the first configured fetch URL when multiple exist.
    const rawUrl = config.getFirstLocal(`remote.${name}.url`) ?? ''
    const resolvedUrl = hasInsteadOf
      ? await git
          .run(['remote', 'get-url', name], { cwd, signal })
          .then((out) => out.trim())
          .catch(() => '')
      : (config.getFirst(`remote.${name}.url`) ?? '')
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

function resolveUpstreamFromPorcelain(
  branch: string | null,
  rawUpstream: string | null,
  hasUpstreamAb: boolean,
  headOid: string | undefined,
  config: RepoConfigSnapshot
): string | null {
  if (!rawUpstream) return null
  // When HEAD has commits and Git omitted `# branch.ab`, the configured upstream ref no longer exists.
  if (headOid && !hasUpstreamAb) return null
  if (branch) {
    const bRemote = config.get(`branch.${branch}.remote`)
    const bMerge = config.get(`branch.${branch}.merge`)
    if (bRemote === '.' && bMerge?.startsWith('refs/heads/')) {
      return bMerge.slice('refs/heads/'.length)
    }
    if (bRemote && bRemote !== '.' && bMerge?.startsWith('refs/heads/')) {
      const fetchSpecs = extractRemoteFetchRefspecs(config)
      const tracking = resolveTrackingRefForFetchSource(bRemote, bMerge, fetchSpecs)
      if (tracking?.startsWith('refs/remotes/')) {
        return tracking.slice('refs/remotes/'.length)
      }
    }
  }
  for (const prefix of ['refs/remotes/', 'refs/heads/']) {
    if (rawUpstream.startsWith(prefix)) return rawUpstream.slice(prefix.length)
  }
  // When a tag shares the tracking ref name (e.g. tag `origin/main`), porcelain v2 emits `remotes/origin/main`.
  if (rawUpstream.startsWith('remotes/') && !extractRemoteNamesFromConfig(config).includes('remotes')) {
    return rawUpstream.slice('remotes/'.length)
  }
  return rawUpstream
}

function readBranchFetchSourceFromConfig(branch: string, config: RepoConfigSnapshot) {
  const remote = config.getLocal(`branch.${branch}.${BRANCH_SOURCE_REMOTE_CONFIG_KEY}`)?.trim() ?? ''
  const ref = config.getLocal(`branch.${branch}.${BRANCH_SOURCE_REF_CONFIG_KEY}`)?.trim() ?? ''
  if (!remote || !ref) return null
  return { remote, ref }
}

function readBranchBaseRefFromConfig(branch: string, config: RepoConfigSnapshot): string | null {
  const recorded = config.getLocal(`branch.${branch}.${BRANCH_BASE_REF_CONFIG_KEY}`)?.trim() ?? ''
  if (recorded && (recorded.startsWith('refs/heads/') || recorded.startsWith('refs/remotes/'))) {
    return recorded
  }
  const fetchSource = readBranchFetchSourceFromConfig(branch, config)
  if (!fetchSource || !fetchSource.ref.startsWith('refs/heads/')) return null
  const fetchSpecs = extractRemoteFetchRefspecs(config)
  return resolveTrackingRefForFetchSource(fetchSource.remote, fetchSource.ref, fetchSpecs)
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
  repo: GitRepo,
  engine: RepoEngine,
  branch: string | null,
  config: RepoConfigSnapshot,
  signal?: AbortSignal
): Promise<{ readonly pushTarget: VcsPushTarget | null; readonly pushDefaultRemote: string | null }> {
  const rawPushDefaultRemote = config.get('remote.pushDefault')
  const rawPushDefaultMode = config.get('push.default')
  const rawBranchPushRemote = branch ? config.get(`branch.${branch}.pushRemote`) : null
  const rawBranchRemote = branch ? config.get(`branch.${branch}.remote`) : null
  const rawBranchMerge = branch ? config.get(`branch.${branch}.merge`) : null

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
    // Fast path: standard `main`/`master` base tracking never needs subprocess resolution.
    if (mergeBranch === 'main' || mergeBranch === 'master') {
      return { pushTarget: null, pushDefaultRemote }
    }
    const refsFp = await engine.meta.refsFingerprint(repo.gitDir, branch)
    const slotKey = `default-branch:${branch}`
    let defaultBranch = engine.meta.getCachedTargetBranch<string | null>(slotKey, refsFp)
    if (defaultBranch === undefined) {
      defaultBranch = await resolveDefaultBranchName(git, repo.root, branch, signal)
      if (!refsFp.startsWith('missing|')) {
        engine.meta.setCachedTargetBranch(slotKey, refsFp, defaultBranch)
      }
    }
    const defaultBranchName = defaultBranch ? parseTargetBranchRef(defaultBranch).branchName : null
    if (mergeBranch === defaultBranch || mergeBranch === defaultBranchName) {
      // Do not treat `git checkout -b feat origin/main` base tracking as an instruction to push to the default branch.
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
  const engines = opts.engines ?? new RepoEngineRegistry(git)
  const shadowStore =
    opts.shadowStore ??
    new ShadowCheckpointStore(git, {
      checkpointsRoot: path.join(opts.tempDir, 'checkpoints'),
      shadowIndexRoot: path.join(opts.tempDir, 'shadow-indexes')
    })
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
    config: RepoConfigSnapshot,
    signal?: AbortSignal,
    source?: VcsTargetBranchSource
  ): Promise<VcsTargetBranch> => {
    const fullRefName =
      targetRef.startsWith('refs/heads/') || targetRef.startsWith('refs/remotes/')
        ? targetRef
        : await git
            .run(['rev-parse', '--symbolic-full-name', targetRef], { cwd: root, signal })
            .then((out) => out.trim() || null)
            .catch(() => null)
    const remotesOutput = extractRemoteNamesFromConfig(config)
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
    engine: RepoEngine,
    sessionId: string | undefined,
    signal?: AbortSignal
  ): Promise<VcsTargetBranch | null> => {
    const root = repo.root
    const [stored, headInfo, config] = await Promise.all([
      opts.storage && sessionId
        ? computeRepoKey(repo.commonDir).then((repoKey) => readStoredTargetState(sessionId, repoKey))
        : Promise.resolve({ manualTarget: null, inferredTarget: null }),
      readHeadFast(git, repo, signal),
      engine.meta.getConfig(repo, signal)
    ])
    const branch = headInfo?.kind === 'branch' ? headInfo.name : null
    const extraRefs = [stored.manualTarget, stored.inferredTarget?.ref].filter((r): r is string => Boolean(r))
    const refsFp = await engine.meta.refsFingerprint(repo.gitDir, branch, extraRefs)
    const canCache = !refsFp.startsWith('missing|') && !config.fingerprint.startsWith('missing|')
    const slotKey = `${repo.root}\0${sessionId ?? ''}`
    const cacheKey = `${branch ?? ''}\0${stored.manualTarget ?? ''}\0${stored.inferredTarget?.branch ?? ''}:${stored.inferredTarget?.ref ?? ''}\0${refsFp}\0${config.fingerprint}`
    if (canCache) {
      const cached = engine.meta.getCachedTargetBranch<VcsTargetBranch | null>(slotKey, cacheKey)
      if (cached !== undefined) return cached
    }

    const compute = async (): Promise<VcsTargetBranch | null> => {
      // P1: explicit session selection by the user.
      if (stored.manualTarget && (await resolveCommitOid(git, root, stored.manualTarget, signal))) {
        return classifyTargetRef(root, stored.manualTarget, config, signal, 'manual')
      }

      // P2: branch-bound external hint (e.g. an open PR's base branch).
      if (
        stored.inferredTarget &&
        branch &&
        stored.inferredTarget.branch === branch &&
        !refMatchesLocalBranch(stored.inferredTarget.ref, branch) &&
        (await resolveCommitOid(git, root, stored.inferredTarget.ref, signal))
      ) {
        return classifyTargetRef(root, stored.inferredTarget.ref, config, signal, 'inferred')
      }

      // P3: branch-scoped worktree creation base (excluding PR refs, SHAs, and self-refs).
      if (branch) {
        const worktreeBase = readBranchBaseRefFromConfig(branch, config)
        if (
          worktreeBase &&
          isSafeTargetBranchRef(worktreeBase) &&
          !refMatchesLocalBranch(worktreeBase, branch) &&
          (await resolveCommitOid(git, root, worktreeBase, signal))
        ) {
          return classifyTargetRef(root, worktreeBase, config, signal, 'worktree')
        }
      }

      // P4 & P5: repository default remote branch, falling back to local default branch.
      const defaultRef = await resolveDefaultBranchName(git, root, branch, signal)
      if (!defaultRef) return null
      return classifyTargetRef(root, defaultRef, config, signal, 'default')
    }

    const resolved = await compute()
    if (canCache) engine.meta.setCachedTargetBranch(slotKey, cacheKey, resolved)
    return resolved
  }

  const revisionCache = createDiffRevisionCache(1500)

  const invalidateCaches = (cwd?: string) => {
    revisionCache.clear()
    engines.invalidate(cwd)
  }

  const requireRepoAndEngine = async (
    cwd: string,
    callOpts?: CallOptions
  ): Promise<{ repo: GitRepo; engine: RepoEngine }> => {
    const resolved = await engines.resolve(cwd, toSignal(callOpts))
    if (!resolved) {
      throw new PluginError('GIT_NOT_REPO', `Not a Git repository: ${cwd}`, { outcome: 'response-received' })
    }
    return resolved
  }

  const requireRepo = async (cwd: string, callOpts?: CallOptions): Promise<GitRepo> =>
    (await requireRepoAndEngine(cwd, callOpts)).repo

  const requireRoot = async (cwd: string, callOpts?: CallOptions): Promise<string> =>
    (await requireRepo(cwd, callOpts)).root

  const readStatusSnapshot = async (cwd: string, callOpts?: CallOptions): Promise<CheckoutStatusSnapshot> => {
    const signal = toSignal(callOpts)
    const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
    const { root } = repo
    const tracker = engine.tracker(root, repo.gitDir)
    tracker.setActive(true)

    return engine.scheduler.runSingleFlight(
      `status:${root}`,
      REPO_PRIORITY.P1,
      async (runSignal) => {
        const [porcelain, config] = await Promise.all([
          readPorcelainV2Status(git, root, runSignal),
          engine.meta.getConfig(repo, runSignal)
        ])

        const branch = porcelain.branch
        const headOid = porcelain.headOid
        const entries = porcelain.entries
        const upstream = resolveUpstreamFromPorcelain(
          branch,
          porcelain.rawUpstream,
          porcelain.hasUpstreamAb,
          headOid,
          config
        )
        const pushConfig = await readPushConfig(git, repo, engine, branch, config, runSignal)
        const fetchSource = repo.isLinkedWorktree && branch ? readBranchFetchSourceFromConfig(branch, config) : null

        const head: VcsHead = branch
          ? { kind: 'branch', name: branch }
          : {
              kind: 'detached',
              sha: headOid ?? (await git.run(['rev-parse', 'HEAD'], { cwd: root, signal: runSignal })).trim()
            }

        const status: VcsStatus = {
          head,
          headOid,
          fetchSource,
          upstream,
          ahead: porcelain.ahead,
          behind: porcelain.behind,
          dirtyCount: entries.length,
          stagedCount: entries.filter((entry) => !entry.untracked && entry.index !== ' ').length,
          unstagedCount: entries.filter((entry) => !entry.untracked && entry.worktree !== ' ').length,
          untrackedCount: entries.filter((entry) => entry.untracked).length,
          hasConflicts: entries.some((entry) => entry.conflicted),
          pushTarget: pushConfig.pushTarget,
          pushDefaultRemote: pushConfig.pushDefaultRemote
        }

        const snapshot: CheckoutStatusSnapshot = {
          root,
          status,
          entries,
          untrackedPaths: porcelain.untrackedPaths,
          headOid,
          capturedAt: Date.now(),
          generationKey: tracker.generationKey
        }
        tracker.recordSnapshot(snapshot)
        return snapshot
      },
      signal
    )
  }

  return {
    id: gitProviderId,
    engines,
    shadowStore,

    async detectRepository(cwd, callOpts) {
      const signal = toSignal(callOpts)
      const resolved = await engines.resolve(cwd, signal)
      if (!resolved) return null
      const { repo, engine } = resolved
      const config = await engine.meta.getConfig(repo, signal)
      return {
        root: repo.root,
        commonDir: repo.commonDir,
        isLinkedWorktree: repo.isLinkedWorktree,
        remotes: await listRemotes(git, repo.root, config, signal)
      }
    },

    getStatusSnapshot: readStatusSnapshot,

    async getStatus(cwd, callOpts) {
      return (await readStatusSnapshot(cwd, callOpts)).status
    },

    async listBranches(cwd, callOpts) {
      const signal = toSignal(callOpts)
      const root = await requireRoot(cwd, callOpts)
      const { items } = await listGitRefs(git, root, { limit: Number.MAX_SAFE_INTEGER }, signal, engines)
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
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const sessionId = callOpts?.sessionId?.trim() || undefined
      return resolveEffectiveTarget(repo, engine, sessionId, signal)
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

      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const repoKey = await computeRepoKey(repo.commonDir)
      return serializeTargetWrite(`${normalizedSessionId}\0${repoKey}`, async () => {
        const [exists, config] = await Promise.all([
          resolveCommitOid(git, repo.root, normalizedBranch, signal),
          engine.meta.getConfig(repo, signal)
        ])
        if (!exists) {
          throw new PluginError(
            PluginErrorCode.INVALID_ARGUMENT,
            `Target branch does not resolve to a commit: "${normalizedBranch}"`,
            { outcome: 'response-received' }
          )
        }

        const classified = await classifyTargetRef(repo.root, normalizedBranch, config, signal, 'manual')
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

      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const repoKey = await computeRepoKey(repo.commonDir)
      return serializeTargetWrite(`${normalizedSessionId}\0${repoKey}`, async () => {
        const previous = await resolveEffectiveTarget(repo, engine, normalizedSessionId, signal)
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

        const next = await resolveEffectiveTarget(repo, engine, normalizedSessionId, signal)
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
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const root = repo.root
      assertSafeRef(input.branch, 'branch')
      if (input.baseRef) assertSafeRef(input.baseRef, 'base ref')
      const args = input.create ? ['checkout', '-b', input.branch] : ['checkout', input.branch]
      if (input.create && input.baseRef) args.push(input.baseRef)
      await engine.scheduler.runWrite(async (runSignal) => {
        try {
          await git.run(args, { cwd: root, signal: runSignal })
        } finally {
          invalidateCaches(root)
        }
      }, signal)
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

    async getDiffSummaryWithHints(cwd, scope, callOpts) {
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      return engine.scheduler.runRead(
        REPO_PRIORITY.P1,
        async (runSignal) => {
          const shadowRepoDir =
            scope.kind === 'turn' ? await shadowStore.ensureShadowRepo(repo.commonDir, runSignal) : undefined
          return readDiffSummary(git, repo.root, scope, {
            signal: runSignal,
            tempDir: opts.tempDir,
            shadowRepoDir,
            revisionCache,
            untrackedPaths: callOpts?.untrackedPaths,
            knownHeadOid: callOpts?.knownHeadOid,
            workingSummary: callOpts?.workingSummary,
            resolveMergeBase: (targetBranch) =>
              engine.meta.getMergeBase(repo, targetBranch, callOpts?.knownHeadOid ?? undefined, runSignal)
          })
        },
        signal
      )
    },

    async getDiffSummary(cwd, scope, callOpts) {
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      return engine.scheduler.runRead(
        REPO_PRIORITY.P1,
        async (runSignal) => {
          const shadowRepoDir =
            scope.kind === 'turn' ? await shadowStore.ensureShadowRepo(repo.commonDir, runSignal) : undefined
          return readDiffSummary(git, repo.root, scope, {
            signal: runSignal,
            tempDir: opts.tempDir,
            shadowRepoDir,
            revisionCache,
            resolveMergeBase: (targetBranch) => engine.meta.getMergeBase(repo, targetBranch, undefined, runSignal)
          })
        },
        signal
      )
    },

    async getFileDiff(cwd, scope, filePath, callOpts) {
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      return engine.scheduler.runRead(
        REPO_PRIORITY.P1,
        async (runSignal) => {
          const shadowRepoDir =
            scope.kind === 'turn' ? await shadowStore.ensureShadowRepo(repo.commonDir, runSignal) : undefined
          return readFileDiff(git, repo.root, scope, filePath, {
            signal: runSignal,
            full: callOpts?.full,
            tempDir: opts.tempDir,
            shadowRepoDir,
            revisionCache,
            hint: callOpts?.hint
          })
        },
        signal
      )
    },

    async checkIgnored(cwd, paths, callOpts) {
      // Validate Git repository membership while evaluating relative paths from the workspace directory itself.
      await requireRoot(cwd, callOpts)
      return checkIgnoredPaths(git, cwd, paths, toSignal(callOpts))
    },

    async stage(cwd, paths, callOpts) {
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const root = repo.root
      await engine.scheduler.runWrite(async (runSignal) => {
        if (paths.length === 0) {
          await git.run(['add', '-A'], { cwd: root, signal: runSignal })
          invalidateCaches(root)
          return
        }
        const entries = await readPorcelainStatus(git, root, runSignal)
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
        await git.run(['--literal-pathspecs', 'add', '--', ...toStage], { cwd: root, signal: runSignal })
        invalidateCaches(root)
      }, signal)
    },

    async unstage(cwd, paths, callOpts) {
      if (paths.length === 0) return
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const root = repo.root
      await engine.scheduler.runWrite(async (runSignal) => {
        const wanted = new Set(paths)
        const entries = await readPorcelainStatus(git, root, runSignal)
        const stagedEntries = entries.filter(
          (entry) => !entry.untracked && entry.index !== ' ' && wanted.has(entry.path)
        )
        const stagedPaths = uniquePaths(
          stagedEntries.flatMap((entry) =>
            entry.index === 'R' && entry.previousPath ? [entry.path, entry.previousPath] : [entry.path]
          )
        )
        if (stagedPaths.length === 0) return

        try {
          if (await hasHead(git, root, runSignal)) {
            await git.run(['--literal-pathspecs', 'restore', '--staged', '--', ...stagedPaths], {
              cwd: root,
              signal: runSignal
            })
          } else {
            await git.run(['--literal-pathspecs', 'rm', '--cached', '-f', '--', ...stagedPaths], {
              cwd: root,
              signal: runSignal
            })
          }
        } finally {
          invalidateCaches(root)
        }
      }, signal)
    },

    async discard(cwd, paths, callOpts) {
      if (paths.length === 0) return
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const root = repo.root
      await engine.scheduler.runWrite(async (runSignal) => {
        const wanted = new Set(paths)
        const matched = (await readPorcelainStatus(git, root, runSignal)).filter((entry) => wanted.has(entry.path))
        if (matched.length === 0) return
        const conflicted = matched.filter((entry) => entry.conflicted)
        if (conflicted.length > 0) {
          throw new PluginError(
            PluginErrorCode.CONFLICT,
            `Cannot discard unresolved conflict(s): ${uniquePaths(conflicted.map((entry) => entry.path)).join(', ')}`,
            { outcome: 'response-received' }
          )
        }

        const headExists = await hasHead(git, root, runSignal)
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
            { cwd: root, signal: runSignal }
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

        try {
          if (uniqueTracked.length > 0) {
            await git.run(['--literal-pathspecs', 'restore', '--staged', '--worktree', '--', ...uniqueTracked], {
              cwd: root,
              signal: runSignal
            })
          }
          if (uniqueAdded.length > 0) {
            await git.run(['--literal-pathspecs', 'rm', '-f', '--', ...uniqueAdded], { cwd: root, signal: runSignal })
          }
          if (uniqueUntracked.length > 0) {
            await git.run(['--literal-pathspecs', 'clean', '-f', '--', ...uniqueUntracked], {
              cwd: root,
              signal: runSignal
            })
          }
        } finally {
          invalidateCaches(root)
        }
      }, signal)
    },

    async commit(cwd, input, callOpts) {
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const root = repo.root
      return engine.scheduler.runWrite(async (runSignal) => {
        invalidateCaches(root)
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

        const entries = await readPorcelainStatus(git, root, runSignal)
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
          await git.run(args, { cwd: root, signal: runSignal, timeoutMs: WRITE_TIMEOUT_MS })
          invalidateCaches(root)
          return { sha: (await git.run(['rev-parse', 'HEAD'], { cwd: root, signal: runSignal })).trim() }
        }

        const entriesByPath = groupPorcelainByPath(entries)
        const commitPaths = new Set(requestedPaths)
        const untrackedToTrack: string[] = []

        // The working diff can pair a staged addition with an unstaged deletion that porcelain reports separately.
        if (entries.some(({ index, worktree }) => index === 'R' || index === 'D' || worktree === 'D')) {
          for (const { path, previousPath } of await readWorkingRenames(git, root, runSignal)) {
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
        if (requestedPaths.some((name) => name.includes('\0'))) {
          throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Invalid commit path', {
            outcome: 'response-received'
          })
        }
        const untracked = untrackedToTrack.join('\0') + '\0'
        if (untrackedToTrack.length > 0) {
          await git.run(['--literal-pathspecs', 'add', '-N', ...pathspec], {
            cwd: root,
            signal: runSignal,
            input: untracked
          })
        }

        try {
          await git.run(['--literal-pathspecs', ...args, '--only', ...pathspec], {
            cwd: root,
            signal: runSignal,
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

        invalidateCaches(root)
        return { sha: (await git.run(['rev-parse', 'HEAD'], { cwd: root, signal: runSignal })).trim() }
      }, signal)
    },

    async push(cwd, input, callOpts) {
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const root = repo.root
      await engine.scheduler.runWrite(async (runSignal) => {
        const args = ['push']
        if (input?.forceWithLease) args.push('--force-with-lease')
        let remote = input?.remote?.trim()
        const branch = input?.branch?.trim()
        const remoteBranch = input?.remoteBranch?.trim()
        if (branch) assertSafeRef(branch, 'branch')
        if (remoteBranch) assertSafeRef(remoteBranch, 'remote branch')

        if (input?.setUpstream && branch) {
          if (!remote) remote = await resolvePublishRemote(git, root, branch, runSignal)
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
        try {
          await git.run(args, { cwd: root, signal: runSignal, timeoutMs: WRITE_TIMEOUT_MS })
        } finally {
          invalidateCaches(root)
        }
      }, signal)
    },

    async pull(cwd, input, callOpts) {
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const root = repo.root
      await engine.scheduler.runWrite(async (runSignal) => {
        try {
          await git.run(['pull', input?.rebase ? '--rebase' : '--ff-only'], {
            cwd: root,
            signal: runSignal,
            timeoutMs: WRITE_TIMEOUT_MS
          })
        } finally {
          invalidateCaches(root)
        }
      }, signal)
    },

    async fetch(cwd, callOpts) {
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const root = repo.root
      await engine.scheduler.runWrite(async (runSignal) => {
        try {
          await git.run(['fetch'], { cwd: root, signal: runSignal, timeoutMs: WRITE_TIMEOUT_MS })
        } finally {
          invalidateCaches(root)
        }
      }, signal)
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
      const signal = toSignal(callOpts)
      const { repo, engine } = await requireRepoAndEngine(cwd, callOpts)
      const maxUntrackedFileBytes = opts.getMaxUntrackedFileBytes
        ? await opts.getMaxUntrackedFileBytes().catch(() => undefined)
        : undefined
      return engine.scheduler.runRead(
        REPO_PRIORITY.P0,
        async (runSignal) => {
          const captured = await shadowStore.captureWorktreeTree(
            repo,
            {
              maxFiles: input.maxFiles,
              timeoutMs: input.timeoutMs,
              ...(maxUntrackedFileBytes !== undefined ? { maxUntrackedFileBytes } : {})
            },
            runSignal
          )
          return {
            treeOid: captured.treeOid,
            headOid: captured.headOid,
            ...(captured.skippedOversizedPaths.length > 0
              ? { skippedOversizedPaths: captured.skippedOversizedPaths }
              : {})
          }
        },
        signal
      )
    }
  }
}
