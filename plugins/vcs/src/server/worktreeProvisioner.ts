import { createHash, randomBytes } from 'node:crypto'
import { mkdir, realpath, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import * as z from 'zod'

import type { ServerPluginLogger } from '@cherrystudio/plugin-sdk/server'
import type {
  AgentWorkspaceProvisioner,
  WorkspaceEnvironmentReleaseOption,
  WorkspaceEnvironmentReleaseRisk
} from '@cherrystudio/plugin-sdk/server/agent'

import { type Git, GitCommandError } from './git'
import { currentBranch, readRepo } from './repo'
import { DEFAULT_VCS_SETTINGS, resolveWorktreesRoot, type VcsPluginSettings } from './settings'

const OptionsSchema = z.object({
  branch: z.string().trim().max(200).optional(),
  baseRef: z.string().trim().max(200).optional(),
  fetchRemote: z.string().trim().max(100).optional(),
  fetchRef: z.string().trim().max(200).optional(),
  allowBranchFallback: z.boolean().optional()
})

const StateSchema = z.object({
  repoRoot: z.string(),
  commonDir: z.string(),
  branch: z.string(),
  baseRef: z.string(),
  branchCreatedByCherry: z.boolean(),
  managedRoot: z.string().optional()
})

export type WorktreeOptions = z.infer<typeof OptionsSchema>
export type WorktreeState = z.infer<typeof StateSchema>

const DELETE_BRANCH_OPTION = 'deleteBranch'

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
}): AgentWorkspaceProvisioner<WorktreeOptions, WorktreeState> {
  const { git, worktreesRoot, legacyWorktreesRoot, logger, getSettings } = deps
  const loadSettings = () => (getSettings ? getSettings() : Promise.resolve(DEFAULT_VCS_SETTINGS))

  return {
    id: 'worktree',
    labelKey: 'worktree.label',
    optionsSchema: OptionsSchema,
    stateSchema: StateSchema,

    async isApplicable({ parentPath }, { signal }) {
      const repo = await readRepo(git, parentPath, signal)
      return repo !== null && (await git.succeeds(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: repo.root }))
    },

    async provision({ parentPath, options, onProgress }, { signal }) {
      const repo = await readRepo(git, parentPath, signal)
      if (!repo) throw new Error(`Not a Git repository: ${parentPath}`)
      const cwd = repo.root
      const settings = await loadSettings()
      const activeWorktreesRoot = resolveWorktreesRoot(worktreesRoot, settings.worktreeRootDir)
      let baseRef: string
      if (options.fetchRef) {
        const remote = options.fetchRemote || 'origin'
        assertSafeFetchArg(remote, 'fetchRemote')
        assertSafeFetchArg(options.fetchRef, 'fetchRef')
        onProgress({ stageKey: 'worktree.progress.fetching' })
        await git.run(['fetch', '--no-tags', remote, options.fetchRef], { cwd, signal, timeoutMs: 120_000 })
        baseRef = (await git.run(['rev-parse', '--verify', '--quiet', 'FETCH_HEAD^{commit}'], { cwd, signal })).trim()
      } else {
        baseRef =
          options.baseRef ||
          (await currentBranch(git, cwd, signal)) ||
          (await git.run(['rev-parse', 'HEAD'], { cwd, signal })).trim()
      }
      if (!(await git.succeeds(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], { cwd, signal }))) {
        throw new Error(`Base ref does not name a commit: ${baseRef}`)
      }
      const { branch, created } = await chooseBranch(git, cwd, options.branch, settings.worktreeBranchPrefix, signal, {
        forceNew: Boolean(options.fetchRef),
        allowFallback: Boolean(options.fetchRef) || Boolean(options.allowBranchFallback)
      })

      const worktreePath = path.join(
        activeWorktreesRoot,
        repoBucket(repo.root, repo.commonDir),
        `${slug(branch, 'branch', 40)}-${randomBytes(4).toString('hex')}`
      )
      try {
        await mkdir(path.dirname(worktreePath), { recursive: true })
        onProgress({ stageKey: 'worktree.progress.creating' })
        await git.run(
          created
            ? ['worktree', 'add', '--quiet', '-b', branch, worktreePath, baseRef]
            : ['worktree', 'add', '--quiet', worktreePath, branch],
          { cwd, signal, timeoutMs: 120_000, skipHooks: true }
        )
      } catch (error) {
        if (await isInside(activeWorktreesRoot, worktreePath)) {
          await git.run(['worktree', 'remove', '--force', worktreePath], { cwd, timeoutMs: 30_000 }).catch(() => {})
          await rm(worktreePath, { recursive: true, force: true }).catch(() => {})
        }
        await git.run(['worktree', 'prune'], { cwd, timeoutMs: 30_000 }).catch(() => {})
        if (created) {
          await git.run(['branch', '-D', branch], { cwd, timeoutMs: 30_000 }).catch(() => {})
        }
        throw error
      }

      return {
        path: worktreePath,
        name: `${path.basename(repo.root)} (${branch})`,
        state: {
          repoRoot: repo.root,
          commonDir: repo.commonDir,
          branch,
          baseRef,
          branchCreatedByCherry: created,
          managedRoot: activeWorktreesRoot
        }
      }
    },

    async rollback({ path: worktreePath, state }) {
      await assertInsideManagedRoot(worktreePath, state)
      await runInRepo(state, ['worktree', 'remove', '--force', worktreePath]).catch(async (error: unknown) => {
        logger.warn('git worktree remove failed during rollback; deleting the directory', { worktreePath, error })
        await rm(worktreePath, { recursive: true, force: true })
        await runInRepo(state, ['worktree', 'prune']).catch(() => {})
      })
      if (state.branchCreatedByCherry) {
        await runInRepo(state, ['branch', '-D', state.branch]).catch((error: unknown) => {
          logger.warn('Failed to delete the branch of a rolled-back worktree', { branch: state.branch, error })
        })
      }
    },

    async inspectRelease({ path: worktreePath, state }, { signal }) {
      const risks: WorkspaceEnvironmentReleaseRisk[] = []
      let branchIsSafe = false
      const settings = await loadSettings()
      if (await isDirectory(worktreePath)) {
        const { changed } = parseStatus(
          await git.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: worktreePath, signal })
        )
        if (changed > 0) risks.push({ messageKey: 'worktree.risk.uncommitted', params: { count: changed } })
        const merged = await git.succeeds(['merge-base', '--is-ancestor', 'HEAD', state.baseRef], {
          cwd: worktreePath,
          signal
        })
        const unpushed = merged ? 0 : await countUnpushed(git, worktreePath, state.baseRef, signal)
        if (unpushed > 0) risks.push({ messageKey: 'worktree.risk.unpushed', params: { count: unpushed } })
        branchIsSafe = risks.length === 0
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
      if (await isDirectory(worktreePath)) {
        await runInRepo(state, ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath])
      } else {
        await runInRepo(state, ['worktree', 'prune'])
      }
      if (options[DELETE_BRANCH_OPTION] && state.branchCreatedByCherry) {
        await runInRepo(state, ['branch', force ? '-D' : '-d', state.branch]).catch((error: unknown) => {
          logger.warn('Failed to delete the worktree branch', { branch: state.branch, error })
        })
      }
    }
  }

  async function assertInsideManagedRoot(worktreePath: string, state?: WorktreeState): Promise<void> {
    const settings = await loadSettings()
    const activeWorktreesRoot = resolveWorktreesRoot(worktreesRoot, settings.worktreeRootDir)
    const allowedRoots = [activeWorktreesRoot, worktreesRoot, ...(legacyWorktreesRoot ? [legacyWorktreesRoot] : [])]
    if (state?.managedRoot && (await isSafeManagedRoot(state.managedRoot))) {
      allowedRoots.push(state.managedRoot)
    }
    for (const root of allowedRoots) {
      if (await isInside(root, worktreePath)) return
    }
    throw new Error(`Refusing to remove a worktree outside ${activeWorktreesRoot}: ${worktreePath}`)
  }

  /** Runs in the main checkout, or against the shared `.git` directory once that checkout is gone. */
  async function runInRepo(state: WorktreeState, args: readonly string[]): Promise<string> {
    if (await isDirectory(state.repoRoot)) return git.run(args, { cwd: state.repoRoot, timeoutMs: 120_000 })
    await mkdir(worktreesRoot, { recursive: true })
    return git.run([`--git-dir=${state.commonDir}`, ...args], { cwd: worktreesRoot, timeoutMs: 120_000 })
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
  if (!value || value.startsWith('-') || value.includes('..') || hasControlOrWhitespace(value)) {
    throw new Error(`Invalid ${label}: ${value}`)
  }
}

