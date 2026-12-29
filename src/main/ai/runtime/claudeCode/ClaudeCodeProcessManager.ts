import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { Readable } from 'node:stream'

import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'

import { application } from '@application'
import { spawnAgentChild } from '@cherrystudio/agent-runtime/stdio'
import { loggerService } from '@logger'
import { BaseService, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { sanitizeSpawnEnv } from '@main/utils/env'
import { createOutputTail, killProcessTree } from '@main/utils/processRunner'

import {
  type ClaudeCodeProcessDiagnostics,
  createClaudeCodeProcessDiagnostics,
  getExitStatusName,
  recordClaudeCodeProcessExit,
  recordClaudeCodeSpawnError,
  resetClaudeCodeProcessDiagnostics
} from './processExitDiagnostics'

const logger = loggerService.withContext('ClaudeCodeProcessManager')

// Mirrors the SDK's own `ProcessTransport` local spawn, which the custom spawner replaces:
// exit is delivered only once stderr closed, so an exit consumer sees the whole tail.
const STDERR_TAIL_LIMIT = 2048
const STDERR_DRAIN_GRACE_MS = 200

type TrackedSpawnedProcess = SpawnedProcess & { readonly pid?: number }
type SpawnedChildProcess = TrackedSpawnedProcess & { readonly stderr: Readable }

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: {
    cwd?: string
    env: NodeJS.ProcessEnv
    signal: AbortSignal
    stdio: ['pipe', 'pipe', 'pipe']
    uid?: number
    windowsHide: true
    detached?: boolean
  }
) => SpawnedChildProcess

type ExitListener = (code: number | null, signal: NodeJS.Signals | null) => void
type ErrorListener = (error: Error) => void

function logClaudeCodeProcessFailure(diagnostics: ClaudeCodeProcessDiagnostics): void {
  // Structured-only: `terminalReason` carries the stderr tail / raw spawn message and may embed
  // secrets or private paths, so it stays on the diagnostics object (and the main-process
  // diagnostic record) and never in this log line. `executable` is the runtime path Cherry
  // resolved (options.command), safe to log and required by #21898 to identify the component.
  logger.warn('Claude Code process failed', {
    reference: diagnostics.reference,
    category: diagnostics.category,
    exitCode: diagnostics.exitCode,
    exitStatusName: diagnostics.exitCode !== undefined ? getExitStatusName(diagnostics.exitCode) : undefined,
    exitSignal: diagnostics.exitSignal,
    spawnFailed: diagnostics.spawnFailed,
    executable: diagnostics.executable,
    spawnErrorCode: diagnostics.spawnErrorCode
  })
}

/**
 * True for the synthetic `ENOENT` cross-spawn emits on Windows when the real
 * command cannot be resolved: it launches `cmd.exe` as a shell, and when the
 * shell exits with code 1 it replaces the `exit` event with an `error`
 * carrying `syscall: 'spawn <original command>'` (cross-spawn `lib/enoent.js`).
 * The shell has a pid, so `child.pid !== undefined` alone cannot tell this
 * genuine spawn failure apart from a post-launch child error — the synthetic
 * spawn `ENOENT` can, and launched processes never raise it.
 */
function isSyntheticSpawnEnoent(error: Error): boolean {
  const errno = error as NodeJS.ErrnoException
  return errno.code === 'ENOENT' && typeof errno.syscall === 'string' && errno.syscall.startsWith('spawn ')
}

/** A child `error` means the runtime never launched when no pid was assigned or the error is the synthetic Windows spawn ENOENT above. */
function isPreLaunchSpawnError(error: Error, pid: number | undefined): boolean {
  return pid === undefined || isSyntheticSpawnEnoent(error)
}

function recordSynchronousSpawnFailure(diagnostics: ClaudeCodeProcessDiagnostics, error: unknown): void {
  if (!(error instanceof Error)) return
  recordClaudeCodeSpawnError(diagnostics, error)
  logClaudeCodeProcessFailure(diagnostics)
}

function macOsForkFallbackUid(error: unknown): number | undefined {
  if (process.platform !== 'darwin' || typeof process.getuid !== 'function') return undefined
  if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'EBADF') return undefined

  // Apple posix_spawn rejects pipe fds above 10239 (libuv#5204); same uid selects libuv's fork/exec path.
  return process.getuid()
}

