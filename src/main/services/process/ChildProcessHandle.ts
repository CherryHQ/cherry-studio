import type { ChildProcess, SpawnOptions } from 'node:child_process'

import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'
import { crossPlatformSpawn, terminateProcessTree, waitForProcessExit } from '@main/utils/processRunner'
import { getShellEnv } from '@main/utils/shellEnv'

import type { ChildProcessOptions, ProcessLogChunk } from './types'
import { DEFAULT_KILL_TIMEOUT_MS, ProcessState } from './types'

class ProcessStartCancelledError extends Error {}

export class ChildProcessHandle {
  readonly id: string

  private _state: ProcessState = ProcessState.Idle
  private _pid: number | undefined = undefined
  private _process: ChildProcess | undefined = undefined
  private generation = 0
  private _startPromise: Promise<void> | undefined = undefined
  private _cancelStart: (() => void) | undefined = undefined
  private _stopPromise: Promise<void> | undefined = undefined
  private readonly def: ChildProcessOptions
  private readonly assertCanStart?: () => void
  private releasePrepared?: () => void
  private readonly logger: ReturnType<typeof loggerService.withContext>

  onStarted: ((pid: number) => void) | undefined = undefined
  onExited: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined = undefined
  onError: ((error: Error) => void) | undefined = undefined
  onLog: ((chunk: ProcessLogChunk) => void) | undefined = undefined

  constructor(def: ChildProcessOptions, assertCanStart?: () => void) {
    this.def = def
    this.id = def.id
    this.assertCanStart = assertCanStart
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
    this.assertCanStart?.()

    this.logger.info(`Starting process: ${this.def.command}`)
    this._state = ProcessState.Starting
    this.generation++

    let startCancelled = false
    let cancelStart!: () => void
    const cancelled = new Promise<never>((_, reject) => {
      cancelStart = () => {
        startCancelled = true
        reject(new ProcessStartCancelledError(`Process ${this.id} start was cancelled`))
      }
    })
    this._cancelStart = cancelStart
    const startPromise = this.startProcess(cancelled, () => startCancelled)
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
  spawnPrepared(options: SpawnOptions & { env: NodeJS.ProcessEnv }, release: () => void): ChildProcess {
    this.assertCanStart?.()
    if (this._state !== ProcessState.Idle) throw new Error(`Cannot spawn ${this.id}`)
    this.releasePrepared = release
    this._state = ProcessState.Starting
    const { child, started } = this.spawnChild(options, true)
    this._startPromise = started
    // The owner consumes startup errors through the child's error event.
    void started.catch(() => {})
    return child
  }

  private async startProcess(cancelled: Promise<never>, isCancelled: () => boolean): Promise<void> {
    let shellEnv: NodeJS.ProcessEnv
    try {
      shellEnv = await Promise.race([getShellEnv(), cancelled])
      if (isCancelled()) {
        throw new ProcessStartCancelledError(`Process ${this.id} start was cancelled`)
      }
    } catch (err) {
      if (err instanceof ProcessStartCancelledError || isCancelled()) {
        this._state = ProcessState.Stopped
        throw err instanceof ProcessStartCancelledError
          ? err
          : new ProcessStartCancelledError(`Process ${this.id} start was cancelled`)
      }
      this.failStartup(err as Error)
      throw err
    }
    // Re-check admission after the async env lookup so shutdown or unregistration cannot be bypassed.
    try {
      this.assertCanStart?.()
    } catch (err) {
      this._state = ProcessState.Stopped
      throw err
    }
    const env = { ...shellEnv, ...this.def.env }
    for (const name of Object.keys(env)) {
      if (env[name] === undefined) delete env[name]
    }
    const { child, started } = this.spawnChild(
      {
        cwd: this.def.cwd,
        env,
        detached: this.def.detached,
        stdio: this.def.stdio
      },
      false
    )
    if (this.def.detached) child.unref()
    await started
  }

  private spawnChild(options: SpawnOptions & { env: NodeJS.ProcessEnv }, ownerObservesStreams: boolean) {
    let child: ChildProcess
    try {
      child = crossPlatformSpawn(this.def.command, this.def.args ?? [], options)
    } catch (error) {
      this.failStartup(error as Error, ownerObservesStreams)
      throw error
    }

    this._process = child
    const generation = this.generation
    if (!ownerObservesStreams) {
      // A child may drain after exit, but its output must never enter a replacement's stream.
      for (const stream of ['stdout', 'stderr'] as const) {
        child[stream]?.on('data', (data: Buffer) => {
          if (this.generation === generation) this.handleLog(stream, data)
        })
      }
    }
    const started = new Promise<void>((resolve, reject) => {
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this._process !== child) return
        if (this._state === ProcessState.Starting) reject(new Error(`Process ${this.id} exited before spawn`))
        this.handleProcessExit(code, signal)
      }
      child.once('exit', onExit)
      child.once('close', onExit)
      child.on('error', (error) => {
        if (this._process !== child) return
        if (this._state === ProcessState.Starting) {
          reject(error)
          this.failStartup(error, ownerObservesStreams)
        } else if (!ownerObservesStreams) {
          // Failed sends and signals do not establish process exit.
          this.reportError(error)
        }
      })
      child.once('spawn', () => {
        if (this._process !== child || this._state !== ProcessState.Starting) return
        this._state = ProcessState.Running
        this._pid = child.pid
        const pid = child.pid
        const onStarted = this.onStarted
        if (pid !== undefined && onStarted) this.invokeCallback('onStarted', () => onStarted(pid))
        resolve()
      })
    })
    return { child, started }
  }

  private handleLog(stream: ProcessLogChunk['stream'], data: Buffer): void {
    const chunk: ProcessLogChunk = { processId: this.id, stream, data: data.toString(), timestamp: Date.now() }
    const onLog = this.onLog
    this.invokeCallback('onLog', onLog ? () => onLog(chunk) : undefined)
  }

  private handleProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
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

    this.releasePrepared?.()
    this.releasePrepared = undefined
    const onExited = this.onExited
    this.invokeCallback('onExited', onExited ? () => onExited(code, signal) : undefined)
  }

  private reportError(error: Error): void {
    const onError = this.onError
    if (onError) this.invokeCallback('onError', () => onError(error))
    else this.logger.error(`Process error: ${error.message}`, error)
  }

  private failStartup(error: Error, ownerObservesStreams = false): void {
    if (!ownerObservesStreams) this.reportError(error)
    this.handleProcessExit(null, null)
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
    const budget = this.def.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS
    const deadline = Date.now() + budget
    if (!(isWin && this.def.forceOnWindows)) {
      if (await this.signalAndWait(child, false, Math.floor(budget * 0.75))) return
    }
    if (this._process !== child) return
    const remaining = deadline - Date.now()
    if (remaining <= 0 || !(await this.signalAndWait(child, true, remaining))) {
      throw new Error(`Process ${this.id} did not exit after forced termination`)
    }
  }

  private async signalAndWait(child: ChildProcess, force: boolean, timeoutMs: number): Promise<boolean> {
    const exited = waitForProcessExit(child, timeoutMs)
    if (!isWin && !this.def.detached) {
      child.kill(force ? 'SIGKILL' : 'SIGTERM')
      return exited
    }

    // Bound delivery as well as exit, even if the helper's callback never arrives.
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs)
    })
    try {
      const delivery = terminateProcessTree(child, force, this.id, timeoutMs)
      return await Promise.race([Promise.all([delivery, exited]).then(([, done]) => done), timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }
}