async function chooseBranch(
  git: Git,
  cwd: string,
  requested: string | undefined,
  prefix: string,
  signal: AbortSignal,
  opts?: { readonly forceNew?: boolean; readonly allowFallback?: boolean }
): Promise<{ branch: string; created: boolean }> {
  const checkedOut = parseCheckedOutBranches(await git.run(['worktree', 'list', '--porcelain'], { cwd, signal }))
  const exists = (branch: string) =>
    git.succeeds(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd, signal })

  if (!requested) {
    const candidatePrefix = prefix || 'cherry/'
    const testCandidate = `${candidatePrefix}worktree-${randomBytes(3).toString('hex')}`
    const effectivePrefix = (await git.succeeds(['check-ref-format', '--branch', testCandidate], { cwd, signal }))
      ? `${candidatePrefix}worktree-`
      : 'cherry/worktree-'
    let branch = `${effectivePrefix}${randomBytes(3).toString('hex')}`
    while (checkedOut.has(branch) || (await exists(branch)))
      branch = `${effectivePrefix}${randomBytes(3).toString('hex')}`
    return { branch, created: true }
  }
  if (!(await git.succeeds(['check-ref-format', '--branch', requested], { cwd, signal }))) {
    throw new Error(`Invalid branch name: ${requested}`)
  }
  const pickUniqueFallback = async () => {
    let candidate = `${requested}-${randomBytes(3).toString('hex')}`
    while (checkedOut.has(candidate) || (await exists(candidate))) {
      candidate = `${requested}-${randomBytes(3).toString('hex')}`
    }
    return { branch: candidate, created: true }
  }
  if (opts?.forceNew) {
    if (!checkedOut.has(requested) && !(await exists(requested))) {
      return { branch: requested, created: true }
    }
    if (!opts.allowFallback) {
      throw new Error(`Branch ${requested} is unavailable for a new worktree`)
    }
    return pickUniqueFallback()
  }
  if (checkedOut.has(requested)) {
    if (opts?.allowFallback) return pickUniqueFallback()
    throw new Error(`Branch ${requested} is already checked out in another worktree`)
  }
  return { branch: requested, created: !(await exists(requested)) }
}

