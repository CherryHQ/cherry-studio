import { constants as fsConstants } from 'node:fs'
import { copyFile, lstat, mkdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import { type GitCli, gitCli as defaultGitCli } from './gitCli'
import { GitCommandError } from './gitTypes'
import { isPathStrictlyInside } from './worktreePath'

export const WORKTREE_INCLUDE_FILENAME = '.worktreeinclude'
export const DEFAULT_MAX_INCLUDE_FILES = 2_000
export const DEFAULT_MAX_INCLUDE_BYTES = 200 * 1024 * 1024
export const DEFAULT_INCLUDE_TIMEOUT_MS = 30_000

const CHECK_IGNORE_BATCH_SIZE = 200

export type WorktreeIncludeTruncatedReason = 'max_files' | 'max_bytes' | 'timeout' | 'aborted'

export interface WorktreeIncludeResult {
  copiedCount: number
  copiedBytes: number
  copiedPaths: string[]
  skippedCount: number
  truncated: boolean
  truncatedReason?: WorktreeIncludeTruncatedReason
  warnings: string[]
}

export interface CopyWorktreeIncludesOptions {
  repoRoot: string
  worktreePath: string
  gitCli?: GitCli
  signal?: AbortSignal
  maxFiles?: number
  maxBytes?: number
  timeoutMs?: number
}

function isSafeRelativeRepoPath(relPath: string): boolean {
  if (!relPath || path.isAbsolute(relPath)) return false
  const parts = relPath.split(/[\\/]/u)
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false
  return parts[0] !== '.git'
}

/**
 * Copy git-ignored files selected by `.worktreeinclude` from `repoRoot` into a
 * freshly created `worktreePath`, enforcing path containment, non-overwrite,
 * file-count, byte-size, and timeout bounds.
 */
export async function copyWorktreeIncludes(options: CopyWorktreeIncludesOptions): Promise<WorktreeIncludeResult> {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_INCLUDE_FILES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_INCLUDE_BYTES
  const timeoutMs = options.timeoutMs ?? DEFAULT_INCLUDE_TIMEOUT_MS
  const git = options.gitCli ?? defaultGitCli

  const result: WorktreeIncludeResult = {
    copiedCount: 0,
    copiedBytes: 0,
    copiedPaths: [],
    skippedCount: 0,
    truncated: false,
    warnings: []
  }

  const includeFilePath = path.join(options.repoRoot, WORKTREE_INCLUDE_FILENAME)
  let includeLstat
  try {
    includeLstat = await lstat(includeFilePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return result
    throw error
  }

  const realRepoRoot = await realpath(options.repoRoot)
  const realWorktreeRoot = await realpath(options.worktreePath)

  if (includeLstat.isSymbolicLink()) {
    const realInclude = await realpath(includeFilePath).catch(() => null)
    if (!realInclude || !isPathStrictlyInside(realRepoRoot, realInclude)) {
      result.warnings.push('Skipped .worktreeinclude because its symlink target escapes the repository root')
      return result
    }
    const targetStat = await stat(realInclude).catch(() => null)
    if (!targetStat?.isFile()) return result
  } else if (!includeLstat.isFile()) {
    return result
  }

  if (options.signal?.aborted) {
    result.truncated = true
    result.truncatedReason = 'aborted'
    return result
  }

  const controller = new AbortController()
  let timedOut = false
  const onParentAbort = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', onParentAbort, { once: true })
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          controller.abort(new Error('worktreeinclude timeout'))
        }, timeoutMs)
      : undefined

  try {
    const candidates: string[] = []
    await git.streamNullDelimited(
      ['ls-files', '--others', '--ignored', `--exclude-from=${WORKTREE_INCLUDE_FILENAME}`, '-z'],
      { cwd: realRepoRoot, signal: controller.signal, timeoutMs, optionalLocksDisabled: true },
      (entry) => {
        if (!isSafeRelativeRepoPath(entry)) {
          result.skippedCount++
          return true
        }
        candidates.push(entry)
        if (candidates.length >= maxFiles) {
          result.truncated = true
          result.truncatedReason = 'max_files'
          return false
        }
        return true
      }
    )

    if (candidates.length === 0) return result

    // Confirm with git check-ignore so included paths remain strictly git-ignored artifacts.
    const verifiedPaths: string[] = []
    for (let i = 0; i < candidates.length; i += CHECK_IGNORE_BATCH_SIZE) {
      if (controller.signal.aborted) break
      const batch = candidates.slice(i, i + CHECK_IGNORE_BATCH_SIZE)
      const check = await git.execWithStdin(['check-ignore', '-z', '--stdin'], {
        cwd: realRepoRoot,
        stdin: `${batch.join('\0')}\0`,
        allowedExitCodes: [0, 1],
        signal: controller.signal,
        timeoutMs,
        optionalLocksDisabled: true
      })
      if (check.exitCode === 0 && check.stdout) {
        for (const item of check.stdout.split('\0')) {
          if (item && isSafeRelativeRepoPath(item)) verifiedPaths.push(item)
        }
      }
    }

    for (const relPath of verifiedPaths) {
      if (controller.signal.aborted) {
        result.truncated = true
        result.truncatedReason = timedOut ? 'timeout' : 'aborted'
        break
      }
      if (result.copiedCount >= maxFiles) {
        result.truncated = true
        result.truncatedReason = 'max_files'
        break
      }

      const srcPath = path.join(realRepoRoot, relPath)
      let srcLstat
      try {
        srcLstat = await lstat(srcPath)
      } catch {
        result.skippedCount++
        continue
      }

      let realSrc = srcPath
      let fileStat = srcLstat
      if (srcLstat.isSymbolicLink()) {
        try {
          realSrc = await realpath(srcPath)
        } catch {
          result.skippedCount++
          continue
        }
        if (!isPathStrictlyInside(realRepoRoot, realSrc)) {
          result.skippedCount++
          result.warnings.push(`Skipped symlink escaping repository: ${relPath}`)
          continue
        }
        fileStat = await stat(realSrc).catch(() => srcLstat)
      }

      if (!fileStat.isFile()) {
        result.skippedCount++
        continue
      }

      if (result.copiedBytes + fileStat.size > maxBytes) {
        result.truncated = true
        result.truncatedReason = 'max_bytes'
        result.warnings.push(`Stopped copying .worktreeinclude entries after reaching ${maxBytes} byte cap`)
        break
      }

      const destPath = path.join(realWorktreeRoot, relPath)
      if (!isPathStrictlyInside(realWorktreeRoot, destPath)) {
        result.skippedCount++
        continue
      }

      const destParent = path.dirname(destPath)
      await mkdir(destParent, { recursive: true })
      const realDestParent = await realpath(destParent)
      if (realDestParent !== realWorktreeRoot && !isPathStrictlyInside(realWorktreeRoot, realDestParent)) {
        result.skippedCount++
        result.warnings.push(`Skipped destination outside worktree root: ${relPath}`)
        continue
      }

      try {
        await copyFile(realSrc, destPath, fsConstants.COPYFILE_EXCL)
        result.copiedCount++
        result.copiedBytes += fileStat.size
        result.copiedPaths.push(relPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          result.skippedCount++
          continue
        }
        throw error
      }
    }

    return result
  } catch (error) {
    if (error instanceof GitCommandError && (error.code === 'aborted' || error.code === 'timeout')) {
      result.truncated = true
      result.truncatedReason = timedOut || error.code === 'timeout' ? 'timeout' : 'aborted'
      result.warnings.push(
        result.truncatedReason === 'timeout'
          ? 'Stopped copying .worktreeinclude files due to timeout'
          : 'Stopped copying .worktreeinclude files due to cancellation'
      )
      return result
    }
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    options.signal?.removeEventListener('abort', onParentAbort)
  }
}
