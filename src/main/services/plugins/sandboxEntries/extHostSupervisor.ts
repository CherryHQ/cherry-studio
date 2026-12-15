import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MessageChannel, Worker } from 'node:worker_threads'

import { assertValidPluginId, PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { connectSandboxRpc } from '@cherrystudio/sandbox/rpc'
import type { JsonObject, JsonValue, RpcPeer } from '@cherrystudio/sandbox/types'

import { PortRpcClient, PortRpcError } from './portRpc'
import {
  isStreamErrorFrame,
  type PluginActivateParams,
  type PluginDeactivateParams,
  type PluginHookInvokeParams,
  type PluginRpcCallParams,
  type PluginRpcStreamParams,
  STDIO_RPC_METHODS,
  WORKER_RPC_METHODS,
  type WorkerBootstrapData
} from './protocol'

const ALLOWED_WORKER_ENV_KEYS = ['NODE_ENV', 'TZ', 'LANG', 'LC_ALL', 'LC_CTYPE'] as const
const DEFAULT_DEACTIVATE_GRACE_MS = 2000
const MAX_WORKER_STDOUT_LINE_BYTES = 4096

interface WorkerEntry {
  readonly key: string
  readonly pluginId: string
  readonly generation: number
  readonly worker: Worker
  readonly portRpc: PortRpcClient
  readonly exitPromise: Promise<number | undefined>
  deactivating: boolean
  crashedEmitted: boolean
}

function parsePluginsRoot(argv: readonly string[]): string {
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--plugins-root' && i + 1 < argv.length) {
      return argv[i + 1]
    }
    if (arg.startsWith('--plugins-root=')) {
      return arg.slice('--plugins-root='.length)
    }
  }
  throw new Error('Missing required --plugins-root <dir> CLI argument')
}

function isStrictlyInside(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function buildSafeWorkerEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const key of ALLOWED_WORKER_ENV_KEYS) {
    const val = process.env[key]
    if (val !== undefined) {
      env[key] = val
    }
  }
  return env
}

function sanitizeObjectParams(params: Record<string, unknown>): Record<string, unknown> {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return {}
  }
  return params
}

function workerKey(pluginId: string, generation: number): string {
  return `${pluginId}:${generation}`
}

function toSerializedStreamError(err: unknown, signal: AbortSignal) {
  if (err instanceof PluginError) return err.toJSON()
  if (err instanceof PortRpcError) {
    return {
      code: String(err.code),
      message: err.message,
      ...(err.outcome !== undefined ? { outcome: err.outcome } : {}),
      ...(err.data !== undefined ? { data: err.data } : {})
    }
  }
  if (signal.aborted) {
    return new PluginError(PluginErrorCode.CANCELLED, 'Stream was cancelled', { outcome: 'unknown' }).toJSON()
  }
  return new PluginError(PluginErrorCode.INTERNAL, err instanceof Error ? err.message : String(err), {
    outcome: 'response-received'
  }).toJSON()
}

