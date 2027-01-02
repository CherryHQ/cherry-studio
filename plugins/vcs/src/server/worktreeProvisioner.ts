import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import * as z from 'zod'

import { PluginError } from '@cherrystudio/plugin-sdk'
import type { ServerPluginLogger } from '@cherrystudio/plugin-sdk/server'
import type {
  AgentWorkspaceProvisioner,
  WorkspaceEnvironmentProgress,
  WorkspaceEnvironmentReleaseOption,
  WorkspaceEnvironmentReleaseRisk
} from '@cherrystudio/plugin-sdk/server/agent'

import { gitWorktreeHeadMoved, gitWorktreeId, type VcsFetchSource } from '../contract'
import { type Git, GitCommandError } from './git'
import type { WorktreeProjectDefaultBase, WorktreeProjectSettings } from './projectSettings'
import { readRemoteFetchRefspecs, resolveTrackingRefForFetchSource } from './refs'
import { currentHeadRef, readRepo } from './repo'
import { DEFAULT_VCS_SETTINGS, resolveWorktreesRoot, type VcsPluginSettings } from './settings'

// Reconstruct known Git diagnostics. Remote messages, paths, ref names and commit subjects can contain secrets.
function reportGitOutput(stageKey: string, report: (progress: WorkspaceEnvironmentProgress) => void) {
  let lastPercent = -1
  let lastPhase = ''
  let lastError: string | undefined
  return (line: string) => {
    const progress =
      /^(Receiving objects|Resolving deltas|Updating files|Checking out files|Filtering content):\s*\d+% \((\d+)\/(\d+)\)/.exec(
        line
      )
    if (progress) {
      const [, phase, count, size] = progress
      const completed = Number(count)
      const total = Number(size)
      if (!Number.isSafeInteger(total) || total < 1 || completed > total) return
      const percent = Math.floor((100 * completed) / total)
      if (lastPhase === phase && lastPercent === percent) return
      lastPercent = percent
      lastPhase = phase
      report({ stageKey, completed, total, logLine: `${phase}: ${percent}% (${completed}/${total})` })
      return
    }
    const head = /^HEAD is now at ([0-9a-f]{7,64})\b/.exec(line)
    if (head) report({ stageKey, logLine: `HEAD is now at ${head[1]}` })
    else if (line.startsWith('Preparing worktree')) report({ stageKey, logLine: 'Preparing worktree' })
    else if (/^(fatal|error):/.test(line)) {
      const reason =
        /No space left on device|Permission denied|Authentication failed|Could not resolve host|Connection timed out|not a git repository|already checked out|smudge filter lfs failed/i.exec(
          line
        )
      const logLine = reason
        ? `Git: ${reason[0]}`
        : /external filter |smudge filter /i.test(line)
          ? 'Git: checkout filter failed'
          : 'Git: command failed'
      if (lastError === logLine) return
      lastError = logLine
      report({ stageKey, logLine })
    }
  }
}

async function reportSubmodules(
  git: Git,
  cwd: string,
  signal: AbortSignal,
  report: (progress: WorkspaceEnvironmentProgress) => void
) {
  const manifest = await lstat(path.join(cwd, '.gitmodules')).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined
    return null
  })
  if (manifest === undefined) return
  const stageKey = 'worktree.progress.submodules'
  report({ stageKey, logLine: 'git submodule status --recursive' })
  try {
    if (!manifest?.isFile()) throw new Error('Invalid submodule manifest')
    const status = await git.run(['submodule', 'status', '--recursive'], {
      cwd,
      signal,
      timeoutMs: 15000,
      skipHooks: true
    })
    const entries = status.split('\n').filter(Boolean)
    const count = (prefix: string) => entries.filter((line) => line.startsWith(prefix)).length
    report({
      stageKey,
      warningKey: entries.some((line) => line[0] !== ' ') ? 'worktree.progress.submodules_warning' : undefined,
      logLine: `Submodules: ${entries.length}, uninitialized: ${count('-')}, mismatched: ${count('+')}, conflicts: ${count('U')}`
    })
  } catch (error) {
    if (signal.aborted) throw error
    report({
      stageKey,
      warningKey: 'worktree.progress.submodules_warning',
      logLine: 'git submodule status: inspection failed'
    })
  }
}

export const BRANCH_SOURCE_REMOTE_CONFIG_KEY = 'cherrySourceRemote'
export const BRANCH_SOURCE_REF_CONFIG_KEY = 'cherrySourceRef'
export const BRANCH_BASE_REF_CONFIG_KEY = 'cherryBaseRef'

const OptionsSchema = z.object({
  branch: z.string().trim().max(512).optional(),
  baseRef: z.string().trim().max(1024).optional(),
  fetchRemote: z.string().trim().max(100).optional(),
  fetchRef: z.string().trim().max(200).optional(),
  preferRemote: z.boolean().optional(),
  expectedCommitOid: z
    .string()
    .trim()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
    .optional(),
  allowBranchFallback: z.boolean().optional()
})

const StateSchema = z.object({
  repoRoot: z.string(),
  commonDir: z.string(),
  branch: z.string(),
  baseRef: z.string(),
  branchCreatedByCherry: z.boolean(),
  createdBranchOid: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
    .optional(),
  fetchRemote: z.string().optional(),
  fetchRef: z.string().optional(),
  recordedBaseRef: z.string().optional(),
  managedRoot: z.string().optional()
})

export type WorktreeOptions = z.infer<typeof OptionsSchema>
export type WorktreeState = z.infer<typeof StateSchema>

/** Reads generic Git fetch provenance recorded for a provisioned branch, or `null` when unset. */
export async function readBranchFetchSource(
  git: Git,
  cwd: string,
  branch: string,
  signal?: AbortSignal
): Promise<VcsFetchSource | null> {
  if (!branch || hasControlOrWhitespace(branch) || branch.startsWith('-')) return null
  const readKey = (key: string) =>
    git
      .run(['config', '--local', '--get', '--', `branch.${branch}.${key}`], { cwd, signal })
      .then((out) => out.trim() || null)
      .catch((error: unknown) => {
        if (error instanceof GitCommandError && error.exitCode !== null) return null
        throw error
      })
  const [remote, ref] = await Promise.all([
    readKey(BRANCH_SOURCE_REMOTE_CONFIG_KEY),
    readKey(BRANCH_SOURCE_REF_CONFIG_KEY)
  ])
  return remote && ref ? { remote, ref } : null
}

function isBranchOrRemoteTrackingRef(ref: string | null | undefined): ref is string {
  return Boolean(
    ref && !hasControlOrWhitespace(ref) && (ref.startsWith('refs/heads/') || ref.startsWith('refs/remotes/'))
  )
}

async function resolveRecordedWorktreeBaseRef(
  git: Git,
  cwd: string,
  opts: {
    readonly branch: string
    readonly baseRef: string
    readonly fetchRemote?: string
    readonly fetchRef?: string
  },
  signal?: AbortSignal
): Promise<string | undefined> {
  if (opts.fetchRemote && opts.fetchRef) {
    // Only branch fetches (not `refs/pull/*/head` review checkouts) define a comparison base.
    if (!opts.fetchRef.startsWith('refs/heads/')) return undefined
    const refspecs = await readRemoteFetchRefspecs(git, cwd, signal)
    const trackingRef = resolveTrackingRefForFetchSource(opts.fetchRemote, opts.fetchRef, refspecs)
    return isBranchOrRemoteTrackingRef(trackingRef) ? trackingRef : undefined
  }

  if (!opts.baseRef || opts.baseRef.startsWith('-') || hasControlOrWhitespace(opts.baseRef)) return undefined
  const fullRef = await git
    .run(['rev-parse', '--symbolic-full-name', opts.baseRef], { cwd, signal })
    .then((out) => out.trim() || null)
    .catch(() => null)
  if (!isBranchOrRemoteTrackingRef(fullRef) || fullRef === `refs/heads/${opts.branch}`) return undefined
  return fullRef
}

/** Reads the branch-scoped comparison base recorded when provisioning a worktree, or `null` when unset. */
export async function readBranchBaseRef(
  git: Git,
  cwd: string,
  branch: string,
  signal?: AbortSignal
): Promise<string | null> {
  if (!branch || hasControlOrWhitespace(branch) || branch.startsWith('-')) return null
  const recorded = await git
    .run(['config', '--local', '--get', '--', `branch.${branch}.${BRANCH_BASE_REF_CONFIG_KEY}`], { cwd, signal })
    .then((out) => out.trim() || null)
    .catch((error: unknown) => {
      if (error instanceof GitCommandError && error.exitCode !== null) return null
      throw error
    })
  if (isBranchOrRemoteTrackingRef(recorded)) return recorded

  // Backwards-compatible fallback for remote-fetched worktrees created before `cherryBaseRef`.
  const fetchSource = await readBranchFetchSource(git, cwd, branch, signal)
  if (!fetchSource || !fetchSource.ref.startsWith('refs/heads/')) return null
  const refspecs = await readRemoteFetchRefspecs(git, cwd, signal)
  const trackingRef = resolveTrackingRefForFetchSource(fetchSource.remote, fetchSource.ref, refspecs)
  return isBranchOrRemoteTrackingRef(trackingRef) ? trackingRef : null
}

