import { realpathSync } from 'node:fs'
import { registerHooks } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { isMainThread, workerData } from 'node:worker_threads'

import * as pluginSdkShared from '@cherrystudio/plugin-sdk'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import * as pluginSdkServer from '@cherrystudio/plugin-sdk/server'
import type { SandboxedServerPluginModule } from '@cherrystudio/plugin-sdk/server'
import * as pluginSdkServerAgent from '@cherrystudio/plugin-sdk/server/agent'

import { PortRpcClient } from './portRpc'
import { WORKER_RPC_METHODS, type WorkerBootstrapData } from './protocol'
import { buildWorkerCallContext, createRemotePluginContext, normalizeWorkerError } from './remoteContext'

const ALLOWED_WORKER_ENV_KEYS = new Set(['NODE_ENV', 'TZ', 'LANG', 'LC_ALL', 'LC_CTYPE'])
const BLOCKED_BUILTINS = new Set(['child_process', 'worker_threads', 'cluster', 'inspector', 'v8'])
const SDK_BRIDGE_KEY = '__cherry_plugin_sdk_bridge_v1__'
const SDK_SHARED_URL = 'cherry-sdk:shared'
const SDK_SERVER_URL = 'cherry-sdk:server'
const SDK_SERVER_AGENT_URL = 'cherry-sdk:server/agent'

function scrubProcessEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (!ALLOWED_WORKER_ENV_KEYS.has(key)) {
      delete process.env[key]
    }
  }
}

function isBlockedBuiltin(specifier: string): boolean {
  const bare = specifier.startsWith('node:') ? specifier.slice(5) : specifier
  for (const blocked of BLOCKED_BUILTINS) {
    if (bare === blocked || bare.startsWith(`${blocked}/`)) {
      return true
    }
  }
  return false
}

function isPathInside(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

function buildSdkBridgeSource(section: 'shared' | 'server' | 'serverAgent', exportsObj: object): string {
  const lines = [`const _sdk = globalThis[Symbol.for(${JSON.stringify(SDK_BRIDGE_KEY)})].${section};`]
  for (const key of Object.keys(exportsObj)) {
    if (key === 'default') {
      lines.push('export default _sdk.default;')
    } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
      lines.push(`export const ${key} = _sdk.${key};`)
    }
  }
  return lines.join('\n')
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  )
}

function installConfinementHooks(realPluginRoot: string): void {
  const bridgeSymbol = Symbol.for(SDK_BRIDGE_KEY)
  if (!Object.prototype.hasOwnProperty.call(globalThis, bridgeSymbol)) {
    Object.defineProperty(globalThis, bridgeSymbol, {
      value: Object.freeze({
        shared: pluginSdkShared,
        server: pluginSdkServer,
        serverAgent: pluginSdkServerAgent
      }),
      enumerable: false,
      configurable: false,
      writable: false
    })
  }

  const sharedSource = buildSdkBridgeSource('shared', pluginSdkShared)
  const serverSource = buildSdkBridgeSource('server', pluginSdkServer)
  const serverAgentSource = buildSdkBridgeSource('serverAgent', pluginSdkServerAgent)

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (isBlockedBuiltin(specifier)) {
        throw new Error(`Builtin module "${specifier}" is blocked inside plugin worker`)
      }
      if (specifier === '@cherrystudio/plugin-sdk') {
        return { url: SDK_SHARED_URL, shortCircuit: true }
      }
      if (specifier === '@cherrystudio/plugin-sdk/server') {
        return { url: SDK_SERVER_URL, shortCircuit: true }
      }
      if (specifier === '@cherrystudio/plugin-sdk/server/agent') {
        return { url: SDK_SERVER_AGENT_URL, shortCircuit: true }
      }
      if (specifier.startsWith('@cherrystudio/plugin-sdk/')) {
        throw new Error(`Subpath "${specifier}" of @cherrystudio/plugin-sdk is not available in plugin worker`)
      }
      if (specifier.startsWith('data:') || specifier.startsWith('http:') || specifier.startsWith('https:')) {
        throw new Error(`Module scheme "${specifier}" is blocked inside plugin worker`)
      }
      if (specifier.startsWith('file:')) {
        const candidatePath = fileURLToPath(specifier)
        if (!isPathInside(candidatePath, realPluginRoot)) {
          throw new Error(`Module "${specifier}" escapes pluginRoot`)
        }
      } else if (
        (specifier.startsWith('./') || specifier.startsWith('../') || path.isAbsolute(specifier)) &&
        context.parentURL?.startsWith('file:')
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL))
        const candidatePath = path.isAbsolute(specifier) ? specifier : path.resolve(parentDir, specifier)
        if (!isPathInside(candidatePath, realPluginRoot)) {
          throw new Error(`Module "${specifier}" escapes pluginRoot`)
        }
      }

      const resolved = nextResolve(specifier, context)
      if (resolved.url.startsWith('node:')) {
        if (isBlockedBuiltin(resolved.url)) {
          throw new Error(`Builtin module "${resolved.url}" is blocked inside plugin worker`)
        }
        return resolved
      }
      if (resolved.url.startsWith('file:')) {
        const filePath = fileURLToPath(resolved.url)
        const realPath = realpathSync(filePath)
        if (!isPathInside(realPath, realPluginRoot)) {
          throw new Error(`Module "${specifier}" (${realPath}) resolves outside pluginRoot`)
        }
        return resolved
      }
      throw new Error(`Unsupported module URL "${resolved.url}" in plugin worker`)
    },
    load(url, context, nextLoad) {
      if (url === SDK_SHARED_URL) {
        return { format: 'module', source: sharedSource, shortCircuit: true }
      }
      if (url === SDK_SERVER_URL) {
        return { format: 'module', source: serverSource, shortCircuit: true }
      }
      if (url === SDK_SERVER_AGENT_URL) {
        return { format: 'module', source: serverAgentSource, shortCircuit: true }
      }
      return nextLoad(url, context)
    }
  })
}

