import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import {
  defineCollectorHook,
  definePolicyHook,
  defineSandboxedServerPlugin,
  type ServerPluginModule
} from '@cherrystudio/plugin-sdk/server'
import { SandboxManager } from '@cherrystudio/sandbox'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { pluginStorageService } from '@data/services/PluginStorageService'
import { collectAgentPluginContext } from '@main/ai/agents/prompt/pluginContext'
import { BaseService } from '@main/core/lifecycle'
import { pluginHandlers } from '@main/ipc/handlers/plugin'
import { createScopedProxyDispatcher } from '@main/services/proxy/NodeProxyBackend'
import { NodeProxyController } from '@main/services/proxy/NodeProxyController'
import { SandboxService } from '@main/services/SandboxService'

import { PluginRegistryService } from '../../PluginRegistryService'
import { ensureSandboxPluginBundle } from '../../sandboxEntries/__tests__/ensureSandboxPluginBundle'
import { PHASE1_CAPABILITY_METHODS } from '../CapabilityRouter'
import { PluginHostService } from '../PluginHostService'

const hostSupport = new SandboxManager().getHostSupport()
const bundleDir = path.resolve('out/sandbox-plugin')

const SHARED_FIXTURE_SOURCE = `
import { PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import { defineCollectorHook, definePolicyHook, defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'

const anySchema = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: (v) => ({ value: v })
  }
}

export const parityPolicyHook = definePolicyHook('parity.policy')
export const parityCollectorHook = defineCollectorHook('parity.collector')

const contract = {
  greet: oc.input(anySchema),
  version: oc.input(anySchema),
  streamTicks: oc.input(anySchema),
  streamStructuredError: oc.input(anySchema),
  failStructured: oc.input(anySchema),
  waitAbort: oc.input(anySchema),
  storageRoundtrip: oc.input(anySchema),
  cacheRoundtrip: oc.input(anySchema),
  sqlUnification: oc.input(anySchema),
  readEntity: oc.input(anySchema),
  assertKvRev: oc.input(anySchema),
  fetchMatrix: oc.input(anySchema),
  netFetch: oc.input(anySchema),
  netStream: oc.input(anySchema)
}

export default defineServerPlugin({
  id: 'fixture.parity',
  version: '1.0.0',
  setup(ctx) {
    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(
      osContract.router({
        greet: osContract.greet.handler(async ({ input, context }) => ({
          reply: \`hello:\${input.name}\`,
          gen: context.generation
        })),
        version: osContract.version.handler(async () => ctx.version),
        streamTicks: osContract.streamTicks.handler(async function* ({ input, context }) {
          for (let i = 0; i < Number(input.count ?? 3); i++) {
            if (context.signal.aborted) return
            yield { seq: i, tag: input.tag ?? 't' }
          }
        }),
        streamStructuredError: osContract.streamStructuredError.handler(async function* () {
          yield { step: 1 }
          throw new PluginError(PluginErrorCode.RATE_LIMITED, 'stream quota hit', {
            outcome: 'response-received',
            data: { retryAfterMs: 250 }
          })
        }),
        failStructured: osContract.failStructured.handler(async () => {
          throw new PluginError(PluginErrorCode.CONFLICT, 'structured conflict error', {
            outcome: 'response-received',
            data: { reason: 'duplicate' }
          })
        }),
        waitAbort: osContract.waitAbort.handler(async ({ context }) => {
          await new Promise((_, reject) => {
            context.signal.addEventListener(
              'abort',
              () => reject(new Error('cancelled-by-signal')),
              { once: true }
            )
          })
        }),
        storageRoundtrip: osContract.storageRoundtrip.handler(async ({ input }) => {
          if (!ctx.storage) return { unsupported: true }
          await ctx.storage.kv.set('k1', { n: input.n })
          const got = await ctx.storage.kv.get('k1')
          let conflictCode = null
          let conflictMessage = null
          try {
            await ctx.storage.batch([
              { op: 'setKv', key: 'k2', value: 'should-rollback' },
              { op: 'assertKvRevision', key: 'k1', expectedRevision: 999 }
            ])
          } catch (err) {
            conflictCode = err && err.code ? err.code : null
            conflictMessage = err && err.message ? err.message : String(err)
          }
          const k2 = await ctx.storage.kv.get('k2')
          return { gotValue: got?.value, conflictCode, conflictMessage, k2Exists: k2 !== null && k2 !== undefined }
        }),
        cacheRoundtrip: osContract.cacheRoundtrip.handler(async ({ input }) => {
          const missMem = await ctx.memoryCache.get('missing-mem')
          const missPersist = await ctx.persistCache.get('missing-persist')
          let setErrorCode = null
          try {
            await ctx.memoryCache.set('mem-k', input.value)
            await ctx.memoryCache.set('mem-null', null)
            await ctx.persistCache.set('persist-k', { v: input.value })
            await ctx.persistCache.set('persist-null', null)
          } catch (err) {
            setErrorCode = err && err.code ? err.code : 'ERROR'
          }
          const memNull = await ctx.memoryCache.get('mem-null')
          const persistNull = await ctx.persistCache.get('persist-null')
          return {
            missMemIsUndefined: missMem === undefined,
            missMemIsNull: missMem === null,
            missPersistIsUndefined: missPersist === undefined,
            memNullIsNull: memNull === null,
            persistNullIsNull: persistNull === null,
            memVal: await ctx.memoryCache.get('mem-k'),
            persistVal: await ctx.persistCache.get('persist-k'),
            setErrorCode
          }
        }),
        sqlUnification: osContract.sqlUnification.handler(async ({ input }) => {
          const setting = await ctx.storage.kv.get('settings.theme')
          await ctx.storage.entity.set('session', input.sessionId, 'notes', 'summary', { text: 'hello' })
          const entityRec = await ctx.storage.entity.get('session', input.sessionId, 'notes', 'summary')
          return { settingValue: setting?.value, entityValue: entityRec?.value }
        }),
        readEntity: osContract.readEntity.handler(async ({ input }) => {
          const rec = await ctx.storage.entity.get('session', input.sessionId, 'notes', 'summary')
          return { exists: rec !== undefined }
        }),
        assertKvRev: osContract.assertKvRev.handler(async ({ input }) => {
          try {
            await ctx.storage.batch([
              { op: 'assertKvRevision', key: input.key, expectedRevision: input.expectedRevision },
              { op: 'setKv', key: input.key + ':committed', value: true }
            ])
            return { ok: true }
          } catch (err) {
            return { ok: false, code: err && err.code ? err.code : 'UNKNOWN', message: String(err?.message ?? err) }
          }
        }),
        fetchMatrix: osContract.fetchMatrix.handler(async ({ input }) => {
          const form = new FormData()
          form.append('field', 'hello-multipart')
          const formRes = await fetch(input.baseUrl + '/echo-headers', { method: 'POST', body: form })
          const formJson = await formRes.json()

          const params = new URLSearchParams({ a: '1', b: 'two' })
          const paramsRes = await fetch(input.baseUrl + '/echo-headers', { method: 'POST', body: params })
          const paramsJson = await paramsRes.json()

          const blob = new Blob(['blob-payload'], { type: 'application/vnd.cherry+test' })
          const blobRes = await fetch(input.baseUrl + '/echo-headers', { method: 'POST', body: blob })
          const blobJson = await blobRes.json()

          const callerBytes = new Uint8Array([7, 8, 9, 10])
          const binRes = await fetch(input.baseUrl + '/echo-headers', { method: 'POST', body: callerBytes })
          const binJson = await binRes.json()

          const oneMib = new Uint8Array(1024 * 1024)
          oneMib[0] = 65
          oneMib[oneMib.length - 1] = 90
          const uploadRes = await fetch(input.baseUrl + '/echo-length', { method: 'POST', body: oneMib })
          const uploadJson = await uploadRes.json()

          const bigRes = await fetch(input.baseUrl + '/big-4_5mb', { method: 'GET' })
          const bigBuf = new Uint8Array(await bigRes.arrayBuffer())

          const headRes = await fetch(input.baseUrl + '/head-large', { method: 'HEAD' })

          return {
            formCt: formJson.contentType,
            formBody: formJson.body,
            paramsCt: paramsJson.contentType,
            paramsBody: paramsJson.body,
            blobCt: blobJson.contentType,
            blobBody: blobJson.body,
            callerBytesLengthAfterFetch: callerBytes.byteLength,
            callerBytesFirstAfterFetch: callerBytes[0],
            binBodyLen: binJson.byteLength,
            oneMibServerBytes: uploadJson.byteLength,
            bigDownloadBytes: bigBuf.byteLength,
            headStatus: headRes.status,
            headBodyNull: headRes.body === null,
            headContentLength: headRes.headers.get('content-length')
          }
        }),
        netFetch: osContract.netFetch.handler(async ({ input }) => {
          const res = await fetch(input.url, { method: 'POST', body: input.body })
          return { status: res.status, text: await res.text() }
        }),
        netStream: osContract.netStream.handler(async ({ input }) => {
          const res = await ctx.network.stream(input.url, { method: 'GET' })
          return { status: res.status, text: await res.text() }
        })
      })
    )

    ctx.hooks.tap(parityPolicyHook, async (input) => {
      if (input.deny) return { action: 'deny', reason: 'blocked-by-parity-hook' }
      return { action: 'allow' }
    })
    ctx.hooks.tap(parityCollectorHook, async (input) => ({ tag: 'c1', q: input.q }))
    ctx.hooks.tap(parityCollectorHook, async (input) => ({ tag: 'c2', q: input.q }))
  }
})
`

