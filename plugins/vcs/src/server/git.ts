import { execFile, spawn } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { promisify } from 'node:util'

import type { ServerPluginContext } from '@cherrystudio/plugin-sdk/server'

const execFileAsync = promisify(execFile)
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_BUFFER = 10 * 1024 * 1024
const MAX_STREAM_STDERR_BYTES = 64 * 1024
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

/** Collapses terminal CR progress overwrites (`\r`) in captured Git stderr lines. */
export function normalizeGitStderr(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line
      const segments = line.split('\r').filter((segment) => segment.length > 0)
      return segments.at(-1) ?? ''
    })
    .join('\n')
    .trim()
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
  readonly timedOut?: boolean

  constructor(
    message: string,
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly stderr: string,
    readonly stdout: string = '',
    options?: { cause?: unknown; timedOut?: boolean }
  ) {
    super(message, options)
    this.name = 'GitCommandError'
    if (options?.timedOut !== undefined) {
      this.timedOut = options.timedOut
    }
  }
}

export interface GitExecOptions {
  readonly cwd: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  readonly env?: Readonly<Record<string, string>>
  readonly skipHooks?: boolean
  readonly input?: string
  readonly onOutputLine?: (line: string) => void
}

export interface GitStreamOptions extends GitExecOptions {
  readonly stallTimeoutMs?: number
  readonly onStderrChunk?: (chunk: string) => void
  readonly onStdoutChunk?: (chunk: string) => void
}

export interface GitEnvironmentStatus {
  readonly installed: boolean
  readonly reason?: GitUnavailableReason
  readonly binaryPath: string | null
  readonly version: string | null
}

export interface Git {
  getEnvironmentStatus(signal?: AbortSignal): Promise<GitEnvironmentStatus>
  /** Runs `git` non-interactively and returns stdout; throws `GitCommandError` on a non-zero exit. */
  run(args: readonly string[], options: GitExecOptions): Promise<string>
  /** Runs `git` streaming stderr/stdout chunks with stall timeout and full process-tree cleanup. */
  runStreaming?(args: readonly string[], options: GitStreamOptions): Promise<string>
  /** Like `run`, but returns `false` instead of throwing when git exits non-zero. */
  succeeds(args: readonly string[], options: GitExecOptions): Promise<boolean>
  /** Streams NUL-delimited stdout records without buffering the entire output in memory. */
  forEachNulRecord?(args: readonly string[], options: GitExecOptions, onRecord: (record: string) => void): Promise<void>
}

type System = ServerPluginContext['system']

export interface CreateGitOptions {
  readonly getExecutableOverride?: () => Promise<string | undefined>
}

/**
 * Git runner over the host's shell environment. Auto-detection is cached until
 * the executable disappears. On macOS the `/usr/bin/git` shim is used only when
 * Command Line Tools are installed, so a missing install never opens the OS install dialog.
 */
