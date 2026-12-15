import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import { SandboxManager } from '@cherrystudio/sandbox'
import type { JsonObject, JsonValue, RpcSandboxInstance, SandboxSpec } from '@cherrystudio/sandbox/types'

import { STDIO_RPC_METHODS } from '../protocol'
import { ensureSandboxPluginBundle } from './ensureSandboxPluginBundle'

const ALLOWED_WORKER_ENV_KEYS = new Set(['NODE_ENV', 'TZ', 'LANG', 'LC_ALL', 'LC_CTYPE'])

const hostSupport = new SandboxManager().getHostSupport()
const bundleDir = resolve('out/sandbox-plugin')
const supervisorEntry = join(bundleDir, 'extHostSupervisor.mjs')

function createPluginPackage(pluginsRoot: string, pluginId: string, files: Record<string, string>): string {
  const dir = join(pluginsRoot, pluginId)
  mkdirSync(dir, { recursive: true })
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(dir, relPath)
    mkdirSync(dirname(fullPath), { recursive: true })
    writeFileSync(fullPath, content, 'utf8')
  }
  return dir
}

function createSupervisorSpec(pluginsRoot: string): SandboxSpec & { channel: 'stdio' } {
  const realExecPath = realpathSync(process.execPath)
  const realBundleDir = realpathSync(bundleDir)
  const realPluginsRoot = realpathSync(pluginsRoot)

  return {
    ownerId: 'test:sandbox-entries',
    environmentId: 'native',
    runtimeProfileId: 'mxc-command-v1',
    command: {
      executable: realExecPath,
      args: [supervisorEntry, '--plugins-root', realPluginsRoot],
      cwd: realPluginsRoot,
      env: {
        NODE_ENV: 'test',
        SECRET_HOST_TOKEN: 'host-secret-must-be-scrubbed'
      }
    },
    filesystem: {
      read: [dirname(dirname(realExecPath)), realBundleDir, realPluginsRoot],
      write: [],
      denyRead: [],
      denyWrite: []
    },
    network: { mode: 'deny' },
    channel: 'stdio',
    limits: {
      startupTimeoutMs: 15000,
      stopGraceMs: 2000,
      stopTimeoutMs: 5000,
      cleanupTimeoutMs: 2000,
      ioDrainTimeoutMs: 1000,
      ioBufferBytes: 1048576
    }
  }
}

