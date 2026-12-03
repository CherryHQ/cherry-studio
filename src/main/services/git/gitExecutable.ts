import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import { getBundledGitPath } from '@main/utils/bundledGit'
import { findCommandInShellEnv, findExecutable, type FindExecutableOptions } from '@main/utils/commandResolver'
import { getShellEnv } from '@main/utils/shellEnv'

import type { GitExecutableResolution, GitExecutableSource } from './gitTypes'

const execFileAsync = promisify(execFile)
const MACOS_GIT_SHIM = '/usr/bin/git'
const XCODE_SELECT_BIN = '/usr/bin/xcode-select'
const XCODE_CHECK_TIMEOUT_MS = 3000

export interface GitExecutableResolverDeps {
  platform?: NodeJS.Platform
  getShellEnv?: (signal?: AbortSignal) => Promise<Record<string, string>>
  findCommandInShellEnv?: (
    command: string,
    loginShellEnv: Record<string, string>,
    signal?: AbortSignal
  ) => Promise<string | null>
  findExecutable?: (name: string, options?: FindExecutableOptions) => string | null
  getBundledGitPath?: () => string | null
  checkMacOsClt?: (signal?: AbortSignal) => Promise<boolean>
  realpath?: (filePath: string) => Promise<string>
}

export interface GitExecutableResolver {
  resolve: (signal?: AbortSignal) => Promise<GitExecutableResolution>
  reset: () => void
}

async function defaultCheckMacOsClt(signal?: AbortSignal): Promise<boolean> {
  try {
    await execFileAsync(XCODE_SELECT_BIN, ['-p'], {
      timeout: XCODE_CHECK_TIMEOUT_MS,
      signal,
      encoding: 'utf8'
    })
    return true
  } catch (error) {
    if (signal?.aborted) throw error
    return false
  }
}

async function isMacOsSystemShim(
  executablePath: string,
  resolveRealPath: (filePath: string) => Promise<string>
): Promise<boolean> {
  if (path.posix.normalize(executablePath) === MACOS_GIT_SHIM) return true
  try {
    return (await resolveRealPath(executablePath)) === MACOS_GIT_SHIM
  } catch {
    return false
  }
}

/**
 * Create a cross-platform `git` executable resolver with injectable dependencies.
 * Caches positive resolutions only, and gates macOS `/usr/bin/git` with
 * `xcode-select -p` so missing CLT never triggers the OS install dialog.
 */
export function createGitExecutableResolver(deps: GitExecutableResolverDeps = {}): GitExecutableResolver {
  const platform = deps.platform ?? process.platform
  const loadShellEnv = deps.getShellEnv ?? getShellEnv
  const findInShell = deps.findCommandInShellEnv ?? findCommandInShellEnv
  const findWinCommon = deps.findExecutable ?? findExecutable
  const resolveBundled = deps.getBundledGitPath ?? getBundledGitPath
  const checkClt = deps.checkMacOsClt ?? defaultCheckMacOsClt
  const resolveRealPath = deps.realpath ?? ((filePath: string) => realpath(filePath))

  let cachedPositive: Extract<GitExecutableResolution, { available: true }> | null = null

  async function resolve(signal?: AbortSignal): Promise<GitExecutableResolution> {
    signal?.throwIfAborted()
    if (cachedPositive) return cachedPositive

    let shellEnv: Record<string, string>
    try {
      shellEnv = await loadShellEnv(signal)
    } catch (error) {
      if (signal?.aborted) throw error
      shellEnv = Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      )
    }

    let executablePath = await findInShell('git', shellEnv, signal)
    let source: GitExecutableSource = 'shell'

    if (!executablePath && platform === 'win32') {
      const commonWinGit = findWinCommon('git', { env: shellEnv })
      if (commonWinGit) {
        executablePath = commonWinGit
        source = 'windows_common'
      } else {
        const bundledWinGit = resolveBundled()
        if (bundledWinGit) {
          executablePath = bundledWinGit
          source = 'bundled'
        }
      }
    }

    if (!executablePath) {
      return { available: false, reason: 'not_found' }
    }

    if (platform === 'darwin' && (await isMacOsSystemShim(executablePath, resolveRealPath))) {
      const cltReady = await checkClt(signal)
      if (!cltReady) {
        return { available: false, reason: 'macos_clt_missing' }
      }
    }

    cachedPositive = { available: true, executablePath, source }
    return cachedPositive
  }

  return {
    resolve,
    reset: () => {
      cachedPositive = null
    }
  }
}

export const gitExecutableResolver = createGitExecutableResolver()
