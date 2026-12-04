import { type ChildProcess, execFile, spawn, type SpawnOptions } from 'child_process'
import path from 'path'
import { StringDecoder } from 'string_decoder'
import { promisify } from 'util'

import crossSpawn from 'cross-spawn'

import { application } from '@application'
import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'

import { getShellEnv } from './shellEnv'

const execFileAsync = promisify(execFile)

/**
 * Process execution helpers — spawning child processes with proper Windows
 * `.cmd`/quoting handling and encoding-aware output decoding. Consumes an env
 * (caller-supplied or the captured shell env); it never defines env policy.
 */

const logger = loggerService.withContext('Utils:ProcessRunner')

/** How long a cancelled command may take to report exit after its process tree is killed. */
const ABORT_EXIT_WAIT_MS = 5000

const PROXY_ENV_KEYS = new Set([
  'CHERRY_STUDIO_NODE_PROXY_RULES',
  'CHERRY_STUDIO_NODE_PROXY_BYPASS_RULES',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'SOCKS_PROXY',
  'NO_PROXY',
  'GRPC_PROXY'
])

/** Strip Cherry-managed proxy settings from an environment map in place. */
export const removeEnvProxy = (env: NodeJS.ProcessEnv) => {
  for (const key of Object.keys(env)) {
    if (PROXY_ENV_KEYS.has(key.toUpperCase())) {
      delete env[key]
    }
  }
}

export function runInstallScript(scriptPath: string, extraEnv?: Record<string, string>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const installScriptPath = path.join(application.getPath('app.root.resources.scripts'), scriptPath)
    logger.info(`Running script at: ${installScriptPath}`)

    const nodeProcess = spawn(process.execPath, [installScriptPath], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...extraEnv }
    })

    nodeProcess.stdout.on('data', (data) => {
      logger.debug(`Script output: ${data}`)
    })

    nodeProcess.stderr.on('data', (data) => {
      logger.error(`Script error: ${data}`)
    })

    nodeProcess.on('close', (code) => {
      if (code === 0) {
        logger.debug('Script completed successfully')
        resolve()
      } else {
        logger.warn(`Script exited with code ${code}`)
        reject(new Error(`Process exited with code ${code}`))
      }
    })
  })
}

/**
 * Spawn a process with cross-spawn's Windows `.cmd`/`.bat` handling.
 *
 * cross-spawn invokes batch shims through cmd.exe while quoting each argument,
 * unlike `shell: true`, which concatenates arbitrary arguments into one shell
 * command line. This boundary deliberately owns launch mechanics only; callers
 * continue to choose their execution environment.
 */
export function crossPlatformSpawn(
  command: string,
  args: string[],
  options: SpawnOptions & { env: NodeJS.ProcessEnv }
): ChildProcess {
  return crossSpawn(command, args, { ...options, windowsHide: true, stdio: options.stdio ?? 'pipe' })
}

/**
 * Force-kill a spawned child and any descendants.
 *
 * On Windows, `crossPlatformSpawn` runs non-`.exe` commands through `shell: true`
 * (cmd.exe), so a plain `child.kill()` only reaps the cmd.exe wrapper and leaves the
 * real process orphaned. `taskkill /T /F` terminates the whole tree by PID. On POSIX,
 * signalling the negative PID reaps the child's whole process group — but only if the
 * child was spawned `detached` (as its own group leader); otherwise the group send hits
 * ESRCH and we fall back to a direct `child.kill()`. Best-effort throughout: also falls
 * back when the pid is missing or taskkill is unavailable.
 */