class ManagedClaudeCodeProcess implements SpawnedProcess {
  private readonly events = new EventEmitter()
  private readonly stderrTail = createOutputTail(STDERR_TAIL_LIMIT)
  private stderrClosed = false
  private pendingExit?: { code: number | null; signal: NodeJS.Signals | null }
  private drainTimer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly child: SpawnedChildProcess,
    private readonly diagnostics: ClaudeCodeProcessDiagnostics,
    private readonly detached: boolean
  ) {
    child.stderr.on('data', (chunk: Buffer | string) => this.stderrTail.append(chunk))
    child.stderr.once('close', () => {
      this.stderrClosed = true
      this.deliverExit()
    })
    child.stderr.once('error', () => {
      this.stderrClosed = true
      this.deliverExit()
    })
    child.once('exit', (code, signal) => {
      if (code !== null) diagnostics.exitCode = code
      if (signal !== null) diagnostics.exitSignal = signal
      this.pendingExit = { code, signal }
      if (this.stderrClosed) return this.deliverExit()
      this.drainTimer = setTimeout(() => {
        child.stderr.destroy()
        this.deliverExit()
      }, STDERR_DRAIN_GRACE_MS)
      this.drainTimer.unref?.()
    })
    child.once('error', (error) => {
      // Only pre-launch child errors mean the runtime never started. Once a pid is
      // assigned the process launched, so a later child error must not set
      // `spawnFailed` — otherwise the exit card claims the runtime never launched
      // and drops the exit diagnosis/reference. The exception is cross-spawn's
      // synthetic Windows ENOENT: its shell pid exists even though the runtime
      // executable never launched (see `isSyntheticSpawnEnoent`).
      if (isPreLaunchSpawnError(error, child.pid)) {
        recordClaudeCodeSpawnError(diagnostics, error)
        logClaudeCodeProcessFailure(diagnostics)
      } else {
        logger.warn('Claude Code child error after launch', {
          reference: diagnostics.reference,
          executable: diagnostics.executable,
          pid: child.pid
        })
      }
      this.events.emit('error', error)
    })
  }

  get stdin() {
    return this.child.stdin
  }

  get stdout() {
    return this.child.stdout
  }

  get killed() {
    return this.child.killed
  }

  get exitCode() {
    return this.child.exitCode
  }

  get signalCode() {
    return this.child.signalCode
  }

  get pid() {
    return this.child.pid
  }

  kill(signal: NodeJS.Signals): boolean {
    // Windows has no signal-driven process-group cleanup, so a plain kill orphans the CLI's descendants.
    if (process.platform === 'win32' && this.child.pid !== undefined) {
      killProcessTree(this.child as unknown as ChildProcess)
      return true
    }
    if (this.detached && this.child.pid && this.child.exitCode === null && !this.child.signalCode) {
      try {
        return process.kill(-this.child.pid, signal)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
      }
    }
    return this.child.kill(signal)
  }

  on(event: 'exit', listener: ExitListener): void
  on(event: 'error', listener: ErrorListener): void
  on(event: 'exit' | 'error', listener: ExitListener | ErrorListener): void {
    this.events.on(event, listener)
  }

  once(event: 'exit', listener: ExitListener): void
  once(event: 'error', listener: ErrorListener): void
  once(event: 'exit' | 'error', listener: ExitListener | ErrorListener): void {
    this.events.once(event, listener)
  }

  off(event: 'exit', listener: ExitListener): void
  off(event: 'error', listener: ErrorListener): void
  off(event: 'exit' | 'error', listener: ExitListener | ErrorListener): void {
    this.events.off(event, listener)
  }

  private deliverExit(): void {
    const exit = this.pendingExit
    if (!exit) return
    this.pendingExit = undefined
    if (this.drainTimer) clearTimeout(this.drainTimer)
    recordClaudeCodeProcessExit(this.diagnostics, exit.code, exit.signal, this.stderrTail.read())
    if (exit.code !== 0) logClaudeCodeProcessFailure(this.diagnostics)
    this.events.emit('exit', exit.code, exit.signal)
  }
}

/**
 * Owns every Claude Code CLI handle this app spawns: the stdio contract that arms the CLI's own
 * parent-death exit, plus the registry a shutdown sweep needs. Consumers `@DependsOn` it so it
 * initialises first and therefore stops last, after they have closed their queries.
 */
