import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

import type { ServerPluginContext } from '@cherrystudio/plugin-sdk/server'

const execFileAsync = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_BUFFER = 10 * 1024 * 1024
const MACOS_GIT_SHIM = '/usr/bin/git'

// Inherited repository-selection variables from a user's login shell override `cwd`-based repo discovery.
const GIT_REPO_SELECTOR_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_SUPER_PREFIX',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM'
])

function sanitizeGitEnv(shellEnv: Readonly<Record<string, string>>): Record<string, string> {
  const sanitized: Record<string, string> = {}
  for (const [key, value] of Object.entries(shellEnv)) {
    if (!GIT_REPO_SELECTOR_ENV_KEYS.has(key.toUpperCase())) {
      sanitized[key] = value
    }
  }
  sanitized.GIT_TERMINAL_PROMPT = '0'
  sanitized.GIT_OPTIONAL_LOCKS = '0'
  sanitized.LC_ALL = 'C'
  return sanitized
}

export type GitUnavailableReason = 'not_found' | 'macos_clt_missing'

export class GitUnavailableError extends Error {
  constructor(readonly reason: GitUnavailableReason) {
    super(
      reason === 'macos_clt_missing'
        ? 'Git is unavailable because macOS Command Line Tools are not installed'
        : 'Git executable was not found'
    )
    this.name = 'GitUnavailableError'
  }
}

export class GitCommandError extends Error {
  constructor(
    message: string,
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly stderr: string,
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = 'GitCommandError'
  }
}

export interface GitExecOptions {
  readonly cwd: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

export interface Git {
  /** Runs `git` non-interactively and returns stdout; throws `GitCommandError` on a non-zero exit. */
  run(args: readonly string[], options: GitExecOptions): Promise<string>
  /** Like `run`, but returns `false` instead of throwing when git exits non-zero. */
  succeeds(args: readonly string[], options: GitExecOptions): Promise<boolean>
}

type System = ServerPluginContext['system']

export interface CreateGitOptions {
  readonly getExecutableOverride?: () => Promise<string | undefined>
}

/**
 * Git runner over the host's shell environment. Resolution is cached once it
 * succeeds; on macOS the `/usr/bin/git` shim is used only when Command Line
 * Tools are installed, so a missing install never opens the OS install dialog.
 */
export function createGit(system: System, platform: NodeJS.Platform = process.platform, opts?: CreateGitOptions): Git {
  let resolved: Promise<string> | null = null

  async function guardMacOsShim(executable: string, signal?: AbortSignal): Promise<string> {
    if (platform === 'darwin' && (await isMacOsShim(executable))) {
      const cltInstalled = await execFileAsync('/usr/bin/xcode-select', ['-p'], { timeout: 3000, signal }).then(
        () => true,
        () => false
      )
      if (!cltInstalled) throw new GitUnavailableError('macos_clt_missing')
    }
    return executable
  }

  async function resolveExecutable(signal?: AbortSignal): Promise<string> {
    const executable = await system.findExecutable('git', signal)
    if (!executable) throw new GitUnavailableError('not_found')
    return guardMacOsShim(executable, signal)
  }

  async function run(args: readonly string[], options: GitExecOptions): Promise<string> {
    options.signal?.throwIfAborted()
    const override = (await opts?.getExecutableOverride?.())?.trim()
    const executablePromise = override
      ? guardMacOsShim(override, options.signal)
      : (resolved ??= resolveExecutable(options.signal).catch((error: unknown) => {
          resolved = null
          throw error
        }))
    const [executable, shellEnv] = await Promise.all([executablePromise, system.shellEnv(options.signal)])
    const finalArgs = platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : [...args]
    try {
      const { stdout } = await execFileAsync(executable, finalArgs, {
        cwd: options.cwd,
        env: sanitizeGitEnv(shellEnv),
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
        signal: options.signal,
        windowsHide: true,
        encoding: 'utf8'
      })
      return stdout
    } catch (error) {
      if (options.signal?.aborted) throw error
      const failure = error as { code?: unknown; stderr?: unknown; message?: string }
      const stderr = typeof failure.stderr === 'string' ? failure.stderr.trim() : ''
      throw new GitCommandError(
        `git ${args.join(' ')} failed: ${stderr || failure.message || 'unknown error'}`,
        args,
        typeof failure.code === 'number' ? failure.code : null,
        stderr,
        { cause: error }
      )
    }
  }

  async function succeeds(args: readonly string[], options: GitExecOptions): Promise<boolean> {
    try {
      await run(args, options)
      return true
    } catch (error) {
      if (error instanceof GitCommandError && error.exitCode !== null) return false
      throw error
    }
  }

  return { run, succeeds }
}

async function isMacOsShim(executable: string): Promise<boolean> {
  if (path.posix.normalize(executable) === MACOS_GIT_SHIM) return true
  return (await realpath(executable).catch(() => executable)) === MACOS_GIT_SHIM
}
