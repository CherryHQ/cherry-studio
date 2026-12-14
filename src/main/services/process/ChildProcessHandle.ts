import type { ChildProcess, SpawnOptions } from 'node:child_process'

import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'
import { crossPlatformSpawn, terminateProcessTree, waitForProcessExit } from '@main/utils/processRunner'
import { getShellEnv } from '@main/utils/shellEnv'

import type { ChildProcessOptions, ProcessLogLine } from './types'
import { DEFAULT_KILL_TIMEOUT_MS, ProcessState } from './types'

class ProcessStartCancelledError extends Error {}

export class ChildProcessHandle {
  readonly id: string

  private _state: ProcessState = ProcessState.Idle
  private _pid: number | undefined = undefined
  private _process: ChildProcess | undefined = undefined
  private _exited = false
  private _startPromise: Promise<void> | undefined = undefined
  private _cancelStart: (() => void) | undefined = undefined
  private _stopPromise: Promise<void> | undefined = undefined
  private readonly def: ChildProcessOptions
  private readonly canStart: () => boolean
  private readonly logger: ReturnType<typeof loggerService.withContext>

  onStarted: ((pid: number) => void) | undefined = undefined
  onExited: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined = undefined
  onError: ((error: Error) => void) | undefined = undefined
  onLog: ((line: ProcessLogLine) => void) | undefined = undefined

  constructor(def: ChildProcessOptions, canStart: () => boolean = () => true) {
    this.def = def
    this.id = def.id
    this.canStart = canStart
    this.logger = loggerService.withContext(`Process:${def.id}`)
  }

  get state(): ProcessState {
    return this._state
  }

  get pid(): number | undefined {
    return this._pid
  }

  get skipOnStop(): boolean {
    return this.def.skipOnStop ?? false
  }

  async start(): Promise<void> {
    if (this._state === ProcessState.Starting) {
      return this._startPromise!
    }
    if (this._state === ProcessState.Running || this._state === ProcessState.Stopping) {
      throw new Error(`Process ${this.id} is already running (state: ${this._state})`)
    }
    if (!this.canStart()) {
      throw new Error(`Process ${this.id} cannot start during shutdown`)
    }

    this.logger.info(`Starting process: ${this.def.command}`)
    this._state = ProcessState.Starting
    this._exited = false

    let cancelStart!: () => void
    const cancelled = new Promise<never>((_, reject) => {
      cancelStart = () => reject(new ProcessStartCancelledError(`Process ${this.id} start was cancelled`))
    })
    this._cancelStart = cancelStart
    const startPromise = this.startProcess(cancelled)
    this._startPromise = startPromise
    try {
      await startPromise
    } finally {
      if (this._startPromise === startPromise) {
        this._startPromise = undefined
        this._cancelStart = undefined
      }
    }
  }

  // Owners with a complete environment need the streams immediately for readiness probes.
  spawnPrepared(options: SpawnOptions & { env: NodeJS.ProcessEnv }): ChildProcess {
    if (!this.canStart() || this._state !== ProcessState.Idle) throw new Error(`Cannot spawn ${this.id}`)
    this._state = ProcessState.Starting
    try {
      const child = this.spawnChild(options, true)
      this._startPromise = this.waitForSpawn(child)
      // The owner consumes startup errors through the child's error event.
      void this._startPromise.catch(() => {})
      return child
    } catch (error) {
      this.handleProcessExit(null, null)
      throw error
    }
  }

  private spawnChild(options: SpawnOptions & { env: NodeJS.ProcessEnv }, ownerObservesStreams = false): ChildProcess {
    const child = crossPlatformSpawn(this.def.command, this.def.args ?? [], options)
    this._process = child
    this.registerProcessListeners(child, ownerObservesStreams)
    return child
  }

  private async startProcess(cancelled: Promise<never>): Promise<void> {
    let child: ChildProcess
    try {
      const shellEnv = await Promise.race([getShellEnv(), cancelled])
      const env = this.def.env ? { ...shellEnv, ...this.def.env } : shellEnv
      for (const name of Object.keys(env)) {
        if (env[name] === undefined) delete env[name]
      }
      child = this.spawnChild({
        cwd: this.def.cwd,
        env,
        detached: this.def.detached,
        stdio: this.def.stdio
      })
      if (this.def.detached) child.unref()

      await this.waitForSpawn(child)
    } catch (err) {
      if (err instanceof ProcessStartCancelledError) {
        this._state = ProcessState.Stopped
      } else if (!this._exited) {
        this.handleProcessError(err as Error)
      }
      throw err
    }
  }

  private waitForSpawn(child: ChildProcess): Promise<void> {
    return new Promise((resolve, reject) => {
      const onSpawn = () => {
        child.off('error', onStartupError)
        this._state = ProcessState.Running
        const pid = child.pid
        this._pid = pid
        if (pid !== undefined) {
          this.logger.info(`Process started with pid ${pid}`)
          const onStarted = this.onStarted
          this.invokeCallback('onStarted', onStarted ? () => onStarted(pid) : undefined)
        }
        resolve()
      }
      const onStartupError = (err: Error) => {
        child.off('spawn', onSpawn)
        reject(err)
      }
      child.once('spawn', onSpawn)
      child.once('error', onStartupError)
    })
  }

