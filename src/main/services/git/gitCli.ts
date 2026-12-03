import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { loggerService } from '@logger'
import { getShellEnv } from '@main/utils/shellEnv'

import { type GitExecutableResolver, gitExecutableResolver } from './gitExecutable'
import { GitCommandError, type GitExecOptions, type GitExecResult, type GitExecutableResolution } from './gitTypes'

const logger = loggerService.withContext('GitCli')
const execFileAsync = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024

export interface GitExecFileOptions {
  cwd: string
  env: Record<string, string | undefined>
  timeout: number
  maxBuffer: number
  signal?: AbortSignal
  windowsHide: boolean
  encoding: 'utf8'
}

export type GitExecFileFn = (
  file: string,
  args: readonly string[],
  options: GitExecFileOptions
) => Promise<{ stdout: string; stderr: string }>

export interface GitCliDeps {
  platform?: NodeJS.Platform
  resolver?: GitExecutableResolver
  getShellEnv?: (signal?: AbortSignal) => Promise<Record<string, string>>
  execFile?: GitExecFileFn
}

export interface GitCli {
  isAvailable: (signal?: AbortSignal) => Promise<GitExecutableResolution>
  exec: (args: readonly string[], options: GitExecOptions) => Promise<GitExecResult>
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: GitExecFileOptions
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync(file, [...args], {
    ...options,
    killSignal: 'SIGTERM'
  })
}

function toStringOutput(value: unknown): string {
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  return ''
}

function toGitCommandError(
  error: unknown,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal
): GitCommandError {
  if (error instanceof GitCommandError) return error

  const errObj = error as {
    name?: string
    code?: string | number
    killed?: boolean
    signal?: string
    stdout?: unknown
    stderr?: unknown
    message?: string
  }
  const stdout = toStringOutput(errObj?.stdout)
  const stderr = toStringOutput(errObj?.stderr)

  if (signal?.aborted || errObj?.name === 'AbortError' || errObj?.code === 'ABORT_ERR') {
    return new GitCommandError({
      code: 'aborted',
      message: `Git command aborted: git ${args.join(' ')}`,
      commandArgs: args,
      cwd,
      stdout,
      stderr,
      cause: error
    })
  }

  if (errObj?.code === 'ETIMEDOUT' || (errObj?.killed === true && errObj?.signal === 'SIGTERM')) {
    return new GitCommandError({
      code: 'timeout',
      message: `Git command timed out: git ${args.join(' ')}`,
      commandArgs: args,
      cwd,
      stdout,
      stderr,
      cause: error
    })
  }

  if (typeof errObj?.code === 'number') {
    const detail = stderr.trim() || errObj.message || `exited with code ${errObj.code}`
    return new GitCommandError({
      code: 'non_zero_exit',
      message: `Git command failed (${errObj.code}): ${detail}`,
      commandArgs: args,
      cwd,
      exitCode: errObj.code,
      stdout,
      stderr,
      cause: error
    })
  }

  logger.warn('Git spawn failure', { args, cwd, error })
  return new GitCommandError({
    code: 'spawn_error',
    message: errObj?.message || `Failed to spawn git: git ${args.join(' ')}`,
    commandArgs: args,
    cwd,
    stdout,
    stderr,
    cause: error
  })
}

/**
 * Create a stateless, non-interactive `git` runner with cross-platform
 * executable resolution, timeout/abort handling, and lock-safe defaults.
 */
export function createGitCli(deps: GitCliDeps = {}): GitCli {
  const platform = deps.platform ?? process.platform
  const resolver = deps.resolver ?? gitExecutableResolver
  const loadShellEnv = deps.getShellEnv ?? getShellEnv
  const runExecFile = deps.execFile ?? defaultExecFile

  async function isAvailable(signal?: AbortSignal): Promise<GitExecutableResolution> {
    return resolver.resolve(signal)
  }

  async function exec(args: readonly string[], options: GitExecOptions): Promise<GitExecResult> {
    if (options.signal?.aborted) {
      throw toGitCommandError(options.signal.reason, args, options.cwd, options.signal)
    }

    let resolution: GitExecutableResolution
    try {
      resolution = await resolver.resolve(options.signal)
    } catch (error) {
      throw toGitCommandError(error, args, options.cwd, options.signal)
    }

    if (!resolution.available) {
      throw new GitCommandError({
        code: 'unavailable',
        message:
          resolution.reason === 'macos_clt_missing'
            ? 'Git is unavailable because macOS Command Line Tools are not installed'
            : 'Git executable was not found',
        commandArgs: args,
        cwd: options.cwd,
        unavailableReason: resolution.reason
      })
    }

    let baseEnv: Record<string, string | undefined>
    try {
      baseEnv = await loadShellEnv(options.signal)
    } catch (error) {
      if (options.signal?.aborted) {
        throw toGitCommandError(error, args, options.cwd, options.signal)
      }
      baseEnv = { ...process.env }
    }

    const env: Record<string, string | undefined> = {
      ...baseEnv,
      ...options.env,
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C'
    }
    if (options.optionalLocksDisabled !== false) {
      env.GIT_OPTIONAL_LOCKS = '0'
    }

    const finalArgs = platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : [...args]

    try {
      const { stdout, stderr } = await runExecFile(resolution.executablePath, finalArgs, {
        cwd: options.cwd,
        env,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
        signal: options.signal,
        windowsHide: true,
        encoding: 'utf8'
      })
      return { stdout, stderr, exitCode: 0 }
    } catch (error) {
      throw toGitCommandError(error, args, options.cwd, options.signal)
    }
  }

  return { isAvailable, exec }
}

export const gitCli = createGitCli()