async function pumpUpstreamWithFailureWake<T>(
  stream: {
    readonly done: Promise<T>
    cancel(): void
    [Symbol.asyncIterator](): AsyncIterator<unknown>
  },
  onChunk: (chunk: unknown) => Promise<void>,
  signal: AbortSignal
): Promise<T> {
  let rejectFailure!: (err: unknown) => void
  const failureRace = new Promise<never>((_resolve, reject) => {
    rejectFailure = reject
  })
  // Guard standalone rejection before async consumption starts.
  void failureRace.catch(() => undefined)
  void stream.done.catch((err) => rejectFailure(err))

  const onAbort = () => {
    stream.cancel()
    rejectFailure(new PluginError(PluginErrorCode.CANCELLED, 'Stream cancelled', { outcome: 'unknown' }))
  }
  signal.addEventListener('abort', onAbort, { once: true })

  try {
    const iter = stream[Symbol.asyncIterator]()
    for (;;) {
      const next = await Promise.race([iter.next(), failureRace])
      if (next.done) break
      await Promise.race([onChunk(next.value), failureRace])
    }
    return await stream.done
  } catch (err) {
    stream.cancel()
    throw err
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
function validatePluginAndGeneration(params: JsonObject): { pluginId: string; generation: number } {
  const pluginId = typeof params.pluginId === 'string' ? params.pluginId : ''
  assertValidPluginId(pluginId)
  const generation = params.generation
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0) {
    throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Expected positive safe integer generation')
  }
  return { pluginId, generation }
}

function forwardWorkerStdout(
  worker: Worker,
  pluginId: string,
  generation: number,
  peer: RpcPeer,
  isStopped: () => boolean
): void {
  const stdout = worker.stdout
  if (!stdout) return

  let buffer = ''
  const emitLine = (line: string) => {
    if (!line || isStopped()) return
    const bounded =
      line.length > MAX_WORKER_STDOUT_LINE_BYTES ? `${line.slice(0, MAX_WORKER_STDOUT_LINE_BYTES)}…` : line
    void peer
      .notify(STDIO_RPC_METHODS.PLUGIN_LOG, {
        __caller: { pluginId, generation },
        level: 'info',
        message: bounded,
        meta: { stream: 'stdout' }
      })
      .catch(() => undefined)
  }

  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    if (isStopped()) return
    buffer += chunk
    if (buffer.length > MAX_WORKER_STDOUT_LINE_BYTES * 4) {
      const slice = buffer.slice(0, MAX_WORKER_STDOUT_LINE_BYTES)
      buffer = ''
      emitLine(slice)
      return
    }
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    for (const line of lines) {
      emitLine(line)
    }
  })
  stdout.on('end', () => {
    if (buffer.length > 0) {
      const tail = buffer
      buffer = ''
      emitLine(tail)
    }
  })
}

async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      })
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function shutdownAllWorkers(activeWorkers: Map<string, WorkerEntry>): Promise<void> {
  const entries = [...activeWorkers.values()]
  activeWorkers.clear()
  await Promise.allSettled(
    entries.map(async (entry) => {
      entry.deactivating = true
      entry.portRpc.dispose(
        new PortRpcError(PluginErrorCode.UNAVAILABLE, 'Supervisor shutting down', { outcome: 'unknown' })
      )
      await entry.worker.terminate().catch(() => undefined)
    })
  )
}