  private registerProcessListeners(child: ChildProcess, ownerObservesStreams: boolean): void {
    child.once('exit', (code, signal) => this.handleProcessExit(code, signal))
    child.once('close', (code, signal) => {
      if (this._process === child) this.handleProcessExit(code, signal)
    })
    if (ownerObservesStreams) {
      // The owner handles diagnostics. A failed send after spawn does not mean the child exited.
      child.on('error', () => {
        if (this._process === child && this._state === ProcessState.Starting) this.handleProcessExit(null, null)
      })
      return
    }
    child.stdout?.on('data', (data: Buffer) => this.handleLog('stdout', data))
    child.stderr?.on('data', (data: Buffer) => this.handleLog('stderr', data))
    child.on('error', (err) => this.handleProcessError(err))
  }

  private handleLog(stream: ProcessLogLine['stream'], data: Buffer): void {
    const line: ProcessLogLine = { processId: this.id, stream, data: data.toString(), timestamp: Date.now() }
    const onLog = this.onLog
    this.invokeCallback('onLog', onLog ? () => onLog(line) : undefined)
  }

  private handleProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this._exited) return
    this._exited = true
    this._pid = undefined
    this._process = undefined

    if (this._state === ProcessState.Stopping) {
      this._state = ProcessState.Stopped
      this.logger.info(`Process stopped (code=${code}, signal=${signal})`)
    } else if (code !== 0) {
      this._state = ProcessState.Crashed
      this.logger.warn(`Process crashed (code=${code}, signal=${signal})`)
    } else {
      this._state = ProcessState.Stopped
      this.logger.info(`Process exited cleanly (code=${code})`)
    }

    const onExited = this.onExited
    this.invokeCallback('onExited', onExited ? () => onExited(code, signal) : undefined)
  }

  private handleProcessError(err: Error): void {
    const onError = this.onError
    this.invokeCallback('onError', onError ? () => onError(err) : undefined)
    if (this._exited) return
    this._exited = true
    this._state = ProcessState.Crashed
    this._pid = undefined
    this._process = undefined
    if (!onError) this.logger.error(`Process error: ${err.message}`, err)
    const onExited = this.onExited
    this.invokeCallback('onExited', onExited ? () => onExited(null, null) : undefined)
  }

  private invokeCallback(name: string, callback: (() => void) | undefined): void {
    if (!callback) return
    try {
      callback()
    } catch (error) {
      this.logger.error(`${name} callback failed`, error as Error)
    }
  }

  stop(): Promise<void> {
    if (this._stopPromise) return this._stopPromise
    if (this._state === ProcessState.Starting) this._cancelStart?.()

    const stopPromise = this._state === ProcessState.Starting ? this.stopAfterStart() : this.stopRunningProcess()
    const trackedPromise = stopPromise.finally(() => {
      if (this._stopPromise === trackedPromise) this._stopPromise = undefined
    })
    this._stopPromise = trackedPromise
    return trackedPromise
  }

  private async stopAfterStart(): Promise<void> {
    try {
      await this._startPromise
    } catch {
      return
    }
    await this.stopRunningProcess()
  }

  private async stopRunningProcess(): Promise<void> {
    if (this._state !== ProcessState.Running && this._state !== ProcessState.Stopping) return

    if (this._state === ProcessState.Running) {
      this._state = ProcessState.Stopping
      this.logger.info(`Stopping process (pid=${this._pid})`)
    }

    const child = this._process
    if (!child) {
      this._state = ProcessState.Stopped
      return
    }

    await this.stopProcess(child)
  }

  private async stopProcess(child: ChildProcess): Promise<void> {
    const killTimeoutMs = this.def.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS
    const deadline = Date.now() + killTimeoutMs
    if (isWin && this.def.forceOnWindows) {
      const exited = waitForProcessExit(child, killTimeoutMs)
      await this.signalProcess(child, true)
      if (!(await exited)) throw new Error(`Process ${this.id} did not exit after forced termination`)
      return
    }
    const gracefulTimeoutMs = Math.floor(killTimeoutMs * 0.75)

    const gracefulExit = waitForProcessExit(child, gracefulTimeoutMs)
    await this.signalProcess(child, false)
    if (await gracefulExit) {
      return
    }

    this.logger.warn(`Kill timeout reached, sending SIGKILL to pid=${this._pid ?? child.pid}`)
    const forcedExit = waitForProcessExit(child, Math.max(0, deadline - Date.now()))
    await this.signalProcess(child, true)
    if (!(await forcedExit)) {
      throw new Error(`Process ${this.id} did not exit after forced termination`)
    }
  }

  async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }

  private async signalProcess(child: ChildProcess, force: boolean): Promise<void> {
    if (isWin || this.def.detached) {
      await terminateProcessTree(child, force, this.id)
      return
    }

    child.kill(force ? 'SIGKILL' : 'SIGTERM')
  }
}