async function drainStderr(instance: RpcSandboxInstance): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of instance.stderr) {
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

describe.skipIf(!hostSupport.supported)('ExtHostSupervisor sandbox integration', () => {
  beforeAll(() => {
    ensureSandboxPluginBundle()
  }, 60_000)

  const managers: SandboxManager[] = []
  const tempRoots: string[] = []

  afterEach(async () => {
    while (managers.length > 0) {
      const manager = managers.pop()!
      await manager.dispose()
    }
    while (tempRoots.length > 0) {
      const root = tempRoots.pop()!
      rmSync(root, { recursive: true, force: true })
    }
  })

  function makeTempPluginsRoot(): string {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cherry-sandbox-plugins-')))
    tempRoots.push(root)
    return root
  }

  it('AC1: completes sandbox.hello/sandbox.ready handshake and exits with code 0 on sandbox.shutdown', async () => {
    const pluginsRoot = makeTempPluginsRoot()
    const manager = new SandboxManager()
    managers.push(manager)

    const instance = manager.start(createSupervisorSpec(pluginsRoot), {
      rpc: {
        authorize: async ({ method }) =>
          method.startsWith(STDIO_RPC_METHODS.CAP_PREFIX) ||
          method === STDIO_RPC_METHODS.PLUGIN_LOG ||
          method === STDIO_RPC_METHODS.PLUGIN_EVENT ||
          method === STDIO_RPC_METHODS.PLUGIN_CRASHED,
        configure() {
          return undefined
        }
      }
    })
    const stderrPromise = drainStderr(instance)

    const ready = await instance.ready
    expect(ready.effectivePolicy.network).toEqual({ mode: 'deny' })
    expect(ready.effectivePolicy.filesystem.write).toEqual([])

    const completion = await instance.stop()
    expect(completion.reason).toBe('stopped')
    expect(completion.target).toEqual({ status: 'exited', exitCode: 0 })
    expect(completion.cleanup).toBe('complete')
    expect(await stderrPromise).toBe('')
  })

  it('AC3: enforces path containment, env scrubbing, blocked builtins, relative imports, and registerProvider unavailability', async () => {
    const pluginsRoot = makeTempPluginsRoot()
    createPluginPackage(pluginsRoot, 'sibling', {
      'secret.mjs': 'export const secret = "stolen";\n'
    })
    createPluginPackage(pluginsRoot, 'plugin.symlink', {})
    symlinkSync(join(pluginsRoot, 'sibling', 'secret.mjs'), join(pluginsRoot, 'plugin.symlink', 'index.mjs'))

    createPluginPackage(pluginsRoot, 'plugin.security', {
      'helper.mjs': 'export const helperValue = "from-relative-helper";\n',
      'index.mjs': `
import { createRequire } from 'node:module'
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { defineProvider, defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
import { helperValue } from './helper.mjs'

const require = createRequire(import.meta.url)

const contract = {
  inspect: oc.input({
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (v) => ({ value: v })
    }
  })
}

export default defineServerPlugin({
  id: 'plugin.security',
  version: '1.2.3',
  async setup(ctx) {
    let providerErrorCode = null
    try {
      ctx.registerProvider(defineProvider('demo.provider'), { id: 'p1' })
    } catch (err) {
      providerErrorCode = err instanceof PluginError ? err.code : String(err)
    }

    const blockedImports = {}
    for (const mod of [
      'node:child_process',
      'child_process',
      'node:worker_threads',
      'worker_threads',
      'node:cluster',
      'cluster',
      'node:inspector',
      'inspector',
      'node:inspector/promises',
      'inspector/promises',
      'node:v8',
      'v8'
    ]) {
      try {
        await import(mod)
        blockedImports[mod] = 'ALLOWED_ERROR'
      } catch (err) {
        blockedImports[mod] = 'blocked'
      }
    }

    let cjsChildBlocked = false
    try {
      require('node:child_process')
    } catch {
      cjsChildBlocked = true
    }

    let traversalBlocked = false
    try {
      await import('../sibling/secret.mjs')
    } catch {
      traversalBlocked = true
    }

    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(
      osContract.router({
        inspect: osContract.inspect.handler(async () => ({
          envKeys: Object.keys(process.env),
          secretToken: process.env.SECRET_HOST_TOKEN ?? null,
          helperValue,
          providerErrorCode,
          unavailableConst: PluginErrorCode.UNAVAILABLE,
          blockedImports,
          cjsChildBlocked,
          traversalBlocked
        }))
      })
    )
  }
})
`
    })

    const manager = new SandboxManager()
    managers.push(manager)
    const instance = manager.start(createSupervisorSpec(pluginsRoot), {
      rpc: {
        authorize: async () => true,
        configure() {
          return undefined
        }
      }
    })
    const stderrPromise = drainStderr(instance)

    await instance.ready

    // Path traversal & symlink escapes must fail before executing code.
    await expect(
      instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
        pluginId: 'plugin.security',
        generation: 1,
        entryPath: '../sibling/secret.mjs'
      })
    ).rejects.toThrow()

    await expect(
      instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
        pluginId: '../sibling',
        generation: 1,
        entryPath: 'secret.mjs'
      })
    ).rejects.toThrow()

    await expect(
      instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
        pluginId: 'plugin.symlink',
        generation: 1,
        entryPath: 'index.mjs'
      })
    ).rejects.toThrow()

    // Valid plugin activates cleanly and passes all runtime containment checks.
    const activateRes = await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
      pluginId: 'plugin.security',
      generation: 1,
      entryPath: 'index.mjs'
    })
    expect(activateRes).toEqual({ hookTokenIds: [] })

    const callRes = (await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
      pluginId: 'plugin.security',
      generation: 1,
      path: ['inspect'],
      input: {}
    })) as { ok: boolean; data: Record<string, unknown> }

    expect(callRes.ok).toBe(true)
    const envKeys = callRes.data.envKeys as string[]
    expect(envKeys.every((k) => ALLOWED_WORKER_ENV_KEYS.has(k))).toBe(true)
    expect(callRes.data.secretToken).toBeNull()
    expect(callRes.data.helperValue).toBe('from-relative-helper')
    expect(callRes.data.providerErrorCode).toBe('UNAVAILABLE')
    expect(callRes.data.cjsChildBlocked).toBe(true)
    expect(callRes.data.traversalBlocked).toBe(true)

    const blockedImports = callRes.data.blockedImports as Record<string, string>
    for (const [mod, status] of Object.entries(blockedImports)) {
      expect(status, `expected ${mod} to be blocked`).toBe('blocked')
    }

    await instance.stop()
    await stderrPromise
  })

  it('AC3: stamps trusted (pluginId, generation), routes rpc call/stream/hook/fetch/cancel, supports dual generations, and runs LIFO cleanups', async () => {
    const pluginsRoot = makeTempPluginsRoot()
    createPluginPackage(pluginsRoot, 'plugin.alpha', {
      'index.mjs': `
import { definePolicyHook, defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'

const anySchema = {
  '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) }
}
const policyHook = definePolicyHook('fixture.policy')

const contract = {
  greet: oc.input(anySchema),
  streamTicks: oc.input(anySchema),
  waitAbort: oc.input(anySchema),
  callFetch: oc.input(anySchema)
}

export default defineServerPlugin({
  id: 'plugin.alpha',
  version: '2.0.0',
  async setup(ctx) {
    ctx.logger.info('activating', { step: 'setup' })
    ctx.events.emit('lifecycle', { phase: 'setup' })
    await ctx.storage.kv.set('__forged__', { __caller: { pluginId: 'forged.other', generation: 999 }, value: 'ok' })

    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(
      osContract.router({
        greet: osContract.greet.handler(async ({ input, context }) => ({
          reply: \`hello:\${input.name}@\${context.generation}\`
        })),
        streamTicks: osContract.streamTicks.handler(async function* ({ input, context }) {
          for (let i = 0; i < Number(input.count ?? 3); i++) {
            if (context.signal.aborted) return
            yield { seq: i, gen: context.generation }
          }
        }),
        waitAbort: osContract.waitAbort.handler(async ({ context }) => {
          await new Promise((_, reject) => {
            context.signal.addEventListener(
              'abort',
              () => {
                ctx.events.emit('call.aborted', { gen: context.generation })
                reject(new Error('aborted'))
              },
              { once: true }
            )
          })
        }),
        callFetch: osContract.callFetch.handler(async ({ input }) => {
          const res = await fetch(input.url, { method: 'POST', body: 'ping-body' })
          const text = await res.text()
          return { status: res.status, text }
        })
      })
    )

    ctx.hooks.tap(policyHook, async (input, callCtx) => {
      if (input.op === 'block') {
        return { action: 'deny', reason: \`denied-by-gen-\${callCtx.generation}\` }
      }
      return { action: 'allow' }
    })

    ctx.onDispose(async () => {
      await ctx.storage.kv.set('cleanup.1', 'first-registered')
    })
    ctx.onDispose(async () => {
      await ctx.storage.kv.set('cleanup.2', 'second-registered')
    })
  }
})
`
    })

    const recordedCallers: Array<{ method: string; caller: unknown }> = []
    const recordedLogs: Array<Record<string, unknown>> = []
    const recordedEvents: Array<Record<string, unknown>> = []
    const kvWrites: Array<{ key: string; caller: unknown }> = []

    const manager = new SandboxManager()
    managers.push(manager)
    const instance = manager.start(createSupervisorSpec(pluginsRoot), {
      rpc: {
        authorize: async ({ method }) =>
          method.startsWith(STDIO_RPC_METHODS.CAP_PREFIX) ||
          method === STDIO_RPC_METHODS.PLUGIN_LOG ||
          method === STDIO_RPC_METHODS.PLUGIN_EVENT ||
          method === STDIO_RPC_METHODS.PLUGIN_CRASHED,
        configure(peer) {
          peer.handle(STDIO_RPC_METHODS.CAP_STORAGE_KV_SET, async (params) => {
            recordedCallers.push({ method: STDIO_RPC_METHODS.CAP_STORAGE_KV_SET, caller: params.__caller })
            kvWrites.push({ key: String(params.key), caller: params.__caller })
            return { revision: 1 }
          })
          peer.handle(STDIO_RPC_METHODS.CAP_NETWORK_FETCH, async (params): Promise<JsonValue> => {
            recordedCallers.push({ method: STDIO_RPC_METHODS.CAP_NETWORK_FETCH, caller: params.__caller })
            return {
              status: 200,
              statusText: 'OK',
              headers: { 'content-type': 'text/plain' },
              body: `brokered:${String(params.url)}:${String(params.body)}`
            }
          })
          peer.on(STDIO_RPC_METHODS.PLUGIN_LOG, (params) => {
            recordedLogs.push(params)
          })
          peer.on(STDIO_RPC_METHODS.PLUGIN_EVENT, (params) => {
            recordedEvents.push(params)
          })
          return undefined
        }
      }
    })
    const stderrPromise = drainStderr(instance)
    await instance.ready

    // Activate generation 1 and generation 2 concurrently (retireWait coexistence).
    const act1 = await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
      pluginId: 'plugin.alpha',
      generation: 1,
      entryPath: 'index.mjs'
    })
    expect(act1).toEqual({
      hookTokenIds: ['fixture.policy'],
      hookTaps: [{ tapId: 'fixture.policy#1', tokenId: 'fixture.policy' }]
    })

    const act2 = await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
      pluginId: 'plugin.alpha',
      generation: 2,
      entryPath: 'index.mjs'
    })
    expect(act2).toEqual({
      hookTokenIds: ['fixture.policy'],
      hookTaps: [{ tapId: 'fixture.policy#1', tokenId: 'fixture.policy' }]
    })

    // Verify forged __caller in Worker payload was overwritten with trusted identity.
    expect(recordedCallers.filter((r) => r.method === STDIO_RPC_METHODS.CAP_STORAGE_KV_SET)).toEqual([
      { method: STDIO_RPC_METHODS.CAP_STORAGE_KV_SET, caller: { pluginId: 'plugin.alpha', generation: 1 } },
      { method: STDIO_RPC_METHODS.CAP_STORAGE_KV_SET, caller: { pluginId: 'plugin.alpha', generation: 2 } }
    ])
    expect(recordedLogs.some((l) => l.message === 'activating' && (l.__caller as JsonObject)?.generation === 1)).toBe(
      true
    )
    expect(recordedEvents.some((e) => e.event === 'lifecycle' && (e.__caller as JsonObject)?.generation === 2)).toBe(
      true
    )

    // Both generations serve RPC calls independently.
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.alpha',
        generation: 1,
        path: ['greet'],
        input: { name: 'world' }
      })
    ).toEqual({ ok: true, data: { reply: 'hello:world@1' } })

    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.alpha',
        generation: 2,
        path: ['greet'],
        input: { name: 'world' }
      })
    ).toEqual({ ok: true, data: { reply: 'hello:world@2' } })

    // Brokered globalThis.fetch works and stamps caller.
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.alpha',
        generation: 2,
        path: ['callFetch'],
        input: { url: 'https://api.example.com/v1' }
      })
    ).toEqual({
      ok: true,
      data: { status: 200, text: 'brokered:https://api.example.com/v1:ping-body' }
    })

    // Streaming RPC works over stdio + MessagePort.
    const stream = instance.rpc.requestStream(STDIO_RPC_METHODS.PLUGIN_RPC_STREAM, {
      pluginId: 'plugin.alpha',
      generation: 2,
      path: ['streamTicks'],
      input: { count: 3 }
    })
    const streamedChunks: unknown[] = []
    for await (const chunk of stream) {
      streamedChunks.push(chunk)
    }
    await stream.done
    expect(streamedChunks).toEqual([
      { __streamFrame: true, type: 'data', data: { seq: 0, gen: 2 } },
      { __streamFrame: true, type: 'data', data: { seq: 1, gen: 2 } },
      { __streamFrame: true, type: 'data', data: { seq: 2, gen: 2 } }
    ])

    // Hook invocation works.
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_HOOK_INVOKE, {
        pluginId: 'plugin.alpha',
        generation: 2,
        tokenId: 'fixture.policy',
        input: { op: 'block' }
      })
    ).toEqual({ ok: true, data: { action: 'deny', reason: 'denied-by-gen-2' } })

    // AbortSignal cancellation propagates into the Worker.
    const controller = new AbortController()
    const pendingAbort = instance.rpc.request(
      STDIO_RPC_METHODS.PLUGIN_RPC_CALL,
      {
        pluginId: 'plugin.alpha',
        generation: 2,
        path: ['waitAbort'],
        input: {}
      },
      { signal: controller.signal }
    )
    await new Promise((r) => setTimeout(r, 100))
    controller.abort()
    await expect(pendingAbort).rejects.toThrow()
    // Allow event notification to arrive.
    await new Promise((r) => setTimeout(r, 100))
    expect(recordedEvents.some((e) => e.event === 'call.aborted' && (e.__caller as JsonObject)?.generation === 2)).toBe(
      true
    )

    // Deactivate generation 1: runs LIFO cleanups (cleanup.2 before cleanup.1) without disturbing generation 2.
    kvWrites.length = 0
    await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_DEACTIVATE, {
      pluginId: 'plugin.alpha',
      generation: 1,
      reason: 'update',
      graceMs: 2000
    })
    expect(kvWrites.map((w) => w.key)).toEqual(['cleanup.2', 'cleanup.1'])

    // Generation 2 is still alive and serving calls!
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.alpha',
        generation: 2,
        path: ['greet'],
        input: { name: 'still-alive' }
      })
    ).toEqual({ ok: true, data: { reply: 'hello:still-alive@2' } })

    await instance.stop()
    await stderrPromise
  })

  it('AC3: isolates crashing and infinite-loop Workers from healthy sibling Workers in the same Bucket 1 process', async () => {
    const pluginsRoot = makeTempPluginsRoot()
    createPluginPackage(pluginsRoot, 'plugin.healthy', {
      'index.mjs': `
import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = { ping: oc.input(anySchema) }
export default defineServerPlugin({
  id: 'plugin.healthy',
  setup(ctx) {
    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(
      osContract.router({
        ping: osContract.ping.handler(async ({ input }) => ({ pong: input.msg }))
      })
    )
  }
})
`
    })

    createPluginPackage(pluginsRoot, 'plugin.crasher', {
      'index.mjs': `
import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = { crashUncaught: oc.input(anySchema) }
export default defineServerPlugin({
  id: 'plugin.crasher',
  setup(ctx) {
    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(
      osContract.router({
        crashUncaught: osContract.crashUncaught.handler(async () => {
          setImmediate(() => {
            throw new Error('worker-uncaught-boom')
          })
          return await new Promise(() => {})
        })
      })
    )
  }
})
`
    })

    createPluginPackage(pluginsRoot, 'plugin.looper', {
      'index.mjs': `
import { defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = { spin: oc.input(anySchema) }
export default defineServerPlugin({
  id: 'plugin.looper',
  setup(ctx) {
    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(
      osContract.router({
        spin: osContract.spin.handler(async () => {
          for (;;) {
            // Intentional infinite loop to verify worker.terminate() isolation.
          }
        })
      })
    )
  }
})
`
    })

    const crashedEvents: Array<Record<string, unknown>> = []
    let resolveCrashEvent!: () => void
    const crashEventSeen = new Promise<void>((resolve) => {
      resolveCrashEvent = resolve
    })

    const manager = new SandboxManager()
    managers.push(manager)
    const instance = manager.start(createSupervisorSpec(pluginsRoot), {
      rpc: {
        authorize: async () => true,
        configure(peer) {
          peer.on(STDIO_RPC_METHODS.PLUGIN_CRASHED, (params) => {
            crashedEvents.push(params)
            resolveCrashEvent()
          })
          return undefined
        }
      }
    })
    const stderrPromise = drainStderr(instance)
    await instance.ready

    await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
      pluginId: 'plugin.healthy',
      generation: 1,
      entryPath: 'index.mjs'
    })
    await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
      pluginId: 'plugin.crasher',
      generation: 1,
      entryPath: 'index.mjs'
    })
    await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
      pluginId: 'plugin.looper',
      generation: 1,
      entryPath: 'index.mjs'
    })

    // Trigger uncaught exception in plugin.crasher -> rejects only its pending call and emits plugin.crashed.
    const crashCall = (await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
      pluginId: 'plugin.crasher',
      generation: 1,
      path: ['crashUncaught'],
      input: {}
    })) as { ok: boolean; error?: { code: string } }
    expect(crashCall.ok).toBe(false)
    expect(crashCall.error?.code).toBe('UNAVAILABLE')

    await crashEventSeen
    expect(crashedEvents).toHaveLength(1)
    expect(crashedEvents[0]).toMatchObject({
      pluginId: 'plugin.crasher',
      generation: 1
    })

    // Sibling plugin.healthy remains completely unaffected.
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.healthy',
        generation: 1,
        path: ['ping'],
        input: { msg: 'after-crash' }
      })
    ).toEqual({ ok: true, data: { pong: 'after-crash' } })

    // Trigger infinite loop in plugin.looper, then terminate via plugin.deactivate timeout fallback.
    const looperCall = instance.rpc
      .request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.looper',
        generation: 1,
        path: ['spin'],
        input: {}
      })
      .catch(() => ({ ok: false }))

    await new Promise((r) => setTimeout(r, 50))
    await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_DEACTIVATE, {
      pluginId: 'plugin.looper',
      generation: 1,
      reason: 'disable',
      graceMs: 150
    })
    const looperRes = (await looperCall) as { ok: boolean }
    expect(looperRes.ok).toBe(false)

    // Healthy sibling is still alive!
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.healthy',
        generation: 1,
        path: ['ping'],
        input: { msg: 'after-looper-terminate' }
      })
    ).toEqual({ ok: true, data: { pong: 'after-looper-terminate' } })

    const completion = await instance.stop()
    expect(completion.target).toEqual({ status: 'exited', exitCode: 0 })
    await stderrPromise
  })

  it('preserves Worker console.log isolation, multi-tap hooks, large binary/FormData/HEAD/non-detached fetch, structured errors, null vs undefined input, and clean stream cancellation', async () => {
    const pluginsRoot = makeTempPluginsRoot()
    createPluginPackage(pluginsRoot, 'plugin.edge', {
      'index.mjs': `
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { definePolicyHook, defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'

const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const policyHook = definePolicyHook('edge.policy')
const contract = {
  checkInput: oc.input(anySchema),
  logBurst: oc.input(anySchema),
  largeRoundtrip: oc.input(anySchema),
  binaryViewNoDetach: oc.input(anySchema),
  formDataFetch: oc.input(anySchema),
  headFetch: oc.input(anySchema),
  failEnvelope: oc.input(anySchema),
  failStream: oc.input(anySchema)
}

export default defineServerPlugin({
  id: 'plugin.edge',
  setup(ctx) {
    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(osContract.router({
      checkInput: osContract.checkInput.handler(async ({ input }) => ({
        isUndefined: input === undefined,
        isNull: input === null,
        value: input
      })),
      logBurst: osContract.logBurst.handler(async () => {
        console.log('raw-stdout-hello', 123)
        return 'ok'
      }),
      largeRoundtrip: osContract.largeRoundtrip.handler(async () => {
        const upload = new Uint8Array(300 * 1024).fill(0x41)
        const res = await fetch('https://api.example.com/large', { method: 'POST', body: upload })
        const buf = await res.arrayBuffer()
        return { uploadBytes: upload.byteLength, responseBytes: buf.byteLength }
      }),
      binaryViewNoDetach: osContract.binaryViewNoDetach.handler(async () => {
        const arr = new Uint8Array([1, 2, 3, 4])
        await fetch('https://api.example.com/bin', { method: 'POST', body: arr })
        return { byteLengthAfter: arr.byteLength, bytes: Array.from(arr) }
      }),
      formDataFetch: osContract.formDataFetch.handler(async () => {
        const form = new FormData()
        form.set('field', 'hello-form')
        const res = await fetch('https://api.example.com/form', { method: 'POST', body: form })
        return await res.json()
      }),
      headFetch: osContract.headFetch.handler(async () => {
        const res = await fetch('https://api.example.com/head', { method: 'HEAD' })
        return { status: res.status, text: await res.text() }
      }),
      failEnvelope: osContract.failEnvelope.handler(async () => {
        await fetch('https://api.example.com/forbidden')
        return 'unreachable'
      }),
      failStream: osContract.failStream.handler(async function* () {
        yield { seq: 1 }
        throw new PluginError(PluginErrorCode.INTERNAL, 'mid-stream boom')
      })
    }))

    ctx.hooks.tap(policyHook, async () => ({ action: 'deny', reason: 'tap-1-denied' }))
    ctx.hooks.tap(policyHook, async () => ({ action: 'allow' }))
  }
})
`
    })

    const logs: Array<Record<string, unknown>> = []
    let lastFormBody = ''
    let lastFormContentType = ''
    const manager = new SandboxManager()
    managers.push(manager)

    const instance = manager.start(createSupervisorSpec(pluginsRoot), {
      rpc: {
        limits: { maxFrameBytes: 8 * 1024 * 1024, maxBufferedBytes: 16 * 1024 * 1024 },
        authorize: async () => true,
        configure(peer) {
          peer.on(STDIO_RPC_METHODS.PLUGIN_LOG, (params) => logs.push(params))
          peer.handle(STDIO_RPC_METHODS.CAP_NETWORK_FETCH, async (params): Promise<JsonValue> => {
            const p = params as Record<string, unknown>
            if (p.url === 'https://api.example.com/forbidden') {
              return {
                __capEnvelope: true,
                ok: false,
                error: {
                  code: 'PERMISSION_DENIED',
                  message: 'denied by host policy',
                  outcome: 'not-dispatched',
                  data: { rule: 'manifest' }
                }
              }
            }
            if (p.url === 'https://api.example.com/large') {
              const bigResp = Buffer.alloc(3.5 * 1024 * 1024, 0x62).toString('base64')
              return {
                __capEnvelope: true,
                ok: true,
                data: { status: 200, headers: {}, bodyEncoding: 'base64', body: bigResp }
              }
            }
            if (p.url === 'https://api.example.com/form') {
              lastFormContentType = ((p.headers as Record<string, string>) ?? {})['content-type'] ?? ''
              const rawBody = p.body
              lastFormBody =
                typeof rawBody === 'object' &&
                rawBody !== null &&
                !Array.isArray(rawBody) &&
                (rawBody as Record<string, unknown>).bodyEncoding === 'base64'
                  ? Buffer.from(String((rawBody as Record<string, unknown>).body ?? ''), 'base64').toString('utf8')
                  : typeof rawBody === 'string'
                    ? rawBody
                    : ''
              return {
                __capEnvelope: true,
                ok: true,
                data: {
                  status: 200,
                  headers: { 'content-type': 'application/json' },
                  bodyEncoding: 'utf8',
                  body: JSON.stringify({ hasBoundary: lastFormContentType.includes('boundary='), ok: true })
                }
              }
            }
            if (p.url === 'https://api.example.com/head') {
              return {
                __capEnvelope: true,
                ok: true,
                data: { status: 204, headers: {}, bodyEncoding: 'utf8', body: '' }
              }
            }
            return {
              __capEnvelope: true,
              ok: true,
              data: { status: 200, headers: {}, bodyEncoding: 'utf8', body: 'ok' }
            }
          })
          return undefined
        }
      }
    })
    const stderrPromise = drainStderr(instance)
    await instance.ready

    const act = (await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_ACTIVATE, {
      pluginId: 'plugin.edge',
      generation: 1,
      entryPath: 'index.mjs'
    })) as { hookTaps: Array<{ tapId: string; tokenId: string }> }
    expect(act.hookTaps).toEqual([
      { tapId: 'edge.policy#1', tokenId: 'edge.policy' },
      { tapId: 'edge.policy#2', tokenId: 'edge.policy' }
    ])

    // Multi-tap dispatch invokes the exact tapId without cross-firing.
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_HOOK_INVOKE, {
        pluginId: 'plugin.edge',
        generation: 1,
        tokenId: 'edge.policy',
        tapId: 'edge.policy#1',
        input: {}
      })
    ).toEqual({ ok: true, data: { action: 'deny', reason: 'tap-1-denied' } })
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_HOOK_INVOKE, {
        pluginId: 'plugin.edge',
        generation: 1,
        tokenId: 'edge.policy',
        tapId: 'edge.policy#2',
        input: {}
      })
    ).toEqual({ ok: true, data: { action: 'allow' } })

    // null vs omitted/undefined RPC input fidelity
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.edge',
        generation: 1,
        path: ['checkInput']
      })
    ).toEqual({ ok: true, data: { isUndefined: true, isNull: false } })
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.edge',
        generation: 1,
        path: ['checkInput'],
        input: null
      })
    ).toEqual({ ok: true, data: { isUndefined: false, isNull: true, value: null } })

    // console.log forwarded cleanly via PLUGIN_LOG without corrupting stdio RPC
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.edge',
        generation: 1,
        path: ['logBurst'],
        input: {}
      })
    ).toEqual({ ok: true, data: 'ok' })
    await new Promise((r) => setTimeout(r, 50))
    expect(logs.some((entry) => String(entry.message).includes('raw-stdout-hello 123'))).toBe(true)

    // >256 KiB upload + 3.5 MiB response roundtrip
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.edge',
        generation: 1,
        path: ['largeRoundtrip'],
        input: {}
      })
    ).toEqual({ ok: true, data: { uploadBytes: 300 * 1024, responseBytes: 3.5 * 1024 * 1024 } })

    // Caller Uint8Array must not be detached after fetch
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.edge',
        generation: 1,
        path: ['binaryViewNoDetach'],
        input: {}
      })
    ).toEqual({ ok: true, data: { byteLengthAfter: 4, bytes: [1, 2, 3, 4] } })

    // FormData multipart boundary + HEAD empty response
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.edge',
        generation: 1,
        path: ['formDataFetch'],
        input: {}
      })
    ).toEqual({ ok: true, data: { hasBoundary: true, ok: true } })
    expect(lastFormBody).toContain('hello-form')

    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.edge',
        generation: 1,
        path: ['headFetch'],
        input: {}
      })
    ).toEqual({ ok: true, data: { status: 204, text: '' } })

    // Structured PluginError envelope returned intact across host capability call
    expect(
      await instance.rpc.request(STDIO_RPC_METHODS.PLUGIN_RPC_CALL, {
        pluginId: 'plugin.edge',
        generation: 1,
        path: ['failEnvelope'],
        input: {}
      })
    ).toMatchObject({
      ok: false,
      error: {
        code: 'PERMISSION_DENIED',
        message: 'denied by host policy',
        outcome: 'not-dispatched',
        data: { rule: 'manifest' }
      }
    })

    // Stream error delivers structured error frame cleanly without unhandled rejection
    const failStream = instance.rpc.requestStream(STDIO_RPC_METHODS.PLUGIN_RPC_STREAM, {
      pluginId: 'plugin.edge',
      generation: 1,
      path: ['failStream'],
      input: {}
    })
    const seen: unknown[] = []
    for await (const item of failStream) {
      seen.push(item)
    }
    await failStream.done
    expect(seen).toEqual([
      { __streamFrame: true, type: 'data', data: { seq: 1 } },
      {
        __streamFrame: true,
        type: 'error',
        error: expect.objectContaining({
          code: 'INTERNAL',
          message: expect.stringContaining('mid-stream boom')
        })
      }
    ])

    await instance.stop()
    await stderrPromise
  })
})
