import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer, type Socket } from 'node:net'

import { spawn as spawnPty, type IPty } from 'node-pty'
import * as z from 'zod'

import { sanitizeSpawnEnv } from '@main/utils/env'

import type { TerminalCleanup, TerminalLaunch, TerminalResourceId } from '../contracts'

// Both native helpers reserve this helper status for failures before any child can exist.
const exitBeforeConnect = 72
const nativeEvent = z.object({
  event: z.enum(['ready', 'running', 'exit', 'empty', 'no_child', 'error']),
  scopeId: z.uuid(),
  value: z.number().int(),
  signal: z.number().int().nonnegative()
})
export interface ManagedProcessOptions {
  id: TerminalResourceId
  helperFile: string
  launch: TerminalLaunch
  onOutput: (data: Uint8Array, source: 'stdout' | 'stderr' | 'terminal') => void
  onExit: (exitCode: number | null, signal: number | null) => void
  onClosed: (cleanup: TerminalCleanup) => void
  onFault: (error: Error) => void
}

export class ManagedProcess {
  private readonly server = createServer((socket) => this.connect(socket))
  private readonly started = Promise.withResolvers<void>()
  private readonly ended = Promise.withResolvers<TerminalCleanup>()
  private socket?: Socket
  private pipe?: ChildProcessWithoutNullStreams
  private pty?: IPty
  private stopRequested = false
  private forceRequested = false
  private forceCommand: 'K' | 'F' = 'K'
  private helperExited = false
  private drainTimer?: NodeJS.Timeout
  private empty = false
  private finished = false
  private launched = false
  private running = false
  private rootExited = false
  private startPromise?: Promise<void>
  private closing?: Promise<TerminalCleanup>
  private readonly connections = new Set<Socket>()

  constructor(private readonly options: ManagedProcessOptions) {
    this.server.maxConnections = 2
    this.server.on('error', (error) => this.fail(error))
    void this.started.promise.catch(() => {})
  }

  start(): Promise<void> {
    return (this.startPromise ??= this.launch())
  }

