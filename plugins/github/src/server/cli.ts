import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'

import { type GitHubPluginSettings, normalizeGitHubHost } from './settings'

export const DEFAULT_CLI_TIMEOUT_MS = 20_000
const MAX_BUFFER_BYTES = 16 * 1024 * 1024
const MAX_STREAM_STDERR_BYTES = 64 * 1024

export class CliBinaryUnavailableError extends Error {
  readonly code: string

  constructor(
    readonly binary: string,
    message: string,
    code?: string
  ) {
    super(message)
    this.name = 'CliBinaryUnavailableError'
    this.code = code ?? `${binary.toUpperCase()}_UNAVAILABLE`
  }
}

export class CliCommandError extends Error {
  readonly timedOut?: boolean

  constructor(
    readonly binary: string,
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly stdout: string,
    readonly stderr: string,
    options?: { readonly timedOut?: boolean; readonly cause?: unknown }
  ) {
    super(stderr.trim() || stdout.trim() || `${binary} exited with code ${exitCode ?? 'unknown'}`, options)
    this.name = 'CliCommandError'
    if (options?.timedOut !== undefined) {
      this.timedOut = options.timedOut
    }
  }
}

export interface CliRunOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly host?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  /** Written to the child's stdin, e.g. a JSON body for `gh api --input -`. */
  readonly input?: string
}

export interface CliStreamOptions extends CliRunOptions {
  readonly stallTimeoutMs?: number
  readonly onStderrChunk?: (chunk: string) => void
  readonly onStdoutChunk?: (chunk: string) => void
}

export interface CliRunResult {
  readonly stdout: string
  readonly stderr: string
}

export interface GhCliRunner {
  findGh(signal?: AbortSignal): Promise<string | null>
  runGh(args: readonly string[], opts?: CliRunOptions): Promise<CliRunResult>
  runGhStreaming?(args: readonly string[], opts?: CliStreamOptions): Promise<CliRunResult>
}

export interface GhCliHostDeps {
  readonly findExecutable: (name: string, signal?: AbortSignal) => Promise<string | null>
  readonly shellEnv: (signal?: AbortSignal) => Promise<Readonly<Record<string, string>>>
  readonly getSettings?: () => Promise<GitHubPluginSettings>
}

function buildGhEnv(opts: {
  readonly baseEnv: Readonly<Record<string, string>>
  readonly env?: Readonly<Record<string, string>>
  readonly host?: string
}): Record<string, string> {
  const env: Record<string, string> = {
    ...opts.baseEnv,
    ...opts.env,
    GH_PROMPT_DISABLED: '1',
    NO_COLOR: '1'
  }
  const normalizedHost = opts.host?.trim() ? normalizeGitHubHost(opts.host) : ''
  if (normalizedHost) {
    // Always bind GH_HOST explicitly (including github.com) so hosts.yml enterprise defaults + GH_TOKEN cannot hijack github.com calls.
    env.GH_HOST = normalizedHost
  } else {
    delete env.GH_HOST
  }
  return env
}

function runExecFile(
  filePath: string,
  args: readonly string[],
  opts: CliRunOptions & { readonly baseEnv: Readonly<Record<string, string>> }
): Promise<CliRunResult> {
  return new Promise<CliRunResult>((resolve, reject) => {
    const env = buildGhEnv(opts)

    const child = execFile(
      filePath,
      [...args],
      {
        cwd: opts.cwd,
        env,
        signal: opts.signal,
        timeout: opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
          return
        }
        const err = error as Error & {
          code?: string | number
          status?: number
          signal?: NodeJS.Signals
          killed?: boolean
          timedOut?: boolean
        }
        if (err.name === 'AbortError') {
          reject(err)
          return
        }
        if (err.code === 'ENOENT') {
          reject(new CliBinaryUnavailableError(filePath, `Executable not found: ${filePath}`))
          return
        }
        const exitCode = typeof err.code === 'number' ? err.code : typeof err.status === 'number' ? err.status : null
        const timedOut = err.timedOut === true || (err.killed === true && err.signal === 'SIGTERM' && err.code === null)
        const stderrText = stderr ?? ''
        const errorStderr = timedOut && !stderrText.trim() ? `${filePath} timed out` : stderrText
        reject(
          new CliCommandError(
            filePath,
            args,
            exitCode,
            stdout ?? '',
            errorStderr,
            timedOut ? { timedOut: true } : undefined
          )
        )
      }
    )
    if (opts.input !== undefined) {
      // The exit status reports early exits; an unhandled stdin EPIPE must not escape.
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(opts.input)
    }
  })
}

