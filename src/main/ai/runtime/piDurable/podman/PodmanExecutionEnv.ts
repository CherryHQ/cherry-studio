import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

import type { Context } from '@earendil-works/chord/context'
import {
  type BinaryReader,
  type DirReader,
  ExecutionError,
  type ExecutionEnv,
  type FileChange,
  FileError,
  type FileInfo,
  type FileListing,
  type FileWatcher,
  type LineScan,
  type ListFilesOptions,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
  type ShellOutputInfo,
  type TextLine,
  type TextLineReader,
  type WatchTarget,
  err,
  ok
} from '@earendil-works/pi-durable/env'

import { loggerService } from '@logger'
import { type ContainerSandboxProvider, DEFAULT_SANDBOX_IMAGE, PODMAN_WORKSPACE_MOUNT } from '@shared/ai/agentSandbox'

import { formatPodmanBindMountArg, PodmanPathMapper, type ResolvedPodmanMount } from './pathMapper'
import { PODMAN_WORKER_SCRIPT, resolvePiDurableEnvHostDir } from './workerScript'

const execFileAsync = promisify(execFile)
const logger = loggerService.withContext('PodmanExecutionEnv')

const CONTAINER_WORKER_DIR = '/opt/cherry-worker'
const CONTAINER_PI_ENV_DIR = '/opt/pi-env'
const CONTAINER_LABEL_KEY = 'cherry-studio.managed'
const CONTAINER_SESSION_LABEL = 'cherry-studio.session'
const STARTUP_TIMEOUT_MS = 60_000
const STOP_TIMEOUT_MS = 5_000

interface SerializedError {
  kind: 'FileError' | 'ExecutionError' | 'Error'
  code?: string
  message: string
  path?: string
  spillPath?: string
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  onOutput?: (text: string, info: ShellOutputInfo) => void
}

function deserializeFileError(error: SerializedError): FileError {
  const code = (error.kind === 'FileError' && error.code ? error.code : 'unknown') as FileError['code']
  return new FileError(code, error.message, error.path)
}

function deserializeExecutionError(error: SerializedError): ExecutionError {
  const code = (error.kind === 'ExecutionError' && error.code ? error.code : 'unknown') as ExecutionError['code']
  const execErr = new ExecutionError(code, error.message)
  if (error.spillPath) execErr.spillPath = error.spillPath
  return execErr
}

export interface PodmanExecutionEnvOptions {
  /** Container runtime provider (`'podman'` or `'docker'`). Defaults to `'podman'`. */
  provider?: ContainerSandboxProvider
  /** Session identifier (used for container naming/labeling). */
  sessionId: string
  /** Resolved mount table (workspace + extra mounts + skills). */
  mounts: readonly ResolvedPodmanMount[]
  /** Container image with Node.js available. Defaults to `DEFAULT_SANDBOX_IMAGE`. */
  image?: string
  /** Network mode: `'none'` (isolated) or `'default'` (container engine default network). */
  network?: 'none' | 'default'
  /** Additional environment variables to pass into the container. */
  env?: Record<string, string>
  /** Override container CLI executable path (defaults to `provider`, mainly for tests). */
  podmanBin?: string
}

/**
 * Build the `podman run` arguments for starting the isolated worker container.
 * Exported for unit testing.
 */
