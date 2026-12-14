import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import * as z from 'zod'

import type { ServerPluginLogger } from '@cherrystudio/plugin-sdk/server'
import type {
  AgentWorkspaceProvisioner,
  WorkspaceEnvironmentReleaseOption,
  WorkspaceEnvironmentReleaseRisk
} from '@cherrystudio/plugin-sdk/server/agent'

import { type Git, GitCommandError } from './git'
import { currentHeadRef, readRepo } from './repo'
import { DEFAULT_VCS_SETTINGS, resolveWorktreesRoot, type VcsPluginSettings } from './settings'

const OptionsSchema = z.object({
  branch: z.string().trim().max(200).optional(),
  baseRef: z.string().trim().max(200).optional()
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

      const baseRef =
        options.baseRef ||
        (await currentHeadRef(git, cwd, signal)) ||
        (await git.run(['rev-parse', 'HEAD'], { cwd, signal })).trim()
      const baseCommitOid = (
        await git.run(['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], { cwd, signal }).catch(() => '')
      ).trim()
      if (!baseCommitOid) {
        throw new Error(`Base ref does not name a commit: ${baseRef}`)
      }
      const { branch, created } = await chooseBranch(git, cwd, options.branch, settings.worktreeBranchPrefix, signal)

      const worktreePath = path.join(
        canonicalWorktreesRoot,
        repoBucket(repo.root, repo.commonDir),
        `${slug(branch, 'branch', 40)}-${randomBytes(4).toString('hex')}`
      )
      let branchOwnedByInvocation = false
      try {
        await mkdir(path.dirname(worktreePath), { recursive: true })
        if (created) {
          // Zero old-oid fails atomically if another process creates `branch` first.
          await git.run(['update-ref', `refs/heads/${branch}`, baseCommitOid, '0'.repeat(baseCommitOid.length)], {
            cwd,
            signal,
            timeoutMs: 30_000
          })
          branchOwnedByInvocation = true
          onProgress({ stageKey: 'worktree.progress.creating' })
          await git.run(['worktree', 'add', '-B', branch, worktreePath, baseCommitOid], {
            cwd,
            signal,
            timeoutMs: 120_000
          })
        } else {
          onProgress({ stageKey: 'worktree.progress.creating' })
          await git.run(['worktree', 'add', worktreePath, branch], { cwd, signal, timeoutMs: 120_000 })
        }
      } catch (error) {
        if (await isInside(canonicalWorktreesRoot, worktreePath)) {
          await git.run(['worktree', 'remove', '--force', worktreePath], { cwd, timeoutMs: 30_000 }).catch(() => {})
          await rm(worktreePath, { recursive: true, force: true }).catch(() => {})
        }
        await removeRegisteredWorktreeAdminDir(repo.commonDir, [worktreePath]).catch(() => {})
        if (branchOwnedByInvocation) {
          await git
            .run(['update-ref', '-d', `refs/heads/${branch}`, baseCommitOid], { cwd, timeoutMs: 30_000 })
            .catch(() => {})
        }
        throw error
      }

      const canonicalWorktreePath = await realpath(worktreePath).catch(() => worktreePath)
      return {
        path: canonicalWorktreePath,
        name: `${path.basename(repo.root)} (${branch})`,
        state: {
          repoRoot: repo.root,
          commonDir: repo.commonDir,
          branch,
          baseRef,
          branchCreatedByCherry: created,
          managedRoot: canonicalWorktreesRoot
        }
      }
    },

    async rollback({ path: worktreePath, state }) {
      await assertInsideManagedRoot(worktreePath, state)
      await runInRepo(state, ['worktree', 'remove', '--force', worktreePath]).catch(async (error: unknown) => {
        logger.warn('git worktree remove failed during rollback; deleting the directory', {
          worktreePath,
          error
        })
        await rm(worktreePath, { recursive: true, force: true })
        await removeRegisteredWorktreeAdminDir(state.commonDir, [worktreePath])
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
        const [{ changed }, initializedSubmodules, merged] = await Promise.all([
          git
            .run(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], {
              cwd: worktreePath,
              signal
            })
            .then(parseStatus),
          countInitializedSubmodules(git, worktreePath, signal),
          git.succeeds(['merge-base', '--is-ancestor', 'HEAD', state.baseRef], {
            cwd: worktreePath,
            signal
          })
        ])
        if (changed > 0) risks.push({ messageKey: 'worktree.risk.uncommitted', params: { count: changed } })
        if (initializedSubmodules > 0) {
          risks.push({ messageKey: 'worktree.risk.submodules', params: { count: initializedSubmodules } })
        }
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
        await removeRegisteredWorktreeAdminDir(state.commonDir, [worktreePath])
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
          const mergedIntoBase = await runInRepoSucceeds(state, [
            'merge-base',
            '--is-ancestor',
            `refs/heads/${state.branch}`,
            state.baseRef
          ])
          const mergedIntoUpstream = mergedIntoBase
            ? true
            : await runInRepoSucceeds(state, [
                'merge-base',
                '--is-ancestor',
                `refs/heads/${state.branch}`,
                `${state.branch}@{upstream}`
              ])
          try {
            await runInRepo(state, [
              'branch',
              force || mergedIntoBase || mergedIntoUpstream ? '-D' : '-d',
              state.branch
            ])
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

  /** Runs in the main checkout, or against the shared `.git` directory once that checkout is gone. */
  async function runInRepo(state: WorktreeState, args: readonly string[]): Promise<string> {
    if (await isDirectory(state.repoRoot)) return git.run(args, { cwd: state.repoRoot, timeoutMs: 120_000 })
    if (await isDirectory(state.commonDir)) {
      return git.run([`--git-dir=${state.commonDir}`, ...args], { cwd: state.commonDir, timeoutMs: 120_000 })
    }
    throw new Error(`Shared Git directory not found: ${state.commonDir}`)
  }

  async function runInRepoSucceeds(state: WorktreeState, args: readonly string[]): Promise<boolean> {
    try {
      await runInRepo(state, args)
      return true
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode !== null) return false
      throw error
    }
  }
}

async function chooseBranch(
  git: Git,
  cwd: string,
  requested: string | undefined,
  prefix: string,
  signal: AbortSignal
): Promise<{ branch: string; created: boolean }> {
  const checkedOut = parseCheckedOutBranches(await git.run(['worktree', 'list', '--porcelain'], { cwd, signal }))
  const exists = (branch: string) =>
    git.succeeds(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd, signal })

  if (!requested) {
    const candidatePrefix = prefix || 'cherry/'
    const testCandidate = `${candidatePrefix}worktree-${randomBytes(3).toString('hex')}`
    const effectivePrefix = (await git.succeeds(['check-ref-format', `refs/heads/${testCandidate}`], { cwd, signal }))
      ? `${candidatePrefix}worktree-`
      : 'cherry/worktree-'
    let branch = `${effectivePrefix}${randomBytes(3).toString('hex')}`
    while (checkedOut.has(branch) || (await exists(branch)))
      branch = `${effectivePrefix}${randomBytes(3).toString('hex')}`
    return { branch, created: true }
  }
  const hasControlOrWhitespace =
    /\s/.test(requested) || [...requested].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
  if (
    hasControlOrWhitespace ||
    requested.startsWith('-') ||
    requested.startsWith('/') ||
    requested.endsWith('/') ||
    requested === 'HEAD' ||
    requested === '@' ||
    requested.includes('@{') ||
    requested.includes('..') ||
    !(await git.succeeds(['check-ref-format', `refs/heads/${requested}`], { cwd, signal }))
  ) {
    throw new Error(`Invalid branch name: ${requested}`)
  }
  if (checkedOut.has(requested)) throw new Error(`Branch ${requested} is already checked out in another worktree`)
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

async function countInitializedSubmodules(git: Git, worktreePath: string, signal: AbortSignal): Promise<number> {
  let stdout: string
  try {
    stdout = await git.run(['ls-files', '--stage', '-z'], { cwd: worktreePath, signal })
  } catch (error) {
    if (error instanceof GitCommandError) return 0
    throw error
  }
  const subPaths: string[] = []
  for (const entry of stdout.split('\0')) {
    if (!entry) continue
    const match = /^160000 [0-9a-f]+ \d+\t(.+)$/.exec(entry)
    if (match?.[1]) subPaths.push(match[1])
  }
  if (subPaths.length === 0) return 0
  const checks = await Promise.all(
    subPaths.map((subPath) =>
      stat(path.join(worktreePath, subPath, '.git')).then(
        () => true,
        () => false
      )
    )
  )
  return checks.filter(Boolean).length
}

/** Removes only `.git/worktrees/<name>` entries targeting `candidatePaths`, leaving disconnected sibling worktrees intact. */
async function removeRegisteredWorktreeAdminDir(commonDir: string, candidatePaths: readonly string[]): Promise<void> {
  const worktreesAdminRoot = path.join(commonDir, 'worktrees')
  let entries
  try {
    entries = await readdir(worktreesAdminRoot, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const targets = new Set<string>()
  for (const candidate of candidatePaths) {
    targets.add(path.resolve(candidate))
    targets.add(await canonicalizePath(candidate))
  }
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
      await rm(adminDir, { recursive: true, force: true })
    }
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
