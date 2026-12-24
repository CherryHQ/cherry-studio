import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, realpath, rm, rmdir, stat } from 'node:fs/promises'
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

const CommitOidSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)

const OptionsSchema = z.object({
  branch: z.string().trim().max(512).optional(),
  baseRef: z.string().trim().max(1024).optional(),
  fetchRemote: z.string().trim().max(100).optional(),
  fetchRef: z.string().trim().max(200).optional(),
  expectedCommitOid: z
    .string()
    .trim()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i)
    .optional(),
  allowBranchFallback: z.boolean().optional(),
  preserveChangesOnRollback: z.literal(true).optional()
})

const StateSchema = z.object({
  repoRoot: z.string(),
  commonDir: z.string(),
  branch: z.string(),
  baseRef: z.string(),
  branchCreatedByCherry: z.boolean(),
  createdBranchOid: CommitOidSchema.optional(),
  fetchRemote: z.string().optional(),
  fetchRef: z.string().optional(),
  managedRoot: z.string().optional(),
  preserveChangesOnRollback: z.literal(true).optional(),
  rollbackHeadOid: CommitOidSchema.optional(),
  rollbackAdminIdentity: z.string().min(1).optional()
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

// Rollback owns only the metadata written while creating this branch.
async function clearFetchSource(state: WorktreeState, run: (args: readonly string[]) => Promise<string>) {
  if (!state.fetchRemote || !state.fetchRef) return
  for (const [key, value] of [
    [BRANCH_SOURCE_REMOTE_CONFIG_KEY, state.fetchRemote],
    [BRANCH_SOURCE_REF_CONFIG_KEY, state.fetchRef]
  ]) {
    await run(['config', '--local', '--fixed-value', '--unset', `branch.${state.branch}.${key}`, value]).catch(() => {})
  }
}

const DELETE_BRANCH_OPTION = 'deleteBranch'

export interface RemoteStartSource {
  readonly remote: string
  readonly ref: string
}

function stripLocalRef(ref: string | null): string | null {
  if (!ref) return null
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}

/** Resolves the remote branch a new worktree session should fetch when starting from remote. */
export async function resolveRemoteStartSource(
  git: Git,
  cwd: string,
  signal?: AbortSignal
): Promise<RemoteStartSource | null> {
  const branch = stripLocalRef(await currentHeadRef(git, cwd, signal))
  if (branch) {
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
  }
  const remotes: string[] = await git
    .run(['remote'], { cwd, signal })
    .then((out) =>
      out
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter(Boolean)
    )
    .catch((): string[] => [])
  const ordered: string[] = remotes.includes('origin')
    ? ['origin', ...remotes.filter((name) => name !== 'origin')]
    : remotes
  for (const remote of ordered) {
    const target = await git
      .run(['symbolic-ref', '--quiet', `refs/remotes/${remote}/HEAD`], { cwd, signal })
      .then((out) => out.trim())
      .catch(() => '')
    const prefix = `refs/remotes/${remote}/`
    if (target.startsWith(prefix) && target.length > prefix.length) {
      return { remote, ref: `refs/heads/${target.slice(prefix.length)}` }
    }
    for (const candidate of ['main', 'master']) {
      if (
        await git.succeeds(['show-ref', '--verify', '--quiet', `refs/remotes/${remote}/${candidate}`], {
          cwd,
          signal
        })
      ) {
        return { remote, ref: `refs/heads/${candidate}` }
      }
    }
  }
  return null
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
}): AgentWorkspaceProvisioner<WorktreeOptions, WorktreeState> {
  const { git, worktreesRoot, legacyWorktreesRoot, logger, getSettings, readProjectMode, writeProjectMode } = deps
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

    async getSessionDefault({ workspaceId }) {
      if (!readProjectMode) return null
      return (await readProjectMode(workspaceId)) === 'worktree' ? {} : null
    },

    async setSessionDefault({ workspaceId, options }) {
      if (!writeProjectMode) return
      await writeProjectMode(workspaceId, options === null ? 'current' : 'worktree')
    },

    async provision({ parentPath, options, source, onProgress }, { signal }) {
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
      let fetchRemoteUsed = options.fetchRemote
      let fetchRefUsed = options.fetchRef
      let tempFetchRef: string | null = null
      try {
        if (!fetchRefUsed && !options.baseRef && !source && settings.worktreeStartFromRemote) {
          const remoteStart = await resolveRemoteStartSource(git, sourceDirectory, signal)
          if (remoteStart) {
            fetchRemoteUsed = remoteStart.remote
            fetchRefUsed = remoteStart.ref
          }
        }
        if (fetchRefUsed) {
          const remote = fetchRemoteUsed || 'origin'
          assertSafeFetchArg(remote, 'fetchRemote')
          assertSafeFetchArg(fetchRefUsed, 'fetchRef')
          fetchRemoteUsed = remote
          // Fetch into a per-operation temp ref so concurrent fetches cannot overwrite FETCH_HEAD.
          tempFetchRef = `refs/cherry/fetch/${randomBytes(12).toString('hex')}`
          onProgress({ stageKey: 'worktree.progress.fetching', logLine: 'git fetch --no-tags --progress' })
          await git.run(['fetch', '--no-tags', '--progress', remote, `+${fetchRefUsed}:${tempFetchRef}`], {
            cwd,
            signal,
            onOutputLine: reportGitOutput('worktree.progress.fetching', onProgress),
            timeoutMs: 120_000
          })
          baseRef = (
            await git.run(['rev-parse', '--verify', '--quiet', `${tempFetchRef}^{commit}`], { cwd, signal })
          ).trim()
        } else {
          baseRef =
            options.baseRef ||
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
        const protectedRollback = options.preserveChangesOnRollback && source
        const rollbackHeadOid = protectedRollback
          ? CommitOidSchema.parse(
              created
                ? baseCommitOid
                : (await git.run(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], { cwd, signal })).trim()
            )
          : undefined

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

        const state: WorktreeState = {
          repoRoot: protectedRollback ? await realpath(repo.root) : repo.root,
          commonDir: protectedRollback ? await realpath(repo.commonDir) : repo.commonDir,
          branch,
          baseRef,
          branchCreatedByCherry: false,
          ...(fetchRemoteUsed && fetchRefUsed ? { fetchRemote: fetchRemoteUsed, fetchRef: fetchRefUsed } : {}),
          managedRoot: canonicalWorktreesRoot,
          ...(rollbackHeadOid && { preserveChangesOnRollback: true as const, rollbackHeadOid })
        }
        try {
          await assertSafeProvisionDestination()
          await mkdir(bucketDir, { recursive: true })
          await assertSafeProvisionDestination()
          const journal = await source?.prepareDirectory(worktreePath, state)
          const checkoutIdentity = protectedRollback ? await readDirectoryIdentity(worktreePath) : undefined
          if (protectedRollback && !checkoutIdentity) throw new Error('Missing reserved worktree directory')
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
          }
          if (checkoutIdentity) {
            const registration = await readRollbackRegistration(worktreePath, state, signal)
            if ((await readDirectoryIdentity(worktreePath)) !== checkoutIdentity)
              throw new Error('The reserved worktree directory changed during checkout')
            state.rollbackAdminIdentity = registration.identity
            await journal?.checkpoint(state)
          }
          if (created && fetchRemoteUsed && fetchRefUsed) {
            await git.run(
              ['config', '--local', '--', `branch.${branch}.${BRANCH_SOURCE_REMOTE_CONFIG_KEY}`, fetchRemoteUsed],
              { cwd, signal, timeoutMs: 30_000 }
            )
            await git.run(
              ['config', '--local', '--', `branch.${branch}.${BRANCH_SOURCE_REF_CONFIG_KEY}`, fetchRefUsed],
              { cwd, signal, timeoutMs: 30_000 }
            )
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
          name: `${path.basename(repo.root)} (${branch})`,
          state
        }
      } finally {
        if (tempFetchRef) {
          await git.run(['update-ref', '-d', tempFetchRef], { cwd, timeoutMs: 30_000 }).catch(() => {})
        }
      }
    },

    async rollback({ path: worktreePath, state, directoryMissing }, { signal }) {
      if (state.preserveChangesOnRollback) {
        try {
          await rollbackProtectedWorktree(worktreePath, state, directoryMissing, signal)
        } catch (error) {
          // Preservation is terminal. Retrying could see different user content or locks.
          logger.warn('Preserved worktree during protected rollback', { worktreePath, error })
        }
        return
      }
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
      await rollbackCreatedBranch(state)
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

    async release({ path: worktreePath, state, force, options }) {
      await assertInsideManagedRoot(worktreePath, state)
      const pathState = await inspectPathState(worktreePath)
      if (pathState === 'inaccessible') {
        throw new Error(`Worktree path is inaccessible; refusing to prune registration: ${worktreePath}`)
      }
      if (pathState === 'directory') {
        await runInRepo(state, ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath])
      } else {
        await removeRegisteredWorktreeAdminDir(state.commonDir, worktreePath)
      }
      if (await isDirectory(worktreePath)) {
        throw new Error(`Worktree directory still exists after release: ${worktreePath}`)
      }
      if (options[DELETE_BRANCH_OPTION] && state.branchCreatedByCherry) {
        const branchExists = await runInRepoSucceeds(state, [
          'show-ref',
          '--verify',
          '--quiet',
          `refs/heads/${state.branch}`
        ])
        if (branchExists) {
          const runRepoGit = (args: readonly string[]) => runInRepo(state, args)
          const runRepoGitSucceeds = (args: readonly string[]) => runInRepoSucceeds(state, args)
          const retainedBaseRef = await resolveRetainedBranchOrRemoteRef(
            runRepoGit,
            runRepoGitSucceeds,
            state.baseRef,
            state.branch
          )
          const reachableFromRetained = await isCommitReachableFromRetainedRef(
            runRepoGit,
            runRepoGitSucceeds,
            `refs/heads/${state.branch}`,
            state.branch,
            retainedBaseRef,
            `${state.branch}@{upstream}`
          )
          try {
            await runInRepo(state, ['branch', force || reachableFromRetained ? '-D' : '-d', state.branch])
          } catch (error) {
            logger.warn('Failed to delete the worktree branch', { branch: state.branch, error })
            throw new Error(`Worktree removed, but failed to delete branch "${state.branch}": ${errorMessage(error)}`, {
              cause: error
            })
          }
        }
      }
    }
  }

  async function rollbackProtectedWorktree(
    worktreePath: string,
    state: WorktreeState,
    directoryMissing: boolean | undefined,
    signal: AbortSignal
  ): Promise<void> {
    if (
      !state.rollbackHeadOid ||
      (state.branchCreatedByCherry && state.createdBranchOid !== state.rollbackHeadOid) ||
      !state.managedRoot ||
      !(await isSafeManagedRoot(state.managedRoot)) ||
      (await realpath(state.managedRoot)) !== state.managedRoot ||
      !(await isInside(state.managedRoot, worktreePath))
    )
      throw new Error('Protected rollback no longer has evidence of the managed checkout')
    const repo = await readRepo(git, state.repoRoot, signal)
    const commonDir = await realpath(state.commonDir)
    if (!repo || (await realpath(repo.root)) !== state.repoRoot || (await realpath(repo.commonDir)) !== commonDir)
      throw new Error('The original repository is unavailable')
    const repoIdentity = await readDirectoryIdentity(commonDir)
    if (!repoIdentity) throw new Error('The original repository identity is unavailable')
    const runInOriginalRepo = async (args: readonly string[]) => {
      if ((await readDirectoryIdentity(commonDir)) !== repoIdentity)
        throw new Error('The original repository changed during rollback')
      return git.run([`--git-dir=${commonDir}`, ...args], { cwd: commonDir, signal, timeoutMs: 30_000 })
    }
    const identity = await readDirectoryIdentity(worktreePath)
    const registrations = await findRegisteredWorktreeAdminDirs(commonDir, [worktreePath])
    const refLocks = [
      path.join(commonDir, 'refs', 'heads', `${state.branch}.lock`),
      path.join(commonDir, 'packed-refs.lock')
    ]
    const checkRefLocks = async () => {
      if ((await Promise.all(refLocks.map(rollbackPathExists))).some(Boolean))
        throw new Error('The worktree branch is locked')
    }
    await checkRefLocks()

    if (!identity || directoryMissing) {
      if (identity || !directoryMissing || registrations.length)
        throw new Error('The missing worktree may have moved or been replaced')
    } else if (registrations.length === 0) {
      if (state.rollbackAdminIdentity || (await readDirectoryIdentity(worktreePath)) !== identity)
        throw new Error('The reserved worktree directory is unavailable')
      signal.throwIfAborted()
      // rmdir refuses every entry in a pre-checkout directory, even ignored files.
      await rmdir(worktreePath)
    } else {
      const registration = await readRollbackRegistration(worktreePath, state, signal)
      if (registration.identity !== state.rollbackAdminIdentity)
        throw new Error('Worktree registration is not owned by this operation')
      const [submodules, flags] = await Promise.all([
        inspectSubmodules(git, worktreePath, signal),
        git.run(['ls-files', '-v', '-z'], { cwd: worktreePath, signal })
      ])
      // Git status can hide ordinary files inside an uninitialized gitlink directory.
      if (
        submodules.hasGitlinks ||
        submodules.count ||
        submodules.inspectionFailed ||
        flags.split('\0').some((entry) => /^[a-zS] /.test(entry))
      )
        throw new Error('Worktree content cannot be safely verified')
      const status = await git.run(
        [
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.trustctime=true',
          '-c',
          'core.checkStat=default',
          'status',
          '--porcelain=v1',
          '-z',
          '--untracked-files=all',
          '--ignored=matching',
          '--ignore-submodules=none'
        ],
        { cwd: worktreePath, signal }
      )
      if (status.length) throw new Error('The worktree contains local changes')
      const current = await readRollbackRegistration(worktreePath, state, signal)
      if (current.identity !== registration.identity || (await readDirectoryIdentity(worktreePath)) !== identity)
        throw new Error('The worktree changed during rollback inspection')
      await checkRefLocks()
      await runInOriginalRepo(['worktree', 'remove', worktreePath])
    }
    signal.throwIfAborted()
    await rollbackCreatedBranch(state, runInOriginalRepo)
  }

  async function readRollbackRegistration(worktreePath: string, state: WorktreeState, signal: AbortSignal) {
    const options = { cwd: worktreePath, signal }
    const [checkout, registrations, headRef, headOid, adminPath] = await Promise.all([
      readRepo(git, worktreePath, signal),
      findRegisteredWorktreeAdminDirs(state.commonDir, [worktreePath]),
      currentHeadRef(git, worktreePath, signal),
      git.run(['rev-parse', '--verify', 'HEAD'], options),
      git.run(['rev-parse', '--absolute-git-dir'], options)
    ])
    const [registration] = registrations
    if (
      !checkout?.isLinkedWorktree ||
      (await realpath(checkout.root)) !== worktreePath ||
      (await realpath(checkout.commonDir)) !== (await realpath(state.commonDir)) ||
      !registration ||
      registrations.length !== 1 ||
      registration.isLocked ||
      (await realpath(adminPath.replace(/\r?\n$/, ''))) !== registration.adminDir ||
      headRef !== `refs/heads/${state.branch}` ||
      headOid.trim() !== state.rollbackHeadOid
    )
      throw new Error('Worktree registration, branch or original HEAD changed')
    const identity = await readDirectoryIdentity(registration.adminDir)
    const locks = ['index.lock', 'HEAD.lock'].map((name) => path.join(registration.adminDir, name))
    if (!identity || (await Promise.all(locks.map(rollbackPathExists))).some(Boolean))
      throw new Error('The worktree registration is unavailable or locked')
    return { identity }
  }

  async function rollbackCreatedBranch(
    state: WorktreeState,
    run = (args: readonly string[]) => runInRepo(state, args)
  ): Promise<void> {
    // A deferred rollback cannot assume the branch still points at the commit we created.
    if (state.branchCreatedByCherry && state.createdBranchOid) {
      const checkedOut = parseCheckedOutBranches(await run(['worktree', 'list', '--porcelain']))
      if (checkedOut.has(state.branch)) return
      const ref = `refs/heads/${state.branch}`
      try {
        await run(['update-ref', '--no-deref', '-d', ref, state.createdBranchOid])
        await clearFetchSource(state, run)
      } catch (error) {
        // Only a missing or advanced branch completes rollback. A lock failure must keep the journal retryable.
        const refs = await run(['for-each-ref', '--format=%(refname) %(objectname)', ref])
        if (refs.split(/\r?\n/).includes(`${ref} ${state.createdBranchOid}`)) throw error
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
    signal?: AbortSignal
  ): Promise<'repoRoot' | 'commonDir' | null> {
    if (await isDirectory(state.repoRoot)) {
      try {
        const rawCommonDir = (
          await git.run(['rev-parse', '--git-common-dir'], { cwd: state.repoRoot, signal, timeoutMs: 120_000 })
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
    signal?: AbortSignal
  ): Promise<string> {
    if (target === 'repoRoot') return git.run(args, { cwd: state.repoRoot, signal, timeoutMs: 120_000 })
    return git.run([`--git-dir=${state.commonDir}`, ...args], { cwd: state.commonDir, signal, timeoutMs: 120_000 })
  }

  async function runInRepoTargetSucceeds(
    state: WorktreeState,
    target: 'repoRoot' | 'commonDir',
    args: readonly string[],
    signal?: AbortSignal
  ): Promise<boolean> {
    try {
      await runInRepoTarget(state, target, args, signal)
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

  async function runInRepoSucceeds(
    state: WorktreeState,
    args: readonly string[],
    signal?: AbortSignal
  ): Promise<boolean> {
    try {
      await runInRepo(state, args, signal)
      return true
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode !== null) return false
      throw error
    }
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

async function isCommitReachableFromRetainedRef(
  runGit: (args: readonly string[]) => Promise<string>,
  runGitSucceeds: (args: readonly string[]) => Promise<boolean>,
  tipRef: string,
  stateBranch: string,
  retainedBaseRef: string | null,
  upstreamRef: string
): Promise<boolean> {
  if (retainedBaseRef && (await runGitSucceeds(['merge-base', '--is-ancestor', tipRef, retainedBaseRef]))) {
    return true
  }
  if (await runGitSucceeds(['merge-base', '--is-ancestor', tipRef, upstreamRef])) {
    return true
  }
  try {
    const stdout = await runGit([
      'for-each-ref',
      '--format=%(refname)%09%(symref)',
      '--contains',
      tipRef,
      'refs/heads',
      'refs/remotes'
    ])
    const selfRef = `refs/heads/${stateBranch}`
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue
      const [refname, symref] = line.split('\t')
      if (refname && !symref?.trim() && refname !== selfRef) {
        return true
      }
    }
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
  const reachability = await Promise.all(
    tips.map((tip) =>
      isCommitReachableFromRetainedRef(
        runGit,
        runGitSucceeds,
        tip.tipRef,
        stateBranch,
        retainedBaseRef,
        tip.upstreamRef
      )
    )
  )
  const unreachableTips = tips.filter((_, index) => !reachability[index])
  if (unreachableTips.length === 0) return 0
  return Math.max(1, await countUnpushed(runGit, unreachableTips, retainedBaseRef, stateBranch))
}

async function countUnpushed(
  runGit: (args: readonly string[]) => Promise<string>,
  tips: readonly UnpushedTip[],
  retainedBaseRef: string | null,
  stateBranch: string
): Promise<number> {
  const [resolvedTips, resolvedUpstreams] = await Promise.all([
    Promise.all(tips.map((tip) => resolveCommitOid(runGit, tip.tipRef))),
    Promise.all(tips.map((tip) => resolveCommitOid(runGit, tip.upstreamRef)))
  ])
  const validTips = resolvedTips.filter((oid): oid is string => oid !== null)
  const validUpstreams = resolvedUpstreams.filter((oid): oid is string => oid !== null)
  if (validTips.length > 0) {
    // `--exclude` before `--branches` matches short branch names and spares remote-tracking refs.
    const exclusions = [
      ...(retainedBaseRef !== null ? [retainedBaseRef] : []),
      `--exclude=${stateBranch}`,
      '--branches',
      '--remotes'
    ]
    try {
      const count = Number.parseInt(
        (await runGit(['rev-list', '--count', ...validTips, '--not', ...validUpstreams, ...exclusions])).trim(),
        10
      )
      if (Number.isFinite(count) && count > 0) return count
    } catch (error) {
      if (!(error instanceof GitCommandError)) throw error
    }
  }
  // Neither upstream nor another retained branch contains the unreachable tip(s): treat as holding unpushed work.
  return 1
}

async function inspectSubmodules(
  git: Git,
  worktreePath: string,
  signal: AbortSignal
): Promise<{ readonly count: number; readonly hasGitlinks: boolean; readonly inspectionFailed: boolean }> {
  const found = new Set<string>()
  let hasGitlinks = false
  let inspectionFailed = false

  const subPaths: string[] = []
  const onStageRecord = (entry: string) => {
    if (!entry.startsWith('160000 ')) return
    hasGitlinks = true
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

  return { count: found.size, hasGitlinks, inspectionFailed }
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

/** Removes unlocked `.git/worktrees/<name>` entries targeting `worktreePath`, preserving locked registrations and disconnected siblings. */
async function removeRegisteredWorktreeAdminDir(
  commonDir: string,
  worktreePath: string,
  expectedBranch?: string
): Promise<void> {
  const matches = await findRegisteredWorktreeAdminDirs(commonDir, [worktreePath])
  if (matches.some((entry) => entry.isLocked)) {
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

async function readDirectoryIdentity(target: string): Promise<string | undefined> {
  try {
    const info = await lstat(target, { bigint: true })
    if (!info.isDirectory() || !info.ino || (await realpath(target)) !== target)
      throw new Error('Worktree directory identity is unavailable')
    return [info.dev, info.ino, info.birthtimeNs].join(':')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

async function rollbackPathExists(target: string): Promise<boolean> {
  try {
    await lstat(target)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return false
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