// Compiled SDK contract check for TypeScript plugins using defineSandboxedServerPlugin.
const _compiledSdkContractCheck = defineSandboxedServerPlugin({
  id: 'compiled.sdk.check',
  version: '1.0.0',
  async setup(ctx) {
    const missing = await ctx.memoryCache.get<string>('absent-key')
    await ctx.persistCache.set('ready', { missing: missing === undefined })
    await ctx.storage.kv.set('compiled', true)
  }
})
void _compiledSdkContractCheck

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }
}

describe.skipIf(!hostSupport.supported)('Bucket 0 vs Bucket 1 Sandboxed Parity (AC4 & AC2)', () => {
  setupTestDatabase()

  beforeAll(() => {
    ensureSandboxPluginBundle()
  }, 60_000)

  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
    BaseService.resetInstances()
  })

  async function setupSandboxedHarness(options?: {
    networkOrigin?: string
    idleTimeoutMs?: number
    idleCheckIntervalMs?: number
    maxCrashesInWindow?: number
  }) {
    const baseDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cherry-parity-')))
    const pluginsRoot = path.join(baseDir, 'plugins')
    const storageDir = path.join(baseDir, 'storage')
    const tempRoot = path.join(baseDir, 'temp')
    mkdirSync(path.join(pluginsRoot, 'fixture.parity'), { recursive: true })
    mkdirSync(storageDir, { recursive: true })
    mkdirSync(tempRoot, { recursive: true })

    const entryFile = path.join(pluginsRoot, 'fixture.parity', 'index.mjs')
    writeFileSync(entryFile, SHARED_FIXTURE_SOURCE, 'utf8')

    let disabledIds: string[] = []
    let persistStore: Record<string, Record<string, any>> = {}
    const broadcastSpy = vi.fn()

    vi.spyOn(application, 'getPath').mockImplementation((key: string) => {
      if (key === 'app.exe_file') return realpathSync(process.execPath)
      if (key === 'feature.sandbox.temp') return tempRoot
      if (key === 'feature.plugins.packages') return pluginsRoot
      if (key === 'feature.plugins.runtime') return storageDir
      if (key === 'app.sandbox_plugin.dir') return realpathSync(bundleDir)
      return path.join(baseDir, key)
    })

    const proxyController = new NodeProxyController()
    const sandboxService = new SandboxService()
    const hostService = new PluginHostService({
      sandboxService,
      proxyService: {
        appliedProxyKey: 'direct||',
        createScopedDispatcher: (opts) =>
          createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts }),
        resolveActiveUpstreamProxyUrl: async () => undefined
      },
      pluginsRoot,
      sandboxPluginDir: realpathSync(bundleDir),
      storageDir,
      idleTimeoutMs: options?.idleTimeoutMs ?? 50
    })

    const registryService = new PluginRegistryService({
      hostService,
      idleTimeoutMs: options?.idleTimeoutMs ?? 50,
      ...(options?.idleCheckIntervalMs !== undefined ? { idleCheckIntervalMs: options.idleCheckIntervalMs } : {}),
      lifecycleConfig: {
        retireWaitMs: 300,
        crashWindowMs: 60_000,
        maxCrashesInWindow: options?.maxCrashesInWindow ?? 3
      }
    })

    const container = application.getContainer()
    vi.spyOn(application, 'get').mockImplementation((name: string) => {
      if (name === 'DbService') return container.get('DbService')
      if (name === 'SandboxService') return sandboxService
      if (name === 'PluginHostService') return hostService
      if (name === 'PluginRegistryService') return registryService
      if (name === 'CacheService') {
        return {
          getPersist: () => persistStore,
          setPersist: (_k: string, v: any) => {
            persistStore = v
          }
        } as any
      }
      if (name === 'PreferenceService') {
        return {
          get: () => disabledIds,
          set: async (_k: string, v: string[]) => {
            disabledIds = [...v]
          }
        } as any
      }
      if (name === 'IpcApiService') {
        return { broadcast: broadcastSpy } as any
      }
      throw new Error(`Unexpected service ${name}`)
    })

    await sandboxService._doInit()
    await hostService._doInit()
    await registryService._doInit()

    cleanups.push(async () => {
      await registryService._doStop()
      await hostService._doStop()
      await sandboxService._doStop()
      rmSync(baseDir, { recursive: true, force: true })
    })

    return {
      baseDir,
      pluginsRoot,
      entryFile,
      hostService,
      registryService,
      broadcastSpy,
      proxyController,
      networkGrants: options?.networkOrigin
        ? ([{ kind: 'connection-origin', origin: options.networkOrigin }] as const)
        : ([] as const)
    }
  }

  it('produces identical RPC, streaming, structured PluginError, AbortSignal, Hook, storage, and brokered network behavior across Bucket 0 and Bucket 1', async () => {
    const server = await startHttpServer((req, res) => {
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('stream-part-1|')
        res.end('stream-part-2')
        return
      }
      if (req.url === '/head-large' && req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': '10000000' })
        res.end()
        return
      }
      if (req.url === '/big-4_5mb') {
        const size = Math.floor(4.5 * 1024 * 1024)
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(size) })
        res.end(Buffer.alloc(size, 0x7a))
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const buf = Buffer.concat(chunks)
        if (req.url === '/echo-headers') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              contentType: req.headers['content-type'] ?? null,
              body: buf.toString('utf8'),
              byteLength: buf.byteLength
            })
          )
          return
        }
        if (req.url === '/echo-length') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ byteLength: buf.byteLength }))
          return
        }
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.end(`http-echo:${buf.toString('utf8')}`)
      })
    })
    cleanups.push(() => server.close())

    // 1. Bucket 0 (InProcessPluginRuntime) using the exact same fixture module
    const bucket0Dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cherry-parity-b0-')))
    const bucket0Entry = path.join(bucket0Dir, 'index.mjs')
    writeFileSync(bucket0Entry, SHARED_FIXTURE_SOURCE, 'utf8')
    cleanups.push(async () => rmSync(bucket0Dir, { recursive: true, force: true }))

    const loadedMod = (await import(pathToFileURL(bucket0Entry).href)) as { default: ServerPluginModule }
    const bucket0Registry = new PluginRegistryService()
    await bucket0Registry.registerPlugin(loadedMod.default)

    const b0Greet = await bucket0Registry.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['greet'],
      input: { name: 'cherry' }
    })
    const b0Stream: unknown[] = []
    for await (const item of bucket0Registry.invokeRpcStream({
      pluginId: 'fixture.parity',
      path: ['streamTicks'],
      input: { count: 3, tag: 'x' }
    })) {
      b0Stream.push(item)
    }
    const b0Fail = await bucket0Registry.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['failStructured'],
      input: {}
    })
    const b0NotFound = await bucket0Registry.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['missingProc'],
      input: {}
    })
    const b0AbortPromise = bucket0Registry.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['waitAbort'],
      input: {},
      callId: 'b0-abort'
    })
    await new Promise((r) => setTimeout(r, 30))
    expect(bucket0Registry.cancelRpc('b0-abort')).toBe(true)
    const b0AbortRes = await b0AbortPromise
    const b0HookAllow = await bucket0Registry
      .getHooks()
      .runPolicy(definePolicyHook('parity.policy'), { deny: false }, (id, gen) =>
        bucket0Registry.makeHookContext(id, gen)
      )
    const b0HookDeny = await bucket0Registry
      .getHooks()
      .runPolicy(definePolicyHook('parity.policy'), { deny: true }, (id, gen) =>
        bucket0Registry.makeHookContext(id, gen)
      )
    const b0Collect = await bucket0Registry
      .getHooks()
      .runCollector(defineCollectorHook('parity.collector'), { q: 'hi' }, (id, gen) =>
        bucket0Registry.makeHookContext(id, gen)
      )
    const b0ErrChunks: unknown[] = []
    let b0StreamError: unknown
    try {
      for await (const chunk of bucket0Registry.invokeRpcStream({
        pluginId: 'fixture.parity',
        path: ['streamStructuredError'],
        input: {}
      })) {
        b0ErrChunks.push(chunk)
      }
    } catch (err) {
      b0StreamError = err
    }
    const b0Storage = await bucket0Registry.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['storageRoundtrip'],
      input: { n: 42 }
    })
    await bucket0Registry._doStop()
    BaseService.resetInstances()

    // 2. Bucket 1 (SandboxedPluginRuntime + real @cherrystudio/sandbox)
    const harness = await setupSandboxedHarness({ networkOrigin: server.url })
    // Lazy registration keeps 0 sandbox processes until first call.
    const summary = await harness.registryService.registerSandboxedPlugin({
      id: 'fixture.parity',
      version: '1.0.0',
      entryPath: 'index.mjs',
      policy: {
        capabilityGrants: PHASE1_CAPABILITY_METHODS,
        networkGrants: harness.networkGrants
      }
    })
    expect(summary.runtimeState).toBe('dormant')
    expect(harness.hostService.getSandboxStatus().bucket1Running).toBe(false)

    // First call lazily spawns Bucket 1 & Worker
    const b1Greet = await harness.registryService.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['greet'],
      input: { name: 'cherry' }
    })
    expect(harness.hostService.getSandboxStatus()).toMatchObject({
      bucket1Running: true,
      bucket1WorkerCount: 1
    })
    expect(b1Greet).toEqual(b0Greet)

    const b1Stream: unknown[] = []
    for await (const item of harness.registryService.invokeRpcStream({
      pluginId: 'fixture.parity',
      path: ['streamTicks'],
      input: { count: 3, tag: 'x' }
    })) {
      b1Stream.push(item)
    }
    expect(b1Stream).toEqual(b0Stream)

    const b1Fail = await harness.registryService.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['failStructured'],
      input: {}
    })
    expect(b1Fail).toEqual(b0Fail)

    const b1NotFound = await harness.registryService.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['missingProc'],
      input: {}
    })
    expect(b1NotFound).toEqual(b0NotFound)

    const b1AbortPromise = harness.registryService.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['waitAbort'],
      input: {},
      callId: 'b1-abort'
    })
    await new Promise((r) => setTimeout(r, 80))
    expect(harness.registryService.cancelRpc('b1-abort')).toBe(true)
    const b1AbortRes = await b1AbortPromise
    expect(b1AbortRes.ok).toBe(false)
    if (!b1AbortRes.ok && !b0AbortRes.ok) {
      expect(b1AbortRes.error.code).toBe(b0AbortRes.error.code)
    }

    const b1HookAllow = await harness.registryService
      .getHooks()
      .runPolicy(definePolicyHook('parity.policy'), { deny: false }, (id, gen) =>
        harness.registryService.makeHookContext(id, gen)
      )
    const b1HookDeny = await harness.registryService
      .getHooks()
      .runPolicy(definePolicyHook('parity.policy'), { deny: true }, (id, gen) =>
        harness.registryService.makeHookContext(id, gen)
      )
    expect(b1HookAllow).toEqual(b0HookAllow)
    expect(b1HookDeny).toEqual(b0HookDeny)
    const b1Collect = await harness.registryService
      .getHooks()
      .runCollector(defineCollectorHook('parity.collector'), { q: 'hi' }, (id, gen) =>
        harness.registryService.makeHookContext(id, gen)
      )
    expect(b1Collect).toEqual(b0Collect)
    expect(b1Collect).toHaveLength(2)

    const b1ErrChunks: unknown[] = []
    let b1StreamError: unknown
    try {
      for await (const chunk of harness.registryService.invokeRpcStream({
        pluginId: 'fixture.parity',
        path: ['streamStructuredError'],
        input: {}
      })) {
        b1ErrChunks.push(chunk)
      }
    } catch (err) {
      b1StreamError = err
    }
    expect(b1ErrChunks).toEqual(b0ErrChunks)
    expect(b1StreamError).toMatchObject({
      code: (b0StreamError as { code: unknown }).code,
      data: (b0StreamError as { data: unknown }).data,
      outcome: (b0StreamError as { outcome: unknown }).outcome
    })

    // Cache miss returns undefined (not null) & roundtrip works across memoryCache/persistCache
    expect(
      await harness.registryService.invokeRpc({
        pluginId: 'fixture.parity',
        path: ['cacheRoundtrip'],
        input: { value: 'cached-v1' }
      })
    ).toEqual({
      ok: true,
      data: {
        missMemIsUndefined: true,
        missMemIsNull: false,
        missPersistIsUndefined: true,
        memNullIsNull: true,
        persistNullIsNull: true,
        memVal: 'cached-v1',
        persistVal: { v: 'cached-v1' },
        setErrorCode: null
      }
    })

    // Storage roundtrip & CAS rollback parity between Bucket 0 and Bucket 1
    const b1Storage = await harness.registryService.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['storageRoundtrip'],
      input: { n: 42 }
    })
    expect(b0Storage).toEqual({
      ok: true,
      data: {
        gotValue: { n: 42 },
        conflictCode: 'CONFLICT',
        conflictMessage: expect.stringContaining('KV revision conflict'),
        k2Exists: false
      }
    })
    expect(b1Storage).toEqual({
      ok: true,
      data: {
        gotValue: { n: 42 },
        conflictCode: 'CONFLICT',
        conflictMessage: expect.stringContaining('KV revision conflict'),
        k2Exists: false
      }
    })

    // Worker Fetch matrix: FormData, URLSearchParams, typed Blob, non-detaching Uint8Array,
    // 1 MiB binary upload, 4.5 MiB binary download, and HEAD > 5 MiB with null body
    const matrixRes = await harness.registryService.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['fetchMatrix'],
      input: { baseUrl: server.url }
    })
    expect(matrixRes).toEqual({
      ok: true,
      data: {
        formCt: expect.stringContaining('multipart/form-data; boundary='),
        formBody: expect.stringContaining('hello-multipart'),
        paramsCt: 'application/x-www-form-urlencoded;charset=UTF-8',
        paramsBody: 'a=1&b=two',
        blobCt: 'application/vnd.cherry+test',
        blobBody: 'blob-payload',
        callerBytesLengthAfterFetch: 4,
        callerBytesFirstAfterFetch: 7,
        binBodyLen: 4,
        oneMibServerBytes: 1024 * 1024,
        bigDownloadBytes: Math.floor(4.5 * 1024 * 1024),
        headStatus: 200,
        headBodyNull: true,
        headContentLength: '10000000'
      }
    })

    // Brokered fetch & streaming inside Bucket 1 against real local HTTP server
    expect(
      await harness.registryService.invokeRpc({
        pluginId: 'fixture.parity',
        path: ['netFetch'],
        input: { url: `${server.url}/echo`, body: 'from-worker' }
      })
    ).toEqual({
      ok: true,
      data: { status: 200, text: 'http-echo:from-worker' }
    })

    expect(
      await harness.registryService.invokeRpc({
        pluginId: 'fixture.parity',
        path: ['netStream'],
        input: { url: `${server.url}/stream` }
      })
    ).toEqual({
      ok: true,
      data: { status: 200, text: 'stream-part-1|stream-part-2' }
    })
  })

  it('supports dual-generation retireWait update, idle reclamation to 0 processes, crash circuit breaker + retry, and uninstall purge', async () => {
    const harness = await setupSandboxedHarness({ idleTimeoutMs: 40, maxCrashesInWindow: 2 })

    // Create a second plugin entry that can trigger an uncaught worker crash on demand
    mkdirSync(path.join(harness.pluginsRoot, 'fixture.crasher'), { recursive: true })
    writeFileSync(
      path.join(harness.pluginsRoot, 'fixture.crasher', 'index.mjs'),
      `
import { defineCollectorHook, defineServerPlugin, implement, oc } from '@cherrystudio/plugin-sdk/server'
const anySchema = { '~standard': { version: 1, vendor: 'test', validate: (v) => ({ value: v }) } }
const contract = { ping: oc.input(anySchema), crash: oc.input(anySchema) }
const crashHook = defineCollectorHook('fixture.crasher.collect')
export default defineServerPlugin({
  id: 'fixture.crasher',
  setup(ctx) {
    const osContract = implement(contract).$context()
    ctx.registerRpcRouter(osContract.router({
      ping: osContract.ping.handler(async () => 'ok'),
      crash: osContract.crash.handler(async () => {
        setImmediate(() => { throw new Error('boom') })
        return await new Promise(() => {})
      })
    }))
    ctx.hooks.tap(crashHook, async (_input, hookCtx) => ({ gen: hookCtx.generation }))
  }
})
`,
      'utf8'
    )

    await harness.registryService.registerSandboxedPlugin({
      id: 'fixture.parity',
      version: '1.0.0',
      entryPath: 'index.mjs',
      policy: {
        capabilityGrants: PHASE1_CAPABILITY_METHODS,
        networkGrants: [],
        allowedEntityScopes: { session: ['sess-sand-1'] }
      }
    })
    await harness.registryService.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['greet'],
      input: { name: 'v1' }
    })

    // Start an in-flight call on gen 1, then update to v2 -> gen 1 retires after in-flight drains.
    const gen1Call = harness.registryService.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['waitAbort'],
      input: {},
      callId: 'retire-call'
    })
    await new Promise((r) => setTimeout(r, 50))
    const updated = await harness.registryService.updatePlugin('fixture.parity', { version: '2.0.0' })
    expect(updated.generation).toBe(2)
    expect(updated.runtimeState).toBe('active')
    expect(
      await harness.registryService.invokeRpc({
        pluginId: 'fixture.parity',
        path: ['greet'],
        input: { name: 'v2' }
      })
    ).toEqual({ ok: true, data: { reply: 'hello:v2', gen: 2 } })

    harness.registryService.cancelRpc('retire-call')
    await expect(gen1Call).resolves.toMatchObject({ ok: false })

    // Wait past idleTimeoutMs -> two-tier idle reclamation returns plugin to dormant and stops Bucket 1 to 0 processes.
    await new Promise((r) => setTimeout(r, 60))
    const reclaimed = await harness.registryService.reclaimIdlePlugins(Date.now() + 100)
    expect(reclaimed.reclaimedPlugins).toContain('fixture.parity')
    expect(reclaimed.stoppedBucket1).toBe(true)
    expect(harness.hostService.getSandboxStatus().bucket1Running).toBe(false)

    // Crash circuit breaker: 1st crash -> dormant; 2nd crash in window -> faulted; manual retry -> dormant -> recovers!
    await harness.registryService.registerSandboxedPlugin({
      id: 'fixture.crasher',
      version: '1.0.0',
      entryPath: 'index.mjs',
      policy: { capabilityGrants: PHASE1_CAPABILITY_METHODS, networkGrants: [] }
    })

    await harness.registryService.invokeRpc({ pluginId: 'fixture.crasher', path: ['crash'], input: {} })
    await vi.waitFor(() => {
      const s = harness.registryService.listPlugins().find((p) => p.id === 'fixture.crasher')
      expect(s?.runtimeState).toBe('dormant')
    })

    // Crashed handle's HookRegistry registration must be disposed immediately.
    const crashCollector = defineCollectorHook<unknown, { gen: number }>('fixture.crasher.collect')
    expect(
      await harness.registryService
        .getHooks()
        .runCollector(crashCollector, {}, (id, gen) => harness.registryService.makeHookContext(id, gen))
    ).toEqual([])

    await harness.registryService.invokeRpc({ pluginId: 'fixture.crasher', path: ['crash'], input: {} })
    await vi.waitFor(() => {
      const s = harness.registryService.listPlugins().find((p) => p.id === 'fixture.crasher')
      expect(s?.runtimeState).toBe('faulted')
    })

    expect(
      await harness.registryService
        .getHooks()
        .runCollector(crashCollector, {}, (id, gen) => harness.registryService.makeHookContext(id, gen))
    ).toEqual([])

    const rejectedFaulted = await harness.registryService.invokeRpc({
      pluginId: 'fixture.crasher',
      path: ['ping'],
      input: {}
    })
    expect(rejectedFaulted.ok).toBe(false)

    const retried = await harness.registryService.retryPlugin('fixture.crasher')
    expect(retried.runtimeState).toBe('dormant')
    expect(await harness.registryService.invokeRpc({ pluginId: 'fixture.crasher', path: ['ping'], input: {} })).toEqual(
      { ok: true, data: 'ok' }
    )
    // Recovery after crash must not leave duplicate hook entries from earlier crashed generations.
    const recoveredCollected = await harness.registryService
      .getHooks()
      .runCollector(crashCollector, {}, (id, gen) => harness.registryService.makeHookContext(id, gen))
    expect(recoveredCollected).toHaveLength(1)

    // Uninstall purges durable storage and removes plugin cleanly.
    await harness.registryService.invokeRpc({
      pluginId: 'fixture.parity',
      path: ['storageRoundtrip'],
      input: { n: 7 }
    })
    expect(pluginStorageService.getKv('fixture.parity', 'k1')?.value).toEqual({ n: 7 })
    const uninstalled = await harness.registryService.uninstallPlugin('fixture.parity')
    expect(uninstalled.installState).toBe('uninstalled')
    expect(uninstalled.runtimeState).toBe('disposed')
    expect(pluginStorageService.getKv('fixture.parity', 'k1')).toBeUndefined()
  })

  it('unifies SQLite storage across settings IPC, entity cascade, stale-revision rejection, policy update, and timer-driven idle reclamation', async () => {
    const harness = await setupSandboxedHarness({ idleTimeoutMs: 50, idleCheckIntervalMs: 25 })

    await harness.registryService.registerSandboxedPlugin({
      id: 'fixture.parity',
      version: '1.0.0',
      entryPath: 'index.mjs',
      policy: {
        capabilityGrants: PHASE1_CAPABILITY_METHODS,
        networkGrants: [],
        allowedEntityScopes: { session: ['sess-sand-1'] }
      }
    })

    // 1. SQLite unification (inv_94d403d81dd41067#f1): settings IPC write -> sandbox read;
    // entity purge cascade -> sandbox sees gone; delete & recreate -> stale rev 1 rejected.
    const db = application.get('DbService').getDb()
    db.insert(agentWorkspaceTable)
      .values({ id: 'ws-sand-1', name: 'Workspace', path: '/tmp/ws-sand-1', type: 'user', orderKey: 'a0' })
      .onConflictDoNothing()
      .run()
    db.insert(agentSessionTable)
      .values({ id: 'sess-sand-1', workspaceId: 'ws-sand-1', name: 'Session', orderKey: 'a0' })
      .onConflictDoNothing()
      .run()

    await pluginHandlers['plugin.settings.set']({ pluginId: 'fixture.parity', key: 'theme', value: 'midnight' }, {
      senderId: 'win-1',
      signal: new AbortController().signal
    } as any)

    expect(
      await harness.registryService.invokeRpc({
        pluginId: 'fixture.parity',
        path: ['sqlUnification'],
        input: { sessionId: 'sess-sand-1' }
      })
    ).toEqual({
      ok: true,
      data: {
        settingValue: 'midnight',
        entityValue: { text: 'hello' }
      }
    })

    application.get('DbService').withWriteTx((tx) => {
      pluginStorageService.purgeForEntityTx(tx, 'session', 'sess-sand-1')
    })
    expect(
      await harness.registryService.invokeRpc({
        pluginId: 'fixture.parity',
        path: ['readEntity'],
        input: { sessionId: 'sess-sand-1' }
      })
    ).toEqual({ ok: true, data: { exists: false } })

    const r1 = pluginStorageService.setKv('fixture.parity', 'rev-key', 'first')
    pluginStorageService.deleteKv('fixture.parity', 'rev-key')
    const r2 = pluginStorageService.setKv('fixture.parity', 'rev-key', 'recreated')
    expect(r2.revision).toBeGreaterThan(r1.revision)
    expect(
      await harness.registryService.invokeRpc({
        pluginId: 'fixture.parity',
        path: ['assertKvRev'],
        input: { key: 'rev-key', expectedRevision: r1.revision }
      })
    ).toMatchObject({
      ok: true,
      data: { ok: false, code: 'CONFLICT' }
    })

    // 2. Sandbox updatePlugin({ policy, version }) without explicit target (inv_fabb04f1fa426d88#f1)
    const narrowedGrants = PHASE1_CAPABILITY_METHODS.filter((m) => m !== 'cap.cache.set')
    const updated = await harness.registryService.updatePlugin('fixture.parity', {
      version: '2.0.0',
      policy: { capabilityGrants: narrowedGrants, networkGrants: [] }
    })
    expect(updated.version).toBe('2.0.0')
    expect(
      await harness.registryService.invokeRpc({
        pluginId: 'fixture.parity',
        path: ['version'],
        input: {}
      })
    ).toEqual({ ok: true, data: '2.0.0' })
    expect(
      await harness.registryService.invokeRpc({
        pluginId: 'fixture.parity',
        path: ['cacheRoundtrip'],
        input: { value: 'denied-after-update' }
      })
    ).toMatchObject({
      ok: true,
      data: { setErrorCode: 'PERMISSION_DENIED' }
    })

    // 3. Automatic timer-driven idle reclamation (inv_b825ee92ad2c1ade#f1): reaches 0 workers & 0 processes
    // strictly from scheduled intervals without calling reclaimIdlePlugins() manually.
    await vi.waitFor(
      () => {
        expect(harness.registryService.getPlugin('fixture.parity')?.runtimeState).toBe('dormant')
        expect(harness.hostService.getSandboxStatus()).toMatchObject({
          bucket1Running: false,
          bucket1WorkerCount: 0
        })
      },
      { timeout: 5000, interval: 25 }
    )
  })

  it('isolates malformed external agent.context.provide hook results and grants workspace entity scope during prompt collection', async () => {
    const harness = await setupSandboxedHarness()

    mkdirSync(path.join(harness.pluginsRoot, 'fixture.ctx.bad'), { recursive: true })
    writeFileSync(
      path.join(harness.pluginsRoot, 'fixture.ctx.bad', 'index.mjs'),
      `
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'

export default defineServerPlugin({
  id: 'fixture.ctx.bad',
  setup(ctx) {
    ctx.hooks.tap(agentContextProviderHook, async () => ({ id: 'bad', content: { notAString: true } }))
  }
})
`,
      'utf8'
    )

    mkdirSync(path.join(harness.pluginsRoot, 'fixture.ctx.ws'), { recursive: true })
    writeFileSync(
      path.join(harness.pluginsRoot, 'fixture.ctx.ws', 'index.mjs'),
      `
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentContextProviderHook } from '@cherrystudio/plugin-sdk/server/agent'

export default defineServerPlugin({
  id: 'fixture.ctx.ws',
  setup(ctx) {
    ctx.hooks.tap(agentContextProviderHook, async () => {
      await ctx.storage.entity.set('workspace', 'ws-prompt-1', 'state', 'note', 'scoped-ws-ok')
      const got = await ctx.storage.entity.get('workspace', 'ws-prompt-1', 'state', 'note')
      let unrelatedDenied = false
      try {
        await ctx.storage.entity.get('workspace', 'ws-prompt-other', 'state', 'note')
      } catch (err) {
        unrelatedDenied = err && err.code === 'PERMISSION_DENIED'
      }
      return { id: 'ws-ctx', content: String(got?.value) + ':deniedOther=' + String(unrelatedDenied) }
    })
  }
})
`,
      'utf8'
    )

    const wsPath = path.join(harness.baseDir, 'ws-prompt-dir')
    const db = application.get('DbService').getDb()
    db.insert(agentWorkspaceTable)
      .values([
        { id: 'ws-prompt-1', name: 'Prompt WS', path: wsPath, type: 'user', orderKey: 'a0' },
        {
          id: 'ws-prompt-other',
          name: 'Other WS',
          path: path.join(harness.baseDir, 'ws-other'),
          type: 'user',
          orderKey: 'a1'
        }
      ])
      .onConflictDoNothing()
      .run()

    vi.spyOn(application, 'getExisting').mockImplementation((name: string) => {
      if (name === 'PluginRegistryService') return harness.registryService
      if (name === 'DbService') return application.get('DbService')
      return undefined
    })

    await harness.registryService.registerSandboxedPlugin({
      id: 'fixture.ctx.bad',
      version: '1.0.0',
      entryPath: 'index.mjs',
      lazy: false
    })
    await harness.registryService.registerSandboxedPlugin({
      id: 'fixture.ctx.ws',
      version: '1.0.0',
      entryPath: 'index.mjs',
      lazy: false,
      policy: {
        capabilityGrants: ['cap.storage.entity.get', 'cap.storage.entity.set'],
        networkGrants: []
      }
    })

    const collected = await collectAgentPluginContext(wsPath)
    expect(collected).toBe(
      '## Workspace Context from Plugins\n\n<plugin_context id="ws-ctx">\nscoped-ws-ok:deniedOther=true\n</plugin_context>'
    )
  })
})
