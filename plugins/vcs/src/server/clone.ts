import { mkdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'

import { isValidGitBranchName, parseGitRemoteUrl } from '../remoteUrl'
import { type Git, GitCommandError, GitUnavailableError } from './git'

const CLONE_TIMEOUT_MS = 180_000

export interface CloneGitRepositoryInput {
  readonly url: string
  readonly branch?: string
  readonly reposRoot: string
  readonly signal?: AbortSignal
}

export interface CloneGitRepositoryResult {
  readonly path: string
  readonly reused: boolean
  readonly defaultName: string
}

function isWithinRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target)
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'CanceledError')
}

export async function cloneGitRepository(git: Git, input: CloneGitRepositoryInput): Promise<CloneGitRepositoryResult> {
  const parsed = parseGitRemoteUrl(input.url)
  if (!parsed) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid Git remote URL: "${input.url}"`, {
      outcome: 'not-dispatched'
    })
  }

  const branch = input.branch?.trim() || undefined
  if (branch && !isValidGitBranchName(branch)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, `Invalid Git branch name: "${input.branch}"`, {
      outcome: 'not-dispatched'
    })
  }

  const resolvedRoot = path.resolve(input.reposRoot)
  if (!input.reposRoot.trim() || !path.isAbsolute(resolvedRoot)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Repository storage directory must be an absolute path', {
      outcome: 'not-dispatched'
    })
  }

  const targetDir = path.resolve(resolvedRoot, ...parsed.relativeTargetSegments)
  if (!isWithinRoot(resolvedRoot, targetDir)) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Repository clone target escapes storage root', {
      outcome: 'not-dispatched'
    })
  }

  let existingStat: Awaited<ReturnType<typeof stat>> | null = null
  try {
    existingStat = await stat(targetDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
  }

  if (existingStat) {
    if (!existingStat.isDirectory()) {
      throw new PluginError(PluginErrorCode.CONFLICT, `Target path "${targetDir}" exists and is not a directory`, {
        outcome: 'not-dispatched'
      })
    }
    const readOriginUrl = async (args: readonly string[]) =>
      git
        .run(args, { cwd: targetDir, signal: input.signal })
        .then((out) => parseGitRemoteUrl(out))
        .catch((error) => {
          if (isAbortLikeError(error, input.signal)) throw error
          return null
        })

    const existingRemote =
      (await readOriginUrl(['config', '--get', 'remote.origin.url'])) ??
      (await readOriginUrl(['remote', 'get-url', 'origin']))

    if (existingRemote && existingRemote.canonicalKey === parsed.canonicalKey) {
      return {
        path: targetDir,
        reused: true,
        defaultName: parsed.repoName
      }
    }

    throw new PluginError(
      PluginErrorCode.CONFLICT,
      `Target directory "${targetDir}" already exists for another repository`,
      { outcome: 'not-dispatched' }
    )
  }

  await mkdir(path.dirname(targetDir), { recursive: true })
  const args = ['clone']
  if (branch) {
    args.push('--branch', branch)
  }
  args.push('--', parsed.url, targetDir)

  try {
    await git.run(args, {
      cwd: path.dirname(targetDir),
      signal: input.signal,
      timeoutMs: CLONE_TIMEOUT_MS
    })
    return {
      path: targetDir,
      reused: false,
      defaultName: parsed.repoName
    }
  } catch (error) {
    await rm(targetDir, { recursive: true, force: true }).catch(() => undefined)
    if (error instanceof PluginError) throw error
    if (isAbortLikeError(error, input.signal)) {
      throw new PluginError(PluginErrorCode.CANCELLED, 'Repository clone was cancelled', {
        outcome: 'unknown',
        cause: error
      })
    }
    if (error instanceof GitUnavailableError) {
      throw new PluginError(PluginErrorCode.UNAVAILABLE, error.message, {
        outcome: 'not-dispatched',
        cause: error
      })
    }
    if (error instanceof GitCommandError) {
      throw new PluginError(PluginErrorCode.INTERNAL, error.stderr || error.message, {
        outcome: 'unknown',
        cause: error
      })
    }
    throw error
  }
}
