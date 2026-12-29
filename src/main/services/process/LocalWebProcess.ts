import type { ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'

import { Mutex } from 'async-mutex'

import { application } from '@application'
import { loggerService } from '@logger'
import { isWin } from '@main/core/platform'
import { createOutputTail } from '@main/utils/processRunner'

const logger = loggerService.withContext('LocalWebProcess')
const OUTPUT_LIMIT = 32 * 1024

interface WebLaunch {
  command: string
  args: string[]
  env: NodeJS.ProcessEnv
  cwd?: string
  timeout?: { ms: number; error: () => Error }
  ready: (child: ChildProcess, signal: AbortSignal) => Promise<string>
  onExit: (stopping: boolean, code: number | null, signal: NodeJS.Signals | null) => void
  onError?: (error: Error, current: boolean) => void
  startupError?: (diagnostic: string) => Error
  terminate?: (child: ChildProcess, failedStart: boolean) => Promise<void>
}

/** One launch queue per service or preset. Only children spawned here are owned. */
export class LocalWebProcess {
  readonly mutex = new Mutex()
  private readonly starts = new Set<AbortController>()
  private current?: { child: ChildProcess; stopping: boolean; terminate: (failedStart: boolean) => Promise<void> }
  closing = false

  constructor(
    private readonly id: string,
    private readonly name: string
  ) {}

  get child() {
    return this.current?.child
  }

  get starting() {
    return this.starts.size > 0
  }

  async runStart<T>(start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.closing) throw new Error(`${this.name} is unavailable during application shutdown`)
    const controller = new AbortController()
    this.starts.add(controller)
    try {
      return await this.mutex.runExclusive(() => {
        controller.signal.throwIfAborted()
        return start(controller.signal)
      })
    } finally {
      this.starts.delete(controller)
    }
  }

  runStop<T>(stop: () => Promise<T>): Promise<T> {
    // Cancel queued starts too, before waiting for the running operation to yield.
    for (const controller of this.starts) controller.abort(new Error(`${this.name} startup was cancelled`))
    return this.mutex.runExclusive(stop)
  }

  async stopChild(failedStart = false): Promise<void> {
    const current = this.current
    if (!current) return
    current.stopping = true
    try {
      await current.terminate(failedStart)
    } finally {
      current.stopping = false
    }
  }

  async launch(signal: AbortSignal, options: WebLaunch): Promise<string> {
    signal.throwIfAborted()
    if (this.current) throw new Error(`${this.name} is still running`)
    const manager = application.get('ProcessManager')
    const child = manager.spawn(this.id, options.command, options.args, {
      env: options.env,
      cwd: options.cwd,
      detached: !isWin,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const handle = manager.get(this.id)!
    const { terminate, onExit, onError } = options
    const current = {
      child,
      stopping: false,
      terminate: async (failedStart: boolean) => {
        if (terminate) return terminate(child, failedStart)
        if (child.pid) await handle.stop()
        else this.current = undefined
      }
    }
    this.current = current
    const startup = new AbortController()
    handle.onExited = (code, childSignal) => {
      if (this.current !== current) return
      this.current = undefined
      startup.abort(new Error(`${this.name} exited before it was ready (code ${code}, signal ${childSignal})`))
      onExit(current.stopping, code, childSignal)
    }
    // Keep the spawn error before the handle turns a failed spawn into an exit without a code.
    child.prependListener('error', (error) => {
      const active = this.current === current
      if (active) startup.abort(error)
      onError?.(error, active)
    })

    try {
      const url = await this.waitForReady(child, options, startup, signal)
      signal.throwIfAborted()
      startup.signal.throwIfAborted()
      return url
    } catch (error) {
      if (this.current === current) {
        await this.stopChild(true).catch((stopError) =>
          logger.warn(`Failed to stop ${this.name} after launch failure`, stopError as Error)
        )
      }
      throw error
    }
  }

  private async waitForReady(child: ChildProcess, options: WebLaunch, startup: AbortController, signal: AbortSignal) {
    const readySignal = AbortSignal.any([signal, startup.signal])
    const timeout = setTimeout(
      () => startup.abort(options.timeout?.error() ?? new Error(`${this.name} startup timed out`)),
      options.timeout?.ms ?? 30_000
    )
    const stdout = createOutputTail(OUTPUT_LIMIT)
    const stderr = createOutputTail(OUTPUT_LIMIT)
    if (options.startupError) {
      child.stdout?.on('data', stdout.append)
      child.stderr?.on('data', stderr.append)
    }
    try {
      const ready = options.ready(child, readySignal)
      child.stdout?.resume()
      child.stderr?.resume()
      return await untilAborted(ready, readySignal)
    } catch (error) {
      if (!options.startupError) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw options.startupError([message, stderr.read(), stdout.read()].filter(Boolean).join('\n'))
    } finally {
      clearTimeout(timeout)
      child.stdout?.off('data', stdout.append)
      child.stderr?.off('data', stderr.append)
    }
  }
}

// A probe may still be pending when its child exits or the startup deadline expires.
async function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  const cancelled = Promise.withResolvers<never>()
  const onAbort = () => cancelled.reject(signal.reason)
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  try {
    return await Promise.race([cancelled.promise, pending])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export async function pollWebPage(
  signal: AbortSignal,
  probe: () => Promise<string | undefined>,
  interval = 300,
  initialDelay = 0
) {
  for (let delay = initialDelay; ; delay = interval) {
    if (delay) {
      const wait = Promise.withResolvers<void>()
      const timer = setTimeout(wait.resolve, delay)
      try {
        await untilAborted(wait.promise, signal)
      } finally {
        clearTimeout(timer)
      }
    }
    signal.throwIfAborted()
    const url = await probe()
    if (url) return url
  }
}

export async function readWebUrl(
  child: ChildProcess,
  signal: AbortSignal,
  parse: (output: string) => string | undefined
) {
  const output = createOutputTail(OUTPUT_LIMIT)
  const { promise, resolve } = Promise.withResolvers<string>()
  const onData = (chunk: Buffer) => {
    output.append(chunk)
    // A token can span multiple chunks. Only parse complete lines.
    const text = output.read()
    const url = parse(text.slice(0, text.lastIndexOf('\n') + 1))
    if (url) resolve(url)
  }
  child.stdout?.on('data', onData)
  try {
    return await untilAborted(promise, signal)
  } finally {
    child.stdout?.off('data', onData)
  }
}

export async function availableWebPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  if (!address || typeof address === 'string' || address.port < 1) throw new Error('Cannot allocate Web UI port')
  return address.port
}