@Injectable('ClaudeCodeProcessManager')
@ServicePhase(Phase.WhenReady)
export class ClaudeCodeProcessManager extends BaseService {
  private readonly processes = new Set<TrackedSpawnedProcess>()

  /** Seam for tests. A constructor parameter would break the container's `ServiceConstructor` shape. */
  protected spawnProcess: SpawnProcess = (command, args, options) => spawnAgentChild(command, args, options)

  spawn(
    options: SpawnOptions & { detached?: boolean },
    diagnostics = createClaudeCodeProcessDiagnostics()
  ): SpawnedProcess {
    resetClaudeCodeProcessDiagnostics(diagnostics)
    // Remember which executable the spawn was attempted against so both the main-process log
    // and the spawn-failure terminalReason identify the resolved runtime file (#21898). The path
    // never crosses IPC: `createClaudeCodeProcessExitError` only forwards the safe exit status.
    if (typeof options.command === 'string' && options.command) diagnostics.executable = options.command
    const spawnOptions: Parameters<SpawnProcess>[2] = {
      cwd: options.cwd,
      env: sanitizeSpawnEnv(options.env),
      signal: options.signal,
      // Keeping stdin a pipe is also what makes the CLI exit on its own once this app dies.
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(options.detached && { detached: true })
    }
    let rawChild: SpawnedChildProcess
    try {
      rawChild = this.spawnProcess(options.command, options.args, spawnOptions)
    } catch (error) {
      const uid = macOsForkFallbackUid(error)
      if (uid === undefined) {
        recordSynchronousSpawnFailure(diagnostics, error)
        throw error
      }

      logger.warn('Retrying Claude Code process spawn through macOS fork fallback', {
        reference: diagnostics.reference
      })
      try {
        rawChild = this.spawnProcess(options.command, options.args, { ...spawnOptions, uid })
      } catch (retryError) {
        recordSynchronousSpawnFailure(diagnostics, retryError)
        throw retryError
      }
    }
    diagnostics.exited = new Promise<void>((resolve) => {
      rawChild.once('exit', () => resolve())
      rawChild.once('error', (error) => {
        // Cross-spawn replaces the shell's `exit` with this synthetic error, so
        // without the pre-launch check the exit barrier would never settle.
        if (isPreLaunchSpawnError(error, rawChild.pid)) resolve()
      })
    })
    const child = new ManagedClaudeCodeProcess(
      rawChild,
      diagnostics,
      options.detached === true
    ) as TrackedSpawnedProcess
    this.processes.add(child)
    // Untracked on the raw exit, not the wrapper's — no reason to hold a dead handle through the drain.
    rawChild.once('exit', () => this.processes.delete(child))
    child.once('error', () => {
      // `diagnostics.spawnFailed` is already recorded by the managed child's
      // error listener, which runs before this wrapper listener.
      if (child.pid === undefined || diagnostics.spawnFailed === true) this.processes.delete(child)
    })
    return child
  }

  /**
   * Best-effort sweep over the handles this app spawned. Synchronous and waits for nothing — the OS
   * can cut shutdown short at any point, so a child that must not outlive the app cannot rely on
   * this running.
   */
  killAll(signal: NodeJS.Signals): void {
    for (const child of [...this.processes]) {
      if (this.hasExited(child)) {
        this.processes.delete(child)
        continue
      }
      try {
        child.kill(signal)
      } catch (error) {
        logger.warn('Failed to signal Claude Code subprocess', { signal, error })
      }
    }
  }

  protected onStop(): void {
    this.killAll('SIGTERM')
  }

  private hasExited(child: TrackedSpawnedProcess): boolean {
    return child.exitCode !== null || child.signalCode != null
  }
}

/** Stable reference for SDK `Options`, so a warm signature stays comparable across queries. */
export const spawnClaudeCodeProcess = (options: SpawnOptions): SpawnedProcess =>
  application.get('ClaudeCodeProcessManager').spawn(options)

export { createClaudeCodeProcessDiagnostics } from './processExitDiagnostics'

export const createSpawnClaudeCodeProcess =
  (diagnostics: ClaudeCodeProcessDiagnostics) =>
  (options: SpawnOptions & { detached?: boolean }): SpawnedProcess =>
    application.get('ClaudeCodeProcessManager').spawn(options, diagnostics)