export function createGit(system: System, platform: NodeJS.Platform = process.platform, opts?: CreateGitOptions): Git {
  // In-flight discovery belongs to the caller and carries its cancellation signal.
  let resolved: string | undefined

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

  async function prepareExec(args: readonly string[], options: GitExecOptions) {
    options.signal?.throwIfAborted()
    const override = (await opts?.getExecutableOverride?.())?.trim()
    const executablePromise = override
      ? guardMacOsShim(override, options.signal)
      : (resolved ?? resolveExecutable(options.signal))
    const [executable, shellEnv] = await Promise.all([executablePromise, system.shellEnv(options.signal)])
    options.signal?.throwIfAborted()
    if (!override) resolved ??= executable
    const finalArgs = platform === 'win32' ? ['-c', 'core.longpaths=true', ...args] : [...args]
    if (options.skipHooks) finalArgs.unshift('-c', `core.hooksPath=${platform === 'win32' ? 'NUL' : '/dev/null'}`)
    const baseEnv = sanitizeGitEnv(shellEnv)
    return { executable, override, finalArgs, env: options.env ? { ...baseEnv, ...options.env } : baseEnv }
  }

  type PreparedExec = Awaited<ReturnType<typeof prepareExec>>

  async function retryMissingExecutable<T>(
    executable: string,
    canRetry: boolean,
    signal: AbortSignal | undefined,
    execute: (executable: string) => Promise<T>
  ): Promise<T> {
    try {
      return await execute(executable)
    } catch (error) {
      const cause = (error instanceof GitCommandError ? error.cause : error) as NodeJS.ErrnoException | undefined
      if (!canRetry || signal?.aborted || cause?.code !== 'ENOENT' || cause.syscall !== `spawn ${executable}`) {
        throw error
      }

      // A missing cwd also produces spawn ENOENT. Confirm that the executable itself is gone.
      const missing = await realpath(executable).then(
        () => false,
        (error: NodeJS.ErrnoException) => error.code === 'ENOENT' || error.code === 'ENOTDIR'
      )
      if (!missing) throw error
      signal?.throwIfAborted()
      if (resolved === executable) resolved = undefined
      const replacement = resolved ?? (await resolveExecutable(signal))
      signal?.throwIfAborted()
      resolved ??= replacement
      return execute(replacement)
    }
  }

  async function runPrepared<T>(
    args: readonly string[],
    options: GitExecOptions,
    execute: (prepared: PreparedExec) => Promise<T>
  ): Promise<T> {
    const prepared = await prepareExec(args, options)
    return retryMissingExecutable(prepared.executable, !prepared.override, options.signal, (executable) =>
      execute({ ...prepared, executable })
    )
  }

  function run(args: readonly string[], options: GitExecOptions): Promise<string> {
    return runPrepared(args, options, (prepared) => runOnce(args, options, prepared))
  }

  async function runOnce(
    args: readonly string[],
    options: GitExecOptions,
    { executable, finalArgs, env }: PreparedExec
  ): Promise<string> {
    try {
      const execution = execFileAsync(executable, finalArgs, {
        cwd: options.cwd,
        env,
        timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER,
        signal: options.signal,
        windowsHide: true,
        encoding: 'utf8'
      })
      // Git can reject a command before consuming a large path list. Preserve its exit status on a broken pipe.
      let inputError: Error | undefined
      if (options.input !== undefined) {
        execution.child.stdin?.once('error', (error) => {
          inputError = error
        })
        execution.child.stdin?.end(options.input)
      }
      if (options.onOutputLine) {
        const emit = options.onOutputLine
        for (const stream of [execution.child.stdout, execution.child.stderr]) {
          let pending = ''
          stream?.on('data', (chunk: string | Buffer) => {
            const lines = (pending + chunk.toString()).split(/[\r\n]+/)
            pending = (lines.pop() ?? '').slice(0, 2048)
            for (const line of lines) if (line) emit(line)
          })
          stream?.once('end', () => {
            if (pending) emit(pending)
          })
        }
      }
      const { stdout } = await execution
      if (inputError) throw inputError
      return stdout
    } catch (error) {
      if (options.signal?.aborted) throw error
      const failure = error as {
        code?: unknown
        stderr?: unknown
        stdout?: unknown
        killed?: unknown
        signal?: unknown
        timedOut?: unknown
        message?: string
      }
      const timedOut =
        failure.timedOut === true || (failure.killed === true && failure.signal === 'SIGTERM' && failure.code === null)
      const stderr = typeof failure.stderr === 'string' ? normalizeGitStderr(failure.stderr) : ''
      const stdout = typeof failure.stdout === 'string' ? failure.stdout : ''
      const reason = stderr || (timedOut ? 'timed out' : failure.message || 'unknown error')
      throw new GitCommandError(
        `git ${args.join(' ')} failed: ${reason}`,
        args,
        typeof failure.code === 'number' ? failure.code : null,
        stderr,
        stdout,
        timedOut ? { cause: error, timedOut: true } : { cause: error }
      )
    }
  }

  function runStreaming(args: readonly string[], options: GitStreamOptions): Promise<string> {
    return runPrepared(args, options, (prepared) => runStreamingOnce(args, options, prepared))
  }

  async function runStreamingOnce(
    args: readonly string[],
    options: GitStreamOptions,
    { executable, finalArgs, env }: PreparedExec
  ): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      options.signal?.throwIfAborted()

      const child = spawn(executable, finalArgs, {
        cwd: options.cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      })

      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')
      let stdout = ''
      let stderr = ''
      let settled = false
      let terminating = false
      let aborted = false
      let stallTimedOut = false
      let totalTimedOut = false
      let stallTimer: ReturnType<typeof setTimeout> | null = null
      let totalTimer: ReturnType<typeof setTimeout> | null = null
      let sigkillTimer: ReturnType<typeof setTimeout> | null = null
      let reapFallbackTimer: ReturnType<typeof setTimeout> | null = null

      const clearAllTimers = () => {
        if (stallTimer !== null) {
          clearTimeout(stallTimer)
          stallTimer = null
        }
        if (totalTimer !== null) {
          clearTimeout(totalTimer)
          totalTimer = null
        }
        if (sigkillTimer !== null) {
          clearTimeout(sigkillTimer)
          sigkillTimer = null
        }
        if (reapFallbackTimer !== null) {
          clearTimeout(reapFallbackTimer)
          reapFallbackTimer = null
        }
      }

      const abortError = (): unknown => {
        try {
          options.signal?.throwIfAborted()
        } catch (err) {
          return err
        }
        const err = new Error('The operation was aborted')
        err.name = 'AbortError'
        return err
      }

      const finish = (err?: unknown, output = '') => {
        if (settled) return
        settled = true
        clearAllTimers()
        options.signal?.removeEventListener('abort', onAbort)
        if (err !== undefined) reject(err)
        else resolve(output)
      }

      const buildFailureResult = () => {
        const normalizedStderr = normalizeGitStderr(stderr)
        if (aborted) return abortError()
        if (stallTimedOut) {
          return new GitCommandError(
            `git ${args.join(' ')} failed: timed out after no output${normalizedStderr ? ` (${normalizedStderr})` : ''}`,
            args,
            null,
            normalizedStderr,
            stdout,
            { timedOut: true }
          )
        }
        return new GitCommandError(
          `git ${args.join(' ')} failed: timed out${normalizedStderr ? ` (${normalizedStderr})` : ''}`,
          args,
          null,
          normalizedStderr,
          stdout,
          { timedOut: true }
        )
      }

      const terminateTree = () => {
        if (terminating || settled) return
        terminating = true
        if (stallTimer !== null) {
          clearTimeout(stallTimer)
          stallTimer = null
        }
        if (totalTimer !== null) {
          clearTimeout(totalTimer)
          totalTimer = null
        }

        if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
            if (error) child.kill()
          })
        } else if (child.pid) {
          try {
            process.kill(-child.pid, 'SIGTERM')
          } catch {
            child.kill('SIGTERM')
          }
          sigkillTimer = setTimeout(() => {
            if (settled) return
            if (child.pid) {
              try {
                process.kill(-child.pid, 'SIGKILL')
              } catch {
                child.kill('SIGKILL')
              }
            } else {
              child.kill('SIGKILL')
            }
          }, 2_000)
        } else {
          child.kill('SIGTERM')
        }

        // Wait for child close so partial checkout directories are unlocked before cleanup, with a hard upper bound.
        reapFallbackTimer = setTimeout(() => {
          finish(buildFailureResult())
        }, 5_000)
      }

      const onAbort = () => {
        if (settled || aborted) return
        aborted = true
        terminateTree()
      }

      const resetStallTimer = () => {
        if (!options.stallTimeoutMs || options.stallTimeoutMs <= 0 || terminating || settled) return
        if (stallTimer !== null) clearTimeout(stallTimer)
        stallTimer = setTimeout(() => {
          if (terminating || settled || aborted) return
          stallTimedOut = true
          terminateTree()
        }, options.stallTimeoutMs)
      }

      if (options.signal) {
        if (options.signal.aborted) {
          aborted = true
          terminateTree()
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
      }

      const overallTimeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
      if (overallTimeoutMs > 0) {
        totalTimer = setTimeout(() => {
          if (terminating || settled || aborted || stallTimedOut) return
          totalTimedOut = true
          terminateTree()
        }, overallTimeoutMs)
      }
      resetStallTimer()

      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return
        resetStallTimer()
        const text = stdoutDecoder.write(chunk)
        if (!text) return
        if (stdout.length < MAX_BUFFER) {
          stdout += text
        }
        options.onStdoutChunk?.(text)
      })

      child.stderr.on('data', (chunk: Buffer) => {
        if (settled) return
        resetStallTimer()
        const text = stderrDecoder.write(chunk)
        if (!text) return
        stderr += text
        if (stderr.length > MAX_STREAM_STDERR_BYTES * 2) {
          stderr = stderr.slice(-MAX_STREAM_STDERR_BYTES)
        }
        options.onStderrChunk?.(text)
      })

      child.on('error', (error) => {
        if (aborted) {
          finish(abortError())
          return
        }
        if (stallTimedOut || totalTimedOut) {
          finish(buildFailureResult())
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        finish(
          new GitCommandError(
            `git ${args.join(' ')} failed: ${message}`,
            args,
            null,
            normalizeGitStderr(stderr),
            stdout,
            {
              cause: error
            }
          )
        )
      })

      child.on('close', (code, exitSignal) => {
        if (settled) return
        const remainingStdout = stdoutDecoder.end()
        if (remainingStdout) {
          if (stdout.length < MAX_BUFFER) stdout += remainingStdout
          options.onStdoutChunk?.(remainingStdout)
        }
        const remainingStderr = stderrDecoder.end()
        if (remainingStderr) {
          stderr += remainingStderr
          if (stderr.length > MAX_STREAM_STDERR_BYTES * 2) {
            stderr = stderr.slice(-MAX_STREAM_STDERR_BYTES)
          }
          options.onStderrChunk?.(remainingStderr)
        }

        if (aborted) {
          finish(abortError())
          return
        }
        if (stallTimedOut || totalTimedOut) {
          finish(buildFailureResult())
          return
        }

        const normalizedStderr = normalizeGitStderr(stderr)
        if (code !== 0 || exitSignal !== null) {
          const reason = normalizedStderr || (exitSignal ? `killed by signal ${exitSignal}` : `exit code ${code}`)
          finish(new GitCommandError(`git ${args.join(' ')} failed: ${reason}`, args, code, normalizedStderr, stdout))
          return
        }
        finish(undefined, stdout)
      })
    })
  }

  function forEachNulRecord(
    args: readonly string[],
    options: GitExecOptions,
    onRecord: (record: string) => void
  ): Promise<void> {
    return runPrepared(args, options, (prepared) => forEachNulRecordOnce(args, options, onRecord, prepared))
  }

  async function forEachNulRecordOnce(
    args: readonly string[],
    options: GitExecOptions,
    onRecord: (record: string) => void,
    { executable, finalArgs, env }: PreparedExec
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(executable, finalArgs, {
        cwd: options.cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })

      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')
      let remainder = ''
      let stderr = ''
      let stderrBytes = 0
      let settled = false
      let timedOut = false
      let aborted = false
      let callbackError: unknown = null

      const finish = (err?: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        if (err !== undefined) reject(err)
        else resolve()
      }

      const abortError = (): unknown => {
        try {
          options.signal?.throwIfAborted()
        } catch (err) {
          return err
        }
        return new Error('The operation was aborted')
      }

      const onAbort = () => {
        aborted = true
        child.kill()
        finish(abortError())
      }

      const timer = setTimeout(() => {
        timedOut = true
        child.kill()
      }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)

      if (options.signal) {
        if (options.signal.aborted) {
          onAbort()
          return
        }
        options.signal.addEventListener('abort', onAbort, { once: true })
      }

      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return
        remainder += stdoutDecoder.write(chunk)
        let nulIndex = remainder.indexOf('\0')
        while (nulIndex >= 0) {
          const record = remainder.slice(0, nulIndex)
          remainder = remainder.slice(nulIndex + 1)
          if (record) {
            try {
              onRecord(record)
            } catch (err) {
              callbackError = err
              child.kill()
              finish(err)
              return
            }
          }
          nulIndex = remainder.indexOf('\0')
        }
      })

      child.stderr.on('data', (chunk: Buffer) => {
        if (settled || stderrBytes >= MAX_STREAM_STDERR_BYTES) return
        const remaining = MAX_STREAM_STDERR_BYTES - stderrBytes
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
        stderrBytes += slice.length
        stderr += stderrDecoder.write(slice)
      })

      child.on('error', (error) => {
        if (aborted) {
          finish(abortError())
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        finish(
          new GitCommandError(`git ${args.join(' ')} failed: ${message}`, args, null, stderr.trim(), '', {
            cause: error
          })
        )
      })

      child.on('close', (code, exitSignal) => {
        if (settled) return
        if (callbackError !== null) {
          finish(callbackError)
          return
        }
        if (aborted) {
          finish(abortError())
          return
        }
        stderr += stderrDecoder.end()
        const trimmedStderr = stderr.trim()
        if (timedOut) {
          finish(
            new GitCommandError(
              `git ${args.join(' ')} failed: timed out${trimmedStderr ? ` (${trimmedStderr})` : ''}`,
              args,
              null,
              trimmedStderr,
              '',
              { timedOut: true }
            )
          )
          return
        }
        if (code !== 0 || exitSignal !== null) {
          const reason = trimmedStderr || (exitSignal ? `killed by signal ${exitSignal}` : `exit code ${code}`)
          finish(new GitCommandError(`git ${args.join(' ')} failed: ${reason}`, args, code, trimmedStderr))
          return
        }
        remainder += stdoutDecoder.end()
        if (remainder) {
          for (const record of remainder.split('\0')) {
            if (!record) continue
            try {
              onRecord(record)
            } catch (err) {
              finish(err)
              return
            }
          }
        }
        finish()
      })
    })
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

  async function getEnvironmentStatus(signal?: AbortSignal): Promise<GitEnvironmentStatus> {
    signal?.throwIfAborted()
    const override = (await opts?.getExecutableOverride?.())?.trim()
    let executable: string
    try {
      executable = override ? await guardMacOsShim(override, signal) : (resolved ?? (await resolveExecutable(signal)))
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof GitUnavailableError) {
        return { installed: false, reason: error.reason, binaryPath: null, version: null }
      }
      return { installed: false, reason: 'not_found', binaryPath: override || null, version: null }
    }

    try {
      const canRetry = !override && executable === resolved
      const shellEnv = await system.shellEnv(signal)
      const { stdout } = await retryMissingExecutable(executable, canRetry, signal, (candidate) => {
        executable = candidate
        return execFileAsync(candidate, ['--version'], {
          env: { ...shellEnv, LC_ALL: 'C' },
          timeout: 5000,
          signal,
          windowsHide: true,
          encoding: 'utf8'
        })
      })
      const match = /git version\s+([^\s]+)/i.exec(stdout)
      return {
        installed: true,
        binaryPath: executable,
        version: match?.[1] ?? (stdout.trim() || null)
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (error instanceof GitUnavailableError && error.reason === 'macos_clt_missing') {
        return { installed: false, reason: error.reason, binaryPath: null, version: null }
      }
      return { installed: false, reason: 'not_found', binaryPath: executable, version: null }
    }
  }

  return { run, runStreaming, succeeds, forEachNulRecord, getEnvironmentStatus }
}

async function isMacOsShim(executable: string): Promise<boolean> {
  if (path.posix.normalize(executable) === MACOS_GIT_SHIM) return true
  return (await realpath(executable).catch(() => executable)) === MACOS_GIT_SHIM
}