function bootstrapWorker(): void {
  // Step 1: Scrub host environment variables before loading any plugin code.
  scrubProcessEnv()

  if (isMainThread) {
    throw new Error('pluginWorkerBootstrap must run inside a Worker thread')
  }

  const data = workerData as WorkerBootstrapData | undefined
  if (
    !data ||
    typeof data.pluginId !== 'string' ||
    !Number.isSafeInteger(data.generation) ||
    typeof data.pluginRoot !== 'string' ||
    typeof data.entryPath !== 'string' ||
    !data.port
  ) {
    throw new Error('Invalid workerData for pluginWorkerBootstrap')
  }

  // Step 2: Register synchronous Node 24 module confinement & SDK resolution hooks.
  const realPluginRoot = realpathSync(data.pluginRoot)
  installConfinementHooks(realPluginRoot)

  // Step 3: Initialize MessagePort RPC client.
  const portRpc = new PortRpcClient(data.port)

  // Step 4: Install brokered globalThis.fetch shim & build remote ServerPluginContext.
  const remoteCtx = createRemotePluginContext({
    pluginId: data.pluginId,
    generation: data.generation,
    version: data.version ?? '0.0.1',
    portRpc
  })
  globalThis.fetch = remoteCtx.fetchShim

  // Step 5: Handle Supervisor -> Worker lifecycle & invocation commands.
  let activated = false

  portRpc.handle(WORKER_RPC_METHODS.ACTIVATE, async () => {
    if (activated) {
      throw new PluginError(PluginErrorCode.CONFLICT, `Plugin "${data.pluginId}" is already activated`)
    }
    activated = true

    try {
      const candidateEntry = path.isAbsolute(data.entryPath)
        ? data.entryPath
        : path.resolve(realPluginRoot, data.entryPath)
      const realEntryPath = realpathSync(candidateEntry)
      if (!isPathInside(realEntryPath, realPluginRoot)) {
        throw new PluginError(PluginErrorCode.PERMISSION_DENIED, 'Plugin entry resolves outside pluginRoot')
      }

      const imported = (await import(pathToFileURL(realEntryPath).href)) as Record<string, unknown>
      const pluginMod = (imported.default ?? imported) as Partial<SandboxedServerPluginModule> | undefined
      if (!pluginMod || typeof pluginMod !== 'object') {
        throw new PluginError(
          PluginErrorCode.INVALID_ARGUMENT,
          'Plugin entry must export a SandboxedServerPluginModule'
        )
      }
      if (pluginMod.id !== undefined && pluginMod.id !== data.pluginId) {
        throw new PluginError(
          PluginErrorCode.INVALID_ARGUMENT,
          `Plugin module id "${pluginMod.id}" does not match expected "${data.pluginId}"`
        )
      }

      if (typeof pluginMod.setup === 'function') {
        const teardown = await pluginMod.setup(remoteCtx.context)
        if (typeof teardown === 'function') {
          remoteCtx.context.onDispose(teardown)
        }
      }

      const hookTaps = remoteCtx.getHookTaps()
      return {
        hookTokenIds: remoteCtx.getHookTokenIds(),
        ...(hookTaps.length > 0 ? { hookTaps } : {})
      }
    } catch (err) {
      await remoteCtx.dispose()
      throw normalizeWorkerError(err)
    }
  })

  portRpc.handle(WORKER_RPC_METHODS.RPC_CALL, async (params, signal) => {
    const rpcPath = Array.isArray(params.path) ? params.path.map(String) : []
    const input = 'input' in params ? params.input : undefined
    const requestId = typeof params.requestId === 'string' ? params.requestId : undefined
    const idempotencyKey = typeof params.idempotencyKey === 'string' ? params.idempotencyKey : undefined
    const callCtx = buildWorkerCallContext(data.pluginId, data.generation, signal, requestId, idempotencyKey)
    return await remoteCtx.rpcRouters.invoke(data.pluginId, rpcPath, input, callCtx)
  })

  portRpc.handleStream(WORKER_RPC_METHODS.RPC_STREAM, async (params, sink, signal) => {
    const rpcPath = Array.isArray(params.path) ? params.path.map(String) : []
    const input = 'input' in params ? params.input : undefined
    const requestId = typeof params.requestId === 'string' ? params.requestId : undefined
    const idempotencyKey = typeof params.idempotencyKey === 'string' ? params.idempotencyKey : undefined
    const callCtx = buildWorkerCallContext(data.pluginId, data.generation, signal, requestId, idempotencyKey)
    const response = await remoteCtx.rpcRouters.invoke(data.pluginId, rpcPath, input, callCtx)
    if (!response.ok) {
      throw PluginError.fromJSON(response.error)
    }
    if (isAsyncIterable(response.data)) {
      try {
        for await (const chunk of response.data) {
          if (signal.aborted) break
          await sink.push(chunk)
        }
        return null
      } catch (err) {
        throw normalizeWorkerError(err, signal)
      }
    }
    await sink.push(response.data)
    return null
  })

  portRpc.handle(WORKER_RPC_METHODS.HOOK_INVOKE, async (params, signal) => {
    const tokenId = typeof params.tokenId === 'string' ? params.tokenId : ''
    const tapId = typeof params.tapId === 'string' ? params.tapId : undefined
    const input = 'input' in params ? params.input : undefined
    const requestId = typeof params.requestId === 'string' ? params.requestId : undefined
    const callCtx = buildWorkerCallContext(data.pluginId, data.generation, signal, requestId)

    if (tapId !== undefined) {
      const tapEntry = remoteCtx.hookTaps.get(tapId)
      if (!tapEntry) {
        return {
          ok: false,
          error: new PluginError(
            PluginErrorCode.NOT_FOUND,
            `Hook tap "${tapId}" is not registered on "${data.pluginId}"`,
            {
              outcome: 'not-dispatched'
            }
          ).toJSON()
        }
      }
      try {
        const result = await tapEntry.handler(input, callCtx)
        return { ok: true, data: result }
      } catch (err) {
        return { ok: false, error: normalizeWorkerError(err, signal).toJSON() }
      }
    }

    const handlers = remoteCtx.hookMap.get(tokenId)
    if (!handlers || handlers.length === 0) {
      return {
        ok: false,
        error: new PluginError(PluginErrorCode.NOT_FOUND, `Hook "${tokenId}" is not registered on "${data.pluginId}"`, {
          outcome: 'not-dispatched'
        }).toJSON()
      }
    }
    try {
      const result = await handlers[handlers.length - 1](input, callCtx)
      return { ok: true, data: result }
    } catch (err) {
      return { ok: false, error: normalizeWorkerError(err, signal).toJSON() }
    }
  })

  portRpc.handle(WORKER_RPC_METHODS.DISPOSE, async () => {
    await remoteCtx.dispose()
    setTimeout(() => portRpc.dispose(), 0).unref()
    return { ok: true }
  })
}

bootstrapWorker()
