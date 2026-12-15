import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { type PluginError, PluginErrorCode } from '@cherrystudio/plugin-sdk'
import type { JsonValue, RpcStreamSink } from '@cherrystudio/sandbox/types'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import {
  MAX_PLUGIN_STORAGE_BATCH_OPS,
  MAX_PLUGIN_STORAGE_KEY_LENGTH,
  MAX_PLUGIN_STORAGE_VALUE_BYTES,
  pluginStorageService
} from '@data/services/PluginStorageService'

import { createScopedProxyDispatcher } from '../../../proxy/NodeProxyBackend'
import { CapabilityRouter, PHASE1_CAPABILITY_METHODS } from '../CapabilityRouter'
import { PluginNetworkBroker } from '../PluginNetworkBroker'
import { mintVerifiedCaller, type PluginPolicySnapshot } from '../types'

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

describe('CapabilityRouter & SQLite PluginStorageBackend', () => {
  setupTestDatabase()

  let networkBroker: PluginNetworkBroker
  let activeGenerations: Map<string, number>
  let policies: Map<string, PluginPolicySnapshot>
  let persistStore: Record<string, Record<string, { readonly value: unknown; readonly expiresAt?: number }>>
  let emittedEvents: Array<{ pluginId: string; event: string; payload: unknown; scope?: Record<string, string> }>
  let router: CapabilityRouter

  const makeCaller = (pluginId: string, generation: number) =>
    mintVerifiedCaller({
      pluginId,
      generation,
      instanceId: 'inst-1',
      ownerId: 'plugin-host:bucket-1'
    })

  beforeEach(() => {
    const db = application.get('DbService').getDb()
    db.insert(agentWorkspaceTable)
      .values({ id: 'ws-default', name: 'ws-default', path: '/tmp/ws-default', type: 'user', orderKey: 'a0' })
      .onConflictDoNothing()
      .run()
    db.insert(agentSessionTable)
      .values({ id: 'sess-1', workspaceId: 'ws-default', name: 'sess-1', orderKey: 'a0' })
      .onConflictDoNothing()
      .run()

    activeGenerations = new Map([
      ['plugin.alpha', 1],
      ['plugin.beta', 1]
    ])
    policies = new Map([
      [
        'plugin.alpha',
        {
          capabilityGrants: new Set(PHASE1_CAPABILITY_METHODS),
          networkGrants: [],
          maxConcurrentCapabilities: 4,
          maxAuditEntries: 5
        }
      ],
      [
        'plugin.beta',
        {
          capabilityGrants: ['cap.storage.kv.get'],
          networkGrants: []
        }
      ]
    ])
    persistStore = {}
    emittedEvents = []

    networkBroker = new PluginNetworkBroker({
      proxyService: {
        appliedProxyKey: 'direct||',
        createScopedDispatcher: (opts) =>
          createScopedProxyDispatcher({ endpoint: null, bypassRules: [], options: opts })
      },
      resolvePluginPolicy: (pluginId) => ({
        grants: policies.get(pluginId)?.networkGrants ?? []
      })
    })

    router = new CapabilityRouter({
      storageBackend: pluginStorageService,
      networkBroker,
      isGenerationActive: (pluginId, generation) => activeGenerations.get(pluginId) === generation,
      resolvePolicy: (pluginId) => policies.get(pluginId) ?? { capabilityGrants: [], networkGrants: [] },
      persistCache: {
        getAll: () => persistStore,
        setAll: (next) => {
          persistStore = next
        }
      },
      eventBroadcaster: {
        emitPluginEvent: (env) => emittedEvents.push(env)
      },
      maxPayloadBytes: 512 * 1024
    })
  })

  afterEach(async () => {
    await networkBroker.dispose()
  })

  it('enforces synchronous zero-await generation fence and leaf CapabilityGrants before writes', async () => {
    const caller1 = makeCaller('plugin.alpha', 1)
    await expect(router.invoke('cap.storage.kv.set', { key: 'k1', value: { v: 1 } }, caller1)).resolves.toEqual({
      revision: 1
    })

    // Bump generation synchronously -> stale generation 1 is rejected immediately with UNAVAILABLE.
    activeGenerations.set('plugin.alpha', 2)
    await expect(router.invoke('cap.storage.kv.set', { key: 'k1', value: { v: 999 } }, caller1)).rejects.toMatchObject({
      code: PluginErrorCode.UNAVAILABLE,
      outcome: 'not-dispatched'
    })
    expect(pluginStorageService.getKv('plugin.alpha', 'k1')?.value).toEqual({ v: 1 })

    // Leaf grant check: plugin.beta only has cap.storage.kv.get, NOT cap.storage.kv.set
    const betaCaller = makeCaller('plugin.beta', 1)
    await expect(router.invoke('cap.storage.kv.get', { key: 'missing' }, betaCaller)).resolves.toBeNull()
    await expect(
      router.invoke('cap.storage.kv.set', { key: 'k1', value: 'blocked' }, betaCaller)
    ).rejects.toMatchObject({
      code: PluginErrorCode.PERMISSION_DENIED,
      outcome: 'not-dispatched'
    })
  })

  it('scopes storage and cache strictly to caller.pluginId regardless of untrusted params', async () => {
    const alpha = makeCaller('plugin.alpha', 1)
    await router.invoke('cap.storage.kv.set', { pluginId: 'plugin.beta', key: 'secret', value: 'mine' }, alpha)
    expect(pluginStorageService.getKv('plugin.beta', 'secret')).toBeUndefined()
    expect(pluginStorageService.getKv('plugin.alpha', 'secret')?.value).toBe('mine')

    await router.invoke('cap.cache.set', { tier: 'memory', key: 'm1', value: 'alpha-mem' }, alpha)
    await router.invoke('cap.cache.set', { tier: 'persist', key: 'p1', value: 'alpha-persist' }, alpha)
    await router.invoke('cap.cache.set', { tier: 'memory', key: 'm-null', value: null }, alpha)
    await router.invoke('cap.cache.set', { tier: 'persist', key: 'p-null', value: null }, alpha)
    expect(await router.invoke('cap.cache.get', { tier: 'memory', key: 'm1' }, alpha)).toEqual({
      hit: true,
      value: 'alpha-mem'
    })
    expect(await router.invoke('cap.cache.get', { tier: 'persist', key: 'p1' }, alpha)).toEqual({
      hit: true,
      value: 'alpha-persist'
    })
    expect(await router.invoke('cap.cache.get', { tier: 'memory', key: 'm-null' }, alpha)).toEqual({
      hit: true,
      value: null
    })
    expect(await router.invoke('cap.cache.get', { tier: 'persist', key: 'p-null' }, alpha)).toEqual({
      hit: true,
      value: null
    })

    await router.invoke('cap.cache.delete', { tier: 'memory', key: 'm1' }, alpha)
    expect(await router.invoke('cap.cache.get', { tier: 'memory', key: 'm1' }, alpha)).toEqual({ hit: false })

    await router.invoke('cap.cache.clear', { tier: 'persist' }, alpha)
    expect(await router.invoke('cap.cache.get', { tier: 'persist', key: 'p1' }, alpha)).toEqual({ hit: false })

    await router.notify('plugin.event', { event: 'ready', payload: { ok: true }, scope: { id: 's1' } }, alpha)
    expect(emittedEvents).toEqual([
      { pluginId: 'plugin.alpha', event: 'ready', payload: { ok: true }, scope: { id: 's1' } }
    ])
  })

  it('persists KV and entity records atomically across reloads, enforces CAS CONFLICT rollback, limits, and purgePlugin', async () => {
    const alpha = makeCaller('plugin.alpha', 1)

    // Entity storage fails closed when allowedEntityScopes is absent (production policy default).
    await expect(
      router.invoke(
        'cap.storage.entity.set',
        { entityType: 'session', entityId: 'sess-1', namespace: 'meta', key: 'title', value: 'Blocked' },
        alpha
      )
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' })
    await expect(
      router.invoke(
        'cap.storage.entity.get',
        { entityType: 'session', entityId: 'sess-1', namespace: 'meta', key: 'title' },
        alpha
      )
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' })
    await expect(
      router.invoke(
        'cap.storage.entity.delete',
        { entityType: 'session', entityId: 'sess-1', namespace: 'meta', key: 'title' },
        alpha
      )
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' })
    await expect(
      router.invoke('cap.storage.entity.listByEntity', { entityType: 'session', entityId: 'sess-1' }, alpha)
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' })
    await expect(
      router.invoke(
        'cap.storage.entity.listByEntities',
        { entityType: 'session', entityIds: ['sess-1'], namespace: 'meta' },
        alpha
      )
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' })
    await expect(
      router.invoke(
        'cap.storage.batch',
        {
          ops: [
            { op: 'setEntity', entityType: 'session', entityId: 'sess-1', namespace: 'meta', key: 'title', value: 1 }
          ]
        },
        alpha
      )
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' })

    // Bind explicit host entity scopes for sess-1; out-of-scope sess-2 remains denied.
    policies.set('plugin.alpha', {
      ...policies.get('plugin.alpha')!,
      allowedEntityScopes: { session: ['sess-1'] }
    })
    await expect(
      router.invoke(
        'cap.storage.entity.listByEntities',
        { entityType: 'session', entityIds: ['sess-1', 'sess-2'], namespace: 'meta' },
        alpha
      )
    ).rejects.toMatchObject({ code: PluginErrorCode.PERMISSION_DENIED, outcome: 'not-dispatched' })

    const set1 = (await router.invoke(
      'cap.storage.entity.set',
      { entityType: 'session', entityId: 'sess-1', namespace: 'meta', key: 'title', value: 'Initial' },
      alpha
    )) as { revision: number }
    expect(set1.revision).toBe(1)

    const set2 = (await router.invoke(
      'cap.storage.entity.set',
      { entityType: 'session', entityId: 'sess-1', namespace: 'meta', key: 'title', value: 'Updated' },
      alpha
    )) as { revision: number }
    expect(set2.revision).toBe(2)

    // Atomic batch with CAS succeeds when revision matches.
    await router.invoke(
      'cap.storage.batch',
      {
        ops: [
          {
            op: 'assertEntityRevision',
            entityType: 'session',
            entityId: 'sess-1',
            namespace: 'meta',
            key: 'title',
            expectedRevision: 2
          },
          { op: 'setKv', key: 'cursor', value: 42 },
          {
            op: 'setEntity',
            entityType: 'session',
            entityId: 'sess-1',
            namespace: 'meta',
            key: 'title',
            value: 'Committed'
          }
        ]
      },
      alpha
    )
    expect(pluginStorageService.getKv('plugin.alpha', 'cursor')?.value).toBe(42)

    // Mismatched revision rolls back ALL earlier writes in the batch.
    await expect(
      router.invoke(
        'cap.storage.batch',
        {
          ops: [
            { op: 'setKv', key: 'cursor', value: 999 },
            { op: 'assertKvRevision', key: 'cursor', expectedRevision: 99 }
          ]
        },
        alpha
      )
    ).rejects.toMatchObject({ code: PluginErrorCode.CONFLICT })
    expect(pluginStorageService.getKv('plugin.alpha', 'cursor')?.value).toBe(42)

    // Verify persisted SQLite records directly via pluginStorageService.
    expect(pluginStorageService.getKv('plugin.alpha', 'cursor')?.value).toBe(42)
    expect(pluginStorageService.listByEntity('plugin.alpha', 'session', 'sess-1')).toHaveLength(1)
    expect(pluginStorageService.listByEntities('plugin.alpha', 'session', ['sess-1'], 'meta')).toEqual({
      'sess-1': [{ key: 'title', record: expect.objectContaining({ value: 'Committed', revision: 3 }) }]
    })

    // Validation & quota limits
    await expect(router.invoke('cap.storage.kv.set', { key: '', value: 1 }, alpha)).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })
    await expect(
      router.invoke('cap.storage.kv.set', { key: 'k'.repeat(MAX_PLUGIN_STORAGE_KEY_LENGTH + 1), value: 1 }, alpha)
    ).rejects.toMatchObject({
      code: PluginErrorCode.INVALID_ARGUMENT
    })
    await expect(
      router.invoke('cap.storage.kv.set', { key: 'big', value: 'x'.repeat(MAX_PLUGIN_STORAGE_VALUE_BYTES + 1) }, alpha)
    ).rejects.toMatchObject({ code: PluginErrorCode.QUOTA_EXCEEDED })
    await expect(
      router.invoke(
        'cap.storage.batch',
        {
          ops: Array.from({ length: MAX_PLUGIN_STORAGE_BATCH_OPS + 1 }, (_, i) => ({
            op: 'setKv',
            key: `k${i}`,
            value: i
          }))
        },
        alpha
      )
    ).rejects.toMatchObject({ code: PluginErrorCode.QUOTA_EXCEEDED })

    // Purge removes SQLite state cleanly.
    router.purgePlugin('plugin.alpha')
    expect(pluginStorageService.listKv('plugin.alpha')).toEqual([])
    expect(pluginStorageService.listByEntity('plugin.alpha', 'session', 'sess-1')).toEqual([])
  })

  it('enforces concurrency quota, sanitized error redaction, bounded audit ring buffer, and IoC handlers', async () => {
    const alpha = makeCaller('plugin.alpha', 1)
    policies.set('plugin.alpha', {
      capabilityGrants: new Set([
        ...PHASE1_CAPABILITY_METHODS,
        'cap.custom.slow',
        'cap.custom.leak',
        'cap.custom.stream'
      ]),
      networkGrants: [],
      maxConcurrentCapabilities: 2,
      maxAuditEntries: 3
    })

    let releaseSlow!: () => void
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve
    })
    const slowDisp = router.registerHandler('cap.custom.slow', async (_params, ctx) => {
      await new Promise<void>((resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        void slowGate.then(resolve)
      })
      return 'done'
    })
    const leakDisp = router.registerHandler('cap.custom.leak', () => {
      throw new Error('Cannot read /Users/alice/secret.json\n    at internalFn (/Users/alice/main.ts:12:4)')
    })
    const streamDisp = router.registerStreamHandler('cap.custom.stream', async (_params, sink) => {
      await sink.push({ seq: 1 })
      await sink.push({ seq: 2 })
      return null
    })

    const p1 = router.invoke('cap.custom.slow', {}, alpha)
    const p2 = router.invoke('cap.custom.slow', {}, alpha)

    // 3rd concurrent capability hits RATE_LIMITED.
    await expect(router.invoke('cap.custom.slow', {}, alpha)).rejects.toMatchObject({
      code: PluginErrorCode.RATE_LIMITED
    })

    router.abortGeneration('plugin.alpha', 1)
    await expect(p1).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
    await expect(p2).rejects.toMatchObject({ code: PluginErrorCode.CANCELLED })
    releaseSlow()

    // Error redaction strips paths and stack lines.
    await expect(router.invoke('cap.custom.leak', {}, alpha)).rejects.toSatisfy((err: PluginError) => {
      expect(err.code).toBe(PluginErrorCode.INTERNAL)
      expect(err.message).not.toContain('/Users/alice')
      expect(err.message).not.toContain('at internalFn')
      expect(err.stack).not.toContain('/Users/alice')
      return true
    })

    // Stream handler works & bounded audit ring buffer caps at maxAuditEntries (3).
    const pushed: JsonValue[] = []
    const sink: RpcStreamSink = { push: async (chunk) => void pushed.push(chunk) }
    await router.invokeStream('cap.custom.stream', {}, sink, alpha)
    expect(pushed).toEqual([{ seq: 1 }, { seq: 2 }])
    expect(router.getAuditLog('plugin.alpha')).toHaveLength(3)

    slowDisp.dispose()
    leakDisp.dispose()
    streamDisp.dispose()
    await expect(router.invoke('cap.custom.leak', {}, alpha)).rejects.toMatchObject({
      code: PluginErrorCode.NOT_FOUND
    })
  })

  it('bridges cap.network.fetch and cap.network.stream against a local HTTP server', async () => {
    const server = await startHttpServer((req, res) => {
      if (req.url === '/stream') {
        res.writeHead(200, { 'content-type': 'text/plain' })
        res.write('chunk-one-')
        res.end('chunk-two')
        return
      }
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ echoed: Buffer.concat(chunks).toString('utf8') }))
      })
    })

    try {
      const alpha = makeCaller('plugin.alpha', 1)
      policies.set('plugin.alpha', {
        capabilityGrants: new Set(PHASE1_CAPABILITY_METHODS),
        networkGrants: [{ kind: 'connection-origin', origin: server.url }]
      })

      const fetchRes = (await router.invoke(
        'cap.network.fetch',
        { url: `${server.url}/echo`, method: 'POST', body: 'hello-net' },
        alpha
      )) as { status: number; bodyEncoding?: string; body: string }
      expect(fetchRes.status).toBe(200)
      const decodedBody =
        fetchRes.bodyEncoding === 'base64' ? Buffer.from(fetchRes.body, 'base64').toString('utf8') : fetchRes.body
      expect(JSON.parse(decodedBody)).toEqual({ echoed: 'hello-net' })

      const frames: JsonValue[] = []
      await router.invokeStream(
        'cap.network.stream',
        { url: `${server.url}/stream`, method: 'GET' },
        { push: async (frame) => void frames.push(frame) },
        alpha
      )
      expect(frames[0]).toMatchObject({ type: 'headers', status: 200 })
      const text = Buffer.concat(
        frames.slice(1).map((f) => {
          const chunk = f as { encoding?: string; data: string }
          return Buffer.from(chunk.data, chunk.encoding === 'base64' ? 'base64' : 'utf8')
        })
      ).toString('utf8')
      expect(text).toBe('chunk-one-chunk-two')
    } finally {
      await server.close()
    }
  })
})
