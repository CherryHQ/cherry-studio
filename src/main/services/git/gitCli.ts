import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

import { loggerService } from '@logger'
import { getShellEnv } from '@main/utils/shellEnv'

import { type GitExecutableResolver, gitExecutableResolver } from './gitExecutable'
import {
  GitCommandError,
  type GitExecOptions,
  type GitExecResult,
  type GitExecWithStdinOptions,
  type GitExecutableResolution
} from './gitTypes'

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
  execWithStdin: (args: readonly string[], options: GitExecWithStdinOptions) => Promise<GitExecResult>
  streamNullDelimited: (
    args: readonly string[],
    options: GitExecOptions,
    onItem: (item: string) => boolean | void
  ) => Promise<{ stoppedEarly: boolean }>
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

  async function prepareInvocation(
    args: readonly string[],
    options: GitExecOptions
  ): Promise<{ executablePath: string; finalArgs: string[]; env: Record<string, string | undefined> }> {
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
    return { executablePath: resolution.executablePath, finalArgs, env }
  }

  async function exec(args: readonly string[], options: GitExecOptions): Promise<GitExecResult> {
    const { executablePath, finalArgs, env } = await prepareInvocation(args, options)

    try {
      const { stdout, stderr } = await runExecFile(executablePath, finalArgs, {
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

  async function execWithStdin(args: readonly string[], options: GitExecWithStdinOptions): Promise<GitExecResult> {
    const { executablePath, finalArgs, env } = await prepareInvocation(args, options)
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER
    const allowedExitCodes = new Set(options.allowedExitCodes ?? [0])

    return new Promise<GitExecResult>((resolve, reject) => {
      const child = spawn(executablePath, finalArgs, {
        cwd: options.cwd,
        env,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      })

      let settled = false
      let timedOut = false
      let stdoutBytes = 0
      let stderrBytes = 0
      const stdoutChunks: Buffer[] = []
      const stderrChunks: Buffer[] = []

      const finish = (err: Error | null, result?: GitExecResult) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        if (err) reject(err)
        else if (result) resolve(result)
      }

      const onAbort = () => {
        child.kill('SIGTERM')
        finish(toGitCommandError(options.signal?.reason, args, options.cwd, options.signal))
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true
              child.kill('SIGTERM')
            }, timeoutMs)
          : undefined

      options.signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length
        if (stdoutBytes > maxBuffer) {
          child.kill('SIGTERM')
          finish(
            new GitCommandError({
              code: 'non_zero_exit',
              message: `Git command stdout exceeded maxBuffer (${maxBuffer} bytes): git ${args.join(' ')}`,
              commandArgs: args,
              cwd: options.cwd,
              stdout: Buffer.concat(stdoutChunks).toString('utf8'),
              stderr: Buffer.concat(stderrChunks).toString('utf8')
            })
          )
          return
        }
        stdoutChunks.push(chunk)
      })

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length
        if (stderrBytes <= maxBuffer) {
          stderrChunks.push(chunk)
        }
      })

      child.on('error', (error) => {
        finish(toGitCommandError(error, args, options.cwd, options.signal))
      })

      child.on('close', (code) => {
        const stdout = Buffer.concat(stdoutChunks).toString('utf8')
        const stderr = Buffer.concat(stderrChunks).toString('utf8')

        if (options.signal?.aborted) {
          finish(toGitCommandError(options.signal.reason, args, options.cwd, options.signal))
          return
        }
        if (timedOut) {
          finish(
            toGitCommandError(
              { code: 'ETIMEDOUT', stdout, stderr, message: 'timed out' },
              args,
              options.cwd,
              options.signal
            )
          )
          return
        }
        const exitCode = code ?? 1
        if (exitCode === 0 || allowedExitCodes.has(exitCode)) {
          finish(null, { stdout, stderr, exitCode })
          return
        }
        finish(
          toGitCommandError(
            { code: exitCode, stdout, stderr, message: stderr.trim() || `exited with code ${exitCode}` },
            args,
            options.cwd,
            options.signal
          )
        )
      })

      child.stdin.on('error', (err: NodeJS.ErrnoException) => {
        // Ignore EPIPE when git exits early without reading all of stdin.
        if (err.code !== 'EPIPE') {
          logger.warn('Git stdin write error', { args, cwd: options.cwd, error: err })
        }
      })
      child.stdin.end(options.stdin, 'utf8')
    })
  }

  async function streamNullDelimited(
    args: readonly string[],
    options: GitExecOptions,
    onItem: (item: string) => boolean | void
  ): Promise<{ stoppedEarly: boolean }> {
    const { executablePath, finalArgs, env } = await prepareInvocation(args, options)
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER

    return new Promise<{ stoppedEarly: boolean }>((resolve, reject) => {
      const child = spawn(executablePath, finalArgs, {
        cwd: options.cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })

      let settled = false
      let timedOut = false
      let stoppedEarly = false
      let remainder: Buffer = Buffer.alloc(0)
      let stderrBytes = 0
      const stderrChunks: Buffer[] = []

      const finish = (err: Error | null, result?: { stoppedEarly: boolean }) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        if (err) reject(err)
        else if (result) resolve(result)
      }

      const onAbort = () => {
        child.kill('SIGTERM')
        finish(toGitCommandError(options.signal?.reason, args, options.cwd, options.signal))
      }

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true
              child.kill('SIGTERM')
            }, timeoutMs)
          : undefined

      options.signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout.on('data', (chunk: Buffer) => {
        if (settled || stoppedEarly) return
        remainder = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk
        let offset = 0
        let sepIndex = remainder.indexOf(0, offset)
        while (sepIndex !== -1) {
          const item = remainder.subarray(offset, sepIndex).toString('utf8')
          offset = sepIndex + 1
          if (item.length > 0) {
            const shouldContinue = onItem(item)
            if (shouldContinue === false) {
              stoppedEarly = true
              child.kill('SIGTERM')
              remainder = Buffer.alloc(0)
              return
            }
          }
          sepIndex = remainder.indexOf(0, offset)
        }
        remainder = offset > 0 ? remainder.subarray(offset) : remainder
      })

      child.stderr.on('data', (chunk: Buffer) => {
        stderrBytes += chunk.length
        if (stderrBytes <= maxBuffer) {
          stderrChunks.push(chunk)
        }
      })

      child.on('error', (error) => {
        finish(toGitCommandError(error, args, options.cwd, options.signal))
      })

      child.on('close', (code) => {
        if (!settled && !stoppedEarly && remainder.length > 0) {
          const tail = remainder.toString('utf8')
          if (tail.length > 0 && onItem(tail) === false) {
            stoppedEarly = true
          }
        }
        if (stoppedEarly) {
          finish(null, { stoppedEarly: true })
          return
        }
        if (options.signal?.aborted) {
          finish(toGitCommandError(options.signal.reason, args, options.cwd, options.signal))
          return
        }
        const stderr = Buffer.concat(stderrChunks).toString('utf8')
        if (timedOut) {
          finish(
            toGitCommandError({ code: 'ETIMEDOUT', stderr, message: 'timed out' }, args, options.cwd, options.signal)
          )
          return
        }
        const exitCode = code ?? 1
        if (exitCode === 0) {
          finish(null, { stoppedEarly: false })
          return
        }
        finish(
          toGitCommandError(
            { code: exitCode, stderr, message: stderr.trim() || `exited with code ${exitCode}` },
            args,
            options.cwd,
            options.signal
          )
        )
      })
    })
  }

  return { isAvailable, exec, execWithStdin, streamNullDelimited }
}

export const gitCli = createGitCli()
