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

import { launchSizeErrno, type ClaudeCodeLaunchInput } from './claudeCodeLaunchSize'
import {
  type ClaudeCodeProcessDiagnostics,
  createClaudeCodeProcessDiagnostics,
  createClaudeCodeProcessExitError,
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
  logger.warn('Claude Code process failed', {
    reference: diagnostics.reference,
    category: diagnostics.category,
    exitCode: diagnostics.exitCode,
    exitStatusName: diagnostics.exitCode !== undefined ? getExitStatusName(diagnostics.exitCode) : undefined,
    exitSignal: diagnostics.exitSignal,
    spawnFailed: diagnostics.spawnFailed,
    launchSize: diagnostics.launchSize
  })
}

function recordSynchronousSpawnFailure(
  diagnostics: ClaudeCodeProcessDiagnostics,
  error: unknown,
  launch: ClaudeCodeLaunchInput
): void {
  if (!(error instanceof Error) && !launchSizeErrno(error)) return
  recordClaudeCodeSpawnError(diagnostics, error as Error, launch)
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
      recordClaudeCodeSpawnError(diagnostics, error)
      logClaudeCodeProcessFailure(diagnostics)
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
        recordSynchronousSpawnFailure(diagnostics, error, {
          command: options.command,
          args: options.args,
          env: options.env,
          cwd: options.cwd
        })
        // SDK query() constructs the process before the query loop can wrap synchronous failures.
        if (diagnostics.category === 'launch_size') throw createClaudeCodeProcessExitError(error as Error, diagnostics)
        throw error
      }

      logger.warn('Retrying Claude Code process spawn through macOS fork fallback', {
        reference: diagnostics.reference
      })
      try {
        rawChild = this.spawnProcess(options.command, options.args, { ...spawnOptions, uid })
      } catch (retryError) {
        recordSynchronousSpawnFailure(diagnostics, retryError, {
          command: options.command,
          args: options.args,
          env: options.env,
          cwd: options.cwd
        })
        if (diagnostics.category === 'launch_size')
          throw createClaudeCodeProcessExitError(retryError as Error, diagnostics)
        throw retryError
      }
    }
    diagnostics.exited = new Promise<void>((resolve) => {
      rawChild.once('exit', () => resolve())
      rawChild.once('error', () => {
        if (rawChild.pid === undefined) resolve()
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
      if (child.pid === undefined) this.processes.delete(child)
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