// Rollback owns only the metadata written while creating this branch.
async function clearFetchSource(state: WorktreeState, run: (args: readonly string[]) => Promise<string>) {
  const entries: Array<readonly [string, string]> = []
  if (state.fetchRemote && state.fetchRef) {
    entries.push([BRANCH_SOURCE_REMOTE_CONFIG_KEY, state.fetchRemote], [BRANCH_SOURCE_REF_CONFIG_KEY, state.fetchRef])
  }
  if (state.recordedBaseRef) {
    entries.push([BRANCH_BASE_REF_CONFIG_KEY, state.recordedBaseRef])
  }
  for (const [key, value] of entries) {
    await run(['config', '--local', '--fixed-value', '--unset', `branch.${state.branch}.${key}`, value]).catch(() => {})
  }
}

const DELETE_BRANCH_OPTION = 'deleteBranch'
const FORCE_GIT_TIMEOUT_MS = 15_000

export interface RemoteStartSource {
  readonly remote: string
  readonly ref: string
}

export interface ResolvedWorktreeDefaultBase {
  readonly baseRef?: string
  readonly remote: RemoteStartSource | null
  readonly preferRemote: boolean
}

function stripLocalRef(ref: string | null): string | null {
  if (!ref) return null
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}

async function listOrderedRemotes(git: Git, cwd: string, signal?: AbortSignal): Promise<string[]> {
  const remotes: string[] = await git
    .run(['remote'], { cwd, signal })
    .then((out) =>
      out
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean)
    )
    .catch((): string[] => [])
  return remotes.includes('origin') ? ['origin', ...remotes.filter((name) => name !== 'origin')] : remotes
}