async function countUnpushed(git: Git, cwd: string, baseRef: string, signal: AbortSignal): Promise<number> {
  for (const range of ['@{upstream}..HEAD', `${baseRef}..HEAD`]) {
    try {
      const count = Number.parseInt((await git.run(['rev-list', '--count', range], { cwd, signal })).trim(), 10)
      if (Number.isFinite(count)) return count
    } catch (error) {
      if (!(error instanceof GitCommandError)) throw error
    }
  }
  // Neither the upstream nor the base ref resolves: treat the branch as holding unpushed work.
  return 1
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
    if (line.startsWith('branch refs/heads/')) branches.add(line.slice('branch refs/heads/'.length).trim())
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

async function isSafeManagedRoot(candidate: string): Promise<boolean> {
  const trimmed = candidate.trim()
  if (!trimmed) return false
  const resolved = path.resolve(trimmed)
  if (path.parse(resolved).root === resolved) return false
  const canonical = await canonicalizePath(resolved)
  return path.parse(canonical).root !== canonical
}

async function isInside(root: string, target: string): Promise<boolean> {
  const resolvedRoot = await canonicalizePath(root)
  const resolvedTarget = await canonicalizePath(target)
  const relative = path.relative(resolvedRoot, resolvedTarget)
  return relative !== '' && relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative)
}