export function killProcessTree(child: ChildProcess): void {
  if (isWin && child.pid) {
    execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], (error) => {
      if (error) {
        // Usually the child already exited (a common cancel-after-finish race), so taskkill
        // reports "process not found" — debug, not warn, to avoid noise on normal cancels.
        logger.debug('taskkill did not terminate the process tree, falling back to child.kill()', error)
        child.kill()
      }
    })
    return
  }
  if (child.pid) {
    try {
      // Negative PID → signal the whole process group (the detached child is its group leader),
      // so descendants a plain child.kill() would orphan are terminated too.
      process.kill(-child.pid, 'SIGTERM')
      return
    } catch (error) {
      // No such group (child not detached, or already exited): fall back to a direct kill.
      logger.debug('Could not signal the process group, falling back to child.kill()', error as Error)
    }
  }
  child.kill()
}

/**
 * Signal a spawned child's whole process tree, awaiting the signal's delivery.
 *
 * Unlike `killProcessTree` (fire-and-forget SIGTERM), this awaits `taskkill` so a
 * caller can pair it with `waitForProcessExit` for graceful-then-forced escalation.
 * `force=false` sends SIGTERM / `taskkill /T`; `force=true` sends SIGKILL /
 * `taskkill /T /F`. Best-effort: a graceful failure against a still-live tree is
 * logged (`label` names the owner in the warning) and a forced failure rethrows;
 * POSIX signals the negative PID (the detached child's process group) and swallows
 * ESRCH (the group is already gone).
 */
export async function terminateProcessTree(child: ChildProcess, force: boolean, label: string): Promise<void> {
  if (!child.pid) return
  if (isWin) {
    const args = ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])]
    await execFileAsync('taskkill', args, { windowsHide: true }).catch((error) => {
      if (child.exitCode !== null || child.signalCode !== null) return
      if (force) throw error
      logger.warn(`Failed to gracefully stop the managed ${label} process tree`, error as Error)
    })
    return
  }

  try {
    process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return
    if (code === 'EPERM' && (await waitForProcessExit(child, 1000))) return
    throw error
  }
}

/** Resolve true once the child exits within `timeoutMs` (or has already exited); false on timeout. */
export function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      child.off('exit', onClose)
      child.off('close', onClose)
      resolve(false)
    }, timeoutMs)
    const onClose = () => {
      clearTimeout(timeout)
      child.off('exit', onClose)
      child.off('close', onClose)
      resolve(true)
    }
    child.once('exit', onClose)
    child.once('close', onClose)
  })
}

/**
 * Bounded capture of a child-process stream that keeps its last `limitBytes` UTF-8 bytes,
 * for diagnostics of processes whose total output is unbounded. Characters split across
 * chunks are decoded intact, and the tail never starts mid-character.
 */
export function createOutputTail(limitBytes: number): { append(chunk: Buffer | string): void; read(): string } {
  const decoder = new StringDecoder('utf8')
  let text = ''
  return {
    append(chunk) {
      text += typeof chunk === 'string' ? chunk : decoder.write(chunk)
      // Trim lazily so a stream of small chunks doesn't re-encode the whole tail per chunk.
      if (text.length > limitBytes * 2) text = utf8Tail(text, limitBytes)
    },
    read: () => utf8Tail(text, limitBytes)
  }
}

function utf8Tail(text: string, limitBytes: number): string {
  if (Buffer.byteLength(text) <= limitBytes) return text
  const bytes = Buffer.from(text)
  let start = bytes.length - limitBytes
  while ((bytes[start] & 0xc0) === 0x80) start++
  return bytes.subarray(start).toString()
}

/** Rejection of `executeCommand` when output passes `maxOutputBytes`; the command has been killed. */
export class CommandOutputLimitError extends Error {
  constructor(maxOutputBytes: number) {
    super(`Command output exceeded ${maxOutputBytes} bytes`)
    this.name = 'CommandOutputLimitError'
  }
}

/** Rejection of `executeCommand` when the command ran to completion with a non-zero exit code. */
export class CommandFailedError extends Error {
  readonly code: number
  readonly stdout: string
  readonly stderr: string

  constructor(code: number, stdout: string, stderr: string) {
    super(stderr || `Command failed with code ${code}`)
    this.name = 'CommandFailedError'
    this.code = code
    this.stdout = stdout
    this.stderr = stderr
  }
}