async function resolveDefaultRemoteBranch(
  git: Git,
  cwd: string,
  signal?: AbortSignal
): Promise<(RemoteStartSource & { readonly branch: string }) | null> {
  const ordered = await listOrderedRemotes(git, cwd, signal)
  for (const remote of ordered) {
    const target = await git
      .run(['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`], { cwd, signal })
      .then((out) => out.trim())
      .catch(() => '')
    const prefix = `refs/remotes/${remote}/`
    if (target.startsWith(prefix) && target.length > prefix.length) {
      const branch = target.slice(prefix.length)
      return { remote, branch, ref: `refs/heads/${branch}` }
    }
    for (const candidate of ['main', 'master']) {
      if (
        await git.succeeds(['show-ref', '--verify', '--quiet', `refs/remotes/${remote}/${candidate}`], {
          cwd,
          signal
        })
      ) {
        return { remote, branch: candidate, ref: `refs/heads/${candidate}` }
      }
    }
  }
  return null
}

async function resolveCurrentBranchUpstream(
  git: Git,
  cwd: string,
  signal?: AbortSignal
): Promise<RemoteStartSource | null> {
  const branch = stripLocalRef(await currentHeadRef(git, cwd, signal))
  if (!branch) return null
  const [remote, merge] = await Promise.all([
    git
      .run(['config', '--get', `branch.${branch}.remote`], { cwd, signal })
      .then((out) => out.trim())
      .catch(() => ''),
    git
      .run(['config', '--get', `branch.${branch}.merge`], { cwd, signal })
      .then((out) => out.trim())
      .catch(() => '')
  ])
  if (remote && remote !== '.' && merge.startsWith('refs/heads/')) return { remote, ref: merge }
  return null
}

/** Resolves the remote branch a new worktree session should fetch when starting from remote (default branch first). */
export async function resolveRemoteStartSource(
  git: Git,
  cwd: string,
  signal?: AbortSignal
): Promise<RemoteStartSource | null> {
  const defaultRemote = await resolveDefaultRemoteBranch(git, cwd, signal)
  if (defaultRemote) return { remote: defaultRemote.remote, ref: defaultRemote.ref }
  return resolveCurrentBranchUpstream(git, cwd, signal)
}

/** Resolves the repository default local branch (`origin/HEAD` -> `main` -> `master`), falling back to `HEAD`. */
export async function resolveDefaultLocalBaseRef(git: Git, cwd: string, signal?: AbortSignal): Promise<string | null> {
  const defaultRemote = await resolveDefaultRemoteBranch(git, cwd, signal)
  if (defaultRemote) {
    const localRef = `refs/heads/${defaultRemote.branch}`
    if (await git.succeeds(['show-ref', '--verify', '--quiet', localRef], { cwd, signal })) {
      return localRef
    }
  }
  for (const candidate of ['main', 'master']) {
    const localRef = `refs/heads/${candidate}`
    if (await git.succeeds(['show-ref', '--verify', '--quiet', localRef], { cwd, signal })) {
      return localRef
    }
  }
  return currentHeadRef(git, cwd, signal)
}

function isMissingRemoteRefError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /couldn't find remote ref/i.test(message)
}

/** Resolves the effective default worktree base, honoring a valid project-saved base before repo defaults. */
export async function resolveWorktreeDefaultBase(
  git: Git,
  cwd: string,
  opts: { readonly startFromRemote: boolean; readonly saved?: WorktreeProjectDefaultBase },
  signal?: AbortSignal
): Promise<ResolvedWorktreeDefaultBase> {
  const saved = opts.saved
  const preferRemote = saved?.preferRemote ?? opts.startFromRemote
  const refspecs = await readRemoteFetchRefspecs(git, cwd, signal)

  if (saved && (saved.baseRef || (saved.fetchRemote && saved.fetchRef))) {
    const refExists = (ref: string) => git.succeeds(['show-ref', '--verify', '--quiet', ref], { cwd, signal })
    const savedBaseValid = saved.baseRef ? await refExists(saved.baseRef) : false
    const trackingRef =
      saved.fetchRemote && saved.fetchRef
        ? ((saved.baseRef?.startsWith('refs/remotes/') ? saved.baseRef : null) ??
          resolveTrackingRefForFetchSource(saved.fetchRemote, saved.fetchRef, refspecs))
        : null
    const savedRemoteValid = Boolean(
      saved.fetchRemote &&
      saved.fetchRef &&
      (trackingRef
        ? await refExists(trackingRef)
        : await git.succeeds(['remote', 'get-url', '--', saved.fetchRemote], { cwd, signal }))
    )

    const wantsSavedRemote = Boolean(saved.fetchRemote && saved.fetchRef && saved.preferRemote !== false)
    if (wantsSavedRemote && !savedRemoteValid) {
      // Saved remote upstream was deleted/pruned; fall through to repo default instead of silently restoring a stale local branch.
    } else if (savedBaseValid && saved.baseRef) {
      const remote =
        wantsSavedRemote && savedRemoteValid && saved.fetchRemote && saved.fetchRef
          ? { remote: saved.fetchRemote, ref: saved.fetchRef }
          : null
      return { baseRef: saved.baseRef, remote, preferRemote }
    } else if (!saved.baseRef && savedRemoteValid && saved.fetchRemote && saved.fetchRef) {
      const localMatch = saved.fetchRef.startsWith('refs/heads/') && (await refExists(saved.fetchRef))
      return {
        baseRef: localMatch ? saved.fetchRef : (trackingRef ?? undefined),
        remote: { remote: saved.fetchRemote, ref: saved.fetchRef },
        preferRemote: true
      }
    }
  }

  if (preferRemote) {
    const remote = await resolveRemoteStartSource(git, cwd, signal)
    if (remote) {
      const trackingRef = resolveTrackingRefForFetchSource(remote.remote, remote.ref, refspecs)
      const localMatch =
        remote.ref.startsWith('refs/heads/') &&
        (await git.succeeds(['show-ref', '--verify', '--quiet', remote.ref], { cwd, signal }))
      return {
        baseRef: localMatch ? remote.ref : (trackingRef ?? undefined),
        remote,
        preferRemote: true
      }
    }
  }

  const localDefault = await resolveDefaultLocalBaseRef(git, cwd, signal)
  return {
    baseRef: localDefault ?? undefined,
    remote: null,
    preferRemote
  }
}

function hasExplicitBaseOptions(options: WorktreeOptions): boolean {
  return Boolean(options.baseRef || options.fetchRemote || options.fetchRef || options.preferRemote !== undefined)
}

function toProjectDefaultBase(options: WorktreeOptions): WorktreeProjectDefaultBase {
  return {
    ...(options.baseRef ? { baseRef: options.baseRef } : {}),
    ...(options.fetchRemote && options.fetchRef
      ? { fetchRemote: options.fetchRemote, fetchRef: options.fetchRef }
      : {}),
    ...(options.preferRemote !== undefined ? { preferRemote: options.preferRemote } : {})
  }
}

/**
 * Isolated Git worktree for one Agent Session: a new (or existing, not
 * checked-out) branch under the configured worktree storage root, removed
 * through `git worktree remove` once the host releases it.
 */
export function createWorktreeProvisioner(deps: {
  readonly git: Git
  readonly worktreesRoot: string
  readonly legacyWorktreesRoot?: string
  readonly logger: ServerPluginLogger
  readonly getSettings?: () => Promise<VcsPluginSettings>
  readonly readProjectMode?: (workspaceId: string) => Promise<'current' | 'worktree'>
  readonly writeProjectMode?: (workspaceId: string, mode: 'current' | 'worktree') => Promise<'current' | 'worktree'>
  readonly readProjectSettings?: (workspaceId: string) => Promise<WorktreeProjectSettings>
  readonly writeProjectDefaultBase?: (
    workspaceId: string,
    defaultBase: WorktreeProjectDefaultBase | undefined
  ) => Promise<WorktreeProjectDefaultBase | undefined>
}): AgentWorkspaceProvisioner<WorktreeOptions, WorktreeState> {
  const {
    git,
    worktreesRoot,
    legacyWorktreesRoot,
    logger,
    getSettings,
    readProjectMode,
    writeProjectMode,
    readProjectSettings,
    writeProjectDefaultBase
  } = deps
  const loadSettings = () => (getSettings ? getSettings() : Promise.resolve(DEFAULT_VCS_SETTINGS))

  return {
    id: gitWorktreeId,
    labelKey: 'worktree.label',
    optionsSchema: OptionsSchema,
    stateSchema: StateSchema,

    async isApplicable({ parentPath }, { signal }) {
      const repo = await readRepo(git, parentPath, signal)
      return repo !== null && (await git.succeeds(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: repo.root }))
    },

    async getSessionDefault({ workspaceId, parentPath }, { signal }) {
      const projectSettings = readProjectSettings
        ? await readProjectSettings(workspaceId)
        : readProjectMode
          ? { mode: await readProjectMode(workspaceId) }
          : null
      if (!projectSettings || projectSettings.mode !== 'worktree') return null
      const [settings, repo] = await Promise.all([loadSettings(), readRepo(git, parentPath, signal)])
      if (!repo) return {}
      const resolved = await resolveWorktreeDefaultBase(
        git,
        repo.root,
        { startFromRemote: settings.worktreeStartFromRemote, saved: projectSettings.defaultBase },
        signal
      ).catch(() => null)
      if (!resolved) return {}
      const options: WorktreeOptions = {
        ...(resolved.baseRef ? { baseRef: resolved.baseRef } : {}),
        ...(resolved.remote ? { fetchRemote: resolved.remote.remote, fetchRef: resolved.remote.ref } : {}),
        ...(projectSettings.defaultBase?.preferRemote !== undefined || resolved.preferRemote
          ? { preferRemote: resolved.preferRemote }
          : {})
      }
      return options
    },

    async setSessionDefault({ workspaceId, options }) {
      if (writeProjectMode) {
        await writeProjectMode(workspaceId, options === null ? 'current' : 'worktree')
      }
      if (options !== null && writeProjectDefaultBase && hasExplicitBaseOptions(options)) {
        await writeProjectDefaultBase(workspaceId, toProjectDefaultBase(options))
      }
    },

    async provision({ workspaceId, parentPath, options, source, onProgress }, { signal }) {
      onProgress({ stageKey: 'worktree.progress.preparing' })
      const repo = await readRepo(git, parentPath, signal)
      if (!repo) throw new Error(`Not a Git repository: ${parentPath}`)
      const cwd = repo.root
      const settings = await loadSettings()
      if (settings.worktreeRootDir && isFilesystemRootPath(settings.worktreeRootDir)) {
        throw new Error(`Refusing to store worktrees at filesystem root: ${settings.worktreeRootDir}`)
      }
      const activeWorktreesRoot = resolveWorktreesRoot(worktreesRoot, settings.worktreeRootDir)
      if (!(await isSafeManagedRoot(activeWorktreesRoot))) {
        throw new Error(`Refusing to store worktrees at filesystem root: ${activeWorktreesRoot}`)
      }
      await mkdir(activeWorktreesRoot, { recursive: true })
      const canonicalWorktreesRoot = await canonicalizePath(activeWorktreesRoot)
      if (!(await isSafeManagedRoot(canonicalWorktreesRoot))) {
        throw new Error(`Refusing to store worktrees at filesystem root: ${canonicalWorktreesRoot}`)
      }

      const sourceDirectory = source?.workingDirectory ?? cwd
      let baseRef: string
      let resolvedDefaultBaseRef: string | undefined
      let fetchRemoteUsed = options.fetchRemote
      let fetchRefUsed = options.fetchRef
      let tempFetchRef: string | null = null
      const savedDefaultBase =
        !source && workspaceId && readProjectSettings
          ? (await readProjectSettings(workspaceId).catch(() => undefined))?.defaultBase
          : undefined
      try {
        if (!fetchRefUsed && !options.baseRef && !source) {
          if (savedDefaultBase) {
            const resolved = await resolveWorktreeDefaultBase(
              git,
              sourceDirectory,
              { startFromRemote: settings.worktreeStartFromRemote, saved: savedDefaultBase },
              signal
            )
            if (resolved.remote) {
              fetchRemoteUsed = resolved.remote.remote
              fetchRefUsed = resolved.remote.ref
            } else if (resolved.baseRef) {
              resolvedDefaultBaseRef = resolved.baseRef
            }
          } else if (settings.worktreeStartFromRemote) {
            const remoteStart = await resolveRemoteStartSource(git, sourceDirectory, signal)
            if (remoteStart) {
              fetchRemoteUsed = remoteStart.remote
              fetchRefUsed = remoteStart.ref
            }
          }
        }
        const fetchFromRemote = async (remote: string, ref: string) => {
          assertSafeFetchArg(remote, 'fetchRemote')
          assertSafeFetchArg(ref, 'fetchRef')
          fetchRemoteUsed = remote
          fetchRefUsed = ref
          // Fetch into a per-operation temp ref so concurrent fetches cannot overwrite FETCH_HEAD.
          tempFetchRef = `refs/cherry/fetch/${randomBytes(12).toString('hex')}`
          onProgress({ stageKey: 'worktree.progress.fetching', logLine: 'git fetch --no-tags --progress' })
          await git.run(['fetch', '--no-tags', '--progress', remote, `+${ref}:${tempFetchRef}`], {
            cwd,
            signal,
            onOutputLine: reportGitOutput('worktree.progress.fetching', onProgress),
            timeoutMs: 120_000
          })
          return (
            await git.run(['rev-parse', '--verify', '--quiet', `${tempFetchRef}^{commit}`], { cwd, signal })
          ).trim()
        }
        if (fetchRefUsed) {
          const remote = fetchRemoteUsed || 'origin'
          try {
            baseRef = await fetchFromRemote(remote, fetchRefUsed)
          } catch (error) {
            const matchesSavedRemote =
              !source &&
              Boolean(savedDefaultBase?.fetchRemote && savedDefaultBase.fetchRef) &&
              savedDefaultBase?.fetchRemote === remote &&
              savedDefaultBase?.fetchRef === fetchRefUsed
            if (!matchesSavedRemote || !isMissingRemoteRefError(error)) {
              throw error
            }
            // Stale unpruned tracking ref for a deleted remembered upstream: clear saved ref and fall back to repo default.
            if (workspaceId && writeProjectDefaultBase) {
              await writeProjectDefaultBase(workspaceId, { preferRemote: true }).catch(() => undefined)
            }
            const fallbackRemote = await resolveRemoteStartSource(git, sourceDirectory, signal)
            if (fallbackRemote && (fallbackRemote.remote !== remote || fallbackRemote.ref !== fetchRefUsed)) {
              baseRef = await fetchFromRemote(fallbackRemote.remote, fallbackRemote.ref)
            } else {
              fetchRemoteUsed = undefined
              fetchRefUsed = undefined
              baseRef =
                (await resolveDefaultLocalBaseRef(git, sourceDirectory, signal)) ||
                (await currentHeadRef(git, sourceDirectory, signal)) ||
                (await git.run(['rev-parse', 'HEAD'], { cwd: sourceDirectory, signal })).trim()
            }
          }
        } else {
          baseRef =
            options.baseRef ||
            resolvedDefaultBaseRef ||
            (await currentHeadRef(git, sourceDirectory, signal)) ||
            (await git.run(['rev-parse', 'HEAD'], { cwd: sourceDirectory, signal })).trim()
        }
        const baseCommitOid = (
          await git.run(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], { cwd, signal }).catch(() => '')
        ).trim()
        if (!baseCommitOid) {
          throw new Error(`Base ref does not name a commit: ${baseRef}`)
        }
        if (options.expectedCommitOid && baseCommitOid.toLowerCase() !== options.expectedCommitOid.toLowerCase()) {
          throw new PluginError(
            gitWorktreeHeadMoved,
            `Fetched ref "${fetchRefUsed ?? baseRef}" resolved to ${baseCommitOid}, expected ${options.expectedCommitOid}`,
            { outcome: 'response-received' }
          )
        }
        const { branch, created } = await chooseBranch(
          git,
          cwd,
          options.branch,
          settings.worktreeBranchPrefix,
          signal,
          {
            forceNew: Boolean(fetchRefUsed),
            allowFallback: Boolean(fetchRefUsed) || Boolean(options.allowBranchFallback)
          }
        )

        const bucketDir = path.join(canonicalWorktreesRoot, repoBucket(repo.root, repo.commonDir))
        const worktreePath = path.join(bucketDir, `${slug(branch, 'branch', 40)}-${randomBytes(4).toString('hex')}`)
        const assertSafeProvisionDestination = async () => {
          if (await isSymlink(bucketDir)) {
            throw new Error(`Refusing to use symlinked worktree bucket outside ${canonicalWorktreesRoot}: ${bucketDir}`)
          }
          if (
            !(await isInside(canonicalWorktreesRoot, bucketDir)) ||
            !(await isInside(canonicalWorktreesRoot, worktreePath))
          ) {
            throw new Error(`Refusing to create worktree outside ${canonicalWorktreesRoot}: ${worktreePath}`)
          }
        }

        const recordedBaseRef = created
          ? await resolveRecordedWorktreeBaseRef(
              git,
              cwd,
              {
                branch,
                baseRef,
                fetchRemote: fetchRemoteUsed,
                fetchRef: fetchRefUsed
              },
              signal
            )
          : undefined

        const state: WorktreeState = {
          repoRoot: repo.root,
          commonDir: repo.commonDir,
          branch,
          baseRef,
          branchCreatedByCherry: false,
          ...(fetchRemoteUsed && fetchRefUsed ? { fetchRemote: fetchRemoteUsed, fetchRef: fetchRefUsed } : {}),
          ...(recordedBaseRef ? { recordedBaseRef } : {}),
          managedRoot: canonicalWorktreesRoot
        }
        try {
          await assertSafeProvisionDestination()
          await mkdir(bucketDir, { recursive: true })
          await assertSafeProvisionDestination()
          const journal = await source?.prepareDirectory(worktreePath, state)
          if (created) {
            // Zero old-oid fails atomically if another process creates `branch` first.
            await git.run(['update-ref', `refs/heads/${branch}`, baseCommitOid, '0'.repeat(baseCommitOid.length)], {
              cwd,
              signal,
              timeoutMs: 30_000
            })
            state.branchCreatedByCherry = true
            state.createdBranchOid = baseCommitOid
            await journal?.checkpoint(state)
          }
          onProgress({ stageKey: 'worktree.progress.creating', logLine: 'git worktree add' })
          await git.run(['worktree', 'add', worktreePath, branch], {
            skipHooks: true,
            cwd,
            signal,
            timeoutMs: 120_000,
            onOutputLine: reportGitOutput('worktree.progress.creating', onProgress)
          })
          if (created) {
            const [checkedOutOid, checkedOutRef] = await Promise.all([
              git.run(['rev-parse', '--verify', 'HEAD'], { cwd: worktreePath, signal }).then((out) => out.trim()),
              currentHeadRef(git, worktreePath, signal)
            ])
            if (checkedOutOid !== baseCommitOid || checkedOutRef !== `refs/heads/${branch}`) {
              throw new Error(
                `Branch "${branch}" changed concurrently during worktree creation (expected ${baseCommitOid}, got ${checkedOutOid})`
              )
            }
            if (fetchRemoteUsed && fetchRefUsed) {
              await git.run(
                ['config', '--local', '--', `branch.${branch}.${BRANCH_SOURCE_REMOTE_CONFIG_KEY}`, fetchRemoteUsed],
                { cwd, signal, timeoutMs: 30_000 }
              )
              await git.run(
                ['config', '--local', '--', `branch.${branch}.${BRANCH_SOURCE_REF_CONFIG_KEY}`, fetchRefUsed],
                { cwd, signal, timeoutMs: 30_000 }
              )
            }
            if (recordedBaseRef) {
              await git.run(
                ['config', '--local', '--', `branch.${branch}.${BRANCH_BASE_REF_CONFIG_KEY}`, recordedBaseRef],
                { cwd, signal, timeoutMs: 30_000 }
              )
            }
          }
          await reportSubmodules(git, worktreePath, signal, onProgress)
        } catch (error) {
          // Fork cleanup belongs to the host, which can prove ownership even after a restart.
          if (source) throw error
          if ((await isInside(canonicalWorktreesRoot, worktreePath)) && !(await isSymlink(bucketDir))) {
            await git.run(['worktree', 'remove', '--force', worktreePath], { cwd, timeoutMs: 30_000 }).catch(() => {})
            await rm(worktreePath, { recursive: true, force: true }).catch(() => {})
          }
          await removeRegisteredWorktreeAdminDir(repo.commonDir, worktreePath).catch(() => {})
          if (state.branchCreatedByCherry) {
            const checkedOut = parseCheckedOutBranches(
              await git.run(['worktree', 'list', '--porcelain'], { cwd, timeoutMs: 30_000 }).catch(() => '')
            )
            if (!checkedOut.has(branch)) {
              await git
                .run(['update-ref', '--no-deref', '-d', `refs/heads/${branch}`, baseCommitOid], {
                  cwd,
                  timeoutMs: 30_000
                })
                .then(() => clearFetchSource(state, (args) => git.run(args, { cwd, timeoutMs: 30_000 })))
                .catch(() => {})
            }
          }
          throw error
        }

        const canonicalWorktreePath = await realpath(worktreePath).catch(() => worktreePath)
        return {
          path: canonicalWorktreePath,
          name: branch,
          state
        }
      } finally {
        if (tempFetchRef) {
          await git.run(['update-ref', '-d', tempFetchRef], { cwd, timeoutMs: 30_000 }).catch(() => {})
        }
      }
    },

    async rollback({ path: worktreePath, state, directoryMissing }) {
      await assertInsideManagedRoot(worktreePath, state)
      if (directoryMissing) {
        await removeRegisteredWorktreeAdminDir(state.commonDir, worktreePath, state.branch)
      } else {
        await runInRepo(state, ['worktree', 'remove', '--force', worktreePath]).catch(async (error: unknown) => {
          logger.warn('git worktree remove failed during rollback; deleting the directory', {
            worktreePath,
            error
          })
          await rm(worktreePath, { recursive: true, force: true })
          await removeRegisteredWorktreeAdminDir(state.commonDir, worktreePath)
        })
      }
      // A deferred rollback cannot assume the branch still points at the commit we created.
      if (state.branchCreatedByCherry && state.createdBranchOid) {
        const checkedOut = parseCheckedOutBranches(await runInRepo(state, ['worktree', 'list', '--porcelain']))
        if (checkedOut.has(state.branch)) return
        const ref = `refs/heads/${state.branch}`
        try {
          await runInRepo(state, ['update-ref', '--no-deref', '-d', ref, state.createdBranchOid])
          await clearFetchSource(state, (args) => runInRepo(state, args))
        } catch (error) {
          // Only a missing or advanced branch completes rollback. A lock failure must keep the journal retryable.
          const refs = await runInRepo(state, ['for-each-ref', '--format=%(refname) %(objectname)', ref])
          if (refs.split(/\r?\n/).includes(`${ref} ${state.createdBranchOid}`)) throw error
        }
      }
    },

    async inspectRelease({ path: worktreePath, state }, { signal }) {
      const risks: WorkspaceEnvironmentReleaseRisk[] = []
      let branchIsSafe = false
      const settings = await loadSettings()

      let isLocked = false
      let adminCheckFailed = false
      try {
        const registeredAdmins = await findRegisteredWorktreeAdminDirs(state.commonDir, [worktreePath])
        isLocked = registeredAdmins.some((entry) => entry.isLocked)
      } catch (error) {
        if (signal.aborted) throw error
        adminCheckFailed = true
      }
      if (isLocked) risks.push({ messageKey: 'worktree.risk.locked' })

      const pathState = await inspectPathState(worktreePath)
      if (pathState === 'inaccessible' || adminCheckFailed) {
        risks.push({ messageKey: 'worktree.risk.inaccessible' })
      } else if (pathState === 'directory') {
        const runWorktreeGit = (args: readonly string[]) => git.run(args, { cwd: worktreePath, signal })
        const runWorktreeGitSucceeds = (args: readonly string[]) => git.succeeds(args, { cwd: worktreePath, signal })
        const [{ changed }, submodules, retainedBaseRef, headRef] = await Promise.all([
          runWorktreeGit(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']).then(
            parseStatus
          ),
          inspectSubmodules(git, worktreePath, signal),
          resolveRetainedBranchOrRemoteRef(runWorktreeGit, runWorktreeGitSucceeds, state.baseRef, state.branch),
          currentHeadRef(git, worktreePath, signal)
        ])
        if (changed > 0) risks.push({ messageKey: 'worktree.risk.uncommitted', params: { count: changed } })
        if (submodules.count > 0) {
          risks.push({ messageKey: 'worktree.risk.submodules', params: { count: submodules.count } })
        } else if (submodules.inspectionFailed) {
          risks.push({ messageKey: 'worktree.risk.submodules_unknown' })
        }
        const tipsToCheck: UnpushedTip[] = [{ tipRef: 'HEAD', upstreamRef: '@{upstream}' }]
        const stateBranchRef = `refs/heads/${state.branch}`
        if (
          state.branchCreatedByCherry &&
          headRef !== stateBranchRef &&
          (await runWorktreeGitSucceeds(['show-ref', '--verify', '--quiet', stateBranchRef]))
        ) {
          tipsToCheck.push({ tipRef: stateBranchRef, upstreamRef: `${state.branch}@{upstream}` })
        }
        const unpushed = await findUnpushedCount(
          runWorktreeGit,
          runWorktreeGitSucceeds,
          tipsToCheck,
          retainedBaseRef,
          state.branch
        )
        if (unpushed > 0) risks.push({ messageKey: 'worktree.risk.unpushed', params: { count: unpushed } })
        branchIsSafe = risks.length === 0
      } else if (state.branchCreatedByCherry) {
        const repoTarget = await resolveRepoRunTarget(state, signal)
        if (repoTarget) {
          const runRepoGit = (args: readonly string[]) => runInRepoTarget(state, repoTarget, args, signal)
          const runRepoGitSucceeds = (args: readonly string[]) =>
            runInRepoTargetSucceeds(state, repoTarget, args, signal)
          const stateBranchRef = `refs/heads/${state.branch}`
          if (await runRepoGitSucceeds(['show-ref', '--verify', '--quiet', stateBranchRef])) {
            const retainedBaseRef = await resolveRetainedBranchOrRemoteRef(
              runRepoGit,
              runRepoGitSucceeds,
              state.baseRef,
              state.branch
            )
            const unpushed = await findUnpushedCount(
              runRepoGit,
              runRepoGitSucceeds,
              [{ tipRef: stateBranchRef, upstreamRef: `${state.branch}@{upstream}` }],
              retainedBaseRef,
              state.branch
            )
            if (unpushed > 0) risks.push({ messageKey: 'worktree.risk.unpushed', params: { count: unpushed } })
          }
        }
      }
      const defaultChecked =
        settings.worktreeDeleteBranchDefault === 'always'
          ? true
          : settings.worktreeDeleteBranchDefault === 'never'
            ? false
            : branchIsSafe
      const options: WorkspaceEnvironmentReleaseOption[] = state.branchCreatedByCherry
        ? [{ id: DELETE_BRANCH_OPTION, labelKey: 'worktree.release.delete_branch', defaultChecked }]
        : []
      return { risks, options }
    },

    async release({ path: worktreePath, state, force, options }, { signal }) {
      await assertInsideManagedRoot(worktreePath, state)
      const pathState = await inspectPathState(worktreePath)
      let cachedRepoTarget: 'repoRoot' | 'commonDir' | null | undefined
      const resolveTarget = async () => {
        if (cachedRepoTarget !== undefined) return cachedRepoTarget
        cachedRepoTarget = await resolveRepoRunTarget(state, signal, force ? FORCE_GIT_TIMEOUT_MS : 120_000)
        return cachedRepoTarget
      }

      if (pathState === 'inaccessible') {
        throw new Error(`Worktree path is inaccessible; refusing to prune registration: ${worktreePath}`)
      } else if (pathState === 'directory') {
        if (force) {
          try {
            const target = await resolveTarget()
            if (!target) throw new Error(`Shared Git directory not found: ${state.commonDir}`)
            await runInRepoTarget(
              state,
              target,
              ['worktree', 'remove', '--force', '--force', worktreePath],
              signal,
              FORCE_GIT_TIMEOUT_MS
            )
          } catch (error) {
            if (signal.aborted) throw error
            const verifiedWorktree = await isOwnedRegisteredWorktree(worktreePath, state.commonDir)
            if (!verifiedWorktree) {
              logger.warn('Refusing direct fallback removal because directory is not the registered worktree', {
                worktreePath,
                error
              })
              throw error
            }
            logger.warn('git worktree remove --force failed; falling back to direct removal', {
              worktreePath,
              error
            })
            await rm(worktreePath, { recursive: true, force: true })
            await removeRegisteredWorktreeAdminDir(state.commonDir, worktreePath, undefined, { force: true }).catch(
              (adminError: unknown) => {
                logger.warn('Failed to remove worktree admin dir during forced fallback', {
                  worktreePath,
                  error: adminError
                })
              }
            )
          }
        } else {
          const target = await resolveTarget()
          if (!target) throw new Error(`Shared Git directory not found: ${state.commonDir}`)
          await runInRepoTarget(state, target, ['worktree', 'remove', worktreePath], signal)
        }
      } else {
        if (force) {
          await removeRegisteredWorktreeAdminDir(state.commonDir, worktreePath, undefined, { force: true }).catch(
            (error: unknown) => {
              logger.warn('Failed to remove worktree admin dir during forced release', { worktreePath, error })
            }
          )
        } else {
          await removeRegisteredWorktreeAdminDir(state.commonDir, worktreePath)
        }
      }
      if (await isDirectory(worktreePath)) {
        throw new Error(`Worktree directory still exists after release: ${worktreePath}`)
      }
      const explicitDeleteBranch = options[DELETE_BRANCH_OPTION]
      let branchDeletionMode: 'none' | 'safe-only' | 'force' = 'none'
      if (state.branchCreatedByCherry) {
        if (explicitDeleteBranch !== undefined) {
          branchDeletionMode = explicitDeleteBranch ? (force ? 'force' : 'safe-only') : 'none'
        } else if (force) {
          const branchDefault = (await loadSettings()).worktreeDeleteBranchDefault
          branchDeletionMode =
            branchDefault === 'always' ? 'force' : branchDefault === 'when-safe' ? 'safe-only' : 'none'
        }
      }
      if (branchDeletionMode !== 'none') {
        let target: 'repoRoot' | 'commonDir' | null = null
        try {
          target = await resolveTarget()
        } catch (error) {
          if (!force || signal.aborted) throw error
          logger.warn('Skipping forced branch deletion because repository target could not be resolved', {
            branch: state.branch,
            error
          })
        }
        if (!target) {
          if (!force) throw new Error(`Shared Git directory not found: ${state.commonDir}`)
        } else {
          const timeoutMs = force ? FORCE_GIT_TIMEOUT_MS : 120_000
          const runRepoGit = (args: readonly string[]) => runInRepoTarget(state, target, args, signal, timeoutMs)
          const runRepoGitSucceeds = (args: readonly string[]) =>
            runInRepoTargetSucceeds(state, target, args, signal, timeoutMs)
          const branchExists = await runRepoGitSucceeds([
            'show-ref',
            '--verify',
            '--quiet',
            `refs/heads/${state.branch}`
          ]).catch((error: unknown) => {
            if (!force || signal.aborted) throw error
            logger.warn('Failed to check worktree branch existence during forced release', {
              branch: state.branch,
              error
            })
            return false
          })
          if (branchExists) {
            if (branchDeletionMode === 'force') {
              try {
                await runRepoGit(['branch', '-D', state.branch])
              } catch (error) {
                if (signal.aborted) throw error
                logger.warn('Failed to force-delete the worktree branch', { branch: state.branch, error })
              }
            } else {
              const retainedBaseRef = await resolveRetainedBranchOrRemoteRef(
                runRepoGit,
                runRepoGitSucceeds,
                state.baseRef,
                state.branch
              ).catch((error: unknown) => {
                if (!force || signal.aborted) throw error
                return null
              })
              const reachableFromRetained = await isCommitReachableFromRetainedRef(
                runRepoGit,
                runRepoGitSucceeds,
                `refs/heads/${state.branch}`,
                state.branch,
                retainedBaseRef,
                `${state.branch}@{upstream}`
              ).catch((error: unknown) => {
                if (!force || signal.aborted) throw error
                return false
              })
              if (force) {
                // Under `when-safe` with omitted options, retain branches that hold unmerged commits.
                if (reachableFromRetained) {
                  try {
                    await runRepoGit(['branch', '-D', state.branch])
                  } catch (error) {
                    if (signal.aborted) throw error
                    logger.warn('Failed to delete safe worktree branch during forced release', {
                      branch: state.branch,
                      error
                    })
                  }
                }
              } else {
                try {
                  await runRepoGit(['branch', reachableFromRetained ? '-D' : '-d', state.branch])
                } catch (error) {
                  logger.warn('Failed to delete the worktree branch', { branch: state.branch, error })
                  throw new Error(
                    `Worktree removed, but failed to delete branch "${state.branch}": ${errorMessage(error)}`,
                    {
                      cause: error
                    }
                  )
                }
              }
            }
          }
        }
      }
    }
  }

  async function assertInsideManagedRoot(worktreePath: string, state?: WorktreeState): Promise<void> {
    const settings = await loadSettings()
    const activeWorktreesRoot = resolveWorktreesRoot(worktreesRoot, settings.worktreeRootDir)
    const allowedRoots: string[] = []
    if (!isFilesystemRootPath(settings.worktreeRootDir) && (await isSafeManagedRoot(activeWorktreesRoot))) {
      allowedRoots.push(activeWorktreesRoot)
    }
    if (await isSafeManagedRoot(worktreesRoot)) allowedRoots.push(worktreesRoot)
    if (legacyWorktreesRoot && (await isSafeManagedRoot(legacyWorktreesRoot))) allowedRoots.push(legacyWorktreesRoot)
    if (state?.managedRoot && (await isSafeManagedRoot(state.managedRoot))) {
      allowedRoots.push(state.managedRoot)
    }
    for (const root of allowedRoots) {
      if (await isInside(root, worktreePath)) return
    }
    throw new Error(`Refusing to remove a worktree outside ${activeWorktreesRoot}: ${worktreePath}`)
  }

  /** Resolves whether commands can run in `state.repoRoot` (verified against `state.commonDir`) or must fall back to `state.commonDir`. */
  async function resolveRepoRunTarget(
    state: WorktreeState,
    signal?: AbortSignal,
    timeoutMs = 120_000
  ): Promise<'repoRoot' | 'commonDir' | null> {
    if (await isDirectory(state.repoRoot)) {
      try {
        const rawCommonDir = (
          await git.run(['rev-parse', '--git-common-dir'], { cwd: state.repoRoot, signal, timeoutMs })
        ).replace(/\r?\n$/, '')
        if (rawCommonDir) {
          const [actualCommonDir, expectedCommonDir] = await Promise.all([
            canonicalizePath(path.resolve(state.repoRoot, rawCommonDir)),
            canonicalizePath(state.commonDir)
          ])
          if (path.relative(actualCommonDir, expectedCommonDir) === '') return 'repoRoot'
        }
      } catch (error) {
        if (!(error instanceof GitCommandError && error.exitCode !== null)) throw error
      }
    }
    if (await isDirectory(state.commonDir)) return 'commonDir'
    return null
  }

  function runInRepoTarget(
    state: WorktreeState,
    target: 'repoRoot' | 'commonDir',
    args: readonly string[],
    signal?: AbortSignal,
    timeoutMs = 120_000
  ): Promise<string> {
    if (target === 'repoRoot') return git.run(args, { cwd: state.repoRoot, signal, timeoutMs })
    return git.run([`--git-dir=${state.commonDir}`, ...args], { cwd: state.commonDir, signal, timeoutMs })
  }

  async function runInRepoTargetSucceeds(
    state: WorktreeState,
    target: 'repoRoot' | 'commonDir',
    args: readonly string[],
    signal?: AbortSignal,
    timeoutMs = 120_000
  ): Promise<boolean> {
    try {
      await runInRepoTarget(state, target, args, signal, timeoutMs)
      return true
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode !== null) return false
      throw error
    }
  }

  /** Runs in the main checkout, or against the shared `.git` directory once that checkout is gone or invalid. */
  async function runInRepo(state: WorktreeState, args: readonly string[], signal?: AbortSignal): Promise<string> {
    const target = await resolveRepoRunTarget(state, signal)
    if (!target) throw new Error(`Shared Git directory not found: ${state.commonDir}`)
    return runInRepoTarget(state, target, args, signal)
  }
}