function configureSupervisorPeer(
  peer: RpcPeer,
  realPluginsRoot: string,
  workerBootstrapPath: string,
  activeWorkers: Map<string, WorkerEntry>,
  isShuttingDown: () => boolean
): undefined {
  const handleWorkerCrash = (entry: WorkerEntry, message: string, exitCode?: number) => {
    if (entry.crashedEmitted || entry.deactivating || isShuttingDown()) return
    entry.crashedEmitted = true
    if (activeWorkers.get(entry.key) === entry) {
      activeWorkers.delete(entry.key)
    }
    entry.portRpc.dispose(new PortRpcError(PluginErrorCode.UNAVAILABLE, message, { outcome: 'unknown' }))
    void entry.worker.terminate().catch(() => undefined)
    void peer
      .notify(STDIO_RPC_METHODS.PLUGIN_CRASHED, {
        pluginId: entry.pluginId,
        generation: entry.generation,
        message,
        ...(exitCode !== undefined ? { exitCode } : {})
      })
      .catch(() => undefined)
  }

  peer.handle(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, async (rawParams, signal) => {
    const params = rawParams as unknown as PluginActivateParams
    const { pluginId, generation } = validatePluginAndGeneration(rawParams)
    if (typeof params.entryPath !== 'string' || params.entryPath.length === 0) {
      throw new PluginError(PluginErrorCode.INVALID_ARGUMENT, 'Expected non-empty entryPath')
    }

    const key = workerKey(pluginId, generation)
    if (activeWorkers.has(key)) {
      throw new PluginError(PluginErrorCode.CONFLICT, `Worker "${key}" is already active`)
    }

    const expectedPluginDir = path.resolve(realPluginsRoot, pluginId)
    const expectedRevisionsDir = path.resolve(realPluginsRoot, '.revisions', pluginId)
    let realPluginDir: string
    if (params.pluginRoot !== undefined) {
      let suppliedRoot: string
      try {
        suppliedRoot = realpathSync(params.pluginRoot)
      } catch {
        throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Supplied pluginRoot does not exist')
      }
      let matchesCanonical = false
      try {
        matchesCanonical = suppliedRoot === realpathSync(expectedPluginDir)
      } catch {
        matchesCanonical = false
      }
      let matchesRevisionDir = false
      if (!matchesCanonical) {
        try {
          const realRevisionsDir = realpathSync(expectedRevisionsDir)
          matchesRevisionDir =
            isStrictlyInside(suppliedRoot, realRevisionsDir) && path.dirname(suppliedRoot) === realRevisionsDir
        } catch {
          matchesRevisionDir = false
        }
      }
      if (!matchesCanonical && !matchesRevisionDir) {
        throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Supplied pluginRoot does not match pluginsRoot/<id>')
      }
      if (!isStrictlyInside(suppliedRoot, realPluginsRoot)) {
        throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Plugin directory escapes pluginsRoot')
      }
      realPluginDir = suppliedRoot
    } else {
      try {
        realPluginDir = realpathSync(expectedPluginDir)
      } catch {
        throw new PluginError(PluginErrorCode.NOT_FOUND, `Plugin directory for "${pluginId}" does not exist`)
      }
      if (!isStrictlyInside(realPluginDir, realPluginsRoot)) {
        throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Plugin directory escapes pluginsRoot')
      }
    }

    const candidateEntry = path.isAbsolute(params.entryPath)
      ? params.entryPath
      : path.resolve(realPluginDir, params.entryPath)
    if (!isStrictlyInside(candidateEntry, realPluginDir)) {
      throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Plugin entryPath escapes pluginRoot')
    }

    let realEntryPath: string
    try {
      realEntryPath = realpathSync(candidateEntry)
    } catch {
      throw new PluginError(PluginErrorCode.NOT_FOUND, 'Plugin entryPath does not exist')
    }
    if (!isStrictlyInside(realEntryPath, realPluginDir) || !statSync(realEntryPath).isFile()) {
      throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Plugin entryPath must be a file inside pluginRoot')
    }

    const { port1, port2 } = new MessageChannel()
    const portRpc = new PortRpcClient(port1)

    const bootstrapData: WorkerBootstrapData = {
      pluginId,
      generation,
      version: typeof params.version === 'string' ? params.version : '0.0.1',
      pluginRoot: realPluginDir,
      entryPath: realEntryPath,
      port: port2
    }

    const worker = new Worker(workerBootstrapPath, {
      workerData: bootstrapData,
      transferList: [port2],
      stdout: true,
      ...(params.resourceLimits ? { resourceLimits: params.resourceLimits } : {}),
      env: buildSafeWorkerEnv()
    })

    let resolveExit!: (code: number | undefined) => void
    const exitPromise = new Promise<number | undefined>((resolve) => {
      resolveExit = resolve
    })

    const entry: WorkerEntry = {
      key,
      pluginId,
      generation,
      worker,
      portRpc,
      exitPromise,
      deactivating: false,
      crashedEmitted: false
    }

    activeWorkers.set(key, entry)
    forwardWorkerStdout(worker, pluginId, generation, peer, () => entry.deactivating || isShuttingDown())

    worker.on('error', (err) => {
      handleWorkerCrash(entry, err instanceof Error ? err.message : String(err))
    })

    worker.on('exit', (code) => {
      resolveExit(code)
      handleWorkerCrash(entry, `Worker exited unexpectedly with code ${code}`, code)
    })

    // Wire Worker -> Main capability/log/event forwarding with unforgeable __caller stamping.
    portRpc.handlePrefix(STDIO_RPC_METHODS.CAP_PREFIX, async (method, capParams, capSignal) => {
      const stamped: JsonObject = {
        ...(sanitizeObjectParams(capParams) as JsonObject),
        __caller: { pluginId: entry.pluginId, generation: entry.generation }
      }
      return await peer.request(method, stamped, { signal: capSignal })
    })

    portRpc.handleStreamPrefix(STDIO_RPC_METHODS.CAP_PREFIX, async (method, capParams, sink, capSignal) => {
      const stamped: JsonObject = {
        ...(sanitizeObjectParams(capParams) as JsonObject),
        __caller: { pluginId: entry.pluginId, generation: entry.generation }
      }
      const upstream = peer.requestStream(method, stamped, { signal: capSignal })
      return await pumpUpstreamWithFailureWake(
        upstream,
        async (chunk) => {
          if (isStreamErrorFrame(chunk)) {
            throw PluginError.fromJSON(chunk.error)
          }
          await sink.push(chunk)
        },
        capSignal
      )
    })

    portRpc.on(STDIO_RPC_METHODS.PLUGIN_LOG, (logParams) => {
      const stamped: JsonObject = {
        ...(sanitizeObjectParams(logParams) as JsonObject),
        __caller: { pluginId: entry.pluginId, generation: entry.generation }
      }
      void peer.notify(STDIO_RPC_METHODS.PLUGIN_LOG, stamped).catch(() => undefined)
    })

    portRpc.on(STDIO_RPC_METHODS.PLUGIN_EVENT, (eventParams) => {
      const stamped: JsonObject = {
        ...(sanitizeObjectParams(eventParams) as JsonObject),
        __caller: { pluginId: entry.pluginId, generation: entry.generation }
      }
      void peer.notify(STDIO_RPC_METHODS.PLUGIN_EVENT, stamped).catch(() => undefined)
    })

    try {
      const result = await portRpc.request(WORKER_RPC_METHODS.ACTIVATE, {}, { signal })
      return (result ?? { hookTokenIds: [] }) as JsonValue
    } catch (err) {
      entry.deactivating = true
      if (activeWorkers.get(key) === entry) {
        activeWorkers.delete(key)
      }
      portRpc.dispose(err instanceof Error ? err : new Error(String(err)))
      await worker.terminate().catch(() => undefined)
      throw err
    }
  })

  peer.handle(STDIO_RPC_METHODS.PLUGIN_DEACTIVATE, async (rawParams) => {
    const params = rawParams as unknown as PluginDeactivateParams
    const { pluginId, generation } = validatePluginAndGeneration(rawParams)
    const key = workerKey(pluginId, generation)
    const entry = activeWorkers.get(key)
    if (!entry) {
      return { ok: true }
    }

    entry.deactivating = true
    activeWorkers.delete(key)

    const graceMs =
      typeof params.graceMs === 'number' && Number.isFinite(params.graceMs) && params.graceMs > 0
        ? params.graceMs
        : DEFAULT_DEACTIVATE_GRACE_MS
    const deadline = Date.now() + graceMs

    try {
      await entry.portRpc.request(
        WORKER_RPC_METHODS.DISPOSE,
        { reason: params.reason ?? 'disable' },
        { timeoutMs: Math.max(50, deadline - Date.now()) }
      )
      const remainingExitMs = Math.max(0, deadline - Date.now())
      const exitedGracefully = await waitWithTimeout(entry.exitPromise, remainingExitMs)
      if (!exitedGracefully) {
        await entry.worker.terminate().catch(() => undefined)
      }
    } catch {
      await entry.worker.terminate().catch(() => undefined)
    } finally {
      entry.portRpc.dispose()
    }

    return { ok: true }
  })

  peer.handle(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, async (rawParams, signal) => {
    const params = rawParams as unknown as PluginRpcCallParams
    const { pluginId, generation } = validatePluginAndGeneration(rawParams)
    const entry = activeWorkers.get(workerKey(pluginId, generation))
    if (!entry) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin worker "${pluginId}:${generation}" is not active`, {
          outcome: 'not-dispatched'
        }).toJSON()
      } as unknown as JsonValue
    }

    try {
      const response = await entry.portRpc.request(
        WORKER_RPC_METHODS.RPC_CALL,
        {
          path: Array.isArray(params.path) ? params.path : [],
          ...('input' in params ? { input: params.input } : {}),
          ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
          ...(params.idempotencyKey !== undefined ? { idempotencyKey: params.idempotencyKey } : {})
        },
        { signal }
      )
      return response as JsonValue
    } catch (err) {
      if (err instanceof PortRpcError) {
        return {
          ok: false,
          error: {
            code: String(err.code),
            message: err.message,
            ...(err.outcome !== undefined ? { outcome: err.outcome } : {}),
            ...(err.data !== undefined ? { data: err.data } : {})
          }
        } as unknown as JsonValue
      }
      throw err
    }
  })

  peer.handleStream(STDIO_RPC_METHODS.PLUGIN_RPC_STREAM, async (rawParams, sink, signal) => {
    const params = rawParams as unknown as PluginRpcStreamParams
    const { pluginId, generation } = validatePluginAndGeneration(rawParams)
    const entry = activeWorkers.get(workerKey(pluginId, generation))
    if (!entry) {
      await sink.push({
        __streamFrame: true,
        type: 'error',
        error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin worker "${pluginId}:${generation}" is not active`, {
          outcome: 'not-dispatched'
        }).toJSON()
      } as unknown as JsonValue)
      return null
    }

    const stream = entry.portRpc.requestStream(
      WORKER_RPC_METHODS.RPC_STREAM,
      {
        path: Array.isArray(params.path) ? params.path : [],
        ...('input' in params ? { input: params.input } : {}),
        ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
        ...(params.idempotencyKey !== undefined ? { idempotencyKey: params.idempotencyKey } : {})
      },
      { signal }
    )
    try {
      const result = await pumpUpstreamWithFailureWake(
        stream,
        async (chunk) => {
          await sink.push({ __streamFrame: true, type: 'data', data: chunk ?? null } as unknown as JsonValue)
        },
        signal
      )
      return (result ?? null) as JsonValue
    } catch (err) {
      await sink.push({
        __streamFrame: true,
        type: 'error',
        error: toSerializedStreamError(err, signal)
      } as unknown as JsonValue)
      return null
    }
  })

  peer.handle(STDIO_RPC_METHODS.PLUGIN_HOOK_INVOKE, async (rawParams, signal) => {
    const params = rawParams as unknown as PluginHookInvokeParams
    const { pluginId, generation } = validatePluginAndGeneration(rawParams)
    const entry = activeWorkers.get(workerKey(pluginId, generation))
    if (!entry) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.UNAVAILABLE, `Plugin worker "${pluginId}:${generation}" is not active`, {
          outcome: 'not-dispatched'
        }).toJSON()
      } as unknown as JsonValue
    }

    try {
      const response = await entry.portRpc.request(
        WORKER_RPC_METHODS.HOOK_INVOKE,
        {
          tokenId: typeof params.tokenId === 'string' ? params.tokenId : '',
          ...(typeof params.tapId === 'string' ? { tapId: params.tapId } : {}),
          ...('input' in params ? { input: params.input } : {}),
          ...(params.requestId !== undefined ? { requestId: params.requestId } : {})
        },
        { signal }
      )
      return response as JsonValue
    } catch (err) {
      if (err instanceof PortRpcError) {
        return {
          ok: false,
          error: {
            code: String(err.code),
            message: err.message,
            ...(err.outcome !== undefined ? { outcome: err.outcome } : {}),
            ...(err.data !== undefined ? { data: err.data } : {})
          }
        } as unknown as JsonValue
      }
      throw err
    }
  })

  return undefined
}

function main(): void {
  const rawPluginsRoot = parsePluginsRoot(process.argv)
  const realPluginsRoot = realpathSync(rawPluginsRoot)
  const workerBootstrapPath = fileURLToPath(new URL('./pluginWorkerBootstrap.mjs', import.meta.url))
  const activeWorkers = new Map<string, WorkerEntry>()
  let shuttingDown = false

  const performShutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    void shutdownAllWorkers(activeWorkers).finally(() => {
      process.exit(0)
    })
  }

  void connectSandboxRpc(
    (peer) => configureSupervisorPeer(peer, realPluginsRoot, workerBootstrapPath, activeWorkers, () => shuttingDown),
    {
      onShutdown: performShutdown
    }
  )
    .then((peer) => {
      void peer.closed.then(performShutdown)
    })
    .catch((err) => {
      process.stderr.write(`ExtHostSupervisor failed to start: ${err instanceof Error ? err.message : String(err)}\n`)
      void shutdownAllWorkers(activeWorkers).finally(() => {
        process.exit(1)
      })
    })
}

main()