  private async launch(): Promise<void> {
    const timer = setTimeout(() => this.fail(new Error('Terminal scope startup timed out')), 10_000)
    timer.unref()
    try {
      await new Promise<void>((resolve, reject) => {
        this.server.once('error', reject)
        this.server.listen(0, '127.0.0.1', () => {
          this.server.off('error', reject)
          resolve()
        })
      })
      if (this.stopRequested) {
        this.finish('confirmed')
        throw new Error('Terminal scope is closing')
      }
      const address = this.server.address()
      if (address === null || typeof address === 'string') throw new Error('Terminal scope listener is unavailable')
      const { launch, helperFile, id } = this.options
      const args = [String(address.port), id, launch.kind, '--', launch.file, ...launch.args]
      const launchEnv = sanitizeSpawnEnv(launch.env)
      if (launch.kind === 'pipe') {
        const child = spawn(helperFile, args, {
          cwd: launch.cwd,
          env: launchEnv,
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: 'pipe'
        })
        this.pipe = child
        child.stdout.on('data', (data: Buffer) => this.options.onOutput(data, 'stdout'))
        child.stderr.on('data', (data: Buffer) => this.options.onOutput(data, 'stderr'))
        child.stdin.on('error', (error) => {
          if (!this.stopRequested) this.options.onFault(error)
        })
        child.once('spawn', () => {
          this.launched = true
        })
        child.once('error', (error) => {
          this.fail(error)
          if (!this.launched) this.finish('confirmed')
        })
        child.once('close', (code) => this.helperExit(code))
      } else {
        this.launched = true
        this.pty = spawnPty(helperFile, args, {
          cwd: launch.cwd,
          env: launchEnv,
          cols: launch.cols,
          rows: launch.rows,
          name: 'xterm-256color',
          handleFlowControl: false,
          useConpty: true
        })
        this.launched = true
        this.pty.onData((data) => this.options.onOutput(Buffer.from(data, 'utf8'), 'terminal'))
        this.pty.onExit(({ exitCode }) => this.helperExit(exitCode))
      }
      await this.started.promise
      if (launch.kind === 'pipe') this.pipe?.stdin.end(launch.stdin)
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      // node-pty throws these exact native errors before any child exists.
      if (!this.pty && !this.pipe && ['forkpty(3) failed.', 'posix_spawnp failed.'].includes(error.message))
        this.launched = false
      this.fail(error)
      if (!this.launched && !this.pipe) this.finish('confirmed')
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private helperExit(code: number | null): void {
    this.helperExited = true
    if (code === exitBeforeConnect && !this.socket) {
      this.started.reject(new Error('Terminal scope failed before connecting'))
      this.finish('confirmed')
      return
    }
    if (this.finished || this.empty || this.socket?.closed) {
      this.finish(this.empty ? 'confirmed' : 'unconfirmed')
      return
    }
    // Process exit and control frames travel on independent transports.
    this.drainTimer = setTimeout(() => this.finish('unconfirmed'), 5000)
    this.drainTimer.unref()
  }

  private connect(socket: Socket): void {
    this.connections.add(socket)
    let buffer = ''
    socket.on('error', (error) => {
      if (socket === this.socket && !this.finished) this.fail(error)
    })
    socket.on('close', () => {
      this.connections.delete(socket)
      if (socket === this.socket && this.helperExited) this.finish(this.empty ? 'confirmed' : 'unconfirmed')
      if (socket === this.socket && !this.empty && !this.finished)
        this.fail(new Error('Terminal scope control disconnected'))
    })
    socket.on('data', (data: Buffer) => {
      buffer += data.toString('utf8')
      if (buffer.length > 4096) {
        if (socket === this.socket) this.fail(new Error('Terminal scope frame exceeds limit'))
        socket.destroy()
        return
      }
      for (let newline = buffer.indexOf('\n'); newline !== -1; newline = buffer.indexOf('\n')) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        try {
          const frame = nativeEvent.parse(JSON.parse(line))
          if (frame.scopeId !== this.options.id || (this.socket && this.socket !== socket)) {
            socket.destroy()
            return
          }
          if (!this.socket) {
            if (frame.event === 'no_child') {
              this.socket = socket
              this.empty = true
              this.fail(new Error(`Terminal scope launch failed (${frame.value})`))
              if (this.helperExited) this.finish('confirmed')
              return
            }
            if (frame.event !== 'ready') {
              socket.destroy()
              return
            }
            this.socket = socket
            this.server.close()
          }
          switch (frame.event) {
            case 'ready':
              socket.write(this.stopRequested ? 'K' : 'S')
              break
            case 'running':
              this.running = true
              this.started.resolve()
              break
            case 'exit':
              if (this.rootExited) throw new Error('Duplicate terminal root exit')
              this.rootExited = true
              if (this.running) this.options.onExit(frame.value === -1 ? null : frame.value, frame.signal || null)
              break
            case 'empty':
              if (!this.rootExited) throw new Error('Terminal scope reported empty before root exit')
              this.empty = true
              if (this.helperExited) this.finish('confirmed')
              break
            case 'error':
              this.fail(new Error(`Terminal scope backend failed (${frame.value})`))
              break
          }
        } catch (cause) {
          const error = cause instanceof Error ? cause : new Error(String(cause))
          if (socket === this.socket) this.fail(error)
          else socket.destroy()
        }
      }
    })
  }

  private fail(error: Error): void {
    if (this.finished) return
    this.started.reject(error)
    this.options.onFault(error)
    void this.close()
  }

  private finish(cleanup: TerminalCleanup): void {
    if (this.finished) return
    this.finished = true
    clearTimeout(this.drainTimer)
    this.started.reject(new Error('Terminal scope exited before startup acknowledgement'))
    if (this.server.listening) this.server.close()
    for (const socket of this.connections) socket.destroy()
    this.ended.resolve(cleanup)
    this.options.onClosed(cleanup)
  }

  close(stopJobs = false): Promise<TerminalCleanup> {
    if (this.finished) return this.ended.promise
    // Explicit close may join a root-exit cleanup after its force timer already fired.
    if (process.platform !== 'win32' && stopJobs && this.forceCommand !== 'F') {
      this.forceCommand = 'F'
      if (this.closing && this.forceRequested) this.socket?.write(this.forceCommand)
    }
    if (this.closing) return this.closing
    this.stopRequested = true
    if (!this.startPromise) {
      this.finish('confirmed')
      return this.ended.promise
    }
    // Once the helper reports root exit, Win32 has already consumed or ignored T.
    // Sending it during the helper's final half-close can reset the socket and lose `empty`.
    if (!this.empty && (process.platform !== 'win32' || !this.rootExited || this.forceRequested))
      this.socket?.write(this.forceRequested ? this.forceCommand : 'T')
    this.closing = new Promise<TerminalCleanup>((resolve) => {
      const force = setTimeout(() => {
        this.forceRequested = true
        if (!this.empty) this.socket?.write(this.forceCommand)
      }, 3000)
      const deadline = setTimeout(() => resolve('unconfirmed'), 5000)
      force.unref()
      deadline.unref()
      void this.ended.promise.then((cleanup) => {
        clearTimeout(force)
        clearTimeout(deadline)
        resolve(cleanup)
      })
    }).finally(() => {
      this.closing = undefined
    })
    return this.closing
  }

  async write(data: string | Buffer): Promise<void> {
    if (this.stopRequested || this.finished || !this.pty) throw new Error('Terminal scope is not writable')
    if (!this.running) await this.started.promise
    if (this.stopRequested || this.finished) throw new Error('Terminal scope is not writable')
    return this.pty.writeAsync(data)
  }

  resize(cols: number, rows: number): void {
    if (this.stopRequested || this.finished || !this.pty) throw new Error('Terminal scope is not resizable')
    this.pty.resize(cols, rows)
  }
}