export function buildPodmanRunArgs(options: {
  containerName: string
  sessionId: string
  image: string
  network: 'none' | 'default'
  mounts: readonly ResolvedPodmanMount[]
  workerHostDir: string
  piEnvHostDir: string
  env?: Record<string, string>
}): string[] {
  const args: string[] = [
    'run',
    '--rm',
    '-i',
    '--init',
    '--name',
    options.containerName,
    '--label',
    `${CONTAINER_LABEL_KEY}=true`,
    '--label',
    `${CONTAINER_SESSION_LABEL}=${options.sessionId}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=512',
    '--workdir',
    PODMAN_WORKSPACE_MOUNT
  ]

  if (options.network === 'none') {
    args.push('--network=none')
  }

  // On Linux rootless Podman, keep-id ensures files written to bind mounts keep the host user's UID/GID.
  if (process.platform === 'linux') {
    args.push('--userns=keep-id')
  }

  for (const mount of options.mounts) {
    args.push('--mount', formatPodmanBindMountArg(mount))
  }

  args.push(
    '--mount',
    `type=bind,source=${options.workerHostDir},target=${CONTAINER_WORKER_DIR},readonly=true`,
    '--mount',
    `type=bind,source=${options.piEnvHostDir},target=${CONTAINER_PI_ENV_DIR},readonly=true`
  )

  args.push('-e', `CHERRY_PODMAN_CWD=${PODMAN_WORKSPACE_MOUNT}`)

  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (!key || key.includes('=')) continue
    args.push('-e', `${key}=${value}`)
  }

  args.push(options.image, 'node', `${CONTAINER_WORKER_DIR}/worker.mjs`)
  return args
}

/**
 * `ExecutionEnv` implementation that executes all filesystem operations and shell
 * commands inside a rootless Podman container via a long-lived JSON-RPC Node worker
 * wrapping `@earendil-works/pi-durable`'s own `NodeExecutionEnv`.
 */
export class PodmanExecutionEnv implements ExecutionEnv {
  readonly id: string
  readonly provider: ContainerSandboxProvider
  readonly containerName: string
  readonly mapper: PodmanPathMapper

  private _cwd: string = PODMAN_WORKSPACE_MOUNT
  private readonly image: string
  private readonly network: 'none' | 'default'
  private readonly podmanBin: string
  private readonly envVars: Record<string, string>
  private readonly sessionId: string

  private proc?: ChildProcess
  private workerHostDir?: string
  private startPromise?: Promise<void>
  private closed = false
  private nextCallId = 1
  private readonly pending = new Map<number, PendingCall>()
  private readonly watcherCallbacks = new Map<string, (change: FileChange) => void>()

  constructor(options: PodmanExecutionEnvOptions) {
    this.sessionId = options.sessionId
    this.provider = options.provider ?? 'podman'
    this.id = `${this.provider}:${randomUUID()}`
    const safeSession = options.sessionId.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 24) || 'session'
    this.containerName = `cherry-pi-${safeSession}-${randomUUID().slice(0, 8)}`
    this.image = options.image?.trim() || DEFAULT_SANDBOX_IMAGE
    this.network = options.network ?? 'default'
    this.podmanBin = options.podmanBin ?? this.provider
    this.envVars = options.env ?? {}
    this.mapper = new PodmanPathMapper(options.mounts)
  }

  get cwd(): string {
    return this._cwd
  }

  set cwd(value: string) {
    const mapped = this.mapper.toContainerInput(value)
    this._cwd = mapped
    if (this.proc && !this.closed) {
      void this.rpcRaw('setCwd', { cwd: mapped }).catch(() => {})
    }
  }

  /** Eagerly start the container and verify the worker responds to `ping`. */
  async start(): Promise<void> {
    if (this.closed) throw new Error('PodmanExecutionEnv is already closed')
    if (this.startPromise) return this.startPromise
    this.startPromise = this.launchContainer().catch((error) => {
      this.startPromise = undefined
      throw error
    })
    return this.startPromise
  }

  private async launchContainer(): Promise<void> {
    const workerDir = path.join(os.tmpdir(), `cherry-podman-worker-${randomUUID()}`)
    await mkdir(workerDir, { recursive: true })
    await writeFile(path.join(workerDir, 'worker.mjs'), PODMAN_WORKER_SCRIPT, 'utf8')
    this.workerHostDir = workerDir

    const piEnvHostDir = resolvePiDurableEnvHostDir()
    const args = buildPodmanRunArgs({
      containerName: this.containerName,
      sessionId: this.sessionId,
      image: this.image,
      network: this.network,
      mounts: this.mapper.mounts,
      workerHostDir: workerDir,
      piEnvHostDir,
      env: this.envVars
    })

    logger.info('Starting container sandbox', {
      provider: this.provider,
      containerName: this.containerName,
      image: this.image,
      network: this.network,
      mounts: this.mapper.mounts.map((m) => ({ target: m.containerPath, readOnly: m.readOnly, kind: m.kind }))
    })

    const proc = spawn(this.podmanBin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.proc = proc

    let stderrBuf = ''
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8')
      if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192)
    })

    const rl = createInterface({ input: proc.stdout!, crlfDelay: Infinity })
    rl.on('line', (line) => this.handleWorkerLine(line))

    const exitError = (detail: string) => {
      const msg = stderrBuf.trim() ? `${detail}: ${stderrBuf.trim()}` : detail
      return new Error(msg)
    }

    proc.on('error', (error) => {
      this.failAllPending(exitError(`Podman process error (${error.message})`))
    })

    proc.on('exit', (code, signal) => {
      const detail = `Podman container exited (code=${code}, signal=${signal})`
      if (!this.closed) {
        logger.warn(detail, { containerName: this.containerName, stderr: stderrBuf.trim() || undefined })
      }
      this.failAllPending(exitError(detail))
      this.proc = undefined
    })

    // Wait for the worker to respond to `ping` (handles first-time image pull delay too).
    const pingTimer = setTimeout(() => {
      this.failAllPending(exitError(`Podman container startup timed out after ${STARTUP_TIMEOUT_MS}ms`))
      proc.kill('SIGKILL')
    }, STARTUP_TIMEOUT_MS)

    try {
      await this.rpcRaw('ping', {})
    } finally {
      clearTimeout(pingTimer)
    }
  }

  private handleWorkerLine(line: string): void {
    if (!line.trim()) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      logger.debug('Ignoring non-JSON line from Podman worker', { line: line.slice(0, 200) })
      return
    }

    if (msg.event === 'exec.output') {
      const call = this.pending.get(msg.callId as number)
      call?.onOutput?.(msg.text as string, msg.info as ShellOutputInfo)
      return
    }

    if (msg.event === 'watch.change') {
      const cb = this.watcherCallbacks.get(msg.handleId as string)
      if (!cb) return
      const raw = msg.change as { kind: string; paths?: string[]; error?: SerializedError }
      if (raw.kind === 'failed' && raw.error) {
        cb({ kind: 'failed', error: deserializeFileError(raw.error) })
      } else if (raw.kind === 'overflow') {
        cb({ kind: 'overflow' })
      } else if (raw.kind === 'paths' && Array.isArray(raw.paths)) {
        cb({ kind: 'paths', paths: raw.paths })
      }
      return
    }

    if (typeof msg.id === 'number') {
      const pending = this.pending.get(msg.id)
      if (!pending) return
      this.pending.delete(msg.id)
      pending.resolve(msg)
    }
  }

  private failAllPending(error: Error): void {
    for (const [id, pending] of this.pending) {
      this.pending.delete(id)
      pending.reject(error)
    }
  }

  private async rpcRaw(
    op: string,
    params: Record<string, unknown>,
    context?: Context,
    onOutput?: (text: string, info: ShellOutputInfo) => void
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: SerializedError }> {
    if (op !== 'ping') {
      await this.start()
    }
    const proc = this.proc
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      throw new Error('Podman worker process is not running')
    }

    const id = this.nextCallId++
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (proc.stdin && !proc.stdin.destroyed) {
          proc.stdin.write(`${JSON.stringify({ op: 'abort', callId: id })}\n`)
        }
      }

      if (context?.abortSignal) {
        if (context.abortSignal.aborted) {
          onAbort()
        } else {
          context.abortSignal.addEventListener('abort', onAbort, { once: true })
        }
      }

      const cleanupAbort = () => {
        context?.abortSignal?.removeEventListener('abort', onAbort)
      }

      this.pending.set(id, {
        resolve: (value) => {
          cleanupAbort()
          resolve(value as { ok: true; value: unknown } | { ok: false; error: SerializedError })
        },
        reject: (error) => {
          cleanupAbort()
          reject(error)
        },
        onOutput
      })

      proc.stdin!.write(`${JSON.stringify({ id, op, params })}\n`, (writeErr) => {
        if (writeErr) {
          cleanupAbort()
          this.pending.delete(id)
          reject(writeErr)
        }
      })
    })
  }

  private async fileCall<T>(
    op: string,
    params: Record<string, unknown>,
    context: Context,
    mapValue?: (value: unknown) => T
  ): Promise<Result<T, FileError>> {
    if (context.abortSignal?.aborted) {
      return err(new FileError('aborted', 'Operation aborted'))
    }
    try {
      const res = await this.rpcRaw(op, params, context)
      if (!res.ok) return err(deserializeFileError(res.error))
      return ok(mapValue ? mapValue(res.value) : (res.value as T))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return err(new FileError('unknown', message))
    }
  }

  private toContainerPath(p: string): string {
    return this.mapper.toContainerInput(p)
  }

  // ---------------------------------------------------------------------------
  // FileSystem implementation
  // ---------------------------------------------------------------------------

  absolutePath(p: string, context: Context): Promise<Result<string, FileError>> {
    return this.fileCall('absolutePath', { path: this.toContainerPath(p) }, context)
  }

  joinPath(parts: string[], context: Context): Promise<Result<string, FileError>> {
    const mapped = parts.length > 0 ? [this.toContainerPath(parts[0]), ...parts.slice(1)] : parts
    return this.fileCall('joinPath', { parts: mapped }, context)
  }

  readTextFile(p: string, context: Context): Promise<Result<string, FileError>> {
    return this.fileCall('readTextFile', { path: this.toContainerPath(p) }, context)
  }

  async openTextLineReader(p: string, context: Context): Promise<Result<TextLineReader, FileError>> {
    const res = await this.fileCall<{ handleId: string }>(
      'openTextLineReader',
      { path: this.toContainerPath(p) },
      context
    )
    if (!res.ok) return res
    const { handleId } = res.value
    const reader: TextLineReader = {
      readLine: (ctx) => this.fileCall<TextLine | undefined>('textLineReader.readLine', { handleId }, ctx),
      close: async (ctx) => {
        await this.fileCall('textLineReader.close', { handleId }, ctx).catch(() => {})
      }
    }
    return ok(reader)
  }

  readTextLines(
    p: string,
    options: { maxLines?: number } | undefined,
    context: Context
  ): Promise<Result<string[], FileError>> {
    return this.fileCall('readTextLines', { path: this.toContainerPath(p), options }, context)
  }

  readBinaryFile(p: string, context: Context): Promise<Result<Uint8Array, FileError>> {
    return this.fileCall('readBinaryFile', { path: this.toContainerPath(p) }, context, (b64) => {
      return new Uint8Array(Buffer.from(b64 as string, 'base64'))
    })
  }

  async openBinaryReader(
    p: string,
    options: { noFollow?: boolean } | undefined,
    context: Context
  ): Promise<Result<BinaryReader, FileError>> {
    const res = await this.fileCall<{ handleId: string }>(
      'openBinaryReader',
      { path: this.toContainerPath(p), options },
      context
    )
    if (!res.ok) return res
    const { handleId } = res.value
    const reader: BinaryReader = {
      info: (ctx) => this.fileCall<FileInfo>('binaryReader.info', { handleId }, ctx),
      read: (offset, length, ctx) =>
        this.fileCall<Uint8Array>('binaryReader.read', { handleId, offset, length }, ctx, (b64) => {
          return new Uint8Array(Buffer.from(b64 as string, 'base64'))
        }),
      scanLines: (scanOpts, ctx) =>
        this.fileCall<LineScan>('binaryReader.scanLines', { handleId, options: scanOpts }, ctx),
      close: async (ctx) => {
        await this.fileCall('binaryReader.close', { handleId }, ctx).catch(() => {})
      }
    }
    return ok(reader)
  }

  writeFile(p: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    const isBinary = content instanceof Uint8Array
    return this.fileCall(
      'writeFile',
      {
        path: this.toContainerPath(p),
        content: isBinary ? Buffer.from(content).toString('base64') : content,
        encoding: isBinary ? 'base64' : 'utf8'
      },
      context,
      () => undefined
    )
  }

  appendFile(p: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
    const isBinary = content instanceof Uint8Array
    return this.fileCall(
      'appendFile',
      {
        path: this.toContainerPath(p),
        content: isBinary ? Buffer.from(content).toString('base64') : content,
        encoding: isBinary ? 'base64' : 'utf8'
      },
      context,
      () => undefined
    )
  }

  truncateFile(p: string, size: number, context: Context): Promise<Result<void, FileError>> {
    return this.fileCall('truncateFile', { path: this.toContainerPath(p), size }, context, () => undefined)
  }

  flushFile(p: string, context: Context): Promise<Result<void, FileError>> {
    return this.fileCall('flushFile', { path: this.toContainerPath(p) }, context, () => undefined)
  }

  renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
    return this.fileCall(
      'renameFile',
      { sourcePath: this.toContainerPath(sourcePath), destinationPath: this.toContainerPath(destinationPath) },
      context,
      () => undefined
    )
  }

  fileInfo(p: string, context: Context): Promise<Result<FileInfo, FileError>> {
    return this.fileCall('fileInfo', { path: this.toContainerPath(p) }, context)
  }

  listDir(p: string, context: Context): Promise<Result<FileInfo[], FileError>> {
    return this.fileCall('listDir', { path: this.toContainerPath(p) }, context)
  }

  listFiles(
    p: string,
    options: ListFilesOptions | undefined,
    context: Context
  ): Promise<Result<FileListing, FileError>> {
    return this.fileCall('listFiles', { path: this.toContainerPath(p), options }, context)
  }

  async openDirReader(p: string, context: Context): Promise<Result<DirReader, FileError>> {
    const res = await this.fileCall<{ handleId: string }>('openDirReader', { path: this.toContainerPath(p) }, context)
    if (!res.ok) return res
    const { handleId } = res.value
    const reader: DirReader = {
      next: (maxEntries, ctx) =>
        this.fileCall<{ entries: FileInfo[]; done: boolean }>('dirReader.next', { handleId, maxEntries }, ctx),
      close: async (ctx) => {
        await this.fileCall('dirReader.close', { handleId }, ctx).catch(() => {})
      }
    }
    return ok(reader)
  }

  async watch(
    targets: readonly WatchTarget[],
    onChange: (change: FileChange) => void,
    context: Context
  ): Promise<Result<FileWatcher, FileError>> {
    const mappedTargets = targets.map((t) => ({ ...t, path: this.toContainerPath(t.path) }))
    const res = await this.fileCall<{ handleId: string; mode: 'native' | 'polling' }>(
      'watch',
      { targets: mappedTargets },
      context
    )
    if (!res.ok) return res
    const { handleId, mode } = res.value
    this.watcherCallbacks.set(handleId, onChange)
    const watcher: FileWatcher = {
      mode,
      stop: async (ctx) => {
        this.watcherCallbacks.delete(handleId)
        await this.fileCall('watch.stop', { handleId }, ctx).catch(() => {})
      }
    }
    return ok(watcher)
  }

  canonicalPath(p: string, context: Context): Promise<Result<string, FileError>> {
    return this.fileCall('canonicalPath', { path: this.toContainerPath(p) }, context)
  }

  exists(p: string, context: Context): Promise<Result<boolean, FileError>> {
    return this.fileCall('exists', { path: this.toContainerPath(p) }, context)
  }

  createDir(
    p: string,
    options: { recursive?: boolean } | undefined,
    context: Context
  ): Promise<Result<void, FileError>> {
    return this.fileCall('createDir', { path: this.toContainerPath(p), options }, context, () => undefined)
  }

  remove(
    p: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context
  ): Promise<Result<void, FileError>> {
    return this.fileCall('remove', { path: this.toContainerPath(p), options }, context, () => undefined)
  }

  createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
    return this.fileCall('createTempDir', { prefix }, context)
  }

  createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context
  ): Promise<Result<string, FileError>> {
    return this.fileCall('createTempFile', { options }, context)
  }

  // ---------------------------------------------------------------------------
  // Shell implementation
  // ---------------------------------------------------------------------------

  async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    if (context.abortSignal?.aborted) {
      return err(new ExecutionError('aborted', 'Command aborted'))
    }
    try {
      const rpcOptions = options
        ? {
            ...(options.cwd !== undefined ? { cwd: this.toContainerPath(options.cwd) } : {}),
            ...(options.env !== undefined ? { env: options.env } : {}),
            ...(options.inheritEnv !== undefined ? { inheritEnv: options.inheritEnv } : {}),
            ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
            ...(options.spill !== undefined ? { spill: options.spill } : {}),
            ...(options.window !== undefined ? { window: options.window } : {})
          }
        : undefined

      const res = await this.rpcRaw(
        'exec',
        {
          command: Array.isArray(command) ? [...command] : command,
          options: rpcOptions,
          streamOutput: Boolean(options?.onOutput)
        },
        context,
        options?.onOutput ? (text, info) => options.onOutput!(text, context, info) : undefined
      )
      if (!res.ok) return err(deserializeExecutionError(res.error))
      return ok(res.value as ShellExecResult)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return err(new ExecutionError('spawn_error', message))
    }
  }

  // ---------------------------------------------------------------------------
  // Lifecycle / cleanup
  // ---------------------------------------------------------------------------

  async cleanup(context: Context): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.watcherCallbacks.clear()

    try {
      if (this.proc && this.proc.stdin && !this.proc.stdin.destroyed) {
        await Promise.race([
          this.rpcRaw('cleanup', {}, context).catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, 2_000))
        ])
        this.proc.stdin.end()
      }
    } catch {
      // Best-effort graceful shutdown; force-remove container below.
    }

    if (this.proc) {
      try {
        this.proc.kill('SIGTERM')
      } catch {}
      this.proc = undefined
    }

    // Ensure the container is stopped and removed even if `podman run --rm` did not finish cleanly.
    await execFileAsync(this.podmanBin, ['rm', '-f', this.containerName], {
      timeout: STOP_TIMEOUT_MS,
      windowsHide: true
    }).catch(() => {})

    if (this.workerHostDir) {
      await rm(this.workerHostDir, { recursive: true, force: true }).catch(() => {})
      this.workerHostDir = undefined
    }
  }
}

/**
 * Remove any orphaned Cherry Studio sandbox containers left over from a previous crash
 * for a specific container engine binary.
 */
export async function cleanupOrphanedPodmanContainers(containerBin = 'podman'): Promise<void> {
  try {
    const { stdout } = await execFileAsync(
      containerBin,
      ['ps', '-aq', '--filter', `label=${CONTAINER_LABEL_KEY}=true`],
      {
        timeout: STOP_TIMEOUT_MS,
        windowsHide: true
      }
    )
    const ids = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (ids.length === 0) return
    await execFileAsync(containerBin, ['rm', '-f', ...ids], {
      timeout: STOP_TIMEOUT_MS,
      windowsHide: true
    })
    logger.info('Cleaned up orphaned sandbox containers', { bin: containerBin, count: ids.length })
  } catch {
    // Container engine may not be installed or running — ignore silently.
  }
}

/** Remove orphaned Cherry Studio sandbox containers across both Podman and Docker. */
export async function cleanupAllOrphanedSandboxContainers(): Promise<void> {
  await Promise.all([cleanupOrphanedPodmanContainers('podman'), cleanupOrphanedPodmanContainers('docker')])
}