function runSpawnStreaming(
  filePath: string,
  args: readonly string[],
  opts: CliStreamOptions & { readonly baseEnv: Readonly<Record<string, string>> }
): Promise<CliRunResult> {
  return new Promise<CliRunResult>((resolve, reject) => {
    opts.signal?.throwIfAborted()
    const env = buildGhEnv(opts)
    const child = spawn(filePath, [...args], {
      cwd: opts.cwd,
      env,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })

    if (opts.input !== undefined) {
      // The exit status reports early exits; an unhandled stdin EPIPE must not escape.
      child.stdin?.on('error', () => undefined)
      child.stdin?.end(opts.input)
    }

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
        opts.signal?.throwIfAborted()
      } catch (err) {
        return err
      }
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      return err
    }

    const finish = (err?: unknown, result?: CliRunResult) => {
      if (settled) return
      settled = true
      clearAllTimers()
      opts.signal?.removeEventListener('abort', onAbort)
      if (err !== undefined) reject(err)
      else resolve(result ?? { stdout, stderr })
    }

    const buildTimeoutError = () => {
      const msg = stallTimedOut
        ? stderr.trim() || `${filePath} timed out after no output`
        : stderr.trim() || `${filePath} timed out`
      return new CliCommandError(filePath, args, null, stdout, msg, { timedOut: true })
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

      // Wait for process exit before resolving/rejecting so target directory cleanup never races open handles.
      reapFallbackTimer = setTimeout(() => {
        finish(aborted ? abortError() : buildTimeoutError())
      }, 5_000)
    }

    const onAbort = () => {
      if (settled || aborted) return
      aborted = true
      terminateTree()
    }

    const resetStallTimer = () => {
      if (!opts.stallTimeoutMs || opts.stallTimeoutMs <= 0 || terminating || settled) return
      if (stallTimer !== null) clearTimeout(stallTimer)
      stallTimer = setTimeout(() => {
        if (terminating || settled || aborted) return
        stallTimedOut = true
        terminateTree()
      }, opts.stallTimeoutMs)
    }

    if (opts.signal) {
      if (opts.signal.aborted) {
        aborted = true
        terminateTree()
        return
      }
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    const overallTimeoutMs = opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS
    if (overallTimeoutMs > 0) {
      totalTimer = setTimeout(() => {
        if (terminating || settled || aborted || stallTimedOut) return
        totalTimedOut = true
        terminateTree()
      }, overallTimeoutMs)
    }
    resetStallTimer()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      resetStallTimer()
      const text = stdoutDecoder.write(chunk)
      if (!text) return
      if (stdout.length < MAX_BUFFER_BYTES) {
        stdout += text
      }
      opts.onStdoutChunk?.(text)
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return
      resetStallTimer()
      const text = stderrDecoder.write(chunk)
      if (!text) return
      stderr += text
      if (stderr.length > MAX_STREAM_STDERR_BYTES * 2) {
        stderr = stderr.slice(-MAX_STREAM_STDERR_BYTES).replace(/^[\uDC00-\uDFFF]/, '')
      }
      opts.onStderrChunk?.(text)
    })

    child.on('error', (error) => {
      if (aborted) {
        finish(abortError())
        return
      }
      if (stallTimedOut || totalTimedOut) {
        finish(buildTimeoutError())
        return
      }
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT') {
        finish(new CliBinaryUnavailableError(filePath, `Executable not found: ${filePath}`))
        return
      }
      finish(new CliCommandError(filePath, args, null, stdout, stderr || err.message, { cause: error }))
    })

    child.on('close', (code) => {
      if (settled) return
      const remainingStdout = stdoutDecoder.end()
      if (remainingStdout) {
        if (stdout.length < MAX_BUFFER_BYTES) stdout += remainingStdout
        opts.onStdoutChunk?.(remainingStdout)
      }
      const remainingStderr = stderrDecoder.end()
      if (remainingStderr) {
        stderr += remainingStderr
        if (stderr.length > MAX_STREAM_STDERR_BYTES * 2) {
          stderr = stderr.slice(-MAX_STREAM_STDERR_BYTES).replace(/^[\uDC00-\uDFFF]/, '')
        }
        opts.onStderrChunk?.(remainingStderr)
      }

      if (aborted) {
        finish(abortError())
        return
      }
      if (stallTimedOut || totalTimedOut) {
        finish(buildTimeoutError())
        return
      }
      if (code !== 0) {
        finish(new CliCommandError(filePath, args, code, stdout, stderr))
        return
      }
      finish(undefined, { stdout, stderr })
    })
  })
}

async function resolveGhExecutable(
  configuredPath: string | undefined,
  findExecutable: (name: string, signal?: AbortSignal) => Promise<string | null>,
  signal?: AbortSignal
): Promise<string | null> {
  const custom = configuredPath?.trim()
  if (custom) {
    try {
      await fs.access(custom)
      return custom
    } catch {
      return null
    }
  }
  return findExecutable('gh', signal)
}

export function createGhCliRunner(deps: GhCliHostDeps): GhCliRunner {
  return {
    async findGh(signal) {
      const settings = await deps.getSettings?.()
      return resolveGhExecutable(settings?.ghExecutablePath, deps.findExecutable, signal)
    },

    async runGh(args, opts) {
      const settings = await deps.getSettings?.()
      const ghPath = await resolveGhExecutable(settings?.ghExecutablePath, deps.findExecutable, opts?.signal)
      if (!ghPath) {
        throw new CliBinaryUnavailableError(
          'gh',
          'GitHub CLI (gh) is not installed or not found on PATH',
          'GH_NOT_INSTALLED'
        )
      }
      const baseEnv = await deps.shellEnv(opts?.signal)
      return runExecFile(ghPath, args, {
        ...opts,
        host: opts?.host ?? settings?.githubHost,
        baseEnv
      })
    },

    async runGhStreaming(args, opts) {
      const settings = await deps.getSettings?.()
      const ghPath = await resolveGhExecutable(settings?.ghExecutablePath, deps.findExecutable, opts?.signal)
      if (!ghPath) {
        throw new CliBinaryUnavailableError(
          'gh',
          'GitHub CLI (gh) is not installed or not found on PATH',
          'GH_NOT_INSTALLED'
        )
      }
      const baseEnv = await deps.shellEnv(opts?.signal)
      return runSpawnStreaming(ghPath, args, {
        ...opts,
        host: opts?.host ?? settings?.githubHost,
        baseEnv
      })
    }
  }
}