function hasControlOrWhitespace(value: string): boolean {
  if (/\s/.test(value)) return true
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function assertSafeFetchArg(value: string, label: string): void {
  if (!value || value.startsWith('-') || value.includes('..') || value.includes(':') || hasControlOrWhitespace(value)) {
    throw new Error(`Invalid ${label}: ${value}`)
  }
}

async function listLocalBranches(git: Git, cwd: string, signal: AbortSignal): Promise<readonly string[]> {
  // Strip `refs/heads/` directly; `%(refname:short)` prepends `heads/` when a tag shares the branch name.
  const out = await git.run(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'], { cwd, signal })
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

function hasRefNamespaceConflict(candidate: string, existingBranches: readonly string[]): boolean {
  const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32'
  const normCandidate = caseInsensitive ? candidate.toLowerCase() : candidate
  for (const existing of existingBranches) {
    const normExisting = caseInsensitive ? existing.toLowerCase() : existing
    if (
      normExisting === normCandidate ||
      normCandidate.startsWith(`${normExisting}/`) ||
      normExisting.startsWith(`${normCandidate}/`)
    ) {
      return true
    }
  }
  return false
}

function hasUnsafeBranchSyntax(value: string): boolean {
  return (
    !value ||
    hasControlOrWhitespace(value) ||
    value.startsWith('-') ||
    value.startsWith('/') ||
    value.endsWith('/') ||
    value === 'HEAD' ||
    value === '@' ||
    value.includes('@{') ||
    value.includes('..')
  )
}

function sanitizeBranchCandidateForFallback(raw: string): string | null {
  if (hasUnsafeBranchSyntax(raw)) return null
  const segments = raw
    .split('/')
    .map((segment) => {
      let cleaned = segment
        .replace(/[~^:?*[\]\\]+/g, '-')
        .replace(/\.{2,}/g, '-')
        .replace(/^[.]+|[.]+$/g, '')
      while (cleaned.toLowerCase().endsWith('.lock')) {
        cleaned = `${cleaned.slice(0, -'.lock'.length)}-lock`.replace(/^[.-]+|[.]+$/g, '')
      }
      return cleaned
    })
    .filter(Boolean)
  return segments.length > 0 ? segments.join('/') : null
}

async function chooseBranch(
  git: Git,
  cwd: string,
  requested: string | undefined,
  prefix: string,
  signal: AbortSignal,
  opts?: { readonly forceNew?: boolean; readonly allowFallback?: boolean }
): Promise<{ branch: string; created: boolean }> {
  const [checkedOut, existingBranches] = await Promise.all([
    git.run(['worktree', 'list', '--porcelain'], { cwd, signal }).then(parseCheckedOutBranches),
    listLocalBranches(git, cwd, signal)
  ])
  const exists = (branch: string) =>
    git.succeeds(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd, signal })
  const isValidFormat = async (branch: string) =>
    !hasUnsafeBranchSyntax(branch) &&
    (await git.succeeds(['check-ref-format', `refs/heads/${branch}`], { cwd, signal }))
  const isAvailableNewBranch = async (branch: string) =>
    !checkedOut.has(branch) &&
    !hasRefNamespaceConflict(branch, existingBranches) &&
    !(await exists(branch)) &&
    (await isValidFormat(branch))

  if (!requested) {
    const candidatePrefix = prefix || 'cherry/'
    const testCandidate = `${candidatePrefix}worktree-${randomBytes(3).toString('hex')}`
    const prefixUsable =
      (await isValidFormat(testCandidate)) && !hasRefNamespaceConflict(testCandidate, existingBranches)
    const fallbackPrefixes = [
      ...(prefixUsable ? [`${candidatePrefix}worktree-`] : []),
      ...(!hasRefNamespaceConflict(`cherry/worktree-0`, existingBranches) ? ['cherry/worktree-'] : []),
      'cherry-worktree-'
    ]
    const effectivePrefix = fallbackPrefixes[0]
    let branch = `${effectivePrefix}${randomBytes(3).toString('hex')}`
    while (!(await isAvailableNewBranch(branch))) {
      branch = `${effectivePrefix}${randomBytes(3).toString('hex')}`
    }
    return { branch, created: true }
  }

  let effectiveRequested = requested
  if (!(await isValidFormat(effectiveRequested))) {
    const sanitized = opts?.allowFallback ? sanitizeBranchCandidateForFallback(effectiveRequested) : null
    if (!sanitized || !(await isValidFormat(sanitized))) {
      throw new Error(`Invalid branch name: ${requested}`)
    }
    effectiveRequested = sanitized
  }

  const pickUniqueFallback = async (base: string): Promise<{ branch: string; created: boolean }> => {
    const suffixedProbe = `${base}-${randomBytes(3).toString('hex')}`
    if (!hasRefNamespaceConflict(suffixedProbe, existingBranches) && (await isValidFormat(suffixedProbe))) {
      let candidate = suffixedProbe
      while (!(await isAvailableNewBranch(candidate))) {
        candidate = `${base}-${randomBytes(3).toString('hex')}`
      }
      return { branch: candidate, created: true }
    }
    // Requested prefix collides with an existing ref (e.g. local branch `pr` blocks `pr/*`); pick a safe alternative.
    const flatBase = sanitizeBranchCandidateForFallback(base.replace(/\//g, '-')) ?? 'worktree'
    const normalizedConfiguredPrefix = prefix ? (prefix.endsWith('/') ? prefix : `${prefix}/`) : 'cherry/'
    const candidateBases = [
      `${normalizedConfiguredPrefix}${flatBase}`,
      `cherry/${flatBase}`,
      `cherry-worktree/${flatBase}`,
      flatBase,
      `cherry-${flatBase}`
    ]
    for (const candidateBase of candidateBases) {
      if (await isAvailableNewBranch(candidateBase)) {
        return { branch: candidateBase, created: true }
      }
      const probe = `${candidateBase}-${randomBytes(3).toString('hex')}`
      if (!hasRefNamespaceConflict(probe, existingBranches) && (await isValidFormat(probe))) {
        let candidate = probe
        while (!(await isAvailableNewBranch(candidate))) {
          candidate = `${candidateBase}-${randomBytes(3).toString('hex')}`
        }
        return { branch: candidate, created: true }
      }
    }
    let ultimate = `cherry-worktree-${randomBytes(4).toString('hex')}`
    while (!(await isAvailableNewBranch(ultimate))) {
      ultimate = `cherry-worktree-${randomBytes(4).toString('hex')}`
    }
    return { branch: ultimate, created: true }
  }

  if (opts?.forceNew) {
    if (await isAvailableNewBranch(effectiveRequested)) {
      return { branch: effectiveRequested, created: true }
    }
    if (!opts.allowFallback) {
      throw new Error(`Branch ${requested} is unavailable for a new worktree`)
    }
    return pickUniqueFallback(effectiveRequested)
  }
  if (checkedOut.has(effectiveRequested)) {
    if (opts?.allowFallback) return pickUniqueFallback(effectiveRequested)
    throw new Error(`Branch ${requested} is already checked out in another worktree`)
  }
  if (await exists(effectiveRequested)) {
    return { branch: effectiveRequested, created: false }
  }
  if (hasRefNamespaceConflict(effectiveRequested, existingBranches)) {
    if (opts?.allowFallback) return pickUniqueFallback(effectiveRequested)
    throw new Error(`Branch ${requested} conflicts with an existing Git ref`)
  }
  return { branch: effectiveRequested, created: true }
}

async function resolveRetainedBranchOrRemoteRef(
  runGit: (args: readonly string[]) => Promise<string>,
  runGitSucceeds: (args: readonly string[]) => Promise<boolean>,
  baseRef: string,
  excludeBranch: string
): Promise<string | null> {
  let fullRef = ''
  try {
    fullRef = (await runGit(['rev-parse', '--verify', '--quiet', '--symbolic-full-name', baseRef])).replace(
      /\r?\n$/,
      ''
    )
  } catch (error) {
    if (error instanceof GitCommandError) return null
    throw error
  }
  if (!fullRef || (!fullRef.startsWith('refs/heads/') && !fullRef.startsWith('refs/remotes/'))) return null
  if (fullRef === `refs/heads/${excludeBranch}`) return null
  return (await runGitSucceeds(['show-ref', '--verify', '--quiet', fullRef])) ? fullRef : null
}

async function isReachableFromBaseOrUpstream(
  runGitSucceeds: (args: readonly string[]) => Promise<boolean>,
  tipRef: string,
  retainedBaseRef: string | null,
  upstreamRef: string
): Promise<boolean> {
  if (retainedBaseRef && (await runGitSucceeds(['merge-base', '--is-ancestor', tipRef, retainedBaseRef]))) {
    return true
  }
  return runGitSucceeds(['merge-base', '--is-ancestor', tipRef, upstreamRef])
}

async function isCommitReachableFromRetainedRef(
  runGit: (args: readonly string[]) => Promise<string>,
  runGitSucceeds: (args: readonly string[]) => Promise<boolean>,
  tipRef: string,
  stateBranch: string,
  retainedBaseRef: string | null,
  upstreamRef: string
): Promise<boolean> {
  if (await isReachableFromBaseOrUpstream(runGitSucceeds, tipRef, retainedBaseRef, upstreamRef)) {
    return true
  }
  try {
    const count = Number.parseInt(
      (
        await runGit([
          'rev-list',
          '--count',
          tipRef,
          '--not',
          ...(retainedBaseRef !== null ? [retainedBaseRef] : []),
          `--exclude=${stateBranch}`,
          '--branches',
          '--remotes'
        ])
      ).trim(),
      10
    )
    if (Number.isFinite(count)) return count === 0
  } catch (error) {
    if (!(error instanceof GitCommandError)) throw error
  }
  return false
}

interface UnpushedTip {
  readonly tipRef: string
  readonly upstreamRef: string
}

async function resolveCommitOid(
  runGit: (args: readonly string[]) => Promise<string>,
  ref: string
): Promise<string | null> {
  try {
    const oid = (await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim()
    return oid || null
  } catch (error) {
    if (error instanceof GitCommandError && error.exitCode !== null) return null
    throw error
  }
}

async function findUnpushedCount(
  runGit: (args: readonly string[]) => Promise<string>,
  runGitSucceeds: (args: readonly string[]) => Promise<boolean>,
  tips: readonly UnpushedTip[],
  retainedBaseRef: string | null,
  stateBranch: string
): Promise<number> {
  const pendingTips: UnpushedTip[] = []
  for (const tip of tips) {
    if (!(await isReachableFromBaseOrUpstream(runGitSucceeds, tip.tipRef, retainedBaseRef, tip.upstreamRef))) {
      pendingTips.push(tip)
    }
  }
  if (pendingTips.length === 0) return 0
  const [resolvedTips, resolvedUpstreams] = await Promise.all([
    Promise.all(pendingTips.map((tip) => resolveCommitOid(runGit, tip.tipRef))),
    Promise.all(pendingTips.map((tip) => resolveCommitOid(runGit, tip.upstreamRef)))
  ])
  const validTips = resolvedTips.filter((oid): oid is string => oid !== null)
  const validUpstreams = resolvedUpstreams.filter((oid): oid is string => oid !== null)
  if (validTips.length > 0) {
    // `--exclude` before `--branches` matches short branch names and spares remote-tracking refs.
    const exclusions = [
      ...validUpstreams,
      ...(retainedBaseRef !== null ? [retainedBaseRef] : []),
      `--exclude=${stateBranch}`,
      '--branches',
      '--remotes'
    ]
    try {
      const count = Number.parseInt(
        (await runGit(['rev-list', '--count', ...validTips, '--not', ...exclusions])).trim(),
        10
      )
      if (Number.isFinite(count)) return count
    } catch (error) {
      if (!(error instanceof GitCommandError)) throw error
    }
  }
  // Counting failed: treat the tips as holding unpushed work.
  return 1
}

async function inspectSubmodules(
  git: Git,
  worktreePath: string,
  signal: AbortSignal
): Promise<{ readonly count: number; readonly inspectionFailed: boolean }> {
  const found = new Set<string>()
  let inspectionFailed = false

  const subPaths: string[] = []
  const onStageRecord = (entry: string) => {
    if (!entry.startsWith('160000 ')) return
    const tabIndex = entry.indexOf('\t')
    if (tabIndex < 0) return
    const subPath = entry.slice(tabIndex + 1)
    if (subPath) subPaths.push(subPath)
  }

  try {
    if (git.forEachNulRecord) {
      await git.forEachNulRecord(['ls-files', '--stage', '-z'], { cwd: worktreePath, signal }, onStageRecord)
    } else {
      const stdout = await git.run(['ls-files', '--stage', '-z'], { cwd: worktreePath, signal })
      for (const entry of stdout.split('\0')) {
        if (entry) onStageRecord(entry)
      }
    }
  } catch (error) {
    if (signal.aborted) throw error
    inspectionFailed = true
  }

  if (subPaths.length > 0) {
    await Promise.all(
      subPaths.map(async (subPath) => {
        const dotGitPath = path.join(worktreePath, subPath, '.git')
        try {
          const stats = await lstat(dotGitPath)
          if (stats.isFile() || stats.isSymbolicLink()) {
            const raw = await readFile(dotGitPath, 'utf8').catch(() => '')
            if (raw.startsWith('gitdir:')) {
              const target = raw
                .slice('gitdir:'.length)
                .replace(/^[ \t]+/, '')
                .replace(/\r?\n$/, '')
              if (target) {
                const resolvedGitdir = path.isAbsolute(target)
                  ? target
                  : path.resolve(path.join(worktreePath, subPath), target)
                found.add(await canonicalizePath(resolvedGitdir))
                return
              }
            }
          }
          found.add(await canonicalizePath(dotGitPath))
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code
          if (code === 'ENOENT' || code === 'ENOTDIR') return
          // Fail closed if `.git` cannot be inspected cleanly.
          inspectionFailed = true
        }
      })
    )
  }

  try {
    const rawWorktreeGitDir = (await git.run(['rev-parse', '--git-dir'], { cwd: worktreePath, signal })).replace(
      /\r?\n$/,
      ''
    )
    if (rawWorktreeGitDir) {
      const worktreeGitDir = path.resolve(worktreePath, rawWorktreeGitDir)
      const modulesRoot = path.join(worktreeGitDir, 'modules')
      const {
        exists: modulesRootNonEmpty,
        discoveredAdminDir,
        failed: modulesWalkFailed
      } = await collectSubmoduleAdminDirs(modulesRoot, found)
      if (modulesWalkFailed) inspectionFailed = true
      else if (modulesRootNonEmpty && !discoveredAdminDir) {
        found.add(await canonicalizePath(modulesRoot))
      }
    }
  } catch (error) {
    if (signal.aborted) throw error
    inspectionFailed = true
  }

  return { count: found.size, inspectionFailed }
}

async function collectSubmoduleAdminDirs(
  modulesDir: string,
  found: Set<string>
): Promise<{ readonly exists: boolean; readonly discoveredAdminDir: boolean; readonly failed: boolean }> {
  let entries
  try {
    entries = await readdir(modulesDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, discoveredAdminDir: false, failed: false }
    }
    return { exists: true, discoveredAdminDir: false, failed: true }
  }

  let failed = false
  let discoveredAdminDir = false
  const hasEntries = entries.length > 0
  const walkDir = async (dir: string): Promise<void> => {
    let dirEntries
    try {
      dirEntries = await readdir(dir, { withFileTypes: true })
    } catch {
      failed = true
      return
    }
    const isGitAdminDir = dirEntries.some((entry) => entry.name === 'HEAD')
    if (isGitAdminDir) {
      discoveredAdminDir = true
      found.add(await canonicalizePath(dir))
      const nestedModules = dirEntries.find((entry) => entry.isDirectory() && entry.name === 'modules')
      if (nestedModules) {
        const nested = await collectSubmoduleAdminDirs(path.join(dir, 'modules'), found)
        if (nested.discoveredAdminDir) discoveredAdminDir = true
        if (nested.failed) failed = true
      }
      return
    }
    for (const entry of dirEntries) {
      if (entry.isDirectory()) {
        await walkDir(path.join(dir, entry.name))
      }
    }
  }

  for (const entry of entries) {
    if (entry.isDirectory()) {
      await walkDir(path.join(modulesDir, entry.name))
    }
  }
  return { exists: hasEntries, discoveredAdminDir, failed }
}

interface RegisteredWorktreeAdmin {
  readonly adminDir: string
  readonly isLocked: boolean
}

async function findRegisteredWorktreeAdminDirs(
  commonDir: string,
  candidatePaths: readonly string[]
): Promise<RegisteredWorktreeAdmin[]> {
  const worktreesAdminRoot = path.join(commonDir, 'worktrees')
  let entries
  try {
    entries = await readdir(worktreesAdminRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const targets = new Set<string>()
  for (const candidate of candidatePaths) {
    targets.add(path.resolve(candidate))
    targets.add(await canonicalizePath(candidate))
  }
  const matches: RegisteredWorktreeAdmin[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const adminDir = path.join(worktreesAdminRoot, entry.name)
    const rawGitdir = (await readFile(path.join(adminDir, 'gitdir'), 'utf8').catch(() => '')).replace(/\r?\n$/, '')
    if (!rawGitdir) continue
    const gitdirFile = path.isAbsolute(rawGitdir) ? rawGitdir : path.resolve(adminDir, rawGitdir)
    const registeredWorktreePath = path.dirname(gitdirFile)
    if (
      targets.has(path.resolve(registeredWorktreePath)) ||
      targets.has(await canonicalizePath(registeredWorktreePath))
    ) {
      const isLocked = await lstat(path.join(adminDir, 'locked')).then(
        () => true,
        (err: NodeJS.ErrnoException) => err.code !== 'ENOENT' && err.code !== 'ENOTDIR'
      )
      matches.push({ adminDir, isLocked })
    }
  }
  return matches
}

/**
 * Proves bidirectionally that `worktreePath` is still the linked worktree
 * registered under `commonDir`: `<worktreePath>/.git` must be a regular file
 * pointing to a registered `<commonDir>/worktrees/<name>` whose `gitdir` points
 * back to `<worktreePath>/.git`.
 */
async function isOwnedRegisteredWorktree(worktreePath: string, commonDir: string): Promise<boolean> {
  const dotGitPath = path.join(worktreePath, '.git')
  let stats
  try {
    stats = await lstat(dotGitPath)
  } catch {
    return false
  }
  if (!stats.isFile()) return false
  const raw = await readFile(dotGitPath, 'utf8').catch(() => '')
  if (!raw.startsWith('gitdir:')) return false
  const target = raw
    .slice('gitdir:'.length)
    .replace(/^[ \t]+/, '')
    .replace(/\r?\n$/, '')
  if (!target) return false
  const resolvedGitdir = path.isAbsolute(target) ? target : path.resolve(worktreePath, target)
  const canonicalGitdir = await canonicalizePath(resolvedGitdir)
  const canonicalWorktreesRoot = await canonicalizePath(path.join(commonDir, 'worktrees'))
  if (!(await isInside(canonicalWorktreesRoot, canonicalGitdir))) return false
  let matches: RegisteredWorktreeAdmin[]
  try {
    matches = await findRegisteredWorktreeAdminDirs(commonDir, [worktreePath])
  } catch {
    return false
  }
  for (const match of matches) {
    const canonicalAdmin = await canonicalizePath(match.adminDir)
    if (path.relative(canonicalAdmin, canonicalGitdir) === '') return true
  }
  return false
}

/** Removes `.git/worktrees/<name>` entries targeting `worktreePath`, preserving locked registrations unless forced. */
async function removeRegisteredWorktreeAdminDir(
  commonDir: string,
  worktreePath: string,
  expectedBranch?: string,
  options?: { readonly force?: boolean }
): Promise<void> {
  const matches = await findRegisteredWorktreeAdminDirs(commonDir, [worktreePath])
  if (!options?.force && matches.some((entry) => entry.isLocked)) {
    throw new Error(`Worktree is locked and cannot be removed: ${worktreePath}`)
  }
  for (const match of matches) {
    if (expectedBranch !== undefined) {
      const head = await readFile(path.join(match.adminDir, 'HEAD'), 'utf8')
      if (head.trim() !== `ref: refs/heads/${expectedBranch}` || (await inspectPathState(worktreePath)) !== 'missing') {
        throw new Error(`Worktree registration changed during rollback: ${worktreePath}`)
      }
    }
    await rm(match.adminDir, { recursive: true, force: true })
  }
}

/** Number of changed or untracked paths in `git status --porcelain=v1 -z` output. */
export function parseStatus(stdout: string): { changed: number } {
  const entries = stdout.split('\0').filter(Boolean)
  let changed = 0
  for (let index = 0; index < entries.length; index++) {
    changed++
    // Renames and copies carry their original path as the next entry.
    if (/^[RC]/.test(entries[index])) index++
  }
  return { changed }
}

function parseCheckedOutBranches(porcelain: string): Set<string> {
  const branches = new Set<string>()
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('branch refs/heads/')) {
      branches.add(line.slice('branch refs/heads/'.length).replace(/\r$/, ''))
    }
  }
  return branches
}

function slug(raw: string, fallback: string, maxLength: number): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, maxLength)
    .replace(/[.-]+$/g, '')
  return cleaned || fallback
}

/** `<repo-name>-<hash of the shared .git dir>`, so distinct clones never share a bucket. */
function repoBucket(repoRoot: string, commonDir: string): string {
  return `${slug(path.basename(repoRoot), 'repo', 32)}-${createHash('sha256').update(commonDir).digest('hex').slice(0, 8)}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

type PathState = 'directory' | 'missing' | 'not-directory' | 'inaccessible'

async function inspectPathState(target: string): Promise<PathState> {
  try {
    const stats = await stat(target)
    return stats.isDirectory() ? 'directory' : 'not-directory'
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing'
    return 'inaccessible'
  }
}

async function isSymlink(target: string): Promise<boolean> {
  return lstat(target).then(
    (stats) => stats.isSymbolicLink(),
    () => false
  )
}

async function isDirectory(target: string): Promise<boolean> {
  return stat(target).then(
    (stats) => stats.isDirectory(),
    () => false
  )
}

async function canonicalizePath(target: string): Promise<string> {
  const trailing: string[] = []
  let current = path.resolve(target)
  while (true) {
    try {
      const resolved = await realpath(current)
      return trailing.length === 0 ? resolved : path.join(resolved, ...trailing.reverse())
    } catch {
      const parent = path.dirname(current)
      if (parent === current) {
        return trailing.length === 0 ? current : path.join(current, ...trailing.reverse())
      }
      trailing.push(path.basename(current))
      current = parent
    }
  }
}

export function isFilesystemRootPath(candidate: string): boolean {
  const trimmed = candidate.trim()
  if (!trimmed) return false
  const resolved = path.resolve(trimmed)
  if (path.parse(resolved).root === resolved) return true
  if (/^[A-Za-z]:/.test(trimmed) || trimmed.startsWith('\\\\')) {
    const winNorm = path.win32.normalize(trimmed)
    return path.win32.parse(winNorm).root === winNorm
  }
  return false
}

export async function isSafeManagedRoot(candidate: string): Promise<boolean> {
  const trimmed = candidate.trim()
  if (!trimmed || isFilesystemRootPath(trimmed)) return false
  const canonical = await canonicalizePath(path.resolve(trimmed))
  return !isFilesystemRootPath(canonical)
}

async function isInside(root: string, target: string): Promise<boolean> {
  const resolvedRoot = await canonicalizePath(root)
  const resolvedTarget = await canonicalizePath(target)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative)
}