/**
 * Execute a command and return its output.
 * Uses crossPlatformSpawn internally for proper Windows .cmd handling.
 * If no env is provided, automatically uses the shell environment.
 */
export async function executeCommand(
  command: string,
  args: string[],
  options?: {
    /** Capture and return stdout (default: true) */
    capture?: boolean
    /** Include stderr in captured output on success. */
    includeStderr?: boolean
    /** Environment variables (defaults to getShellEnv()) */
    env?: NodeJS.ProcessEnv
    /** Input to send before closing stdin. */
    stdin?: string
    /** Maximum combined stdout/stderr bytes before the command is terminated */
    maxOutputBytes?: number
    /** Timeout in milliseconds */
    timeout?: number
    /** Aborting kills the command and rejects with the signal's reason */
    signal?: AbortSignal
  }
): Promise<string> {
  const env = options?.env ?? (await getShellEnv())
  options?.signal?.throwIfAborted()

  return new Promise<string>((resolve, reject) => {
    // A cancellable command runs as its own process group leader on POSIX so cancelling can reach
    // descendants (e.g. git's remote-http helpers), not just the immediate child.
    const child = crossPlatformSpawn(command, args, { env, ...(options?.signal && !isWin ? { detached: true } : {}) })
    let aborted = false
    let stdout = ''
    let stderr = ''
    let outputBytes = 0
    let outputLimitError: Error | undefined
    let timeoutId: ReturnType<typeof setTimeout> | undefined

    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    const collectOutput = (chunk: Buffer | string, decoder: StringDecoder): string | null => {
      if (outputLimitError) return null
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk)
      const chunkBytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
      const nextOutputBytes = outputBytes + chunkBytes
      if (options?.maxOutputBytes !== undefined && nextOutputBytes > options.maxOutputBytes) {
        outputLimitError = new CommandOutputLimitError(options.maxOutputBytes)
        if (timeoutId) clearTimeout(timeoutId)
        child.kill('SIGKILL')
        return null
      }
      outputBytes = nextOutputBytes
      return text
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += collectOutput(chunk, stdoutDecoder) ?? ''
    })

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += collectOutput(chunk, stderrDecoder) ?? ''
    })

    if (options?.timeout) {
      timeoutId = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error(`Command timed out after ${options.timeout}ms`))
      }, options.timeout)
    }

    // Reject only after the whole process tree has exited, so callers can safely clean up
    // files the command was using and start a retry.
    const onAbort = () => {
      aborted = true
      if (timeoutId) clearTimeout(timeoutId)
      void terminateProcessTree(child, true, 'command')
        .catch((error) => logger.warn('Failed to terminate the cancelled command process tree', error as Error))
        .then(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
          return waitForProcessExit(child, ABORT_EXIT_WAIT_MS)
        })
        .then(() => {
          options?.signal?.removeEventListener('abort', onAbort)
          reject(options?.signal?.reason)
        })
    }
    options?.signal?.addEventListener('abort', onAbort, { once: true })

    child.on('error', (err) => {
      if (timeoutId) clearTimeout(timeoutId)
      if (aborted) return
      options?.signal?.removeEventListener('abort', onAbort)
      reject(outputLimitError ?? err)
    })

    child.on('close', (code) => {
      if (timeoutId) clearTimeout(timeoutId)
      if (aborted) return
      options?.signal?.removeEventListener('abort', onAbort)
      if (outputLimitError) {
        reject(outputLimitError)
      } else if (code === 0) {
        if (options?.capture === false) resolve('')
        else if (options?.includeStderr && stderr) resolve(stdout ? `${stdout}\n${stderr}` : stderr)
        else resolve(stdout)
      } else {
        reject(new CommandFailedError(code ?? -1, stdout, stderr))
      }
    })

    if (options?.stdin !== undefined) {
      child.stdin?.once('error', reject)
      child.stdin?.end(options.stdin)
    }
  })
}
